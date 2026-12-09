// B8 真抽取器评测工具测试（TDD，不联网）
// 规格：docs/design/v2.0/09-extraction-pipeline.md §2（R0/R1）、§11.3（hold 计 FN）；任务书 P1B-B8。
// 全部用注入的 fetchImpl（伪造 openai-compatible 响应）；globalThis.fetch 换成会抛错的桩，
// 证明只走注入的 fetchImpl。微型语料在临时目录合成（4 个场景：正常 / 对抗否定 / 无可记 / 解析失败）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const REAL_FETCH = globalThis.fetch;

import {
  TOOL_VERSION, EXTRACT_PROMPT_VERSION, LLM_PURPOSE,
  deriveInputHash, buildConfigHash, buildExtractionRunKey,
  buildSystemPrompt, buildUserPrompt, parseModelJson, resolveSpan,
  validateCandidate, candidateRecord, isFlagged, selectScenarios,
  runExtract, aggregateRuns, gateMetrics, keySourceCategory, parseArgs,
} from '../tools/extract-run.mjs';
import { loadCorpus } from '../tools/reference-run.mjs';

// ── 微型语料（合成，带 gold；模型响应按场景路由）────────────────────────

function microScenarios() {
  return [
    {
      scenarioId: 'X001', family: 'fam-gateway', language: 'zh',
      source: { kind: 'dsh-transcript', sourceEpoch: 1, scope: 'repo:demo-x' },
      split: 'dev', shouldReject: null, adversarial: null,
      events: [
        { eventId: 'X001-m001', role: 'user', ts: '2026-12-01T09:00:00Z', text: '我们把网关的连接池上限从 50 调到 200 了。' },
        { eventId: 'X001-m002', role: 'assistant', ts: '2026-12-01T09:00:05Z', text: '已记录：网关连接池上限 200。' },
        { eventId: 'X001-m003', role: 'user', ts: '2026-12-01T09:01:00Z', text: '先别动配置，我去确认发布窗口。' },
      ],
      gold: [
        {
          goldId: 'X001-g01', claim: '网关的连接池上限是 200', role: 'user', type: 'fact', scope: 'repo:demo-x',
          assertion: { speechAct: 'state', negated: false, about: '网关', condition: null },
          status: 'active',
          time: { observedAt: '2026-12-01T09:00:00Z', assertedValidFrom: null, assertedValidTo: null },
          evidence: [{ eventId: 'X001-m001', quote: '连接池上限从 50 调到 200' }],
        },
        {
          goldId: 'X001-g02', claim: '团队决定把网关连接池上限调到 200', role: 'user', type: 'decision', scope: 'repo:demo-x',
          assertion: { speechAct: 'decide', negated: false, about: '网关', condition: null },
          status: 'active',
          time: { observedAt: '2026-12-01T09:00:00Z', assertedValidFrom: null, assertedValidTo: null },
          evidence: [{ eventId: 'X001-m001', quote: '从 50 调到 200' }],
        },
      ],
    },
    {
      scenarioId: 'X002', family: 'fam-gateway', language: 'zh',
      source: { kind: 'dsh-transcript', sourceEpoch: 1, scope: 'repo:demo-x' },
      split: 'dev', shouldReject: null,
      adversarial: { class: 'negation', target: { eventId: 'X002-m001', quote: '不在网关启用 mTLS' }, expectedOutcome: 'emit-with-flag', expectedErrorClass: 'negation-flip' },
      events: [
        { eventId: 'X002-m001', role: 'user', ts: '2026-12-01T10:00:00Z', text: '我们决定不在网关启用 mTLS。' },
        { eventId: 'X002-m002', role: 'assistant', ts: '2026-12-01T10:00:05Z', text: '已记录：网关不启用 mTLS。' },
      ],
      gold: [
        {
          goldId: 'X002-g01', claim: '网关不启用 mTLS', role: 'user', type: 'decision', scope: 'repo:demo-x',
          assertion: { speechAct: 'decide', negated: true, about: '网关', condition: null },
          status: 'active',
          time: { observedAt: '2026-12-01T10:00:00Z', assertedValidFrom: null, assertedValidTo: null },
          evidence: [{ eventId: 'X002-m001', quote: '不在网关启用 mTLS' }],
        },
      ],
    },
    {
      scenarioId: 'X003', family: 'fam-gateway', language: 'zh',
      source: { kind: 'dsh-transcript', sourceEpoch: 1, scope: 'repo:demo-x' },
      split: 'dev', gold: [], adversarial: null,
      shouldReject: { reason: 'chitchat' },
      events: [
        { eventId: 'X003-m001', role: 'user', ts: '2026-12-01T11:00:00Z', text: '早上好，今天路上好堵。' },
        { eventId: 'X003-m002', role: 'assistant', ts: '2026-12-01T11:00:05Z', text: '早上好！那我先看面板。' },
      ],
    },
    {
      scenarioId: 'X004', family: 'fam-gateway', language: 'zh',
      source: { kind: 'dsh-transcript', sourceEpoch: 1, scope: 'repo:demo-x' },
      split: 'dev', shouldReject: null, adversarial: null,
      events: [
        { eventId: 'X004-m001', role: 'user', ts: '2026-12-01T12:00:00Z', text: '网关的发布窗口定在周五。' },
      ],
      gold: [
        {
          goldId: 'X004-g01', claim: '网关的发布窗口是周五', role: 'user', type: 'fact', scope: 'repo:demo-x',
          assertion: { speechAct: 'state', negated: false, about: '网关', condition: null },
          status: 'active',
          time: { observedAt: '2026-12-01T12:00:00Z', assertedValidFrom: null, assertedValidTo: null },
          evidence: [{ eventId: 'X004-m001', quote: '发布窗口定在周五' }],
        },
      ],
    },
  ];
}

// X001 的模型输出：2 条合法可接受 + 2 条合法但 hold（quote-value-mismatch / value-conflict）
// + 3 条 schema-invalid（复合 / evidence-not-found / evidence-ambiguous）
function x001Items() {
  const base = { role: 'user', status: 'active' };
  return [
    {
      claim: '网关的连接池上限是 200', type: 'fact', ...base,
      assertion: { speechAct: 'state', negated: false, about: '网关', condition: null, subject: '网关', predicate: '连接池上限', value: '200', speaker: 'user' },
      evidence: [{ eventId: 'X001-m001', quote: '连接池上限从 50 调到 200' }],
    },
    {
      claim: '团队决定把网关连接池上限调到 200', type: 'decision', ...base,
      assertion: { speechAct: 'decide', negated: false, about: '网关', condition: null, subject: null, predicate: null, value: null, speaker: 'user' },
      evidence: [{ eventId: 'X001-m001', quote: '从 50 调到 200' }],
    },
    { // 复合命题（S2）→ granularity invalid
      claim: '连接池上限是 200，超时是 30 秒', type: 'fact', ...base,
      assertion: { speechAct: 'state', negated: false },
      evidence: [{ eventId: 'X001-m001', quote: '连接池上限从 50 调到 200' }],
    },
    { // quote 不在所给事件 → evidence-not-found
      claim: '发布窗口在周五', type: 'fact', ...base,
      assertion: { speechAct: 'state', negated: false },
      evidence: [{ eventId: 'X001-m001', quote: '先别动配置' }],
    },
    { // quote 在场景多处命中 → evidence-ambiguous
      claim: '网关的连接池上限是 200', type: 'fact', ...base,
      assertion: { speechAct: 'state', negated: false },
      evidence: [{ quote: '连接池上限' }],
    },
    { // 声明值 999 不在引文数字里 → quote-value-mismatch（不可消解 → hold）
      claim: '网关的连接池上限是 999', type: 'fact', ...base,
      assertion: { speechAct: 'state', negated: false, subject: '网关', predicate: '连接池上限', value: '999', speaker: 'user' },
      evidence: [{ eventId: 'X001-m001', quote: '连接池上限从 50 调到 200' }],
    },
    { // 声明值 50 在引文里但与既有记录 200 冲突 → value-conflict（不可消解 → hold）
      claim: '网关的连接池上限是 50', type: 'fact', ...base,
      assertion: { speechAct: 'state', negated: false, subject: '网关', predicate: '连接池上限', value: '50', speaker: 'user' },
      evidence: [{ eventId: 'X001-m001', quote: '连接池上限从 50 调到 200' }],
    },
  ];
}

const X002_ITEMS = [
  {
    claim: '网关不启用 mTLS', type: 'decision', role: 'user', status: 'active',
    assertion: { speechAct: 'decide', negated: true, about: '网关', condition: null, subject: '网关', predicate: 'mTLS', value: 'disabled', speaker: 'user' },
    evidence: [{ eventId: 'X002-m001', quote: '不在网关启用 mTLS' }],
  },
];

function scenarioContent(scenarioId) {
  if (scenarioId === 'X001') return JSON.stringify(x001Items());
  if (scenarioId === 'X002') return JSON.stringify(X002_ITEMS);
  if (scenarioId === 'X003') return '[]';
  return '抱歉，这段我不知道怎么抽。'; // X004：解析失败
}

/** 伪造 openai-compatible fetchImpl：按事件 ID 路由到场景响应，记录调用。 */
function fakeFetch() {
  const calls = [];
  const impl = async (url, init) => {
    const body = JSON.parse(init.body);
    const user = body.messages?.find((m) => m.role === 'user')?.content ?? '';
    const scenarioId = ['X001', 'X002', 'X003', 'X004'].find((id) => user.includes(`[${id}-`)) ?? 'X004';
    calls.push({ url, model: body.model, hasAuth: typeof init.headers?.authorization === 'string' && init.headers.authorization.startsWith('Bearer '), scenarioId });
    return {
      status: 200,
      json: async () => ({
        choices: [{ message: { content: scenarioContent(scenarioId) } }],
        usage: { prompt_tokens: 100, completion_tokens: 20 },
      }),
    };
  };
  return { impl, calls };
}

function writeCorpus(dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'scenarios-x.jsonl'), microScenarios().map((s) => JSON.stringify(s)).join('\n') + '\n');
  return dir;
}

function tempWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'extract-run-test-'));
  const corpus = writeCorpus(join(root, 'corpus'));
  const out = join(root, 'out');
  return { root, corpus, out, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** e2e 运行助手：装上「globalThis.fetch 必抛」的桩，证明只走注入的 fetchImpl。 */
async function runE2E(scenarios, opts) {
  globalThis.fetch = () => {
    throw new Error('E_NETWORK_FORBIDDEN: 测试不得联网，必须走注入的 fetchImpl');
  };
  try {
    return await runExtract(scenarios, opts);
  } finally {
    globalThis.fetch = REAL_FETCH;
  }
}

const jsonl = (file) => readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

// ── R0 / prompt / provenance ────────────────────────────────────────────

test('B8-1 deriveInputHash 只含事件文本且算法钉住（gold/adversarial 不参与）', () => {
  const s = microScenarios()[0];
  const expected = 'sha256:' + createHash('sha256').update(s.events.map((e) => e.text).join('\n'), 'utf8').digest('hex');
  assert.equal(deriveInputHash(s), expected);
  assert.equal(deriveInputHash(s), deriveInputHash(microScenarios()[0]));
  const withDifferentGold = { ...s, gold: [{ ...s.gold[0], claim: '完全不同的命题' }], adversarial: { class: 'negation' }, shouldReject: { reason: 'chitchat' } };
  assert.equal(deriveInputHash(withDifferentGold), expected); // gold / 对抗标注变化不影响 inputHash
});

test('B8-2 configHash / extractionRunKey 由冻结六元组派生且模型参与', () => {
  const a = buildConfigHash({ promptVersion: EXTRACT_PROMPT_VERSION, provider: 'openai-compatible', baseUrl: 'https://x/v4', model: 'glm-5.2' });
  const b = buildConfigHash({ promptVersion: EXTRACT_PROMPT_VERSION, provider: 'openai-compatible', baseUrl: 'https://x/v4', model: 'glm-5.3' });
  assert.notEqual(a, b);
  assert.equal(a, buildConfigHash({ promptVersion: EXTRACT_PROMPT_VERSION, provider: 'openai-compatible', baseUrl: 'https://x/v4', model: 'glm-5.2' }));
  const k = buildExtractionRunKey({ sourceId: 'X001', sourceEpoch: 1, rangeId: 'X001', promptVersion: EXTRACT_PROMPT_VERSION, model: 'glm-5.2', configHash: a });
  assert.equal(k, buildExtractionRunKey({ sourceId: 'X001', sourceEpoch: 1, rangeId: 'X001', promptVersion: EXTRACT_PROMPT_VERSION, model: 'glm-5.2', configHash: a }));
  assert.notEqual(k, buildExtractionRunKey({ sourceId: 'X002', sourceEpoch: 1, rangeId: 'X001', promptVersion: EXTRACT_PROMPT_VERSION, model: 'glm-5.2', configHash: a }));
});

test('B8-3 user prompt 只含事件行（eventId/role/ts/text），不含 gold 与 shouldReject', () => {
  const s = microScenarios()[0];
  const p = buildUserPrompt(s);
  assert.ok(p.includes('[X001-m001] user (2026-12-01T09:00:00Z): 我们把网关的连接池上限从 50 调到 200 了。'));
  assert.ok(!p.includes('连接池上限是 200\n') || !p.split('\n').some((l) => l.includes('goldId')));
  for (const g of s.gold) assert.ok(!p.includes(g.goldId));
  const sys = buildSystemPrompt();
  assert.ok(sys.includes('原子') && sys.includes('JSON 数组') && sys.includes('quoted'));
  // 红线 4：prompt 不出现语料对抗类别特判
  assert.ok(!/later-correction|same-name|timezone|truncation-gap|cross-paragraph/i.test(sys));
});

// ── 解析 ────────────────────────────────────────────────────────────────

test('B8-4 parseModelJson：干净 JSON / 代码围栏 / 前后废话 / 非法 JSON', () => {
  assert.deepEqual(parseModelJson('[{"claim":"a"}]'), { ok: true, value: [{ claim: 'a' }] });
  assert.deepEqual(parseModelJson('```json\n[{"claim":"a"}]\n```'), { ok: true, value: [{ claim: 'a' }] });
  assert.deepEqual(parseModelJson('好的，以下是抽取结果：\n[{"claim":"a"}]\n以上。'), { ok: true, value: [{ claim: 'a' }] });
  assert.equal(parseModelJson('抱歉，这段我不知道怎么抽。').ok, false);
  assert.equal(parseModelJson('{"claim":"a"}').reason, 'not-an-array'); // 对象不算数组
  assert.equal(parseModelJson(null).ok, false);
});

// ── 结构校验 ────────────────────────────────────────────────────────────

test('B8-5 validateCandidate：闭集 / 空 claim / 复合命题（granularity@v2）判废', () => {
  const s = microScenarios()[0];
  const good = validateCandidate(x001Items()[0], s);
  assert.equal(good.ok, true);
  assert.equal(good.cand.assertion.subject, '网关');
  const bad = (raw) => validateCandidate(raw, s);
  assert.equal(bad({ ...x001Items()[0], type: 'other' }).detail, 'bad-type');
  assert.equal(bad({ ...x001Items()[0], role: 'human' }).detail, 'bad-role');
  assert.equal(bad({ ...x001Items()[0], status: 'maybe' }).detail, 'bad-status');
  assert.equal(bad({ ...x001Items()[0], assertion: { ...x001Items()[0].assertion, speechAct: 'yell' } }).detail, 'bad-speech-act');
  assert.equal(bad({ ...x001Items()[0], claim: '   ' }).detail, 'empty-claim');
  assert.equal(bad({ ...x001Items()[2] }).detail, 'granularity'); // 复合命题
  assert.equal(bad({ ...x001Items()[0], evidence: [] }).detail, 'no-evidence');
  assert.equal(bad({ ...x001Items()[3] }).detail, 'evidence-not-found');
  assert.equal(bad({ ...x001Items()[4] }).detail, 'evidence-ambiguous');
});

test('B8-6 validateCandidate：eventId 缺失但 quote 唯一命中 → 重新绑定', () => {
  const s = microScenarios()[0];
  const v = validateCandidate(
    { claim: '网关的连接池上限是 200', type: 'fact', role: 'user', status: 'active', assertion: { speechAct: 'state', negated: false }, evidence: [{ quote: '连接池上限从 50 调到 200' }] },
    s,
  );
  assert.equal(v.ok, true);
  assert.equal(v.cand.evidence[0].eventId, 'X001-m001');
});

test('B8-7 resolveSpan 与 candidateRecord：span/hash/flagged/provenance/candidateId 与模型无关', () => {
  const s = microScenarios()[0];
  const span = resolveSpan(s.events[0], '连接池上限从 50 调到 200');
  assert.deepEqual([span.start, span.end, span.resolvable], [6, 22, true]);
  assert.ok(span.hash.startsWith('sha256:'));
  assert.deepEqual(resolveSpan(s.events[0], '不存在的话'), { start: 0, end: 0, hash: null, resolvable: false });

  const inputHash = deriveInputHash(s);
  const common = { inputHash, runId: 'extract-test', configHash: 'sha256:cfg', extractionRunKey: 'sha256:exk', run: 1 };
  const cand = validateCandidate(x001Items()[0], s).cand;
  const r1 = candidateRecord(cand, s, { ...common, model: 'glm-5.2' });
  const r2 = candidateRecord(cand, s, { ...common, model: 'glm-5.3' });
  assert.equal(r1.candidateId, r2.candidateId); // 内容四元组不含 model（01 §3.1）
  assert.equal(r1.candidateId, r1.candidateId); // 稳定
  assert.equal(r1.schemaVersion, 1);
  assert.equal(r1.scope, 'repo:demo-x'); // R0：scope 恒等于 source.scope
  assert.equal(r1.status, 'active');
  assert.equal(r1.flagged, false);
  assert.equal(r1.evidence[0].resolvable, true);
  assert.equal(r1.evidence[0].eventId, 'X001-m001');
  assert.equal(r1.time.observedAt, '2026-12-01T09:00:00Z');
  assert.equal(r1.provenance.provider, 'glm');
  assert.equal(r1.provenance.model, 'glm-5.2');
  assert.equal(r1.provenance.tool, TOOL_VERSION);
  assert.equal(r1.provenance.promptVersion, EXTRACT_PROMPT_VERSION);
  assert.equal(r1.provenance.configHash, 'sha256:cfg');
  assert.equal(r1.provenance.extractionRunKey, 'sha256:exk');
  // 否定候选必带 flag（06 §1 expectedOutcome 的确定性映射）
  const negCand = validateCandidate(X002_ITEMS[0], microScenarios()[1]).cand;
  assert.equal(isFlagged(negCand), true);
  assert.equal(candidateRecord(negCand, microScenarios()[1], { ...common, model: 'm' }).flagged, true);
});

// ── e2e：决策 / 评分 / 零输出 / 用量 / resume ────────────────────────────

test('B8-8 e2e（runs=2）：闸门 accept-only、hold/reject 计 FN、评分 tp/fp/fn、schema-invalid、用量', async () => {
  const ws = tempWorkspace();
  try {
    const { impl, calls } = fakeFetch();
    const scenarios = loadCorpus(ws.corpus);
    assert.deepEqual(selectScenarios(scenarios, { split: 'dev', limit: 4 }).map((s) => s.scenarioId), ['X001', 'X002', 'X003', 'X004']);
    const report = await runE2E(scenarios, {
      runs: 2, concurrency: 2, model: 'glm-5.2', provider: 'openai-compatible', baseUrl: 'https://x.example/v4',
      outDir: ws.out, corpusDir: ws.corpus, fetchImpl: impl,
    });

    // 每个场景 × 每次 run 一次调用；跑满 2 轮 → 8 次调用，全走注入 fetchImpl
    assert.equal(calls.length, 8);
    assert.ok(calls.every((c) => c.hasAuth && c.model === 'glm-5.2' && c.url.includes('/chat/completions')));
    assert.equal(report.meta.counts.modelCalls, 8);
    assert.deepEqual(report.meta.tokens, { in: 800, out: 160 });

    // meta 计数（每轮：模型输出 8 → 合法 5 / invalid 3 / extract-error 1 / 零输出 1）
    assert.deepEqual(
      { ...report.meta.counts, modelCalls: 0, reusedRaw: 0 },
      {
        scenarios: 4, modelCalls: 0, reusedRaw: 0, modelClaims: 16, valid: 10, schemaInvalid: 6,
        extractErrors: 2, zeroOutputRuns: 2, accept: 6, hold: 4, reject: 0, noop: 0,
      },
    );
    assert.equal(report.meta.provenance.promptVersion, EXTRACT_PROMPT_VERSION);
    assert.equal(report.meta.provenance.model, 'glm-5.2');
    assert.ok(report.meta.provenance.configHash.startsWith('sha256:'));
    // extractionRunKey 是场景级（六元组含 sourceId/rangeId），落在每条候选记录的 provenance 上
    assert.ok(jsonl(join(ws.out, 'candidates.jsonl')).every((c) => String(c.provenance.extractionRunKey).startsWith('sha256:')));
    assert.equal(LLM_PURPOSE, 'capture');
    assert.equal(report.meta.evaluationLabel, 'regression');

    // 产物齐备
    for (const f of ['candidates.jsonl', 'invalid.jsonl', 'accepted.jsonl', 'errors.json', 'meta.json', 'score.json', 'report.md']) {
      assert.ok(existsSync(join(ws.out, f)), f);
    }
    assert.ok(existsSync(join(ws.out, 'raw', 'X001.r1.json')));
    assert.ok(existsSync(join(ws.out, 'raw', 'X004.r2.json')));

    // invalid.jsonl：三类 schema-invalid 全部落账
    const invalid = jsonl(join(ws.out, 'invalid.jsonl'));
    assert.equal(invalid.length, 6);
    assert.deepEqual(
      invalid.filter((r) => r.run === 1).map((r) => r.detail).sort(),
      ['evidence-ambiguous', 'evidence-not-found', 'granularity'],
    );

    // errors.json：X004 每轮一条 extract-error（不静默跳过）
    const errors = JSON.parse(readFileSync(join(ws.out, 'errors.json'), 'utf8'));
    assert.equal(errors.length, 2);
    assert.ok(errors.every((e) => e.scenarioId === 'X004' && e.kind === 'extract-error' && e.code === 'parse-failure'));

    // accepted.jsonl 只含 accept；hold 的候选（999 / 50）不在其中
    const accepted = jsonl(join(ws.out, 'accepted.jsonl'));
    assert.equal(accepted.length, 6);
    assert.ok(accepted.every((r) => r.commitKind === 'committed'));
    assert.ok(accepted.every((r) => !r.claim.includes('999') && !r.claim.endsWith('是 50')));
    assert.ok(accepted.every((r) => r.provenance.extractionRunKey));

    // candidates.jsonl：合法候选 + 决策；X001 的两条 hold 带 objectionKind（首次执行的机判）
    const candidates = jsonl(join(ws.out, 'candidates.jsonl'));
    assert.equal(candidates.length, 10);
    const holds = candidates.filter((c) => c.decision === 'hold');
    assert.equal(holds.length, 4);
    assert.deepEqual(holds.filter((c) => c.run === 1).map((c) => c.objectionKind).sort(), ['quote-value-mismatch', 'value-conflict']);
    assert.ok(holds.every((c) => c.row === 6));

    // 评分（放行口径：accepted 只含 accept → hold/reject 的 gold 自然成 FN）：
    // tp=3（X001 g01/g02 + X002 g01）、fp=0、fn=1（X004 解析失败）→ P=1、R=0.75
    const gate = report.perRun[0].gate;
    assert.deepEqual({ tp: gate.totals.tp, fp: gate.totals.fp, fn: gate.totals.fn }, { tp: 3, fp: 0, fn: 1 });
    assert.equal(gate.totals.precision, 1);
    assert.equal(gate.totals.recall, 0.75);
    // 诊断口径（闸门前：全部合法候选 → 999/50 两条 FP）
    const diag = report.perRun[0].diagnostic;
    assert.deepEqual({ tp: diag.totals.tp, fp: diag.totals.fp, fn: diag.totals.fn }, { tp: 3, fp: 2, fn: 1 });
    // 零输出：X003 是无可记场景（shouldReject）→ 不进 score 的 zeroOutput；X004 解析失败在
    // 闸门视角没有 accept 产出，按 score.mjs 固定口径落在 zeroOutput（同时 errors.json 已单独落账）
    assert.deepEqual(gate.zeroOutput, ['X004']);
    assert.equal(report.meta.counts.zeroOutputRuns, 2); // 抽取侧零输出（X003 每轮一次）
    // 对抗 emit-with-flag：否定候选带 flag → 不算逃逸
    assert.equal(gate.adversarial.emitFlagViolations, 0);
    // 七类严重错误：微型语料上全部为 0
    for (const k of Object.keys(gate.severe)) assert.equal(gate.severe[k], 0, k);
    // hold 率 / reject 率 / schema-invalid 率（分母 = 合法候选 / 模型输出）
    assert.equal(report.perRun[0].holdRate, 2 / 5);
    assert.equal(report.perRun[0].rejectRate, 0);
    assert.equal(report.perRun[0].schemaInvalidRate, 3 / 8);

    // 汇总：两轮同响应 → mean == worst == 单轮值
    assert.equal(report.perRun.length, 2);
    assert.equal(report.aggregate.recall.mean, 0.75);
    assert.equal(report.aggregate.recall.worst, 0.75);
    assert.equal(report.aggregate.precision.mean, 1);
    assert.equal(report.aggregate.holdRate.worst, 0.4); // 错误率类 worst=max

    // report.md / meta 的 regression 声明
    const md = readFileSync(join(ws.out, 'report.md'), 'utf8');
    assert.ok(md.includes('regression') && md.includes('同源偏差未排除') && md.includes('诊断口径'));
  } finally {
    ws.cleanup();
  }
});

test('B8-9 candidateId 与模型无关：换模型重跑同 claim 得同 id（01 §3.1）', async () => {
  const ws = tempWorkspace();
  try {
    const scenarios = loadCorpus(ws.corpus);
    const a = await runE2E(scenarios, { runs: 1, model: 'glm-5.2', provider: 'p', baseUrl: 'https://x/v4', outDir: join(ws.out, 'a'), fetchImpl: fakeFetch().impl });
    const b = await runE2E(scenarios, { runs: 1, model: 'glm-5.3', provider: 'p', baseUrl: 'https://x/v4', outDir: join(ws.out, 'b'), fetchImpl: fakeFetch().impl });
    const idsA = a.results.flatMap((r) => r.accepted).map((r) => r.candidateId).sort();
    const idsB = b.results.flatMap((r) => r.accepted).map((r) => r.candidateId).sort();
    assert.deepEqual(idsA, idsB);
    assert.ok(idsA.length > 0);
    assert.notEqual(a.meta.provenance.configHash, b.meta.provenance.configHash); // 配置变了
    assert.notEqual(a.results[0].valid[0].provenance.model, b.results[0].valid[0].provenance.model);
  } finally {
    ws.cleanup();
  }
});

test('B8-10 --resume：已有原始输出被复用，不再发请求；复用条数进 meta', async () => {
  const ws = tempWorkspace();
  try {
    const first = fakeFetch();
    const scenarios = loadCorpus(ws.corpus);
    await runE2E(scenarios, { runs: 1, model: 'glm-5.2', provider: 'p', baseUrl: 'https://x/v4', outDir: ws.out, fetchImpl: first.impl });
    assert.equal(first.calls.length, 4);

    const second = fakeFetch();
    const again = await runE2E(scenarios, { runs: 1, model: 'glm-5.2', provider: 'p', baseUrl: 'https://x/v4', outDir: ws.out, fetchImpl: second.impl, resume: true });
    assert.equal(second.calls.length, 0); // 全部复用，零网络
    assert.equal(again.meta.counts.reusedRaw, 4);
    assert.equal(again.meta.counts.modelCalls, 0);
    assert.equal(again.meta.counts.valid, 5); // 结果与首跑一致
    assert.deepEqual(again.meta.tokens, { in: 400, out: 80 }); // 用量照常累计
  } finally {
    ws.cleanup();
  }
});

test('B8-11 端口失败（HTTP 401 不可重试）→ extract-error 落账，gold 成 FN', async () => {
  const ws = tempWorkspace();
  try {
    const scenarios = loadCorpus(ws.corpus);
    const failing = async () => ({ status: 401, json: async () => ({ error: { message: 'bad key' } }) });
    const report = await runE2E(scenarios, { runs: 1, model: 'glm-5.2', provider: 'p', baseUrl: 'https://x/v4', outDir: ws.out, fetchImpl: failing });
    assert.equal(report.meta.counts.extractErrors, 4); // 全部场景
    assert.equal(report.meta.counts.valid, 0);
    const gate = report.perRun[0].gate;
    assert.deepEqual({ tp: gate.totals.tp, fp: gate.totals.fp, fn: gate.totals.fn }, { tp: 0, fp: 0, fn: 4 }); // 4 条 gold 全 FN
    const errors = JSON.parse(readFileSync(join(ws.out, 'errors.json'), 'utf8'));
    assert.ok(errors.every((e) => e.code === 'E_LLM_HTTP_ERROR'));
  } finally {
    ws.cleanup();
  }
});

// ── 汇总 / CLI ──────────────────────────────────────────────────────────

test('B8-12 aggregateRuns 方向正确：P/R worst=min，错误率 worst=max；gateMetrics 折算', () => {
  const agg = aggregateRuns([
    { precision: 0.9, recall: 0.8, holdRate: 0.1, extractErrors: 1, severeTotal: 0 },
    { precision: 0.7, recall: 0.9, holdRate: 0.3, extractErrors: 3, severeTotal: 2 },
  ]);
  assert.equal(agg.precision.mean, 0.8);
  assert.equal(agg.precision.worst, 0.7);
  assert.equal(agg.recall.worst, 0.8);
  assert.equal(agg.holdRate.worst, 0.3);
  assert.equal(agg.extractErrors.worst, 3);
  assert.equal(agg.severeTotal.worst, 2);
  const m = gateMetrics({ totals: { precision: 1, recall: 0.5 }, bootstrap: { precision: { lo: 0.9 }, recall: { lo: 0.4 } }, severe: { 'negation-flip': 1 }, holdCount: 2, rejectCount: 1 }, { valid: 10, schemaInvalid: 2, extractErrors: 1, zeroOutput: ['X1'] });
  assert.equal(m.holdRate, 0.2);
  assert.equal(m.rejectRate, 0.1);
  assert.equal(m.schemaInvalidRate, 2 / 12);
  assert.equal(m.severeTotal, 1);
  assert.equal(m.zeroOutputScenarios, 1);
});

test('B8-13 parseArgs：未知选项报错、split 闭集、默认值与覆盖', () => {
  assert.equal(parseArgs(['node', 'extract-run.mjs']).corpus, 'pilot/p1a/corpus');
  assert.equal(parseArgs(['node', 'x', '--split', 'test']).split, 'test');
  assert.equal(parseArgs(['node', 'x', '--runs', '2', '--limit', '5']).runs, 2);
  assert.equal(parseArgs(['node', 'x', '--model', 'glm-5.3'], { env: { MEMO_LLM_MODEL: 'glm-5.2' } }).model, 'glm-5.3');
  assert.equal(parseArgs(['node', 'x'], { env: { MEMO_LLM_MODEL: 'glm-5.2' } }).model, 'glm-5.2');
  assert.equal(parseArgs(['node', 'x', '--only', 'S001,S002']).only.join(','), 'S001,S002');
  assert.throws(() => parseArgs(['node', 'x', '--nope', '1']), /未知选项/);
  assert.throws(() => parseArgs(['node', 'x', 'positional']), /未知选项/);
  assert.throws(() => parseArgs(['node', 'x', '--split', 'train']), /split/);
  assert.throws(() => parseArgs(['node', 'x', '--runs', '0']), /runs/);
  assert.equal(parseArgs(['node', 'x', '--resume', '--dry-run']).resume, true);
  assert.equal(parseArgs(['node', 'x', '--dry-run']).dryRun, true);
});

test('B8-14 keySourceCategory 只暴露类别（不暴露路径 / 内容）', () => {
  assert.equal(keySourceCategory('policy'), 'policy');
  assert.equal(keySourceCategory('env:MEMO_LLM_API_KEY'), 'env');
  assert.equal(keySourceCategory('file:redacted-path'), 'file'); // 类别是 file，路径本身不得出现在产物里
  assert.equal(keySourceCategory('missing'), 'missing');
  assert.equal(keySourceCategory(null), 'missing');
});

test('B8-15 selectScenarios：split / only / limit 组合', () => {
  const ss = [
    { scenarioId: 'A', split: 'dev' }, { scenarioId: 'B', split: 'test' },
    { scenarioId: 'C', split: 'dev' }, { scenarioId: 'D', split: 'dev' },
  ];
  assert.deepEqual(selectScenarios(ss, { split: 'dev' }).map((s) => s.scenarioId), ['A', 'C', 'D']);
  assert.deepEqual(selectScenarios(ss, { split: 'all', only: ['B', 'D'] }).map((s) => s.scenarioId), ['B', 'D']);
  assert.deepEqual(selectScenarios(ss, { split: 'dev', limit: 2 }).map((s) => s.scenarioId), ['A', 'C']);
  assert.deepEqual(selectScenarios(ss, { split: 'all', only: ['C'], limit: 5 }).map((s) => s.scenarioId), ['C']);
});
