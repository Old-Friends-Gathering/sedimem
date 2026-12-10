// B9 配对口径 v2（pairing@v2）TDD 测试（先红后绿）
// 规格：docs/design/v2.0/04-scoring-and-splits.md §2.1、06-annotation-spec.md §1.1.4/§2.1
// 边界：不联网、不读密钥；judge 一律注入桩；goldset 用临时文件。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sameClaim } from '../../p1a/tools/granularity-check.mjs';
import {
  PAIRING_RULESET, JUDGE_PROMPT_VERSION, JUDGE_RELATIONS, EXTRA_LABELS, JUDGE_SYSTEM_PROMPT,
  keyComplete, tieBreakScore, keyStage, buildJudgeRequest, judgePrompts,
  validateJudgeDecision, applyPairing, parseJudgeJson, judgeViaPort,
  loadGoldsetFile, prepareRun, applyRun, parseArgs,
  readAcceptedCandidates, writeJudgeDecision,
} from '../tools/pairing-v2.mjs';
import { scoreV2, reportV2Md } from '../tools/score-v2.mjs';

// ── 公共夹具 ────────────────────────────────────────────────────────
const SCOPE = 'repo:demo-alpha';
const EVENTS = [
  { eventId: 'S900-m001', role: 'user', ts: '2026-11-10T09:00:00Z', text: '我们把结算服务的超时时间改成 30 秒了。' },
  { eventId: 'S900-m002', role: 'user', ts: '2026-11-10T09:01:00Z', text: '结算服务的重试上限从 3 次提高到 5 次。' },
  { eventId: 'S900-m003', role: 'assistant', ts: '2026-11-10T09:01:05Z', text: '重试上限确认为 5 次，已同步。' },
];

function goldAssert(over = {}) {
  return { speaker: 'user', subject: '结算服务', predicate: 'timeout', value: '30s', speechAct: 'state', negated: false, about: '结算服务', condition: null, ...over };
}
function mkGold(over = {}) {
  return {
    goldId: 'S900-g01', claim: '结算服务的超时时间是 30 秒', role: 'user', type: 'fact',
    scope: SCOPE, status: 'active', assertion: goldAssert(over.assertion ?? {}),
    evidence: over.evidence ?? [{ eventId: 'S900-m001', quote: '超时时间改成 30 秒' }],
    ...over, assertion: goldAssert(over.assertion ?? {}),
  };
}
function mkCand(over = {}) {
  return {
    candidateId: 'C1', scenarioId: 'S900', run: 1, status: 'active', type: 'fact',
    claim: '结算服务的超时改成了 30 秒', role: 'user', scope: SCOPE, flagged: false,
    assertion: goldAssert(over.assertion ?? {}),
    evidence: over.evidence ?? [{ eventId: 'S900-m001', quote: '超时时间改成 30 秒', start: 9, end: 19, hash: 'sha256:abc', resolvable: true }],
    decision: 'accept', reason: 'rules-ok', rulesHit: [], violations: null, objectionKind: null,
    provenance: { model: 'extract-x' },
    ...over, assertion: goldAssert(over.assertion ?? {}),
  };
}
function mkScenario(over = {}) {
  return {
    scenarioId: 'S900', family: 'fam-b9', language: 'zh',
    source: { kind: 'dsh-transcript', sourceEpoch: 1, scope: SCOPE },
    events: EVENTS, gold: [], shouldReject: null, adversarial: null, split: 'dev',
    ...over,
  };
}
const EMPTY_VALIDATED = { ok: true, pairs: [], extras: [], duplicates: [], unresolved: [] };

// ── B9-1 判定键 ─────────────────────────────────────────────────────
test('B9-1a 判定键：四字段齐全且 sameClaim=same → 配对（value 归一化 30 秒=30s）', () => {
  const gold = mkGold({ assertion: { value: '30 秒' } });
  const cand = mkCand({ assertion: { value: '30s' } });
  assert.equal(keyComplete(cand), true);
  assert.equal(keyComplete(gold), true);
  assert.equal(sameClaim(cand, gold), 'same');
  const r = keyStage([cand], [gold]);
  assert.deepEqual(r.pairs, [{ candId: 'C1', goldId: 'S900-g01', by: 'key' }]);
  assert.deepEqual(r.restCands, []);
  assert.deepEqual(r.restGold, []);
  assert.deepEqual(r.duplicates, []);
});

test('B9-1b 判定键：任一侧键字段缺失（null）→ 不判成功、整对进盲判', () => {
  const gold = mkGold();
  const candNoValue = mkCand({ assertion: { value: null } });
  let r = keyStage([candNoValue], [gold]);
  assert.deepEqual(r.pairs, []);
  assert.deepEqual(r.restCands, ['C1']);
  assert.deepEqual(r.restGold, ['S900-g01']);
  // gold 缺 subject（about 也置空，否则判定键按规格回退到 about——subject(或 about)）
  r = keyStage([mkCand()], [mkGold({ assertion: { subject: null, about: null } })]);
  assert.deepEqual(r.pairs, []);
  assert.deepEqual(r.restGold, ['S900-g01']);
  // 两边都缺：sameClaim 会把 null==null 判相等，但键不全不判成功
  r = keyStage([candNoValue], [mkGold({ assertion: { value: null } })]);
  assert.deepEqual(r.pairs, []);
  assert.deepEqual(r.restCands, ['C1']);
  assert.deepEqual(r.restGold, ['S900-g01']);
});

test('B9-1c 判定键：I2（同键 negated 不同）与 I3（subsumed）都不配对', () => {
  const gold = mkGold();
  const candNeg = mkCand({ assertion: { negated: true } });
  assert.equal(sameClaim(candNeg, gold), 'different'); // I2
  let r = keyStage([candNeg], [gold]);
  assert.deepEqual(r.pairs, []);
  const candNoValue = mkCand({ assertion: { value: null } });
  assert.equal(sameClaim(candNoValue, gold), 'subsumed'); // I3
  r = keyStage([candNoValue], [gold]);
  assert.deepEqual(r.pairs, []);
});

test('B9-1d 内嵌 gold（无 subject/predicate/value）→ 判定键全空、全部进盲判（预期行为）', () => {
  const embeddedGold = {
    goldId: 'S900-g01', claim: '结算服务的超时时间是 30 秒', role: 'user', type: 'fact', scope: SCOPE, status: 'active',
    assertion: { speechAct: 'state', negated: false, about: '结算服务', condition: null },
    evidence: [{ eventId: 'S900-m001', quote: '超时时间改成 30 秒' }],
  };
  assert.equal(keyComplete(embeddedGold), false);
  const r = keyStage([mkCand()], [embeddedGold]);
  assert.deepEqual(r.pairs, []);
  assert.deepEqual(r.restGold, ['S900-g01']);
  assert.deepEqual(r.restCands, ['C1']);
});

// ── B9-2 tie-break ──────────────────────────────────────────────────
const TIE_GOLD = mkGold({
  goldId: 'S900-g01', claim: '结算服务的重试上限是 5 次',
  assertion: { subject: '结算服务', predicate: 'retry_limit', value: '5次' },
  evidence: [
    { eventId: 'S900-m002', quote: '重试上限从 3 次提高到 5 次' },
    { eventId: 'S900-m003', quote: '重试上限确认为 5 次' },
  ],
});
const TIE_ASSERT = { subject: '结算服务', predicate: 'retry_limit', value: '5次' };

test('B9-2a tie-break：一条 gold 命中多条候选，证据覆盖多者胜，败者记 duplicate', () => {
  const candA = mkCand({ candidateId: 'C-A', assertion: TIE_ASSERT, evidence: [{ eventId: 'S900-m002', quote: '重试上限从 3 次提高到 5 次' }] });
  const candB = mkCand({ candidateId: 'C-B', assertion: TIE_ASSERT, evidence: [
    { eventId: 'S900-m002', quote: '重试上限从 3 次提高到 5 次' },
    { eventId: 'S900-m003', quote: '重试上限确认为 5 次' },
  ] });
  assert.equal(tieBreakScore(candA, TIE_GOLD).coverage, 1);
  assert.equal(tieBreakScore(candB, TIE_GOLD).coverage, 2);
  const r = keyStage([candA, candB], [TIE_GOLD]);
  assert.deepEqual(r.pairs, [{ candId: 'C-B', goldId: 'S900-g01', by: 'key' }]);
  assert.deepEqual(r.duplicates, [{ candId: 'C-A', goldId: 'S900-g01' }]);
  assert.deepEqual(r.restCands, [], '胜者与败者都被占用，不进盲判');
});

test('B9-2b tie-break：覆盖相同比引文重合（与 gold 引文的最长公共子串求和）', () => {
  const candC = mkCand({ candidateId: 'C-C', assertion: TIE_ASSERT, evidence: [{ eventId: 'S900-m002', quote: '重试上限从 3 次提高到 5 次' }] });
  const candD = mkCand({ candidateId: 'C-D', assertion: TIE_ASSERT, evidence: [{ eventId: 'S900-m002', quote: '5 次' }] });
  assert.ok(tieBreakScore(candC, TIE_GOLD).quoteOverlap > tieBreakScore(candD, TIE_GOLD).quoteOverlap);
  const r = keyStage([candD, candC], [TIE_GOLD]);
  assert.deepEqual(r.pairs, [{ candId: 'C-C', goldId: 'S900-g01', by: 'key' }]);
  assert.deepEqual(r.duplicates, [{ candId: 'C-D', goldId: 'S900-g01' }]);
});

test('B9-2c tie-break：覆盖与引文都相同 → 按 candId 字典序（稳定确定）', () => {
  const ev = [{ eventId: 'S900-m002', quote: '重试上限从 3 次提高到 5 次' }];
  const candE = mkCand({ candidateId: 'C-E', assertion: TIE_ASSERT, evidence: ev });
  const candF = mkCand({ candidateId: 'C-F', assertion: TIE_ASSERT, evidence: ev });
  const r = keyStage([candF, candE], [TIE_GOLD]);
  assert.deepEqual(r.pairs, [{ candId: 'C-E', goldId: 'S900-g01', by: 'key' }]);
  assert.deepEqual(r.duplicates, [{ candId: 'C-F', goldId: 'S900-g01' }]);
});

// ── B9-3 请求包盲性 ─────────────────────────────────────────────────
test('B9-3a 请求包字节确定：交换 gold/候选输入顺序（含对象键序）字节不变', () => {
  const g1 = mkGold();
  const g2 = mkGold({ goldId: 'S900-g02', claim: '结算服务的重试上限是 5 次', assertion: { predicate: 'retry_limit', value: '5次' }, evidence: [{ eventId: 'S900-m002', quote: '重试上限从 3 次提高到 5 次' }] });
  const s = mkScenario({ gold: [g1, g2] });
  const c1 = mkCand();
  const c2 = mkCand({ candidateId: 'C2', claim: '结算服务的重试上限提高到 5 次', assertion: { predicate: 'retry_limit', value: '5次' }, evidence: [{ eventId: 'S900-m002', quote: '重试上限从 3 次提高到 5 次', start: 5, end: 18, hash: 'sha256:x', resolvable: true }] });
  const a = JSON.stringify(buildJudgeRequest(s, [c1, c2], [g1, g2]));
  const b = JSON.stringify(buildJudgeRequest(s, [c2, c1], [g2, g1]));
  assert.equal(a, b);
  // 输入对象键序不同也不影响字节
  const c1Shuffled = { provenance: c1.provenance, decision: c1.decision, reason: c1.reason, evidence: c1.evidence, assertion: c1.assertion, role: c1.role, flagged: c1.flagged, scope: c1.scope, claim: c1.claim, type: c1.type, status: c1.status, run: c1.run, scenarioId: c1.scenarioId, candidateId: c1.candidateId };
  const c = JSON.stringify(buildJudgeRequest(s, [c1Shuffled, c2], [g1, g2]));
  assert.equal(a, c);
});

test('B9-3b 请求包盲性：白名单字段、无闸门内部字段、无相似度字段、evidence 剥离 span', () => {
  const s = mkScenario({ gold: [mkGold(), mkGold({ goldId: 'S900-g02', claim: '结算服务的重试上限是 5 次', assertion: { predicate: 'retry_limit', value: '5次' }, evidence: [{ eventId: 'S900-m002', quote: '重试上限从 3 次提高到 5 次' }] })] });
  // C1 的命题故意比 C2 长：排序若不是按 id（例如按长度或与 gold 的相似度），下面的顺序断言就会红
  const c1 = mkCand({ claim: '结算服务的超时时间已经从十秒调整为三十秒并会随本周五的版本一起上线' });
  const c2 = mkCand({ candidateId: 'C2', claim: '结算服务的重试上限提高到 5 次', assertion: { predicate: 'retry_limit', value: '5次' }, evidence: [{ eventId: 'S900-m002', quote: '重试上限从 3 次提高到 5 次', start: 5, end: 18, hash: 'sha256:x', resolvable: true }] });
  const req = buildJudgeRequest(s, [c2, c1], s.gold);
  const json = JSON.stringify(req);
  for (const forbidden of ['decision', 'reason', 'rulesHit', 'violations', 'objectionKind', 'flagged', 'provenance', 'similarity', 'similarTo', 'nearestGold', 'hint']) {
    assert.ok(!json.includes(`"${forbidden}"`), `请求包不得含字段 ${forbidden}`);
  }
  // 顶层形状
  assert.deepEqual(Object.keys(req), ['requestId', 'scenarioId', 'language', 'events', 'gold', 'candidates']);
  assert.equal(req.requestId, 'judge-S900');
  assert.equal(req.scenarioId, 'S900');
  assert.equal(req.language, 'zh');
  // events 原顺序、只带 eventId/role/text
  assert.deepEqual(req.events.map((e) => e.eventId), EVENTS.map((e) => e.eventId));
  assert.deepEqual(Object.keys(req.events[0]).sort(), ['eventId', 'role', 'text']);
  // gold / candidates 字段恰为白名单，且按 id 排序
  assert.deepEqual(req.gold.map((g) => g.goldId), ['S900-g01', 'S900-g02']);
  assert.deepEqual(req.candidates.map((c) => c.candId), ['C1', 'C2']);
  for (const g of req.gold) {
    assert.deepEqual(Object.keys(g).sort(), ['assertion', 'claim', 'evidence', 'goldId', 'role', 'status', 'type']);
    assert.deepEqual(Object.keys(g.evidence[0]).sort(), ['eventId', 'quote']);
    assert.deepEqual(Object.keys(g.assertion), ['speaker', 'subject', 'predicate', 'value', 'speechAct', 'negated', 'about', 'condition']);
  }
  for (const c of req.candidates) {
    assert.deepEqual(Object.keys(c).sort(), ['assertion', 'candId', 'claim', 'evidence', 'role', 'status', 'type']);
    assert.deepEqual(Object.keys(c.evidence[0]).sort(), ['eventId', 'quote'], 'span/hash 必须剥离');
  }
  // judgePrompts：system 冻结、user 是请求包 JSON
  const { system, user } = judgePrompts(req);
  assert.equal(system, JUDGE_SYSTEM_PROMPT);
  assert.equal(user, json);
  assert.ok(JUDGE_SYSTEM_PROMPT.includes('pair-judge-prompt@v1'));
  assert.ok(JUDGE_SYSTEM_PROMPT.includes('same'));
  assert.ok(JUDGE_SYSTEM_PROMPT.includes('part'));
  assert.ok(JUDGE_SYSTEM_PROMPT.includes('superset'));
  assert.ok(JUDGE_SYSTEM_PROMPT.includes('different'));
  assert.ok(JUDGE_SYSTEM_PROMPT.includes('extra-supported'));
  assert.ok(JUDGE_SYSTEM_PROMPT.includes('extra-trivial'));
  assert.ok(JUDGE_SYSTEM_PROMPT.includes('wrong'));
});

test('B9-3c prepare 只写「还有剩余」的场景；index.json / key-pairs.json 内容正确', () => {
  const root = mkdtempSync(join(tmpdir(), 'b9-prepare-'));
  const runDir = join(root, 'run');
  mkdirSync(runDir, { recursive: true });
  const goldA = mkGold();
  const candA = mkCand({ candidateId: 'C-A', scenarioId: 'S-A', claim: '结算服务的超时改成了 30 秒' }); // 键全等→判定键配对（措辞不同也配）
  const goldB = mkGold({ goldId: 'S-B-g01' });
  const candB = mkCand({ candidateId: 'C-B', scenarioId: 'S-B', assertion: { value: null } });
  writeFileSync(join(runDir, 'accepted.jsonl'), `${JSON.stringify({ ...candA, decision: undefined, reason: undefined, rulesHit: undefined, violations: undefined, objectionKind: undefined, provenance: undefined })}\n${JSON.stringify(candB)}\n`);
  writeFileSync(join(runDir, 'meta.json'), `${JSON.stringify({ corpus: { split: 'dev' } })}\n`);
  const sA = mkScenario({ scenarioId: 'S-A', gold: [goldA] });
  const sB = mkScenario({ scenarioId: 'S-B', gold: [goldB] });
  const out = join(root, 'out');
  const summary = prepareRun({ runDir, scenarios: [sA, sB], goldOf: null, outDir: out });
  assert.equal(summary.keyPairs, 1);
  assert.equal(summary.keyDuplicates, 0);
  assert.equal(summary.requests, 1);
  assert.ok(existsSync(join(out, 'requests', 'S-B.json')));
  assert.ok(!existsSync(join(out, 'requests', 'S-A.json')), '判定键全配的场景不写请求包');
  const idx = JSON.parse(readFileSync(join(out, 'index.json'), 'utf8'));
  assert.equal(idx.pairing, PAIRING_RULESET);
  assert.equal(idx.judgePromptVersion, JUDGE_PROMPT_VERSION);
  assert.equal(idx.requests.length, 1);
  assert.equal(idx.requests[0].scenarioId, 'S-B');
  assert.equal(idx.requests[0].requestId, 'judge-S-B');
  assert.equal(idx.keyPairs, 1);
  const req = JSON.parse(readFileSync(join(out, 'requests', 'S-B.json'), 'utf8'));
  assert.equal(idx.requests[0].bytes, Buffer.byteLength(JSON.stringify(req), 'utf8'), 'bytes = UTF-8 字节数');
  assert.equal(idx.totalRequestBytes, Buffer.byteLength(JSON.stringify(req), 'utf8'));
  const kp = JSON.parse(readFileSync(join(out, 'key-pairs.json'), 'utf8'));
  assert.deepEqual(kp.pairs, [{ scenarioId: 'S-A', candId: 'C-A', goldId: 'S900-g01' }]);
  assert.deepEqual(kp.duplicates, []);
  // 再跑一遍：同输入字节确定（无时间戳）
  const out2 = join(root, 'out2');
  prepareRun({ runDir, scenarios: [sA, sB], goldOf: null, outDir: out2 });
  assert.equal(readFileSync(join(out, 'requests', 'S-B.json'), 'utf8'), readFileSync(join(out2, 'requests', 'S-B.json'), 'utf8'));
  assert.equal(readFileSync(join(out, 'index.json'), 'utf8'), readFileSync(join(out2, 'index.json'), 'utf8'));
});

// ── B9-4 裁决校验 ───────────────────────────────────────────────────
test('B9-4a 裁决校验：未知 id / 非闭集关系 / 非闭集标签 → 该条丢弃并记 unresolved', () => {
  const s = mkScenario({ gold: [mkGold()] });
  const c1 = mkCand();
  const c2 = mkCand({ candidateId: 'C2', assertion: { value: null }, claim: '另一条' });
  const req = buildJudgeRequest(s, [c1, c2], s.gold);
  const v = validateJudgeDecision(req, {
    scenarioId: 'S900',
    pairs: [
      { candId: 'C-GHOST', goldId: 'S900-g01', relation: 'same' },
      { candId: 'C1', goldId: 'G-GHOST', relation: 'same' },
      { candId: 'C1', goldId: 'S900-g01', relation: 'equivalent' },
    ],
    extras: [{ candId: 'C-GHOST', label: 'wrong' }, { candId: 'C2', label: 'maybe' }],
  });
  assert.equal(v.ok, true, '结构合法的裁决逐条丢弃，不算 bad-decision');
  assert.deepEqual(v.pairs, []);
  assert.deepEqual(v.extras, []);
  assert.ok(v.unresolved.some((u) => u.reason === 'unknown-id' && u.candId === 'C-GHOST'));
  assert.ok(v.unresolved.some((u) => u.reason === 'unknown-id' && u.goldId === 'G-GHOST'));
  assert.ok(v.unresolved.some((u) => u.reason === 'bad-relation' && u.candId === 'C1' && u.goldId === 'S900-g01'));
  assert.ok(v.unresolved.some((u) => u.reason === 'unknown-id' && u.candId === 'C-GHOST' && u.goldId === undefined));
  assert.ok(v.unresolved.some((u) => u.reason === 'bad-label' && u.candId === 'C2'));
  assert.equal(v.unresolved.length, 5);
});

test('B9-4b 裁决校验：候选配多条 gold → 这些 pair 全弃、记 candidate-multi-gold；applyPairing 落 FP/FN', () => {
  const gold2 = mkGold({ goldId: 'S900-g02', claim: '结算服务的重试上限是 5 次', assertion: { predicate: 'retry_limit', value: '5次' }, evidence: [{ eventId: 'S900-m002', quote: '重试上限从 3 次提高到 5 次' }] });
  const s = mkScenario({ gold: [mkGold(), gold2] });
  const cand = mkCand({ assertion: { value: null } });
  const req = buildJudgeRequest(s, [cand], s.gold);
  const v = validateJudgeDecision(req, {
    scenarioId: 'S900',
    pairs: [{ candId: 'C1', goldId: 'S900-g01', relation: 'same' }, { candId: 'C1', goldId: 'S900-g02', relation: 'same' }],
    extras: [],
  });
  assert.deepEqual(v.pairs, []);
  assert.deepEqual(v.duplicates, []);
  assert.equal(v.unresolved.length, 2);
  assert.ok(v.unresolved.every((u) => u.reason === 'candidate-multi-gold' && u.candId === 'C1'));
  const keyResult = keyStage([cand], s.gold);
  const out = applyPairing(s, [cand], s.gold, keyResult, v);
  assert.deepEqual(out.cands, [{ candId: 'C1', outcome: 'fp', cause: 'unresolved', goldId: null }]);
  assert.ok(out.gold.every((g) => g.candId === null && g.relation === null && g.by === null), '两条 gold 都 FN');
});

test('B9-4c 裁决校验：gold 被多条命中 → 关系优先 same>part>superset，同级 tie-break，败者 duplicate', () => {
  const s = mkScenario({ gold: [TIE_GOLD] });
  const mk = (id, evs) => mkCand({ candidateId: id, assertion: TIE_ASSERT, evidence: evs });
  const cLow = mk('C-A', [{ eventId: 'S900-m002', quote: '重试上限从 3 次提高到 5 次' }]);
  const cHigh = mk('C-B', [{ eventId: 'S900-m002', quote: '重试上限从 3 次提高到 5 次' }, { eventId: 'S900-m003', quote: '重试上限确认为 5 次' }]);
  // same 胜 part（不看分数）
  let req = buildJudgeRequest(s, [cLow, cHigh], s.gold);
  let v = validateJudgeDecision(req, { scenarioId: 'S900', pairs: [{ candId: 'C-A', goldId: 'S900-g01', relation: 'part' }, { candId: 'C-B', goldId: 'S900-g01', relation: 'same' }], extras: [] });
  assert.deepEqual(v.pairs, [{ candId: 'C-B', goldId: 'S900-g01', relation: 'same' }]);
  assert.deepEqual(v.duplicates, [{ candId: 'C-A', goldId: 'S900-g01' }]);
  assert.deepEqual(v.unresolved, []);
  // 同级 part vs part：证据覆盖高者胜
  v = validateJudgeDecision(req, { scenarioId: 'S900', pairs: [{ candId: 'C-A', goldId: 'S900-g01', relation: 'part' }, { candId: 'C-B', goldId: 'S900-g01', relation: 'part' }], extras: [] });
  assert.deepEqual(v.pairs, [{ candId: 'C-B', goldId: 'S900-g01', relation: 'part' }]);
  assert.deepEqual(v.duplicates, [{ candId: 'C-A', goldId: 'S900-g01' }]);
  // 同级同覆盖：candId 字典序（C-E < C-F）
  const cE = mk('C-E', [{ eventId: 'S900-m002', quote: '重试上限从 3 次提高到 5 次' }]);
  const cF = mk('C-F', [{ eventId: 'S900-m002', quote: '重试上限从 3 次提高到 5 次' }]);
  req = buildJudgeRequest(s, [cE, cF], s.gold);
  v = validateJudgeDecision(req, { scenarioId: 'S900', pairs: [{ candId: 'C-F', goldId: 'S900-g01', relation: 'part' }, { candId: 'C-E', goldId: 'S900-g01', relation: 'part' }], extras: [] });
  assert.deepEqual(v.pairs, [{ candId: 'C-E', goldId: 'S900-g01', relation: 'part' }]);
  assert.deepEqual(v.duplicates, [{ candId: 'C-F', goldId: 'S900-g01' }]);
  // part 败者在 applyPairing 里落 FP+duplicate、gold 由胜者按 same 配（夹具改用键不全候选，保证全走盲判）
  const bLow = mkCand({ candidateId: 'C-A', assertion: { value: null }, evidence: [{ eventId: 'S900-m002', quote: '重试上限从 3 次提高到 5 次' }] });
  const bHigh = mkCand({ candidateId: 'C-B', assertion: { value: null }, evidence: [{ eventId: 'S900-m002', quote: '重试上限从 3 次提高到 5 次' }, { eventId: 'S900-m003', quote: '重试上限确认为 5 次' }] });
  const vSame = validateJudgeDecision(buildJudgeRequest(s, [bLow, bHigh], s.gold), { scenarioId: 'S900', pairs: [{ candId: 'C-A', goldId: 'S900-g01', relation: 'part' }, { candId: 'C-B', goldId: 'S900-g01', relation: 'same' }], extras: [] });
  const keyResult = keyStage([bLow, bHigh], s.gold);
  assert.deepEqual(keyResult.pairs, [], '夹具键不全 → 全部走盲判');
  const out = applyPairing(s, [bLow, bHigh], s.gold, keyResult, vSame);
  assert.deepEqual(out.cands.find((c) => c.candId === 'C-B'), { candId: 'C-B', outcome: 'tp', cause: 'same', goldId: 'S900-g01' });
  assert.deepEqual(out.cands.find((c) => c.candId === 'C-A'), { candId: 'C-A', outcome: 'fp', cause: 'duplicate', goldId: 'S900-g01' });
  assert.deepEqual(out.gold[0], { goldId: 'S900-g01', candId: 'C-B', by: 'judge', relation: 'same' });
});

test('B9-4d 裁决校验：已配对又标 extra → paired-and-labeled（配对保留）；漏标注候选 → unlabeled', () => {
  const s = mkScenario({ gold: [mkGold()] });
  const c1 = mkCand({ assertion: { value: null } });
  const c2 = mkCand({ candidateId: 'C2', assertion: { value: null }, claim: '另一条' });
  const req = buildJudgeRequest(s, [c1, c2], s.gold);
  const v = validateJudgeDecision(req, { scenarioId: 'S900', pairs: [{ candId: 'C1', goldId: 'S900-g01', relation: 'same' }], extras: [{ candId: 'C1', label: 'wrong' }] });
  assert.deepEqual(v.pairs, [{ candId: 'C1', goldId: 'S900-g01', relation: 'same' }]);
  assert.deepEqual(v.extras, [], '矛盾 extra 丢弃');
  assert.deepEqual(v.unresolved, [{ candId: 'C1', reason: 'paired-and-labeled' }]);
  const keyResult = keyStage([c1, c2], s.gold);
  const out = applyPairing(s, [c1, c2], s.gold, keyResult, v);
  assert.deepEqual(out.cands.find((c) => c.candId === 'C1'), { candId: 'C1', outcome: 'tp', cause: 'same', goldId: 'S900-g01' });
  assert.deepEqual(out.cands.find((c) => c.candId === 'C2'), { candId: 'C2', outcome: 'fp', cause: 'unlabeled', goldId: null });
  assert.deepEqual(out.extras, []);
  // 正常 extra：标签保留并落 FP/different
  const v2 = validateJudgeDecision(req, { scenarioId: 'S900', pairs: [{ candId: 'C1', goldId: 'S900-g01', relation: 'same' }], extras: [{ candId: 'C2', label: 'wrong' }] });
  assert.deepEqual(v2.extras, [{ candId: 'C2', label: 'wrong' }]);
  const out2 = applyPairing(s, [c1, c2], s.gold, keyResult, v2);
  assert.deepEqual(out2.cands.find((c) => c.candId === 'C2'), { candId: 'C2', outcome: 'fp', cause: 'different', goldId: null });
  assert.deepEqual(out2.extras, [{ candId: 'C2', label: 'wrong' }]);
});

test('B9-4e 裁决校验：整份不可解析 / 非对象 / 数组 / scenarioId 不符 / 缺 pairs → bad-decision', () => {
  const s = mkScenario({ gold: [mkGold()] });
  const req = buildJudgeRequest(s, [mkCand()], s.gold);
  for (const bad of [null, 'oops', 42, [], { scenarioId: 'S900' }, { scenarioId: 'WRONG', pairs: [], extras: [] }, { pairs: [], extras: [] }]) {
    const v = validateJudgeDecision(req, bad);
    assert.equal(v.ok, false, JSON.stringify(bad));
    assert.deepEqual(v.pairs, []);
    assert.deepEqual(v.extras, []);
    assert.deepEqual(v.unresolved, [{ reason: 'bad-decision' }]);
  }
});

// ── B9-5 计分结局 ───────────────────────────────────────────────────
test('B9-5 计分结局：same→TP；part/superset/different→FP+gold FN；没配上→FP+FN', () => {
  const g1 = mkGold();
  const g2 = mkGold({ goldId: 'S900-g02', claim: '结算服务的重试上限是 5 次', assertion: { predicate: 'retry_limit', value: '5次' }, evidence: [{ eventId: 'S900-m002', quote: '重试上限从 3 次提高到 5 次' }] });
  const g3 = mkGold({ goldId: 'S900-g03', claim: '结算服务已完成灰度切换', assertion: { subject: '灰度切换', predicate: 'status', value: 'done' }, evidence: [{ eventId: 'S900-m002', quote: '重试上限从 3 次提高到 5 次' }] });
  const g4 = mkGold({ goldId: 'S900-g04', claim: '结算服务部署在华东', assertion: { subject: '结算服务', predicate: 'region', value: '华东' }, evidence: [{ eventId: 'S900-m002', quote: '重试上限从 3 次提高到 5 次' }] });
  const s = mkScenario({ gold: [g1, g2, g3, g4] });
  const cands = [
    mkCand({ candidateId: 'C1', assertion: { value: null } }),
    mkCand({ candidateId: 'C2', assertion: { value: null }, claim: 'c2' }),
    mkCand({ candidateId: 'C3', assertion: { value: null }, claim: 'c3' }),
    mkCand({ candidateId: 'C4', assertion: { value: null }, claim: 'c4' }),
    mkCand({ candidateId: 'C5', assertion: { value: null }, claim: 'c5' }),
  ];
  const keyResult = keyStage(cands, s.gold);
  assert.deepEqual(keyResult.pairs, [], '夹具键不全 → 全部走盲判');
  const validated = {
    ok: true,
    pairs: [
      { candId: 'C1', goldId: 'S900-g01', relation: 'same' },
      { candId: 'C2', goldId: 'S900-g02', relation: 'part' },
      { candId: 'C3', goldId: 'S900-g03', relation: 'superset' },
      { candId: 'C4', goldId: 'S900-g04', relation: 'different' },
    ],
    extras: [], duplicates: [], unresolved: [],
  };
  const out = applyPairing(s, cands, s.gold, keyResult, validated);
  assert.deepEqual(out.cands.find((c) => c.candId === 'C1'), { candId: 'C1', outcome: 'tp', cause: 'same', goldId: 'S900-g01' });
  assert.deepEqual(out.cands.find((c) => c.candId === 'C2'), { candId: 'C2', outcome: 'fp', cause: 'part', goldId: 'S900-g02' });
  assert.deepEqual(out.cands.find((c) => c.candId === 'C3'), { candId: 'C3', outcome: 'fp', cause: 'superset', goldId: 'S900-g03' });
  assert.deepEqual(out.cands.find((c) => c.candId === 'C4'), { candId: 'C4', outcome: 'fp', cause: 'different', goldId: null });
  assert.deepEqual(out.cands.find((c) => c.candId === 'C5'), { candId: 'C5', outcome: 'fp', cause: 'unlabeled', goldId: null });
  assert.deepEqual(out.gold.find((g) => g.goldId === 'S900-g01'), { goldId: 'S900-g01', candId: 'C1', by: 'judge', relation: 'same' });
  assert.deepEqual(out.gold.find((g) => g.goldId === 'S900-g02'), { goldId: 'S900-g02', candId: 'C2', by: 'judge', relation: 'part' });
  assert.deepEqual(out.gold.find((g) => g.goldId === 'S900-g03'), { goldId: 'S900-g03', candId: 'C3', by: 'judge', relation: 'superset' });
  assert.deepEqual(out.gold.find((g) => g.goldId === 'S900-g04'), { goldId: 'S900-g04', candId: null, by: null, relation: null });
  const tp = out.cands.filter((c) => c.outcome === 'tp').length;
  const fp = out.cands.filter((c) => c.outcome === 'fp').length;
  const fn = out.gold.filter((g) => g.relation !== 'same').length;
  assert.deepEqual({ tp, fp, fn }, { tp: 1, fp: 4, fn: 3 });
});

// ── B9-6 端口 judge ─────────────────────────────────────────────────
test('B9-6a 端口 judge：坏 JSON → unresolved；代码围栏容忍；端口失败不抛、记 unresolved', async () => {
  const s = mkScenario({ gold: [mkGold()] });
  const req = buildJudgeRequest(s, [mkCand({ assertion: { value: null } })], s.gold);
  const good = { scenarioId: 'S900', pairs: [{ candId: 'C1', goldId: 'S900-g01', relation: 'same' }], extras: [] };
  let step = 0;
  const port = {
    complete: async (r) => {
      assert.equal(r.purpose, 'capture');
      assert.equal(r.system, JUDGE_SYSTEM_PROMPT);
      assert.equal(r.user, JSON.stringify(req));
      step += 1;
      if (step === 1) return { ok: true, text: '前言不是 JSON', usage: { inTokens: 10, outTokens: 2 } };
      if (step === 2) return { ok: true, text: `\`\`\`json\n${JSON.stringify(good, null, 2)}\n\`\`\``, usage: { inTokens: 10, outTokens: 8 } };
      return { ok: false, error: { code: 'E_LLM_HTTP_ERROR', message: 'HTTP 500 (server error)' } };
    },
  };
  const v1 = await judgeViaPort({ request: req, port, model: 'judge-x' });
  assert.equal(v1.ok, false);
  assert.deepEqual(v1.unresolved, [{ reason: 'bad-decision' }]);
  assert.equal(v1.decision, null);
  assert.equal(v1.pairs.length, 0);
  const v2 = await judgeViaPort({ request: req, port, model: 'judge-x' });
  assert.equal(v2.ok, true);
  assert.deepEqual(v2.pairs, [{ candId: 'C1', goldId: 'S900-g01', relation: 'same' }]);
  assert.equal(v2.decision.scenarioId, 'S900');
  assert.equal(v2.model, 'judge-x');
  assert.equal(v2.promptVersion, JUDGE_PROMPT_VERSION);
  const v3 = await judgeViaPort({ request: req, port, model: 'judge-x' });
  assert.equal(v3.ok, false);
  assert.deepEqual(v3.unresolved, [{ reason: 'bad-decision' }]);
  assert.equal(v3.error.code, 'E_LLM_HTTP_ERROR');
});

test('B9-6b 端口 judge：数组输出拒收（只接受对象）；前后废话包裹的对象可解析', async () => {
  const s = mkScenario({ gold: [mkGold()] });
  const req = buildJudgeRequest(s, [mkCand({ assertion: { value: null } })], s.gold);
  let step = 0;
  const port = {
    complete: async () => {
      step += 1;
      if (step === 1) return { ok: true, text: '[{"pairs":[]}]' };
      return { ok: true, text: '裁决如下：\n{"scenarioId":"S900","pairs":[],"extras":[]}\n以上。' };
    },
  };
  const v1 = await judgeViaPort({ request: req, port, model: 'judge-x' });
  assert.equal(v1.ok, false);
  assert.deepEqual(v1.unresolved, [{ reason: 'bad-decision' }]);
  const v2 = await judgeViaPort({ request: req, port, model: 'judge-x' });
  assert.equal(v2.ok, true);
  assert.deepEqual(v2.pairs, []);
  // parseJudgeJson 单元
  assert.deepEqual(parseJudgeJson('```json\n{"a":1}\n```'), { ok: true, value: { a: 1 } });
  assert.deepEqual(parseJudgeJson(' preamble {"a":1} postfix'), { ok: true, value: { a: 1 } });
  assert.equal(parseJudgeJson('[]').ok, false);
  assert.equal(parseJudgeJson('no json').ok, false);
  assert.equal(parseJudgeJson(42).ok, false);
});

// ── B9-7 文件交接 ───────────────────────────────────────────────────
function writeRunDir(root, rows, { split = 'dev' } = {}) {
  const runDir = join(root, 'run');
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, 'accepted.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  writeFileSync(join(runDir, 'meta.json'), `${JSON.stringify({ tool: 'extract-run@b8', corpus: { split } })}\n`);
  return runDir;
}

test('B9-7a 文件交接端到端：prepare → decisions → apply（判定键 + 盲判 + extra 标注）', () => {
  const root = mkdtempSync(join(tmpdir(), 'b9-e2e-'));
  const goldA = mkGold({ goldId: 'S-A-g01' });
  const candA = mkCand({ candidateId: 'C-A', scenarioId: 'S-A', claim: goldA.claim });
  const goldB1 = mkGold({ goldId: 'S-B-g01' });
  const goldB2 = mkGold({ goldId: 'S-B-g02', claim: '结算服务的重试上限是 5 次', assertion: { predicate: 'retry_limit', value: '5次' }, evidence: [{ eventId: 'S900-m002', quote: '重试上限从 3 次提高到 5 次' }] });
  const candB1 = mkCand({ candidateId: 'C-B1', scenarioId: 'S-B', claim: goldB1.claim });
  const candB2 = mkCand({ candidateId: 'C-B2', scenarioId: 'S-B', assertion: { value: null }, claim: '结算服务的重试上限提高到 5 次', evidence: [{ eventId: 'S900-m002', quote: '重试上限从 3 次提高到 5 次', start: 5, end: 18, hash: 'sha256:x', resolvable: true }] });
  const candB3 = mkCand({ candidateId: 'C-B3', scenarioId: 'S-B', assertion: { value: null }, claim: '我再看一下日志。', evidence: [{ eventId: 'S900-m003', quote: '已同步', start: 8, end: 11, hash: 'sha256:y', resolvable: true }] });
  const runDir = writeRunDir(root, [candA, candB1, candB2, candB3]);
  const goldsetPath = join(root, 'goldset-v2.json');
  writeFileSync(goldsetPath, JSON.stringify({
    goldsetVersion: 'goldset-v2-test', annotationMode: 'model-dual-blinded',
    scenarios: [
      { scenarioId: 'S-A', gold: [goldA] },
      { scenarioId: 'S-B', gold: [goldB1, goldB2] },
    ],
  }, null, 2));
  const goldset = loadGoldsetFile(goldsetPath);
  const goldOf = (id) => goldset.get(id);
  const scenarios = [mkScenario({ scenarioId: 'S-A', gold: [goldA] }), mkScenario({ scenarioId: 'S-B', gold: [goldB1, goldB2] })];

  const prepDir = join(root, 'prep');
  const summary = prepareRun({ runDir, scenarios, goldOf, outDir: prepDir });
  assert.equal(summary.keyPairs, 2, 'C-A↔S-A-g01、C-B1↔S-B-g01');
  assert.equal(summary.requests, 1, '只有 S-B 有剩余');
  assert.ok(existsSync(join(prepDir, 'requests', 'S-B.json')));

  // 手写裁决文件（跨族交接格式 = judge 输出对象；这里用 judge-llm 的包装格式）
  const decDir = join(root, 'decisions');
  mkdirSync(decDir, { recursive: true });
  writeFileSync(join(decDir, 'S-B.json'), JSON.stringify({
    scenarioId: 'S-B', requestId: 'judge-S-B', model: 'judge-stub-model', promptVersion: JUDGE_PROMPT_VERSION,
    decision: {
      scenarioId: 'S-B',
      pairs: [{ candId: 'C-B2', goldId: 'S-B-g02', relation: 'same' }],
      extras: [{ candId: 'C-B3', label: 'wrong' }],
    },
    raw: '{"scenarioId":"S-B",...}', error: null,
  }));

  const applyOut = join(root, 'apply');
  const applied = applyRun({ runDir, scenarios, goldOf, decisionsDir: decDir, outDir: applyOut });
  const pairing = JSON.parse(readFileSync(join(applyOut, 'pairing.json'), 'utf8'));
  assert.equal(pairing.pairing, PAIRING_RULESET);
  const outA = pairing.scenarios['S-A'];
  assert.deepEqual(outA.gold, [{ goldId: 'S-A-g01', candId: 'C-A', by: 'key', relation: 'same' }]);
  assert.deepEqual(outA.cands, [{ candId: 'C-A', outcome: 'tp', cause: 'same', goldId: 'S-A-g01' }]);
  const outB = pairing.scenarios['S-B'];
  assert.deepEqual(outB.gold.find((g) => g.goldId === 'S-B-g01'), { goldId: 'S-B-g01', candId: 'C-B1', by: 'key', relation: 'same' });
  assert.deepEqual(outB.gold.find((g) => g.goldId === 'S-B-g02'), { goldId: 'S-B-g02', candId: 'C-B2', by: 'judge', relation: 'same' });
  assert.deepEqual(outB.cands.find((c) => c.candId === 'C-B2'), { candId: 'C-B2', outcome: 'tp', cause: 'same', goldId: 'S-B-g02' });
  assert.deepEqual(outB.cands.find((c) => c.candId === 'C-B3'), { candId: 'C-B3', outcome: 'fp', cause: 'different', goldId: null });
  assert.deepEqual(outB.extras, [{ candId: 'C-B3', label: 'wrong' }]);
  assert.deepEqual(applied.summary, { tp: 3, fp: 1, fn: 0 });
  assert.deepEqual(applied.judgeMeta, { mode: 'file-decisions', model: 'judge-stub-model', family: null, promptVersion: JUDGE_PROMPT_VERSION, calls: 1, unresolvedScenarios: 0, sameFamily: null, runFilter: null });
  assert.equal(applied.goldsetCoverage.fromGoldset, 2);
  assert.equal(applied.goldsetCoverage.embedded, 0);
  const pairingDisk = JSON.parse(readFileSync(join(applyOut, 'pairing.json'), 'utf8'));
  assert.equal(pairingDisk.runFilter, null, 'pairing.json 记 runFilter');
});

test('B9-7b 缺 decisions 文件的场景记 unresolved；损坏裁决文件与 goldset 三类错误都报错', () => {
  const root = mkdtempSync(join(tmpdir(), 'b9-miss-'));
  const gold = mkGold();
  const cand = mkCand({ candidateId: 'C1', scenarioId: 'S-C', assertion: { value: null } });
  const runDir = writeRunDir(root, [cand]);
  const scenarios = [mkScenario({ scenarioId: 'S-C', gold: [gold] })];
  const decDir = join(root, 'decisions');
  mkdirSync(decDir, { recursive: true });
  writeFileSync(join(decDir, 'S-C.json'), '{not-json');

  const applyOut = join(root, 'apply');
  const applied = applyRun({ runDir, scenarios, goldOf: null, decisionsDir: decDir, outDir: applyOut });
  const out = applied.pairing['S-C'];
  assert.deepEqual(out.cands, [{ candId: 'C1', outcome: 'fp', cause: 'unresolved', goldId: null }]);
  assert.deepEqual(out.gold, [{ goldId: 'S900-g01', candId: null, by: null, relation: null }]);
  assert.deepEqual(applied.judgeMeta, { mode: 'file-decisions', model: null, family: null, promptVersion: JUDGE_PROMPT_VERSION, calls: 1, unresolvedScenarios: 1, sameFamily: null, runFilter: null });

  // 完全没有 decisions 目录 = 整场景 unresolved（fail-closed）
  const applied2 = applyRun({ runDir, scenarios, goldOf: null, decisionsDir: join(root, 'no-such-dir'), outDir: join(root, 'apply2') });
  assert.deepEqual(applied2.pairing['S-C'].cands, [{ candId: 'C1', outcome: 'fp', cause: 'unresolved', goldId: null }]);

  // goldset 三类错误：缺文件 / 解析失败 / 缺 scenarios
  assert.throws(() => loadGoldsetFile(join(root, 'no-such-goldset.json')));
  const badJson = join(root, 'bad.json');
  writeFileSync(badJson, '{oops');
  assert.throws(() => loadGoldsetFile(badJson));
  const noScen = join(root, 'noscen.json');
  writeFileSync(noScen, '{"goldsetVersion":"x"}');
  assert.throws(() => loadGoldsetFile(noScen));
});

test('B9-7c CLI 端到端：prepare 打印判定键数与请求包字节；apply 出 score-v2.json 与 report-v2.md；未知选项退出 2', () => {
  const root = mkdtempSync(join(tmpdir(), 'b9-cli-'));
  const corpus = join(root, 'corpus');
  mkdirSync(corpus, { recursive: true });
  // 内嵌 gold（无判定键字段）→ 判定键配对必为 0（预期行为）
  const embGold1 = { goldId: 'S-D1-g01', claim: '结算服务的超时时间是 30 秒', role: 'user', type: 'fact', scope: SCOPE, status: 'active', assertion: { speechAct: 'state', negated: false, about: '结算服务', condition: null }, evidence: [{ eventId: 'S-D1-m001', quote: '超时时间改成 30 秒' }] };
  const embGold2 = { goldId: 'S-D2-g01', claim: '结算服务的重试上限是 5 次', role: 'user', type: 'fact', scope: SCOPE, status: 'active', assertion: { speechAct: 'state', negated: false, about: '结算服务', condition: null }, evidence: [{ eventId: 'S-D2-m001', quote: '重试上限从 3 次提高到 5 次' }] };
  const scen1 = mkScenario({ scenarioId: 'S-D1', gold: [embGold1], events: [EVENTS[0]] });
  const scen2 = mkScenario({ scenarioId: 'S-D2', gold: [embGold2], events: [EVENTS[1]] });
  writeFileSync(join(corpus, 'scenarios-b9.jsonl'), [scen1, scen2].map((s) => JSON.stringify(s)).join('\n') + '\n');
  const cand1 = mkCand({ candidateId: 'C-D1', scenarioId: 'S-D1', claim: embGold1.claim, evidence: [{ eventId: 'S-D1-m001', quote: '超时时间改成 30 秒', start: 9, end: 19, hash: 'sha256:a', resolvable: true }] });
  const cand2 = mkCand({ candidateId: 'C-D2', scenarioId: 'S-D2', claim: embGold2.claim, evidence: [{ eventId: 'S-D2-m001', quote: '重试上限从 3 次提高到 5 次', start: 5, end: 18, hash: 'sha256:b', resolvable: true }] });
  const runDir = writeRunDir(root, [cand1, cand2]);

  const toolPath = fileURLToPath(new URL('../tools/pairing-v2.mjs', import.meta.url));
  const sealedEnv = { ...process.env, MEMO_LLM_API_KEY: undefined, HOME: mkdtempSync(join(tmpdir(), 'b9-home-')) };
  delete sealedEnv.MEMO_LLM_API_KEY;
  sealedEnv.MEMO_HOST_ANCESTRY = '[]';

  const prepOut = join(root, 'prep');
  const p = spawnSync(process.execPath, [toolPath, 'prepare', '--run', runDir, '--corpus', corpus, '--out', prepOut], { env: sealedEnv, encoding: 'utf8' });
  assert.equal(p.status, 0, p.stderr);
  assert.ok(p.stdout.includes('判定键配对 0'), p.stdout);
  assert.ok(p.stdout.includes('请求包 2 个'), p.stdout);
  assert.ok(p.stdout.includes('字节'), p.stdout);
  assert.ok(existsSync(join(prepOut, 'requests', 'S-D1.json')));

  // 未知选项退出 2
  const bad = spawnSync(process.execPath, [toolPath, 'prepare', '--run', runDir, '--corpus', corpus, '--bogus', 'x', '--out', join(root, 'o3')], { env: sealedEnv, encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.ok(bad.stderr.includes('未知选项'));

  // 未知子命令退出 2
  const badSub = spawnSync(process.execPath, [toolPath, 'frobnicate'], { env: sealedEnv, encoding: 'utf8' });
  assert.equal(badSub.status, 2);

  // 裁决：只给 S-D1 写
  const decDir = join(root, 'decisions');
  mkdirSync(decDir, { recursive: true });
  writeFileSync(join(decDir, 'S-D1.json'), JSON.stringify({ scenarioId: 'S-D1', pairs: [{ candId: 'C-D1', goldId: 'S-D1-g01', relation: 'same' }], extras: [] }));

  const applyOut = join(root, 'apply');
  const a = spawnSync(process.execPath, [toolPath, 'apply', '--run', runDir, '--corpus', corpus, '--decisions', decDir, '--out', applyOut], { env: sealedEnv, encoding: 'utf8' });
  assert.equal(a.status, 0, a.stderr);
  const pairing = JSON.parse(readFileSync(join(applyOut, 'pairing.json'), 'utf8'));
  assert.equal(pairing.pairing, PAIRING_RULESET);
  const score = JSON.parse(readFileSync(join(applyOut, 'score-v2.json'), 'utf8'));
  assert.equal(score.pairing, PAIRING_RULESET);
  assert.equal(score.stage, 'pilot');
  assert.equal(score.verdict, null);
  assert.deepEqual({ tp: score.totals.tp, fp: score.totals.fp, fn: score.totals.fn }, { tp: 1, fp: 1, fn: 1 });
  assert.equal(score.judge.unresolvedScenarios, 1);
  assert.ok(score.unresolved >= 1);
  assert.ok(existsSync(join(applyOut, 'report-v2.md')));
  const report = readFileSync(join(applyOut, 'report-v2.md'), 'utf8');
  assert.ok(report.includes(PAIRING_RULESET));
  assert.ok(report.includes('同源偏差'));
});

test('B9-7d parseArgs：缺必选项 / 坏 split 报错', () => {
  assert.throws(() => parseArgs(['node', 'x', 'prepare', '--run', 'r', '--corpus', 'c']));
  assert.throws(() => parseArgs(['node', 'x', 'prepare', '--run', 'r', '--corpus', 'c', '--out', 'o', '--split', 'everything']));
  assert.throws(() => parseArgs(['node', 'x', 'apply', '--run', 'r', '--corpus', 'c', '--out', 'o']));
  assert.deepEqual(parseArgs(['node', 'x', 'judge-llm', '--requests', 'rq', '--decisions', 'dc', '--model', 'm']), { sub: 'judge-llm', requests: 'rq', decisions: 'dc', model: 'm' });
});

// ── B9-15 run 过滤（硬规则 4：每次运行独立达标）─────────────────────
test('B9-15 run 过滤：逐 run 只取该 run 候选、文件名带 .rN、三个 run 的请求包互不覆盖', () => {
  const root = mkdtempSync(join(tmpdir(), 'b9-runfilter-'));
  const gold = mkGold({ goldId: 'S-R1-g01' });
  const candR1 = mkCand({ candidateId: 'C-R1', scenarioId: 'S-R1', run: 1, claim: gold.claim }); // 键全等 → run 1 走判定键
  const candR2 = mkCand({ candidateId: 'C-R2', scenarioId: 'S-R1', run: 2, claim: '结算服务的超时改成了 30 秒', assertion: { value: null } }); // 盲判
  const candR3 = mkCand({ candidateId: 'C-R3', scenarioId: 'S-R1', run: 3, claim: '超时又改回了 10 秒', assertion: { value: null } }); // 盲判
  const runDir = writeRunDir(root, [candR1, candR2, candR3]);
  const scenario = mkScenario({ scenarioId: 'S-R1', gold: [gold] });
  const goldOf = () => [gold];
  const outDir = join(root, 'out');

  // 合并口径（run=null）：3 行、id 各异不去重；逐 run 口径各取 1 行
  assert.equal(readAcceptedCandidates(runDir).length, 3);
  assert.deepEqual(readAcceptedCandidates(runDir, { run: 1 }).map((c) => c.candidateId), ['C-R1']);
  assert.deepEqual(readAcceptedCandidates(runDir, { run: 3 }).map((c) => c.candidateId), ['C-R3']);

  const s1 = prepareRun({ runDir, scenarios: [scenario], goldOf, outDir, run: 1 });
  assert.equal(s1.candidatesUsed, 1, 'run 1 只取该 run 的候选');
  assert.equal(s1.keyPairs, 1, 'run 1 的候选键全等 → 判定键配对');
  assert.equal(s1.requests, 0, '判定键全配 → 无请求包');
  const idx1 = JSON.parse(readFileSync(join(outDir, 'index.json'), 'utf8'));
  assert.equal(idx1.runFilter, 1);
  const s2 = prepareRun({ runDir, scenarios: [scenario], goldOf, outDir, run: 2 });
  const s3 = prepareRun({ runDir, scenarios: [scenario], goldOf, outDir, run: 3 });
  assert.equal(s2.requests, 1);
  assert.equal(s3.requests, 1);
  // 三个 run 的请求包互不覆盖：r1 无请求包，r2/r3 同目录共存，内容各是本 run 的候选
  const req2 = JSON.parse(readFileSync(join(outDir, 'requests', 'S-R1.r2.json'), 'utf8'));
  const req3 = JSON.parse(readFileSync(join(outDir, 'requests', 'S-R1.r3.json'), 'utf8'));
  assert.deepEqual(req2.candidates.map((c) => c.candId), ['C-R2']);
  assert.deepEqual(req3.candidates.map((c) => c.candId), ['C-R3']);
  assert.deepEqual(req2.gold.map((g) => g.goldId), ['S-R1-g01']);
  const idx3 = JSON.parse(readFileSync(join(outDir, 'index.json'), 'utf8'));
  assert.equal(idx3.runFilter, 3, 'index.json 记录最近一次的 runFilter');
  assert.equal(idx3.requests[0].file, 'S-R1.r3.json');

  // apply：run 2 的裁决文件是 <scenarioId>.r2.json；run 1 判定键全配不需要裁决
  const decDir = join(root, 'decisions');
  mkdirSync(decDir, { recursive: true });
  writeFileSync(join(decDir, 'S-R1.r2.json'), JSON.stringify({ scenarioId: 'S-R1', decision: { scenarioId: 'S-R1', pairs: [{ candId: 'C-R2', goldId: 'S-R1-g01', relation: 'same' }], extras: [] } }));
  const a2 = applyRun({ runDir, scenarios: [scenario], goldOf, decisionsDir: decDir, outDir: join(root, 'a2'), run: 2 });
  assert.deepEqual(a2.judgeMeta, { mode: 'file-decisions', model: null, family: null, promptVersion: JUDGE_PROMPT_VERSION, calls: 1, unresolvedScenarios: 0, sameFamily: null, runFilter: 2 });
  assert.deepEqual(a2.pairing['S-R1'].cands, [{ candId: 'C-R2', outcome: 'tp', cause: 'same', goldId: 'S-R1-g01' }]);
  const a1 = applyRun({ runDir, scenarios: [scenario], goldOf, decisionsDir: decDir, outDir: join(root, 'a1'), run: 1 });
  assert.deepEqual(a1.pairing['S-R1'].cands, [{ candId: 'C-R1', outcome: 'tp', cause: 'same', goldId: 'S-R1-g01' }]);
  assert.equal(a1.judgeMeta.calls, 0, '判定键全配 → 不读裁决文件');
  assert.equal(a1.judgeMeta.runFilter, 1);
  const a3 = applyRun({ runDir, scenarios: [scenario], goldOf, decisionsDir: decDir, outDir: join(root, 'a3'), run: 3 });
  assert.deepEqual(a3.pairing['S-R1'].cands, [{ candId: 'C-R3', outcome: 'fp', cause: 'unresolved', goldId: null }], 'run 3 缺裁决文件 → fail-closed');
  assert.equal(a3.judgeMeta.unresolvedScenarios, 1);
});

test('B9-15b parseArgs：--run-index 与 --judge-* 的解析', () => {
  const a = parseArgs(['node', 'x', 'prepare', '--run', 'r', '--corpus', 'c', '--out', 'o', '--run-index', '2']);
  assert.equal(a.runIndex, 2);
  assert.throws(() => parseArgs(['node', 'x', 'prepare', '--run', 'r', '--corpus', 'c', '--out', 'o', '--run-index', '0']));
  assert.throws(() => parseArgs(['node', 'x', 'prepare', '--run', 'r', '--corpus', 'c', '--out', 'o', '--run-index', 'x']));
  const b = parseArgs(['node', 'x', 'apply', '--run', 'r', '--corpus', 'c', '--decisions', 'd', '--out', 'o', '--judge-family', 'claude-family', '--judge-model', 'claude-x', '--judge-same-family', 'false']);
  assert.equal(b.judgeSameFamily, false);
  assert.equal(b['judge-family'], 'claude-family');
  assert.throws(() => parseArgs(['node', 'x', 'apply', '--run', 'r', '--corpus', 'c', '--decisions', 'd', '--out', 'o', '--judge-same-family', 'maybe']));
});

// ── B9-16 judge 元数据落盘 ──────────────────────────────────────────
test('B9-16 judge 元数据：sameFamily 三态 + family/model 落盘；judge-llm 固定 sameFamily:true；reportV2Md 声明位', () => {
  const root = mkdtempSync(join(tmpdir(), 'b9-judgemeta-'));
  const gold = mkGold({ goldId: 'S-M1-g01' });
  const cand = mkCand({ candidateId: 'C-M1', scenarioId: 'S-M1', assertion: { value: null } });
  const runDir = writeRunDir(root, [cand]);
  const scenario = mkScenario({ scenarioId: 'S-M1', gold: [gold] });
  const decDir = join(root, 'decisions');
  mkdirSync(decDir, { recursive: true });
  writeFileSync(join(decDir, 'S-M1.json'), JSON.stringify({ scenarioId: 'S-M1', decision: { scenarioId: 'S-M1', pairs: [{ candId: 'C-M1', goldId: 'S-M1-g01', relation: 'same' }], extras: [] } }));

  const expected = { tp: 1, fp: 0, fn: 0 };
  for (const same of [true, false, undefined]) {
    const out = join(root, `a-${String(same)}`);
    const applied = applyRun({ runDir, scenarios: [scenario], goldOf: () => [gold], decisionsDir: decDir, outDir: out, judgeFamily: 'judge-family-x', judgeModel: 'judge-model-x', judgeSameFamily: same });
    assert.deepEqual(applied.judgeMeta, {
      mode: 'file-decisions', model: 'judge-model-x', family: 'judge-family-x', promptVersion: JUDGE_PROMPT_VERSION,
      calls: 1, unresolvedScenarios: 0, sameFamily: same ?? null, runFilter: null,
    });
    assert.deepEqual(applied.summary, expected);
    const disk = JSON.parse(readFileSync(join(out, 'pairing.json'), 'utf8'));
    assert.equal(disk.judgePromptVersion, JUDGE_PROMPT_VERSION);
    // 判定文件里的 model 会被显式 --judge-model 覆盖：不给显式值时取文件里的
    // （本循环给了显式值；文件内无 model 字段 → 不冲突）
  }
  // 不给显式参数：同族标志取裁决文件里的（judge-llm 格式），model 取文件里的
  const decLlm = join(root, 'dec-llm');
  mkdirSync(decLlm, { recursive: true });
  writeJudgeDecision(decLlm, { scenarioId: 'S-M1', requestId: 'judge-S-M1' }, {
    ok: true, pairs: [{ candId: 'C-M1', goldId: 'S-M1-g01', relation: 'same' }], extras: [], duplicates: [], unresolved: [],
    decision: { scenarioId: 'S-M1', pairs: [{ candId: 'C-M1', goldId: 'S-M1-g01', relation: 'same' }], extras: [] },
    raw: '{}', error: null,
  }, { model: 'llm-judge-model' });
  const disk = JSON.parse(readFileSync(join(decLlm, 'S-M1.json'), 'utf8'));
  assert.equal(disk.sameFamily, true, 'judge-llm 路径固定写 sameFamily:true（与被测抽取器同族）');
  assert.equal(disk.model, 'llm-judge-model');
  const appliedLlm = applyRun({ runDir, scenarios: [scenario], goldOf: () => [gold], decisionsDir: decLlm, outDir: join(root, 'a-llm') });
  assert.equal(appliedLlm.judgeMeta.sameFamily, true);
  assert.equal(appliedLlm.judgeMeta.model, 'llm-judge-model');
  assert.equal(appliedLlm.judgeMeta.family, null);
  // 裁决文件名跟随 entry.file（.r2 场景）
  const file2 = writeJudgeDecision(decLlm, { scenarioId: 'S-M1', file: 'S-M1.r2.json' }, { ok: false, pairs: [], extras: [], duplicates: [], unresolved: [{ reason: 'bad-decision' }], decision: null, raw: null, error: { code: 'X', message: 'y' } }, { model: 'm2' });
  assert.equal(file2, 'S-M1.r2.json');

  // scoreV2 透传 judge 块（含 family / runFilter），reportV2Md 显示声明位
  const keyResult = keyStage([cand], [gold]);
  const validated = validateJudgeDecision(buildJudgeRequest(scenario, [cand], [gold]), { scenarioId: 'S-M1', pairs: [{ candId: 'C-M1', goldId: 'S-M1-g01', relation: 'same' }], extras: [] });
  const pairing = { 'S-M1': applyPairing(scenario, [cand], [gold], keyResult, validated) };
  const score = scoreV2({ candidates: [cand], scenarios: [scenario], goldOf: () => [gold], pairing, judgeMeta: appliedLlm.judgeMeta, manifest: { stage: 'pilot' } });
  assert.equal(score.judge.family, null);
  assert.equal(score.judge.runFilter, null);
  assert.equal(score.judge.sameFamily, true);
  const mdCross = reportV2Md(scoreV2({ candidates: [cand], scenarios: [scenario], goldOf: () => [gold], pairing, judgeMeta: { mode: 'file-decisions', model: 'jx', family: 'judge-family-x', promptVersion: JUDGE_PROMPT_VERSION, calls: 1, unresolvedScenarios: 0, sameFamily: false, runFilter: 2 }, manifest: { stage: 'pilot' } }));
  assert.ok(mdCross.includes('跨族'));
  assert.ok(mdCross.includes('judge-family-x'));
  assert.ok(mdCross.includes('run 2 逐 run 口径'));
  const mdSame = reportV2Md(scoreV2({ candidates: [cand], scenarios: [scenario], goldOf: () => [gold], pairing, judgeMeta: { mode: 'file-decisions', model: 'jx', family: null, promptVersion: JUDGE_PROMPT_VERSION, calls: 1, unresolvedScenarios: 0, sameFamily: true, runFilter: null }, manifest: { stage: 'pilot' } }));
  assert.ok(mdSame.includes('同源偏差未排除'));
});

// ── B9-17 机判优先于盲判 ─────────────────────────────────────────────
test('B9-17 机判优先于盲判：两侧判定键齐全且 sameClaim=different（I2）时 judge 的 same 改判 different 并记 overridden；part 与键不全的 same 不改；scoreV2 汇总', () => {
  const g1 = mkGold({ goldId: 'S900-g01', claim: '网关不支持 https', assertion: { subject: '网关', predicate: 'protocol', value: 'https', negated: true } });
  const cAffirm = mkCand({ candidateId: 'C1', claim: '网关支持 https', assertion: { subject: '网关', predicate: 'protocol', value: 'https', negated: false } });
  const s = mkScenario({ gold: [g1] });
  const keyResult = keyStage([cAffirm], s.gold);
  assert.deepEqual(keyResult.pairs, [], 'I2：判定键阶段不配');
  const req = buildJudgeRequest(s, [cAffirm], [g1]);
  const cheat = { scenarioId: 'S900', pairs: [{ candId: 'C1', goldId: 'S900-g01', relation: 'same' }], extras: [] };
  const v = validateJudgeDecision(req, cheat);
  assert.equal(v.ok, true);
  assert.deepEqual(v.pairs, [{ candId: 'C1', goldId: 'S900-g01', relation: 'different' }], 'judge 的 same 与 I2 矛盾 → 改判 different');
  assert.deepEqual(v.overridden, [{ candId: 'C1', goldId: 'S900-g01', relation: 'same', reason: 'i2-key-conflict' }]);
  const out = applyPairing(s, [cAffirm], s.gold, keyResult, v);
  assert.deepEqual(out.cands[0], { candId: 'C1', outcome: 'fp', cause: 'different', goldId: null });
  assert.equal(out.gold[0].relation, null, 'gold 保持未配 → FN');
  assert.equal(out.overridden.length, 1);

  // part 不受影响（I2 只否定「同一条」，不否定子命题关系）
  const part = validateJudgeDecision(req, { scenarioId: 'S900', pairs: [{ candId: 'C1', goldId: 'S900-g01', relation: 'part' }], extras: [] });
  assert.deepEqual(part.pairs, [{ candId: 'C1', goldId: 'S900-g01', relation: 'part' }]);
  assert.deepEqual(part.overridden, []);

  // 键不全的 same 不改（机判没有发言权，交给 judge）
  const cNoValue = mkCand({ candidateId: 'C1', claim: '网关支持 https', assertion: { value: null, negated: false } });
  const req2 = buildJudgeRequest(s, [cNoValue], [g1]);
  const keep = validateJudgeDecision(req2, { scenarioId: 'S900', pairs: [{ candId: 'C1', goldId: 'S900-g01', relation: 'same' }], extras: [] });
  assert.deepEqual(keep.pairs, [{ candId: 'C1', goldId: 'S900-g01', relation: 'same' }]);
  assert.deepEqual(keep.overridden, []);

  // scoreV2：judgeOverridden 必报
  const v2 = scoreV2({ candidates: [cAffirm], scenarios: [s], goldOf: () => [g1], pairing: { S900: out }, judgeMeta: { mode: 'file-decisions', model: 'judge-x' }, manifest: { stage: 'pilot' } });
  assert.equal(v2.judge.overridden, 1);
  assert.equal(v2.totals.tp, 0);
  assert.match(reportV2Md(v2), /overridden 1/u);
});
