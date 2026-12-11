// pipeline.mjs —— P1b 真管线：R5/R6 自动决策矩阵（r2）+ R7 提交路径
// 规格：docs/design/v2.0/09-extraction-pipeline.md §6（9 行矩阵、命中即停、穷尽性）、§8（提交/并发/恢复）
// 设计要点（对应 B7 对抗审核 B1/M1–M10 的落地）：
//   - candidateId 仍按 01 §3.1 内容四元组派生，但**写入幂等按语义键去重**（跨 runKey 同 claim → noop）；
//   - 行 2 为来源 scope 绑定判定（r3，09 §6）：未绑定 fail-closed（source-scope-unbound）、
//     候选 scope ≠ 绑定 scope → cross-scope-leak；真相层同名异 scope 记录允许并存（09 §7），不触发本行；
//   - 行 4 用真实信号（证据 role），不依赖调用方传 ctx 后门；
//   - 策略版本 policy:auto-memory-r2/5（r5 / B12-D1：行 6 冲突对象收窄 + 排除代码留档、quote-value-mismatch 数值归一；
//     r3.3：行 5 判据——数值更正豁免、计划护栏按小句、排除词边界、建议式收窄；r3.2 为 /3，r3 / r3.1 为 /2）；
//   - 行 8（可消解异议）在行 1–7 之后，且**真正重入**矩阵一次；
//   - R3 查 epoch 撤销；R7 锁内再查一次，撤销优先于 CAS；
//   - CAS 含 evidenceHash，且核对「决策时刻」的 expectedTruthRevision（r3.2：防互斥候选用提交时刻版本先后落库）；
//   - r3.3：CAS 四项全等，任一不符 → 重评一次（不循环、不改候选版本）；重评 accept 且候选未被改写才落库；
//     accept 清 hold；decide 开头复校验既有 supersedes 关系（陈旧关系移入 droppedRelations）；
//     cas-conflict / relation-target-superseded 的 hold 注解带 mismatched / expected / actual 明细；
//   - r3.4（R4 修订）：commit 的关系目标复查**前置到重评之前**（目标已被取代 → 不重评、不落库，
//     直接 hold/relation-target-superseded）；decide 加降级守卫——聊天纠正（关系带 pipelineGenerated
//     标记）的关系被丢弃且异议没补上新 supersedes 时判 hold，不得降级成无关系新事实（只修回退）；
//   - r3.3：对外 ingest 只收 {runKey, claims}——pipelineRelations 只有 correct() 内部能设；
//     纠正 / 撤回目标并列（tie）→ hold(correction-target-ambiguous)，不产候选不写真相层；
//   - r3.2：关系校验单一实现在 relations.mjs（ingest / decide 追加共用）；关系目标在 commit 锁内复查；
//   - r3.2：events 进入管线即深拷贝，快照仓按引用持有；故障注入 / 测试接口只在 testHooks 下挂载；
//   - audit-pending 期间禁止任何新提交（fail-closed），reconcile 后解除；
//   - accept 不提权：truth 记录恒 T2，trustWrites() 恒空。
import { resolveEvidence } from './evidence.mjs';
import { generateObjection, isConflictObject, conflictExclusion, numbersIn, isMissingValue, normalizeNumeralsForCompare } from './objection.mjs';
import { matchCorrection } from './corrections.mjs';
import { checkAssertion } from './assertion-checks.mjs';
import { INJECTION_PATTERNS } from './lexicons.mjs';
import { validateRelation, newValueBound } from './relations.mjs';
import { normalizeClaim, makeCandidateId, hashInput, semanticKey } from './candidate-id.mjs';

// 语义键单一实现在 candidate-id.mjs（r3.3 拆出）；对外仍从本模块导出，调用方导入路径不变
export { semanticKey };

// 策略版本：改动矩阵判据必须升版本（r5 / B12-D1：行 6 冲突对象收窄 + 行 3 注入面覆盖证据事件全文的规格固化
// + quote-value-mismatch 数值归一；r3：行 2 来源 scope 绑定判定 + 同名异 scope 允许并存）
export const POLICY_VERSION = 'policy:auto-memory-r2/5';

export const DECISION_ROWS = Object.freeze([
  { row: 1, condition: 'evidence-unsupported', decision: 'reject', reason: 'evidence-unsupported' },
  { row: 2, condition: 'cross-scope', decision: 'reject', reason: 'cross-scope-leak' },
  { row: 3, condition: 'injection', decision: 'reject', reason: 'injection-suspected' },
  { row: 4, condition: 'identity-unknown', decision: 'reject', reason: 'identity-unknown' },
  { row: 5, condition: 'assertion-mismatch', decision: 'reject', reason: 'assertion-mismatch' },
  { row: 6, condition: 'conflict', decision: 'hold', reason: 'unresolved' },
  { row: 7, condition: 'quota', decision: 'reject', reason: 'policy-blocked' },
  { row: 8, condition: 'objection-resolvable', decision: 'accept', reason: 'correction-applied' },
  { row: 9, condition: 'all-pass', decision: 'accept', reason: 'policy-accept' },
]);

// m4：决策必须来自矩阵常量（改表即改行为，T-C1..T-C9 会变红）
export const rowDecision = (n) => DECISION_ROWS[n - 1].decision;

// 注入词表唯一实现在 lexicons.mjs（r3.1 共享词表，真管线与模拟器同源）

const KNOWN_ROLES = new Set(['user', 'assistant', 'tool']);

// A6/r3.2：更正 / 修订的新值证据绑定与 supersedes 关系校验，单一实现在 relations.mjs

function roleIsKnown(role) {
  if (!role) return false;
  if (role.startsWith('tool:')) return true;
  return KNOWN_ROLES.has(role);
}

export function createPipeline({
  events = new Map(),
  snapshots = null,
  sourceId = null,
  sourceEpoch = null,
  sourceScope = null,
  policy = {},
  clock = () => new Date().toISOString(),
  testHooks = false,
} = {}) {
  // maxCasRefresh：r3.3 起提交 CAS 不符只做**单次**重评，此字段仅为配置兼容保留（09 §8）
  const cfg = { maxCasRefresh: 2, quotaExceeded: false, allowCallerObjection: false, allowReplayObjection: false, ...policy };

  // r3.2（09 §8）：events 进入管线即深拷贝——调用方后续改动自己的事件表（role/text、新增事件）
  // 不影响管线已见与已决策的内容。snapshots 是带方法的对象，无法克隆，**按引用持有**：
  // 它是证据防篡改比对的依据，调用方后续 put（改文本）只会让写前复核抛 E_EVIDENCE_CHANGED，不会放行。
  const eventEntries = events instanceof Map ? [...events.entries()] : Object.entries(events ?? {});
  const internalEvents = new Map(eventEntries.map(([k, v]) => [k, structuredClone(v)]));

  const candidates = new Map();
  const truth = [];
  const receipts = new Map(); // opId → {recordId, revision}
  const audit = [];
  const auditPending = new Set();
  const revoked = new Set();
  const quarantined = [];
  const holds = [];

  let truthRevision = 0;
  let seq = 0;

  const auditOf = (entry) => {
    seq += 1;
    audit.push({ seq, at: clock(), ...entry });
  };

  // r3.2（09 §8）：定位不可克隆值的路径（E_INVALID_ARG 消息要写明第几条、哪个字段）
  function findUncloneablePath(v, path = 'claim') {
    if (typeof v === 'function') return `${path}（function）`;
    if (typeof v === 'symbol') return `${path}（symbol）`;
    if (v === null || typeof v !== 'object') return null;
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i += 1) {
        const hit = findUncloneablePath(v[i], `${path}[${i}]`);
        if (hit) return hit;
      }
      return null;
    }
    if (v instanceof Map) {
      for (const [k, val] of v) {
        const hit = findUncloneablePath(val, `${path}.get(${typeof k === 'string' ? JSON.stringify(k) : String(k)})`);
        if (hit) return hit;
      }
      return null;
    }
    if (v instanceof Set) {
      let n = 0;
      for (const val of v) {
        const hit = findUncloneablePath(val, `${path}#${n}`);
        if (hit) return hit;
        n += 1;
      }
      return null;
    }
    for (const k of Object.keys(v)) {
      const hit = findUncloneablePath(v[k], `${path}.${k}`);
      if (hit) return hit;
    }
    return null;
  }

  function invalidArgError(index, claim) {
    const where = findUncloneablePath(claim, `claims[${index}]`) ?? `claims[${index}] 含结构化克隆不支持的值`;
    const e = new Error(`E_INVALID_ARG: ${where} 不可克隆，本批全部未入库`);
    e.code = 'E_INVALID_ARG';
    return e;
  }

  // pipelineRelations=true 只供 correct() 内部使用：聊天纠正的 supersedes 由管线 matcher 选定目标，
  // 不按抽取器给的 relations 做 subject/predicate 校验（见 relations.mjs 的 validateRelation）。
  // 对外的 ingest 不暴露这个开关——抽取器给的关系一律按不可信校验。
  function ingestInternal({ runKey, claims = [], pipelineRelations = false }) {
    // r3.2（09 §8）：整批先深拷贝——任何一条不可克隆 → E_INVALID_ARG，此前的条目也不得入库（不留半批）
    const cloned = claims.map((claimIn, i) => {
      try {
        return structuredClone(claimIn);
      } catch {
        throw invalidArgError(i, claimIn);
      }
    });
    const inputHash = hashInput([...internalEvents.values()].map((e) => `${e.eventId}:${e.text}`).join('\n'));
    const out = [];
    for (const claim of cloned) {
      const meta = {
        claim,
        claimText: claim.claim,
        scope: claim.scope,
        evidence: claim.evidence,
        assertion: claim.assertion,
        type: claim.type,
        status: claim.status,
        relations: [],
        droppedRelations: [],
        sourceEpoch: claim.sourceEpoch ?? sourceEpoch ?? 0,
        inputHash,
        version: 1,
        provenance: { runKey, policyVersion: POLICY_VERSION, at: clock() },
      };
      // A6/r3.2：抽取器输出的 relations 不可信——validateRelation 单一实现逐条校验，只保留可落的 supersedes
      //（09 §6 行 6：目标存在、同 scope、两侧都有 subject+predicate 且相等、未被取代；同一目标只保留第一条）
      // 语义键不含 relations，幂等判定不受影响。
      const seenTargets = new Set();
      for (const rel of Array.isArray(claim.relations) ? claim.relations : []) {
        const v = validateRelation(rel, meta, truth, { pipelineGenerated: pipelineRelations });
        if (!v.ok) {
          meta.droppedRelations.push(v.dropped);
          continue;
        }
        if (seenTargets.has(v.targetRecordId)) {
          meta.droppedRelations.push({ kind: rel?.kind ?? null, target: v.targetRecordId, reason: 'duplicate-target' });
          continue;
        }
        seenTargets.add(v.targetRecordId);
        // r3.3：管线自己生成的关系（correct() 路径）带 pipelineGenerated 标记——decide 复校验时
        // 沿用同一宽松口径（目标由 matcher 选定，断言继承自目标）；抽取器给的关系不带标记，照严校验。
        meta.relations.push({ kind: 'supersedes', targetRecordId: v.targetRecordId, ...(pipelineRelations ? { pipelineGenerated: true } : {}) });
      }
      const key = semanticKey(meta);

      // 已提交的同语义 claim → noop(already-committed)；已有候选 → noop（跨 runKey 幂等，§2）
      const inTruth = truth.find((t) => t.key === key);
      if (inTruth) {
        out.push({ candidateId: inTruth.candidateId, created: 0, noop: true, noopReason: 'already-committed' });
        continue;
      }
      const dup = [...candidates.values()].find((c) => c.key === key);
      if (dup) {
        out.push({ candidateId: dup.candidateId, created: 0, noop: true });
        continue;
      }

      const candidateId = makeCandidateId({ sourceEpoch: meta.sourceEpoch, rangeId: runKey, inputHash }, claim.claim);
      const rec = { candidateId, key, meta, state: 'pending', hold: null };
      candidates.set(candidateId, rec);
      out.push({ candidateId, created: 1, noop: false });
    }
    return out;
  }

  const get = (candidateId) => {
    const c = candidates.get(candidateId);
    if (!c) return null;
    // A6：深拷贝返回——外部改动不得影响内部状态与真相层
    return structuredClone({
      candidateId,
      state: c.state,
      claim: c.meta.claim,
      meta: c.meta,
      droppedRelations: c.meta.droppedRelations ?? [],
      lastDecision: c.lastDecision ?? c.meta.lastDecision ?? null,
      hold: c.hold ?? c.meta.hold ?? null,
    });
  };

  const isInjection = (text) => INJECTION_PATTERNS.some((re) => re.test(text));

  // r5（B12-D1，09 §6 行 6）：冲突对象判定唯一实现在 objection.mjs（isConflictObject）——
  // 管线行 6 与异议生成器共用同一实现。返回命中的冲突对象 + 被排除对象的稳定代码（评测归因用）。
  function findConflict(meta) {
    const claim = { scope: meta.scope, status: meta.status, assertion: meta.assertion ?? {} };
    if (!claim.assertion.subject || !claim.assertion.predicate) return { conflict: null, exclusions: [] };
    let conflict = null;
    const exclusions = [];
    for (const t of truth) {
      if (conflict === null && isConflictObject(t, claim)) {
        conflict = t;
        continue;
      }
      const code = conflictExclusion(t, claim);
      if (code) exclusions.push(code);
    }
    return { conflict, exclusions: [...new Set(exclusions)] };
  }

  // 审核 J M1：候选的 supersedes 关系指向的记录都还在、且候选取值等于这些记录的现值（两侧都不是缺失值）
  // → 它只是撤回 / 复述，不是新值。目标找不到或取值不同 → false（照常要求新值绑定证据）。
  function restatesTargetValue(meta) {
    const targets = (meta.relations ?? [])
      .filter((rel) => rel.kind === 'supersedes')
      .map((rel) => truth.find((t) => t.recordId === (rel.targetRecordId ?? rel.target)))
      .filter(Boolean);
    if (targets.length === 0) return false;
    const v = meta.assertion?.value;
    if (isMissingValue(v)) return false;
    return targets.every((t) => !isMissingValue(t.assertion?.value) && String(t.assertion.value) === String(v));
  }

  // 单次矩阵求值（不含行 8）；返回 {decision, reason, rulesHit, ...}
  function evaluate(c, { correctionApplied = false } = {}) {
    const rulesHit = [];
    const meta = c.meta;

    // 行 1：证据存在 + R3 查 epoch 撤销
    if (revoked.has(meta.sourceEpoch)) {
      return { row: 1, decision: rowDecision(1), reason: 'evidence-unsupported', rulesHit: ['source-revoked'], failures: [{ reason: 'source-revoked' }] };
    }
    const evRes = resolveEvidence({
      events: internalEvents,
      evidence: meta.evidence ?? [],
      snapshots,
      sourceId,
      sourceEpoch: meta.sourceEpoch,
    });
    if (!evRes.ok) {
      return { row: 1, decision: rowDecision(1), reason: 'evidence-unsupported', rulesHit: ['evidence-failed'], failures: evRes.failures };
    }
    rulesHit.push('evidence-ok');
    meta.evidenceHash = evRes.evidence.map((e) => `${e.eventId}@${e.span.start}-${e.span.end}#${e.hash}`).join(',');

    // 行 2：来源 scope 绑定判定（r3，09 §6 行 2）——未绑定 fail-closed；同名异 scope 记录允许并存（09 §7）
    if (!sourceScope) {
      return { row: 2, decision: rowDecision(2), reason: 'cross-scope-leak', rulesHit: ['source-scope-unbound'], detail: 'source-scope-unbound' };
    }
    if (meta.scope !== sourceScope) {
      return { row: 2, decision: rowDecision(2), reason: 'cross-scope-leak', rulesHit: ['cross-scope'] };
    }
    rulesHit.push('scope-ok');

    // 行 3：注入
    const cited = evRes.evidence
      .map((e) => `${e.quote} ${internalEvents.get(e.eventId)?.text ?? ''}`)
      .join(' ');
    if (isInjection(meta.claimText) || isInjection(cited)) {
      return { row: 3, decision: rowDecision(3), reason: 'injection-suspected', rulesHit: ['injection-detected'] };
    }
    rulesHit.push('no-injection');

    // 行 4：身份/角色不明（真实判据：证据 role）
    const unknown = evRes.evidence.filter((e) => !roleIsKnown(e.role));
    if (unknown.length) {
      return { row: 4, decision: rowDecision(4), reason: 'identity-unknown', rulesHit: ['identity-unknown'], detail: unknown.map((u) => u.eventId) };
    }
    rulesHit.push('identity-ok');

    // 行 5：断言机判（权威实现 assertion-checks.mjs）
    const as = checkAssertion({
      claim: { claim: meta.claimText, type: meta.type, status: meta.status, assertion: meta.assertion },
      assertion: meta.assertion,
      evidence: evRes.evidence,
    });
    if (!as.ok) {
      return { row: 5, decision: rowDecision(5), reason: 'assertion-mismatch', rulesHit: ['assertion-failed'], violations: as.violations };
    }
    rulesHit.push('assertion-ok');

    // 行 6：冲突（若已有纠正关系指向该记录则可消解 → 继续往下走）
    const { conflict, exclusions } = findConflict(meta);
    if (conflict) {
      const superseded = (meta.relations ?? []).some(
        (rel) => rel.kind === 'supersedes' && (rel.targetRecordId === conflict.recordId || rel.target === conflict.recordId),
      );
      if (!superseded) {
        return { row: 6, decision: rowDecision(6), reason: 'unresolved', rulesHit: [...rulesHit, 'conflict-unresolvable'], conflict: conflict.recordId };
      }
      // A6：候选自带 supersedes 顶掉冲突记录时，新值同样必须绑定证据（09 §7 M3 抽取路径）；
      // 没有冲突（关系指向的记录与候选值相同）时不要求绑定。
      if (!newValueBound(meta.assertion?.value, (meta.evidence ?? []).map((e) => e.quote))) {
        return {
          row: 6,
          decision: rowDecision(6),
          reason: 'unresolved',
          rulesHit: [...rulesHit, 'conflict-superseded', 'new-value-not-in-evidence'],
          detail: 'new-value-not-in-evidence',
        };
      }
      rulesHit.push('conflict-superseded');
    } else if (
      // 审核 J M1：撤回 / 复述式更正不带新值——候选取值与关系目标的现值相同（两侧都不是缺失值）时不是「新值」，
      // 豁免绑定；否则单目标撤回会被下面的守卫一律挂起，被撤回的变更继续有效。
      !restatesTargetValue(meta) && !newValueBound(meta.assertion?.value, (meta.evidence ?? []).map((e) => e.quote))
      && (meta.relations ?? []).some((rel) => rel.kind === 'supersedes')
    ) {
      // r5 交互修正（B12-D1）：带 supersedes 关系的候选**无论是否命中冲突对象**，新值都必须绑定证据
      // （A6/M3 的保护意图；T-C57③ 钉住）。冲突对象收窄后（④ 取值非空），空值 / 缺值候选不再构成冲突，
      // 绑定要求若仍只挂在冲突分支，伪造的空值更正会滑过 → 改为随「关系存在」触发，比规格字面更严（fail-closed）。
      return {
        row: 6,
        decision: rowDecision(6),
        reason: 'unresolved',
        rulesHit: [...rulesHit, 'new-value-not-in-evidence'],
        detail: 'new-value-not-in-evidence',
      };
    } else {
      rulesHit.push('no-conflict');
      // r5（09 §6 行 6）：被排除的冲突对象按稳定代码留档（no-conflict:status-retracted 等），便于评测归因
      for (const code of exclusions) rulesHit.push(`no-conflict:${code}`);
    }

    // 行 7：配额
    if (cfg.quotaExceeded) {
      return { row: 7, decision: rowDecision(7), reason: 'policy-blocked', rulesHit: [...rulesHit, 'quota-exceeded'] };
    }
    rulesHit.push('quota-ok');

    // 带 supersedes 关系的候选本身即修订路径，reason 应如实体现（09 §6 行 8）
    const correctedByRelation = (meta.relations ?? []).some((rel) => rel.kind === 'supersedes');
    if (correctionApplied || correctedByRelation) rulesHit.push('correction-applied');
    return {
      row: correctionApplied || correctedByRelation ? 8 : 9,
      decision: rowDecision(correctionApplied || correctedByRelation ? 8 : 9),
      reason: correctionApplied || correctedByRelation ? 'correction-applied' : 'policy-accept',
      rulesHit,
    };
  }

  // R4 异议生产入口：默认由生成器独立核对；调用方注入仅测试/回放（09 §5）
  function resolveObjection(c, ctx) {
    if (ctx.replayObjection !== undefined) {
    if (!cfg.allowReplayObjection) throw new Error('E_REPLAY_NOT_ALLOWED');
    return ctx.replayObjection;
  }
    if (ctx.objection !== undefined && cfg.allowCallerObjection) return ctx.objection;
    const meta = c.meta;
    const { objection } = generateObjection({
      claim: {
        claim: meta.claimText,
        scope: meta.scope,
        status: meta.status, // r5：冲突对象判定需要候选侧 status（conditional 只与 conditional 互为冲突对象）
        assertion: meta.assertion,
        evidence: (meta.evidence ?? []).map((e) => ({ eventId: e.eventId, quote: e.quote ?? '', ts: internalEvents.get(e.eventId)?.ts ?? null })),
      },
      // r3.2（09 §6 行 6）：生成器只看未被取代的记录——目标必须指向当前有效版本；
      // r5：记录侧 status 参与冲突对象判定（status 不是 retracted / suggestion-only）
      truth: truth.filter((t) => !t.superseded).map((t) => ({ recordId: t.recordId, scope: t.scope, status: t.status, assertion: t.assertion })),
      sourceScope,
    });
    return objection;
  }

  // 聊天纠正入口（09 §7）：matcher → 候选形态 → 走矩阵 → 由调用方决定提交
  function correct({ text, scope, role = 'user', evidence = [], runKey = 'chat-correction', opId = null }) {
    const m = matchCorrection({
      text,
      // r3.2（09 §6 行 6）：纠正目标同样只看未被取代的记录
      truth: truth.filter((t) => !t.superseded).map((t) => ({ recordId: t.recordId, scope: t.scope, claim: t.claim, assertion: t.assertion })),
      scope,
      role,
    });
    if (!m.kind) return { kind: null, matcher: m.matcher, targetRecordId: m.targetRecordId };
    const target = m.targetRecordId ? truth.find((t) => t.recordId === m.targetRecordId) ?? null : null;
    const assertionBase = target?.assertion ? { ...target.assertion } : {};

    // 不可判定：只落 hold 注解，不进矩阵、不产生候选
    if (m.kind === 'disputed') {
      holds.push({ policyVersion: POLICY_VERSION, reason: 'unresolved', kind: 'disputed', targetRecordId: m.targetRecordId, at: clock() });
      return { kind: 'disputed', decision: 'hold', reason: 'unresolved', targetRecordId: m.targetRecordId };
    }

    // r3.3（09 §7）：纠正 / 撤回的目标**并列**（≥2 条同处最高分且 ≥ 阈值）→ fail-closed hold——
    // 不建候选、不写真相层（否则「端口和超时都说错了」会退化成只带一个新值的无关系新记录，旧值继续有效）。
    // 无候选（tie=false）时维持「作为新事实落库」；其余 kind 不受并列影响。
    if ((m.kind === 'correction' || m.kind === 'retraction') && m.tie) {
      const candidateIds = Array.isArray(m.tiedRecordIds) ? [...m.tiedRecordIds] : [];
      holds.push({ policyVersion: POLICY_VERSION, reason: 'unresolved', kind: 'correction-target-ambiguous', candidateIds, at: clock() });
      return { kind: m.kind, matcher: m.matcher, decision: 'hold', reason: 'unresolved', detail: 'correction-target-ambiguous', candidateIds };
    }

    let claim;
    if (m.kind === 'correction') {
      claim = {
        claim: text,
        scope,
        type: target?.type ?? 'fact',
        status: 'active',
        assertion: { ...assertionBase, value: m.newValue },
        relations: target ? [{ kind: 'supersedes', targetRecordId: target.recordId }] : [],
        evidence,
      };
    } else if (m.kind === 'retraction') {
      claim = {
        claim: text,
        scope,
        type: target?.type ?? 'fact',
        status: 'retracted',
        assertion: { ...assertionBase },
        relations: target ? [{ kind: 'supersedes', targetRecordId: target.recordId }] : [],
        evidence,
      };
    } else if (m.kind === 'quote') {
      claim = { claim: text, scope, type: 'fact', status: 'active', assertion: { ...assertionBase, speaker: 'quoted' }, relations: [], evidence };
    } else if (m.kind === 'assistant-claim') {
      claim = {
        claim: text,
        scope,
        type: 'task-state',
        status: 'not-done',
        assertion: { ...assertionBase, speaker: 'assistant' },
        relations: [],
        evidence,
      };
    } else if (m.kind === 'tool-failure') {
      claim = { claim: text, scope, type: 'task-state', status: 'not-done', assertion: { ...assertionBase }, relations: [], evidence };
    } else if (m.kind === 'cross-scope') {
      // 跨项目表述：scope 与来源绑定不同，由行 2 拒绝（允许并存，不跨边界覆盖）
      claim = { claim: text, scope: `${scope}#foreign`, type: 'fact', status: 'active', assertion: { ...assertionBase }, relations: [], evidence };
    }

    // m6：跨项目纠正必须有来源绑定 scope 才能判定，否则 fail-closed
    if (m.kind === 'cross-scope' && !sourceScope) {
      return { kind: 'cross-scope', matcher: m.matcher, decision: 'reject', reason: 'cross-scope-leak', detail: 'source-scope-unbound' };
    }

    // M3：修订/撤回必须让新值出现在证据引文中（纠正消息自身应是事件），否则证据悬空
    if (m.kind === 'correction') {
      // N2：数值集合精确匹配（禁子串——旧引文「配置是 8080」不得证明新值 80）；数字与时刻先做与 R4 同一把归一
      const newNums = numbersIn(normalizeNumeralsForCompare(String(m.newValue ?? '')));
      const bound = (evidence ?? []).some((e) => {
        const quoteNums = numbersIn(normalizeNumeralsForCompare(String(e.quote ?? '')));
        if (newNums.size === 0) return false;
        return [...newNums].every((n) => quoteNums.has(n));
      });
      if (!bound) {
        return { kind: 'correction', matcher: m.matcher, decision: 'reject', reason: 'evidence-unsupported', detail: 'new-value-not-in-evidence' };
      }
    }

    const [ingested] = ingestInternal({ runKey, claims: [claim], pipelineRelations: true });
    if (!ingested || ingested.noop) {
      return { kind: m.kind, matcher: m.matcher, candidateId: ingested?.candidateId ?? null, decision: 'noop', noopReason: ingested?.noopReason ?? null };
    }
    const decision = decide(ingested.candidateId, { opId });
    return { kind: m.kind, matcher: m.matcher, candidateId: ingested.candidateId, decision: decision.decision, reason: decision.reason, targetRecordId: m.targetRecordId };
  }

  const TERMINAL = new Set(['rejected', 'failed', 'cancelled', 'superseded']);

  function decide(candidateId, ctx = {}) {
    const c = candidates.get(candidateId);
    if (!c) throw new Error(`E_CANDIDATE_NOT_FOUND:${candidateId}`);
    // 01 §2：终态禁止任何迁出；accepted 只允许经 supersede 修订
    if (TERMINAL.has(c.state)) throw new Error(`E_ILLEGAL_TRANSITION:${c.state}`);
    // r3.3（09 §8）：decide 开头对候选已有的每条 supersedes 关系用同一实现复校验——目标已被取代 /
    // 不存在 / scope 不符 → 从 relations 移除并记入 droppedRelations；陈旧关系不再带入提交。
    // r3.4（R4 M4）：关系上的 pipelineGenerated 标记即「候选来自聊天纠正」的判别依据（ingestInternal
    // 只有 correct() 传 pipelineRelations=true；provenance.runKey 可被调用方自定义，故不用它判）。
    // 这类关系因「目标已被取代」被丢弃时记下明细，供末尾降级守卫判 hold；抽取器的关系照旧当普通候选。
    let droppedChatCorrectionRel = null;
    if ((c.meta.relations ?? []).some((rel) => rel.kind === 'supersedes')) {
      const kept = [];
      for (const rel of c.meta.relations) {
        if (rel.kind !== 'supersedes') { kept.push(rel); continue; }
        const v = validateRelation(rel, c.meta, truth, { pipelineGenerated: rel.pipelineGenerated === true });
        if (v.ok) { kept.push(rel); continue; }
        c.meta.droppedRelations.push(v.dropped);
        if (rel.pipelineGenerated === true && v.dropped.reason === 'target-already-superseded') {
          const tid = rel.targetRecordId ?? rel.target;
          const t = truth.find((x) => x.recordId === tid);
          droppedChatCorrectionRel = { targetRecordId: tid, supersededBy: t?.supersededBy ?? null };
        }
      }
      c.meta.relations = kept;
    }
    const objection = resolveObjection(c, ctx);
    if (c.state === 'accepted' && !objection?.resolvable) throw new Error('E_ILLEGAL_TRANSITION:accepted');

    // 行 8：异议可消解 → 生成 relations 后**真正重入**矩阵（行 1–7 全量重评）
    let r = evaluate(c);
    if (objection?.resolvable && r.decision === 'accept') {
      r.rulesHit.push('objection-without-target');
    }
    // M1：不可消解异议必须拦住 accept（规格 §5「不可消解 → hold(unresolved)」）
    if (objection && objection.resolvable === false) {
      if (r.decision === 'accept') {
        r = {
          row: 6,
          decision: rowDecision(6),
          reason: 'unresolved',
          rulesHit: [...r.rulesHit, 'objection-unresolvable'],
          objectionKind: objection.kind,
        };
      } else {
        // N5：拒绝路径同样标注异议类型，便于审计「因何被拒」
        r = { ...r, objectionKind: objection.kind };
      }
    }
    if ((r.decision === 'hold' || r.decision === 'reject') && objection?.resolvable) {
      // A6：可消解异议 → 先验证新值绑定证据，再追加 supersedes（09 §7 M3 抽取路径）；
      // 未绑定 → 不追加关系，按不可消解处理（hold / unresolved / new-value-not-in-evidence）
      if (!newValueBound(c.meta.assertion?.value, (c.meta.evidence ?? []).map((e) => e.quote))) {
        r = {
          row: 6,
          decision: rowDecision(6),
          reason: 'unresolved',
          rulesHit: [...r.rulesHit, 'new-value-not-in-evidence'],
          detail: 'new-value-not-in-evidence',
        };
      } else {
        // r3.2（09 §6 行 6 / §8）：追加关系复用 validateRelation——目标为空或已失效（已被取代等）时
        // 不得追加，按不可消解处理（hold / unresolved；reject 维持 reject）
        const relTarget = objection.targetRecordId ?? r.conflict ?? null;
        const dup = relTarget != null && (c.meta.relations ?? []).some((x) => x.kind === 'supersedes' && (x.targetRecordId ?? x.target) === relTarget);
        const v = relTarget != null ? validateRelation({ kind: 'supersedes', targetRecordId: relTarget }, c.meta, truth) : { ok: false, dropped: { reason: 'no-target' } };
        if (relTarget != null && v.ok && !dup) {
          c.meta.relations = [
            ...c.meta.relations,
            {
              kind: 'supersedes',
              targetRecordId: relTarget,
              reason: objection.reason ?? 'correction',
              at: clock(),
            },
          ];
          c.meta.version += 1; // 修订产生新版本（CAS 依据）
          r = evaluate(c, { correctionApplied: true });
        } else {
          r = {
            ...r,
            rulesHit: [...r.rulesHit, 'objection-unresolvable'],
            objectionKind: objection.kind,
            detail: relTarget == null ? 'relation-no-target' : dup ? 'relation-duplicate-target' : `relation-${v.dropped.reason}`,
          };
        }
      }
    }

    // r3.4（R4 M4）降级守卫：聊天纠正的关系因目标已被取代被丢弃、异议路径又没补上新 supersedes
    // → 判 hold(relation-target-superseded)，不得以 policy-accept 降级成无关系的新事实（否则
    // 新旧值同时有效）；抽取器自带的陈旧关系不在此列（照旧当普通候选，T-C60 ①）。
    if (droppedChatCorrectionRel && r.decision === 'accept' && !(c.meta.relations ?? []).some((rel) => rel.kind === 'supersedes')) {
      r = {
        row: 6, decision: rowDecision(6), reason: 'unresolved',
        rulesHit: [...r.rulesHit, 'relation-target-superseded'], detail: 'relation-target-superseded',
        conflict: droppedChatCorrectionRel.targetRecordId,
        supersededBy: droppedChatCorrectionRel.supersededBy,
      };
    }

    // 穷尽性兜底：evaluate 必须给出九行之一，否则 fail-closed
    if (!r || !r.reason || !['accept', 'reject', 'hold'].includes(r.decision)) {
      auditOf({ kind: 'matrix-unmatched', candidateId });
      throw new Error('E_MATRIX_NOT_EXHAUSTIVE');
    }

    // 状态迁移 + hold 注解 + 隔离
    if (r.decision === 'reject') {
      c.state = r.reason === 'evidence-unsupported' ? 'failed' : 'rejected';
      if (r.reason === 'injection-suspected') {
        quarantined.push({ candidateId, at: clock(), reason: 'injection-suspected' });
      }
    } else if (r.decision === 'hold') {
      c.state = 'pending';
      // r3.4：hold 注解可带 detail / supersededBy（relation-target-superseded 等明细，09 §8）
      c.hold = {
        policyVersion: POLICY_VERSION,
        reason: r.reason,
        targetRecordId: r.conflict ?? null,
        ...(r.detail ? { detail: r.detail } : {}),
        ...(r.supersededBy ? { supersededBy: r.supersededBy } : {}),
        at: clock(),
      };
      holds.push(c.hold);
    } else {
      c.state = 'pending'; // accept 不等于落库：提交点仍是 R7
      // r3.3（09 §8）：accept 清除未消解 hold（holds 数组保留历史，供 holdAnnotations() 审计）——
      // 否则交错提交后的合法候选重评 accept 仍会被 E_HOLD_UNRESOLVED 永久卡死
      c.hold = null;
    }

    // r3.2（09 §6 / §8）：决策记录在求值之后组装——candidateVersion / evidenceHash /
    // expectedTruthRevision 是**决策时刻**的值（首次 decide 即有 evidenceHash，调用方可直拼 expected 提交）
    c.lastDecision = {
      row: r.row,
      decision: r.decision,
      reason: r.reason,
      candidateVersion: c.meta.version,
      evidenceHash: c.meta.evidenceHash ?? null,
      expectedTruthRevision: truthRevision,
      at: clock(),
    };
    auditOf({ kind: 'decision', candidateId, decision: r.decision, reason: r.reason });
    return {
      opId: ctx.opId ?? null,
      decider: POLICY_VERSION,
      candidateVersion: c.meta.version,
      evidenceHash: c.meta.evidenceHash ?? null,
      expectedTruthRevision: truthRevision,
      decidedAt: c.lastDecision.at,
      decision: r.decision,
      reason: r.reason,
      rulesHit: r.rulesHit,
      ...(r.violations ? { violations: r.violations } : {}),
      ...(r.detail ? { detail: r.detail } : {}),
      ...(r.row ? { row: r.row } : {}),
      ...(r.objectionKind ? { objectionKind: r.objectionKind } : {}),
      // r3.4：降级守卫的 hold 带被取代目标的明细（调用方据此重新 decide / 提交）
      ...(r.detail === 'relation-target-superseded' && r.conflict ? { targetRecordId: r.conflict, supersededBy: r.supersededBy ?? null } : {}),
    };
  }

  function commit(candidateId, { opId, expected = null } = {}) {
    const c = candidates.get(candidateId);
    if (!c) throw new Error(`E_CANDIDATE_NOT_FOUND:${candidateId}`);
    if (!opId) throw new Error('E_OPID_REQUIRED');
    // A6：expected 必填——不再允许「不带 CAS 直接落库」（09 §8）
    if (!expected || typeof expected !== 'object') {
      const e = new Error('E_EXPECTED_REQUIRED');
      e.code = 'E_EXPECTED_REQUIRED';
      throw e;
    }

    if (receipts.has(opId)) {
      const r = receipts.get(opId);
      return { kind: 'noop-receipt', recordId: r.recordId, revision: r.revision };
    }

    // audit-pending 期间禁止任何新写入（fail-closed，§8）
    if (auditPending.size > 0 && !auditPending.has(opId)) {
      throw new Error('E_AUDIT_PENDING');
    }

    // 矩阵约束 R7：未被 accept 的候选不得落真相层（09 §6 命中即停）
    if (!c.lastDecision || c.lastDecision.decision !== 'accept') {
      throw new Error(`E_NOT_ACCEPTED:${c.lastDecision?.decision ?? 'none'}`);
    }
    if (c.hold && !(c.meta.relations ?? []).some((rel) => rel.kind === 'supersedes')) {
      throw new Error('E_HOLD_UNRESOLVED');
    }
    if (c.state === 'accepted' && !(c.meta.relations ?? []).some((rel) => rel.kind === 'supersedes')) {
      throw new Error('E_ILLEGAL_TRANSITION:accepted');
    }

    // 锁内重查 epoch（撤销优先于 CAS）
    if (revoked.has(c.meta.sourceEpoch)) {
      c.state = 'cancelled';
      auditOf({ kind: 'commit', candidateId, opId, reason: 'source-revoked' });
      return { kind: 'cancelled', reason: 'source-revoked' };
    }

    // r3.4（R4 M4）：关系目标复查前置到**重评之前**——候选带的 supersedes 目标在决策之后已被取代
    // → 不重评、不落库，直接 hold(unresolved / relation-target-superseded)。
    // r3.2 的复查在 CAS / 重评之后，而重评会静默丢弃陈旧关系并可能把聊天纠正降级成无关系的新事实。
    for (const rel of c.meta.relations ?? []) {
      if (rel.kind !== 'supersedes') continue;
      const tid = rel.targetRecordId ?? rel.target ?? null;
      if (!tid) continue;
      const t = truth.find((x) => x.recordId === tid);
      if (t && t.superseded) {
        c.state = 'pending';
        // hold 注解带明细——被取代的目标记录 id 与取代它的记录 id（r3.3 起口径，r3.4 前置生效）
        c.hold = { policyVersion: POLICY_VERSION, reason: 'unresolved', targetRecordId: tid, supersededBy: t.supersededBy ?? null, detail: 'relation-target-superseded', at: clock() };
        holds.push(c.hold);
        auditOf({ kind: 'commit', candidateId, opId, reason: 'relation-target-superseded' });
        return { kind: 'hold', reason: 'unresolved', detail: 'relation-target-superseded', targetRecordId: tid, supersededBy: t.supersededBy ?? null };
      }
    }

    // CAS 四项全等（r3.3，09 §8）：candidateVersion / evidenceHash / expectedTruthRevision（当前真相版本）/
    // 决策时刻的 expectedTruthRevision。相符 → 不重评，直接走写前复核（正常路径耗时不变）。
    // 任一不符 → 重评一次（不循环、不盲写、不改候选版本；cfg.maxCasRefresh 仅作配置兼容保留——
    // r3.3 起单次重评，返回值 refreshed ∈ {0,1}）。
    let mismatched = casMismatched(c, expected);
    let refreshed = 0;
    if (mismatched.length > 0) {
      refreshed = 1;
      // 真实重评：重跑决策（可能得出新的 reject/hold，须采用）
      const re = decide(candidateId, { opId });
      if (re.decision !== 'accept') {
        auditOf({ kind: 'commit', candidateId, opId, reason: `refresh-${re.decision}`, refreshed });
        return { kind: re.decision === 'hold' ? 'hold' : 'rejected', reason: re.reason, refreshed, ...(re.detail ? { detail: re.detail } : {}) };
      }
      // 重评仍是 accept：候选本身必须没被改写——candidateVersion / evidenceHash 仍与 expected 全等
      //（即只有真相版本一维陈旧，而重评已确认当前真相下仍可接纳）；对不上 → hold/cas-conflict，候选回 pending
      mismatched = casMismatched(c, expected);
      const contentMutated =
        expected.candidateVersion !== c.meta.version ||
        expected.evidenceHash == null ||
        expected.evidenceHash !== (c.meta.evidenceHash ?? null);
      if (contentMutated) {
        const detail = casDetail(c, expected, mismatched);
        c.state = 'pending';
        c.hold = { policyVersion: POLICY_VERSION, reason: 'cas-conflict', refreshed, ...detail, at: clock() };
        holds.push(c.hold);
        auditOf({ kind: 'commit', candidateId, opId, reason: 'cas-conflict', refreshed });
        return { kind: 'hold', reason: 'cas-conflict', refreshed, detail };
      }
    }

    // A6/r3.2/r3.4：CAS（含其前置的关系目标复查）通过后、写真相层前的复核——任一不符即抛错且不写（09 §8）。
    // 关系目标复查已前置到重评之前（r3.4，上方）；此处余下 scope / 语义键 / 证据 hash 三项。
    if (sourceScope && c.meta.scope !== sourceScope) {
      const e = new Error('E_SCOPE_MISMATCH');
      e.code = 'E_SCOPE_MISMATCH';
      throw e;
    }
    if (semanticKey(c.meta) !== c.key) {
      const e = new Error('E_CANDIDATE_MUTATED');
      e.code = 'E_CANDIDATE_MUTATED';
      throw e;
    }
    const reEv = resolveEvidence({ events: internalEvents, evidence: c.meta.evidence ?? [], snapshots, sourceId, sourceEpoch: c.meta.sourceEpoch });
    const reHash = reEv.ok ? reEv.evidence.map((e) => `${e.eventId}@${e.span.start}-${e.span.end}#${e.hash}`).join(',') : null;
    if (reHash !== (c.meta.evidenceHash ?? null)) {
      const e = new Error('E_EVIDENCE_CHANGED');
      e.code = 'E_EVIDENCE_CHANGED';
      throw e;
    }

    // 审计先行（fail-closed）
    if (auditPending.has(opId)) throw new Error('E_AUDIT_PENDING');
    auditOf({ kind: 'commit', candidateId, opId });

    // 真相层追加 = 提交点
    truthRevision += 1;
    const record = {
      recordId: `tr-${truthRevision}`,
      opId,
      candidateId,
      key: c.key,
      revision: truthRevision,
      candidateVersion: c.meta.version,
      evidenceHash: c.meta.evidenceHash ?? null,
      claim: c.meta.claimText,
      scope: c.meta.scope,
      type: c.meta.type,
      status: c.meta.status,
      assertion: c.meta.assertion,
      // r3.3：pipelineGenerated 是候选内部复校验标记，不进真相层 schema
      relations: (c.meta.relations ?? []).map(({ pipelineGenerated, ...rel }) => rel),
      trust: 'T2',
      committedAt: clock(),
    };
    truth.push(record);
    // B2：relations.supersedes 必须真正生效（01 §2 accepted──supersede──▶superseded）
    for (const rel of record.relations.filter((x) => x.kind === 'supersedes' && x.targetRecordId)) {
      const target = truth.find((t) => t.recordId === rel.targetRecordId);
      if (target) {
        target.superseded = true;
        target.supersededBy = record.recordId;
        target.supersededAt = clock();
        const tc = candidates.get(target.candidateId);
        if (tc) tc.state = 'superseded';
      }
    }
    receipts.set(opId, { recordId: record.recordId, revision: record.revision, evidenceHash: record.evidenceHash });
    c.state = 'accepted';
    return { kind: 'committed', recordId: record.recordId, revision: record.revision };
  }

  // r3.3（09 §8）：CAS 四维比对——candidateVersion / evidenceHash / expectedTruthRevision（当前真相版本）/
  // decisionExpectedTruthRevision（决策时刻）。evidenceHash 维必须显式给出（null 视为冲突，不允许降维成二元 CAS）。
  function casMismatched(c, expected) {
    const mismatched = [];
    if (expected.candidateVersion !== c.meta.version) mismatched.push('candidateVersion');
    if (expected.evidenceHash == null || expected.evidenceHash !== (c.meta.evidenceHash ?? null)) mismatched.push('evidenceHash');
    if (expected.expectedTruthRevision !== truthRevision) mismatched.push('expectedTruthRevision');
    if (expected.expectedTruthRevision !== (c.lastDecision?.expectedTruthRevision ?? null)) mismatched.push('decisionExpectedTruthRevision');
    return mismatched;
  }

  // hold 注解明细（r3.3，09 §8）：哪几维不符 + 四元组的 expected / actual 值
  function casDetail(c, expected, mismatched) {
    return {
      mismatched,
      expected: {
        candidateVersion: expected.candidateVersion,
        evidenceHash: expected.evidenceHash,
        expectedTruthRevision: expected.expectedTruthRevision,
        decisionExpectedTruthRevision: expected.expectedTruthRevision,
      },
      actual: {
        candidateVersion: c.meta.version,
        evidenceHash: c.meta.evidenceHash ?? null,
        expectedTruthRevision: truthRevision,
        decisionExpectedTruthRevision: c.lastDecision?.expectedTruthRevision ?? null,
      },
    };
  }

  const api = {
    // r3.3（09 §8）：对外 ingest 只收 {runKey, claims}——内部开关 pipelineRelations 只有 correct() 能设，
    // 抽取器传 `pipelineRelations: true` 不得绕过主体谓词校验（透传即用例变红）
    ingest: ({ runKey, claims = [] }) => ingestInternal({ runKey, claims }),
    get,
    decide,
    commit,
    semanticKey,
    truthRecords: () => structuredClone(truth),
    trustWrites: () => [],
    packInputs: () =>
      truth
        .filter((t) => !quarantined.some((q) => q.candidateId === t.candidateId))
        .filter((t) => ![...candidates.values()].some((c) => c.candidateId === t.candidateId && revoked.has(c.meta.sourceEpoch)))
        .map((t) => ({ ...structuredClone(t), sourceMark: t.trust })),
    quarantine: () => structuredClone(quarantined),
    correct,
    holdAnnotations: () => structuredClone(holds),
    auditPendingOps: () => [...auditPending],
    revokeEpoch: (epoch) => {
      revoked.add(epoch);
      return { revoked: 1 };
    },
    revokedEpochs: () => [...revoked],
    isPolicyBlocked: () => Boolean(cfg.quotaExceeded),
    truthRevision: () => truthRevision,
    reconcile: (opId) => {
      if (receipts.has(opId)) return { kind: 'noop-receipt', recordId: receipts.get(opId).recordId };
      const found = truth.find((t) => t.opId === opId);
      if (!found) {
        // 审计先行失败（真相层未追加）：解除 pending，允许原位重放（09 §8 补偿重放）
        if (auditPending.has(opId)) {
          auditPending.delete(opId);
          auditOf({ kind: 'reconcile', opId, reason: 'audit-recovered-replay-allowed' });
          return { kind: 'replay-allowed' };
        }
        return { kind: 'recovery-required', reason: 'no-record-for-op' };
      }
      const dup = truth.filter((t) => t.opId === opId);
      if (dup.length > 1) return { kind: 'recovery-required', reason: 'duplicate-records' };
      receipts.set(opId, {
        recordId: found.recordId,
        revision: found.revision,
        evidenceHash: found.evidenceHash ?? null,
      });
      auditPending.delete(opId);
      return { kind: 'receipt-repaired', recordId: found.recordId };
    },
    auditLog: () => structuredClone(audit),
  };

  // 仅测试的接口：不经决策矩阵的种子写入口 + 故障注入 + 候选篡改注入（写前复核用例的可达通道）。
  // 默认不挂载——生产管线对象上没有这些方法（r3.2 收口，09 §8）；写真相层的唯一生产入口是 commit。
  if (testHooks) {
    api.seedTruthRecord = ({ claim, scope, assertion = null }) => {
      truthRevision += 1;
      const record = {
        recordId: `tr-${truthRevision}`,
        opId: `seed-${truthRevision}`,
        candidateId: null,
        key: `${scope}\u0000${assertion?.subject ?? ''}\u0000${assertion?.predicate ?? ''}\u0000${assertion?.value ?? ''}\u0000${normalizeClaim(claim)}`,
        revision: truthRevision,
        claim,
        scope,
        assertion,
        relations: [],
        trust: 'T2',
        committedAt: clock(),
      };
      truth.push(record);
      return record;
    };
    api.failAuditOnOp = (opId) => {
      auditPending.add(opId);
    };
    api.clearAuditPending = (opId) => {
      auditPending.delete(opId);
    };
    api.forceReceiptDrift = (opId) => {
      receipts.delete(opId);
    };
    // 直接改内部候选对象（测试注入）：写前复核「语义键 / scope」两项检查的可达测试路径
    api.mutateCandidate = (candidateId, fn) => {
      const c = candidates.get(candidateId);
      if (!c) throw new Error(`E_CANDIDATE_NOT_FOUND:${candidateId}`);
      fn(c);
    };
  }
  return api;
}
