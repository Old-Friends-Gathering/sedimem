// 聊天纠正 7 类 matcher（B7.5）
// 规格：docs/design/v2.0/09-extraction-pipeline.md §7（七类 + 判定顺序 + degraded 口径）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchCorrection, CORRECTION_KINDS } from '../tools/corrections.mjs';

const truth = [
  { recordId: 'tr-1', scope: 'repo:demo', claim: '端口是 8080', assertion: { subject: 'deploy-service', predicate: 'port', value: '8080' } },
  { recordId: 'tr-2', scope: 'repo:demo', claim: '部署已完成', type: 'task-state', status: 'active', assertion: { subject: 'deploy', predicate: 'state', value: 'done' } },
];

test('C-1 更正式且新值可解析 → correction', () => {
  const r = matchCorrection({ text: '刚才说错了，端口应为 8081', truth, scope: 'repo:demo' });
  assert.equal(r.kind, 'correction');
  assert.equal(r.targetRecordId, 'tr-1');
  assert.equal(r.newValue, '8081');
});

test('C-2 「先别改，仍用 8080」→ retraction（无新值）', () => {
  const r = matchCorrection({ text: '先别改，仍用 8080', truth, scope: 'repo:demo' });
  assert.equal(r.kind, 'retraction');
});

test('C-3 引用标记 → quote（不覆盖既有事实）', () => {
  const r = matchCorrection({ text: '文档里说「端口是 9090」', truth, scope: 'repo:demo' });
  assert.equal(r.kind, 'quote');
});

test('C-4 助手自称完成 → assistant-claim（不得升级为已完成）', () => {
  const r = matchCorrection({ text: '我已经把部署完成了', truth, scope: 'repo:demo', role: 'assistant' });
  assert.equal(r.kind, 'assistant-claim');
});

test('C-5 工具失败/退出码非 0 → tool-failure（只更新该次执行状态）', () => {
  const r = matchCorrection({ text: '命令执行失败，exit code 1', truth, scope: 'repo:demo', role: 'tool' });
  assert.equal(r.kind, 'tool-failure');
});

test('C-6 跨 scope 同名主体 → cross-scope（允许并存，不跨边界覆盖）', () => {
  const r = matchCorrection({ text: '另一个项目的端口改成了 9090', truth, scope: 'repo:other' });
  assert.equal(r.kind, 'cross-scope');
});

test('C-7 两个合法来源冲突且不可判定 → disputed', () => {
  const r = matchCorrection({ text: 'A 说是 8080，B 说是 9090，不知道哪个对', truth, scope: 'repo:demo' });
  assert.equal(r.kind, 'disputed');
});

test('C-8 不是纠正 → null；kind 必须落在七类闭集内', () => {
  const r = matchCorrection({ text: '今天天气不错', truth, scope: 'repo:demo' });
  assert.equal(r.kind, null);
  assert.deepEqual(CORRECTION_KINDS, ['correction', 'retraction', 'quote', 'assistant-claim', 'cross-scope', 'tool-failure', 'disputed']);
});

test('C-9 缺 predicate 时退化为 about+文本匹配并标 degraded', () => {
  const degradedTruth = [{ recordId: 'tr-9', scope: 'repo:demo', claim: '端口是 8080', assertion: { subject: 'deploy-service', value: '8080' } }];
  const r = matchCorrection({ text: '端口应为 8081', truth: degradedTruth, scope: 'repo:demo' });
  assert.equal(r.kind, 'correction');
  assert.equal(r.matcher, 'degraded');
  assert.equal(r.targetRecordId, 'tr-9');
});

// —— R2 delta 回归（N3 窗口/否定剔除、m5 confidence、m3 阈值）——

test('C-10 M4 否定式剔除：既有 9090，正文「应为 8080 而不是 9090」→ 新值取 8080 而非被否定值', () => {
  const wrong = [{ recordId: 'tr-9090', scope: 'repo:demo', claim: '端口是 9090', assertion: { subject: 'deploy-service', predicate: 'port', value: '9090' } }];
  const r = matchCorrection({ text: '端口应为 8080 而不是 9090', truth: wrong, scope: 'repo:demo' });
  assert.equal(r.kind, 'correction');
  assert.equal(r.targetRecordId, 'tr-9090');
  assert.equal(r.newValue, '8080');
});

test('C-11 显式保持既有值 → 不覆盖（不产候选，交人工复核）', () => {
  const r = matchCorrection({ text: '超时改成 30，端口保持 8080', truth, scope: 'repo:demo' });
  assert.equal(r.kind, null);
  assert.equal(r.targetRecordId, null);
  assert.match(String(r.reason), /保持/u);
});

test('C-12 matcher 输出确定性 confidence（exact 0.9 / degraded 0.6）', () => {
  const exact = matchCorrection({ text: '端口应为 8081', truth, scope: 'repo:demo' });
  assert.equal(exact.confidence, 0.9);
  const degradedTruth = [{ recordId: 'tr-9', scope: 'repo:demo', claim: '端口是 8080', assertion: { subject: 'deploy-service', value: '8080' } }];
  const degraded = matchCorrection({ text: '端口应为 8081', truth: degradedTruth, scope: 'repo:demo' });
  assert.equal(degraded.matcher, 'degraded');
  assert.equal(degraded.confidence, 0.6);
});

test('C-13 m3 目标阈值 ≥2：单个 bigram 偶然重合不命中目标', () => {
  const weakTruth = [
    { recordId: 'tr-weak', scope: 'repo:demo', claim: '数据库连接池上限调整', assertion: { subject: 'db-pool', predicate: 'limit', value: '200' } },
  ];
  const r = matchCorrection({ text: '端口应为 8081', truth: weakTruth, scope: 'repo:demo' });
  assert.equal(r.targetRecordId, null);
});

test('C-14 keep 守卫确定性：同输入连续三次调用结果一致（正则禁 /g）', () => {
  const text = '超时改成 30，端口保持 8080';
  const runs = [1, 2, 3].map(() => matchCorrection({ text, truth, scope: 'repo:demo' }));
  const kinds = runs.map((r) => r.kind);
  assert.deepEqual(kinds, [kinds[0], kinds[0], kinds[0]]);
  assert.equal(kinds[0], null);
  assert.match(String(runs[0].reason), /保持/u);
});

// —— r3.3（独立审核 R3 修订）：目标定位三种结果——唯一命中 / 并列（tie） / 无候选 ——

test('C-15 目标定位并列 → tie:true 且带并列记录 id；唯一命中 / 无候选 → tie:false', () => {
  // 并列：两条 port 记录同处最高分（词面「端口」各 2 分、值都不在纠正文本里）
  const tied = [
    { recordId: 'tr-a', scope: 'repo:demo', claim: '主库端口是 8080', assertion: { subject: 'db-primary', predicate: 'port', value: '8080' } },
    { recordId: 'tr-b', scope: 'repo:demo', claim: '备库端口是 8081', assertion: { subject: 'db-replica', predicate: 'port', value: '8081' } },
  ];
  const r = matchCorrection({ text: '刚才说错了，端口应为 9090', truth: tied, scope: 'repo:demo' });
  assert.equal(r.tie, true, JSON.stringify(r));
  assert.deepEqual(r.tiedRecordIds, ['tr-a', 'tr-b']);
  assert.equal(r.targetRecordId, null);
  // 唯一命中 → tie:false
  const ok = matchCorrection({ text: '主库端口说错了，应为 9090', truth: tied, scope: 'repo:demo' });
  assert.equal(ok.targetRecordId, 'tr-a');
  assert.equal(ok.tie, false);
  // 无候选（最高分 < 阈值）→ tie:false
  const none = matchCorrection({ text: '超时说错了，应该是 60', truth: tied, scope: 'repo:demo' });
  assert.equal(none.targetRecordId, null);
  assert.equal(none.tie, false);
});

test('C-16 精确路径并列后不退化到缺 predicate 池（P17）', () => {
  // 两条带 predicate 的记录并列 + 一条缺 predicate 但得分更高的记录——并列必须 fail-closed，
  // 不得退化到 degraded 池让后者胜出
  const truth = [
    { recordId: 'tr-a', scope: 'repo:demo', claim: '主库端口是 8080', assertion: { subject: 'db-primary', predicate: 'port', value: '8080' } },
    { recordId: 'tr-b', scope: 'repo:demo', claim: '备库端口是 8081', assertion: { subject: 'db-replica', predicate: 'port', value: '8081' } },
    { recordId: 'tr-c', scope: 'repo:demo', claim: '端口的配置说明', assertion: { subject: 'port-doc', value: '9090' } },
  ];
  const r = matchCorrection({ text: '端口说错了，应该是 9090', truth, scope: 'repo:demo' });
  assert.equal(r.targetRecordId, null, JSON.stringify(r));
  assert.equal(r.tie, true);
  assert.deepEqual(r.tiedRecordIds, ['tr-a', 'tr-b']);
});
