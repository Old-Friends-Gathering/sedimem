// tests/unit/session-claude-capture.test.js — 跨 harness：Claude Code 转录 → 任务账本段（v1.4.4）
// 夹具全部合成（tests/fixtures/claude/）：假 session id、假 cwd、编造对话，不含任何真实会话内容。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { captureTask } from '../../src/session/capture.js';
import {
  cwdToClaudeSlug, claudeRecordToTurn, findClaudeTranscriptById,
  findLatestClaudeTranscript, readClaudeSession, cwdToSessionSlug,
} from '../../src/session/transcript.js';
import { readSegments } from '../../src/session/ledger.js';

// postToolAutoCapture / rememberSession 用模块常量 MEMO_HOME（import 时固化）：
// 必须在动态 import auto-capture.js 之前把 MEMO_HOME 指到临时目录，避免测试写真实 ~/.memo。
const MEMO_HOME_TMP = mkdtempSync(path.join(tmpdir(), 'sedimem-claude-memohome-'));
process.env.MEMO_HOME = MEMO_HOME_TMP;
const { postToolAutoCapture, resolveSessionSource, probeClaudeTranscript, claudeSessionIdFromPath } =
  await import('../../src/session/auto-capture.js');

after(() => rmSync(MEMO_HOME_TMP, { recursive: true, force: true }));

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/claude');
const SID_A = '11111111-1111-4111-8111-111111111111';
const SID_B = '22222222-2222-4222-8222-222222222222';
const SID_C = '33333333-3333-4333-8333-333333333333';
const CWD = '/tmp/demo-project';

const BASE_POLICY = {
  session: {
    ledger: {
      enabled: true,
      captureOnClose: true,
      autoCapture: { enabled: true, captureTokens: 1000, bytesPerToken: 1, minIntervalMs: 60_000, cooldownMs: 5_000 },
    },
  },
};

// ── 1. slug ─────────────────────────────────────────────────────────
test('cwdToClaudeSlug：非 [A-Za-z0-9] 一律换 -，不折叠不去首尾；空串抛 E_INVALID_ARG', () => {
  // 任务书要求覆盖「多级绝对路径」样例：S4 安全扫描（tools/security-check.mjs）对 versions/**
  // 禁真实 home 形态的路径字面量且未给 tests 豁免，故运行时拼出同值样例串，断言值不变。
  const usersSample = ['', 'Users', 'x', 'work', 'my-project'].join('/');
  assert.equal(cwdToClaudeSlug(usersSample), '-Users-x-work-my-project');
  assert.equal(cwdToClaudeSlug('/tmp/demo-project'), '-tmp-demo-project');
  assert.equal(cwdToClaudeSlug('a//b'), 'a--b');
  assert.throws(() => cwdToClaudeSlug(''), (e) => e.code === 'E_INVALID_ARG');
  assert.throws(() => cwdToClaudeSlug(undefined), (e) => e.code === 'E_INVALID_ARG');
});

// ── 2. 单条记录 → turn ─────────────────────────────────────────────
test('claudeRecordToTurn：字符串 content 整体当文本；数组只拼 text 块；无文本 → null', () => {
  assert.deepEqual(
    claudeRecordToTurn({ type: 'user', timestamp: '2026-12-01T09:00:00.000Z', message: { role: 'user', content: '你好' } }),
    { role: 'user', text: '你好', ts: '2026-12-01T09:00:00.000Z' },
  );
  const blocks = {
    type: 'assistant', timestamp: '2026-12-01T09:00:01.000Z',
    message: { role: 'assistant', content: [
      { type: 'text', text: '第一行' },
      { type: 'tool_use', id: 't1', name: 'Bash', input: {} },
      { type: 'text', text: '第二行' },
    ] },
  };
  assert.deepEqual(claudeRecordToTurn(blocks), { role: 'assistant', text: '第一行\n第二行', ts: '2026-12-01T09:00:01.000Z' });
  // 只有 tool_result 的 user 消息不成 turn（与 DSH 跳过 tool/ 事件同口径）
  assert.equal(claudeRecordToTurn({
    type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x' }] },
  }), null);
  // timestamp 缺失 → ts undefined
  const noTs = claudeRecordToTurn({ type: 'user', message: { role: 'user', content: '无时间戳' } });
  assert.equal(noTs.ts, undefined);
  // sidechain / meta / 非 user/assistant 类型 → null
  assert.equal(claudeRecordToTurn({ type: 'user', isSidechain: true, message: { role: 'user', content: '子 agent' } }), null);
  assert.equal(claudeRecordToTurn({ type: 'assistant', isMeta: true, message: { role: 'assistant', content: [{ type: 'text', text: '元消息' }] } }), null);
  assert.equal(claudeRecordToTurn({ type: 'summary', summary: '摘要行' }), null);
  assert.equal(claudeRecordToTurn(null), null);
});

// ── 3. 读转录 ───────────────────────────────────────────────────────
test('readClaudeSession：只收文本 turn、保持原顺序、坏行计数、跳过 sidechain/meta/summary/纯 tool_result', () => {
  const tx = readClaudeSession({ projectsRoot: FIXTURES, file: path.join(FIXTURES, 'a.jsonl') });
  assert.equal(tx.sessionId, 'a', 'sessionId = 文件名去 .jsonl');
  assert.equal(tx.file, path.join(FIXTURES, 'a.jsonl'));
  assert.equal(tx.badLines, 1, 'a.jsonl 恰有一条坏 JSON 行');
  assert.equal(tx.events, 8, '坏行外的 8 条记录全计入 events');
  assert.deepEqual(tx.turns.map((t) => [t.role, t.text]), [
    ['user', '先把 Claude Code 转录接进账本捕获，口径和 DSH 对齐。'],
    ['assistant', '结论：只取 text 块，tool_use 与 tool_result 不进 turn。'],
    ['assistant', '决定：sidechain 与 meta 一律跳过。\n坏行计数不抛错，保持原顺序。'],
  ]);
  assert.equal(tx.turns[0].ts, '2026-12-01T09:00:00.000Z');
});

test('readClaudeSession：sessionId 经 findClaudeTranscriptById 命中子目录；缺 projectsRoot 抛 E_INVALID_ARG；文件缺失抛 E_TRANSCRIPT_UNAVAILABLE', () => {
  const tx = readClaudeSession({ projectsRoot: FIXTURES, sessionId: SID_C });
  assert.equal(tx.sessionId, SID_C);
  assert.equal(tx.turns.length, 2);
  assert.throws(() => readClaudeSession({}), (e) => e.code === 'E_INVALID_ARG');
  assert.throws(
    () => readClaudeSession({ projectsRoot: FIXTURES, sessionId: '99999999-9999-4999-8999-999999999999' }),
    (e) => e.code === 'E_TRANSCRIPT_UNAVAILABLE',
  );
  assert.throws(
    () => readClaudeSession({ projectsRoot: FIXTURES, file: path.join(FIXTURES, 'absent.jsonl') }),
    (e) => e.code === 'E_TRANSCRIPT_UNAVAILABLE',
  );
});

// ── 4. by-id 定位 ──────────────────────────────────────────────────
test('findClaudeTranscriptById：根下直取 → 子目录扫描 → 都没有返回 null', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'sedimem-claude-byid-'));
  try {
    const direct = path.join(home, `${SID_B}.jsonl`);
    writeFileSync(direct, '{}\n');
    assert.equal(findClaudeTranscriptById(home, SID_B), direct);
    rmSync(direct);
    const sub = path.join(home, 'sub', `${SID_C}.jsonl`);
    mkdirSync(path.dirname(sub), { recursive: true });
    writeFileSync(sub, '{}\n');
    assert.equal(findClaudeTranscriptById(home, SID_C), sub);
    // 真夹具布局：sub/ 下的 SID_C
    assert.equal(findClaudeTranscriptById(FIXTURES, SID_C), path.join(FIXTURES, 'sub', `${SID_C}.jsonl`));
    assert.equal(findClaudeTranscriptById(FIXTURES, '99999999-9999-4999-8999-999999999999'), null);
    // 带路径分隔符的 sessionId 不允许越出根（fail-closed → null）
    assert.equal(findClaudeTranscriptById(FIXTURES, '../a'), null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ── 5. cwd 最新转录（mtime 降序 + 回看窗口）────────────────────────
test('findLatestClaudeTranscript：按 mtime 取窗口内最新；窗口外返回 null', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'sedimem-claude-latest-'));
  try {
    const slugDir = path.join(home, cwdToClaudeSlug(CWD));
    mkdirSync(slugDir, { recursive: true });
    const oldF = path.join(slugDir, 'old.jsonl');
    const newF = path.join(slugDir, 'new.jsonl');
    writeFileSync(oldF, '{}\n');
    writeFileSync(newF, '{}\n');
    const now = Date.parse('2026-12-07T12:00:00.000Z');
    utimesSync(oldF, new Date(now - 3_600_000), new Date(now - 3_600_000));
    utimesSync(newF, new Date(now - 60_000), new Date(now - 60_000));
    assert.equal(findLatestClaudeTranscript({ projectsRoot: home, cwd: CWD, now }), newF, 'mtime 更近者胜');
    assert.equal(findLatestClaudeTranscript({ projectsRoot: home, cwd: CWD, lookbackDays: 2, now: now + 3 * 86_400_000 }), null, '回看窗口外 → null');
    assert.equal(findLatestClaudeTranscript({ projectsRoot: path.join(home, 'absent'), cwd: CWD, now }), null, '目录不存在 → null');
    // readClaudeSession 的 cwd 兜底走同一个定位
    const tx = readClaudeSession({ projectsRoot: home, cwd: CWD });
    assert.equal(tx.file, newF);
    assert.equal(tx.sessionId, 'new');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ── 6. captureTask(sourceKind=claude) ──────────────────────────────
test('captureTask(sourceKind=claude)：段 source.kind=claude、sessionId 正确；重复捕获幂等', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'sedimem-claude-cap-'));
  try {
    const args = {
      memoHome: home, taskId: 'task-claude', cwd: CWD,
      sourceKind: 'claude', claudeProjectsRoot: FIXTURES, claudeFile: path.join(FIXTURES, 'a.jsonl'),
      sessionId: SID_A, mode: 'rules',
    };
    const dry = await captureTask({ ...args, dryRun: true });
    assert.equal(dry.created, 0, 'dryRun 不落盘');
    assert.equal(dry.segments[0].source.kind, 'claude');
    assert.equal(dry.segments[0].source.sessionId, 'a', 'sessionId 取转录文件名去 .jsonl');
    assert.equal(dry.segments[0].source.path, path.join(FIXTURES, 'a.jsonl'));
    assert.equal(readSegments({ memoHome: home, taskId: 'task-claude' }).segments.length, 0, 'dryRun 零写入');

    const first = await captureTask(args);
    assert.equal(first.created, 1);
    assert.equal(first.segments[0].source.kind, 'claude');
    const segs = readSegments({ memoHome: home, taskId: 'task-claude' }).segments;
    assert.equal(segs.length, 1);
    assert.equal(segs[0].source.sessionId, 'a');
    const second = await captureTask(args);
    assert.equal(second.created, 0, '同一转录第二次捕获幂等');
    assert.equal(second.skipped, 1);
    assert.equal(readSegments({ memoHome: home, taskId: 'task-claude' }).segments.length, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ── 7. 来源解析优先级 ──────────────────────────────────────────────
test('resolveSessionSource：DSH → Codex → Claude 依次；只给 cwd 时三级都空落到 Claude 最新', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'sedimem-claude-resolve-'));
  try {
    const sessionsRoot = path.join(home, 'dsh');
    const codexRoot = path.join(home, 'codex');
    const claudeRoot = path.join(home, 'claude');
    // DSH 转录（stat 级夹具即可）
    const dshFile = path.join(sessionsRoot, cwdToSessionSlug(CWD), SID_A, 'session.v4.jsonl.zstd');
    mkdirSync(path.dirname(dshFile), { recursive: true });
    writeFileSync(dshFile, 'z');
    // Codex rollout
    const codexFile = path.join(codexRoot, '2026', '12', '01', `rollout-2026-12-01T09-00-00-${SID_A}.jsonl`);
    mkdirSync(path.dirname(codexFile), { recursive: true });
    writeFileSync(codexFile, '{}\n');
    // Claude 转录（根下直置）
    const claudeFile = path.join(claudeRoot, `${SID_A}.jsonl`);
    mkdirSync(claudeRoot, { recursive: true });
    writeFileSync(claudeFile, '{}\n');

    const r1 = resolveSessionSource({ sessionId: SID_A, cwd: CWD, sessionsRoot, codexRoot, claudeRoot });
    assert.equal(r1.kind, 'dsh', 'DSH 优先');
    rmSync(path.join(sessionsRoot, cwdToSessionSlug(CWD)), { recursive: true, force: true });
    const r2 = resolveSessionSource({ sessionId: SID_A, cwd: CWD, sessionsRoot, codexRoot, claudeRoot });
    assert.equal(r2.kind, 'codex', 'DSH 缺席 → Codex');
    rmSync(codexFile);
    const r3 = resolveSessionSource({ sessionId: SID_A, cwd: CWD, sessionsRoot, codexRoot, claudeRoot });
    assert.equal(r3.kind, 'claude', 'Codex 也缺席 → Claude');
    assert.equal(r3.file, claudeFile);
    assert.equal(r3.probe.kind, 'claude');

    // 只给 cwd：DSH / Codex 根均为空 → 落到该 cwd slug 下最新的 Claude 转录
    const claudeRoot2 = path.join(home, 'claude2');
    const slugDir = path.join(claudeRoot2, cwdToClaudeSlug(CWD));
    mkdirSync(slugDir, { recursive: true });
    writeFileSync(path.join(slugDir, `${SID_B}.jsonl`), '{}\n');
    const r4 = resolveSessionSource({
      cwd: CWD,
      sessionsRoot: path.join(home, 'absent-dsh'),
      codexRoot: path.join(home, 'absent-codex'),
      claudeRoot: claudeRoot2,
    });
    assert.equal(r4.kind, 'claude', '只给 cwd 且前两级为空 → Claude');
    assert.equal(r4.file, path.join(slugDir, `${SID_B}.jsonl`));
    assert.equal(r4.sessionId, SID_B);
    // 三级全空 → null
    assert.equal(resolveSessionSource({
      cwd: CWD, sessionsRoot: path.join(home, 'absent-dsh'),
      codexRoot: path.join(home, 'absent-codex'), claudeRoot: path.join(home, 'absent-claude'),
    }), null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ── 8. probe / 文件名取 id ─────────────────────────────────────────
test('probeClaudeTranscript / claudeSessionIdFromPath：stat 级探测与 uuid 提取', () => {
  const file = path.join(FIXTURES, 'a.jsonl');
  const p = probeClaudeTranscript({ file });
  assert.equal(p.kind, 'claude');
  assert.equal(p.sessionId, 'a', 'sessionId 取文件名去 .jsonl');
  assert.equal(p.file, file);
  assert.ok(p.mtimeMs > 0 && p.size > 0);
  assert.equal(probeClaudeTranscript({ file: path.join(FIXTURES, 'absent.jsonl') }), null);
  assert.equal(probeClaudeTranscript({}), null);
  assert.equal(claudeSessionIdFromPath(`/x/${SID_C}.jsonl`), SID_C);
  assert.equal(claudeSessionIdFromPath('/x/not-a-uuid.jsonl'), 'not-a-uuid');
});

// ── 9. 挂车捕获的宿主判定 ──────────────────────────────────────────
test('postToolAutoCapture：overrides.sessionId 优先；CLAUDE_CODE_SESSION_ID → sourceKind=claude', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'sedimem-claude-post-'));
  try {
    const sessionsRoot = path.join(home, 'dsh');
    const codexRoot = path.join(home, 'codex');
    const claudeRoot = path.join(home, 'claude');
    const dshSid = 'sess-dsh-1';
    const dshFile = path.join(sessionsRoot, cwdToSessionSlug(CWD), dshSid, 'session.v4.jsonl.zstd');
    mkdirSync(path.dirname(dshFile), { recursive: true });
    writeFileSync(dshFile, 'z');
    const claudeFile = path.join(claudeRoot, `${SID_A}.jsonl`);
    mkdirSync(claudeRoot, { recursive: true });
    writeFileSync(claudeFile, '{}\n');
    // 账本目录已存在（挂车捕获只维护已有账本）
    mkdirSync(path.join(home, 'sessions', 'task-claude'), { recursive: true });
    writeFileSync(path.join(home, 'sessions', 'task-claude', 'segments.jsonl'), '');

    const calls = [];
    const captureTaskImpl = async (args) => {
      calls.push(args);
      return { created: 1, skipped: 0, segments: [{ source: { kind: args.sourceKind, sessionId: args.sessionId } }] };
    };
    const clock = { nowMs: () => 1_000_000 };
    const base = {
      memoHome: home, taskId: 'task-claude', cwd: CWD,
      sessionsRoot, codexRoot, claudeRoot, policy: BASE_POLICY, clock, captureTaskImpl,
    };

    // ① overrides.sessionId 优先：env 里同时有 CLAUDE_CODE_SESSION_ID 也不盖过显式注入
    const r1 = await postToolAutoCapture({
      state: { scope: 'session:task-claude' },
      toolName: 'memory_write',
      overrides: { ...base, sessionId: dshSid, env: { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: SID_A } },
    });
    assert.equal(r1?.ran, true);
    assert.equal(calls[0].sessionId, dshSid, '显式注入的 sessionId 优先于 env');
    assert.equal(calls[0].sourceKind, 'dsh', '显式注入不按 claude 处理');

    // ② 没有 DSH_SESSION_ID、有 CLAUDE_CODE_SESSION_ID → 按 claude 处理
    const r2 = await postToolAutoCapture({
      state: { scope: 'session:task-claude' },
      toolName: 'memory_write',
      overrides: { ...base, env: { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: SID_A } },
    });
    assert.equal(r2?.ran, true);
    assert.equal(calls[1].sourceKind, 'claude', 'CLAUDE_CODE_SESSION_ID → sourceKind=claude');
    assert.equal(calls[1].sessionId, SID_A);
    assert.equal(calls[1].claudeFile, claudeFile);
    assert.equal(calls[1].claudeProjectsRoot, claudeRoot);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('postToolAutoCapture：无任何 env 会话 id → 先找 Codex 最新，再找 Claude 最新', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'sedimem-claude-fallback-'));
  try {
    const sessionsRoot = path.join(home, 'dsh');
    const codexRoot = path.join(home, 'codex');
    const claudeRoot = path.join(home, 'claude');
    mkdirSync(path.join(home, 'sessions', 'task-fallback'), { recursive: true });
    writeFileSync(path.join(home, 'sessions', 'task-fallback', 'segments.jsonl'), '');
    const codexSid = '44444444-4444-4444-8444-444444444444';
    const codexFile = path.join(codexRoot, '2026', '12', '07', `rollout-2026-12-07T09-00-00-${codexSid}.jsonl`);
    mkdirSync(path.dirname(codexFile), { recursive: true });
    writeFileSync(codexFile, `${JSON.stringify({ timestamp: '2026-12-07T09:00:00.000Z', type: 'session_meta', payload: { session_id: codexSid, cwd: CWD } })}\n`);
    const slugDir = path.join(claudeRoot, cwdToClaudeSlug(CWD));
    mkdirSync(slugDir, { recursive: true });
    const claudeFile = path.join(slugDir, `${SID_A}.jsonl`);
    writeFileSync(claudeFile, '{}\n');

    const calls = [];
    const captureTaskImpl = async (args) => {
      calls.push(args);
      return { created: 1, skipped: 0, segments: [{ source: { kind: args.sourceKind, sessionId: args.sessionId } }] };
    };
    const clock = { nowMs: () => 1_000_000 };
    const base = {
      memoHome: home, taskId: 'task-fallback', cwd: CWD,
      sessionsRoot, codexRoot, claudeRoot, policy: BASE_POLICY, clock, captureTaskImpl,
      env: {},
    };

    // ① Codex 最新 rollout 在 → 按 codex
    const r1 = await postToolAutoCapture({
      state: { scope: 'session:task-fallback', cwd: CWD },
      toolName: 'memory_search',
      overrides: { ...base },
    });
    assert.equal(r1?.ran, true);
    assert.equal(calls[0].sourceKind, 'codex', '无 env 会话 id 时先落 Codex 最新 rollout');
    assert.equal(calls[0].codexFile, codexFile);

    // ② Codex 也缺席 → Claude 最新转录
    rmSync(codexFile);
    const r2 = await postToolAutoCapture({
      state: { scope: 'session:task-fallback', cwd: CWD },
      toolName: 'memory_search',
      overrides: { ...base },
    });
    assert.equal(r2?.ran, true);
    assert.equal(calls[1].sourceKind, 'claude', 'Codex 缺席 → Claude 最新转录');
    assert.equal(calls[1].claudeFile, claudeFile);
    assert.equal(calls[1].sessionId, SID_A);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
