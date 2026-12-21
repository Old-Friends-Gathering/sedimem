// tests/unit/auto-capture.test.js — MCP 挂车自动捕获 + close 捕获（issue #223）
// 临时 MEMO_HOME + 伪转录树，captureTaskImpl 注入（不真解压 zstd、不真写段）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  AUTO_CAPTURE_TOOLS,
  captureOnCloseEnabled,
  decideAutoCapture,
  isAutoCaptureCandidateTool,
  maybeAutoCapture,
  postToolAutoCapture,
  readAutoCaptureState,
  startAutoCaptureWatcher,
} from '../../src/session/auto-capture.js';
import { cwdToSessionSlug } from '../../src/session/transcript.js';
import { cwdToClaudeSlug } from '../../src/session/transcript-claude.js';

import { zstdCompressSync } from 'node:zlib';

// 固定压缩后字节数，保证增长量测试与真实 DSH 发现走同一路径。
function dshBytes(size, cwd) {
  const frame = zstdCompressSync(JSON.stringify({ type: 'user/message', cwd, data: { text: '用户消息' } }) + '\n');
  return Buffer.concat([frame, Buffer.alloc(size - frame.length)]);
}

const BASE_POLICY = {
  session: {
    ledger: {
      enabled: true,
      captureOnClose: true,
      autoCapture: { enabled: true, captureTokens: 1000, bytesPerToken: 1, minIntervalMs: 60_000, cooldownMs: 5_000 },
    },
  },
};

function makeFixture() {
  const memoHome = mkdtempSync(path.join(tmpdir(), 'sedimem-autocap-'));
  const cwd = mkdtempSync(path.join(tmpdir(), 'sedimem-autocap-cwd-'));
  const sessionsRoot = path.join(memoHome, 'dsh-sessions');
  const slug = cwdToSessionSlug(cwd);
  const txFile = path.join(sessionsRoot, slug, 'sess-1', 'session.v4.jsonl.zstd');
  mkdirSync(path.dirname(txFile), { recursive: true });
  writeFileSync(txFile, dshBytes(2000, cwd));
  // B10：转录 mtime 对齐夹具 clock（1_000_000）——cwd 兜底时限（[now-90s, now+1h]）按同一时钟域判定
  const fixedWhen = new Date(1_000_000);
  utimesSync(txFile, fixedWhen, fixedWhen);
  // 账本目录已存在（挂车捕获只维护已有账本）：segments.jsonl 是账本存在标记之一
  mkdirSync(path.join(memoHome, 'sessions', '20261114-2222-fix'), { recursive: true });
  writeFileSync(path.join(memoHome, 'sessions', '20261114-2222-fix', 'segments.jsonl'), '');
  writeFileSync(path.join(memoHome, 'sessions', '20261114-2222-fix', 'meta.json'), JSON.stringify({ status: 'open' }));
  const calls = [];
  const captureTaskImpl = async (args) => {
    calls.push(args);
    return { created: 1, skipped: 0, segments: [{ fromSeq: 1, toSeq: 2, summary: 'x', source: { kind: 'dsh', sessionId: 'sess-1' } }] };
  };
  const clock = { nowMs: () => 1_000_000 };
  const base = { memoHome, taskId: '20261114-2222-fix', cwd, sessionsRoot, policy: BASE_POLICY, clock, captureTaskImpl };
  return { memoHome, cwd, sessionsRoot, txFile, calls, clock, base };
}

test('maybeAutoCapture: 首次运行（账本在、转录在、无状态）→ 捕获并写状态', async () => {
  const f = makeFixture();
  // 显式 sessionId（模拟 bind 后的探测），并断言它透传到 captureTask（issue #230）
  const r = await maybeAutoCapture({ ...f.base, sessionId: 'sess-1' });
  assert.equal(r.ran, true);
  assert.equal(r.reason, 'first-run');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].mode, 'rules', '自动捕获必须 rules 模式（零 token）');
  assert.equal(f.calls[0].taskId, '20261114-2222-fix');
  assert.equal(f.calls[0].sessionId, 'sess-1', 'sessionId 必须透传 captureTask（bind 探测的意义，issue #230）');
  const st = readAutoCaptureState(f.memoHome, '20261114-2222-fix');
  assert.ok(st, '状态文件已写');
  assert.equal(st.mtimeMs > 0, true);
  assert.equal(st.size, 2000);
  assert.equal(st.lastSuccessAt, 1_000_000);
  assert.equal(st.sessionId, 'sess-1');
  const raw = readFileSync(path.join(f.memoHome, 'sessions', '20261114-2222-fix', 'autocapture.json'), 'utf8');
  assert.ok(raw.endsWith('\n'), '状态文件尾换行（Q8）');
  rmSync(f.memoHome, { recursive: true, force: true });
  rmSync(f.cwd, { recursive: true, force: true });
});

test('maybeAutoCapture: 转录未变 → unchanged 不捕获', async () => {
  const f = makeFixture();
  await maybeAutoCapture(f.base);
  f.calls.length = 0;
  const r = await maybeAutoCapture(f.base);
  assert.equal(r.ran, false);
  assert.equal(r.reason, 'unchanged');
  assert.equal(f.calls.length, 0);
  rmSync(f.memoHome, { recursive: true, force: true });
  rmSync(f.cwd, { recursive: true, force: true });
});

test('maybeAutoCapture: 增长低于阈值且间隔未到 → below-threshold', async () => {
  const f = makeFixture();
  await maybeAutoCapture(f.base);
  f.calls.length = 0;
  writeFileSync(f.txFile, dshBytes(2100, f.cwd)); // 增长 100 < 阈值 captureTokens(1000)×bytesPerToken(1)
  utimesSync(f.txFile, new Date(1_000_000), new Date(1_000_000)); // B10：mtime 对齐夹具时钟（时限判定同一时钟域）
  const clock2 = { nowMs: () => 1_000_000 + 6_000 }; // 过 cooldown(5s) 但未到 interval(60s)
  const r = await maybeAutoCapture({ ...f.base, clock: clock2 });
  assert.equal(r.ran, false);
  assert.equal(r.reason, 'below-threshold');
  assert.equal(f.calls.length, 0);
  rmSync(f.memoHome, { recursive: true, force: true });
  rmSync(f.cwd, { recursive: true, force: true });
});

test('maybeAutoCapture: 增长小但间隔已到 → 不再按 interval 兜底，必须等 30k 阈值', async () => {
  const f = makeFixture();
  await maybeAutoCapture(f.base);
  f.calls.length = 0;
  writeFileSync(f.txFile, dshBytes(2100, f.cwd));
  utimesSync(f.txFile, new Date(1_000_000), new Date(1_000_000)); // B10：mtime 对齐夹具时钟
  const clock2 = { nowMs: () => 1_000_000 + 61_000 };
  const r = await maybeAutoCapture({ ...f.base, clock: clock2 });
  assert.equal(r.ran, false);
  assert.equal(r.reason, 'below-threshold');
  assert.equal(f.calls.length, 0);
  rmSync(f.memoHome, { recursive: true, force: true });
  rmSync(f.cwd, { recursive: true, force: true });
});

test('maybeAutoCapture: 增长达阈值 → 立即捕获（不等间隔，过 cooldown 即可）', async () => {
  const f = makeFixture();
  await maybeAutoCapture(f.base);
  f.calls.length = 0;
  writeFileSync(f.txFile, dshBytes(6000, f.cwd)); // 增长 4000 ≥ 阈值 1000
  utimesSync(f.txFile, new Date(1_000_000), new Date(1_000_000)); // B10：mtime 对齐夹具时钟
  const clock2 = { nowMs: () => 1_000_000 + 6_000 }; // 过 cooldown(5s)
  const r = await maybeAutoCapture({ ...f.base, clock: clock2 });
  assert.equal(r.ran, true);
  assert.equal(r.reason, 'threshold-reached');
  assert.equal(f.calls.length, 1);
  rmSync(f.memoHome, { recursive: true, force: true });
  rmSync(f.cwd, { recursive: true, force: true });
});

test('maybeAutoCapture: 冷却期内 → cooldown；force 绕过', async () => {
  const f = makeFixture();
  await maybeAutoCapture(f.base);
  f.calls.length = 0;
  writeFileSync(f.txFile, dshBytes(8000, f.cwd));
  utimesSync(f.txFile, new Date(1_000_000), new Date(1_000_000)); // B10：mtime 对齐夹具时钟
  const r = await maybeAutoCapture(f.base); // 距上次成功 < cooldownMs(5s)
  assert.equal(r.ran, false);
  assert.equal(r.reason, 'cooldown');
  const r2 = await maybeAutoCapture({ ...f.base, force: true });
  assert.equal(r2.ran, true);
  rmSync(f.memoHome, { recursive: true, force: true });
  rmSync(f.cwd, { recursive: true, force: true });
});

test('maybeAutoCapture: 无账本目录（非 force）→ no-ledger；force 也拒绝已删除任务', async () => {
  const f = makeFixture();
  const r = await maybeAutoCapture({ ...f.base, taskId: '20991231-noledger' });
  assert.equal(r.ran, false);
  assert.equal(r.reason, 'no-ledger');
  assert.equal(f.calls.length, 0);
  const r2 = await maybeAutoCapture({ ...f.base, taskId: '20991231-noledger', force: true });
  assert.equal(r2.ran, false);
  assert.equal(r2.code, 'E_NOT_FOUND');
  rmSync(f.memoHome, { recursive: true, force: true });
  rmSync(f.cwd, { recursive: true, force: true });
});

test('maybeAutoCapture: 无转录 → no-transcript；策略关 → disabled（优先于一切）', async () => {
  const f = makeFixture();
  const r = await maybeAutoCapture({ ...f.base, sessionsRoot: path.join(f.memoHome, 'absent') });
  assert.equal(r.ran, false);
  assert.equal(r.reason, 'no-transcript');
  const off = { session: { ledger: { enabled: true, autoCapture: { enabled: false } } } };
  const r2 = await maybeAutoCapture({ ...f.base, policy: off, force: true });
  assert.equal(r2.ran, false);
  assert.equal(r2.reason, 'disabled');
  rmSync(f.memoHome, { recursive: true, force: true });
  rmSync(f.cwd, { recursive: true, force: true });
});

test('maybeAutoCapture: 捕获失败 fail-closed（不抛错、记录 reason=error、更新 lastAttemptAt）', async () => {
  const f = makeFixture();
  const boom = async () => { const e = new Error('zstd broken'); e.code = 'E_TRANSCRIPT_UNAVAILABLE'; throw e; };
  const r = await maybeAutoCapture({ ...f.base, captureTaskImpl: boom });
  assert.equal(r.ran, false);
  assert.equal(r.reason, 'error');
  assert.equal(r.code, 'E_TRANSCRIPT_UNAVAILABLE');
  const st = readAutoCaptureState(f.memoHome, '20261114-2222-fix');
  assert.equal(st.lastAttemptAt, 1_000_000, '失败也记尝试时间（防抖）');
  assert.equal(st.lastSuccessAt, undefined, '成功时间未写');
  rmSync(f.memoHome, { recursive: true, force: true });
  rmSync(f.cwd, { recursive: true, force: true });
});

test('decideAutoCapture: 无状态 → first-run；显式 unchanged/below-threshold 分支', () => {
  const f = makeFixture();
  const probe = { mtimeMs: 111, size: 500, sessionId: 's1' };
  const d1 = decideAutoCapture({ memoHome: f.memoHome, taskId: '20261114-2222-fix', state: null, probe, policy: BASE_POLICY, clock: { nowMs: () => 10_000 }, force: false });
  assert.equal(d1.ok, true);
  assert.equal(d1.reason, 'first-run');
  const d2 = decideAutoCapture({ memoHome: f.memoHome, taskId: '20261114-2222-fix', state: { mtimeMs: 111, size: 500, lastSuccessAt: 5_000 }, probe, policy: BASE_POLICY, clock: { nowMs: () => 10_000 }, force: false });
  assert.equal(d2.ok, false);
  assert.equal(d2.reason, 'unchanged');
  const d3 = decideAutoCapture({
    memoHome: f.memoHome, taskId: '20261114-2222-fix',
    state: { mtimeMs: 111, size: 400, lastSuccessAt: 4_000 },
    probe, policy: BASE_POLICY, clock: { nowMs: () => 10_000 }, force: false,
  });
  assert.equal(d3.ok, false);
  assert.equal(d3.reason, 'below-threshold');
  rmSync(f.memoHome, { recursive: true, force: true });
  rmSync(f.cwd, { recursive: true, force: true });
});

test('路由：session scope + 候选工具才挂车；其他 scope/工具 → null', async () => {
  const f = makeFixture();
  assert.equal(isAutoCaptureCandidateTool('memory_write'), true);
  assert.equal(isAutoCaptureCandidateTool('memory_session_checkpoint'), true);
  assert.equal(isAutoCaptureCandidateTool('memory_scope'), false);
  assert.equal(AUTO_CAPTURE_TOOLS.has('memory_session_close'), false, 'close 不走挂车层（捕获在其 handler 内部执行）');

  // B12：overrides 未带 env 时宿主判定读 process.env（本文件跑在 node --test 下时祖先链里
  // 有真实宿主）——统一注入不含宿主的中性祖先链，让结果与运行环境无关（envOnly）。
  const ancestry = ['/bin/sh scripts/sedimem-run.sh mcp', 'node versions/v1.4/src/mcp/server.js'];

  // 路由测试显式注入 sessionId（不读 DSH_SESSION_ID，避免测试环境泄漏）
  const hit = await postToolAutoCapture({
    state: { scope: 'session:20261114-2222-fix' },
    toolName: 'memory_write',
    overrides: { ...f.base, sessionId: 'sess-1', ancestry },
  });
  assert.equal(hit?.ran, true, 'session scope + memory_write → 触发挂车捕获');

  const miss1 = await postToolAutoCapture({ state: { scope: 'repo:sedimem' }, toolName: 'memory_write', overrides: f.base });
  assert.equal(miss1, null, '非 session scope 不触发');
  const miss2 = await postToolAutoCapture({ state: { scope: 'session:20261114-2222-fix' }, toolName: 'memory_scope', overrides: f.base });
  assert.equal(miss2, null, '非候选工具不触发');
  // 连接级 scope 是分库、调用参数显式带 session scope → 仍触发（memory_write scope: 参数场景）
  const viaArgs = await postToolAutoCapture({
    state: { scope: 'repo:sedimem' },
    toolName: 'memory_write',
    args: { scope: 'session:20261114-2222-fix' },
    overrides: { ...f.base, sessionId: 'sess-1', force: true, ancestry },
  });
  assert.equal(viaArgs?.ran, true, '参数 scope=session:* 优先于连接级 scope');
  // memory_session_* 的 --task 参数形态同样生效
  const viaTask = await postToolAutoCapture({
    state: { scope: 'repo:sedimem' },
    toolName: 'memory_session_status',
    args: { task: '20261114-2222-fix' },
    overrides: { ...f.base, sessionId: 'sess-1', force: true, ancestry },
  });
  assert.equal(viaTask?.ran, true, '参数 task=<taskId> → session:<task>');
  // 参数给了非 session scope → 回退连接级（repo）→ 不触发
  const viaBadArgs = await postToolAutoCapture({
    state: { scope: 'repo:sedimem' },
    toolName: 'memory_write',
    args: { scope: 'repo:other' },
    overrides: { ...f.base, ancestry },
  });
  assert.equal(viaBadArgs, null, '非 session 参数 scope 回退连接级判定');
  rmSync(f.memoHome, { recursive: true, force: true });
  rmSync(f.cwd, { recursive: true, force: true });
});

test('captureOnCloseEnabled 读取策略；disabled 时 close 捕获跳过', async () => {
  assert.equal(captureOnCloseEnabled(BASE_POLICY), true);
  const f = makeFixture();
  const off = { session: { ledger: { enabled: true, captureOnClose: false, autoCapture: { enabled: true } } } };
  const r = await maybeAutoCapture({ ...f.base, policy: off, force: true, captureOnClose: true });
  assert.equal(r.ran, false);
  assert.equal(r.reason, 'capture-on-close-disabled');
  rmSync(f.memoHome, { recursive: true, force: true });
  rmSync(f.cwd, { recursive: true, force: true });
});

test('bind：meta.json.hostSessionId 优先于 cwd slug；cwd 不匹配时绑定仍命中', async () => {
  const { bindSession } = await import('../../src/session/ledger.js');
  const { readBoundSessionId } = await import('../../src/session/auto-capture.js');
  const f = makeFixture();
  // 转录 sess-9 挂在与 cwd 无关的 slug 目录下（模拟 server 进程 cwd 不是会话目录）
  const tx9 = path.join(f.sessionsRoot, 'unrelated-slug', 'sess-9', 'session.v4.jsonl.zstd');
  mkdirSync(path.dirname(tx9), { recursive: true });
  writeFileSync(tx9, 'y'.repeat(3000));
  const otherCwd = mkdtempSync(path.join(tmpdir(), 'sedimem-autocap-other-'));

  // ① 无绑定：cwd slug 与所有目录都不匹配 → no-transcript（fail-closed，不猜）
  const r0 = await maybeAutoCapture({ ...f.base, cwd: otherCwd, captureTaskImpl: f.base.captureTaskImpl });
  assert.equal(r0.ran, false);
  assert.equal(r0.reason, 'no-transcript');

  // ② 绑定后：按 hostSessionId 精确命中（cwd mismatch 无影响）
  bindSession({ memoHome: f.memoHome, taskId: '20261114-2222-fix', hostSessionId: 'sess-9' });
  assert.equal(readBoundSessionId(f.memoHome, '20261114-2222-fix'), 'sess-9');
  const r1 = await maybeAutoCapture({ ...f.base, cwd: otherCwd, captureTaskImpl: f.base.captureTaskImpl });
  assert.equal(r1.ran, true, '绑定 id 命中转录 → 捕获');
  assert.equal(f.calls.at(-1)?.taskId, '20261114-2222-fix');
  rmSync(f.memoHome, { recursive: true, force: true });
  rmSync(f.cwd, { recursive: true, force: true });
  rmSync(otherCwd, { recursive: true, force: true });
});

test('bind：空串/缺失 meta/坏 JSON → readBoundSessionId 返回 null；bindSession 校验与 E_NOT_FOUND', async () => {
  const { bindSession } = await import('../../src/session/ledger.js');
  const { readBoundSessionId } = await import('../../src/session/auto-capture.js');
  const f = makeFixture();
  assert.equal(readBoundSessionId(f.memoHome, '20261114-2222-fix'), null, '无 meta → null');
  writeFileSync(path.join(f.memoHome, 'sessions', '20261114-2222-fix', 'meta.json'), 'not-json');
  assert.equal(readBoundSessionId(f.memoHome, '20261114-2222-fix'), null, '坏 meta → null');
  bindSession({ memoHome: f.memoHome, taskId: '20261114-2222-fix', hostSessionId: '  sess-x  ' });
  assert.equal(readBoundSessionId(f.memoHome, '20261114-2222-fix'), 'sess-x', 'trim 后写入');
  assert.throws(() => bindSession({ memoHome: f.memoHome, taskId: '20261114-2222-fix', hostSessionId: '  ' }), /E_INVALID_ARG|非空/);
  assert.throws(() => bindSession({ memoHome: f.memoHome, taskId: '99999999-absent', hostSessionId: 'a' }), /E_NOT_FOUND|不存在/);
  rmSync(f.memoHome, { recursive: true, force: true });
  rmSync(f.cwd, { recursive: true, force: true });
});

test('maybeAutoCapture: policy llmMode=llm → mode=llm + 注入 llmPort（用户要求 llm 录入）', async () => {
  const f = makeFixture();
  const fakePort = { ready: () => true, derive: async () => ({}) };
  const policy = JSON.parse(JSON.stringify(f.base.policy));
  policy.session.ledger.llmMode = 'llm';
  const r = await maybeAutoCapture({ ...f.base, policy, sessionId: 'sess-1', llmPort: fakePort });
  assert.equal(r.ran, true);
  assert.equal(f.calls[0].mode, 'llm', 'llmMode=llm 时自动捕获必须用 llm 模式');
  assert.equal(f.calls[0].llmPort, fakePort, 'ready 的 llmPort 必须透传 captureTask');
});

test('maybeAutoCapture: llmPort 未 ready → 不透传（captureTask 内部回落 rules，fail-closed）', async () => {
  const f = makeFixture();
  const policy = JSON.parse(JSON.stringify(f.base.policy));
  policy.session.ledger.llmMode = 'llm';
  const notReady = { ready: () => false };
  const r = await maybeAutoCapture({ ...f.base, policy, sessionId: 'sess-1', llmPort: notReady });
  assert.equal(r.ran, true);
  assert.equal(f.calls[0].mode, 'llm', 'mode 仍按 policy');
  assert.equal(f.calls[0].llmPort, undefined, '未就绪的 llmPort 不得透传');
});

// #313：仓库 policy 的 llm.provider=none，本机靠 MEMO_LLM_* 环境变量开启——自动捕获必须与 service 一样
// 套环境变量覆盖再建端口（曾直接用仓库 policy 建端口 → 恒未就绪 → 全部回落 rules）。
// 密钥用 env 哨兵，不读真实 ~/.config/sedimem/llm-key（经端口的测试一律如此）。
test('maybeAutoCapture: 未注入端口时按 MEMO_LLM_* 环境变量建端口（#313）', async () => {
  const f = makeFixture();
  const policy = JSON.parse(JSON.stringify(f.base.policy));
  policy.session.ledger.llmMode = 'llm';
  policy.llm = { ...policy.llm, provider: 'none', egress: 'local-only', apiKey: '' };
  const env = {
    MEMO_LLM_PROVIDER: 'openai-compatible', MEMO_LLM_BASE_URL: 'https://llm.invalid/v4',
    MEMO_LLM_MODEL: 'm-313', MEMO_LLM_API_KEY: 'sentinel-313',
  };
  const r = await maybeAutoCapture({ ...f.base, policy, sessionId: 'sess-1', env });
  assert.equal(r.ran, true);
  assert.equal(f.calls[0].mode, 'llm');
  const port = f.calls[0].llmPort;
  assert.ok(port, '环境变量开启了 LLM，端口必须就绪并透传');
  assert.equal(port.ready, true);
  assert.equal(port.provider, 'openai-compatible');
  assert.equal(port.model, 'm-313');
  // 没有环境变量 → 仍按仓库 policy（provider=none）不透传，回落 rules 的行为不变
  const g = makeFixture();
  await maybeAutoCapture({ ...g.base, policy, sessionId: 'sess-1', env: {} });
  assert.equal(g.calls[0].llmPort, undefined);
});

// —— 未知宿主兜底链的末位：DSH cwd slug（docs/06 绑定顺序 ③，v1.4.x 起就有，不得被 cwd 兜底改写删掉）——
// 与 Codex / Claude / agy 兜底同受两道限制：mtime 必须在 now - cwdFallbackMaxAgeMs 之后；猜测不登记。
const NOW_MS = 1_000_000; // makeFixture 的 clock 固定值
const CWD_B10 = '/tmp/sedimem-b10-fixture-project';

function hermeticRoots(f) {
  const empty = mkdtempSync(path.join(tmpdir(), 'sedimem-autocap-empty-'));
  return { ...f.base, env: {}, codexRoot: path.join(empty, 'codex'), claudeRoot: path.join(empty, 'claude'), agyRoot: path.join(empty, 'agy'), agySummariesDb: path.join(empty, 'agy.sqlite') };
}

function hostIds(f) {
  const file = path.join(f.memoHome, 'sessions', '20261114-2222-fix', 'meta.json');
  if (!existsSync(file)) return [];
  const meta = JSON.parse(readFileSync(file, 'utf8'));
  return Array.isArray(meta.hostSessionIds) ? meta.hostSessionIds : [];
}

test('兜底链末位：无宿主 env + 时限内的 DSH 转录 → 捕获一次，但不登记', async () => {
  const f = makeFixture();
  utimesSync(f.txFile, NOW_MS / 1000, NOW_MS / 1000);
  const res = await postToolAutoCapture({ state: { scope: 'session:20261114-2222-fix' }, toolName: 'memory_write', overrides: hermeticRoots(f) });
  assert.equal(res?.ran, true, `应捕获，实际 ${JSON.stringify(res)}`);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].sessionId, 'sess-1', '按 cwd slug 猜出的会话 id 透传给捕获');
  assert.equal(f.calls[0].sourceKind, 'dsh');
  assert.deepEqual(hostIds(f), [], '猜测的 id 不得写进 hostSessionIds');
  rmSync(f.memoHome, { recursive: true, force: true });
  rmSync(f.cwd, { recursive: true, force: true });
});

test('兜底链末位：DSH 转录超过时限（now - cwdFallbackMaxAgeMs - 1）→ 不捕获', async () => {
  const f = makeFixture();
  const stale = (NOW_MS - 90_001) / 1000;
  utimesSync(f.txFile, stale, stale);
  const res = await postToolAutoCapture({ state: { scope: 'session:20261114-2222-fix' }, toolName: 'memory_write', overrides: hermeticRoots(f) });
  assert.equal(res, null, `超时限不应捕获，实际 ${JSON.stringify(res)}`);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(hostIds(f), []);
  rmSync(f.memoHome, { recursive: true, force: true });
  rmSync(f.cwd, { recursive: true, force: true });
});

// ── B10：cwd 兜底时限扩到全部无会话 id 的路径（周期扫描 / 收官捕获），并加上界 ──
const B10_NOW = 10_000_000; // maybeAutoCapture 的注入 now（毫秒）

/** 无绑定 id的账本夹具：模拟周期扫描（watcher → maybeAutoCapture 不带 sessionId）。 */
function b10Fixture(mtimeMs) {
  const memoHome = mkdtempSync(path.join(tmpdir(), 'sedimem-b10-ac-'));
  const cwd = mkdtempSync(path.join(tmpdir(), 'sedimem-b10-cwd-'));
  const sessionsRoot = path.join(memoHome, 'dsh-sessions');
  const slug = cwdToSessionSlug(cwd);
  const txFile = path.join(sessionsRoot, slug, 'sess-1', 'session.v4.jsonl.zstd');
  mkdirSync(path.dirname(txFile), { recursive: true });
  writeFileSync(txFile, dshBytes(3000, cwd));
  mkdirSync(path.join(memoHome, 'sessions', '20261114-2222-fix'), { recursive: true });
  writeFileSync(path.join(memoHome, 'sessions', '20261114-2222-fix', 'segments.jsonl'), '');
  writeFileSync(path.join(memoHome, 'sessions', '20261114-2222-fix', 'meta.json'), JSON.stringify({ status: 'open' }));
  const when = new Date(mtimeMs);
  utimesSync(txFile, when, when);
  const calls = [];
  const captureTaskImpl = async (args) => {
    calls.push(args);
    return { created: 1, skipped: 0, segments: [{ source: { kind: 'dsh', sessionId: 'sess-1' } }] };
  };
  return {
    memoHome, cwd, sessionsRoot, txFile, calls,
    base: { memoHome, taskId: '20261114-2222-fix', cwd, sessionsRoot, policy: BASE_POLICY, clock: { nowMs: () => B10_NOW }, captureTaskImpl, now: B10_NOW },
  };
}

test('B10 周期扫描：无绑定会话 + 刚写入的 DSH 转录 → 照常捕获', async () => {
  const f = b10Fixture(B10_NOW - 1000);
  const r = await maybeAutoCapture(f.base); // 不带 sessionId（watcher 的调用形态）
  assert.equal(r.ran, true, `应捕获：${JSON.stringify(r)}`);
  assert.equal(f.calls.length, 1);
  rmSync(f.memoHome, { recursive: true, force: true });
  rmSync(f.cwd, { recursive: true, force: true });
});

test('B10 周期扫描：无绑定会话 + 91 秒前的转录 → cwd-fallback-stale 不捕获（旧实现无时限，删时限此用例必红）', async () => {
  const f = b10Fixture(B10_NOW - 91_000);
  const r = await maybeAutoCapture(f.base);
  assert.deepEqual([r.ran, r.reason], [false, 'cwd-fallback-stale'], `实际 ${JSON.stringify(r)}`);
  assert.equal(f.calls.length, 0);
  rmSync(f.memoHome, { recursive: true, force: true });
  rmSync(f.cwd, { recursive: true, force: true });
});

test('B10 收官捕获：有绑定 id、转录 3 小时没动 → 照常捕获（按 id 定位的路径不受时限约束）', async () => {
  const f = b10Fixture(B10_NOW - 3 * 3_600_000);
  const { bindSession } = await import('../../src/session/ledger.js');
  bindSession({ memoHome: f.memoHome, taskId: '20261114-2222-fix', hostSessionId: 'sess-1' });
  const r = await maybeAutoCapture({ ...f.base, force: true, captureOnClose: true });
  assert.equal(r.ran, true, `绑定 id 的收官捕获不受时限：${JSON.stringify(r)}`);
  assert.equal(f.calls.length, 1);
  rmSync(f.memoHome, { recursive: true, force: true });
  rmSync(f.cwd, { recursive: true, force: true });
});

test('B10 收官捕获：无 id + 91 秒前的转录 → cwd-fallback-stale（收官捕获不再豁免）', async () => {
  const f = b10Fixture(B10_NOW - 91_000);
  const r = await maybeAutoCapture({ ...f.base, force: true, captureOnClose: true });
  assert.deepEqual([r.ran, r.reason], [false, 'cwd-fallback-stale']);
  assert.equal(f.calls.length, 0);
  rmSync(f.memoHome, { recursive: true, force: true });
  rmSync(f.cwd, { recursive: true, force: true });
});

test('B10 上界：Codex rollout mtime 未来 6 小时 → 挂车与周期扫描都不捕；未来 30 分钟 → 可捕（删上界此用例必红）', async () => {
  const t = new Date(B10_NOW);
  const yyyy = String(t.getFullYear());
  const mm = String(t.getMonth() + 1).padStart(2, '0');
  const dd = String(t.getDate()).padStart(2, '0');
  const codexSid = '44444444-4444-4444-8444-444444444444';
  const build = (mtimeMs) => {
    const memoHome = mkdtempSync(path.join(tmpdir(), 'sedimem-b10-codex-'));
    const codexRoot = path.join(memoHome, 'codex');
    const codexFile = path.join(codexRoot, yyyy, mm, dd, `rollout-x-${codexSid}.jsonl`);
    mkdirSync(path.dirname(codexFile), { recursive: true });
    writeFileSync(codexFile, `${JSON.stringify({ timestamp: new Date(B10_NOW).toISOString(), type: 'session_meta', payload: { session_id: codexSid, cwd: CWD_B10 } })}\n{"type":"response_item","payload":{"role":"user","content":"用户消息"}}\n`);
    const when = new Date(mtimeMs);
    utimesSync(codexFile, when, when);
    mkdirSync(path.join(memoHome, 'sessions', '20261114-2222-fix'), { recursive: true });
    writeFileSync(path.join(memoHome, 'sessions', '20261114-2222-fix', 'segments.jsonl'), '');
    writeFileSync(path.join(memoHome, 'sessions', '20261114-2222-fix', 'meta.json'), JSON.stringify({ status: 'open' }));
    const calls = [];
    const captureTaskImpl = async (args) => {
      calls.push(args);
      return { created: 1, skipped: 0, segments: [{ source: { kind: args.sourceKind, sessionId: args.sessionId } }] };
    };
    return {
      memoHome, codexRoot, codexFile, calls,
      base: {
        memoHome, taskId: '20261114-2222-fix', cwd: CWD_B10, sessionsRoot: path.join(memoHome, 'absent-dsh'),
        codexRoot, claudeRoot: path.join(memoHome, 'absent-claude'), agyRoot: path.join(memoHome, 'absent-agy'),
        agySummariesDb: path.join(memoHome, 'absent-summaries.db'),
        policy: BASE_POLICY, clock: { nowMs: () => B10_NOW }, captureTaskImpl, now: B10_NOW, env: {},
      },
    };
  };
  // 挂车路径：未来 6h → null（fresh 的未来上界）；未来 30min → 捕获 codex
  const f6 = build(B10_NOW + 6 * 3_600_000);
  const p6 = await postToolAutoCapture({ state: { scope: 'session:20261114-2222-fix', cwd: CWD_B10 }, toolName: 'memory_write', overrides: f6.base });
  assert.equal(p6, null, `未来 6h 的 rollout 不得被挂车捕获：${JSON.stringify(p6)}`);
  assert.equal(f6.calls.length, 0);
  const f30 = build(B10_NOW + 30 * 60_000);
  const p30 = await postToolAutoCapture({ state: { scope: 'session:20261114-2222-fix', cwd: CWD_B10 }, toolName: 'memory_write', overrides: f30.base });
  assert.equal(p30?.ran, true, `未来 30min（抖动余量内）应可捕：${JSON.stringify(p30)}`);
  assert.equal(f30.calls[0].sourceKind, 'codex');
  // 周期扫描路径：未来 6h → cwd-fallback-stale（maybeAutoCapture 的时限含上界）
  const w6 = build(B10_NOW + 6 * 3_600_000);
  const r6 = await maybeAutoCapture(w6.base);
  assert.deepEqual([r6.ran, r6.reason], [false, 'cwd-fallback-stale'], `实际 ${JSON.stringify(r6)}`);
  assert.equal(w6.calls.length, 0);
  for (const f of [f6, f30, w6]) rmSync(f.memoHome, { recursive: true, force: true });
});

test('B10 上界：DSH 转录 mtime 未来 6 小时 → 挂车兜底与周期扫描都不捕（时钟回拨形态）', async () => {
  const f = b10Fixture(B10_NOW + 6 * 3_600_000);
  const empty = mkdtempSync(path.join(tmpdir(), 'sedimem-b10-dsh-empty-'));
  const p = await postToolAutoCapture({
    state: { scope: 'session:20261114-2222-fix', cwd: f.cwd }, toolName: 'memory_write',
    overrides: {
      ...f.base,
      env: {},
      codexRoot: path.join(empty, 'codex'), claudeRoot: path.join(empty, 'claude'),
      agyRoot: path.join(empty, 'agy'), agySummariesDb: path.join(empty, 'agy.sqlite'),
    },
  });
  assert.equal(p, null, `未来 6h 的 DSH 转录不得被挂车兜底捕获：${JSON.stringify(p)}`);
  assert.equal(f.calls.length, 0);
  const r = await maybeAutoCapture(f.base);
  assert.deepEqual([r.ran, r.reason], [false, 'cwd-fallback-stale']);
  rmSync(f.memoHome, { recursive: true, force: true });
  rmSync(f.cwd, { recursive: true, force: true });
  rmSync(empty, { recursive: true, force: true });
});

// ── B12（终审 R3-7）：cwd 兜底按宿主限定（harnessKind）──

/** b10Fixture 之上再放一份同 cwd、同样新鲜的 Claude 转录（两种候选并存时按 harnessKind 择一）。 */
function b12FixtureWithClaude(mtimeMs) {
  const f = b10Fixture(mtimeMs);
  const claudeRoot = path.join(f.memoHome, 'claude-root');
  const claudeFile = path.join(claudeRoot, cwdToClaudeSlug(f.cwd), '22222222-2222-4222-8222-222222222222.jsonl');
  mkdirSync(path.dirname(claudeFile), { recursive: true });
  writeFileSync(claudeFile, `${JSON.stringify({ type: 'user', uuid: 'u-b12', cwd: f.cwd, timestamp: '2026-12-01T09:00:00.000Z', message: { role: 'user', content: 'Claude 会话的发言（合成）' } })}\n`);
  const when = new Date(mtimeMs);
  utimesSync(claudeFile, when, when);
  return { ...f, claudeRoot, claudeFile };
}

test('B12 harnessKind 限定 cwd 兜底：harness=claude 时同 cwd 有新鲜 DSH + Claude 转录 → 只捕 Claude（不传则按 DSH 优先的既有顺序）', async () => {
  const f = b12FixtureWithClaude(B10_NOW - 1000);
  const r = await maybeAutoCapture({ ...f.base, harnessKind: 'claude', claudeRoot: f.claudeRoot });
  assert.equal(r.ran, true, `应捕获：${JSON.stringify(r)}`);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].sourceKind, 'claude', 'harnessKind=claude → 只在 Claude 转录里找');
  assert.equal(f.calls[0].claudeFile, f.claudeFile);
  // 对照：不传 harnessKind（无宿主信息的既有形态）→ 保持 DSH → Codex → Claude → agy 顺序，捕到 DSH
  const f2 = b12FixtureWithClaude(B10_NOW - 1000);
  const r2 = await maybeAutoCapture(f2.base);
  assert.equal(r2.ran, true);
  assert.equal(f2.calls[0].sourceKind, 'dsh', '无 harnessKind → 既有顺序 DSH 优先（行为不变）');
  for (const x of [f, f2]) {
    rmSync(x.memoHome, { recursive: true, force: true });
    rmSync(x.cwd, { recursive: true, force: true });
  }
});

test('B12 harnessKind 未知 kind → no-transcript fail-closed（终审 R3-11 空落地，不回退全宿主扫描）', async () => {
  const f = b10Fixture(B10_NOW - 1000);
  const r = await maybeAutoCapture({ ...f.base, harnessKind: 'nope' });
  assert.deepEqual([r.ran, r.reason], [false, 'no-transcript'], `实际 ${JSON.stringify(r)}`);
  assert.equal(f.calls.length, 0, '不得回退到全宿主扫描去捕 DSH');
  rmSync(f.memoHome, { recursive: true, force: true });
  rmSync(f.cwd, { recursive: true, force: true });
});

test('B12 cwdFallbackMaxAgeMs 非法值（-1）回落默认 90s：1 秒前的转录照常捕获（时限两处空落地 R3-11）', async () => {
  const f = b10Fixture(B10_NOW - 1000);
  const policy = JSON.parse(JSON.stringify(BASE_POLICY));
  policy.session.ledger.autoCapture.cwdFallbackMaxAgeMs = -1;
  const r = await maybeAutoCapture({ ...f.base, policy, harnessKind: 'dsh' });
  assert.equal(r.ran, true, `非法 maxAge 应回落默认 90s 而不是把窗口收成 0：${JSON.stringify(r)}`);
  assert.equal(f.calls.length, 1);
  rmSync(f.memoHome, { recursive: true, force: true });
  rmSync(f.cwd, { recursive: true, force: true });
});

// ── B12（终审 R3-5）：打墓碑失败不静默 ──

test('B12 maybeAutoCapture 成功返回值带 captureTask 的 staleTombstoneErrors（丢弃此字段此用例必红）', async () => {
  const f = makeFixture();
  const impl = async () => ({
    created: 1, skipped: 0,
    segments: [{ source: { kind: 'dsh', sessionId: 'sess-1' } }],
    staleTombstoneErrors: [{ id: 'seg_old1', code: 'E_LOCK_TIMEOUT', message: 'withLock: timed out' }],
  });
  const r = await maybeAutoCapture({ ...f.base, sessionId: 'sess-1', captureTaskImpl: impl });
  assert.equal(r.ran, true);
  assert.deepEqual(r.staleTombstoneErrors, [{ id: 'seg_old1', code: 'E_LOCK_TIMEOUT', message: 'withLock: timed out' }]);
  rmSync(f.memoHome, { recursive: true, force: true });
  rmSync(f.cwd, { recursive: true, force: true });
});

test('B12 watcher：无歧义宿主把 harnessKind 传给 maybeAutoCapture；tombstone 失败时 log 收到含段 id 与错误码的记录', async () => {
  const f = makeFixture();
  // watcher 按 listOpenTaskIds 找 open 任务（meta.json 的 status 字段）——夹具补一个
  writeFileSync(path.join(f.memoHome, 'sessions', '20261114-2222-fix', 'meta.json'), `${JSON.stringify({ taskId: '20261114-2222-fix', status: 'open', hostSessionId: 'sess-1' })}\n`);
  const prevCode = process.env.CLAUDECODE;
  const prevAncestry = process.env.MEMO_HOST_ANCESTRY;
  const watcherCalls = [];
  const logLines = [];
  try {
    // 注入明确的宿主判定输入（与运行环境无关）：env 标记 claude + 祖先链最近宿主 claude
    process.env.CLAUDECODE = '1';
    process.env.MEMO_HOST_ANCESTRY = JSON.stringify(['claude --workdir /tmp/demo-project']);
    const w = startAutoCaptureWatcher({
      memoHome: f.memoHome,
      intervalMs: 60_000,
      policy: BASE_POLICY,
      clock: f.clock,
      maybeImpl: async (args) => {
        watcherCalls.push(args);
        return {
          ran: true, reason: 'forced', created: 0, skipped: 1, segments: 0,
          staleTombstoneErrors: [{ id: 'seg_old1', code: 'E_LOCK_TIMEOUT', message: 'withLock: timed out' }],
        };
      },
      log: (line) => logLines.push(line),
      pidFile: path.join(f.memoHome, 'autocapture-watch.b12.pid'),
    });
    assert.equal(w.started, true);
    for (let i = 0; i < 200 && watcherCalls.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await new Promise((resolve) => setTimeout(resolve, 50)); // tick 的 log 紧跟 maybeImpl 之后落笔
    w.stop();
    assert.ok(watcherCalls.length >= 1, 'watcher 至少跑了一轮 tick');
    assert.equal(watcherCalls[0].harnessKind, 'claude', '无歧义宿主 → harnessKind 透传 maybeAutoCapture');
    const tombLine = logLines.find((l) => l.includes('seg_old1'));
    assert.ok(tombLine, `log 应有墓碑失败记录：${JSON.stringify(logLines)}`);
    assert.ok(tombLine.includes('E_LOCK_TIMEOUT'), 'log 记录含错误码');
  } finally {
    if (prevCode === undefined) delete process.env.CLAUDECODE;
    else process.env.CLAUDECODE = prevCode;
    if (prevAncestry === undefined) delete process.env.MEMO_HOST_ANCESTRY;
    else process.env.MEMO_HOST_ANCESTRY = prevAncestry;
    rmSync(f.memoHome, { recursive: true, force: true });
    rmSync(f.cwd, { recursive: true, force: true });
  }
});

test('B12 watcher：宿主歧义时不传 harnessKind（各任务保持既有全宿主顺序）', async () => {
  const f = makeFixture();
  writeFileSync(path.join(f.memoHome, 'sessions', '20261114-2222-fix', 'meta.json'), `${JSON.stringify({ taskId: '20261114-2222-fix', status: 'open', hostSessionId: 'sess-1' })}\n`);
  const prevDsh = process.env.DSH_SESSION_ID;
  const prevClaude = process.env.CLAUDECODE;
  const prevAncestry = process.env.MEMO_HOST_ANCESTRY;
  const watcherCalls = [];
  try {
    // 自带完整的二义输入（与运行环境无关）：两个宿主的 env 命中 + 无宿主的中性链 → envOnly 多命中 → 歧义
    process.env.DSH_SESSION_ID = 'dsh-x';
    process.env.CLAUDECODE = '1';
    process.env.MEMO_HOST_ANCESTRY = JSON.stringify(['/bin/sh scripts/sedimem-run.sh mcp']);
    const w = startAutoCaptureWatcher({
      memoHome: f.memoHome,
      intervalMs: 60_000,
      policy: BASE_POLICY,
      clock: f.clock,
      maybeImpl: async (args) => {
        watcherCalls.push(args);
        return { ran: false };
      },
      pidFile: path.join(f.memoHome, 'autocapture-watch.b12b.pid'),
    });
    assert.equal(w.started, true);
    for (let i = 0; i < 200 && watcherCalls.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    w.stop();
    assert.ok(watcherCalls.length >= 1);
    assert.equal('harnessKind' in watcherCalls[0], false, '歧义宿主 → 不传 harnessKind');
  } finally {
    if (prevDsh === undefined) delete process.env.DSH_SESSION_ID;
    else process.env.DSH_SESSION_ID = prevDsh;
    if (prevClaude === undefined) delete process.env.CLAUDECODE;
    else process.env.CLAUDECODE = prevClaude;
    if (prevAncestry === undefined) delete process.env.MEMO_HOST_ANCESTRY;
    else process.env.MEMO_HOST_ANCESTRY = prevAncestry;
    rmSync(f.memoHome, { recursive: true, force: true });
    rmSync(f.cwd, { recursive: true, force: true });
  }
});

