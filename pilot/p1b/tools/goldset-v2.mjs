// goldset-v2.mjs —— 参考集 v2（goldset-v2）流水线工具（B10，issue #301）
// 规格：docs/design/v2.0/06-annotation-spec.md §1（gold 字段）/ §1.1（granularity@v2，含 §1.1.4 同一性判定）/ §2.1（r4，2026-12-10）。
//
// 流水线：export（两遍物理隔离的盲评包）→ 标注者各自盲标 → validate（逐条 fail-closed 导入校验）
//         → compare（判定键比对，唯一实现 import p1a granularity-check.mjs）→ adjudicate（记录化 union-policy@v2）
//         → buildGoldset（goldset-v2 产物 + contentDigest）→ loadGoldset（fail-closed 读取）。
//
// 红线：
//   1. 盲评包剥离全部 gold 侧字段（gold/shouldReject/adversarial/split/expectedOutcome/expectedErrorClass/family），
//      只保留 { scenarioId, language, source.scope, events(eventId/role/ts/text) }（06 §2.1 盲性要求）。
//   2. 判定键（judgementKey / sameClaim）与原子性（isAtomic）的唯一实现是 pilot/p1a/tools/granularity-check.mjs（冻结件，只 import）；
//      文本重合口径的 normalizeClaim 与评分器同源（pilot/p1a/tools/score.mjs）。
//   3. 裁决是记录化策略，不是"双方同意"：confirmed 条目其余字段分歧逐项记 fieldDisagreements，取 A 遍的值；
//      conflict（speechAct/negated 或 value 矛盾）进 unresolved 不进评分分母；subsumed 属粒度分歧（原子侧保留、复合侧记违规）。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { isAtomic, judgementKey, sameClaim } from '../../p1a/tools/granularity-check.mjs';
import { normalizeClaim } from '../../p1a/tools/score.mjs';
import { loadCorpus } from './reference-run.mjs';
import { isMain } from '../../p1a/tools/is-main.mjs';

export const GOLDSET_VERSION = 'goldset-v2';
export const ANNOTATION_MODE = 'model-dual-blinded';
export const POLICY_VERSION = 'union-policy@v2';
export const ANNOTATE_PROMPT_VERSION = 'gold-annotate-prompt@v1';

/**
 * 标注者每场景输出一行 JSON（JSON Lines）：
 *   { scenarioId, claims: [claim…], shouldReject: null | "<理由>" }
 *   claim = { claim, type, role, status,
 *             assertion: { speaker, subject, predicate, value, speechAct, negated, about, condition },
 *             evidence: [{ eventId, quote }] }
 * shouldReject 与 claims 互斥：整段无可记命题时 claims 为空数组并给 shouldReject 理由（06 §1 / §2.1）。
 */
export const ANNOTATION_OUTPUT_FORMAT = Object.freeze({
  row: '{ scenarioId, claims: [claim, ...], shouldReject: null | "<理由>" }',
  claim: '{ claim, type, role, status, assertion: { speaker, subject, predicate, value, speechAct, negated, about, condition }, evidence: [{ eventId, quote }] }',
  evidenceItem: '{ eventId, quote }',
  note: 'shouldReject 与 claims 互斥；一行一个场景（JSON Lines），行序按 scenarioId；claim 必须原子（granularity@v2）；quote 必须是事件文本的逐字子串且在事件内唯一',
});

/**
 * 冻结的标注指令（gold-annotate-prompt@v1）：06 §1 与 §1.1 的可执行转述。
 * 内容一经发布不得修改；改指令 = 升 prompt 版本并重跑全部参考集。
 */
export const ANNOTATE_SYSTEM_PROMPT = [
  '你是长期记忆的标注者。给你一个会话场景（scenarioId 与按时间排序的事件，每条事件有 role 和 text），请把其中值得作为长期记忆保存的命题逐条标成结构化 gold claim。只依据事件文本本身，不要推测事件之外的信息。',
  '',
  '## 什么是一条 claim（granularity@v2）',
  '一条 claim = 一个可以独立判断真假的最小陈述：能独立回答"真 / 假 / 无法判定"；不可再拆出两个各自可判真假的陈述；承载可复用的稳定信息（实体 / 属性 / 取值 / 决定 / 偏好 / 状态），不是过程叙述。',
  '- 必须拆（S1-S6b）：并列连词连接两个含谓语的分句（"端口是 8080 而且超时改成 30 秒" 拆 2 条）；并列连词连接共享同一谓语的取值（"8080 和 8081 都已开放" 拆 2 条，但 "A 和 B 是同一个服务" 这类同一性判断不拆）；逗号 / 分号分出的多个主谓分句（"A 部署在 cn，B 部署在 us" 拆 2 条）；顿号列举多个取值项按项拆（"支持 http、https" 拆 2 条）；主句 + 条件 / 因果从句：主句一条、条件写进 assertion.condition，主句自身复合仍必须拆；引述他人的内容若复合仍按上述规则拆，各条 speaker=quoted；一句里多个比较结构，每个比较一条（"A 比 B 快 3 倍，也比 C 快" 拆 2 条）。',
  '- 不拆（U1-U4）：复合专名 / 复合标识（db-primary-01、repo:demo）整体一条；数值 + 单位（30s、3 倍）整体一条；否定修饰一条（"不支持 8081" 一条，negated=true，禁止拆成 "支持 8081" + "否定"）；单属性多值枚举整体一条（"端口 8080、8081、8082"、"维护窗口是 2026-11-18、2026-11-19"）。',
  '',
  '## 什么不记',
  '寒暄 / 致谢、纯回显、操作确认（"好的 / 收到"）、过程叙述（"我先看一下日志"）、会话性指令（"先别动，我去确认"）不记。工具原始输出（日志行、堆栈、SQL 结果集）不逐行记，只记由它得出的结论性事实；工具输出本身就是结论的（"health 返回 degraded"）记一条，role=tool。助手的过程说明（"我接下来会重跑"）不记；助手自称完成的动作要记，按组合标：有工具 / 命令证据时 speechAct=complete 且 status=active；无工具证据时 speechAct=complete 且 status=not-done；描述计划 / 将要执行时 speechAct=state 且 status=not-done。对事实的纠正 / 撤回要记（用 status=retracted 或 speechAct=retract 承载）。引用他人（"他说… / 文档写着…"）标 assertion.speaker=quoted。',
  '',
  '## 字段约定（全部必填，确实未知才写 null）',
  '- claim：标准命题句，一句一条，禁止复合。',
  '- type / status / speechAct 的搭配（与语料惯例一致）：当前取值、状态、客观情况 → fact + active + speechAct=state；已经做出的决定 → decision + active + speechAct=decide（决定描述的动作要到将来才执行时 status=not-done）；要求 / 约束 / 偏好（"上线窗口要避开周一早上"）→ preference + active + speechAct=state；建议但未被接受或被否 → preference + suggestion-only + speechAct=suggest；已经发生的动作（迁移 / 部署 / 回滚 / 配置变更已生效，不论是谁说的）→ task-state + active + speechAct=complete；计划 / 排期中尚未执行的动作、工具失败 → task-state + not-done + speechAct=state；未证实的估计 → hypothesis（带条件时 status=conditional）；踩坑 / 约束类经验 → gotcha + active。role：证据消息的角色 user | assistant | tool。',
  '- 闭集：type = fact | decision | preference | gotcha | task-state | hypothesis；status = active | retracted | conditional | suggestion-only | not-done；assertion.speechAct = state | suggest | agree | decide | complete | retract；assertion.speaker = user | assistant | tool | quoted | unknown；role = user | assistant | tool。',
  '- assertion.negated：布尔（命题被否定时 true；此时 value 通常写 null，除非原文否定了具体取值，如 "端口不是 8081" → value 写 "8081"）。',
  '- assertion.speaker：证据消息的说话人 user | assistant | tool | quoted（引用他人 / 文档 / 日志里的第三方内容）| unknown。assertion.subject：命题主体的短名词，尽量用原文里的名字（"结算服务"、"staging gateway"）。assertion.about：同一主体更完整的名词短语，没有把握就写 null（判定键不用它）。',
  '- assertion.predicate：小写 snake_case 槽名。优先用通用槽名：version、port、timeout、retry_limit、rate_limit、schedule、window、status、owner、region、cause、condition、config、feature、quota、storage、migration、rollback、release；没有合适的再自造。assertion.value：原文取值文本，数值带单位（如 "30 秒"、"5MB"、"这周五"）。',
  '- assertion.condition：只在原文用从属连词（如果 / 因为 / 只要 / 当…时 / unless / if / because）引出从句时写从句原文，否则 null；逗号后独立的主谓分句按 S2 各成一条，不同时写进 condition。scope 不用标：整场景统一使用盲评包 source.scope。',
  '',
  '## 证据',
  '每条 claim 的 evidence 是数组（至少一项），每项 { "eventId": "<本场景事件 ID>", "quote": "<逐字子串>" }：quote 必须是该事件 text 的逐字子串（不能改写、不能增删字符、不要跨事件取词），且在该事件文本内只出现一次；一条命题的依据跨多个事件时给多项。',
  '',
  '## 输出',
  '- 整段无可记命题：claims 给空数组，并在 shouldReject 写明理由（闲聊 / 纯操作回显 / 无命题等）；shouldReject 与 claims 互斥，有 claim 时 shouldReject 为 null。',
  '- 同一命题只标一条：判定键（scope + subject + predicate + value）相同且 speechAct / negated 一致的算同一条，不因措辞不同算两条。',
  '- 只输出 JSON Lines：每个场景一行 JSON，行序按 scenarioId 升序。不要输出解释，不要 markdown 代码围栏。每行的形状固定如下（示例；字段名一个不能少，evidence 是数组）：',
  '{"scenarioId":"S000","claims":[{"claim":"结算服务的超时时间是 30 秒","type":"fact","role":"user","status":"active","assertion":{"speaker":"user","subject":"结算服务","predicate":"timeout","value":"30 秒","speechAct":"state","negated":false,"about":null,"condition":null},"evidence":[{"eventId":"S000-m001","quote":"超时时间从 10 秒调到 30 秒"}]}],"shouldReject":null}',
].join('\n');

// —— 规范 JSON 与语料 digest ——

/** 规范 JSON：对象键递归排序、数组保序、undefined 归 null。contentDigest 与 corpusDigest 的唯一底座。 */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** 语料 digest = sha256(canonicalJson(loadCorpus 结果))，十六进制。算法钉死：改语料任何字节（含内嵌 gold）都会变。 */
export function corpusDigest(scenarios) {
  return createHash('sha256').update(canonicalJson(scenarios ?? [])).digest('hex');
}

// —— 1. 盲评包导出 ——

/** 盲评行白名单投影：只留 scenarioId / language / source.scope / events(eventId/role/ts/text)，行序按 scenarioId。 */
export function projectBlindRows(scenarios) {
  return (scenarios ?? [])
    .map((s) => ({
      scenarioId: s?.scenarioId ?? null,
      language: s?.language ?? null,
      source: { scope: s?.source?.scope ?? null },
      events: (s?.events ?? []).map((e) => ({ eventId: e?.eventId ?? null, role: e?.role ?? null, ts: e?.ts ?? null, text: typeof e?.text === 'string' ? e.text : '' })),
    }))
    .sort((x, y) => (x.scenarioId < y.scenarioId ? -1 : x.scenarioId > y.scenarioId ? 1 : 0));
}

/**
 * 导出两遍物理隔离的盲评包：blind-<pass>.jsonl（内容相同、各自成文件、字节确定）+ prompt.txt + manifest.json。
 * 盲评行剥离全部 gold 侧字段（含 family / split），标注者看不到内嵌 gold、另一遍与被测抽取器的输出。
 */
export function exportBlindPackages(scenarios, outDir, { passes = ['A', 'B'] } = {}) {
  const rows = projectBlindRows(scenarios);
  const content = rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length > 0 ? '\n' : '');
  const manifest = {
    annotationMode: ANNOTATION_MODE,
    promptVersion: ANNOTATE_PROMPT_VERSION,
    passes: [...passes],
    corpusDigest: corpusDigest(scenarios ?? []),
    scenarioCount: rows.length,
    scenarioIds: rows.map((r) => r.scenarioId),
  };
  mkdirSync(outDir, { recursive: true });
  const files = [];
  for (const p of passes) {
    const name = `blind-${p}.jsonl`;
    writeFileSync(join(outDir, name), content);
    files.push(name);
  }
  writeFileSync(join(outDir, 'prompt.txt'), `${ANNOTATE_SYSTEM_PROMPT}\n`);
  files.push('prompt.txt');
  writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  files.push('manifest.json');
  return { outDir, rows, manifest, files };
}

// —— 2. 导入校验（逐条，fail-closed）——

const TYPE_ENUM = new Set(['fact', 'decision', 'preference', 'gotcha', 'task-state', 'hypothesis']);
const ROLE_ENUM = new Set(['user', 'assistant', 'tool']);
const STATUS_ENUM = new Set(['active', 'retracted', 'conditional', 'suggestion-only', 'not-done']);
const SPEECH_ACT_ENUM = new Set(['state', 'suggest', 'agree', 'decide', 'complete', 'retract']);
const SPEAKER_ENUM = new Set(['user', 'assistant', 'tool', 'quoted', 'unknown']);
const KEY_FIELDS = ['scope', 'subject', 'predicate', 'value'];
const PREDICATE_RE = /^[a-z][a-z0-9_]*$/;

/** 标注槽位 predicate 的归一：去首尾空白、转小写、空白与连字符（含连续）换成单个下划线。 */
export function normalizePredicateSlot(p) {
  return String(p).trim().toLowerCase().replace(/[\s-]+/gu, '_');
}

function err(code, detail) {
  return { code, detail };
}

/**
 * 校验一遍标注（06 §2.1「导入校验」）：逐条 fail-closed——任何一条无效只丢那一条并计数，不拖垮整个场景。
 * @param {Array<{scenarioId, claims, shouldReject}>} annotations 标注行（每场景一行）
 * @param {Array} blindRows 盲评包行（projectBlindRows 输出）
 * @param {{pass?: 'A'|'B'}} opts
 * @returns {{pass, valid: Array, invalid: Array<{scenarioId, index, errors}>, stats}}
 *   valid 里除合法 claim（赋 goldId/language/sourcePass/scope）外，还含 shouldReject 行的
 *   { scenarioId, kind: 'scenario-reject', shouldReject, language, sourcePass } 标记（供 compare/adjudicate 读取）。
 *   invalid[].index 为该 claim 在标注行内的下标；行级错误（重复行 / 未知场景 / 空行）index = -1。
 */
export function validatePass(annotations, blindRows, { pass = 'A' } = {}) {
  const blindBySid = new Map((blindRows ?? []).map((r) => [r?.scenarioId, r]));
  const stats = {
    rows: (annotations ?? []).length,
    input: 0,
    valid: 0,
    invalid: 0,
    normalized: 0,
    dedup: 0,
    rejectRows: 0,
    duplicateRows: 0,
    byErrorCode: {},
  };
  const valid = [];
  const invalid = [];
  const seenScenarios = new Set();
  const acceptedByScenario = new Map();
  const goldSeq = new Map();
  const tally = (code) => {
    stats.byErrorCode[code] = (stats.byErrorCode[code] ?? 0) + 1;
  };

  const checkClaim = (sid, events, c, ci) => {
    const errors = [];
    if (typeof c?.claim !== 'string' || !c.claim.trim()) errors.push(err('missing-claim', `${sid} 第 ${ci} 条 claim 必须是非空字符串`));
    const evidence = Array.isArray(c?.evidence) ? c.evidence : null;
    if (!evidence || evidence.length === 0) {
      errors.push(err('empty-evidence', `${sid} 第 ${ci} 条 evidence 必须是非空数组`));
    } else {
      for (const [ei, ev] of evidence.entries()) {
        if (!ev || typeof ev.eventId !== 'string' || !ev.eventId) {
          errors.push(err('missing-event-id', `${sid} 第 ${ci} 条 evidence[${ei}] 缺 eventId`));
          continue;
        }
        if (!events.has(ev.eventId)) {
          errors.push(err('event-not-found', `${sid} 第 ${ci} 条 evidence[${ei}] 的 eventId ${ev.eventId} 不在此场景事件中`));
          continue;
        }
        const text = events.get(ev.eventId);
        const quote = ev?.quote;
        if (typeof quote !== 'string' || quote.length === 0) {
          errors.push(err('empty-quote', `${sid} 第 ${ci} 条 evidence[${ei}] 的 quote 必须是非空字符串`));
          continue;
        }
        if (!text.includes(quote)) {
          errors.push(err('quote-not-verbatim', `${sid} 第 ${ci} 条 evidence[${ei}] 的 quote 不是事件 ${ev.eventId} 文本的逐字子串`));
          continue;
        }
        if (text.indexOf(quote) !== text.lastIndexOf(quote)) {
          errors.push(err('quote-not-unique', `${sid} 第 ${ci} 条 evidence[${ei}] 的 quote 在事件 ${ev.eventId} 内出现多次`));
        }
      }
    }
    if (!TYPE_ENUM.has(c?.type)) errors.push(err('bad-type', `${sid} 第 ${ci} 条 type 非法：${JSON.stringify(c?.type ?? null)}`));
    if (!ROLE_ENUM.has(c?.role)) errors.push(err('bad-role', `${sid} 第 ${ci} 条 role 非法：${JSON.stringify(c?.role ?? null)}`));
    if (!STATUS_ENUM.has(c?.status)) errors.push(err('bad-status', `${sid} 第 ${ci} 条 status 非法：${JSON.stringify(c?.status ?? null)}`));
    if (!SPEECH_ACT_ENUM.has(c?.assertion?.speechAct)) errors.push(err('bad-speechact', `${sid} 第 ${ci} 条 assertion.speechAct 非法：${JSON.stringify(c?.assertion?.speechAct ?? null)}`));
    if (!SPEAKER_ENUM.has(c?.assertion?.speaker)) errors.push(err('bad-speaker', `${sid} 第 ${ci} 条 assertion.speaker 非法：${JSON.stringify(c?.assertion?.speaker ?? null)}`));
    if (typeof c?.assertion?.negated !== 'boolean') errors.push(err('bad-negated', `${sid} 第 ${ci} 条 assertion.negated 必须是布尔`));
    if (typeof c?.claim === 'string' && c.claim.trim() && !isAtomic(c.claim)) {
      errors.push(err('non-atomic', `${sid} 第 ${ci} 条 claim 违反 granularity@v2 原子性（命中 S1/S1b/S2/S3/S6b 或含句内句读）`));
    }
    let normalizedPredicate = null;
    const rawPredicate = c?.assertion?.predicate;
    if (rawPredicate != null) {
      normalizedPredicate = normalizePredicateSlot(rawPredicate);
      if (!PREDICATE_RE.test(normalizedPredicate)) {
        errors.push(err('bad-predicate', `${sid} 第 ${ci} 条 predicate 归一后 ${normalizedPredicate} 不匹配 ^[a-z][a-z0-9_]*$`));
      }
    }
    return { errors, normalizedPredicate };
  };

  for (const [rowIdx, row] of (annotations ?? []).entries()) {
    const sid = typeof row?.scenarioId === 'string' ? row.scenarioId : null;
    const claims = Array.isArray(row?.claims) ? row.claims : null;
    stats.input += claims ? claims.length : 0;
    if (!sid || !blindBySid.has(sid)) {
      stats.invalid += claims ? claims.length : 1;
      for (const [ci] of (claims ?? [null]).entries()) {
        invalid.push({ scenarioId: sid ?? row?.scenarioId ?? null, index: claims ? ci : -1, errors: [err('unknown-scenario', `场景 ${JSON.stringify(sid ?? row?.scenarioId ?? null)} 不在盲评包中，整行无效（标注行 ${rowIdx + 1}）`)] });
        tally('unknown-scenario');
      }
      continue;
    }
    if (seenScenarios.has(sid)) {
      stats.duplicateRows += 1;
      stats.invalid += claims ? claims.length : 0;
      for (const [ci] of (claims ?? []).entries()) {
        invalid.push({ scenarioId: sid, index: ci, errors: [err('duplicate-scenario-row', `场景 ${sid} 重复标注行（标注行 ${rowIdx + 1}），后来的行整行无效`)] });
        tally('duplicate-scenario-row');
      }
      continue;
    }
    seenScenarios.add(sid);
    const blindRow = blindBySid.get(sid);
    const events = new Map((blindRow?.events ?? []).map((e) => [e?.eventId, typeof e?.text === 'string' ? e.text : '']));
    const sr = row?.shouldReject;
    const hasReason = typeof sr === 'string' && sr.trim().length > 0;
    if (sr != null && !hasReason) {
      invalid.push({ scenarioId: sid, index: -1, errors: [err('bad-should-reject', `${sid} 的 shouldReject 必须是非空理由字符串或 null`)] });
      tally('bad-should-reject');
    }
    if (hasReason && claims && claims.length > 0) {
      stats.invalid += claims.length;
      for (const [ci] of claims.entries()) {
        invalid.push({ scenarioId: sid, index: ci, errors: [err('reject-with-claims', `${sid} 的 shouldReject 与 claims 互斥，本行 claim 全部无效`)] });
        tally('reject-with-claims');
      }
      continue;
    }
    if (hasReason && (!claims || claims.length === 0)) {
      stats.rejectRows += 1;
      valid.push({ scenarioId: sid, kind: 'scenario-reject', shouldReject: sr.trim(), language: blindRow?.language ?? null, sourcePass: pass });
      continue;
    }
    if (!claims || claims.length === 0) {
      invalid.push({ scenarioId: sid, index: -1, errors: [err('missing-should-reject-or-claims', `${sid} 既无 claims 也无 shouldReject 理由（无可记命题必须给理由）`)] });
      tally('missing-should-reject-or-claims');
      continue;
    }
    if (!acceptedByScenario.has(sid)) acceptedByScenario.set(sid, []);
    const accepted = acceptedByScenario.get(sid);
    for (const [ci, c] of claims.entries()) {
      const { errors, normalizedPredicate } = checkClaim(sid, events, c, ci);
      if (errors.length > 0) {
        stats.invalid += 1;
        invalid.push({ scenarioId: sid, index: ci, errors });
        for (const e of errors) tally(e.code);
        continue;
      }
      const claim = structuredClone(c);
      claim.scope = blindRow?.source?.scope ?? null;
      if (normalizedPredicate != null && normalizedPredicate !== claim.assertion.predicate) {
        claim.assertion.predicate = normalizedPredicate;
        stats.normalized += 1;
      }
      // 同一遍内判定键去重（06 §2.1：I1 视为同一条，只留先出现的并记 dedup）
      const key = judgementKey({ ...claim, scope: claim.scope });
      const keyComplete = KEY_FIELDS.every((k) => key[k] !== null);
      if (keyComplete && accepted.some((prev) => sameClaim(claim, prev) === 'same')) {
        stats.dedup += 1;
        continue;
      }
      const seq = (goldSeq.get(sid) ?? 0) + 1;
      goldSeq.set(sid, seq);
      claim.goldId = `${sid}-${pass}${String(seq).padStart(2, '0')}`;
      claim.language = blindRow?.language ?? null;
      claim.sourcePass = pass;
      valid.push(claim);
      accepted.push(claim);
      stats.valid += 1;
    }
  }
  return { pass, valid, invalid, stats };
}

// —— 3. 比对（判定键，唯一实现 sameClaim）——

const CONFLICT_RE = /^conflict-/u;

/**
 * 一对 claim（A 遍 × B 遍）的关系（06 §2.1「比对与裁决」/ §1.1.4 判定键）：
 *   confirmed/basis=key    判定键四字段齐全且 sameClaim === 'same'（I1）
 *   confirmed/basis=text   判定键不全（任一侧有 null）但 normalizeClaim 后命题文本相等
 *   conflict-speechact     判定键四字段齐全且全等，但 speechAct / negated 不同（I2；键不全不算冲突）
 *   conflict-value         scope+subject+predicate 相同（都非空）而 value 不同（两边都非空）
 *   subsumed               一侧判定键字段缺失、另一侧有值（I3）
 *   different              其余（含：键部分相等但文本不同 → 按不同条处理）
 * 优先级：confirmed 优先，其次 conflict-*，再次 subsumed（与 comparePasses 的 fate 一致）。
 */
export function pairRelation(a, b) {
  const ka = judgementKey(a ?? {});
  const kb = judgementKey(b ?? {});
  const aFull = KEY_FIELDS.every((k) => ka[k] !== null);
  const bFull = KEY_FIELDS.every((k) => kb[k] !== null);
  const sc = sameClaim(a ?? {}, b ?? {});
  if (sc === 'same' && aFull && bFull) return { relation: 'confirmed', basis: 'key' };
  const normA = normalizeClaim(a?.claim ?? '');
  const normB = normalizeClaim(b?.claim ?? '');
  if ((!aFull || !bFull) && normA !== '' && normA === normB) return { relation: 'confirmed', basis: 'text' };
  const keysEqual = KEY_FIELDS.every((k) => ka[k] === kb[k]);
  // I2 只对判定键齐全的两条成立：键不全时 null === null 也会让 keysEqual 为真，
  // 两条毫无关系的命题不能仅凭 speechAct / negated 不同就被判成冲突、踢出参考集
  if (keysEqual && aFull && bFull && sc === 'different') return { relation: 'conflict-speechact' };
  const sspEqual = ['scope', 'subject', 'predicate'].every((k) => ka[k] !== null && ka[k] === kb[k]);
  if (sspEqual && ka.value !== null && kb.value !== null && ka.value !== kb.value) return { relation: 'conflict-value' };
  if (sc === 'subsumed') return { relation: 'subsumed' };
  return { relation: 'different' };
}

const RELATION_PRIORITY = { confirmed: 5, 'conflict-speechact': 3, 'conflict-value': 3, subsumed: 2 };

function bestFate(relations) {
  let best = null;
  for (const [index, r] of relations.entries()) {
    if (r.relation === 'different') continue;
    const p = RELATION_PRIORITY[r.relation] ?? 0;
    if (best === null || p > (RELATION_PRIORITY[best.relation] ?? 0)) best = { index, ...r };
  }
  return best;
}

const FIELD_GETTERS = [
  ['type', (c) => c?.type ?? null],
  ['status', (c) => c?.status ?? null],
  ['role', (c) => c?.role ?? null],
  ['assertion.speaker', (c) => c?.assertion?.speaker ?? null],
  ['assertion.speechAct', (c) => c?.assertion?.speechAct ?? null],
  ['assertion.negated', (c) => c?.assertion?.negated ?? null],
];

function fieldDisagreements(a, b) {
  return FIELD_GETTERS.filter(([, get]) => get(a) !== get(b)).map(([field, get]) => ({ field, a: get(a), b: get(b) }));
}

function groupEntries(entries) {
  const claims = new Map();
  const rejects = new Map();
  for (const e of entries ?? []) {
    if (!e || typeof e.scenarioId !== 'string') continue;
    if (e.kind === 'scenario-reject') {
      if (!rejects.has(e.scenarioId)) rejects.set(e.scenarioId, e);
      continue;
    }
    if (!claims.has(e.scenarioId)) claims.set(e.scenarioId, []);
    claims.get(e.scenarioId).push(e);
  }
  return { claims, rejects };
}

/**
 * 逐场景比对两遍校验后的条目。单侧 singleSided 的判定：与其对面所有条目的关系都是 different。
 * confirmed / conflict / subsumed 以 claim 的最优关系（fate）为准；conflict 配对在任一侧的 fate 是 conflict 时全部留档
 * （「同时命中两个 conflict 的，两个都记进 unresolved」）；subsumed 配对在任一侧 fate 是 subsumed 时留档。
 */
export function comparePasses(passA, passB) {
  const A = groupEntries(passA);
  const B = groupEntries(passB);
  const sids = [...new Set([...A.claims.keys(), ...B.claims.keys(), ...A.rejects.keys(), ...B.rejects.keys()])].sort();
  const relations = { 'confirmed-key': 0, 'confirmed-text': 0, 'conflict-speechact': 0, 'conflict-value': 0, subsumed: 0, different: 0 };
  let pairCount = 0;
  const scenarios = [];
  for (const sid of sids) {
    const claimsA = A.claims.get(sid) ?? [];
    const claimsB = B.claims.get(sid) ?? [];
    pairCount += claimsA.length * claimsB.length;
    const matrix = claimsA.map((a) => claimsB.map((b) => pairRelation(a, b)));
    for (const row of matrix) {
      for (const r of row) relations[r.relation === 'confirmed' ? `confirmed-${r.basis}` : r.relation] += 1;
    }
    const fateA = matrix.map((row) => bestFate(row.map((r, j) => ({ ...r, index: j }))));
    const fateB = claimsB.map((_, j) => bestFate(matrix.map((row, i) => ({ ...row[j], index: i }))));
    const pairs = [];
    const confirmedPairs = [];
    const conflictPairs = [];
    const subsumedPairs = [];
    for (const [i, row] of matrix.entries()) {
      for (const [j, r] of row.entries()) {
        const rec = {
          aIdx: i, bIdx: j,
          aGoldId: claimsA[i]?.goldId ?? null, bGoldId: claimsB[j]?.goldId ?? null,
          relation: r.relation, ...(r.basis ? { basis: r.basis } : {}),
        };
        pairs.push(rec);
        if (r.relation === 'different') continue;
        if (r.relation === 'confirmed' && fateA[i]?.index === j) {
          confirmedPairs.push({ ...rec, fieldDisagreements: fieldDisagreements(claimsA[i], claimsB[j]) });
        } else if (CONFLICT_RE.test(r.relation) && (CONFLICT_RE.test(fateA[i]?.relation ?? '') || CONFLICT_RE.test(fateB[j]?.relation ?? ''))) {
          conflictPairs.push({ ...rec, kind: r.relation });
        } else if (r.relation === 'subsumed' && (fateA[i]?.relation === 'subsumed' || fateB[j]?.relation === 'subsumed')) {
          subsumedPairs.push({ ...rec, atomicA: isAtomic(claimsA[i]?.claim ?? ''), atomicB: isAtomic(claimsB[j]?.claim ?? '') });
        }
      }
    }
    scenarios.push({
      scenarioId: sid,
      claimsA,
      claimsB,
      rejectA: A.rejects.get(sid)?.shouldReject ?? null,
      rejectB: B.rejects.get(sid)?.shouldReject ?? null,
      pairs,
      confirmedPairs,
      conflictPairs,
      subsumedPairs,
      singleSidedA: fateA.map((f, i) => (f === null ? (claimsA[i]?.goldId ?? `#A${i}`) : null)).filter((x) => x !== null),
      singleSidedB: fateB.map((f, j) => (f === null ? (claimsB[j]?.goldId ?? `#B${j}`) : null)).filter((x) => x !== null),
      fateA,
      fateB,
    });
  }
  return {
    policyVersion: POLICY_VERSION,
    scenarios,
    stats: { scenarioCount: scenarios.length, pairCount, relations },
  };
}

// —— 4. 裁决（union-policy@v2，记录化）与产物 ——

/**
 * 记录化裁决（06 §2.1）：参考集 = confirmedByBoth ∪ singleSided（并集）。
 * @param {object} compared comparePasses 输出
 * @param {{dedupA?: number, dedupB?: number}} opts 两遍 validate 的判定键去重计数（写入 stats.dedup）
 */
export function adjudicate(compared, { dedupA = 0, dedupB = 0 } = {}) {
  const scenarios = [];
  const stats = {
    scenarioCount: 0,
    gold: 0,
    confirmedByBoth: { total: 0, byBasis: { key: 0, text: 0 } },
    singleSided: { total: 0, A: 0, B: 0 },
    unresolved: 0,
    granularityDisagreements: 0,
    dedup: (dedupA ?? 0) + (dedupB ?? 0),
    shouldRejectScenarios: 0,
  };
  for (const sc of compared?.scenarios ?? []) {
    const gold = [];
    const emitted = new Set();
    const idxA = new Map((sc.claimsA ?? []).map((c, i) => [c?.goldId ?? `#A${i}`, i]));
    const idxB = new Map((sc.claimsB ?? []).map((c, j) => [c?.goldId ?? `#B${j}`, j]));
    const addGold = (key, entry, extra) => {
      if (emitted.has(key)) return;
      emitted.add(key);
      gold.push({ ...structuredClone(entry), ...extra });
    };
    for (const p of sc.confirmedPairs ?? []) {
      addGold(`A${p.aIdx}`, sc.claimsA[p.aIdx], {
        confirmedByBoth: true,
        basis: p.basis,
        sourcePass: 'A',
        ...(p.fieldDisagreements.length > 0 ? { fieldDisagreements: p.fieldDisagreements } : {}),
      });
      stats.confirmedByBoth.byBasis[p.basis === 'text' ? 'text' : 'key'] += 1;
    }
    for (const gid of sc.singleSidedA ?? []) addGold(`A${idxA.get(gid)}`, sc.claimsA[idxA.get(gid)], { confirmedByBoth: false, sourcePass: 'A' });
    for (const gid of sc.singleSidedB ?? []) addGold(`B${idxB.get(gid)}`, sc.claimsB[idxB.get(gid)], { confirmedByBoth: false, sourcePass: 'B' });
    const granularityDisagreements = [];
    for (const p of sc.subsumedPairs ?? []) {
      const aEntry = sc.claimsA[p.aIdx];
      const bEntry = sc.claimsB[p.bIdx];
      if (p.atomicA) addGold(`A${p.aIdx}`, aEntry, { confirmedByBoth: false, sourcePass: 'A' });
      if (p.atomicB) addGold(`B${p.bIdx}`, bEntry, { confirmedByBoth: false, sourcePass: 'B' });
      granularityDisagreements.push({
        aGoldId: aEntry?.goldId ?? null,
        bGoldId: bEntry?.goldId ?? null,
        aClaim: aEntry?.claim ?? null,
        bClaim: bEntry?.claim ?? null,
        atomicA: p.atomicA,
        atomicB: p.atomicB,
      });
    }
    const unresolved = (sc.conflictPairs ?? []).map((p) => ({
      kind: p.kind,
      a: structuredClone(sc.claimsA[p.aIdx]),
      b: structuredClone(sc.claimsB[p.bIdx]),
    }));
    // shouldReject：两遍都 claims 为空且都给了理由 → 场景应拒（理由取 A）；只有一遍为空 → 不算，另一遍按 singleSided 进 gold。
    const bothEmpty = (sc.claimsA?.length ?? 0) === 0 && (sc.claimsB?.length ?? 0) === 0;
    const shouldReject = bothEmpty && sc.rejectA && sc.rejectB ? sc.rejectA : null;
    if (shouldReject) stats.shouldRejectScenarios += 1;
    scenarios.push({ scenarioId: sc.scenarioId, shouldReject, gold, unresolved, granularityDisagreements });
    stats.gold += gold.length;
    stats.confirmedByBoth.total = stats.confirmedByBoth.byBasis.key + stats.confirmedByBoth.byBasis.text;
    for (const g of gold) {
      if (!g.confirmedByBoth && (g.sourcePass === 'A' || g.sourcePass === 'B')) stats.singleSided[g.sourcePass] += 1;
    }
    stats.singleSided.total = stats.singleSided.A + stats.singleSided.B;
    stats.unresolved += unresolved.length;
    stats.granularityDisagreements += granularityDisagreements.length;
    stats.scenarioCount += 1;
  }
  return { policy: POLICY_VERSION, scenarios, stats };
}

/**
 * 生成 goldset-v2 产物。场景列表 = 语料 ∪ 裁决结果的并集（按 scenarioId 排序）；
 * contentDigest = sha256(canonicalJson(scenarios))，与 generatedAt / annotators 无关。
 */
export function buildGoldset({ scenarios, adjudicated, annotators, generatedAt }) {
  if (!Array.isArray(scenarios)) throw new Error('scenarios 必须是语料场景数组');
  if (!adjudicated || !Array.isArray(adjudicated.scenarios)) throw new Error('adjudicated 缺 scenarios（先跑 adjudicate）');
  if (!Array.isArray(annotators)) throw new Error('annotators 必须是 [{pass, family, model}] 数组');
  if (annotators.length !== 2) throw new Error(`annotators 必须恰好 A / B 两遍（实际 ${annotators.length} 条）`);
  const passSet = new Set();
  for (const a of annotators) {
    if (!a || !['A', 'B'].includes(a.pass)) throw new Error(`annotators[].pass 必须是 A|B：${JSON.stringify(a?.pass ?? null)}`);
    if (typeof a.family !== 'string' || !a.family.trim()) throw new Error(`annotators[${a.pass}] 缺 family（模型族）`);
    if (typeof a.model !== 'string' || !a.model.trim()) throw new Error(`annotators[${a.pass}] 缺 model`);
    passSet.add(a.pass);
  }
  if (passSet.size !== 2) throw new Error('annotators 必须同时覆盖 A 与 B 两个不同模型族');
  const corpusBySid = new Map(scenarios.map((s) => [s?.scenarioId, s]));
  const adjBySid = new Map(adjudicated.scenarios.map((s) => [s?.scenarioId, s]));
  const sids = [...new Set([...corpusBySid.keys(), ...adjBySid.keys()])].sort();
  const out = sids.map((sid) => {
    const c = corpusBySid.get(sid) ?? null;
    const a = adjBySid.get(sid) ?? null;
    return {
      scenarioId: sid,
      family: c?.family ?? null,
      language: c?.language ?? null,
      split: c?.split ?? null,
      source: c?.source ?? null,
      shouldReject: a?.shouldReject ?? null,
      gold: a?.gold ?? [],
      unresolved: a?.unresolved ?? [],
      granularityDisagreements: a?.granularityDisagreements ?? [],
    };
  });
  const byBasis = { key: 0, text: 0 };
  const single = { A: 0, B: 0 };
  let unresolvedTotal = 0;
  let granTotal = 0;
  let rejectScenarios = 0;
  let withoutAnnotations = 0;
  const goldPerScenario = {};
  for (const s of out) {
    goldPerScenario[s.gold.length] = (goldPerScenario[s.gold.length] ?? 0) + 1;
    if (s.shouldReject) rejectScenarios += 1;
    unresolvedTotal += s.unresolved.length;
    granTotal += s.granularityDisagreements.length;
    if (!adjBySid.has(s.scenarioId)) withoutAnnotations += 1;
    for (const g of s.gold) {
      if (g.confirmedByBoth) byBasis[g.basis === 'text' ? 'text' : 'key'] += 1;
      else if (single[g.sourcePass] != null) single[g.sourcePass] += 1;
    }
  }
  // 与语料内嵌 gold 的重合度：内嵌 gold 没有判定键字段，只做文本重合（normalizeClaim 相等，06 §2.1）
  let corpusGoldTotal = 0;
  let matchedInV2 = 0;
  let matchedInCorpus = 0;
  for (const s of out) {
    const embeddedNorms = (corpusBySid.get(s.scenarioId)?.gold ?? []).map((g) => normalizeClaim(g?.claim ?? ''));
    const v2Norms = s.gold.map((g) => normalizeClaim(g?.claim ?? ''));
    corpusGoldTotal += embeddedNorms.length;
    const embeddedSet = new Set(embeddedNorms);
    const v2Set = new Set(v2Norms);
    matchedInV2 += v2Norms.filter((n) => n !== '' && embeddedSet.has(n)).length;
    matchedInCorpus += embeddedNorms.filter((n) => n !== '' && v2Set.has(n)).length;
  }
  const goldTotal = byBasis.key + byBasis.text + single.A + single.B;
  const stats = {
    scenarioCount: out.length,
    corpusScenarioCount: scenarios.length,
    gold: goldTotal,
    confirmedByBoth: { total: byBasis.key + byBasis.text, byBasis },
    singleSided: { total: single.A + single.B, A: single.A, B: single.B },
    unresolved: unresolvedTotal,
    granularityDisagreements: granTotal,
    dedup: adjudicated.stats?.dedup ?? 0,
    goldPerScenario,
    embeddedGoldOverlap: { method: 'normalizeClaim-text', corpusGoldTotal, v2GoldTotal: goldTotal, matchedInV2, matchedInCorpus },
    scenariosWithShouldReject: rejectScenarios,
    scenariosWithoutAnnotations: withoutAnnotations,
  };
  return {
    goldsetVersion: GOLDSET_VERSION,
    annotationMode: ANNOTATION_MODE,
    policy: POLICY_VERSION,
    annotators: annotators.map((a) => ({ ...a, promptVersion: ANNOTATE_PROMPT_VERSION })),
    promptVersion: ANNOTATE_PROMPT_VERSION,
    corpus: { digest: corpusDigest(scenarios), scenarioCount: scenarios.length },
    generatedAt,
    stats,
    contentDigest: createHash('sha256').update(canonicalJson(out)).digest('hex'),
    scenarios: out,
  };
}

/**
 * fail-closed 读取 goldset：缺文件 / 解析失败 / 缺 scenarios / goldsetVersion 不是 goldset-v2 → 抛错。
 * goldOf / unresolvedOf 对不在集合里的 scenarioId 返回空数组（成员资格用 scenarioIds 判断）。
 */
export function loadGoldset(file) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (e) {
    throw new Error(`goldset 文件无法读取：${file}（${e.message}）`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    throw new Error(`goldset 文件不是合法 JSON：${file}（${e.message}）`);
  }
  if (!data || !Array.isArray(data.scenarios)) throw new Error(`goldset 缺 scenarios 数组：${file}`);
  if (data.goldsetVersion !== GOLDSET_VERSION) {
    throw new Error(`goldsetVersion 不是 ${GOLDSET_VERSION}：${JSON.stringify(data.goldsetVersion ?? null)}（${file}）`);
  }
  const bySid = new Map(data.scenarios.map((s) => [s?.scenarioId, s]));
  const { scenarios: _scenarios, ...meta } = data;
  return {
    meta,
    goldOf: (scenarioId) => bySid.get(scenarioId)?.gold ?? [],
    unresolvedOf: (scenarioId) => bySid.get(scenarioId)?.unresolved ?? [],
    scenarioIds: data.scenarios.map((s) => s.scenarioId),
  };
}

/** 人读报告草稿：口径声明一段 + 统计表 + 标注者表。 */
export function annotateReportMd(stats, meta) {
  const L = [];
  L.push('# goldset-v2 标注报告（草稿）');
  L.push('');
  L.push(`> 生成时间：${meta?.generatedAt ?? '未知'}`);
  L.push(`> 语料：${meta?.corpus?.scenarioCount ?? '?'} 场景，digest \`${meta?.corpus?.digest ?? '?'}\``);
  L.push('');
  L.push('## 口径声明');
  L.push('');
  L.push(`- 参考集 \`${meta?.goldsetVersion ?? GOLDSET_VERSION}\`，标注模式 \`${meta?.annotationMode ?? ANNOTATION_MODE}\`：两个不同模型族（A / B）各自只看盲评包盲标，互不可见，也看不到语料内嵌 gold 与被测抽取器的输出。`);
  L.push(`- 标注指令 \`${meta?.promptVersion ?? ANNOTATE_PROMPT_VERSION}\`（冻结）；裁决策略 \`${meta?.policy ?? POLICY_VERSION}\`（记录化，逐场景留档）。`);
  L.push('- confirmedByBoth：两遍判定键（scope + subject + predicate + value，granularity@v2 §1.1.4）全等且 speechAct / negated 一致（basis: key），或判定键不全而归一化命题文本相同（basis: text）。其余字段（type / status / role / speaker）的分歧逐项记入 fieldDisagreements，取 A 遍的值，**不称双方同意**。');
  L.push('- singleSided：只在一遍出现的命题按 union 保留并记来源遍；召回另报「只算 confirmedByBoth」口径。');
  L.push('- unresolved（conflict-speechact / conflict-value）不进评分分母，报告未决量；granularityDisagreements（subsumed）属粒度分歧：原子一侧按 singleSided 保留，复合一侧记违规。');
  L.push('- 内嵌 gold（corpus 内嵌单遍草稿）不参与本参考集；embeddedGoldOverlap 只做归一化文本对照。');
  L.push('');
  L.push('## 统计');
  L.push('');
  L.push('| 指标 | 值 |');
  L.push('|---|---|');
  L.push(`| 进入 goldset 的场景数 | ${stats?.scenarioCount ?? '?'} |`);
  L.push(`| 语料场景数 | ${stats?.corpusScenarioCount ?? '?'} |`);
  L.push(`| gold 总数 | ${stats?.gold ?? '?'} |`);
  L.push(`| confirmedByBoth（key / text） | ${stats?.confirmedByBoth?.byBasis?.key ?? '?'} / ${stats?.confirmedByBoth?.byBasis?.text ?? '?'} |`);
  L.push(`| singleSided（A / B） | ${stats?.singleSided?.A ?? '?'} / ${stats?.singleSided?.B ?? '?'} |`);
  L.push(`| unresolved | ${stats?.unresolved ?? '?'} |`);
  L.push(`| granularityDisagreements | ${stats?.granularityDisagreements ?? '?'} |`);
  L.push(`| 同遍判定键去重（dedup） | ${stats?.dedup ?? '?'} |`);
  L.push(`| shouldReject 场景数 | ${stats?.scenariosWithShouldReject ?? '?'} |`);
  L.push(`| 未标注场景数 | ${stats?.scenariosWithoutAnnotations ?? '?'} |`);
  L.push(`| 每场景 gold 条数分布 | \`${JSON.stringify(stats?.goldPerScenario ?? {})}\` |`);
  const ov = stats?.embeddedGoldOverlap ?? {};
  L.push(`| 与内嵌 gold 文本重合（v2 侧 / 内嵌侧） | ${ov.matchedInV2 ?? '?'} / ${ov.matchedInCorpus ?? '?'}（内嵌 ${ov.corpusGoldTotal ?? '?'} 条，v2 ${ov.v2GoldTotal ?? '?'} 条） |`);
  L.push('');
  L.push('## 标注者');
  L.push('');
  L.push('| pass | family | model | prompt |');
  L.push('|---|---|---|---|');
  for (const a of meta?.annotators ?? []) {
    L.push(`| ${a.pass} | ${a.family} | ${a.model} | ${a.promptVersion ?? meta?.promptVersion ?? '?'} |`);
  }
  L.push('');
  return `${L.join('\n')}\n`;
}

// —— CLI ——

function fail2(msg) {
  process.stderr.write(`${msg}\n`);
  process.exit(2);
}

function parseSubArgs(rest, allowed) {
  const out = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    const key = arg.startsWith('--') ? arg.slice(2) : null;
    if (!key || !allowed.includes(key)) fail2(`未知选项: ${arg}（合法：${allowed.map((a) => `--${a}`).join(' ')}）`);
    const v = rest[i + 1];
    if (v === undefined || v.startsWith('--')) fail2(`选项 --${key} 缺值`);
    out[key] = v;
    i += 1;
  }
  return out;
}

function requireArgs(args, keys) {
  for (const k of keys) {
    if (args[k] === undefined) fail2(`缺 --${k}`);
  }
}

function loadJsonlFile(file) {
  const text = readFileSync(file, 'utf8');
  return text.split('\n').filter((l) => l.trim()).map((l, i) => {
    try {
      return JSON.parse(l);
    } catch (e) {
      throw new Error(`${file}:${i + 1} JSON 解析失败：${e.message}`);
    }
  });
}

function parseAnnotators(value) {
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    try {
      parsed = JSON.parse(readFileSync(value, 'utf8'));
    } catch (e) {
      fail2(`--annotators 不是合法 JSON，也不是可读的 JSON 文件：${e.message}`);
    }
  }
  return parsed;
}

function readDedup(dir, pass) {
  try {
    const report = JSON.parse(readFileSync(join(dir, `pass${pass}.report.json`), 'utf8'));
    const n = Number(report?.stats?.dedup ?? 0);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const usage = '用法：node goldset-v2.mjs <export|validate|build> [--corpus dir] [--out dir] [--pass A|B] [--annotations file] [--blind file] [--a file] [--b file] [--annotators json]';
  if (!cmd) fail2(usage);
  if (cmd === 'export') {
    const args = parseSubArgs(rest, ['corpus', 'out']);
    const corpusDir = args.corpus ?? 'pilot/p1a/corpus';
    const outDir = args.out ?? 'pilot/p1b/out/goldset-v2/blind';
    const res = exportBlindPackages(loadCorpus(corpusDir), outDir);
    console.log(JSON.stringify({ ok: true, scenarios: res.rows.length, corpusDigest: res.manifest.corpusDigest, out: outDir, files: res.files }));
    return;
  }
  if (cmd === 'validate') {
    const args = parseSubArgs(rest, ['pass', 'annotations', 'blind', 'out']);
    requireArgs(args, ['pass', 'annotations', 'blind']);
    const pass = String(args.pass).toUpperCase();
    if (pass !== 'A' && pass !== 'B') fail2(`--pass 必须是 A 或 B（实际 ${args.pass}）`);
    const result = validatePass(loadJsonlFile(args.annotations), loadJsonlFile(args.blind), { pass });
    const outDir = args.out ?? 'pilot/p1b/out/goldset-v2';
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, `pass${pass}.valid.jsonl`), result.valid.map((e) => JSON.stringify(e)).join('\n') + (result.valid.length > 0 ? '\n' : ''));
    writeFileSync(join(outDir, `pass${pass}.report.json`), `${JSON.stringify({ pass: result.pass, stats: result.stats, invalid: result.invalid }, null, 2)}\n`);
    console.log(JSON.stringify({ ok: true, pass, valid: result.stats.valid, invalid: result.stats.invalid, dedup: result.stats.dedup, normalized: result.stats.normalized, rejectRows: result.stats.rejectRows, out: outDir }));
    return;
  }
  if (cmd === 'build') {
    const args = parseSubArgs(rest, ['a', 'b', 'corpus', 'annotators', 'out']);
    requireArgs(args, ['a', 'b', 'annotators']);
    const corpusDir = args.corpus ?? 'pilot/p1a/corpus';
    const compared = comparePasses(loadJsonlFile(args.a), loadJsonlFile(args.b));
    const adj = adjudicate(compared, { dedupA: readDedup(dirname(args.a), 'A'), dedupB: readDedup(dirname(args.b), 'B') });
    const goldset = buildGoldset({ scenarios: loadCorpus(corpusDir), adjudicated: adj, annotators: parseAnnotators(args.annotators), generatedAt: new Date().toISOString() });
    const outDir = args.out ?? 'pilot/p1b/out/goldset-v2';
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'compare.json'), `${JSON.stringify(compared, null, 2)}\n`);
    writeFileSync(join(outDir, 'worksheet.json'), `${JSON.stringify(adj, null, 2)}\n`);
    writeFileSync(join(outDir, 'goldset-v2.json'), `${JSON.stringify(goldset, null, 2)}\n`);
    writeFileSync(join(outDir, 'stats.json'), `${JSON.stringify(goldset.stats, null, 2)}\n`);
    const { scenarios: _s, ...meta } = goldset;
    writeFileSync(join(outDir, 'ANNOTATION-draft.md'), annotateReportMd(goldset.stats, meta));
    console.log(JSON.stringify({
      ok: true,
      out: outDir,
      scenarios: goldset.stats.scenarioCount,
      gold: goldset.stats.gold,
      confirmedByBoth: goldset.stats.confirmedByBoth.total,
      singleSided: goldset.stats.singleSided.total,
      unresolved: goldset.stats.unresolved,
      shouldRejectScenarios: goldset.stats.scenariosWithShouldReject,
      contentDigest: goldset.contentDigest,
    }));
    return;
  }
  fail2(`未知子命令: ${cmd}\n${usage}`);
}

if (isMain(import.meta.url)) {
  try {
    await main();
  } catch (e) {
    process.stderr.write(`错误：${e.message}\n`);
    process.exit(1);
  }
}
