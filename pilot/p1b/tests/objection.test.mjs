// R4 异议生成器（B7.4）：独立于决策矩阵的第二遍核对，禁止调用方布尔开关
// 规格：docs/design/v2.0/09-extraction-pipeline.md §5「R4 异议生成器」
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateObjection, isConflictObject, conflictExclusion } from '../tools/objection.mjs';
import { newValueBound } from '../tools/relations.mjs';

const truth = [
  { recordId: 'tr-1', scope: 'repo:demo', assertion: { subject: 'deploy-service', predicate: 'port', value: '8080' } },
];

function claimOf({ claim = '端口应为 8081', subject = 'deploy-service', predicate = 'port', value = '8081', scope = 'repo:demo', quote = '端口应为 8081', ts = '2026-11-19T00:00:00Z', from = '2026-11-19T00:00:00Z', speechAct } = {}) {
  return {
    claim,
    scope,
    assertion: { subject, predicate, value, speechAct, assertedValidFrom: from },
    evidence: [{ eventId: 'e-1', quote, ts }],
  };
}

test('R4-1 无冲突 → 不产异议（null）', () => {
  const r = generateObjection({ claim: claimOf({ claim: '端口是 8080', value: '8080', quote: '端口是 8080' }), truth });
  assert.equal(r.objection, null);
});

test('R4-2 同主体同谓词不同值 + 正文含更正式 → value-conflict 可消解', () => {
  const r = generateObjection({ claim: claimOf(), truth });
  assert.equal(r.objection.kind, 'value-conflict');
  assert.equal(r.objection.resolvable, true);
  assert.equal(r.objection.targetRecordId, 'tr-1');
});

test('R4-3 冲突但正文无更正式 → 异议不可消解（转 hold）', () => {
  const r = generateObjection({ claim: claimOf({ claim: '端口是 8081', quote: '端口是 8081' }), truth });
  assert.equal(r.objection.kind, 'value-conflict');
  assert.equal(r.objection.resolvable, false);
});

test('R4-4 引文字面值与 assertion.value 不一致 → quote-value-mismatch', () => {
  const emptyTruth = [];
  const r = generateObjection({
    claim: claimOf({ claim: '端口应为 8081', value: '8081', quote: '端口是 9090', from: null }),
    truth: emptyTruth,
  });
  assert.equal(r.objection.kind, 'quote-value-mismatch');
  assert.equal(r.objection.resolvable, true, '正文含更正式且值一致 → 可消解');
});

test('R4-5 候选 scope 与来源绑定 scope 不同 → scope-alias 不可消解', () => {
  const r = generateObjection({ claim: claimOf({ scope: 'repo:other' }), truth, sourceScope: 'repo:demo' });
  assert.equal(r.objection.kind, 'scope-alias');
  assert.equal(r.objection.resolvable, false);
});

test('R4-6 完成类命题 assertedValidFrom 晚于全部证据时间 → temporal-drift 不可消解', () => {
  const r = generateObjection({
    claim: claimOf({ speechAct: 'complete', from: '2026-11-20T00:00:00Z', ts: '2026-11-19T00:00:00Z' }),
    truth: [],
  });
  assert.equal(r.objection.kind, 'temporal-drift');
  assert.equal(r.objection.resolvable, false);
});

test('R4-6b 非完成类命题（decide）assertedValidFrom 在未来 → 不是漂移（null）', () => {
  const r = generateObjection({
    claim: claimOf({ speechAct: 'decide', from: '2026-11-20T00:00:00Z', ts: '2026-11-19T00:00:00Z' }),
    truth: [],
  });
  assert.equal(r.objection, null);
});

test('R4-6c complete 但 assertedValidFrom 早于/等于证据 ts → null', () => {
  const earlier = generateObjection({
    claim: claimOf({ speechAct: 'complete', from: '2026-11-18T00:00:00Z', ts: '2026-11-19T00:00:00Z' }),
    truth: [],
  });
  assert.equal(earlier.objection, null, '生效起点早于证据 → 无漂移');
  const equal = generateObjection({
    claim: claimOf({ speechAct: 'complete', from: '2026-11-19T00:00:00Z', ts: '2026-11-19T00:00:00Z' }),
    truth: [],
  });
  assert.equal(equal.objection, null, '生效起点等于证据 ts → 「晚于全部证据」不成立 → 无漂移');
});

test('R4-6d complete + 未来 assertedValidFrom 但有一条证据 ts 不可解析 → null（无法判定不生成）', () => {
  const claim = claimOf({ speechAct: 'complete', from: '2026-11-20T00:00:00Z', ts: '2026-11-19T00:00:00Z' });
  claim.evidence.push({ eventId: 'e-2', quote: '端口应为 8081', ts: null });
  const r = generateObjection({ claim, truth: [] });
  assert.equal(r.objection, null);
});

test('R4-7 生成器不接受调用方布尔开关（生产入口不得注入）', () => {
  const r = generateObjection({ claim: claimOf({ claim: '端口是 8080', value: '8080', quote: '端口是 8080' }), truth, objection: { resolvable: true } });
  assert.equal(r.ignoredCallerObjection, true, '调用方 objection 必须被忽略并声明');
});

// —— R2 delta 回归（N1 中文数字、N7 可消解方向）——

test('R4-8 N1 引文用中文数字（八千零八十）不得误判值缺失', () => {
  const claim = {
    claim: '端口是 8080',
    scope: 'repo:demo',
    assertion: { subject: 'deploy-service', predicate: 'port', value: '8080' },
    evidence: [{ eventId: 'S1-m1', quote: '2026-11-19 部署完成，端口是八千零八十', ts: '2026-11-19T01:00:00Z' }],
  };
  const r = generateObjection({ claim, truth: [], sourceScope: 'repo:demo' });
  assert.equal(r.objection, null);
});

test('R4-9 N7 可消解方向与 value-conflict 统一：部分数字在正文出现也可消解', () => {
  const claim = {
    claim: '端口应为 8080、超时 30',
    scope: 'repo:demo',
    assertion: { subject: 'deploy-service', predicate: 'port', value: '8080' },
    evidence: [{ eventId: 'S1-m1', quote: '端口是 8081', ts: '2026-11-19T01:00:00Z' }],
  };
  const truth = [
    { recordId: 'tr-1', scope: 'repo:demo', claim: '端口是 8080', assertion: { subject: 'deploy-service', predicate: 'port', value: '8080' } },
  ];
  const r = generateObjection({ claim, truth, sourceScope: 'repo:demo' });
  // 引文缺 8080 → quote-value-mismatch；正文含更正标记且声明值在文本出现 → 可消解
  assert.equal(r.objection?.kind, 'quote-value-mismatch');
  assert.equal(r.objection?.resolvable, true);
});

// —— r5（B12-D1，09 §6 行 6）：冲突对象唯一实现 isConflictObject / conflictExclusion ——
// 每条对应 B8 真实候选挂起的一个形态（EXTRACTION.md §5、B12 预分析）：S006 / S003 / S024 / S029 / S036 / S057 / S077 / S218。

function conflictRecordOf({ status = 'active', superseded = false, value = '8080', negated = false, speechAct = 'state', subject = 'deploy-service', predicate = 'port', scope = 'repo:demo' } = {}) {
  return {
    recordId: 'tr-1',
    scope,
    status,
    superseded,
    assertion: { subject, predicate, value, negated, speechAct },
  };
}

function conflictClaimOf({ status, value = '8081', negated = false, speechAct = 'state', subject = 'deploy-service', predicate = 'port', scope = 'repo:demo' } = {}) {
  const claim = {
    claim: '端口应为 8081',
    scope,
    assertion: { subject, predicate, value, negated, speechAct },
    evidence: [{ eventId: 'e-1', quote: '端口应为 8081', ts: '2026-11-19T00:00:00Z' }],
  };
  if (status !== undefined) claim.status = status;
  return claim;
}

test('R4-10 r5 冲突对象基线：同键 active 同语气非否定、双侧取值非空且不等 → 是冲突对象', () => {
  const r = conflictRecordOf();
  const c = conflictClaimOf();
  assert.equal(isConflictObject(r, c), true);
  assert.equal(conflictExclusion(r, c), null);
});

test('R4-11 r5：status=retracted 的旧说法不是冲突对象（status-retracted，S006/S032 形态）', () => {
  const r = conflictRecordOf({ status: 'retracted' });
  const c = conflictClaimOf();
  assert.equal(isConflictObject(r, c), false);
  assert.equal(conflictExclusion(r, c), 'status-retracted');
});

test('R4-12 r5：未获接受的建议（suggestion-only）不是冲突对象（S003/S014 形态）', () => {
  const r = conflictRecordOf({ status: 'suggestion-only' });
  const c = conflictClaimOf();
  assert.equal(isConflictObject(r, c), false);
  assert.equal(conflictExclusion(r, c), 'status-suggestion-only');
});

test('R4-13 r5：conditional 只与同样 conditional 的候选互为冲突对象（S057 形态）', () => {
  const r = conflictRecordOf({ status: 'conditional', value: '200 分钟' });
  const c = conflictClaimOf({ status: 'active', value: '50 分钟' });
  assert.equal(isConflictObject(r, c), false, 'conditional 记录对 active 候选不是冲突对象');
  assert.equal(conflictExclusion(r, c), 'conditional-mismatch');
  const c2 = conflictClaimOf({ status: 'conditional', value: '300 分钟' });
  assert.equal(isConflictObject(r, c2), true, '两侧都 conditional → 是冲突对象');
  assert.equal(conflictExclusion(r, c2), null);
  const r2 = conflictRecordOf({ status: 'active', value: '50 分钟' });
  assert.equal(isConflictObject(r2, c2), false, 'active 记录对 conditional 候选也不是冲突对象');
  assert.equal(conflictExclusion(r2, c2), 'conditional-mismatch');
});

test('R4-14 r5：negated 不同即不同条（negation-differs，S029/S036 形态，06 §1.1.4 I2）', () => {
  const r = conflictRecordOf({ value: null, negated: true });
  const c = conflictClaimOf();
  assert.equal(isConflictObject(r, c), false);
  assert.equal(conflictExclusion(r, c), 'negation-differs');
});

test('R4-15 r5：speechAct 不同即不同条（speech-act-differs，S077 形态，06 §1.1.4 I2）', () => {
  const r = conflictRecordOf({ speechAct: 'state' });
  const c = conflictClaimOf({ speechAct: 'decide' });
  assert.equal(isConflictObject(r, c), false);
  assert.equal(conflictExclusion(r, c), 'speech-act-differs');
});

test('R4-16 r5：一侧取值 null / 空白串 → 缺失是粒度不同不是值冲突（value-missing，S024/S083 形态，06 §1.1.4 I3）', () => {
  const nullRec = conflictRecordOf({ value: null });
  const c = conflictClaimOf();
  assert.equal(isConflictObject(nullRec, c), false);
  assert.equal(conflictExclusion(nullRec, c), 'value-missing');
  const blankClaim = conflictClaimOf({ value: '  ' });
  assert.equal(isConflictObject(conflictRecordOf(), blankClaim), false);
  assert.equal(conflictExclusion(conflictRecordOf(), blankClaim), 'value-missing');
});

test('R4-17 r5：取值相等 → 本就无冲突，无排除代码', () => {
  const c = conflictClaimOf({ value: '8080' });
  assert.equal(isConflictObject(conflictRecordOf(), c), false);
  assert.equal(conflictExclusion(conflictRecordOf(), c), null);
});

test('R4-18 r5：判定键不同（scope / subject / predicate 任一不同或缺失）→ 不是冲突对象、无代码', () => {
  const c = conflictClaimOf();
  assert.equal(isConflictObject(conflictRecordOf({ scope: 'repo:other' }), c), false);
  assert.equal(conflictExclusion(conflictRecordOf({ scope: 'repo:other' }), c), null);
  assert.equal(isConflictObject(conflictRecordOf({ subject: 'other-svc' }), c), false);
  assert.equal(isConflictObject({ recordId: 'tr-x', scope: 'repo:demo', status: 'active', assertion: { subject: 'deploy-service', predicate: null, value: '8080' } }, c), false, '记录缺 predicate 不算同键');
  assert.equal(isConflictObject(conflictRecordOf(), conflictClaimOf({ predicate: null })), false, '候选缺 predicate 不参与冲突');
});

test('R4-19 r5：被取代的记录不是冲突对象（既有行为不变，r3.2 口径保留）', () => {
  const r = conflictRecordOf({ superseded: true });
  const c = conflictClaimOf();
  assert.equal(isConflictObject(r, c), false);
  assert.equal(conflictExclusion(r, c), null);
});

test('R4-20 r5：generateObjection 只把冲突对象当 value-conflict 依据——排除形态不再产异议', () => {
  const c = conflictClaimOf();
  assert.equal(generateObjection({ claim: c, truth: [conflictRecordOf({ status: 'retracted' })] }).objection, null, 'retracted 旧值不再产 value-conflict');
  assert.equal(generateObjection({ claim: c, truth: [conflictRecordOf({ status: 'suggestion-only' })] }).objection, null, '未接受的建议不再产 value-conflict');
  assert.equal(generateObjection({ claim: c, truth: [conflictRecordOf({ value: null, negated: true })] }).objection, null, '否定式记录不再产 value-conflict');
  assert.equal(generateObjection({ claim: c, truth: [conflictRecordOf({ speechAct: 'decide' })] }).objection, null, '语气不同不再产 value-conflict');
  assert.equal(generateObjection({ claim: c, truth: [conflictRecordOf()] }).objection?.kind, 'value-conflict', '真冲突对象照旧产异议');
});

// —— r5（B12-D1，09 §5 quote-value-mismatch 行）：比较前的中文数字 / 时刻归一 ——

const zhTimeClaim = (value, quote) => ({
  claim: quote,
  scope: 'repo:demo',
  assertion: { subject: '维护窗口', predicate: 'window', value, speechAct: 'state', negated: false },
  evidence: [{ eventId: 'e-1', quote, ts: '2026-11-19T00:00:00Z' }],
});

test('R4-21 r5 数值归一（S057 形态）：引文「凌晨两点到四点」对取值 02:00-04:00 不再误报', () => {
  const r = generateObjection({ claim: zhTimeClaim('02:00-04:00', '维护窗口是凌晨两点到四点'), truth: [], sourceScope: 'repo:demo' });
  assert.equal(r.objection, null, '中文时刻与 HH:MM 是同一取值，缺数字不再误报');
});

test('R4-22 r5 数值归一（S135 形态）：年份只出现在取值、引文没有 → 仍报 quote-value-mismatch', () => {
  const r = generateObjection({
    claim: zhTimeClaim('exempt until Q1 2027', 'they remain exempt until Q1'),
    truth: [],
    sourceScope: 'repo:demo',
  });
  assert.equal(r.objection?.kind, 'quote-value-mismatch');
  assert.equal(r.objection?.resolvable, false, '无更正标记 → 不可消解');
});

test('R4-23 r5 数值归一：纯阿拉伯数字缺值场景结果不变', () => {
  const r = generateObjection({ claim: zhTimeClaim('9090', '端口是 8080'), truth: [], sourceScope: 'repo:demo' });
  assert.equal(r.objection?.kind, 'quote-value-mismatch');
});

test('R4-24 r5 数值归一：时刻 HH:MM 与「H 点 M 分」互认（14:30 ↔ 14点30分）不误报', () => {
  const r = generateObjection({ claim: zhTimeClaim('14:30', '维护窗口 14点30分开始'), truth: [], sourceScope: 'repo:demo' });
  assert.equal(r.objection, null);
});

test('R4-25 r5（审核 J M2）数值归一不改写 IP:端口 / 标识符里的冒号数字：端口数字在引文里就不报', () => {
  for (const quote of ['服务部署在 192.0.2.10:8080', '网关地址 127.0.0.1:8080', '服务地址 localhost:8080', '服务地址 db-1:8080 对外']) {
    const r = generateObjection({ claim: zhTimeClaim('8080', quote), truth: [], sourceScope: 'repo:demo' });
    assert.equal(r.objection, null, `${quote}：端口数字不得被时刻归一改写`);
  }
});

test('R4-26 r5（审核 J M3）空串是显式空值（06 §1.1.4 I3′）：对非空取值算冲突；null / 全空白才是缺失', () => {
  const rec = (value) => ({ scope: 'repo:demo', status: 'active', assertion: { subject: 'deploy-service', predicate: 'timeout', value, speechAct: 'state', negated: false } });
  const cand = (value) => ({ scope: 'repo:demo', status: 'active', assertion: { subject: 'deploy-service', predicate: 'timeout', value, speechAct: 'state', negated: false } });
  assert.equal(isConflictObject(rec(''), cand('30s')), true, '「超时未设置」对「超时是 30s」是矛盾事实');
  assert.equal(conflictExclusion(rec(''), cand('30s')), null);
  assert.equal(isConflictObject(rec('30s'), cand('')), true);
  assert.equal(isConflictObject(rec(null), cand('30s')), false, 'null 是缺失：粒度不同，不是值冲突');
  assert.equal(isConflictObject(rec('  '), cand('30s')), false, '全空白串是缺失');
  assert.equal(conflictExclusion(rec('  '), cand('30s')), 'value-missing');
  assert.equal(isConflictObject(rec(''), cand('')), false, '两个显式空值相等');
  assert.equal(isConflictObject(rec(''), cand(null)), false, '一侧缺失仍不算冲突');
});

test('R4-27 r5（审核 J 次要项）新值证据绑定与 R4 同一数值口径', () => {
  assert.equal(newValueBound('02:00-04:00', ['维护窗口是凌晨两点到四点']), true);
  assert.equal(newValueBound('14:30', ['维护窗口 14点30分开始']), true);
  assert.equal(newValueBound('9090', ['端口是 8080']), false);
  assert.equal(newValueBound('', ['端口是 8080']), false);
});
