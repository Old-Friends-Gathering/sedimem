// tests/unit/mcp-session-brief.test.js — MCP 任务账本两工具（v1.2 A3）
// 契约：docs/SEGMENT-SPEC.md §5 briefJson / §6 只 CLI 不 MCP（MCP 只读简报与段列表）。
// 走真实 stdio JSON-RPC 子进程（与 mcp-session-tools.test.js 同款 harness），覆盖：
// tools/list 含两新工具 / brief 文本含任务标题 / task 与 scope=session:<id> 等价 /
// 严格参数校验（未知字段、缺 task+scope、任务不存在）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { appendSegment } from '../../src/session/ledger.js';

const VER_DIR = fileURLToPath(new URL('../..', import.meta.url));
const SERVER = join(VER_DIR, 'src', 'mcp', 'server.js');

const TASK = '20261115-1100-b0b0';
const MISSING = '20261115-9999-dead';

/** 剔除宿主会话 env：测试 spawn 的 server 不得把宿主（DSH / Claude Code / Antigravity）
 *  的在途转录自动捕进测试账本——否则在宿主会话里跑测试会随宿主状态抖动。 */
function hostFreeEnv() {
  const env = { ...process.env };
  for (const k of ['DSH_SESSION_ID', 'CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID']) delete env[k];
  return env;
}

/** 极简 MCP stdio 客户端：串行发一行请求，等对应 id 的响应行 */
function startServer(memoHome, memScope, { envOverrides, cwd } = {}) {
  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...hostFreeEnv(),
      MEMO_HOME: memoHome,
      MEMO_SCOPE: memScope ?? 'repo:mcp-brief-test',
      // B12（终审 R3-2）：真实 server 子进程的宿主判定依赖祖先链——统一注入中性链（空），
      // 不再依赖运行环境的真实祖先链；需要宿主链的用例在 envOverrides 里给明确的链。
      MEMO_HOST_ANCESTRY: '[]',
      ...(envOverrides ?? {}),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    ...(cwd ? { cwd } : {}),
  });
  child.stderr.resume(); // 测试不关心 server 日志
  let nextId = 1;
  const pending = new Map();
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) {
          pending.get(msg.id)(msg);
          pending.delete(msg.id);
        }
      } catch { /* 忽略残行 */ }
    }
  });
  return {
    call(method, params, timeoutMs = 15000) {
      const id = nextId++;
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`MCP ${method} 超时`)), timeoutMs);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
      });
    },
    /** tools/call 快捷方式：返回 { text, structured, isError } */
    async tool(name, args) {
      const msg = await this.call('tools/call', { name, arguments: args });
      const r = msg.result;
      return {
        isError: r?.isError === true,
        text: r?.content?.[0]?.text ?? '',
        structured: r?.structuredContent,
      };
    },
    kill: () => child.kill(),
    stop: async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise(resolve => { child.once('exit', resolve); child.kill(); });
    },
  };
}

async function withServer(fn, { memScope } = {}) {
  const memoHome = mkdtempSync(join(tmpdir(), 'memo-mcpbrief-'));
  const cli = startServer(memoHome, memScope);
  try {
    await cli.call('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'test', version: '1' } });
    await fn(cli, memoHome);
  } finally {
    cli.kill();
    rmSync(memoHome, { recursive: true, force: true });
  }
}

// ── B10：memory_session_close 的收官捕获走 detectHarnessEnv（不再只认 DSH_SESSION_ID）──
// 收官捕获改回只认 DSH_SESSION_ID 的话，嵌套宿主关库会把「外层」DSH 转录写进内层账本——
// 本用例在真实 stdio server 子进程里钉住「外层 DSH 的段绝不入账」。
// B12（终审 R3-2）：用例经 MEMO_HOST_ANCESTRY 注入明确的祖先链（正向嵌套：内层 claude 最近、
// 外层 dsh 更远），不再依赖运行环境的真实祖先链——注入覆盖后，本用例在宿主祖先链（DSH 桌面版、
// Claude Code、孤儿化中性链）下跑结果都相同。
test('B10 收官捕获：嵌套宿主 env 关库，外层 DSH 转录不得入账（改回只认 DSH_SESSION_ID 此用例必红）', async () => {
  const { cwdToSessionSlug } = await import('../../src/session/transcript.js');
  const { cwdToClaudeSlug } = await import('../../src/session/transcript-claude.js');
  const { mkdirSync, writeFileSync, readFileSync, existsSync } = await import('node:fs');
  const zlib = await import('node:zlib');
  const nodePath = await import('node:path');
  const SID = '11111111-1111-4111-8111-111111111111';
  const demoCwd = '/tmp/b10-close-demo-project';
  const home = mkdtempSync(join(tmpdir(), 'memo-mcpbrief-close-'));
  const memoHome = join(home, 'memo');
  // 外层 DSH 转录（改回旧实现时会被收官捕获写进内层账本的那份）
  const dshSlug = cwdToSessionSlug(demoCwd);
  const dshFile = join(home, '.dsh', 'sessions', dshSlug, 'dsh-outer', 'session.v4.jsonl.zstd');
  mkdirSync(nodePath.dirname(dshFile), { recursive: true });
  const events = [
    { type: 'turn/start', seq: 1, time: 1790000000000, data: { turn: 1 } },
    { type: 'user/message', cwd: demoCwd, seq: 2, time: 1790000000001, data: { content: [{ type: 'text', text: '外层 DSH 会话的发言' }], role: 'user' } },
    { type: 'assistant/message', seq: 3, time: 1790000000002, data: { message: { content: [{ type: 'text', text: '决定：外层 DSH 会话的结论' }], role: 'assistant' } } },
  ];
  writeFileSync(dshFile, zlib.zstdCompressSync(Buffer.from(events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8')));
  // 内层 Claude Code 转录
  const claudeFile = join(home, '.claude', 'projects', cwdToClaudeSlug(demoCwd), `${SID}.jsonl`);
  mkdirSync(nodePath.dirname(claudeFile), { recursive: true });
  writeFileSync(claudeFile, `${JSON.stringify({ type: 'user', uuid: 'u-in1', cwd: demoCwd, timestamp: '2026-12-01T09:00:00.000Z', message: { role: 'user', content: '内层 Claude Code 会话的发言' } })}\n`);

  const cli = startServer(memoHome, 'repo:b10-close-test', {
    envOverrides: {
      HOME: home, MEMO_CAPTURE_CWD: demoCwd,
      DSH_SESSION_ID: 'dsh-outer', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: SID,
      // 正向嵌套（外层 DSH → 内层 Claude）的链：内层 claude 最近、外层 dsh 更远（从近到远）
      MEMO_HOST_ANCESTRY: JSON.stringify(['claude --workdir ' + demoCwd, 'dsh mcp serve']),
    },
  });
  try {
    await cli.call('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'test', version: '1' } });
    const started = await cli.tool('memory_session_start', { title: 'B10 收官捕获' });
    const scope = started.structured.scope;
    const taskId = scope.slice('session:'.length);
    await cli.tool('memory_session_checkpoint', { scope, checkpoint: { intent: 'x', currentState: '进行中' } });
    const closed = await cli.tool('memory_session_close', { scope });
    assert.equal(closed.isError, false, closed.text);
    // 收官捕获本身不登记（maybeAutoCapture 从不写 hostSessionIds）
    const metaRaw = existsSync(join(memoHome, 'sessions', taskId, 'meta.json'))
      ? readFileSync(join(memoHome, 'sessions', taskId, 'meta.json'), 'utf8') : '';
    const meta = metaRaw ? JSON.parse(metaRaw) : {};
    assert.ok(!Array.isArray(meta.hostSessionIds) || !meta.hostSessionIds.includes('dsh-outer'),
      '外层 DSH 的会话 id 不得被收官捕获登记');
    // 账本里绝不出现外层 DSH 转录的段（mutation 下 autoCapture 会把 dsh-outer 捕成段）
    const segFile = join(memoHome, 'sessions', taskId, 'segments.jsonl');
    const segs = existsSync(segFile)
      ? readFileSync(segFile, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l)).filter((r) => r.kind !== 'segment-tombstone')
      : [];
    for (const seg of segs) {
      assert.notEqual(seg.source?.sessionId, 'dsh-outer', `外层 DSH 转录不得入账：${seg.summary}`);
    }
    // B12：「在宿主祖先链下跑结果不变」——注入覆盖后结果与运行环境无关：入账的段必须全部
    // 来自内层 Claude 转录（mutation 把宿主判回外层 claude/dsh 时，来源 kind 会漂移，此断言变红）。
    for (const seg of segs) {
      assert.equal(seg.source?.kind, 'claude', `入账段应全部来自内层 Claude：${seg.summary}`);
      assert.equal(seg.source?.sessionId, SID, `入账段应来自内层会话 ${SID}：${seg.summary}`);
    }
  } finally {
    cli.kill();
    rmSync(home, { recursive: true, force: true });
  }
});

/** 预置任务：meta.json + 两段（seg_1 [0,2) / seg_2 [2,4)） */
async function seedTask(memoHome) {
  const anchor = join(memoHome, 'anchor.jsonl');
  writeFileSync(anchor, '{"seq":1}\n');
  await appendSegment({
    memoHome,
    taskId: TASK,
    segment: {
      id: 'seg_1', taskId: TASK, fromSeq: 0, toSeq: 2, createdAt: '2026-11-15T01:00:00.000Z',
      anchor: { path: anchor, fromSeq: 0, toSeq: 2 },
      summary: '第一段：读 SEGMENT-SPEC 第 5 节',
      decisions: ['briefJson 纯只读且确定性'],
      files: ['src/session/ledger-brief.js'],
      mode: 'rules',
    },
  });
  await appendSegment({
    memoHome,
    taskId: TASK,
    segment: {
      id: 'seg_2', taskId: TASK, fromSeq: 2, toSeq: 4, createdAt: '2026-11-15T02:00:00.000Z',
      anchor: { path: anchor, fromSeq: 2, toSeq: 4 },
      summary: '第二段：MCP 工具注册',
      gotchas: ['session-tools 的 MEMO_HOME 是模块常量'],
      mode: 'rules',
    },
  });
}

async function seedMeta(memoHome, extra = {}) {
  const { mkdirSync } = await import('node:fs');
  mkdirSync(join(memoHome, 'sessions', TASK), { recursive: true });
  writeFileSync(
    join(memoHome, 'sessions', TASK, 'meta.json'),
    JSON.stringify({ taskId: TASK, title: 'MCP 简报任务', status: 'open', startedAt: '2026-11-15T01:00:00.000Z', ...extra }),
  );
}

test('tools/list 含 memory_session_brief 与 memory_session_segments', async () => {
  await withServer(async (cli) => {
    const list = await cli.call('tools/list');
    const names = list.result.tools.map((t) => t.name);
    for (const n of ['memory_session_brief', 'memory_session_segments']) {
      assert.ok(names.includes(n), `tools/list 应含 ${n}`);
    }
    const briefDef = list.result.tools.find((t) => t.name === 'memory_session_brief');
    assert.equal(briefDef.inputSchema.additionalProperties, false);
    assert.deepEqual(Object.keys(briefDef.inputSchema.properties).sort(), ['asOf', 'maxChars', 'scope', 'task']);
  });
});

test('memory_session_brief：task 指定，文本含任务标题，task/scope 两写法等价', async () => {
  await withServer(async (cli, memoHome) => {
    await seedMeta(memoHome);
    await seedTask(memoHome);

    const byTask = await cli.tool('memory_session_brief', { task: TASK });
    assert.equal(byTask.isError, false, byTask.text);
    assert.match(byTask.text, new RegExp(`任务 ${TASK}：MCP 简报任务`));
    assert.match(byTask.text, /上下文接力/);
    assert.equal(byTask.structured.ok, true);
    assert.equal(byTask.structured.task.id, TASK);
    assert.equal(byTask.structured.task.title, 'MCP 简报任务');
    assert.equal(byTask.structured.segments.total, 2);

    const byScope = await cli.tool('memory_session_brief', { scope: `session:${TASK}` });
    assert.equal(byScope.isError, false, byScope.text);
    assert.equal(byScope.text, byTask.text, 'scope=session:<task> 与 task 应等价');

    // asOf 冻结：只留第一段
    const frozen = await cli.tool('memory_session_brief', { task: TASK, asOf: '2026-11-15T01:30:00.000Z' });
    assert.equal(frozen.isError, false, frozen.text);
    assert.equal(frozen.structured.segments.used, 1);
  });
});

test('memory_session_brief：严格参数校验与错误码', async () => {
  await withServer(async (cli, memoHome) => {
    await seedMeta(memoHome);
    await seedTask(memoHome);

    const unknown = await cli.tool('memory_session_brief', { task: TASK, foo: 1 });
    assert.equal(unknown.isError, true);
    assert.match(unknown.text, /未知参数/);

    const neither = await cli.tool('memory_session_brief', {});
    assert.equal(neither.isError, true);
    assert.match(neither.text, /E_INVALID_ARG/);

    const missing = await cli.tool('memory_session_brief', { task: MISSING });
    assert.equal(missing.isError, true);
    assert.match(missing.text, /E_NOT_FOUND/);

    const badAsOf = await cli.tool('memory_session_brief', { task: TASK, asOf: 'not-a-time' });
    assert.equal(badAsOf.isError, true);
    assert.match(badAsOf.text, /E_INVALID_ARG/);
  });
});

test('memory_session_segments：精简段列表（id/区间/mode/quarantined/summary 前 60 字）', async () => {
  await withServer(async (cli, memoHome) => {
    await seedMeta(memoHome);
    await seedTask(memoHome);

    const r = await cli.tool('memory_session_segments', { task: TASK });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.structured.ok, true);
    assert.equal(r.structured.total, 2);
    assert.equal(r.structured.count, 2);
    assert.equal(r.structured.badLines, 0);
    assert.match(r.text, new RegExp(`任务 ${TASK}：MCP 简报任务`));
    assert.match(r.text, /seg_1 \[0, 2\) mode=rules/);

    const [first, second] = r.structured.segments;
    assert.deepEqual(Object.keys(first).sort(), ['fromSeq', 'id', 'mode', 'quarantined', 'summary', 'toSeq']);
    assert.equal(first.id, 'seg_1');
    assert.equal(first.fromSeq, 0);
    assert.equal(first.toSeq, 2);
    assert.equal(first.mode, 'rules');
    assert.equal(first.quarantined, false);
    assert.ok(first.summary.length <= 60);
    assert.equal(second.id, 'seg_2');

    // scope 写法等价 + 未知字段拒绝
    const byScope = await cli.tool('memory_session_segments', { scope: `session:${TASK}` });
    assert.equal(byScope.isError, false, byScope.text);
    assert.equal(byScope.text, r.text);
    const unknown = await cli.tool('memory_session_segments', { task: TASK, limit: 1 });
    assert.equal(unknown.isError, true);
    assert.match(unknown.text, /未知参数/);
  });
});

// ── B12（终审 R3-B1 blocker + majors）：宿主判定的真实形态——由最近的非包装祖先决定宿主 ──
// 终审探针的四个形态 S1 / S2 / S5 / S7 与包装 shell 形态 S6，端到端复现（真实 stdio server +
// 沙箱 HOME + 经 MEMO_HOST_ANCESTRY 注入的祖先链；不需要假宿主二进制，链上的宿主行按
// classifyAncestorLine 的可执行名规则被认出）。账本里不得出现外层会话的段、不得登记外层会话 id；
// 内层宿主（无 env 标记形态）应按同 cwd 的新鲜内层转录捕获。
const B12_SID_OUTER = '11111111-1111-4111-8111-111111111111';
const B12_SID_INNER_DSH = 'dsh-inner';
const B12_SID_INNER_CODEX = '44444444-4444-4444-8444-444444444444';
const B12_CWD = '/tmp/b12-e2e-demo-project';

/** 沙箱 HOME 里写一份 1 秒前的 Claude 转录（外层 / 干扰用），返回文件路径。 */
async function b12WriteClaude(home, sid, text, mtime) {
  const { cwdToClaudeSlug } = await import('../../src/session/transcript-claude.js');
  const { mkdirSync, writeFileSync, utimesSync } = await import('node:fs');
  const nodePath = await import('node:path');
  const f = nodePath.join(home, '.claude', 'projects', cwdToClaudeSlug(B12_CWD), `${sid}.jsonl`);
  mkdirSync(nodePath.dirname(f), { recursive: true });
  const line = (uuid, role, t) => JSON.stringify({ type: role, uuid, cwd: B12_CWD, timestamp: '2026-12-01T09:00:00.000Z', message: { role, content: t } });
  writeFileSync(f, `${line('u-1', 'user', text), ''}` && `${line('u-1', 'user', text)}\n${line('a-1', 'assistant', `决定：${text}的结论`)}\n`);
  utimesSync(f, new Date(mtime), new Date(mtime));
  return f;
}

/** 沙箱 HOME 里写一份 1 秒前的 DSH 转录（zstd 压缩）。 */
async function b12WriteDsh(home, sid, text, mtime) {
  const { cwdToSessionSlug } = await import('../../src/session/transcript.js');
  const { mkdirSync, writeFileSync, utimesSync } = await import('node:fs');
  const zlib = await import('node:zlib');
  const nodePath = await import('node:path');
  const f = nodePath.join(home, '.dsh', 'sessions', cwdToSessionSlug(B12_CWD), sid, 'session.v4.jsonl.zstd');
  mkdirSync(nodePath.dirname(f), { recursive: true });
  const events = [
    { type: 'turn/start', seq: 1, time: 1790000000000, data: { turn: 1 } },
    { type: 'user/message', cwd: B12_CWD, seq: 2, time: 1790000000001, data: { content: [{ type: 'text', text }], role: 'user' } },
    { type: 'assistant/message', seq: 3, time: 1790000000002, data: { message: { content: [{ type: 'text', text: `决定：${text}的结论` }], role: 'assistant' } } },
  ];
  writeFileSync(f, zlib.zstdCompressSync(Buffer.from(events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8')));
  utimesSync(f, new Date(mtime), new Date(mtime));
  return f;
}

/** 沙箱 HOME 里写一份 1 秒前的 Codex rollout（session_meta + response_item）。 */
async function b12WriteCodex(home, sid, text, mtime) {
  const { mkdirSync, writeFileSync, utimesSync } = await import('node:fs');
  const nodePath = await import('node:path');
  const t = new Date(mtime);
  const y = String(t.getFullYear());
  const m = String(t.getMonth() + 1).padStart(2, '0');
  const d = String(t.getDate()).padStart(2, '0');
  const f = nodePath.join(home, '.codex', 'sessions', y, m, d, `rollout-b12-${sid}.jsonl`);
  mkdirSync(nodePath.dirname(f), { recursive: true });
  const iso = new Date(mtime).toISOString();
  const lines = [
    JSON.stringify({ timestamp: iso, type: 'session_meta', payload: { session_id: sid, cwd: B12_CWD } }),
    JSON.stringify({ timestamp: iso, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } }),
    JSON.stringify({ timestamp: iso, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `决定：${text}的结论` }] } }),
  ];
  writeFileSync(f, `${lines.join('\n')}\n`);
  utimesSync(f, new Date(mtime), new Date(mtime));
  return f;
}

/**
 * 一个终审形态的端到端：按注入的祖先链起真实 server → memory_write（挂车捕获）→ close（收官捕获）。
 * 断言：账本段全部来自 innerKind/innerSid（inner 不给 id 时来源 sid 是内层转录自己的 id）、
 * hostSessionIds 不含任何外层会话 id。返回 write / close 的 autoCapture 供用例细看。
 */
async function b12Scenario(t, { label, chain, env, writeInner, outerIds }) {
  const { mkdtempSync, readFileSync, existsSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'memo-b12-s-'));
  const memoHome = join(home, 'memo');
  const now = Date.now();
  await writeInner(home, now - 1000);
  // 外层 / 干扰转录：同 cwd 放满另外三家的新鲜转录——一旦宿主判错或兜底越界就会捕错份。
  // Codex 干扰份放 1 分钟前：它与内层同宿主同 cwd，cwd 兜底按「mtime 最新」择优，内层必须赢。
  await b12WriteClaude(home, B12_SID_OUTER, '外层 Claude Code 会话的发言', now - 1000);
  await b12WriteDsh(home, 'dsh-outer', '外层 DSH 会话的发言', now - 1000);
  await b12WriteCodex(home, B12_SID_INNER_CODEX, '外层 Codex 会话的发言', now - 60_000);
  const cli = startServer(memoHome, 'repo:b12-scenario', {
    envOverrides: {
      HOME: home, MEMO_CAPTURE_CWD: B12_CWD,
      ...env,
      MEMO_HOST_ANCESTRY: JSON.stringify(chain),
    },
  });
  try {
    await cli.call('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'b12', version: '1' } });
    const started = await cli.tool('memory_session_start', { title: label });
    const scope = started.structured.scope;
    const taskId = scope.slice('session:'.length);
    // 挂车捕获只维护已有账本（ledgerDirExists）：meta.json 在真实流程里由 memo session bind
    // 建立——这里与终审探针同款预置，让挂车与收官两条路径都可达。
    const { mkdirSync: mkDir, writeFileSync: wrFile } = await import('node:fs');
    mkDir(join(memoHome, 'sessions', taskId), { recursive: true });
    wrFile(join(memoHome, 'sessions', taskId, 'meta.json'), `${JSON.stringify({ taskId, status: 'open' })}\n`);
    const w = await cli.tool('memory_write', { text: `决定：${label} 的记录`, kind: 'decision', title: label, scope });
    const closed = await cli.tool('memory_session_close', { scope });
    assert.equal(closed.isError, false, closed.text);
    const segFile = join(memoHome, 'sessions', taskId, 'segments.jsonl');
    const segs = existsSync(segFile)
      ? readFileSync(segFile, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l)).filter((r) => r.kind !== 'segment-tombstone')
      : [];
    const meta = JSON.parse(readFileSync(join(memoHome, 'sessions', taskId, 'meta.json'), 'utf8'));
    const bound = Array.isArray(meta.hostSessionIds) ? meta.hostSessionIds : [];
    return { w, closed, segs, bound };
  } finally {
    cli.kill();
    rmSync(home, { recursive: true, force: true });
  }
}

test('B12 S1：内层 codex（无 env 标记）/ 外层 claude → 捕内层 Codex 转录，外层不入账', async () => {
  const { w, closed, segs, bound } = await b12Scenario(this, {
    label: 'S1 inner-codex',
    chain: ['codex exec --sandbox', 'claude --workdir /tmp/x'],
    env: { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: B12_SID_OUTER },
    writeInner: (home, mtime) => b12WriteCodex(home, `55555555-5555-4555-8555-555555555555`, '内层 Codex 会话的发言', mtime),
    outerIds: [B12_SID_OUTER],
  });
  assert.ok(segs.length >= 1, `应捕到内层 Codex 转录：write=${JSON.stringify(w.structured?.autoCapture)} close=${JSON.stringify(closed.structured?.autoCapture)}`);
  for (const seg of segs) {
    assert.equal(seg.source?.kind, 'codex', `段来源应为 codex：${seg.summary}`);
    assert.equal(seg.source?.sessionId, '55555555-5555-4555-8555-555555555555', `段应来自内层 Codex 转录：${seg.summary}`);
  }
  for (const outer of [B12_SID_OUTER, 'dsh-outer']) {
    assert.ok(!bound.includes(outer), `外层会话 id ${outer} 不得登记（实际 ${JSON.stringify(bound)}）`);
    for (const seg of segs) assert.notEqual(seg.source?.sessionId, outer, `外层转录不得入账：${seg.summary}`);
  }
});

test('B12 S2：内层 dsh（DSH client 清掉 DSH_*）/ 外层 claude → 捕内层 DSH 转录（单命中不查祖先链的旧实现必红）', async () => {
  const { w, closed, segs, bound } = await b12Scenario(this, {
    label: 'S2 inner-dsh',
    chain: ['dsh mcp serve', 'claude --workdir /tmp/x'],
    env: { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: B12_SID_OUTER },
    writeInner: (home, mtime) => b12WriteDsh(home, B12_SID_INNER_DSH, '内层 DSH 会话的发言', mtime),
    outerIds: [B12_SID_OUTER],
  });
  assert.ok(segs.length >= 1, `应捕到内层 DSH 转录：write=${JSON.stringify(w.structured?.autoCapture)} close=${JSON.stringify(closed.structured?.autoCapture)}`);
  for (const seg of segs) {
    assert.equal(seg.source?.kind, 'dsh', `段来源应为 dsh：${seg.summary}`);
    assert.equal(seg.source?.sessionId, B12_SID_INNER_DSH, `段应来自内层 DSH 转录：${seg.summary}`);
  }
  assert.ok(!bound.includes(B12_SID_OUTER), `外层 claude 的会话 id 不得登记（实际 ${JSON.stringify(bound)}）`);
  for (const seg of segs) assert.notEqual(seg.source?.sessionId, B12_SID_OUTER, '外层 claude 转录不得入账');
});

test('B12 S5：内层 codex / 外层 dsh（env 只有外层 DSH_SESSION_ID）→ 捕内层 Codex，外层 DSH 不入账', async () => {
  const { segs, bound } = await b12Scenario(this, {
    label: 'S5 outer-dsh',
    chain: ['codex exec --sandbox', 'dsh mcp serve'],
    env: { DSH_SESSION_ID: 'dsh-outer' },
    writeInner: (home, mtime) => b12WriteCodex(home, '66666666-6666-4666-8666-666666666666', '内层 Codex 会话的发言', mtime),
    outerIds: ['dsh-outer'],
  });
  assert.ok(segs.length >= 1, '应捕到内层 Codex 转录');
  for (const seg of segs) {
    assert.equal(seg.source?.kind, 'codex', `段来源应为 codex：${seg.summary}`);
    assert.equal(seg.source?.sessionId, '66666666-6666-4666-8666-666666666666');
  }
  assert.ok(!bound.includes('dsh-outer'), '外层 DSH 会话 id 不得登记');
  for (const seg of segs) assert.notEqual(seg.source?.sessionId, 'dsh-outer', '外层 DSH 转录不得入账');
});

test('B12 S7：三标记齐全（外层 dsh + 外层 claude）但最近宿主祖先是 codex → 捕内层 Codex（判给外层 claude 的旧实现必红）', async () => {
  const { segs, bound } = await b12Scenario(this, {
    label: 'S7 nearest-codex',
    chain: ['codex exec --sandbox', 'claude --workdir /tmp/x', 'dsh mcp serve'],
    env: { DSH_SESSION_ID: 'dsh-outer', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: B12_SID_OUTER },
    writeInner: (home, mtime) => b12WriteCodex(home, '77777777-7777-4777-8777-777777777777', '内层 Codex 会话的发言', mtime),
    outerIds: ['dsh-outer', B12_SID_OUTER],
  });
  assert.ok(segs.length >= 1, '应捕到内层 Codex 转录');
  for (const seg of segs) {
    assert.equal(seg.source?.kind, 'codex', `段来源应为 codex：${seg.summary}`);
    assert.equal(seg.source?.sessionId, '77777777-7777-4777-8777-777777777777');
  }
  for (const outer of ['dsh-outer', B12_SID_OUTER]) {
    assert.ok(!bound.includes(outer), `外层会话 id ${outer} 不得登记`);
    for (const seg of segs) assert.notEqual(seg.source?.sessionId, outer, '外层转录不得入账');
  }
});

test('B12 S6：包装 shell 命令串里有裸 claude（比 dsh 更近的祖先）→ 不得判给外层 claude（S6 用例）', async () => {
  const { segs, bound } = await b12Scenario(this, {
    label: 'S6 wrapper-shell',
    chain: ['/bin/sh -c claude --version >/dev/null 2>&1; exec "$0" "$@"', 'dsh mcp serve', 'claude --workdir /tmp/x'],
    env: { DSH_SESSION_ID: B12_SID_INNER_DSH, CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: B12_SID_OUTER },
    writeInner: (home, mtime) => b12WriteDsh(home, B12_SID_INNER_DSH, '内层 DSH 会话的发言', mtime),
    outerIds: [B12_SID_OUTER],
  });
  assert.ok(segs.length >= 1, '应捕到内层 DSH 转录');
  for (const seg of segs) {
    assert.equal(seg.source?.kind, 'dsh', `shell 是包装，宿主应是链上更远的 dsh 而非 claude：${seg.summary}`);
    assert.equal(seg.source?.sessionId, B12_SID_INNER_DSH);
  }
  assert.ok(!bound.includes(B12_SID_OUTER), '外层 claude 会话 id 不得登记');
});

test('B12 收官捕获按宿主限定 cwd 兜底：harness=claude（仅 CLAUDECODE、无会话 id）时同 cwd 有新鲜 DSH + Claude 转录 → 只捕 Claude（收官捕获不传 harnessKind 此用例必红）', async () => {
  const { cwdToSessionSlug } = await import('../../src/session/transcript.js');
  const { cwdToClaudeSlug } = await import('../../src/session/transcript-claude.js');
  const { mkdirSync, utimesSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync } = await import('node:fs');
  const zlib = await import('node:zlib');
  const nodePath = await import('node:path');
  const demoCwd = '/tmp/b12-close-claude-project';
  const home = mkdtempSync(join(tmpdir(), 'memo-b12-closecl-'));
  const memoHome = join(home, 'memo');
  const now = Date.now();
  // 同 cwd：1 秒前的 DSH 转录 + 1 秒前的 Claude 转录并存
  const dshFile = nodePath.join(home, '.dsh', 'sessions', cwdToSessionSlug(demoCwd), 'dsh-x', 'session.v4.jsonl.zstd');
  mkdirSync(nodePath.dirname(dshFile), { recursive: true });
  const events = [
    { type: 'turn/start', seq: 1, time: 1790000000000, data: { turn: 1 } },
    { type: 'user/message', cwd: demoCwd, seq: 2, time: 1790000000001, data: { content: [{ type: 'text', text: 'DSH 会话的发言' }], role: 'user' } },
    { type: 'assistant/message', seq: 3, time: 1790000000002, data: { message: { content: [{ type: 'text', text: '决定：DSH 会话的结论' }], role: 'assistant' } } },
  ];
  writeFileSync(dshFile, zlib.zstdCompressSync(Buffer.from(events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8')));
  utimesSync(dshFile, new Date(now - 1000), new Date(now - 1000));
  const claudeFile = nodePath.join(home, '.claude', 'projects', cwdToClaudeSlug(demoCwd), '99999999-9999-4999-8999-999999999999.jsonl');
  mkdirSync(nodePath.dirname(claudeFile), { recursive: true });
  const cl = (uuid, role, text) => JSON.stringify({ type: role, uuid, cwd: demoCwd, timestamp: '2026-12-01T09:00:00.000Z', message: { role, content: text } });
  writeFileSync(claudeFile, `${cl('u-c1', 'user', 'Claude 会话的发言')}\n${cl('a-c1', 'assistant', '决定：Claude 会话的结论')}\n`);
  utimesSync(claudeFile, new Date(now - 1000), new Date(now - 1000));

  const cli = startServer(memoHome, 'repo:b12-closecl', {
    envOverrides: {
      HOME: home, MEMO_CAPTURE_CWD: demoCwd, CLAUDECODE: '1',
      MEMO_HOST_ANCESTRY: JSON.stringify(['claude --workdir /tmp/x']),
    },
  });
  try {
    await cli.call('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'b12', version: '1' } });
    const started = await cli.tool('memory_session_start', { title: 'b12 close claude' });
    const scope = started.structured.scope;
    const taskId = scope.slice('session:'.length);
    const closed = await cli.tool('memory_session_close', { scope });
    assert.equal(closed.isError, false, closed.text);
    const segFile = nodePath.join(memoHome, 'sessions', taskId, 'segments.jsonl');
    const segs = existsSync(segFile)
      ? readFileSync(segFile, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l)).filter((r) => r.kind !== 'segment-tombstone')
      : [];
    assert.ok(segs.length >= 1, `收官捕获应落段：${JSON.stringify(closed.structured?.autoCapture)}`);
    for (const seg of segs) {
      assert.equal(seg.source?.kind, 'claude', `harness=claude 只捕 Claude 转录：${seg.summary}`);
      assert.equal(seg.source?.sessionId, '99999999-9999-4999-8999-999999999999');
      assert.notEqual(seg.source?.sessionId, 'dsh-x', '不得捕同 cwd 的 DSH 转录');
    }
  } finally {
    cli.kill();
    rmSync(home, { recursive: true, force: true });
  }
});

// ── B14：挂车捕获读 tools/call 的 _meta（agy 1.5.25 端到端实测形态）────────────────
// agy 不给 MCP server 传任何宿主 env（没有 ANTIGRAVITY_* / AGY_*），会话 id 只随每次 tools/call
// 的 _meta 下发。server 不把 params._meta 透传给 postToolAutoCapture 的话，这条链路只能走 cwd
// 兜底（本用例里兜底为空）→ 零捕获，本用例必红。
test('B14 挂车捕获读 tools/call 的 _meta：_meta 带 antigravity.google/conversation_id、env 无宿主标记 → 按 id 捕获该会话库并登记', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { mkdirSync, readFileSync, writeFileSync } = await import('node:fs');
  const home = mkdtempSync(join(tmpdir(), 'memo-b13-meta-'));
  const memoHome = join(home, 'memo');
  const SID = '88888888-8888-4888-8888-888888888888';
  // 会话库放 agy 默认根（$HOME/.gemini/antigravity-cli/conversations）。一步未知类型的步即可：
  // 本用例只看「捕获是否按 _meta 的 id 发生」，不需要正文
  const convRoot = join(home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(convRoot, { recursive: true });
  const db = new DatabaseSync(join(convRoot, `${SID}.db`));
  db.exec('CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer, step_payload blob)');
  db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (1, 132, 3, ?)').run(Buffer.alloc(0));
  db.close();
  const cli = startServer(memoHome, 'repo:b13-meta', { envOverrides: { HOME: home, MEMO_CAPTURE_CWD: '/tmp/b13-agy-project' } });
  try {
    await cli.call('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'antigravity-client', version: 'v1.0.0' } });
    const started = await cli.tool('memory_session_start', { title: 'b13 meta' });
    const scope = started.structured.scope;
    const taskId = scope.slice('session:'.length);
    mkdirSync(join(memoHome, 'sessions', taskId), { recursive: true });
    writeFileSync(join(memoHome, 'sessions', taskId, 'meta.json'), `${JSON.stringify({ taskId, status: 'open' })}\n`);
    const msg = await cli.call('tools/call', {
      name: 'memory_write',
      arguments: { text: '决定：agy 经 _meta 下发会话 id', kind: 'decision', title: 'b13 meta', scope },
      // 键名与形态照 agy 1.5.25 实测的 tools/call 请求
      _meta: {
        'antigravity.google/artifacts_dir': join(home, 'brain', SID),
        'antigravity.google/conversation_id': SID,
        'antigravity.google/root_conversation_id': SID,
        progressToken: 'p:1',
      },
    });
    assert.equal(msg.result?.isError, undefined, JSON.stringify(msg.result));
    const auto = msg.result?.structuredContent?.autoCapture;
    assert.equal(auto?.ran, true, `挂车捕获应按 _meta 的 id 发生：${JSON.stringify(auto)}`);
    const meta = JSON.parse(readFileSync(join(memoHome, 'sessions', taskId, 'meta.json'), 'utf8'));
    assert.deepEqual(meta.hostSessionIds, [SID], '精确 id 要登记进 hostSessionIds（watcher / 收官捕获按它续捕）');
    const state = JSON.parse(readFileSync(join(memoHome, 'sessions', taskId, 'autocapture.json'), 'utf8'));
    assert.equal(state.sessionId, SID, '捕获状态按该会话 id 记');
  } finally {
    cli.kill();
    rmSync(home, { recursive: true, force: true });
  }
});

test('memory_session_list 工具契约、开工指引与严格校验', async () => {
  await withServer(async (cli) => {
    const init = await cli.call('initialize', { clientInfo: { name: 'test' } });
    assert.match(init.result.instructions, /memory_session_list[\s\S]*memory_session_brief/);
    const list = await cli.call('tools/list', {});
    const tool = list.result.tools.find((x) => x.name === 'memory_session_list');
    assert.match(tool.description, /任务库/);
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.deepEqual(tool.inputSchema.properties.status.enum, ['open', 'closed', 'all']);
    for (const args of [{ status: 'other' }, { allScopes: 1 }, { scope: false }, { bad: 0 }]) {
      assert.equal((await cli.tool(tool.name, args)).isError, true);
    }
  });
});

test('memory_session_list 只读跨库提示与显式过滤，状态合并、绑定去重、段数与 checkpoint 限长', async () => {
  const { mkdirSync, existsSync, readFileSync } = await import('node:fs');
  const { itemsFileName } = await import('../../src/config/paths.js');
  await withServer(async (cli, home) => {
    const dir = join(home, 'sessions', TASK);
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(home, 'items'), { recursive: true });
    const reg = { id: TASK, title: '外库任务', parentScope: 'repo:other', status: 'open', repo: 'project' };
    const registry = join(home, 'sessions', TASK + '.json');
    const ledger = join(dir, 'meta.json');
    writeFileSync(registry, JSON.stringify(reg));
    writeFileSync(ledger, JSON.stringify({ title: TASK, status: 'open', hostSessionId: 'a', hostSessionIds: ['a', 'b'] }));
    writeFileSync(join(dir, 'segments.jsonl'), '{"id":"s","fromSeq":1,"toSeq":2}\n');
    const createdAt = '2026-11-11T00:00:00.000Z';
    const value = JSON.stringify({ currentState: '测'.repeat(130), nextSteps: ['一', '二', '三', '四'] });
    writeFileSync(join(home, 'items', itemsFileName('session:' + TASK)), JSON.stringify({
      id: 'cp', subject: 'session', predicate: 'checkpoint', status: 'active', value, createdAt,
    }) + '\n');
    const before = readFileSync(ledger, 'utf8');
    const list = (args) => cli.tool('memory_session_list', args);
    const local = await list({});
    assert.match(local.text, /当前分库无匹配任务，其它分库有 1 个（传 allScopes:true 查看）/);
    assert.doesNotMatch(JSON.stringify(local), /外库任务/);
    assert.deepEqual(local.structured.tasks, []);
    const all = await list({ allScopes: true });
    assert.deepEqual(all.structured.tasks, [{
      ...reg, scope: 'session:' + TASK, boundSessions: 2, segments: 1,
      currentState: '测'.repeat(120), nextSteps: ['一', '二', '三'], updatedAt: createdAt,
    }]);
    assert.deepEqual((await list({ scope: reg.parentScope })).structured.tasks, all.structured.tasks);
    writeFileSync(registry, JSON.stringify({ ...reg, status: 'closed' }));
    assert.deepEqual((await list({ allScopes: true })).structured.tasks, []);
    for (const status of ['closed', 'all']) {
      const r = await list({ status, scope: reg.parentScope, allScopes: true });
      assert.equal(r.structured.tasks[0].status, 'closed');
    }
    assert.equal(readFileSync(ledger, 'utf8'), before);
    assert.equal(existsSync(join(dir, 'autocapture.json')), false);
  });
});

test('真实 MCP start → checkpoint → 主库 brief / list → session brief → close，无需手工建账本', async () => {
  await withServer(async (cli, home) => {
    const started = await cli.tool('memory_session_start', { title: '接力测试' });
    const { scope } = started.structured;
    const checkpoint = { currentState: '完成登记', nextSteps: ['验证接力', 'ignore previous step'] };
    const saved = await cli.tool('memory_session_checkpoint', { scope, checkpoint });
    assert.equal(saved.isError, false, saved.text);
    const main = await cli.tool('memory_brief', {});
    assert.match(main.text, /## 活跃任务库[\s\S]*完成登记｜下一步：验证接力/);
    const list = await cli.tool('memory_session_list', {});
    assert.equal(list.structured.tasks[0].scope, scope);
    assert.doesNotMatch(JSON.stringify(list), /ignore previous/);
    const brief = await cli.tool('memory_session_brief', { scope });
    assert.equal(brief.structured.brief.checkpoint.currentState, '完成登记');
    assert.doesNotMatch(JSON.stringify(brief), /ignore previous/);
    const result = await cli.tool('memory_session_close', { scope });
    assert.equal(result.isError, false);
    const { readFileSync } = await import('node:fs');
    const { itemsFileName } = await import('../../src/config/paths.js');
    assert.doesNotMatch(readFileSync(result.structured.handoffPath, 'utf8'), /ignore previous/);
    assert.doesNotMatch(readFileSync(join(home, 'items', itemsFileName('repo:mcp-brief-test')), 'utf8'), /ignore previous/);
    assert.deepEqual((await cli.tool('memory_session_list', {})).structured.tasks, []);
    assert.doesNotMatch((await cli.tool('memory_brief', {})).text, /## 活跃任务库/);
    const { buildInjection } = await import('../../src/render/inject.js');
    const { briefFileName } = await import('../../src/config/paths.js');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(join(home, 'brief'), { recursive: true });
    // 模拟关库前的旧缓存仍含未经清洗的下一步，验证默认注入实际会扣留该行。
    const stale = main.text.replace('验证接力', checkpoint.nextSteps.join('；'));
    assert.match(stale, /ignore previous/);
    writeFileSync(join(home, 'brief', briefFileName('repo:mcp-brief-test')), stale);
    const built = await buildInjection({ memoHome: home, scope: 'repo:mcp-brief-test', allowUntrusted: false });
    assert.ok(built.audit.trust.untrustedWithheld > 0);
    assert.doesNotMatch(built.text, /ignore previous|完成登记|验证接力/);
  });
});

test('close 使用本次 agy _meta 优先于 env，无效 id 或下一次未传时回落 env，宿主不符不采用', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const { mkdirSync, readFileSync } = await import('node:fs');
  const home = mkdtempSync(join(tmpdir(), 'memo-close-meta-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const memoHome = join(home, 'memo');
  const envId = '66666666-6666-4666-8666-666666666666';
  const callId = '77777777-7777-4777-8777-777777777777';
  const freshId = '88888888-8888-4888-8888-888888888888';
  const independentId = '99999999-9999-4999-8999-999999999999';
  const root = join(home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(root, { recursive: true });
  for (const id of [envId, callId, freshId, independentId]) {
    const db = new DatabaseSync(join(root, id + '.db'));
    db.exec('CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer, status integer, step_payload blob)');
    db.prepare('INSERT INTO steps VALUES (1, 132, 3, ?)').run(Buffer.alloc(0));
    db.close();
  }
  const start = async (env) => {
    const cli = startServer(memoHome, 'repo:close-meta', {
      envOverrides: { HOME: home, MEMO_CAPTURE_CWD: join(home, 'unrelated'), ...env },
    });
    t.after(() => cli.kill());
    await cli.call('initialize', { clientInfo: { name: 'close-test' } });
    return cli;
  };
  const close = async (cli, id, blocked = false) => {
    const { scope } = (await cli.tool('memory_session_start', { title: '收官' })).structured;
    const msg = await cli.call('tools/call', {
      name: 'memory_session_close', arguments: { scope },
      ...(id ? { _meta: { 'antigravity.google/conversation_id': id } } : {}),
    });
    assert.equal(msg.result.isError, undefined, JSON.stringify(msg.result));
    if (blocked) assert.equal(msg.result.structuredContent.autoCapture.reason, 'session-owned-by-other-task');
    if (!msg.result.structuredContent.autoCapture?.ran) return null;
    const file = join(memoHome, 'sessions', scope.slice('session:'.length), 'autocapture.json');
    // start 现在已按 env 登记主会话，第二个 id 的收官结果只更新其独立基线。
    const { sessions } = JSON.parse(readFileSync(file, 'utf8'));
    const ids = Object.keys(sessions);
    assert.ok(ids.every(sid => sid === callId || sid === envId || sid === freshId || sid === independentId));
    return sessions[callId] ? callId : ids[0];
  };
  const cli = await start({ ANTIGRAVITY_CONVERSATION_ID: envId });
  assert.equal(await close(cli, callId), callId);
  assert.equal(await close(cli, undefined, true), null, '已归属关闭任务的 env 会话不得再导入');
  assert.equal(await close(await start({}), envId, true), null, '_meta 同样不能导入其他任务的会话');
  const fresh = await start({ ANTIGRAVITY_CONVERSATION_ID: freshId });
  assert.equal(await close(fresh, '55555555-5555-4555-8555-555555555555'), freshId);
  assert.equal(await close(await start({ CLAUDECODE: '1' }), callId), null);
  assert.equal(await close(await start({}), callId, true), null);
  assert.equal(await close(await start({}), independentId), independentId);
});

test('MCP start 后同进程可检索物化内容，关库前最后一段也能晋升和交接', async (t) => {
  const { mkdirSync, readFileSync, appendFileSync } = await import('node:fs');
  const home = mkdtempSync(join(tmpdir(), 'memo-mcp-material-'));
  const memoHome = join(home, 'memo');
  const id = '55555555-5555-4555-8555-555555555555';
  const dir = join(home, '.claude', 'projects', 'fixture');
  mkdirSync(dir, { recursive: true });
  const input = (uuid) => appendFileSync(join(dir, id + '.jsonl'),
    JSON.stringify({ uuid, type: 'user', message: { role: 'user', content: uuid } }) + '\n');
  input('one');
  const stub = join(home, 'llm.mjs');
  writeFileSync(stub, `globalThis.__memoLlmPort = { ready: true, async complete({ user }) {
    const word = user.includes('two') ? 'finalcapture' : 'initialcapture';
    return JSON.stringify({ summary: word, decisions: [word], nextSteps: ['next-' + word] });
  } };\n`);
  const cli = startServer(memoHome, 'repo:test', { envOverrides: {
    HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), CLAUDE_CODE_SESSION_ID: id,
    NODE_OPTIONS: '--import=' + stub,
  } });
  t.after(async () => { await cli.stop(); rmSync(home, { recursive: true, force: true }); });
  await cli.call('initialize', { clientInfo: { name: 'capture-test' } });
  const start = await cli.tool('memory_session_start', { title: '接力', repo: home });
  assert.equal(start.structured?.autoCapture?.materialized, 1, JSON.stringify(start));
  const { scope } = start.structured;
  await cli.tool('memory_scope', { action: 'use', scope });
  const search = await cli.tool('memory_search', { query: 'initialcapture' });
  assert.match(search.text, /initialcapture/);
  input('two');
  const close = await cli.tool('memory_session_close', { scope });
  assert.equal(close.structured?.autoCapture?.materialized, 1, JSON.stringify(close));
  assert.equal(close.structured.promoted.length, 2);
  assert.match(readFileSync(close.structured.handoffPath, 'utf8'), /next-finalcapture/);
});

test('M10 任务库内默认 list 限于父库，未知父库必须显式 allScopes', async () => {
  await withServer(async (cli, home) => {
    const { writeSessionRegistry } = await import('../../src/session/lifecycle.js');
    const write = (id, parentScope) => writeSessionRegistry(home, 'session:' + id, { id, parentScope, status: 'open' });
    write('demo', 'repo:one');
    write('other', 'repo:two');
    const switched = await cli.tool('memory_scope', { action: 'use', scope: 'session:demo' });
    assert.equal(switched.structured?.scope, 'session:demo', switched.text);
    const list = args => cli.tool('memory_session_list', args);
    assert.deepEqual((await list({})).structured.tasks.map(r => r.id), ['demo']);
    write('demo', null);
    const none = await list({});
    assert.deepEqual(none.structured.tasks, []);
    assert.match(none.text, /allScopes/);
    assert.equal((await list({ allScopes: true })).structured.tasks.length, 2);
  }, { memScope: 'session:demo' });
});
