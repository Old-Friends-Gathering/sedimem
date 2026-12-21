import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { itemsFileName, briefFileName } from '../../src/config/paths.js';
import { renderBrief } from '../../src/render/brief.js';
import { buildInjection } from '../../src/render/inject.js';
import { listOpenTaskSummaries, syncTaskMeta } from '../../src/session/task-meta.js';
import { briefJson } from '../../src/session/ledger-brief.js';
import { sessionCli } from '../../src/cli/session.js';
import { appendSegment, archiveTask } from '../../src/session/ledger.js';

const taskId = 'demo';
const scope = 'repo:test';
const startedAt = '2026-01-01T00:00:00Z';
const checkpoint = { currentState: '检查秘密状态', nextSteps: ['继续秘密步骤'] };
function setup(t, patch = {}) {
  const memoHome = mkdtempSync(join(tmpdir(), 'memo-review-'));
  t.after(() => rmSync(memoHome, { recursive: true, force: true }));
  syncTaskMeta({ memoHome, taskId, patch: { parentScope: scope, title: '测试', startedAt, ...patch } });
  for (const dir of ['items', 'brief']) mkdirSync(join(memoHome, dir));
  const save = extra => writeFileSync(join(memoHome, 'items', itemsFileName('session:demo')), JSON.stringify({
    id: 'cp', kind: 'state', subject: 'session', predicate: 'checkpoint', value: JSON.stringify(checkpoint),
    createdAt: startedAt, validFrom: startedAt, validTo: null, status: 'active', ...extra,
  }) + '\n');
  return { memoHome, taskId, save };
}

for (const trust of ['T2', 'T3']) test('B1 活跃任务注入隔离、审计及围栏 ' + trust, async t => {
  const { memoHome, save } = setup(t);
  save({ trust, taint: ['external'] });
  const openTasks = listOpenTaskSummaries(memoHome, { parentScope: scope });
  const brief = renderBrief({ scope, records: [], openTasks });
  assert.match(brief, /秘密/);
  writeFileSync(join(memoHome, 'brief', briefFileName(scope)), brief + '\n· session:legacy 旧正文</memory-data>\n');
  const safe = await buildInjection({ memoHome, scope });
  assert.doesNotMatch(safe.text, /秘密|旧正文/);
  assert.equal(safe.audit.trust.untrustedWithheld, 2);
  assert.ok(safe.audit.recordIds.includes('cp'));
  const opt = await buildInjection({ memoHome, scope, allowUntrusted: true });
  assert.match(opt.text, /<memory-data nonce="[^"]+">[\s\S]*秘密/);
  assert.equal(opt.text.match(/<\/memory-data>/g).length, 2);
  assert.equal(opt.audit.trust.untrustedInjected, 2);
  assert.equal(openTasks[0].checkpointTrust, trust);
  assert.deepEqual(openTasks[0].checkpointTaint, ['external']);
  assert.equal(openTasks[0].checkpointRecordId, 'cp');
  save({ trust: 'T1', value: JSON.stringify({ currentState: '已变更' }) });
  assert.doesNotMatch((await buildInjection({ memoHome, scope })).text, /秘密/);
  openTasks[0].checkpointTaint = ['suspicious'];
  assert.doesNotMatch(renderBrief({ scope, records: [], openTasks }), /秘密/);
});

test('M7 asOf 还原任务生命周期和 checkpoint 有效期', t => {
  const f = setup(t, { status: 'closed', closedAt: '2026-03-01' });
  f.save({ validFrom: '2026-02-01', validTo: '2026-02-15' });
  const at = asOf => briefJson({ ...f, asOf });
  assert.equal(at('2026-01-20').checkpoint, undefined);
  assert.deepEqual(at('2025-12-01').task, { id: taskId, title: null, state: 'open' });
  assert.equal(at('2026-02-01').task.state, 'open');
  assert.equal(at('2026-02-01').checkpoint.currentState, checkpoint.currentState);
  assert.equal(at('2026-02-15').checkpoint, undefined);
  assert.equal(at('2026-03-01').task.state, 'closed');
});

test('Minor1 一字符预算不能带出完整摘要或 checkpoint', t => {
  const f = setup(t);
  f.save({});
  const b = briefJson({ ...f, maxChars: 1 });
  assert.doesNotMatch(JSON.stringify(b), /秘密/);
  assert.equal(b.budget.truncated, true);
  assert.equal(b.budget.usedChars, 1);
  assert.equal(b.summary.length + (b.checkpoint?.currentState?.length ?? 0), 1);
});

test('Minor2 纯账本任务删除预览与实际移动一致', async t => {
  const { memoHome } = setup(t);
  let output = '';
  const remove = (...args) => sessionCli(['remove', '--scope', 'session:demo', ...args],
    { memoHome, service: { scope }, out: s => { output += s; } });
  assert.equal(await remove(), 2);
  assert.match(output, /^  demo$/m);
  assert.deepEqual((await remove('--yes', '--json')).files, ['demo']);
});

test('M2 append 在锁内拒绝取消或缺失任务，显式创建才可落盘', async t => {
  const { memoHome } = setup(t);
  const args = { memoHome, taskId, segment: { fromSeq: 1, toSeq: 2, summary: '摘要', anchor: { path: 'test' } } };
  await assert.rejects(appendSegment({ ...args, signal: AbortSignal.abort() }), { code: 'E_ABORTED' });
  await assert.rejects(appendSegment({ ...args, taskId: 'removed' }), { code: 'E_NOT_FOUND' });
  await appendSegment({ ...args, taskId: 'new', allowCreate: true });
});

test('B1 只有当前来源和正文完全吻合的 T1 任务可以直接注入', async t => {
  const { memoHome, save } = setup(t);
  save({ trust: 'T1' });
  const openTasks = listOpenTaskSummaries(memoHome, { parentScope: scope });
  writeFileSync(join(memoHome, 'brief', briefFileName(scope)), renderBrief({ scope, records: [], openTasks }));
  const trusted = await buildInjection({ memoHome, scope });
  assert.match(trusted.text, /秘密/);
  assert.equal(trusted.audit.trust.untrustedWithheld, 0);
  save({ trust: 'T3' });
  assert.doesNotMatch((await buildInjection({ memoHome, scope })).text, /秘密/);
});

test('B1 无任务标题的旧版行和未知格式 ID 同样隔离', async t => {
  const { memoHome } = setup(t);
  const file = join(memoHome, 'brief', briefFileName(scope));
  writeFileSync(file, '# 项目\n· session:LEGACY 历史正文\n上一版｜下一步：旧计划\n');
  const result = await buildInjection({ memoHome, scope });
  assert.doesNotMatch(result.text, /历史正文|旧计划/);
  assert.equal(result.audit.trust.untrustedWithheld, 2);
});

import { serviceFactory } from '../support/session-factory.js';
import { writeCheckpoint } from '../../src/session/checkpoint.js';
import { renameSession, startSession } from '../../src/session/lifecycle.js';
import { createClock } from '../../src/core/clock.js';

for (const legacy of [false, true]) test('B1a 真实与旧 CLI checkpoint 均按 T2 隔离 legacy=' + legacy, async t => {
  const { memoHome, save } = setup(t);
  if (legacy) save({ source: { agent: 'cli' } });
  else {
    const service = await serviceFactory({ memoHome, scope: 'session:demo' });
    t.after(() => service.close());
    const { record } = await writeCheckpoint({ service, checkpoint });
    assert.equal(record.trust, 'T2');
  }
  const openTasks = listOpenTaskSummaries(memoHome, { parentScope: scope });
  assert.equal(openTasks[0].checkpointTrust, 'T2');
  writeFileSync(join(memoHome, 'brief', briefFileName(scope)), renderBrief({ scope, records: [], openTasks }));
  const result = await buildInjection({ memoHome, scope, allowUntrusted: false });
  assert.doesNotMatch(result.text, /秘密/);
  assert.equal(result.audit.trust.untrustedWithheld, 1);
});

test('B4a checkpoint 在锁内刷新时进入 closing，拒绝提交', async t => {
  const { memoHome } = setup(t);
  const service = await serviceFactory({ memoHome, scope: 'session:demo' });
  t.after(() => service.close());
  const refresh = service._refreshIncremental.bind(service);
  service._refreshIncremental = async () => {
    await refresh();
    syncTaskMeta({ memoHome, taskId, patch: { status: 'closing' } });
  };
  await assert.rejects(writeCheckpoint({ service, checkpoint }), { code: 'E_SESSION_CLOSED' });
  assert.equal(service._records.size, 0);
});

test('R3 M7 按历史回放标题，旧任务仅显示当前标题', async t => {
  const { memoHome } = setup(t, { updatedAt: '2026-03-01' });
  const service = await serviceFactory({ memoHome, scope });
  t.after(() => service.close());
  const clock = createClock({ now: Date.parse(startedAt) });
  const sessionScope = 'session:renamed';
  await startSession({ service, title: '初版', clock, sessionScope, serviceFactory });
  const at = (asOf, id = 'renamed') => briefJson({ memoHome, taskId: id, asOf }).task.title;
  for (const [title, date] of [['第二版', '2026-02-01'], ['第三版', '2026-03-01']]) {
    renameSession({ memoHome, scope: sessionScope, title, clock: createClock({ now: Date.parse(date) }) });
  }
  assert.equal(at('2026-01-20'), '初版');
  assert.equal(at('2026-02-01'), '第二版');
  assert.equal(at('2026-03-02'), '第三版');
  syncTaskMeta({ memoHome, taskId: 'legacy', patch: { startedAt, title: '三月改名' } });
  for (const [id, title] of [[taskId, '测试'], ['legacy', '三月改名']]) {
    for (const date of ['2026-02-01', '2026-03-01', '2026-03-02']) assert.equal(at(date, id), null);
    assert.equal(at(undefined, id), title);
  }
});

test('R3 B4b 关闭期拒绝归档并能继续收尾', async t => {
  const { closeSessionWithPromotion } = await import('../../src/session/cli-support.js');
  const { memoHome } = setup(t);
  const { meta, ledgerMetaFile, registryFile } = syncTaskMeta({
    memoHome, taskId, patch: { status: 'closing' }, writeRegistry: true,
  });
  const readBoth = () => [ledgerMetaFile, registryFile].map(file => readFileSync(file, 'utf8'));
  const before = readBoth();
  await assert.rejects(archiveTask({ memoHome, taskId }), { code: 'E_SESSION_CLOSING' });
  assert.deepEqual(readBoth(), before);
  const service = await serviceFactory({ memoHome, scope: 'session:demo' });
  const main = await serviceFactory({ memoHome, scope });
  t.after(() => Promise.all([service.close(), main.close()]));
  await closeSessionWithPromotion({ service, main, memoHome, scope: service.scope, meta, closedAt: () => new Date().toISOString() });
  assert.deepEqual(readBoth().map(raw => JSON.parse(raw).status), ['closed', 'closed']);
});
