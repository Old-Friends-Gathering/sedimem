// tests/unit/mcp-close-all-services.test.js — MCP server 退出路径的 service 缓存生命周期（#292）
// 修复前：getService 把 createMemoryService 返回的 Promise 原样放进缓存，closeAllServices 对
// Promise 调 s.close() → TypeError，被 server.js drainAndExit 的 finally process.exit(0) 吞掉——
// server 进程退出时 service.close()（索引 flush + flushHits 落盘）一次都没执行。
// 用例约束：MEMO_HOME 是 session-tools.js 的模块级常量（import 时固化），必须先改 env 再动态 import；
// node --test 每个文件独立进程，模块级 serviceCache 不会与其它测试文件串。
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const memoHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'memo-mcp-close-'));
process.env.MEMO_HOME = memoHome; // 必须在 import 之前：MEMO_HOME 常量在模块加载时固化
const { getService, dropService, closeAllServices } = await import('../../src/mcp/session-tools.js');

test('closeAllServices 真的关掉缓存里的 service（修复前必抛 TypeError）', async () => {
  const scope = 'repo:close-count';
  const svc = await getService(scope);
  assert.ok(svc && typeof svc.close === 'function', '前提：getService 返回真实 service');
  let closed = 0;
  const orig = svc.close.bind(svc);
  svc.close = async () => { closed += 1; return orig(); };
  await assert.doesNotReject(() => closeAllServices(), '修复前：对缓存里的 Promise 调 close → TypeError');
  assert.equal(closed, 1, '缓存里的 service 应被 close 恰好一次');
});

test('同一 scope 并发首次调用只建一个 service；不同 scope 各自一个', async () => {
  // 并发首次调用（请求处理与 idle 派生定时器会同时触发 getService）不得建出两个 service
  const [a, b] = await Promise.all([getService('repo:conc-a'), getService('repo:conc-a')]);
  assert.equal(a, b, '同一 scope 并发首次调用应拿到同一个 service 实例');
  const [c, d] = await Promise.all([getService('repo:conc-b'), getService('repo:conc-b')]);
  assert.equal(c, d, '第二个 scope 并发首次调用也只建一个');
  assert.notEqual(a, c, '不同 scope 各自一个实例');
  await closeAllServices();
});

test('dropService 语义不变：drop 后再取是新实例', async () => {
  const scope = 'repo:drop-a';
  const s1 = await getService(scope);
  dropService(scope);
  const s2 = await getService(scope);
  assert.notEqual(s1, s2, 'drop 后重新建');
  await closeAllServices();
});

test('建服务失败不留坏缓存：失败后下一次 getService 会重试（修复前必红）', async () => {
  // 失败注入：把 MEMO_HOME 变成普通文件 → store.fileSize 对 items/... stat 抛 ENOTDIR
  //（fileSize 只吞 ENOENT）→ createMemoryService 在 _init 阶段失败。
  // 修复前：失败的 Promise 留在缓存里，同 scope 永远复抛（重试无效）；修复后：摘掉坏缓存再抛。
  const scope = 'repo:retry';
  await fsp.rm(memoHome, { recursive: true, force: true });
  await fsp.writeFile(memoHome, 'not a directory');
  await assert.rejects(() => getService(scope), '前提：memoHome 不可用时建服务失败');
  await fsp.rm(memoHome, { force: true });
  await fsp.mkdir(memoHome, { recursive: true });
  const svc = await getService(scope);
  assert.ok(svc && typeof svc.close === 'function', '环境恢复后同 scope 必须能重试成功（坏缓存已摘除）');
  await closeAllServices();
});
