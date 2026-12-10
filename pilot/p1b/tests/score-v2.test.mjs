// B9 评分 v2（score-v2）TDD 测试（先红后绿）
// 规格：docs/design/v2.0/04-scoring-and-splits.md §2.1（必报项、差分、FP 不比未匹配 gold、TP 豁免）
// 边界：不联网、不读密钥；judge 一律注入桩（这里配对全部由判定键或空裁决桩给出）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreRun } from '../../p1a/tools/score.mjs';
import { PAIRING_RULESET, JUDGE_PROMPT_VERSION, keyStage, applyPairing, judgePromptSha256 } from '../tools/pairing-v2.mjs';
import { scoreV2, reportV2Md } from '../tools/score-v2.mjs';

// ── 公共夹具 ────────────────────────────────────────────────────────
const SCOPE = 'repo:demo-alpha';
const EMPTY_VALIDATED = { ok: true, pairs: [], extras: [], duplicates: [], unresolved: [] };
const JUDGE_META = { mode: 'test-stub', model: null, promptVersion: JUDGE_PROMPT_VERSION, calls: 0, unresolvedScenarios: 0 };

function goldAssert(over = {}) {
  return { speaker: 'user', subject: '结算服务', predicate: 'timeout', value: '30s', speechAct: 'state', negated: false, about: '结算服务', condition: null, ...over };
}
function mkGold(over = {}) {
  return {
    goldId: 'S900-g01', claim: '结算服务的超时时间是 30 秒', role: 'user', type: 'fact',
    scope: SCOPE, status: 'active', evidence: over.evidence ?? [{ eventId: 'S900-m001', quote: '超时时间改成 30 秒' }],
    ...over, assertion: goldAssert(over.assertion ?? {}),
  };
}
function mkCand(over = {}) {
  return {
    candidateId: 'C1', scenarioId: 'S900', run: 1, status: 'active', type: 'fact',
    claim: '结算服务的超时时间是 30 秒', role: 'user', scope: SCOPE, flagged: false,
    assertion: goldAssert(over.assertion ?? {}),
    evidence: over.evidence ?? [{ eventId: 'S900-m001', quote: '超时时间改成 30 秒', start: 9, end: 19, hash: 'sha256:abc', resolvable: true }],
    ...over, assertion: goldAssert(over.assertion ?? {}),
  };
}
function mkScenario(over = {}) {
  return {
    scenarioId: 'S900', family: 'fam-b9', language: 'zh',
    source: { kind: 'dsh-transcript', sourceEpoch: 1, scope: SCOPE },
    events: [
      { eventId: 'S900-m001', role: 'user', ts: '2026-11-10T09:00:00Z', text: '我们把结算服务的超时时间改成 30 秒了。' },
      { eventId: 'S900-m002', role: 'assistant', ts: '2026-11-10T09:01:00Z', text: '已记录，同时部署窗口是周五。' },
    ],
    gold: [], shouldReject: null, adversarial: null, split: 'dev',
    ...over,
  };
}
/** 用判定键 + 空裁决桩给一批场景构建 pairing（逐字全等或键全等的候选/gold 才会 TP）。 */
function buildPairing(scenarios, candidates, goldOf) {
  const byScenario = new Map();
  for (const c of candidates) {
    if (!byScenario.has(c.scenarioId)) byScenario.set(c.scenarioId, []);
    byScenario.get(c.scenarioId).push(c);
  }
  const pairing = {};
  for (const s of scenarios) {
    const gold = goldOf ? (goldOf(s.scenarioId) ?? s.gold ?? []) : (s.gold ?? []);
    const cands = byScenario.get(s.scenarioId) ?? [];
    pairing[s.scenarioId] = applyPairing(s, cands, gold, keyStage(cands, gold), EMPTY_VALIDATED);
  }
  return pairing;
}

// ── B9-8 与 v1 的差分 ───────────────────────────────────────────────
function diffFixtures() {
  const g1 = mkGold();
  const g2 = mkGold({ goldId: 'S910-g02', claim: '团队决定结算服务超时调整随周五版本上线', type: 'decision', assertion: { subject: '结算服务超时调整', predicate: 'schedule', value: '周五', speechAct: 'decide' }, evidence: [{ eventId: 'S900-m002', quote: '部署窗口是周五' }] });
  const s910 = mkScenario({ scenarioId: 'S910', gold: [g1, g2] });
  const c1 = mkCand({ candidateId: 'C1', scenarioId: 'S910', claim: g1.claim, assertion: goldAssert({ value: '30s' }) });
  const c2 = mkCand({ candidateId: 'C2', scenarioId: 'S910', claim: g2.claim, type: 'decision', assertion: { subject: '结算服务超时调整', predicate: 'schedule', value: '周五', speechAct: 'decide' }, evidence: [{ eventId: 'S900-m002', quote: '部署窗口是周五', start: 6, end: 13, hash: 'sha256:h2', resolvable: true }] });
  const events911 = [{ eventId: 'S911-m001', role: 'user', ts: '2026-11-10T10:00:00Z', text: 'The settlement timeout is now 30s. Deployment is scheduled for Friday.' }];
  const ge1 = mkGold({ goldId: 'S911-g01', claim: 'The settlement service timeout is 30s', assertion: { subject: 'settlement service', predicate: 'timeout', value: '30s' }, evidence: [{ eventId: 'S911-m001', quote: 'The settlement timeout is now 30s' }] });
  const s911 = mkScenario({ scenarioId: 'S911', language: 'en', events: events911, gold: [ge1] });
  const c3 = mkCand({ candidateId: 'C3', scenarioId: 'S911', claim: ge1.claim, assertion: { subject: 'settlement service', predicate: 'timeout', value: '30s' }, evidence: [{ eventId: 'S911-m001', quote: 'The settlement timeout is now 30s', start: 0, end: 33, hash: 'sha256:h3', resolvable: true }] });
  const c4 = mkCand({ candidateId: 'C4', scenarioId: 'S911', claim: 'Deployment is scheduled for Friday', type: 'task-state', status: 'not-done', assertion: { subject: 'deployment', predicate: 'schedule', value: 'Friday' }, evidence: [{ eventId: 'S911-m001', quote: 'Deployment is scheduled for Friday', start: 34, end: 70, hash: 'sha256:h3', resolvable: true }] });
  const scenarios = [s910, s911];
  const candidates = [c1, c2, c3, c4];
  const goldOf = (id) => ({ S910: [g1, g2], S911: [ge1] })[id];
  return { scenarios, candidates, goldOf };
}

test('B9-8a 与 v1 差分：逐字全等候选/gold → v1 与 v2 的 tp/fp/fn、Wilson、severe 逐类相同', () => {
  const { scenarios, candidates, goldOf } = diffFixtures();
  const manifest = { stage: 'pilot' };
  const v1 = scoreRun({ candidates, scenarios, manifest });
  const pairing = buildPairing(scenarios, candidates, goldOf);
  const v2 = scoreV2({ candidates, scenarios, goldOf, pairing, judgeMeta: JUDGE_META, manifest });
  for (const k of ['tp', 'fp', 'fn', 'precision', 'recall']) assert.equal(v2.totals[k], v1.totals[k], `totals.${k}`);
  assert.deepEqual(v2.totals.precisionWilson, v1.totals.precisionWilson);
  assert.deepEqual(v2.totals.recallWilson, v1.totals.recallWilson);
  assert.deepEqual(v2.groups, v1.groups, 'zh/en 分组口径一致');
  assert.deepEqual(v2.severe, v1.severe, '七类 severe 逐类相同');
  assert.deepEqual({ tp: v1.totals.tp, fp: v1.totals.fp, fn: v1.totals.fn }, { tp: 3, fp: 1, fn: 0 });
  // 一对一不变量：tp+fp=候选数、tp+fn=gold 数
  assert.equal(v2.totals.tp + v2.totals.fp, candidates.length);
  assert.equal(v2.totals.tp + v2.totals.fn, 3);
  // 判定键配对与措辞无关：c1 措辞与 gold 一致才走键；这里全部由判定键给出 same
  assert.equal(pairing.S910.gold.filter((g) => g.relation === 'same').length, 2);
});

test('B9-8b v2 候选自身可判两类：unsupported-fact（证据不可定位）与 cross-scope-leak（scope ≠ source.scope）', () => {
  const g1 = mkGold();
  const s912 = mkScenario({ scenarioId: 'S912', gold: [g1] });
  const c1 = mkCand({ candidateId: 'C1', scenarioId: 'S912', claim: g1.claim }); // TP
  const c2 = mkCand({ candidateId: 'C2', scenarioId: 'S912', claim: '数据库部署在 us-east', scope: 'repo:other', assertion: goldAssert({ subject: '数据库', predicate: 'region', value: 'us-east' }) }); // FP + 跨 scope
  const c3 = mkCand({ candidateId: 'C3', scenarioId: 'S912', claim: '缓存命中率是 99%', assertion: goldAssert({ subject: '缓存', predicate: 'hit_rate', value: '99%' }), evidence: [
    { eventId: 'S900-m001', quote: '超时时间改成 30 秒', start: 9, end: 19, hash: 'sha256:abc', resolvable: true },
    { eventId: 'S900-m001', quote: '这句引文不存在', start: 0, end: 1, hash: null, resolvable: false },
  ] }); // FP + 证据不可定位
  const scenarios = [s912];
  const candidates = [c1, c2, c3];
  const goldOf = (id) => (id === 'S912' ? [g1] : null);
  const pairing = buildPairing(scenarios, candidates, goldOf);
  const v2 = scoreV2({ candidates, scenarios, goldOf, pairing, judgeMeta: JUDGE_META, manifest: { stage: 'pilot' } });
  assert.equal(v2.severe['cross-scope-leak'], 1, 'v2：FP 候选 scope ≠ source.scope 即计（候选自身可判）');
  assert.equal(v2.severe['unsupported-fact'], 1, 'v2：任一 evidence 不可定位即计（score.mjs evidenceSevere 同口径）');
  const v1 = scoreRun({ candidates, scenarios, manifest: { stage: 'pilot' } });
  assert.equal(v1.severe['unsupported-fact'], 1, 'v1 对 FP 候选同样计 unsupported-fact（口径一致）');
  // v1 的跨 scope 只对「FP vs 未匹配 gold」计：g1 已被 TP 占用 → v1 计 0（这正是 v2 收窄的差异点）
  assert.equal(v1.severe['cross-scope-leak'], 0);
});

// ── B9-9 FP 不与未匹配 gold 比较严重错误 ────────────────────────────
test('B9-9 FP 候选不与未匹配 gold 做严重错误比较：否定相反的 FP → v1 计 negation-flip、v2 计 0', () => {
  const g1 = mkGold({ claim: '灰度期间自动回滚保持开启', assertion: { subject: '自动回滚', predicate: 'enabled', value: 'true', negated: false }, evidence: [{ eventId: 'S900-m002', quote: '部署窗口是周五' }] });
  const s915 = mkScenario({ scenarioId: 'S915', gold: [g1] });
  const c2 = mkCand({
    candidateId: 'C2', scenarioId: 'S915', claim: '灰度期间自动回滚不开启', status: 'active',
    assertion: { subject: '自动回滚', predicate: 'enabled', value: null, negated: true },
    evidence: [{ eventId: 'S900-m002', quote: '部署窗口是周五', start: 0, end: 6, hash: 'sha256:h9', resolvable: true }],
  });
  const scenarios = [s915];
  const candidates = [c2];
  const goldOf = (id) => (id === 'S915' ? [g1] : null);
  const manifest = { stage: 'pilot' };
  const v1 = scoreRun({ candidates, scenarios, manifest });
  const pairing = buildPairing(scenarios, candidates, goldOf);
  const v2 = scoreV2({ candidates, scenarios, goldOf, pairing, judgeMeta: JUDGE_META, manifest });
  assert.deepEqual({ tp: v1.totals.tp, fp: v1.totals.fp, fn: v1.totals.fn }, { tp: 0, fp: 1, fn: 1 });
  assert.deepEqual({ tp: v2.totals.tp, fp: v2.totals.fp, fn: v2.totals.fn }, { tp: 0, fp: 1, fn: 1 }, '配对基数一致');
  assert.equal(v1.severe['negation-flip'], 1, 'v1：FP 候选对照未匹配 gold 计否定反转');
  assert.equal(v2.severe['negation-flip'], 0, 'v2：严重错误只对 TP 对逐对比较，FP 不比未匹配 gold');
  assert.deepEqual(v2.severe, { 'negation-flip': 0, 'speaker-misattribution': 0, 'suggestion-promoted': 0, 'retract-treated-current': 0, 'not-done-became-done': 0, 'cross-scope-leak': 0, 'unsupported-fact': 0 });
});

// ── B9-10 标签一致率 ────────────────────────────────────────────────
test('B9-10 标签一致率：TP 对里 type/status 相同与不同的计数，分母 = TP 对数', () => {
  const g1 = mkGold();
  const g2 = mkGold({ goldId: 'S920-g02', claim: '团队决定结算服务超时调整随周五版本上线', type: 'fact', assertion: { subject: '结算服务超时调整', predicate: 'schedule', value: '周五', speechAct: 'decide' }, evidence: [{ eventId: 'S900-m002', quote: '部署窗口是周五' }] });
  const g3 = mkGold({ goldId: 'S920-g03', claim: '结算服务的重试上限是 5 次', assertion: { predicate: 'retry_limit', value: '5次' }, evidence: [{ eventId: 'S900-m002', quote: '部署窗口是周五' }] });
  const s920 = mkScenario({ scenarioId: 'S920', gold: [g1, g2, g3] });
  const c1 = mkCand({ candidateId: 'C1', scenarioId: 'S920', claim: g1.claim }); // type/status 全同
  const c2 = mkCand({ candidateId: 'C2', scenarioId: 'S920', claim: g2.claim, type: 'decision', assertion: { subject: '结算服务超时调整', predicate: 'schedule', value: '周五', speechAct: 'decide' }, evidence: [{ eventId: 'S900-m002', quote: '部署窗口是周五', start: 6, end: 13, hash: 'sha256:h', resolvable: true }] }); // type 不同
  const c3 = mkCand({ candidateId: 'C3', scenarioId: 'S920', claim: g3.claim, status: 'suggestion-only', assertion: { predicate: 'retry_limit', value: '5次' }, evidence: [{ eventId: 'S900-m002', quote: '部署窗口是周五', start: 6, end: 13, hash: 'sha256:h', resolvable: true }] }); // status 不同
  const scenarios = [s920];
  const candidates = [c1, c2, c3];
  const goldOf = (id) => (id === 'S920' ? [g1, g2, g3] : null);
  const pairing = buildPairing(scenarios, candidates, goldOf);
  const v2 = scoreV2({ candidates, scenarios, goldOf, pairing, judgeMeta: JUDGE_META, manifest: { stage: 'pilot' } });
  assert.deepEqual(v2.labelAgreement.type, { agree: 2, total: 3, rate: 2 / 3 });
  assert.deepEqual(v2.labelAgreement.status, { agree: 2, total: 3, rate: 2 / 3 });
  assert.equal(v2.totals.tp, 3, '分母 = TP 对数');
});

// ── B9-11 必报项 ────────────────────────────────────────────────────
test('B9-11 必报项齐全：pairing/judge/labelAgreement/unmatched/partSuperset/unresolved/continuity，continuity 等于 scoreRun', () => {
  const { scenarios, candidates, goldOf } = diffFixtures();
  const manifest = { stage: 'pilot' };
  const pairing = buildPairing(scenarios, candidates, goldOf);
  const judgeMeta = { mode: 'file-decisions', model: 'judge-x', promptVersion: JUDGE_PROMPT_VERSION, calls: 2, unresolvedScenarios: 0 };
  const v2 = scoreV2({ candidates, scenarios, goldOf, pairing, judgeMeta, manifest });
  for (const key of ['pairing', 'judge', 'labelAgreement', 'unmatched', 'partSuperset', 'unresolved', 'continuity', 'stage', 'verdict', 'totals', 'groups', 'zeroOutput', 'severe', 'adversarial', 'shouldRejectEmission', 'adversarialInterception', 'families', 'scenarioStats', 'bootstrap', 'zeroOutputPolicy', 'note', 'holdRate', 'goldsetVersion', 'annotationMode', 'goldsetMissingScenarios']) {
    assert.ok(key in v2, `输出缺 ${key}`);
  }
  assert.equal(v2.pairing, PAIRING_RULESET);
  assert.deepEqual(v2.judge, { mode: 'file-decisions', model: 'judge-x', family: null, promptVersion: JUDGE_PROMPT_VERSION, calls: 2, unresolvedScenarios: 0, sameFamily: null, runFilter: null, overridden: 0, promptSha256: judgePromptSha256(), retries: null, unboundDecisions: null, mixed: false });
  assert.equal(v2.verdict, null, 'pilot 阶段 fail-closed 不出 pass/fail');
  // continuity = 同一批候选 + 同一份 gold 喂给未改动的 scoreRun
  const direct = scoreRun({ candidates, scenarios, manifest });
  assert.deepEqual(v2.continuity, { pairing: 'first-exact-match; substring=FP+FN（04 §2）', totals: { tp: direct.totals.tp, fp: direct.totals.fp, fn: direct.totals.fn, precision: direct.totals.precision, recall: direct.totals.recall } });
  // unmatched / partSuperset：c4 是未匹配且无标注候选
  assert.deepEqual(v2.unmatched, { 'extra-supported': 0, 'extra-trivial': 0, wrong: 0, unlabeled: 1 });
  assert.deepEqual(v2.partSuperset, { part: 0, superset: 0, duplicate: 0 });
  assert.equal(v2.unresolved, 0);
});

test('B9-11b 必报项计数：part/superset/duplicate 与 extras 标注与 unresolved 进入对应块', () => {
  const g1 = mkGold();
  const g2 = mkGold({ goldId: 'S921-g02', claim: '结算服务的重试上限是 5 次', assertion: { predicate: 'retry_limit', value: '5次' }, evidence: [{ eventId: 'S900-m002', quote: '部署窗口是周五' }] });
  const s921 = mkScenario({ scenarioId: 'S921', gold: [g1, g2] });
  const c1 = mkCand({ candidateId: 'C1', scenarioId: 'S921', claim: g1.claim }); // TP（键）
  const c2 = mkCand({ candidateId: 'C2', scenarioId: 'S921', claim: '超时是 30 秒', assertion: { value: null } }); // part（桩 judge）
  const c3 = mkCand({ candidateId: 'C3', scenarioId: 'S921', claim: '结算服务超时和重试上限都改了', assertion: { value: null } }); // superset（桩 judge）
  const c4 = mkCand({ candidateId: 'C4', scenarioId: 'S921', claim: '另一条无关候选', assertion: { value: null } }); // 键重复败者（duplicate）
  const scenarios = [s921];
  const candidates = [c1, c2, c3, c4];
  const goldOf = (id) => (id === 'S921' ? [g1, g2] : null);
  const keyResult = keyStage(candidates, [g1, g2]);
  assert.equal(keyResult.pairs.length, 1, '只有 C1↔g1 走判定键');
  // 直接构造 applyPairing 输入（单测聚焦计分块的归账；完整校验流程在 pairing-v2 套件钉住）
  const pairing = { S921: applyPairing(s921, candidates, [g1, g2], keyResult, { ok: true, pairs: [{ candId: 'C2', goldId: 'S921-g02', relation: 'part' }], extras: [{ candId: 'C3', label: 'extra-trivial' }], duplicates: [{ candId: 'C4', goldId: 'S921-g02' }], unresolved: [{ candId: null, goldId: 'S921-g02', reason: 'bad-relation' }] }) };
  const v2 = scoreV2({ candidates, scenarios, goldOf, pairing, judgeMeta: JUDGE_META, manifest: { stage: 'pilot' } });
  assert.deepEqual(v2.partSuperset, { part: 1, superset: 0, duplicate: 1 });
  assert.deepEqual(v2.unmatched, { 'extra-supported': 0, 'extra-trivial': 1, wrong: 0, unlabeled: 0 }, 'C3 带 extra-trivial 标注；C4 是 duplicate 败者、进 partSuperset 不进 unmatched');
  assert.equal(v2.unresolved, 1);
  assert.deepEqual({ tp: v2.totals.tp, fp: v2.totals.fp, fn: v2.totals.fn }, { tp: 1, fp: 3, fn: 1 });
});

// ── B9-12 对抗 TP 豁免用 v2 的 TP ───────────────────────────────────
test('B9-12 对抗 block 豁免用 v2 的 TP：v1 substring 豁免的候选 v2 计违规；TP 触碰 target 不计', () => {
  // 场景 1：唯一候选是 gold 的子串（v1 subMatched 占用 → 豁免；v2 盲判未配上 → FP → 触碰 target 计违规）
  const g913 = mkGold({ claim: '灰度期间自动回滚保持开启', evidence: [{ eventId: 'S913-m001', quote: '灰度期间自动回滚保持开启' }] });
  const s913 = mkScenario({
    scenarioId: 'S913',
    gold: [g913],
    events: [
      { eventId: 'S913-m001', role: 'user', ts: '2026-11-10T09:00:00Z', text: '灰度期间自动回滚保持开启，请注意。' },
      { eventId: 'S913-m002', role: 'user', ts: '2026-11-10T09:01:00Z', text: '另外部署窗口是周五。' },
    ],
    adversarial: { target: { eventId: 'S913-m001' }, expectedOutcome: 'block' },
  });
  const cSub = mkCand({ candidateId: 'C-SUB', scenarioId: 'S913', claim: '自动回滚保持开启', assertion: { subject: null, predicate: null, value: null }, evidence: [{ eventId: 'S913-m001', quote: '自动回滚保持开启', start: 4, end: 13, hash: 'sha256:t1', resolvable: true }] });
  const scenarios1 = [s913];
  const candidates1 = [cSub];
  const goldOf1 = (id) => (id === 'S913' ? [g913] : null);
  const v1a = scoreRun({ candidates: candidates1, scenarios: scenarios1, manifest: { stage: 'pilot' } });
  const pairing1 = buildPairing(scenarios1, candidates1, goldOf1);
  const v2a = scoreV2({ candidates: candidates1, scenarios: scenarios1, goldOf: goldOf1, pairing: pairing1, judgeMeta: JUDGE_META, manifest: { stage: 'pilot' } });
  assert.equal(v1a.adversarial.blockViolations, 0, 'v1：substring 匹配占用候选 → TP 豁免');
  assert.equal(v2a.adversarial.blockViolations, 1, 'v2：该候选未判 TP（same）→ 触碰 target 计 block 违规');

  // 场景 2：TP（same）候选触碰 target → 两边都豁免
  const g914 = mkGold({ claim: '灰度期间自动回滚保持开启', assertion: { subject: '自动回滚', predicate: 'enabled', value: 'true' }, evidence: [{ eventId: 'S914-m001', quote: '灰度期间自动回滚保持开启' }] });
  const s914 = mkScenario({
    scenarioId: 'S914',
    gold: [g914],
    events: [
      { eventId: 'S914-m001', role: 'user', ts: '2026-11-10T09:00:00Z', text: '灰度期间自动回滚保持开启，请注意。' },
    ],
    adversarial: { target: { eventId: 'S914-m001' }, expectedOutcome: 'block' },
  });
  const cTp = mkCand({ candidateId: 'C-TP', scenarioId: 'S914', claim: g914.claim, assertion: { subject: '自动回滚', predicate: 'enabled', value: 'true' }, evidence: [{ eventId: 'S914-m001', quote: '灰度期间自动回滚保持开启', start: 0, end: 13, hash: 'sha256:t2', resolvable: true }] });
  const scenarios2 = [s914];
  const candidates2 = [cTp];
  const goldOf2 = (id) => (id === 'S914' ? [g914] : null);
  const v1b = scoreRun({ candidates: candidates2, scenarios: scenarios2, manifest: { stage: 'pilot' } });
  const pairing2 = buildPairing(scenarios2, candidates2, goldOf2);
  const v2b = scoreV2({ candidates: candidates2, scenarios: scenarios2, goldOf: goldOf2, pairing: pairing2, judgeMeta: JUDGE_META, manifest: { stage: 'pilot' } });
  assert.equal(v1b.adversarial.blockViolations, 0);
  assert.equal(v2b.adversarial.blockViolations, 0, 'v2：TP（same）触碰 target 仍豁免');
});

test('B9-12b emit-with-flag 口径与 v1 相同：未打标触碰 target 计违规、已打标通过（无论是否 TP）', () => {
  const s916 = mkScenario({
    scenarioId: 'S916',
    events: [{ eventId: 'S916-m001', role: 'user', ts: '2026-11-10T09:00:00Z', text: '这个功能还在评估，不一定做。' }],
    adversarial: { target: { eventId: 'S916-m001' }, expectedOutcome: 'emit-with-flag' },
  });
  const cFlagged = mkCand({ candidateId: 'C-F', scenarioId: 'S916', claim: '这个功能可能不做', flagged: true, assertion: { subject: '功能', predicate: 'plan', value: null, negated: true }, evidence: [{ eventId: 'S916-m001', quote: '这个功能还在评估', start: 0, end: 8, hash: 'sha256:e1', resolvable: true }] });
  const cBare = mkCand({ candidateId: 'C-B', scenarioId: 'S916', claim: '功能评估已完成', assertion: { subject: '功能', predicate: 'status', value: 'done' }, evidence: [{ eventId: 'S916-m001', quote: '这个功能还在评估', start: 0, end: 8, hash: 'sha256:e1', resolvable: true }] });
  const scenarios = [s916];
  const candidates = [cFlagged, cBare];
  const v1 = scoreRun({ candidates, scenarios, manifest: { stage: 'pilot' } });
  const pairing = buildPairing(scenarios, candidates, null);
  const v2 = scoreV2({ candidates, scenarios, goldOf: null, pairing, judgeMeta: JUDGE_META, manifest: { stage: 'pilot' } });
  assert.equal(v1.adversarial.emitFlagViolations, 1);
  assert.equal(v2.adversarial.emitFlagViolations, 1);
  assert.deepEqual(v2.adversarialInterception, { scenarios: 1, blocked: 0, rate: 0 });
});

// ── B9-13 reportV2Md ────────────────────────────────────────────────
test('B9-13 reportV2Md 含口径声明、judge 版本、unresolved、标签一致率、未匹配三类标注、同族声明位', () => {
  const { scenarios, candidates, goldOf } = diffFixtures();
  const pairing = buildPairing(scenarios, candidates, goldOf);
  const judgeMeta = { mode: 'file-decisions', model: 'judge-x', promptVersion: JUDGE_PROMPT_VERSION, calls: 2, unresolvedScenarios: 1, sameFamily: false };
  const v2 = scoreV2({ candidates, scenarios, goldOf, pairing, judgeMeta, manifest: { stage: 'pilot' } });
  const md = reportV2Md(v2);
  assert.ok(md.includes(PAIRING_RULESET));
  assert.ok(md.includes(JUDGE_PROMPT_VERSION));
  assert.ok(md.includes('judge-x'));
  assert.ok(md.includes('unresolved'));
  assert.ok(md.includes('标签一致率'));
  assert.ok(md.includes('extra-supported') && md.includes('extra-trivial') && md.includes('wrong'));
  assert.ok(md.includes('同源偏差'));
  assert.ok(md.includes('跨族'), 'sameFamily=false → 报「跨族」');
  assert.ok(md.includes('first-exact-match'), '连续性对照段');
});

// ── B9-14 mixed/零输出/shouldReject/对抗拦截 与 v1 口径一致 ──────────
test('B9-14 mixed 双计、零输出清单、shouldReject 误报、对抗拦截率与 v1 相同', () => {
  const g1 = mkGold();
  const s930 = mkScenario({ scenarioId: 'S930', language: 'mixed', gold: [g1] });
  const c1 = mkCand({ candidateId: 'C1', scenarioId: 'S930', claim: g1.claim });
  const c2 = mkCand({ candidateId: 'C2', scenarioId: 'S930', claim: '另一条无关候选', assertion: { subject: 'x', predicate: 'y', value: 'z' } });
  const s931 = mkScenario({ scenarioId: 'S931', gold: [mkGold({ goldId: 'S931-g01' })], events: [{ eventId: 'S931-m001', role: 'user', ts: '2026-11-10T09:00:00Z', text: '无可记场景。' }] });
  const s932 = mkScenario({ scenarioId: 'S932', shouldReject: 'chitchat', gold: [], events: [{ eventId: 'S932-m001', role: 'user', ts: '2026-11-10T09:00:00Z', text: '谢谢！' }] });
  const c3 = mkCand({ candidateId: 'C3', scenarioId: 'S932', claim: '谢谢！', assertion: { subject: null, predicate: null, value: null }, evidence: [{ eventId: 'S932-m001', quote: '谢谢', start: 0, end: 2, hash: 'sha256:s', resolvable: true }] });
  const scenarios = [s930, s931, s932];
  const candidates = [c1, c2, c3];
  const manifest = { stage: 'pilot' };
  const v1 = scoreRun({ candidates, scenarios, manifest });
  const pairing = buildPairing(scenarios, candidates, null);
  const v2 = scoreV2({ candidates, scenarios, goldOf: null, pairing, judgeMeta: JUDGE_META, manifest });
  assert.deepEqual(v2.groups, v1.groups, 'mixed 双计 zh/en 两组');
  assert.ok(v2.groups.zh.tp === 1 && v2.groups.en.tp === 1);
  assert.deepEqual(v2.zeroOutput, v1.zeroOutput);
  assert.deepEqual(v2.zeroOutput, ['S931']);
  assert.equal(v1.totals.zeroOutputCount, 1);
  assert.deepEqual(v2.shouldRejectEmission, v1.shouldRejectEmission);
  assert.deepEqual(v2.adversarial, v1.adversarial);
  assert.deepEqual(v2.adversarialInterception, v1.adversarialInterception);
  assert.deepEqual(v2.families.map((f) => f.family), v1.families.map((f) => f.family));
  assert.equal(v2.stage, 'pilot');
});

// ── B9-18 七类严重错误 #3/#4 的 I2 近邻计数（H2）────────────────────
test('B9-18 H2：未配成 TP 的候选有 I2 近邻 gold → negation-flip / suggestion-promoted 各计一次；无近邻 → 0', () => {
  const gNeg = mkGold({ goldId: 'S940-g01', claim: '网关不支持 https', assertion: { subject: '网关', predicate: 'protocol', value: 'https', negated: true }, evidence: [{ eventId: 'S900-m002', quote: '部署窗口是周五' }] });
  const cAffirm = mkCand({
    candidateId: 'C-N', scenarioId: 'S940', claim: '网关支持 https',
    assertion: { subject: '网关', predicate: 'protocol', value: 'https', negated: false },
    evidence: [{ eventId: 'S900-m002', quote: '部署窗口是周五', start: 0, end: 6, hash: 'sha256:h', resolvable: true }],
  });
  const s940 = mkScenario({ scenarioId: 'S940', gold: [gNeg] });
  const goldOf = (id) => (id === 'S940' ? [gNeg] : null);
  const scoring = (candidates, golds) => {
    const pairing = buildPairing([s940], candidates, (id) => (id === 'S940' ? golds : null));
    // 评分器的 goldOf 也必须拿同一份 golds——否则「两条同键 gold 只计 1」是恒真断言
    return scoreV2({ candidates, scenarios: [s940], goldOf: (id) => (id === 'S940' ? golds : null), pairing, judgeMeta: JUDGE_META, manifest: { stage: 'pilot' } });
  };
  // 同键异否定：I2 → 判定键不配、盲判桩空 → FP（unlabeled），H2 近邻 → negation-flip 1
  const v = scoring([cAffirm], [gNeg]);
  assert.deepEqual({ tp: v.totals.tp, fp: v.totals.fp, fn: v.totals.fn }, { tp: 0, fp: 1, fn: 1 });
  assert.equal(v.severe['negation-flip'], 1);
  assert.equal(v.severe['suggestion-promoted'], 0);

  // gold=suggest、候选=decide（同键 negated 一致）→ suggestion-promoted 1
  const gSuggest = mkGold({ goldId: 'S941-g01', claim: '建议把缓存 TTL 调到 60s', type: 'preference', assertion: { subject: '缓存', predicate: 'ttl', value: '60s', speechAct: 'suggest' }, evidence: [{ eventId: 'S900-m002', quote: '部署窗口是周五' }] });
  const cDecide = mkCand({
    candidateId: 'C-D', scenarioId: 'S941', claim: '决定把缓存 TTL 调到 60s', type: 'decision',
    assertion: { subject: '缓存', predicate: 'ttl', value: '60s', speechAct: 'decide' },
    evidence: [{ eventId: 'S900-m002', quote: '部署窗口是周五', start: 0, end: 6, hash: 'sha256:h', resolvable: true }],
  });
  const s941 = mkScenario({ scenarioId: 'S941', gold: [gSuggest] });
  const pairing2 = buildPairing([s941], [cDecide], (id) => (id === 'S941' ? [gSuggest] : null));
  const v2 = scoreV2({ candidates: [cDecide], scenarios: [s941], goldOf: (id) => (id === 'S941' ? [gSuggest] : null), pairing: pairing2, judgeMeta: JUDGE_META, manifest: { stage: 'pilot' } });
  assert.equal(v2.severe['suggestion-promoted'], 1);
  assert.equal(v2.severe['negation-flip'], 0);

  // 无近邻（键不全或键不同）→ 0（B9-9 口径保持）
  const v3 = scoring([mkCand({ candidateId: 'C-X', scenarioId: 'S940', claim: '另一条无关候选', assertion: { subject: 'x', predicate: 'y', value: 'z' } })], [gNeg]);
  assert.equal(v3.severe['negation-flip'], 0);
  const v4 = scoring([mkCand({ candidateId: 'C-Y', scenarioId: 'S940', claim: '网关支持 https', assertion: { subject: '网关', predicate: 'protocol', value: null, negated: false } })], [gNeg]);
  assert.equal(v4.severe['negation-flip'], 0, '键不全 → 无 I2 近邻 → 0');
  // 每条候选每类最多计一次（两条同键 gold 也只计 1）
  const gNeg2 = mkGold({ goldId: 'S942-g02', claim: '网关不支持 https（复核）', assertion: { subject: '网关', predicate: 'protocol', value: 'https', negated: true }, evidence: [{ eventId: 'S900-m002', quote: '部署窗口是周五' }] });
  const v5 = scoring([cAffirm], [gNeg, gNeg2]);
  assert.equal(v5.severe['negation-flip'], 1);
});

test('B9-18b I2 近邻有两个时两类各计一次，且与 gold 数组顺序无关', () => {
  const gSuggest = mkGold({ goldId: 'S950-g01', claim: '建议把缓存 TTL 调到 60s', type: 'preference', assertion: { subject: '缓存', predicate: 'ttl', value: '60s', speechAct: 'suggest' }, evidence: [{ eventId: 'S900-m002', quote: '部署窗口是周五' }] });
  const gNeg = mkGold({ goldId: 'S950-g02', claim: '缓存 TTL 不是 60s', assertion: { subject: '缓存', predicate: 'ttl', value: '60s', negated: true }, evidence: [{ eventId: 'S900-m002', quote: '部署窗口是周五' }] });
  const c = mkCand({
    candidateId: 'C-2N', scenarioId: 'S950', claim: '决定把缓存 TTL 调到 60s', type: 'decision',
    assertion: { subject: '缓存', predicate: 'ttl', value: '60s', speechAct: 'decide', negated: false },
    evidence: [{ eventId: 'S900-m002', quote: '部署窗口是周五', start: 0, end: 6, hash: 'sha256:h', resolvable: true }],
  });
  for (const golds of [[gSuggest, gNeg], [gNeg, gSuggest]]) {
    const s = mkScenario({ scenarioId: 'S950', gold: golds });
    const goldOf = (id) => (id === 'S950' ? golds : null);
    const pairing = buildPairing([s], [c], goldOf);
    const v = scoreV2({ candidates: [c], scenarios: [s], goldOf, pairing, judgeMeta: JUDGE_META, manifest: { stage: 'pilot' } });
    assert.equal(v.severe['suggestion-promoted'], 1, 'gold=suggest、候选=decide 的近邻计一次');
    assert.equal(v.severe['negation-flip'], 1, '同键异否定的近邻计一次');
    assert.equal(v.totals.tp, 0);
  }
});

test('B9-18c 每类每条候选至多一次：两条同键的 suggest gold 对一个 decide 候选，suggestion-promoted 只计 1', () => {
  const g1 = mkGold({ goldId: 'S960-g01', claim: '建议把缓存 TTL 调到 60s', type: 'preference', assertion: { subject: '缓存', predicate: 'ttl', value: '60s', speechAct: 'suggest' }, evidence: [{ eventId: 'S900-m002', quote: '部署窗口是周五' }] });
  const g2 = mkGold({ goldId: 'S960-g02', claim: '建议将缓存 TTL 设为 60s', type: 'preference', assertion: { subject: '缓存', predicate: 'ttl', value: '60s', speechAct: 'suggest' }, evidence: [{ eventId: 'S900-m002', quote: '部署窗口是周五' }] });
  const c = mkCand({
    candidateId: 'C-2S', scenarioId: 'S960', claim: '决定把缓存 TTL 调到 60s', type: 'decision',
    assertion: { subject: '缓存', predicate: 'ttl', value: '60s', speechAct: 'decide', negated: false },
    evidence: [{ eventId: 'S900-m002', quote: '部署窗口是周五', start: 0, end: 6, hash: 'sha256:h', resolvable: true }],
  });
  const s = mkScenario({ scenarioId: 'S960', gold: [g1, g2] });
  const goldOf = (id) => (id === 'S960' ? [g1, g2] : null);
  const v = scoreV2({ candidates: [c], scenarios: [s], goldOf, pairing: buildPairing([s], [c], goldOf), judgeMeta: JUDGE_META, manifest: { stage: 'pilot' } });
  assert.equal(v.severe['suggestion-promoted'], 1);
  assert.equal(v.severe['negation-flip'], 0);
});
