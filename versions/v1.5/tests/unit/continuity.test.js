import { zstdCompressSync } from 'node:zlib';
import { existsSync, linkSync, readFileSync, realpathSync, statSync, symlinkSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { createClock } from '../../src/core/clock.js';
import { postToolAutoCapture, startAutoCaptureWatcher } from '../../src/session/auto-capture.js';
import { bindSession, readBoundSessionIds, readSegments } from '../../src/session/ledger.js';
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
  const dsh = (id, delta, cwd = task.repo, text = '用户内容') => put(
    join(roots.sessionsRoot, cwdToSessionSlug(task.repo), id, 'session.v4.jsonl.zstd'), delta,
    zstdCompressSync(JSON.stringify({ type: 'user/message', cwd, data: { content: [{ type: 'text', text }] } }) + '\n'));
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
  put(join(roots.claudeRoot, cwdToClaudeSlug(task.repo), claudeId + '.jsonl'), -3000,
    JSON.stringify({ type: 'user', cwd: task.repo, message: { role: 'user', content: '用户内容' } }));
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
  try { await watcher.initialScan; } finally { watcher.stop(); }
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

test('watcher 多 open、关闭发现、超出策略窗口时不猜，M4 无 cwd 的旧任务不捕获', async (t) => {
  const f = fixture(t);
  f.register('demo');
  f.codex();
  assert.deepEqual(await tick(f, { discover: false }), []);
  assert.deepEqual(await tick(f, { policy: { session: { ledger: { autoCapture: { discoveryMaxAgeMs: 100 } } } } }), []);
  f.register('other');
  f.register('legacy', { repo: null, cwd: null, parentScope: null });
  assert.deepEqual((await tick(f)).map(c => [c.taskId, c.sessionId]), []);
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
  writeFileSync(join(dir, 'autocapture.json'), JSON.stringify({ sessionId: SID, size: 500_000, lastSuccessAt: now - 100_000, mtimeMs: now - 2000 }));
  const check = size => maybeAutoCapture({
    memoHome: f.memoHome, taskId: task.id, sessionId: SID, sourceKind: 'agy', ...f.roots, clock,
    probe: { size, mtimeMs: now, sessionId: SID }, policy: {}, captureTaskImpl: async () => ({ created: 1 }),
  });
  assert.equal((await check(100_000)).ran, false);
  const baseline = readAutoCaptureState(f.memoHome, task.id, SID);
  assert.equal(baseline.size, 0);
  assert.equal(baseline.metricVersion, 2);
  assert.equal(baseline.lastSuccessAt, now - 100_000);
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

test('B2 显式查询、start、cwd 兜底与强制收官均拒绝跨任务', async t => {
  const { resolveAutoAttachTask } = await load();
  const { maybeAutoCapture } = await import('../../src/session/auto-capture.js');
  const f = fixture(t);
  f.register('demo');
  f.register('old', { status: 'closed', hostSessionIds: [codexId] });
  f.codex();
  const args = { memoHome: f.memoHome, sessionId: codexId, scope: 'session:demo' };
  assert.equal(resolveAutoAttachTask(args), null);
  assert.equal(resolveAutoAttachTask({ ...args, scope, toolName: 'memory_session_start', result: { scope: args.scope } }), null);
  const blocked = { ran: false, reason: 'session-owned-by-other-task', created: 0 };
  assert.deepEqual(await maybeAutoCapture({ ...args, taskId: task.id, ...f.roots, force: true, captureOnClose: true }), blocked);
  const opts = { toolName: 'memory_session_brief', args: { task: 'demo' }, state: { scope },
    overrides: { memoHome: f.memoHome, ...f.roots, now, env: {}, ancestry: [] } };
  assert.deepEqual(await postToolAutoCapture(opts), blocked);
  await postToolAutoCapture({ ...opts, state: { scope, sessionId: codexId } });
  assert.deepEqual(readBoundSessionIds(f.memoHome, task.id), []);
  assert.equal(readSegments({ memoHome: f.memoHome, taskId: task.id }).segments.length, 0);
});

for (const action of ['closing', 'closed', 'removed', 'timeout']) test('M2 LLM 返回前任务变化 ' + action, async t => {
  const f = fixture(t);
  f.register('demo');
  f.codex();
  const dir = join(f.memoHome, 'sessions', task.id);
  let resume;
  const writes = [];
  const result = await postToolAutoCapture({
    toolName: 'memory_search', state: { scope, sessionId: codexId },
    writeSessionRecord: ({ record }) => { writes.push(record); return { action: 'created' }; },
    overrides: { ...f.roots, memoHome: f.memoHome, now, env: {}, ancestry: [], timeoutMs: 20,
      policy: { session: { ledger: { llmMode: 'llm' } } },
      llmPort: { complete: async () => {
        if (action === 'closed' || action === 'closing') f.register('demo', { status: action });
        if (action === 'removed') {
          rmSync(dir, { recursive: true });
          rmSync(dir + '.json');
        }
        if (action === 'timeout') await new Promise(resolve => { resume = resolve; setTimeout(resolve, 90); });
        return JSON.stringify({ summary: '迟到内容', decisions: ['迟到决策'] });
      } },
    },
  });
  resume?.();
  await setImmediate();
  assert.equal(result.ran, false);
  if (action === 'timeout') assert.equal(result.reason, 'timeout');
  assert.deepEqual(writes, []);
  assert.equal(existsSync(join(dir, 'segments.jsonl')), false);
  if (action === 'removed') assert.equal(existsSync(dir), false);
});

test('M2 watcher 每次绑定捕获前重新检查任务', async t => {
  const f = fixture(t);
  f.register('demo', { hostSessionIds: ['one', 'two'] });
  const seen = [];
  await tick(f, { maybeImpl: async ({ sessionId }) => {
    seen.push(sessionId);
    f.register('demo', { status: 'closed' });
  } });
  assert.deepEqual(seen, ['one']);
});

test('M3 Claude / DSH 排除空轮和 slug 碰撞，Codex 排除纯元数据', async t => {
  const f = fixture(t);
  const { discoverUnboundRepoSession } = await load();
  const find = () => discoverUnboundRepoSession({ ...f.roots, task, now });
  const claude = (cwd, content) => f.put(join(f.roots.claudeRoot, cwdToClaudeSlug(task.repo), claudeId + '.jsonl'), 0,
    JSON.stringify({ type: 'user', cwd, message: { role: 'user', content } }));
  claude(task.repo, ' ');
  f.dsh('empty', -1, task.repo, '');
  assert.equal(find(), null);
  claude('/work-demo', '其他项目');
  f.dsh('other', -2, '/work-demo');
  assert.equal(find(), null);
  const file = f.codex();
  f.put(file, 0, JSON.stringify({ type: 'session_meta', payload: { cwd: task.repo, id: codexId } }));
  assert.equal(find(), null);
});

test('M3 符号链接与编码叠加，agy 略过首个坏步，Codex 比对真实路径', async t => {
  const f = fixture(t);
  const { discoverUnboundRepoSession } = await load();
  const repo = join(f.memoHome, 'test #');
  const alias = join(f.memoHome, 'alias #');
  mkdirSync(repo);
  symlinkSync(repo, alias);
  const find = () => discoverUnboundRepoSession({ ...f.roots, task: { ...task, repo }, now });
  f.codex(codexId, -1000, alias);
  assert.equal(find()?.kind, 'codex');
  mkdirSync(f.roots.agyRoot);
  createSummariesDb(f.roots.agySummariesDb, [{ id: SID, time: new Date(now).toISOString(),
    uris: JSON.stringify(['file://' + encodeURI(alias).replaceAll('#', '%23')]) }]);
  const file = join(f.roots.agyRoot, SID + '.db');
  createStepsDb(file, [{ stepType: 14, payload: Buffer.from([255]) },
    { stepType: 14, payload: stepPayload({ type: 14, text: '有效', source: 4 }) }]);
  f.stamp(file, 0);
  assert.equal(find()?.kind, 'agy');
});

test('M8 agy 失败不当作零，首次失败重试，旧大基线不能吞掉已过阈值正文', async t => {
  const { probeAgyConversation, decideAutoCapture, maybeAutoCapture, readAutoCaptureState } =
    await import('../../src/session/auto-capture.js');
  const f = fixture(t);
  f.register('demo');
  const bad = f.put(join(f.roots.agyRoot, SID + '.db'), 0);
  assert.equal(probeAgyConversation({ file: bad }), null);
  const args = { memoHome: f.memoHome, taskId: task.id, sessionId: SID, sourceKind: 'agy', ...f.roots, clock,
    requireLedger: false, probe: { size: 500, mtimeMs: now, sessionId: SID, kind: 'agy' } };
  const failed = await maybeAutoCapture({ ...args, captureTaskImpl: async () => { throw new Error('读取失败'); } });
  assert.equal(failed.reason, 'error');
  const retry = await maybeAutoCapture({ ...args, captureTaskImpl: async () => ({ created: 1 }) });
  assert.equal(retry.reason, 'first-run');
  assert.equal(readAutoCaptureState(f.memoHome, task.id, SID).metricVersion, 2);
  const state = { lastSuccessAt: now - 100000, size: 500000 };
  assert.equal(decideAutoCapture({ ...args, state, probe: { ...args.probe, size: 140000 } }).ok, true);
  assert.equal(decideAutoCapture({ ...args, state: { ...state, size: 0 }, probe: { ...args.probe, size: 140000 } }).ok, true);
});

test('M8 旧全表基线迁到真实零字节，下一次增长从零开始', async t => {
  const { maybeAutoCapture, readAutoCaptureState } = await import('../../src/session/auto-capture.js');
  const f = fixture(t);
  f.register('demo');
  const dir = join(f.memoHome, 'sessions', task.id);
  mkdirSync(dir);
  writeFileSync(join(dir, 'meta.json'), JSON.stringify(task));
  writeFileSync(join(dir, 'autocapture.json'), JSON.stringify({ sessionId: SID, size: 500000, lastSuccessAt: now - 100000 }));
  const check = size => maybeAutoCapture({
    ...f.roots, memoHome: f.memoHome, taskId: task.id, sessionId: SID, sourceKind: 'agy', clock,
    probe: { size, mtimeMs: now, sessionId: SID }, captureTaskImpl: async () => ({ created: 1 }),
  });
  assert.equal((await check(0)).ran, false);
  const baseline = readAutoCaptureState(f.memoHome, task.id, SID);
  assert.equal(baseline.metricVersion, 2);
  assert.equal(baseline.size, 0);
  assert.equal((await check(140000)).reason, 'threshold-reached');
});

test('B2 首次收官竞争同一转录只允许一个任务执行，无段也保留归属', async t => {
  const { maybeAutoCapture } = await import('../../src/session/auto-capture.js');
  const f = fixture(t);
  f.register('demo');
  f.register('other');
  f.codex();
  const calls = [];
  const run = taskId => maybeAutoCapture({ ...f.roots, memoHome: f.memoHome, taskId, clock,
    sessionId: codexId, force: true, captureOnClose: true,
    captureTaskImpl: async () => { calls.push(taskId); await setImmediate(); return { created: 0 }; } });
  const results = await Promise.all(['demo', 'other'].map(run));
  assert.equal(calls.length, 1);
  assert.equal(results.filter(r => r.reason === 'session-owned-by-other-task').length, 1);
  assert.equal((await run(calls[0] === 'other' ? 'demo' : 'other')).reason, 'session-owned-by-other-task');
});

test('B2 一次性 cwd 捕获排他，兼容仅有旧段来源、路径或基线的任务目录', async t => {
  const f = fixture(t);
  f.register('demo');
  f.register('other');
  const file = f.codex();
  const run = task => postToolAutoCapture({ toolName: 'memory_session_brief', args: { task }, state: { scope },
    overrides: { memoHome: f.memoHome, ...f.roots, now, env: {}, ancestry: [], requireLedger: false } });
  assert.equal((await run('demo')).created, 1);
  assert.equal((await run('other')).reason, 'session-owned-by-other-task');
  const dir = join(f.memoHome, 'sessions', 'demo');
  rmSync(dir + '.json');
  rmSync(dir, { recursive: true });
  mkdirSync(dir);
  const { isSessionOwnedByOtherTask } = await load();
  for (const patch of [{ source: { sessionId: codexId } }, { anchor: { path: file } }]) {
    writeFileSync(join(dir, 'segments.jsonl'), JSON.stringify({ fromSeq: 1, toSeq: 2, ...patch }) + '\n');
    assert.equal(isSessionOwnedByOtherTask(f.memoHome, 'other', codexId), true);
  }
  rmSync(join(dir, 'segments.jsonl'));
  for (const state of [{ sessionId: codexId }, { source: { sessionId: codexId } }, { anchor: { path: file } }, { sessions: { [codexId]: { size: 1 } } }]) {
    writeFileSync(join(dir, 'autocapture.json'), JSON.stringify(state));
    assert.equal(isSessionOwnedByOtherTask(f.memoHome, 'other', codexId), true);
  }
});

test('M2 watcher 等待时同名任务重建，旧扫描不得登记', async t => {
  const f = fixture(t);
  f.register('demo', { startedAt: '2026-01-01', hostSessionIds: ['old'] });
  f.codex();
  const seen = [];
  await tick(f, { maybeImpl: async ({ sessionId }) => {
    seen.push(sessionId);
    if (sessionId === 'old') f.register('demo', { startedAt: '2026-02-01' });
  } });
  assert.deepEqual(seen, ['old']);
  assert.deepEqual(readBoundSessionIds(f.memoHome, 'demo'), []);
});

test('M3 DSH 缺 cwd 不允许凭 slug 认领，未解析路径保持大小写', async t => {
  const f = fixture(t);
  const { discoverUnboundRepoSession } = await load();
  const { normPath } = await import('../../src/session/transcript.js');
  f.dsh('collision', 0, null);
  assert.equal(discoverUnboundRepoSession({ ...f.roots, task, now }), null);
  assert.notEqual(normPath(join(f.memoHome, 'Missing')), normPath(join(f.memoHome, 'missing')));
  const upper = join(f.memoHome, 'Project');
  const lower = join(f.memoHome, 'project');
  mkdirSync(upper);
  const same = existsSync(lower);
  if (!same) mkdirSync(lower);
  assert.equal(normPath(upper) === normPath(lower), same);
});

test('M3 agy 自动兜底排除系统子代理，显式关闭 requireUser 才可返回', async t => {
  const f = fixture(t);
  const { findLatestAgyConversation, agyWorkspaceFiles } = await import('../../src/session/transcript-agy.js');
  const { resolveSessionSource } = await import('../../src/session/auto-capture.js');
  const opts = { conversationsRoot: f.roots.agyRoot, summariesDb: f.roots.agySummariesDb, cwd: task.repo, now };
  mkdirSync(opts.conversationsRoot);
  createSummariesDb(opts.summariesDb, [{ id: SID, time: new Date(now).toISOString(), uris: 'file://' + task.repo }]);
  const file = join(opts.conversationsRoot, SID + '.db');
  createStepsDb(file, [{ stepType: 14, payload: stepPayload({ type: 14, text: '系统任务', source: 5 }) }]);
  assert.equal(resolveSessionSource({ ...f.roots, cwd: task.repo, now }), null);
  assert.equal(findLatestAgyConversation(opts), null);
  assert.deepEqual(agyWorkspaceFiles({ ...opts, requireUser: true }), []);
  assert.equal(findLatestAgyConversation({ ...opts, requireUser: false }), file);
});

test('M4 MCP 无项目依据的旧任务不使用进程 cwd', async t => {
  const f = fixture(t);
  f.register('demo', { repo: null, cwd: null });
  f.codex(codexId, 0, process.env.MEMO_CAPTURE_CWD || process.cwd());
  const result = await postToolAutoCapture({ toolName: 'memory_session_start', state: { scope },
    result: { scope: 'session:demo' }, overrides: { memoHome: f.memoHome, ...f.roots, now, env: {}, ancestry: [] } });
  assert.equal(result, null);
  assert.equal(readSegments({ memoHome: f.memoHome, taskId: 'demo' }).segments.length, 0);
});

test('B2 未落段的旧转录不可用不同显式 id 借同一文件绕过排他检查', async t => {
  const { maybeAutoCapture } = await import('../../src/session/auto-capture.js');
  const f = fixture(t);
  f.register('demo');
  f.register('other');
  const codexFile = f.codex();
  const calls = [];
  const run = (taskId, sessionId) => maybeAutoCapture({
    memoHome: f.memoHome, taskId, sessionId, sourceKind: 'codex', codexFile, ...f.roots, clock, force: true,
    captureTaskImpl: async () => { calls.push(taskId); return { created: 0 }; },
  });
  assert.equal((await run('demo', 'alias')).ran, false);
  assert.equal((await run('other', codexId)).ran, true);
  assert.deepEqual(calls, ['other']);
});

for (const alias of ['大小写', '软链', '硬链', '仅绑定']) test('R3 B2 转录别名排他 ' + alias, async t => {
  const { maybeAutoCapture } = await import('../../src/session/auto-capture.js');
  const f = fixture(t);
  const { memoHome } = f;
  f.register('demo');
  f.register('other');
  const file = f.put(join(memoHome, 'a.jsonl'), 0, JSON.stringify({
    type: 'user', cwd: task.repo, message: { role: 'user', content: '执行检查' },
  }) + '\n');
  const id = ['大小写', '仅绑定'].includes(alias) ? 'A' : 'link';
  const second = join(memoHome, id + '.jsonl');
  // 大小写敏感卷上用软链模拟同一文件的另一种拼写。
  if (!existsSync(second)) (alias === '硬链' ? linkSync : symlinkSync)(file, second);
  const run = (taskId, sessionId, claudeFile) => maybeAutoCapture({
    ...f.roots, memoHome, taskId, sessionId, sourceKind: 'claude', claudeFile, clock, force: true,
  });
  if (alias === '仅绑定') bindSession({ memoHome, taskId: 'demo', hostSessionId: 'a' });
  else assert.equal((await run('demo', 'a', file)).created, 1);
  const result = await run('other', id, second);
  assert.equal(result.reason, 'session-owned-by-other-task');
  assert.equal(result.created, 0);
  assert.deepEqual(readSegments({ memoHome, taskId: 'other' }).segments, []);
});

test('R3 B2 硬链并发首捕未落段也只能登记一次', async t => {
  const { maybeAutoCapture } = await import('../../src/session/auto-capture.js');
  const f = fixture(t);
  const file = f.put(join(f.memoHome, 'one.jsonl'), 0);
  linkSync(file, join(f.memoHome, 'two.jsonl'));
  const calls = [];
  for (const id of ['one', 'two']) f.register(id);
  const results = await Promise.all(['one', 'two'].map(id => maybeAutoCapture({
    ...f.roots, memoHome: f.memoHome, taskId: id, sessionId: id, sourceKind: 'claude', force: true,
    claudeFile: join(f.memoHome, id + '.jsonl'),
    captureTaskImpl: async () => { calls.push(id); await setImmediate(); return { created: 0 }; },
  })));
  assert.equal(calls.length, 1);
  assert.equal(results.find(r => !r.ran)?.reason, 'session-owned-by-other-task');
});

test('R3 B2 挂车和 watcher 登记前核对旧段的 DSH 硬链', async t => {
  const f = fixture(t);
  f.register('demo');
  const file = f.dsh('alias', 0);
  const old = join(f.memoHome, 'old-source');
  linkSync(file, old);
  f.put(join(f.memoHome, 'sessions', 'old', 'segments.jsonl'), 0,
    JSON.stringify({ fromSeq: 1, toSeq: 2, source: { path: old } }) + '\n');
  const result = await postToolAutoCapture({
    toolName: 'memory_session_brief', state: { scope: 'session:demo', sessionId: 'alias' },
    overrides: { ...f.roots, memoHome: f.memoHome, now, env: {}, ancestry: [] },
  });
  assert.equal(result, null);
  assert.deepEqual(readBoundSessionIds(f.memoHome, 'demo'), []);
  assert.deepEqual(await tick(f), []);
  assert.deepEqual(readBoundSessionIds(f.memoHome, 'demo'), []);
});

for (const mode of ['同目录 claudeRoot', '仅 claudeFile', '跨项目 claudeRoot', '绑定后删除原名']) {
  test('R4 B2 仅绑定拒绝异名硬链接 ' + mode, async t => {
    const { maybeAutoCapture } = await import('../../src/session/auto-capture.js');
    const { memoHome, register, roots: { claudeRoot }, put } = fixture(t);
    register('first');
    register('second');
    const file = put(join(claudeRoot, 'proj1', 'a.jsonl'), 0, JSON.stringify({
      type: 'user', cwd: task.repo, message: { role: 'user', content: '检查硬链接' },
    }) + '\n');
    const claudeFile = join(claudeRoot, mode.startsWith('跨项目') ? 'proj2' : 'proj1', 'b.jsonl');
    mkdirSync(dirname(claudeFile), { recursive: true });
    linkSync(file, claudeFile);
    const remove = mode === '绑定后删除原名';
    bindSession({ memoHome, taskId: 'first', hostSessionId: 'a', ...(remove ? { file } : {}) });
    if (remove) rmSync(file);
    for (const name of ['autocapture.json', 'segments.jsonl']) {
      assert.equal(existsSync(join(memoHome, 'sessions', 'first', name)), false);
    }
    const result = await maybeAutoCapture({
      memoHome, taskId: 'second', sessionId: 'b', sourceKind: 'claude', clock, force: true,
      ...(mode.includes('claudeRoot') ? { claudeRoot } : { claudeFile }),
    });
    assert.deepEqual(result, { ran: false, reason: 'session-owned-by-other-task', created: 0 });
    assert.equal(existsSync(join(memoHome, 'sessions', 'second', 'autocapture.json')), false);
  });
}

test('R5 CLI bind 持久化 inode，删除原名后仍拒绝其它任务强制捕获硬链接', async t => {
  const { sessionCli } = await import('../../src/cli/session.js');
  const { maybeAutoCapture } = await import('../../src/session/auto-capture.js');
  const { isSessionOwnedByOtherTask } = await load();
  const { memoHome, register, put } = fixture(t);
  for (const key of ['HOME', 'CLAUDE_CONFIG_DIR']) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = memoHome;
  }
  register('first');
  register('second');
  const claudeRoot = join(memoHome, 'projects');
  const aFile = put(join(claudeRoot, 'proj', 'a.jsonl'), 0, JSON.stringify({
    type: 'user', cwd: task.repo, message: { role: 'user', content: '检查硬链接' },
  }) + '\n');
  const bFile = join(claudeRoot, 'proj', 'b.jsonl');
  linkSync(aFile, bFile);
  await sessionCli(['bind', '--scope', 'session:first', '--session-id', 'a'],
    { memoHome, service: {}, out: () => {} });
  const meta = JSON.parse(readFileSync(join(memoHome, 'sessions', 'first', 'meta.json'), 'utf8'));
  const { dev, ino } = statSync(bFile, { bigint: true });
  assert.deepEqual(meta.hostSessionFiles, { [realpathSync.native(aFile)]: `${dev}:${ino}` });
  rmSync(aFile);
  assert.equal(isSessionOwnedByOtherTask(memoHome, 'second', 'b', bFile, { claudeRoot }), true);
  const result = await maybeAutoCapture({
    memoHome, taskId: 'second', sessionId: 'b', sourceKind: 'claude', claudeRoot, clock, force: true,
  });
  assert.deepEqual(result, { ran: false, reason: 'session-owned-by-other-task', created: 0 });
});

for (const host of ['codex', 'dsh', 'agy']) test('R4 B2 仅绑定近邻和跨目录硬链接 ' + host, async t => {
  const { isSessionOwnedByOtherTask } = await load();
  const { memoHome, register, roots, put } = fixture(t);
  register('first');
  bindSession({ memoHome, taskId: 'first', hostSessionId: SID });
  const file = (dir, id) => host === 'dsh' ? join(dir, id, 'session.v4.jsonl.zstd')
    : host === 'agy' ? join(dir, id + '.db') : join(dir, 'rollout-2026-11-19-' + id + '.jsonl');
  const dir = host === 'dsh' ? join(roots.sessionsRoot, 'slug') : host === 'agy' ? roots.agyRoot
    : join(roots.codexRoot, '2026', '11', '19');
  const old = put(file(dir, SID), 0);
  for (const nearby of [true, false]) {
    const alias = file(nearby ? dir : join(memoHome, 'elsewhere'), SID_OLD);
    mkdirSync(dirname(alias), { recursive: true });
    linkSync(old, alias);
    assert.equal(isSessionOwnedByOtherTask(memoHome, 'second', SID_OLD, alias, nearby ? undefined : roots), true);
  }
});
