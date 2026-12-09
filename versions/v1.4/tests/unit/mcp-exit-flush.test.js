// tests/unit/mcp-exit-flush.test.js — MCP server 进程退出前的落盘（#292）
// 修复前：getService 缓存的是没 await 的 Promise，closeAllServices() 必抛并被吞，退出时 service.close()
//（索引 flush + flushHits 落盘）一次都没执行。补上之后又暴露第二层：收到 SIGTERM / SIGINT 时
// shutdown() 里的 rl.close() 会同步触发 'close' 回调，两路退出各自进一次收尾——后进来的看到已清空的
// 缓存立刻 process.exit(0)，把前一次还在写的 flush 截断（stdin EOF 一路正常）。
// 四条用例分别钉住：EOF / SIGTERM / SIGINT / SIGHUP 退出后，检索累计的 hits 必须已经落盘。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../../src/mcp/server.js', import.meta.url));

function sealedEnv(memoHome, homeDir) {
  const env = { ...process.env };
  for (const k of ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'DSH_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID',
    'CLAUDE_CONFIG_DIR', 'MEMO_HOME', 'MEMO_SCOPE', 'MEMO_LLM_PROVIDER', 'MEMO_LLM_BASE_URL', 'MEMO_LLM_MODEL']) delete env[k];
  return { ...env, HOME: homeDir, MEMO_HOME: memoHome, MEMO_SCOPE: 'repo:mcp-exit-flush', MEMO_HOST_ANCESTRY: '[]' };
}

/** 落盘后的 hits：items 里各记录的 hits 最大值，与事件流里 op=hit 的条数 */
function diskHits(memoHome) {
  let maxHits = 0;
  const itemsDir = path.join(memoHome, 'items');
  for (const f of fs.existsSync(itemsDir) ? fs.readdirSync(itemsDir) : []) {
    if (!f.endsWith('.jsonl')) continue;
    for (const line of fs.readFileSync(path.join(itemsDir, f), 'utf8').split('\n')) {
      if (line.trim()) maxHits = Math.max(maxHits, JSON.parse(line).hits ?? 0);
    }
  }
  const evPath = path.join(memoHome, 'events.jsonl');
  const hitEvents = fs.existsSync(evPath)
    ? fs.readFileSync(evPath, 'utf8').split('\n').filter((l) => l.trim() && JSON.parse(l).op === 'hit').length
    : 0;
  return { maxHits, hitEvents };
}

/** 起真实 server → 写一条 → 检索一次（累计 hits）→ 按指定方式结束进程，返回退出结果与落盘的 hits */
async function writeSearchThenEnd(endMode) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-mcp-exit-'));
  const memoHome = path.join(workDir, 'memo');
  fs.mkdirSync(memoHome, { recursive: true });
  const child = spawn(process.execPath, [SERVER], { cwd: workDir, env: sealedEnv(memoHome, workDir), stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d.toString();
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    }
  });
  const rpc = (id, method, params) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`RPC 超时 ${method}`)), 10_000);
    pending.set(id, (m) => { clearTimeout(t); resolve(m); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const exited = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal })));
  try {
    await rpc(1, 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'exit-flush', version: '1' } });
    const w = await rpc(2, 'tools/call', { name: 'memory_write', arguments: { text: '退出落盘用的事实', title: '退出落盘', kind: 'fact', subject: 'exit', predicate: 'flush', value: '1' } });
    assert.notEqual(w.result?.isError, true, `write 失败：${w.result?.content?.[0]?.text}`);
    const s = await rpc(3, 'tools/call', { name: 'memory_search', arguments: { query: '退出落盘' } });
    assert.notEqual(s.result?.isError, true, `search 失败：${s.result?.content?.[0]?.text}`);
    if (endMode === 'eof') child.stdin.end();
    else child.kill(endMode);
    let timer;
    const ex = await Promise.race([exited, new Promise((r) => { timer = setTimeout(() => r({ timeout: true }), 10_000); })]);
    clearTimeout(timer);
    if (ex.timeout) { child.kill('SIGKILL'); await exited; }
    return { ex, ...diskHits(memoHome) };
  } finally {
    if (child.exitCode === null && child.signalCode === null) { try { child.kill('SIGKILL'); } catch { /* 已退出 */ } }
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

for (const mode of ['eof', 'SIGTERM', 'SIGINT', 'SIGHUP']) {
  test(`MCP server 经 ${mode === 'eof' ? 'stdin EOF' : mode} 退出前把检索累计的 hits 落盘（#292/#295）`,
    // Windows 上 kill(SIGTERM / SIGINT / SIGHUP) 不经信号处理器直接终止进程，只有 EOF 一路可测
    { skip: process.platform === 'win32' && mode !== 'eof' }, async () => {
    const r = await writeSearchThenEnd(mode);
    assert.equal(r.ex.timeout, undefined, '进程应在 10 秒内退出（收尾不得卡死）');
    assert.equal(r.ex.code, 0, `退出码应为 0，实际 ${JSON.stringify(r.ex)}`);
    assert.ok(r.maxHits >= 1, `落盘的 hits 应 ≥1（实际 ${r.maxHits}）：退出前的 flush 没执行或被截断`);
    assert.ok(r.hitEvents >= 1, `事件流应有 op=hit（实际 ${r.hitEvents}）`);
  });
}
