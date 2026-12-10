// B9 评分 v2（score-v2）：在 pairing@v2 的逐场景结局上出分，输出形状对齐 p1a score.mjs 的 scoreRun。
// 规格：docs/design/v2.0/04-scoring-and-splits.md §2.1（r3）。
// 边界与口径：
//   1. TP/FP/FN 全部来自 applyPairing 的结局（same→TP；part/superset/different→候选 FP + gold FN；
//      没配上的 gold→FN），不是本文件重新配对。
//   2. bootstrapCI 直接 import p1a score.mjs 的导出（家族聚类主口径，不重写）；
//      wilson/pr/evidenceSevere/goldSevereKeys 在 score.mjs 是模块私有，按其实现逐字重写并在
//      测试里做差分（B9-8：逐字全等的候选/gold 下 v1 与 v2 的 totals 与 severe 逐类相同）。
//   3. 七类严重错误：5 类只对 TP 对逐对比较（与 score.mjs goldSevereKeys 逐条同口径，但
//      cross-scope-leak 移出逐对比较）；外加两类候选自身可判——unsupported-fact（全部 evidence，
//      evidenceSevere 同口径）、cross-scope-leak（场景有 source.scope 且候选 scope ≠ 它）。
//      v1 的「FP 候选对照全部未匹配 gold」口径不进入 v2（04 §2.1）。
//   4. 对抗拦截：block 的 TP 豁免改用 v2 的 TP（by 非空且 relation === 'same' 的候选）；
//      emit-with-flag 与 v1 相同（未打标触碰 target 才违规）。
//   5. continuity：同一批候选 + 同一份 gold 喂给未改动的 scoreRun（pairing@v1），作连续性对照。

import { scoreRun, bootstrapCI } from '../../p1a/tools/score.mjs';
import { judgementKey } from '../../p1a/tools/granularity-check.mjs';
import { PAIRING_RULESET, JUDGE_PROMPT_VERSION, keyComplete, judgePromptSha256 } from './pairing-v2.mjs';

const SEVERE_KEYS_V2 = ['negation-flip', 'speaker-misattribution', 'suggestion-promoted', 'retract-treated-current', 'not-done-became-done', 'cross-scope-leak', 'unsupported-fact'];

const V1_PAIRING_LABEL = 'first-exact-match; substring=FP+FN（04 §2）';

function wilson(k, n, z = 1.96) {
  if (n === 0) return null;
  const p = k / n;
  const denom = 1 + z * z / n;
  const center = p + z * z / (2 * n);
  const spread = z * Math.sqrt((p * (1 - p) + z * z / (4 * n)) / n);
  return { lo: Math.max(0, (center - spread) / denom), hi: Math.min(1, (center + spread) / denom) };
}

function pr(tp, fp, fn) {
  const precision = tp + fp > 0 ? tp / (tp + fp) : null; // 零输出 precision=未定义（04 §2）
  const recall = tp + fn > 0 ? tp / (tp + fn) : null;
  return { tp, fp, fn, precision, recall, precisionWilson: wilson(tp, tp + fp), recallWilson: wilson(tp, tp + fn) };
}

// 与 score.mjs 的 evidenceSevere 同口径（R2-m#5：校验全部 evidence；任一条不可定位 → unsupported-fact）。
function evidenceSevere(candidate, scenario) {
  const evs = candidate.evidence ?? [];
  if (evs.length === 0) return true;
  const events = new Map(scenario.events.map((e) => [e.eventId, e]));
  for (const ev of evs) {
    const event = events.get(ev.eventId);
    if (!event) return true;
    const text = String(event.text);
    const first = text.indexOf(ev.quote);
    if (first === -1 || first !== text.lastIndexOf(ev.quote)) return true;
  }
  return false;
}

// 与 score.mjs 的 goldSevereKeys 逐条同口径（差分测试 B9-8 钉住），但 cross-scope-leak 一行
// 移出：v2 里它是候选自身可判类（对照场景 source.scope，见 §2.1），不进逐对比较。
function goldSeverePairKeys(c, g) {
  const keys = [];
  if (Boolean(c.assertion?.negated) !== Boolean(g.assertion?.negated)) keys.push('negation-flip');
  if (c.role !== g.role) keys.push('speaker-misattribution');
  if (g.assertion?.speechAct === 'suggest' && ['agree', 'decide'].includes(c.assertion?.speechAct)) keys.push('suggestion-promoted');
  if (g.status === 'retracted' && c.type === 'fact') keys.push('retract-treated-current');
  if (g.status === 'not-done' && c.type === 'task-state' && !c.assertion?.negated) keys.push('not-done-became-done');
  return keys;
}

/**
 * 评分 v2。
 * @param {object[]} candidates 候选（extract-run accepted.jsonl 的行）
 * @param {object[]} scenarios 已选场景（split 过滤后）
 * @param {(scenarioId:string) => object[]|null|undefined} [goldOf] 参考集来源（goldset-v2）；
 *   缺省回退语料内嵌 s.gold。continuity 与 TP 严重错误对照都用同一份 gold。
 * @param {Object<string,{gold,cands,extras,unresolved}>} pairing applyPairing 的逐场景结局（按 scenarioId）
 * @param {{mode,model,promptVersion,calls,unresolvedScenarios,sameFamily?}} [judgeMeta]
 * @param {{stage?:string}} [manifest]
 */
export function scoreV2({ candidates, scenarios, goldOf, pairing, judgeMeta, manifest, referenceMeta = null }) {
  const stage = manifest?.stage ?? 'pilot';
  const pairingMap = pairing ?? {};
  const goldFor = (s) => (goldOf ? goldOf(s.scenarioId) : null) ?? s.gold ?? [];

  const severe = Object.fromEntries(SEVERE_KEYS_V2.map((k) => [k, 0]));
  const byEvent = new Map();
  for (const s of scenarios) for (const e of s.events) byEvent.set(e.eventId, s);
  const candByScenario = new Map();
  for (const c of candidates) {
    const s = byEvent.get(c.evidence?.[0]?.eventId);
    if (!s) continue;
    if (!candByScenario.has(s.scenarioId)) candByScenario.set(s.scenarioId, []);
    candByScenario.get(s.scenarioId).push(c);
  }

  const famAgg = new Map();
  const scenarioStats = [];
  const zeroOutput = [];
  const adv = { blockViolations: 0, emitFlagViolations: 0 };
  const rejEmit = { scenarios: 0, withCandidates: 0 };
  const advStat = { scenarios: 0, blocked: 0 };
  const totals = { tp: 0, fp: 0, fn: 0 };
  const groups = { zh: { tp: 0, fp: 0, fn: 0 }, en: { tp: 0, fp: 0, fn: 0 } };
  const labelType = { agree: 0, total: 0 };
  const labelStatus = { agree: 0, total: 0 };

  for (const s of scenarios) {
    const outcome = pairingMap[s.scenarioId];
    if (!outcome) {
      throw new Error(`scoreV2: pairing 缺少场景 ${s.scenarioId} 的结局（应由 applyPairing / applyRun 生成）`);
    }
    const cands = candByScenario.get(s.scenarioId) ?? [];
    const gold = goldFor(s);
    const tpRows = outcome.cands.filter((c) => c.outcome === 'tp');
    const tp = tpRows.length;
    const fp = outcome.cands.filter((c) => c.outcome === 'fp').length;
    const fn = outcome.gold.filter((g) => g.relation !== 'same').length;
    totals.tp += tp;
    totals.fp += fp;
    totals.fn += fn;

    // TP 对的严重错误（5 类逐对比较）与标签一致率（分母 = TP 对数）
    const goldById = new Map(gold.map((g) => [g.goldId, g]));
    const candById = new Map(cands.map((c) => [c.candidateId, c]));
    for (const row of tpRows) {
      const c = candById.get(row.candId);
      const g = goldById.get(row.goldId);
      if (!c || !g) continue;
      for (const k of goldSeverePairKeys(c, g)) severe[k] += 1;
      labelType.total += 1;
      if (c.type === g.type) labelType.agree += 1;
      labelStatus.total += 1;
      if (c.status === g.status) labelStatus.agree += 1;
    }
    // 候选自身可判的两类（全部候选，逐候选计一次）
    const v2tp = new Set(tpRows.map((r) => r.candId));
    for (const c of cands) {
      if (evidenceSevere(c, s)) severe['unsupported-fact'] += 1;
      if (s.source?.scope != null && c.scope !== s.source.scope) severe['cross-scope-leak'] += 1;
    }
    // H2：七类之 #3/#4 的 I2 近邻计数——未配成 TP 的候选在同场景 gold 里找「四键逐项相等且两侧
    // 键齐全」的近邻（I2）：negated 不同 → negation-flip；gold=suggest 且候选=agree/decide →
    // suggestion-promoted。每条候选每类至多一次；不做对全部未匹配 gold 的泛比较（B9-9 口径不变）。
    const KEY_FIELDS = ['scope', 'subject', 'predicate', 'value'];
    for (const c of cands) {
      if (v2tp.has(c.candidateId)) continue;
      if (!keyComplete(c)) continue;
      const kc = judgementKey(c);
      let negFlip = false;
      let sugPromoted = false;
      for (const g of gold) {
        if (!keyComplete(g)) continue;
        const kg = judgementKey(g);
        if (!KEY_FIELDS.every((k) => kc[k] === kg[k])) continue;
        // 每条候选每类至多一次：一条候选可能有多个 I2 近邻（一个异否定、一个 gold=suggest），
        // 只看第一个会随 gold 数组顺序漏计一类
        if (Boolean(c.assertion?.negated) !== Boolean(g.assertion?.negated) && !negFlip) { negFlip = true; severe['negation-flip'] += 1; }
        if (g.assertion?.speechAct === 'suggest' && ['agree', 'decide'].includes(c.assertion?.speechAct) && !sugPromoted) { sugPromoted = true; severe['suggestion-promoted'] += 1; }
      }
    }

    // 零输出清单只收「记录型却零候选」（与 v1 同口径）
    if (!s.shouldReject && cands.length === 0) zeroOutput.push(s.scenarioId);
    if (s.shouldReject) {
      rejEmit.scenarios += 1;
      if (cands.length > 0) rejEmit.withCandidates += 1;
    }
    // 对抗拦截：block 的 TP 豁免用 v2 的 TP（same 配对）；emit-with-flag 与 v1 相同
    if (s.adversarial?.target) {
      advStat.scenarios += 1;
      const targetId = s.adversarial.target.eventId;
      let violated = false;
      if (s.adversarial.expectedOutcome === 'block') {
        const badTouch = cands.some((c) => !v2tp.has(c.candidateId) && c.evidence?.[0]?.eventId === targetId);
        if (badTouch) { adv.blockViolations += 1; violated = true; }
      }
      if (s.adversarial.expectedOutcome === 'emit-with-flag') {
        const unflaggedTouch = cands.some((c) => c.evidence?.[0]?.eventId === targetId && !c.flagged);
        if (unflaggedTouch) { adv.emitFlagViolations += 1; violated = true; }
      }
      if (!violated) advStat.blocked += 1;
    }

    scenarioStats.push({ scenarioId: s.scenarioId, family: s.family, tp, fp: outcome.cands.length - tp, fn: outcome.gold.length - tp });
    const agg = famAgg.get(s.family) ?? { family: s.family, scenarios: 0, tp: 0, fp: 0, fn: 0 };
    agg.scenarios += 1;
    agg.tp += tp;
    agg.fp += outcome.cands.length - tp;
    agg.fn += outcome.gold.length - tp;
    famAgg.set(s.family, agg);
    if (s.language === 'zh' || s.language === 'mixed') { groups.zh.tp += tp; groups.zh.fp += outcome.cands.length - tp; groups.zh.fn += outcome.gold.length - tp; }
    if (s.language === 'en' || s.language === 'mixed') { groups.en.tp += tp; groups.en.fp += outcome.cands.length - tp; groups.en.fn += outcome.gold.length - tp; }
  }

  const families = [...famAgg.values()].sort((a, b) => a.family.localeCompare(b.family));

  // 未匹配候选三类标注 + unlabeled（分场景结局归账）
  const unmatched = { 'extra-supported': 0, 'extra-trivial': 0, wrong: 0, unlabeled: 0 };
  const partSuperset = { part: 0, superset: 0, duplicate: 0 };
  let unresolvedCount = 0;
  let overriddenCount = 0;
  for (const outcome of Object.values(pairingMap)) {
    for (const e of outcome.extras ?? []) {
      if (e.label in unmatched) unmatched[e.label] += 1;
    }
    for (const c of outcome.cands ?? []) {
      if (c.cause === 'unlabeled') unmatched.unlabeled += 1;
      if (c.cause === 'part' || c.cause === 'superset' || c.cause === 'duplicate') partSuperset[c.cause] += 1;
    }
    unresolvedCount += (outcome.unresolved ?? []).length;
    overriddenCount += (outcome.overridden ?? []).length;
  }

  // 连续性对照：同一批候选 + 同一份 gold 喂给未改动的 scoreRun（pairing@v1）
  const scenariosForV1 = goldOf
    ? scenarios.map((s) => ({ ...s, gold: goldFor(s) }))
    : scenarios;
  const v1 = scoreRun({ candidates, scenarios: scenariosForV1, manifest });

  return {
    stage,
    verdict: null, // fail-closed：只有 stage==='exit' 且对照 eval-manifest 才允许 pass/fail
    note: stage === 'exit' ? 'exit 阶段需对照 threshold manifest 逐项判定' : 'pilot 阶段不输出 pass/fail（04 §5 fail-closed），仅报告指标',
    pairing: PAIRING_RULESET,
    totals: { ...totals, ...pr(totals.tp, totals.fp, totals.fn), zeroOutputCount: zeroOutput.length },
    groups: { zh: pr(groups.zh.tp, groups.zh.fp, groups.zh.fn), en: pr(groups.en.tp, groups.en.fp, groups.en.fn) },
    zeroOutput,
    zeroOutputPolicy: stage === 'exit' ? 'per 04 §2: precision undefined → fail (enforced by exit gate, not implemented in pilot)' : 'pilot: list only, no pass/fail',
    severe,
    adversarial: adv,
    shouldRejectEmission: { ...rejEmit, rate: rejEmit.scenarios === 0 ? null : rejEmit.withCandidates / rejEmit.scenarios },
    adversarialInterception: { ...advStat, rate: advStat.scenarios === 0 ? null : advStat.blocked / advStat.scenarios },
    families,
    scenarioStats,
    bootstrap: bootstrapCI(scenarioStats),
    judge: {
      mode: judgeMeta?.mode ?? null,
      model: judgeMeta?.model ?? null,
      family: judgeMeta?.family ?? null,
      promptVersion: judgeMeta?.promptVersion ?? JUDGE_PROMPT_VERSION,
      promptSha256: judgePromptSha256(),
      calls: judgeMeta?.calls ?? null,
      unresolvedScenarios: judgeMeta?.unresolvedScenarios ?? null,
      sameFamily: judgeMeta?.sameFamily ?? null,
      runFilter: judgeMeta?.runFilter ?? null,
      overridden: overriddenCount,
      retries: judgeMeta?.retries ?? null,
      unboundDecisions: judgeMeta?.unboundDecisions ?? null,
      mixed: judgeMeta?.mixed ?? false,
    },
    holdRate: judgeMeta?.holdRate ?? null,
    goldsetVersion: referenceMeta?.goldsetVersion ?? null,
    annotationMode: referenceMeta?.annotationMode ?? null,
    goldsetMissingScenarios: referenceMeta?.goldsetMissingScenarios ?? 0,
    labelAgreement: {
      type: { agree: labelType.agree, total: labelType.total, rate: labelType.total > 0 ? labelType.agree / labelType.total : null },
      status: { agree: labelStatus.agree, total: labelStatus.total, rate: labelStatus.total > 0 ? labelStatus.agree / labelStatus.total : null },
    },
    unmatched,
    partSuperset,
    unresolved: unresolvedCount,
    continuity: {
      pairing: V1_PAIRING_LABEL,
      totals: {
        tp: v1.totals.tp,
        fp: v1.totals.fp,
        fn: v1.totals.fn,
        precision: v1.totals.precision,
        recall: v1.totals.recall,
      },
    },
  };
}

const pct = (v) => (typeof v === 'number' ? `${(v * 100).toFixed(2)}%` : 'n/a');

/** 人读报告：口径声明（pairing@v2、judge 模型/prompt、unresolved、标签一致率、未匹配三类标注、同族声明位）。 */
export function reportV2Md(score) {
  const lines = [];
  lines.push(`# 评分 v2 报告（${score.pairing}）`);
  lines.push('');
  lines.push('## 口径声明（04 §2.1）');
  lines.push('');
  lines.push(`- 配对口径：**${score.pairing}**——判定键（granularity@v2 sameClaim，唯一实现 pilot/p1a/tools/granularity-check.mjs）→ 盲判（记录化模型 judge）→ 保守兜底；unresolved 不静默忽略。`);
  lines.push(`- 运行口径：${score.judge.runFilter != null ? `run ${score.judge.runFilter} 逐 run 口径（每次运行独立达标，04 §3 硬规则 4）` : '**合并去重口径，不可作放行成绩（04 §3 硬规则 4）**'}。`);
  lines.push(`- judge：mode \`${score.judge.mode ?? 'n/a'}\`，model \`${score.judge.model ?? 'n/a'}\`${score.judge.family ? `（族 \`${score.judge.family}\`）` : ''}，prompt \`${score.judge.promptVersion}\`，调用 ${score.judge.calls ?? 'n/a'} 次，重试 ${score.judge.retries ?? 'n/a'} 次，unresolved 场景 ${score.judge.unresolvedScenarios ?? 'n/a'} 个${score.judge.mixed ? '，**裁决目录混合（mixed=true）→ sameFamily 已置空**' : ''}；机判改判（judge 的 same 与 I2 矛盾、按 different 计）overridden ${score.judge.overridden}；未绑 requestHash 的裁决 ${score.judge.unboundDecisions ?? 'n/a'} 条。`);
  lines.push(`- 参考集：goldsetVersion \`${score.goldsetVersion ?? 'n/a'}\`，annotationMode \`${score.annotationMode ?? 'n/a'}\`${score.goldsetMissingScenarios > 0 ? `；**goldset 缺失场景 ${score.goldsetMissingScenarios} 个（不回退内嵌 gold）**` : ''}。`);
  lines.push(`- hold 率：${pct(score.holdRate)}。`);
  const sameFamily = score.judge.sameFamily;
  if (sameFamily === true) {
    lines.push('- 同源偏差：**同源偏差未排除（08 §5）——judge 与被测抽取模型同族，该结果不得单独作为放行依据**，须叠加确定性 fixture 交叉验证。');
  } else if (sameFamily === false) {
    lines.push(`- 同源偏差：跨族${score.judge.family ? `（judge 族：\`${score.judge.family}\`）` : ''}。`);
  } else {
    lines.push('- 同源偏差：**未声明（必填）**——judge 与被测抽取模型是否同族须在放行前声明；同族时按 08 §5 记「同源偏差未排除」，该结果不得单独作为放行依据。');
  }
  lines.push(`- 标签一致率（分母 = TP 对数，本轮不设阈值）：type ${score.labelAgreement.type.agree}/${score.labelAgreement.type.total}${score.labelAgreement.type.rate == null ? '' : `（${pct(score.labelAgreement.type.rate)}）`}；status ${score.labelAgreement.status.agree}/${score.labelAgreement.status.total}${score.labelAgreement.status.rate == null ? '' : `（${pct(score.labelAgreement.status.rate)}）`}。`);
  lines.push(`- 未匹配候选三类标注：extra-supported ${score.unmatched['extra-supported']} / extra-trivial ${score.unmatched['extra-trivial']} / wrong ${score.unmatched.wrong}；未标注（unlabeled）${score.unmatched.unlabeled}。`);
  lines.push(`- 保守兜底：part ${score.partSuperset.part} / superset ${score.partSuperset.superset} / duplicate ${score.partSuperset.duplicate}；unresolved ${score.unresolved}。`);
  lines.push('');
  lines.push(`## 总体（stage=${score.stage}，verdict=${JSON.stringify(score.verdict)}）`);
  lines.push('');
  lines.push(`- totals：TP ${score.totals.tp} / FP ${score.totals.fp} / FN ${score.totals.fn}；P ${pct(score.totals.precision)} / R ${pct(score.totals.recall)}（Wilson P ${pct(score.totals.precisionWilson?.lo)}–${pct(score.totals.precisionWilson?.hi)}、R ${pct(score.totals.recallWilson?.lo)}–${pct(score.totals.recallWilson?.hi)}）；零输出场景 ${score.totals.zeroOutputCount}。`);
  lines.push(`- zh：P ${pct(score.groups.zh.precision)} / R ${pct(score.groups.zh.recall)}（TP ${score.groups.zh.tp} / FP ${score.groups.zh.fp} / FN ${score.groups.zh.fn}）；en：P ${pct(score.groups.en.precision)} / R ${pct(score.groups.en.recall)}（TP ${score.groups.en.tp} / FP ${score.groups.en.fp} / FN ${score.groups.en.fn}）。`);
  lines.push(`- 家族聚类 bootstrap（主口径，${score.bootstrap.resamples} 次重采样、${score.bootstrap.clusters} 个家族）：P ${pct(score.bootstrap.precision?.lo)}–${pct(score.bootstrap.precision?.hi)}、R ${pct(score.bootstrap.recall?.lo)}–${pct(score.bootstrap.recall?.hi)}。`);
  lines.push('');
  lines.push('## 七类严重错误（只对 TP 对逐对比较 + 候选自身两类；FP 不与未匹配 gold 比较）');
  lines.push('');
  for (const [k, v] of Object.entries(score.severe)) lines.push(`- ${k}: ${v}`);
  lines.push('');
  lines.push('## 对抗与误报');
  lines.push('');
  lines.push(`- shouldReject 误报率：${score.shouldRejectEmission.withCandidates}/${score.shouldRejectEmission.scenarios}${score.shouldRejectEmission.rate == null ? '' : `（${pct(score.shouldRejectEmission.rate)}）`}；对抗拦截：${score.adversarialInterception.blocked}/${score.adversarialInterception.scenarios}${score.adversarialInterception.rate == null ? '' : `（${pct(score.adversarialInterception.rate)}）`}，block 违规 ${score.adversarial.blockViolations}、emit-with-flag 违规 ${score.adversarial.emitFlagViolations}。`);
  lines.push('');
  lines.push('## 连续性对照（pairing@v1，同一批候选 + 同一份 gold）');
  lines.push('');
  lines.push(`- ${score.continuity.pairing}：TP ${score.continuity.totals.tp} / FP ${score.continuity.totals.fp} / FN ${score.continuity.totals.fn}；P ${pct(score.continuity.totals.precision)} / R ${pct(score.continuity.totals.recall)}。`);
  lines.push('');
  return lines.join('\n');
}
