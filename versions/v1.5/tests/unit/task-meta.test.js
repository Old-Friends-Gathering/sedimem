import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createClock } from '../../src/core/clock.js';
import { itemsFileName } from '../../src/config/paths.js';
import { serviceFactory } from '../support/session-factory.js';
import {
  assertSessionOpen, listSessions, removeSession, renameSession, startSession, writeSessionRegistry,
} from '../../src/session/lifecycle.js';
import { archiveTask, bindSession, rememberSession } from '../../src/session/ledger.js';
import { readTaskMeta } from '../../src/session/ledger-brief.js';
import { decideAutoCapture, listOpenTaskIds } from '../../src/session/auto-capture.js';
import { closeSessionWithPromotion } from '../../src/session/cli-support.js';

const taskId = 'demo';
const scope = 'session:demo';
const startedAt = '2026-12-01T00:00:00.000Z';
const closedAt = '2026-12-02T00:00:00.000Z';
const clock = createClock({ now: Date.parse(startedAt) });
const original = {
  id: taskId, status: 'open', parentScope: 'repo:demo', cwd: '/demo',
  title: '跨会话接力', startedAt, repo: 'demo-repo',
};
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
function fixture(t) {
  const memoHome = mkdtempSync(join(tmpdir(), 'memo-meta-'));
  t.after(() => rmSync(memoHome, { recursive: true, force: true }));
  const registry = join(memoHome, 'sessions', 'demo.json');
  const ledger = join(memoHome, 'sessions', taskId, 'meta.json');
  const seedLedger = (meta) => {
    mkdirSync(join(memoHome, 'sessions', taskId), { recursive: true });
    writeFileSync(ledger, JSON.stringify(meta));
  };
  return { memoHome, registry, ledger, seedLedger };
}

test('读取两份元数据只合并有效值，真实标题、关闭状态和账本主会话优先', async (t) => {
  const { readUnifiedTaskMeta } = await import('../../src/session/task-meta.js');
  const { memoHome, registry, ledger, seedLedger } = fixture(t);
  assert.equal(readUnifiedTaskMeta(memoHome, taskId), null);
  seedLedger([]);
  writeFileSync(registry, '{');
  assert.equal(readUnifiedTaskMeta(memoHome, taskId), null);
  seedLedger({ ...original, hostSessionId: 'b', hostSessionIds: ['b', 'c', null, ''] });
  assert.equal(readUnifiedTaskMeta(memoHome, taskId).hasRegistry, false);
  writeSessionRegistry(memoHome, scope, {
    ...original, title: taskId, cwd: '', parentScope: 'repo:real', repo: null, status: 'closed',
    hostSessionIds: ['a', 'b'], hostSessionId: 'a', closedAt,
  });
  const result = readUnifiedTaskMeta(memoHome, taskId);
  assert.equal(result.hasRegistry && result.hasLedgerMeta, true);
  assert.equal(result.registryFile, registry);
  assert.equal(result.ledgerMetaFile, ledger);
  const { meta } = result;
  assert.equal(meta.title, original.title);
  assert.equal(meta.parentScope, 'repo:real');
  assert.equal(meta.cwd, original.cwd);
  assert.equal(meta.repo, original.repo);
  assert.equal(meta.status, 'closed');
  assert.equal(meta.closedAt, closedAt);
  assert.equal(meta.hostSessionId, 'b');
  assert.deepEqual(meta.hostSessionIds.sort(), ['a', 'b', 'c']);
  assert.equal(read(ledger).status, 'open');
  assert.equal(read(registry).title, taskId);
  assert.throws(() => readUnifiedTaskMeta(memoHome, '../x'), { code: 'E_INVALID_ARG' });
});

test('sync 按需创建登记文件、保留扩展字段、使用私有权限与行尾换行', async (t) => {
  const { syncTaskMeta } = await import('../../src/session/task-meta.js');
  const { memoHome, registry, ledger } = fixture(t);
  const args = { memoHome, taskId, clock };
  const result = syncTaskMeta({ ...args, patch: { title: '接力', hostSessionId: 'one' } });
  assert.equal(result.ledgerMetaFile, ledger);
  assert.equal(result.registryFile, registry);
  assert.equal(result.meta.startedAt, startedAt);
  assert.equal(existsSync(registry), false);
  syncTaskMeta({ ...args, writeRegistry: true, patch: { repo: 'r' } });
  assert.equal(read(registry).repo, 'r');
  assert.equal(read(registry).hostSessionId, undefined);
  writeSessionRegistry(memoHome, scope, { ...read(registry), custom: 42 });
  syncTaskMeta({ ...args, patch: { status: 'closed', closedAt } });
  syncTaskMeta({ ...args, patch: { status: 'open' } });
  assert.equal(read(registry).custom, 42);
  assert.equal(read(registry).status, 'closed');
  assert.equal(read(ledger).closedAt, closedAt);
  for (const path of [ledger, registry]) {
    assert.ok(readFileSync(path, 'utf8').endsWith('\n'));
    if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o077, 0);
  }
  if (process.platform !== 'win32') assert.equal(statSync(join(ledger, '..')).mode & 0o077, 0);
});

test('start 返回值保持原形，立即能自动捕获，rename 同步标题且保留绑定', async (t) => {
  const { memoHome, ledger, registry } = fixture(t);
  const service = await serviceFactory({ memoHome, scope: original.parentScope, clock });
  t.after(() => service.close());
  const started = await startSession({
    service, serviceFactory, title: original.title, repo: original.repo, sessionScope: scope, clock,
  });
  assert.deepEqual(started, { scope, meta: { ...original, cwd: process.cwd() }, parentScope: original.parentScope });
  assert.deepEqual(decideAutoCapture({ memoHome, taskId, probe: {} }), { ok: true, reason: 'first-run' });
  for (const [key, value] of Object.entries(started.meta)) assert.equal(read(ledger)[key], value);
  assert.equal(rememberSession({ memoHome, taskId, hostSessionId: 'h' }).added, true);
  renameSession({ memoHome, scope, title: '新任务名' });
  assert.equal(read(ledger).title, '新任务名');
  assert.equal(read(registry).title, '新任务名');
  assert.equal(read(ledger).hostSessionId, 'h');
});

test('旧登记文件单独存在时 bind 继承项目、时间与真实标题', (t) => {
  const { memoHome, ledger } = fixture(t);
  writeSessionRegistry(memoHome, scope, original);
  bindSession({ memoHome, taskId, hostSessionId: 'h' });
  for (const [key, value] of Object.entries(original)) assert.equal(read(ledger)[key], value);
});

test('remember 自动补建、保留主会话，缺失或关闭则拒绝且零写入', (t) => {
  const { memoHome, ledger, registry } = fixture(t);
  const remember = (hostSessionId) => rememberSession({ memoHome, taskId, hostSessionId });
  assert.deepEqual(remember('a'), { added: false, ids: [] });
  assert.equal(existsSync(ledger), false);
  writeSessionRegistry(memoHome, scope, original);
  assert.deepEqual(remember('a'), { added: true, ids: ['a'] });
  assert.deepEqual(remember('b'), { added: true, ids: ['a', 'b'] });
  assert.equal(read(ledger).title, original.title);
  assert.equal(read(ledger).hostSessionId, 'a');
  writeSessionRegistry(memoHome, scope, { ...original, status: 'closed' });
  const before = readFileSync(ledger, 'utf8');
  assert.deepEqual(remember('c'), { added: false, ids: ['a', 'b'] });
  assert.equal(readFileSync(ledger, 'utf8'), before);
  rmSync(ledger);
  assert.equal(remember('d').added, false);
  assert.equal(existsSync(ledger), false);
  assert.equal(read(registry).status, 'closed');
});

test('close 复用同一 closedAt 关闭登记文件及账本，不丢宿主信息', async (t) => {
  const { memoHome, registry, ledger, seedLedger } = fixture(t);
  writeSessionRegistry(memoHome, scope, original);
  seedLedger({ taskId, status: 'open', hostSessionId: 'x' });
  const service = await serviceFactory({ memoHome, scope, clock });
  t.after(() => service.close());
  await closeSessionWithPromotion({ service, memoHome, scope, meta: original, closedAt: () => closedAt });
  assert.equal(read(registry).closedAt, closedAt);
  assert.equal(read(ledger).closedAt, closedAt);
  assert.equal(read(ledger).status, 'closed');
  assert.equal(read(ledger).hostSessionId, 'x');
  assert.deepEqual(listOpenTaskIds(memoHome), []);
});

test('任一侧 closed 时 watcher、列表、简报与写入门禁一致', (t) => {
  const { memoHome, seedLedger } = fixture(t);
  for (const status of ['open', 'closed']) {
    writeSessionRegistry(memoHome, scope, { ...original, status });
    seedLedger({ taskId, title: taskId, status: status === 'open' ? 'closed' : 'open' });
    assert.deepEqual(listOpenTaskIds(memoHome), []);
    const [task] = listSessions({ memoHome }).tasks;
    assert.equal(task.status, 'closed');
    assert.equal(task.parentScope, original.parentScope);
    const { meta } = readTaskMeta(memoHome, taskId);
    assert.equal(meta.status, 'closed');
    assert.equal(meta.title, original.title);
    assert.equal(meta.repo, original.repo);
    assert.throws(() => assertSessionOpen(memoHome, scope), { code: 'E_SESSION_CLOSED' });
  }
});

test('open 摘要包含纯账本和纯登记任务，按项目过滤、时间降序、同时间按 id', async (t) => {
  const { listOpenTaskSummaries } = await import('../../src/session/task-meta.js');
  const { memoHome, seedLedger, registry } = fixture(t);
  seedLedger({ ...original, hostSessionId: 'h' });
  for (const id of ['b', 'c', 'z']) {
    writeSessionRegistry(memoHome, 'session:' + id, { ...original, id, parentScope: id === 'z' ? 'repo:z' : original.parentScope });
  }
  mkdirSync(join(memoHome, 'items'));
  writeFileSync(join(memoHome, 'items', itemsFileName(scope)), JSON.stringify({
    id: 'cp', status: 'active', createdAt: closedAt, subject: 'session', predicate: 'checkpoint',
    value: JSON.stringify({ currentState: '已就绪', nextSteps: ['验证'] }),
  }) + '\n');
  const tasks = listOpenTaskSummaries(memoHome, { parentScope: original.parentScope });
  assert.deepEqual(tasks.map((x) => x.id), ['demo', 'b', 'c']);
  assert.deepEqual(tasks[0], {
    id: taskId, scope, title: original.title, parentScope: original.parentScope, repo: original.repo,
    checkpointTrust: 'T2', checkpointTaint: [], checkpointRecordId: 'cp',
    cwd: original.cwd, startedAt, updatedAt: closedAt, currentState: '已就绪', nextSteps: ['验证'], hostSessionIds: ['h'],
  });
  assert.equal(existsSync(registry), false);
});

test('删除任务时把账本一起移到回收站，不能从残留目录复活', (t) => {
  const { memoHome, seedLedger } = fixture(t);
  writeSessionRegistry(memoHome, scope, original);
  seedLedger(original);
  const { movedTo } = removeSession({ memoHome, scope, clock });
  assert.deepEqual(listOpenTaskIds(memoHome), []);
  assert.deepEqual(listSessions({ memoHome }).tasks, []);
  assert.equal(read(join(movedTo, taskId, 'meta.json')).title, original.title);
});

test('两份元数据并存时归档仍保留宿主绑定和原登记信息', async (t) => {
  const { memoHome, seedLedger } = fixture(t);
  writeSessionRegistry(memoHome, scope, { ...original, custom: 42 });
  seedLedger({ ...original, hostSessionId: 'h' });
  const { movedTo } = await archiveTask({ memoHome, taskId, clock });
  assert.equal(read(join(movedTo, 'meta.json')).hostSessionId, 'h');
  assert.equal(read(join(movedTo, 'registry.json')).custom, 42);
});

test('rename / close 遇到坏账本时按登记修复，纯登记旧任务改名仍不新建账本', async (t) => {
  const { memoHome, ledger, seedLedger } = fixture(t);
  writeSessionRegistry(memoHome, scope, original);
  renameSession({ memoHome, scope, title: '先改名' });
  assert.equal(existsSync(dirname(ledger)), false);
  seedLedger([]);
  renameSession({ memoHome, scope, title: '修复标题' });
  assert.equal(read(ledger).title, '修复标题');
  writeFileSync(ledger, '{');
  const service = await serviceFactory({ memoHome, scope, clock });
  t.after(() => service.close());
  await closeSessionWithPromotion({ service, memoHome, scope, meta: original, closedAt: () => closedAt });
  assert.equal(read(ledger).status, 'closed');
  assert.equal(read(ledger).closedAt, closedAt);
});

test('删除后缀为 .json 的任务不能移动同名的另一份登记文件', (t) => {
  const { memoHome, registry } = fixture(t);
  writeSessionRegistry(memoHome, scope, original);
  assert.throws(() => removeSession({ memoHome, scope: scope + '.json', clock }), { code: 'E_NOT_FOUND' });
  assert.deepEqual(read(registry), original);
});

test('缺少时间的任务排在有效日期之后，纯登记任务保留显式 updatedAt', async (t) => {
  const { listOpenTaskSummaries } = await import('../../src/session/task-meta.js');
  const { memoHome } = fixture(t);
  writeSessionRegistry(memoHome, 'session:aaa', { status: 'open' });
  writeSessionRegistry(memoHome, scope, original);
  writeSessionRegistry(memoHome, 'session:zzz', { status: 'open', startedAt, updatedAt: closedAt });
  assert.deepEqual(listOpenTaskSummaries(memoHome).map((x) => x.id), ['zzz', taskId, 'aaa']);
});

test('Web 任务管理和摘要 handler 共用同一份标题、状态和绑定，不依赖 HTTP 监听', async (t) => {
  const { apiTasks, apiTaskRename, apiTaskRemove } = await import('../../src/web/api/write.js');
  const { apiTaskContext, apiTaskBrief } = await import('../../src/web/api/task-ledger.js');
  const { memoHome, seedLedger } = fixture(t);
  const service = { memoHome };
  const query = new URLSearchParams({ task: taskId });
  writeSessionRegistry(memoHome, scope, { ...original, status: 'closed' });
  seedLedger({ title: taskId, hostSessionId: 'h', status: 'open' });
  assert.equal((await apiTaskContext(service, query)).meta.title, original.title);
  assert.equal((await apiTaskBrief(service, query)).task.state, 'closed');
  assert.equal((await apiTaskRename(service, { scope, title: '新名称' })).task.title, '新名称');
  assert.equal((await apiTaskContext(service, query)).meta.hostSessionId, 'h');
  assert.equal(apiTasks(service).tasks[0].status, 'closed');
  await apiTaskRemove(service, { scope });
  assert.deepEqual(apiTasks(service).tasks, []);
});

test('账本单独存活时 status 仍能告知原主库和真实标题，不暴露宿主绑定', async (t) => {
  const { sessionStatus } = await import('../../src/session/lifecycle.js');
  const { memoHome, seedLedger } = fixture(t);
  seedLedger({ ...original, hostSessionId: 'host-only' });
  const result = sessionStatus({ service: { memoHome, scope, _records: new Map() } });
  assert.equal(result.status, 'open');
  assert.equal(result.meta.parentScope, original.parentScope);
  assert.equal(result.meta.title, original.title);
  assert.equal(result.meta.hostSessionId, undefined);
});

test('asOf 在两次 checkpoint 之间还原旧版本，生效边界包含替换与删除', async (t) => {
  const { readLatestSessionCheckpoint } = await import('../../src/session/task-meta.js');
  const { memoHome } = fixture(t);
  const end = '2026-12-03T00:00:00.000Z';
  const cp = { id: 'one', createdAt: startedAt, subject: 'session', predicate: 'checkpoint',
    status: 'active', value: { currentState: '第一次' } };
  const next = { ...cp, id: 'two', createdAt: closedAt, value: { currentState: '第二次' } };
  mkdirSync(join(memoHome, 'items'));
  const rows = [cp, next, { ...cp, status: 'superseded', validTo: closedAt },
    { ...next, status: 'tombstoned', validTo: end },
    { ...cp, id: 'deleted', createdAt: undefined, validFrom: startedAt },
    { id: 'deleted', status: 'tombstoned', createdAt: startedAt }];
  writeFileSync(join(memoHome, 'items', itemsFileName(scope)), rows.map(x => JSON.stringify(x)).join('\n') + '\n');
  const at = (asOfMs) => readLatestSessionCheckpoint(memoHome, taskId, { asOfMs }).checkpoint?.currentState;
  assert.equal(at(Date.parse(startedAt) + 1), '第一次');
  assert.equal(at(Date.parse(closedAt)), '第二次');
  assert.equal(at(Date.parse(end)), undefined);
  assert.equal(at(null), undefined);
});

test('摘要 updatedAt 比较有效时间的最大值，忽略无效时间', async (t) => {
  const { listTaskSummaries } = await import('../../src/session/task-meta.js');
  const { memoHome, seedLedger } = fixture(t);
  const updatedAt = '2026-12-05T00:00:00.000Z';
  seedLedger({ ...original, closedAt, updatedAt });
  const latest = () => listTaskSummaries(memoHome, { status: 'all' }).tasks[0].updatedAt;
  assert.equal(latest(), updatedAt);
  seedLedger({ ...original, closedAt: 'bad', updatedAt: 'bad' });
  assert.equal(latest(), startedAt);
});

test('asOf 支持仅带 validFrom 的历史行，忽略同 id 的未来修订', async (t) => {
  const { readLatestSessionCheckpoint } = await import('../../src/session/task-meta.js');
  const { memoHome } = fixture(t);
  mkdirSync(join(memoHome, 'items'));
  const cp = { id: 'entry', subject: 'session', predicate: 'checkpoint', status: 'active',
    validFrom: startedAt, value: { currentState: '旧内容' } };
  const rows = [cp, { ...cp, validFrom: closedAt, value: { currentState: '新内容' } }];
  writeFileSync(join(memoHome, 'items', itemsFileName(scope)), rows.map(x => JSON.stringify(x)).join('\n') + '\n');
  const { checkpoint } = readLatestSessionCheckpoint(memoHome, taskId, { asOfMs: Date.parse(startedAt) });
  assert.equal(checkpoint.currentState, '旧内容');
  assert.equal(checkpoint.recordedAt, startedAt);
});
