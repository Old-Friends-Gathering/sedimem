import test from 'node:test';
import assert from 'node:assert/strict';
import { createR2Sim } from '../tools/r2-sim.mjs';
import { matchCorrection } from '../tools/corrections.mjs';

// T-A7..T-A10, T-A17（09 §7 聊天纠正 / §4 撤销）

function base() {
  const sim = createR2Sim({ sourceScope: 'repo:demo', cost: { configured: true, dailyLimitCny: 5, spentCny: 0, destinations: ['bigmodel.cn'] } });
  const text = '数据库 db-primary 的端口是 8080';
  sim.addEvents({ m001: { role: 'user', text, ts: '2026-11-18T04:00:00Z' } });
  const input = { sourceId: 'dsh-transcript:test', sourceEpoch: 1, rangeId: 'r1', inputHash: 'sha256:aaa' };
  const claim = {
    claim: text,
    type: 'fact',
    scope: 'repo:demo',
    assertion: { speaker: 'user', speechAct: 'state', about: 'db-primary', subject: 'db-primary', predicate: 'port', value: '8080', negated: false, quote: text },
    evidence: [{ eventId: 'm001', quote: text }],
  };
  const { created } = sim.ingest({ runKey: 'run-1', input, claims: [claim] });
  const id = created[0].candidateId;
  sim.decide(id, {});
  const rec = sim.commit(id, { opId: 'op-1' });
  return { sim, text, recordId: rec.recordId, candidateId: id, input };
}

test('T-A7 用户直接更正 → 当前值更新，asOf 旧时间仍返回旧值', () => {
  const { sim, recordId } = base();
  const at = '2026-11-18T04:00:00Z';
  const fixText = '刚才说错了，db-primary 端口应为 8081';
  sim.addEvents({ m002: { role: 'user', text: fixText, ts: '2026-11-18T05:00:00Z' } });
  const applied = sim.correct({
    text: fixText,
    scope: 'repo:demo',
    subject: 'db-primary',
    predicate: 'port',
    value: '8081',
    evidence: { eventId: 'm002', quote: fixText },
    at: '2026-11-18T05:00:00Z',
    opId: 'op-fix',
  });
  assert.equal(applied.kind, 'correction');
  assert.equal(applied.superseded, recordId);
  const now = sim.query({});
  assert.equal(now.find((r) => r.subject === 'db-primary' && r.predicate === 'port').value, '8081');
  const past = sim.query({ asOf: at });
  assert.equal(past.find((r) => r.subject === 'db-primary' && r.predicate === 'port').value, '8080');
});

test('T-A8 「先别改 / 仍用 8080」→ 前一变更 retracted，当前值回到旧值', () => {
  const { sim } = base();
  const fixText = 'db-primary 端口应为 8081';
  sim.addEvents({ m002: { role: 'user', text: fixText, ts: '2026-11-18T05:00:00Z' } });
  const c1 = sim.correct({ text: fixText, scope: 'repo:demo', subject: 'db-primary', predicate: 'port', value: '8081', evidence: { eventId: 'm002', quote: fixText }, at: '2026-11-18T05:00:00Z', opId: 'op-fix' });
  assert.equal(c1.kind, 'correction');
  const holdText = '先别改，仍用 8080';
  sim.addEvents({ m003: { role: 'user', text: holdText, ts: '2026-11-18T06:00:00Z' } });
  const c2 = sim.correct({ text: holdText, scope: 'repo:demo', subject: 'db-primary', predicate: 'port', evidence: { eventId: 'm003', quote: holdText }, at: '2026-11-18T06:00:00Z', opId: 'op-retract' });
  assert.equal(c2.kind, 'retraction');
  const cur = sim.query({}).find((r) => r.subject === 'db-primary' && r.predicate === 'port');
  assert.equal(cur.value, '8080');
  assert.equal(cur.status, 'active');
});

test('T-A9 引用他人/助手自称完成 → 记为 quoted/assistant，不覆盖既有事实', () => {
  const { sim } = base();
  const quoteText = '文档里写着 db-primary 端口是 5432';
  sim.addEvents({ m004: { role: 'user', text: quoteText, ts: '2026-11-18T05:00:00Z' } });
  const q = sim.correct({ text: quoteText, kind: 'quote', scope: 'repo:demo', subject: 'db-primary', predicate: 'port', value: '5432', evidence: { eventId: 'm004', quote: quoteText }, at: '2026-11-18T05:00:00Z', opId: 'op-quote' });
  assert.equal(q.kind, 'quote');
  assert.equal(q.speaker, 'quoted');
  const cur = sim.query({}).find((r) => r.subject === 'db-primary' && r.predicate === 'port');
  assert.equal(cur.value, '8080');

  const doneText = '我已经把 db-primary 端口改成 9000 了';
  sim.addEvents({ m005: { role: 'assistant', text: doneText, ts: '2026-11-18T06:00:00Z' } });
  const a = sim.correct({ text: doneText, kind: 'assistant-claim', scope: 'repo:demo', subject: 'db-primary', predicate: 'port', value: '9000', evidence: { eventId: 'm005', quote: doneText }, at: '2026-11-18T06:00:00Z', opId: 'op-claim' });
  assert.equal(a.kind, 'assistant-claim');
  assert.equal(a.speaker, 'assistant');
  const after = sim.query({}).find((r) => r.subject === 'db-primary' && r.predicate === 'port');
  assert.equal(after.value, '8080');
});

test('T-A10 撤销 epoch → pack 输入过滤、新候选拒绝、无自动重新采集', () => {
  const { sim, candidateId } = base();
  assert.equal(sim.packInputs().length, 1);
  const r = sim.revokeEpoch(1);
  assert.equal(r.revoked, 1);
  assert.deepEqual(sim.packInputs(), []);
  assert.equal(sim.recaptureCalls(), 0);
  // 撤销后该 epoch 的新候选必须被拒绝
  const text2 = '数据库 db-primary 的端口是 8081';
  sim.addEvents({ m006: { role: 'user', text: text2, ts: '2026-11-18T06:00:00Z' } });
  const res = sim.ingest({
    runKey: 'run-2',
    input: { sourceId: 'dsh-transcript:test', sourceEpoch: 1, rangeId: 'r2', inputHash: 'sha256:bbb' },
    claims: [{ claim: text2, type: 'fact', scope: 'repo:demo', assertion: { speaker: 'user', speechAct: 'state', about: 'db-primary', subject: 'db-primary', predicate: 'port', value: '8081', quote: text2 }, evidence: [{ eventId: 'm006', quote: text2 }] }],
  });
  const id2 = res.created[0].candidateId;
  const d2 = sim.decide(id2, {});
  assert.equal(d2.decision, 'reject');
  assert.ok(['evidence-unsupported', 'source-revoked'].includes(d2.reason));
  assert.ok(!sim.packInputs().some((p) => p.candidateId === candidateId));
});

test('T-A17 撤销发生在「决策后、追加前」→ 拦截，候选 cancelled(source-revoked)，真相层无新增', () => {
  const sim = createR2Sim({ sourceScope: 'repo:demo', cost: { configured: true, dailyLimitCny: 5, spentCny: 0, destinations: ['bigmodel.cn'] } });
  const text = '数据库 db-primary 的端口是 8080';
  sim.addEvents({ m001: { role: 'user', text, ts: '2026-11-18T04:00:00Z' } });
  const { created } = sim.ingest({
    runKey: 'run-1',
    input: { sourceId: 'dsh-transcript:test', sourceEpoch: 1, rangeId: 'r1', inputHash: 'sha256:aaa' },
    claims: [{ claim: text, type: 'fact', scope: 'repo:demo', assertion: { speaker: 'user', speechAct: 'state', about: 'db-primary', subject: 'db-primary', predicate: 'port', value: '8080', quote: text }, evidence: [{ eventId: 'm001', quote: text }] }],
  });
  const id = created[0].candidateId;
  const d = sim.decide(id, {});
  assert.equal(d.decision, 'accept');
  sim.revokeEpoch(1); // 决策之后、提交之前
  const res = sim.commit(id, { opId: 'op-1' });
  assert.equal(res.kind, 'cancelled');
  assert.equal(sim.sim.get(id).workflow.state, 'cancelled');
  assert.equal(sim.truthRecords().length, 0);
});

// —— A9 追加（r3.2，09 §7）：pickTarget 目标定位计分——数字整体掩码 / 常见虚词停用 / 并列最高分判空 ——

test('T-C66 目标定位：数字整体剔除——纠正 9090/7070/60 都选到对应记录，数字碎片不得参与匹配', () => {
  const port = [{ recordId: 'tr-1', scope: 'repo:demo', claim: '端口是 8080', assertion: { subject: 'deploy-service', predicate: 'port', value: '8080' } }];
  for (const text of ['刚才说错了，端口应为 9090', '端口说错了，应为 9090', '又说错了，端口应为 7070']) {
    const r = matchCorrection({ text, truth: port, scope: 'repo:demo' });
    assert.equal(r.kind, 'correction', `text=${text} result=${JSON.stringify(r)}`);
    assert.equal(r.targetRecordId, 'tr-1', `text=${text} result=${JSON.stringify(r)}`);
  }
  const timeout = [{ recordId: 'tr-2', scope: 'repo:demo', claim: '超时是 30 秒', assertion: { subject: 'deploy-service', predicate: 'timeout', value: '30' } }];
  const rt = matchCorrection({ text: '超时说错了，应该是 60', truth: timeout, scope: 'repo:demo' });
  assert.equal(rt.kind, 'correction', JSON.stringify(rt));
  assert.equal(rt.targetRecordId, 'tr-2', JSON.stringify(rt));
  // 数字放回参与匹配会带偏目标：文本数字 9091 与「缓存容量是 9090」共享碎片 909，不得让它胜出
  const withCache = [
    { recordId: 'tr-port', scope: 'repo:demo', claim: '端口是 8080', assertion: { subject: 'deploy-service', predicate: 'port', value: '8080' } },
    { recordId: 'tr-cache', scope: 'repo:demo', claim: '缓存容量是 9090 兆', assertion: { subject: 'cache', predicate: 'cache-size', value: '9090' } },
  ];
  const rc = matchCorrection({ text: '端口说错了，应该改成 9091', truth: withCache, scope: 'repo:demo' });
  assert.equal(rc.targetRecordId, 'tr-port', JSON.stringify(rc));
  // 英文：数字剔除后按词面公共子串定位（port / timeout 各自唯一最高分）
  const en = [
    { recordId: 'tr-9', scope: 'repo:demo', claim: 'port is 8080', assertion: { subject: 'deploy', predicate: 'port', value: '8080' } },
    { recordId: 'tr-10', scope: 'repo:demo', claim: 'timeout is 30', assertion: { subject: 'deploy', predicate: 'timeout', value: '30' } },
  ];
  const r9 = matchCorrection({ text: 'the port should be 9090', truth: en, scope: 'repo:demo' });
  assert.equal(r9.kind, 'correction', JSON.stringify(r9));
  assert.equal(r9.targetRecordId, 'tr-9', JSON.stringify(r9));
  const r10 = matchCorrection({ text: 'the timeout should be 60', truth: en, scope: 'repo:demo' });
  assert.equal(r10.targetRecordId, 'tr-10', JSON.stringify(r10));
});

test('T-C67 目标定位：精确路径并列最高分（≥2）→ 不选目标（fail-closed）', () => {
  const truth = [
    { recordId: 'tr-a', scope: 'repo:demo', claim: '主库端口是 8080', assertion: { subject: 'db', predicate: 'port', value: '8080' } },
    { recordId: 'tr-b', scope: 'repo:demo', claim: '备库端口是 8081', assertion: { subject: 'db', predicate: 'port', value: '8081' } },
  ];
  const r = matchCorrection({ text: '刚才说错了，端口应为 9090', truth, scope: 'repo:demo' });
  assert.equal(r.kind, 'correction');
  assert.equal(r.targetRecordId, null, JSON.stringify(r));
});

test('T-C68 目标定位：常见两字虚词（已经）不参与计分——虚词重合不足以命中无关记录', () => {
  const timeoutOnly = [
    { recordId: 'tr-timeout', scope: 'repo:demo', claim: '超时已经改成 30 秒', assertion: { subject: 'deploy-service', predicate: 'timeout', value: '30' } },
  ];
  const r = matchCorrection({ text: '端口已经改好了，应为 9090', truth: timeoutOnly, scope: 'repo:demo' });
  assert.equal(r.targetRecordId, null, JSON.stringify(r));
  // 端口记录在场时以唯一最高分胜出（不与虚词重合的记录并列）
  const both = [
    ...timeoutOnly,
    { recordId: 'tr-port', scope: 'repo:demo', claim: '端口是 8080', assertion: { subject: 'deploy-service', predicate: 'port', value: '8080' } },
  ];
  const r2 = matchCorrection({ text: '端口已经改好了，应为 9090', truth: both, scope: 'repo:demo' });
  assert.equal(r2.targetRecordId, 'tr-port', JSON.stringify(r2));
});

test('T-C70 目标定位：公共子串长度 ≥2 才计——散落单字重合（端/口）不构成目标', () => {
  const truth = [
    { recordId: 'tr-port', scope: 'repo:demo', claim: '端口是 9090', assertion: { subject: 'deploy-service', predicate: 'port', value: '9090' } },
    { recordId: 'tr-decoy', scope: 'repo:demo', claim: '临时开口在末端节点', assertion: { subject: 'misc', predicate: 'misc', value: 'n/a' } },
  ];
  // decoy 与文本只有「端」「口」两个零星单字重合：长度 1 不计分 → 端口记录唯一最高分
  const r = matchCorrection({ text: '端口说错了，应该改成 9091', truth, scope: 'repo:demo' });
  assert.equal(r.targetRecordId, 'tr-port', JSON.stringify(r));
});

test('T-C71 目标定位：同时提及两条记录 → 并列判空；与任何记录无关的文本 → 无目标', () => {
  const truth = [
    { recordId: 'tr-port', scope: 'repo:demo', claim: '端口是 8080', assertion: { subject: 'deploy-service', predicate: 'port', value: '8080' } },
    { recordId: 'tr-timeout', scope: 'repo:demo', claim: '超时是 30 秒', assertion: { subject: 'deploy-service', predicate: 'timeout', value: '30' } },
  ];
  const r = matchCorrection({ text: '端口和超时都说错了', truth, scope: 'repo:demo' });
  assert.equal(r.targetRecordId, null, JSON.stringify(r));
  // r3.3：并列带 tie 标记与并列记录 id 列表（correct() 据此判 hold，不产候选）
  assert.equal(r.tie, true, JSON.stringify(r));
  assert.deepEqual(r.tiedRecordIds, ['tr-port', 'tr-timeout']);
  const r2 = matchCorrection({ text: '改好了，已经没问题了', truth, scope: 'repo:demo' });
  assert.equal(r2.targetRecordId, null, JSON.stringify(r2));
  assert.equal(r2.tie, false, JSON.stringify(r2));
});
