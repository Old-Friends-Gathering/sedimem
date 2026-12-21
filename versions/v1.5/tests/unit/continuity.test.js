import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { createClock } from '../../src/core/clock.js';
import { postToolAutoCapture, startAutoCaptureWatcher } from '../../src/session/auto-capture.js';
import { readBoundSessionIds, readSegments } from '../../src/session/ledger.js';
import { writeSessionRegistry } from '../../src/session/lifecycle.js';
import { cwdToSessionSlug } from '../../src/session/transcript.js';
import { cwdToClaudeSlug } from '../../src/session/transcript-claude.js';
import { SID, SID_OLD, stepPayload, createStepsDb, createSummariesDb } from '../support/agy-fixture.js';

const now = new Date(2026, 10, 19, 12).getTime();
const clock = createClock({ now });
const scope = 'repo:test';
const task = { id: 'demo', repo: '/work/demo', cwd: '/wrong', parentScope: scope, status: 'open' };
const codexId = '33333333-3333-4333-8333-333333333333';
const claudeId = '44444444-4444-4444-8444-444444444444';
const load = () => import('../../src/session/continuity.js');

function fixture(t) {
  const memoHome = mkdtempSync(join(tmpdir(), 'memo-route-'));
  t.after(() => rmSync(memoHome, { recursive: true, force: true }));
  const roots = {
    sessionsRoot: join(memoHome, 'dsh'), codexRoot: join(memoHome, 'codex'),
    claudeRoot: join(memoHome, 'claude'), agyRoot: join(memoHome, 'agy'),
    agySummariesDb: join(memoHome, 'summaries.db'),
  };
  const register = (id, patch) => writeSessionRegistry(memoHome, 'session:' + id, { ...task, id, ...patch });
  const stamp = (file, delta) => {
    const date = new Date(now + delta);
    utimesSync(file, date, date);
    return file;
  };
  const put = (file, delta, body = 'x') => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, body);
    return stamp(file, delta);
  };
  const codex = (id = codexId, delta = -1000, cwd = task.repo) => put(
    join(roots.codexRoot, '2026', '11', '19', 'rollout-' + id + '.jsonl'), delta, [
      { type: 'session_meta', payload: { cwd, id } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '继续核对' }] } },
    ].map(x => JSON.stringify(x)).join('\n') + '\n');
  const dsh = (id, delta) => put(join(roots.sessionsRoot, cwdToSessionSlug(task.repo), id, 'session.v4.jsonl.zstd'), delta);
  return { memoHome, roots, register, stamp, put, codex, dsh };
}

test('start 结果、显式 session 优先，主库只在有精确 id 且唯一时自动挂载', async (t) => {
  const { resolveAutoAttachTask } = await load();
  const { memoHome, register } = fixture(t);
  const resolve = (extra) => resolveAutoAttachTask({ memoHome, scope, sessionId: 'host', ...extra });
  const expected = { taskId: 'demo', autoAttached: false };
  assert.deepEqual(resolve({ toolName: 'memory_session_start', result: { scope: 'session:demo' }, scope: 'session:other' }), expected);
  assert.deepEqual(resolve({ scope: 'session:demo', sessionId: null }), expected);
  assert.equal(resolve(), null);
  register('demo');
  register('elsewhere', { parentScope: 'dir:other' });
  assert.deepEqual(resolve(), { ...expected, autoAttached: true });
  assert.deepEqual(resolve({ scope: 'dir:other' }), { taskId: 'elsewhere', autoAttached: true });
  for (const sessionId of [null, '', '  ', 10]) assert.equal(resolve({ sessionId }), null);
  assert.equal(resolve({ scope: 'global' }), null);
  register('other', { hostSessionIds: ['old'] });
  assert.equal(resolve(), null);
  assert.deepEqual(resolve({ sessionId: 'old' }), { taskId: 'other', autoAttached: false });
  register('other', { status: 'closed', hostSessionIds: ['old'] });
  assert.equal(resolve({ sessionId: 'old' }), null);
});

test('四宿主按 mtime 排序，跳过更近的 agy 系统子代理、其它项目和已绑定会话', async (t) => {
  const { discoverUnboundRepoSession } = await load();
  const { roots, stamp, put, codex, dsh } = fixture(t);
  const allBoundIds = new Set();
  const find = () => discoverUnboundRepoSession({ task, allBoundIds, now, ...roots });
  assert.equal(find(), null);
  dsh('dsh-user', -4000);
  put(join(roots.claudeRoot, cwdToClaudeSlug(task.repo), claudeId + '.jsonl'), -3000);
  codex(codexId, -2000);
  codex('unrelated', 0, '/unrelated');
  mkdirSync(roots.agyRoot);
  createSummariesDb(roots.agySummariesDb, [SID, SID_OLD].map(id => ({
    id, time: new Date(now).toISOString(), uris: JSON.stringify(['file://' + task.repo]),
  })));
  for (const id of [SID, SID_OLD]) {
    const file = join(roots.agyRoot, id + '.db');
    createStepsDb(file, [
      { stepType: 14, payload: stepPayload({ type: 14, text: '输入', source: id === SID ? 5 : 4 }) },
      { stepType: 15, payload: stepPayload({ type: 15, text: '输出' }) },
    ]);
    stamp(file, id === SID ? 0 : -1000);
  }
  for (const [kind, id] of [['agy', SID_OLD], ['codex', codexId], ['claude', claudeId], ['dsh', 'dsh-user']]) {
    const hit = find();
    assert.equal(hit.kind, kind);
    assert.equal(hit.sessionId, id);
    assert.equal(hit.probe.sessionId, id);
    assert.ok(hit.probe.size > 0);
    allBoundIds.add(id);
  }
  assert.equal(find(), null);
});

test('同宿主已绑定、过期和远未来候选不能遮挡窗口内旧会话，部分注入只查指定根', async (t) => {
  const { discoverUnboundRepoSession } = await load();
  const { roots, dsh, codex } = fixture(t);
  const find = (root) => discoverUnboundRepoSession({ task, now, maxAgeMs: 2000, allBoundIds: new Set(['bound']), ...root });
  dsh('old', -3000);
  dsh('future', 3601000);
  dsh('bound', 0);
  dsh('valid', -2000);
  assert.equal(find({ sessionsRoot: roots.sessionsRoot }).sessionId, 'valid');
  codex('bound', 0);
  codex(codexId, -1000);
  assert.equal(find({ codexRoot: roots.codexRoot }).sessionId, codexId);
  assert.equal(find({ claudeRoot: roots.claudeRoot }), null);
});

for (const toolName of ['memory_session_start', 'memory_search']) {
  test(toolName + ' 从主库绑定、捕获真实 Codex 转录，并将 LLM 结果交给写回调', async (t) => {
    const { memoHome, roots, register, codex } = fixture(t);
    register('demo');
    codex();
    const writes = [];
    const result = await postToolAutoCapture({
      toolName, state: { scope, sessionId: codexId }, result: toolName.endsWith('start') ? { scope: 'session:demo' } : {},
      writeSessionRecord: (v) => { writes.push(v); return { action: 'created' }; },
      overrides: { memoHome, ...roots, now, env: {}, ancestry: [], policy: { session: { ledger: { llmMode: 'llm' } } },
        llmPort: { ready: true, complete: async () => JSON.stringify({ decisions: ['按主库索引查找'] }) } },
    });
    assert.equal(result?.created, 1);
    assert.deepEqual(readBoundSessionIds(memoHome, task.id), [codexId]);
    assert.equal(readSegments({ memoHome, taskId: task.id }).segments[0].source.sessionId, codexId);
    assert.equal(writes[0].scope, 'session:demo');
  });
}

test('无精确 id 时主库不猜，start 按任务 repo 一次性捕获且不登记', async (t) => {
  const { memoHome, register, roots, codex } = fixture(t);
  register('demo');
  codex();
  const args = { state: { scope }, overrides: { memoHome, ...roots, now, env: {}, ancestry: [], policy: {} } };
  assert.equal(await postToolAutoCapture({ ...args, toolName: 'memory_search' }), null);
  const r = await postToolAutoCapture({ ...args, toolName: 'memory_session_start', result: { scope: 'session:demo' } });
  assert.equal(r?.created, 1);
  assert.deepEqual(readBoundSessionIds(memoHome, task.id), []);
});

async function tick(f, options = {}) {
  const calls = [];
  const watcher = startAutoCaptureWatcher({
    memoHome: f.memoHome, roots: f.roots, clock, maybeImpl: async args => { calls.push(args); }, ...options,
  });
  try { await setImmediate(); } finally { watcher.stop(); }
  return calls;
}

test('watcher 续捕已绑定会话，再按 repo 发现新会话并立即捕获，跳过 closed 绑定', async (t) => {
  const f = fixture(t);
  f.register('demo', { hostSessionId: 'bound', hostSessionIds: ['bound'] });
  f.register('closed', { status: 'closed', hostSessionIds: ['closed-id'] });
  f.dsh('closed-id', 0);
  const file = f.codex();
  const writeSessionRecord = () => {};
  const calls = await tick(f, { writeSessionRecord });
  assert.deepEqual(calls.map(c => c.sessionId), ['bound', codexId]);
  assert.ok(calls.every(c => c.cwd === task.repo && c.writeSessionRecord === writeSessionRecord));
  assert.equal(calls[1].sourceKind, 'codex');
  assert.equal(calls[1].codexFile, file);
  assert.deepEqual(readBoundSessionIds(f.memoHome, task.id), ['bound', codexId]);
});

test('watcher 多 open、关闭发现、超出策略窗口时不猜，无 cwd 的旧任务仍检查一次', async (t) => {
  const f = fixture(t);
  f.register('demo');
  f.codex();
  assert.deepEqual(await tick(f, { discover: false }), []);
  assert.deepEqual(await tick(f, { policy: { session: { ledger: { autoCapture: { discoveryMaxAgeMs: 100 } } } } }), []);
  f.register('other');
  f.register('legacy', { repo: null, cwd: null, parentScope: null });
  assert.deepEqual((await tick(f)).map(c => [c.taskId, c.sessionId]), [['legacy', undefined]]);
  assert.deepEqual(readBoundSessionIds(f.memoHome, task.id), []);
});

test('Codex 文件名与元数据矛盾时不登记，已绑定短 id 不按子串捕获别的转录', async (t) => {
  const { discoverUnboundRepoSession } = await load();
  const { resolveSessionSource } = await import('../../src/session/auto-capture.js');
  const f = fixture(t);
  const file = f.codex();
  writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id: 'closed', cwd: task.repo } }) + '\n');
  f.stamp(file, 0);
  assert.equal(discoverUnboundRepoSession({ task, allBoundIds: new Set(['closed']), now, ...f.roots }), null);
  assert.equal(resolveSessionSource({ sessionId: '33333', ...f.roots }), null);
});

test('自动捕获关闭时主库不自动登记', async (t) => {
  const f = fixture(t);
  f.register('demo');
  f.codex();
  writeFileSync(join(f.memoHome, 'autocapture.off'), '');
  await postToolAutoCapture({ toolName: 'memory_search', state: { scope, sessionId: codexId },
    overrides: { memoHome: f.memoHome, ...f.roots, env: {}, ancestry: [] } });
  assert.deepEqual(readBoundSessionIds(f.memoHome, task.id), []);
});

test('升级后 agy 旧基线含工具输出时重新校准，后续正文过阈值仍会捕获', async (t) => {
  const { maybeAutoCapture, readAutoCaptureState } = await import('../../src/session/auto-capture.js');
  const f = fixture(t);
  f.register('demo');
  const dir = join(f.memoHome, 'sessions', task.id);
  mkdirSync(dir);
  writeFileSync(join(dir, 'meta.json'), JSON.stringify(task));
  writeFileSync(join(dir, 'autocapture.json'), JSON.stringify({ sessionId: SID, size: 500_000, mtimeMs: now - 2000 }));
  const check = size => maybeAutoCapture({
    memoHome: f.memoHome, taskId: task.id, sessionId: SID, sourceKind: 'agy', ...f.roots, clock,
    probe: { size, mtimeMs: now, sessionId: SID }, policy: {}, captureTaskImpl: async () => ({ created: 1 }),
  });
  assert.equal((await check(500)).ran, false);
  assert.equal(readAutoCaptureState(f.memoHome, task.id, SID).size, 500);
  assert.equal((await check(140_000)).reason, 'threshold-reached');
});

test('watcher 等待已绑定捕获期间出现新绑定或第二个任务，不按过期快照登记', async (t) => {
  for (const patch of [{}, { parentScope: 'repo:other', repo: '/elsewhere', hostSessionIds: [codexId] }]) {
    const f = fixture(t);
    f.register('demo', { hostSessionIds: ['bound'] });
    f.codex();
    const seen = [];
    await tick(f, { maybeImpl: async ({ sessionId }) => {
      seen.push(sessionId);
      f.register('later', patch);
    } });
    assert.deepEqual(seen, ['bound']);
    assert.deepEqual(readBoundSessionIds(f.memoHome, task.id), ['bound']);
  }
});
