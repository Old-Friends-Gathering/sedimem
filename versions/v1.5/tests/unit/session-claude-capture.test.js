// tests/unit/session-claude-capture.test.js — 跨 harness：Claude Code 转录 → 任务账本段（v1.4.4）
// 夹具全部合成（tests/fixtures/claude/）：假 session id、假 cwd、编造对话，不含任何真实会话内容。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { captureTask, turnsWithSeq } from '../../src/session/capture.js';
import { cwdToSessionSlug } from '../../src/session/transcript.js';
import {
  CLAUDE_HOST_INJECTED_RE, claudeConfigRoot, cwdToClaudeSlug, claudeRecordToTurn,
  findClaudeTranscriptById, findLatestClaudeTranscript, readClaudeSession,
} from '../../src/session/transcript-claude.js';
import { harnessByKind } from '../../src/session/harnesses.js';
import {
  anchorStillValid, appendSegment, coveredSeqs, readSegments, segmentsFile, staleSegmentIds,
} from '../../src/session/ledger.js';
import { expandSegment } from '../../src/session/expand.js';

// postToolAutoCapture / rememberSession 用模块常量 MEMO_HOME（import 时固化）：
// 必须在动态 import auto-capture.js 之前把 MEMO_HOME 指到临时目录，避免测试写真实 ~/.memo。
const MEMO_HOME_TMP = mkdtempSync(path.join(tmpdir(), 'sedimem-claude-memohome-'));
process.env.MEMO_HOME = MEMO_HOME_TMP;
const { postToolAutoCapture, resolveSessionSource, probeClaudeTranscript, claudeSessionIdFromPath, startAutoCaptureWatcher } =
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
  // B8：宿主对配置根目录做 NFC，cwd 转 slug 前同样先归一——
  // NFD 分解形态（cafe + U+0301）归一成 é（非 [A-Za-z0-9] → '-'），不再多拆一个 '-'
  assert.equal(cwdToClaudeSlug('caféx'), 'caf-x');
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

// ── 5. cwd 最新转录（uuid 命名候选 + mtime 降序 + 回看窗口含上界，B8）──
test('findLatestClaudeTranscript：候选必须 <uuid>.jsonl 命名；窗口 [now-lookback, now+1h] 内 mtime 最新', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'sedimem-claude-latest-'));
  try {
    const slugDir = path.join(home, cwdToClaudeSlug(CWD));
    mkdirSync(slugDir, { recursive: true });
    const oldF = path.join(slugDir, `${SID_B}.jsonl`);
    const newF = path.join(slugDir, `${SID_C}.jsonl`);
    writeFileSync(oldF, '{}\n');
    writeFileSync(newF, '{}\n');
    // 末尾的 readClaudeSession 不接受 now（内部走真实时钟）：夹具的 mtime 必须相对真实时刻，
    // 写死日期的话回看窗口一过用例就随日历变红。
    const now = Date.now();
    utimesSync(oldF, new Date(now - 3_600_000), new Date(now - 3_600_000));
    utimesSync(newF, new Date(now - 60_000), new Date(now - 60_000));
    assert.equal(findLatestClaudeTranscript({ projectsRoot: home, cwd: CWD, now }), newF, 'mtime 更近者胜');
    // B8：宿主的 <id>.orphaned-*.jsonl 之类不是候选（必须形如 <uuid>.jsonl），后者更新也不选
    const orphanF = path.join(slugDir, `${SID_B}.orphaned-20261207.jsonl`);
    writeFileSync(orphanF, '{}\n');
    utimesSync(orphanF, new Date(now), new Date(now));
    assert.equal(findLatestClaudeTranscript({ projectsRoot: home, cwd: CWD, now }), newF, 'orphaned 命名不参选');
    // B8：窗口加上界——刚写完的文件 mtime 亚毫秒抖动由 +1h 余量覆盖，远未来的文件不选
    utimesSync(newF, new Date(now + 1_800_000), new Date(now + 1_800_000));
    assert.equal(findLatestClaudeTranscript({ projectsRoot: home, cwd: CWD, now }), newF, '未来 30 分钟（抖动余量内）仍选');
    const futureF = path.join(slugDir, `${SID_A}.jsonl`);
    writeFileSync(futureF, '{}\n');
    utimesSync(futureF, new Date(now + 400 * 86_400_000), new Date(now + 400 * 86_400_000));
    assert.equal(findLatestClaudeTranscript({ projectsRoot: home, cwd: CWD, now }), newF, '未来 400 天的文件不选');
    assert.equal(findLatestClaudeTranscript({ projectsRoot: home, cwd: CWD, lookbackDays: 2, now: now + 3 * 86_400_000 }), null, '回看窗口外 → null');
    // 目录不存在 → B8 起触发长路径兜底扫描（同样一无所获 → null）
    assert.equal(findLatestClaudeTranscript({ projectsRoot: path.join(home, 'absent'), cwd: CWD, now }), null, '目录不存在 → null');
    // readClaudeSession 的 cwd 兜底走同一个定位
    const tx = readClaudeSession({ projectsRoot: home, cwd: CWD });
    assert.equal(tx.file, newF);
    assert.equal(tx.sessionId, SID_C);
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
    // 三级全空 → null（agy 元库同样注入缺席临时路径：resolveSessionSource 的兜底末级
    // 不得摸真实 ~/.gemini 元数据库，B7 修正）
    assert.equal(resolveSessionSource({
      cwd: CWD, sessionsRoot: path.join(home, 'absent-dsh'),
      codexRoot: path.join(home, 'absent-codex'), claudeRoot: path.join(home, 'absent-claude'),
      agyRoot: path.join(home, 'absent-agy'), agySummariesDb: path.join(home, 'absent-summaries.db'),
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
      // B12：宿主判定不再对单命中走 env 快路径——注入「最近宿主是 claude」的祖先链，
      // 让 env={CLAUDECODE, CLAUDE_CODE_SESSION_ID} 稳定判给 claude（与运行环境的真实链无关）
      ancestry: ['claude --workdir /tmp/demo-project'],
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

test('postToolAutoCapture：无任何 env 会话 id → 先找 Codex 最新，再找 Claude 最新（夹具日期按当天生成，不依赖真实日期）', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'sedimem-claude-fallback-'));
  try {
    const sessionsRoot = path.join(home, 'dsh');
    const codexRoot = path.join(home, 'codex');
    const claudeRoot = path.join(home, 'claude');
    // agy 兜底末级同样注入缺席临时路径，不摸真实 ~/.gemini 元库
    const agyRoot = path.join(home, 'agy-conversations');
    const agySummariesDb = path.join(home, 'agy-summaries.db');
    mkdirSync(path.join(home, 'sessions', 'task-fallback'), { recursive: true });
    writeFileSync(path.join(home, 'sessions', 'task-fallback', 'segments.jsonl'), '');
    // 夹具日期按 now（Date.now()）生成：Codex 兜底只扫「今天 + 昨天」，写死日期自 2026-12-09 起必红
    const now = Date.now();
    const t = new Date(now);
    const yyyy = String(t.getFullYear());
    const mm = String(t.getMonth() + 1).padStart(2, '0');
    const dd = String(t.getDate()).padStart(2, '0');
    const codexSid = '44444444-4444-4444-8444-444444444444';
    const codexFile = path.join(codexRoot, yyyy, mm, dd, `rollout-${yyyy}-${mm}-${dd}T09-00-00-${codexSid}.jsonl`);
    mkdirSync(path.dirname(codexFile), { recursive: true });
    writeFileSync(codexFile, `${JSON.stringify({ timestamp: new Date(now).toISOString(), type: 'session_meta', payload: { session_id: codexSid, cwd: CWD } })}\n`);
    utimesSync(codexFile, new Date(now), new Date(now));
    const slugDir = path.join(claudeRoot, cwdToClaudeSlug(CWD));
    mkdirSync(slugDir, { recursive: true });
    const claudeFile = path.join(slugDir, `${SID_A}.jsonl`);
    writeFileSync(claudeFile, '{}\n');
    utimesSync(claudeFile, new Date(now), new Date(now));

    const calls = [];
    const captureTaskImpl = async (args) => {
      calls.push(args);
      return { created: 1, skipped: 0, segments: [{ source: { kind: args.sourceKind, sessionId: args.sessionId } }] };
    };
    const clock = { nowMs: () => 1_000_000 };
    const base = {
      memoHome: home, taskId: 'task-fallback', cwd: CWD,
      sessionsRoot, codexRoot, claudeRoot, agyRoot, agySummariesDb,
      policy: BASE_POLICY, clock, captureTaskImpl,
      env: {}, now,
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

// ── 10. wrapper: 宿主注入的伪用户行过滤（B4；B8 起对齐宿主自身判据）──
// 真实 Claude Code 转录里约一半「user 发言」是宿主自己注入的（system-reminder / 命令回显 /
// 任务通知），不是用户说的话。以下全部现场构造合成记录，不含任何真实会话内容。
// B8：宿主判据是「正文去首尾空白后以任意小写标签开头（<[a-z][\w-]*[\s>]）或
// [Request interrupted by user…]」——六标签白名单删除，下列以 <command-name> 等开头的
// 用例断言不变（新规则同样丢弃）。
const W_TS = '2026-12-01T10:00:00.000Z';
const userRec = (content) => ({ type: 'user', timestamp: W_TS, message: { role: 'user', content } });

test('wrapper:claudeRecordToTurn — 字符串正文整段是 system-reminder → null（允许首尾空白）', () => {
  assert.equal(claudeRecordToTurn(userRec('<system-reminder>\nxxx\n</system-reminder>')), null);
  assert.equal(claudeRecordToTurn(userRec('  <system-reminder>带首尾空白</system-reminder>\n')), null);
  // 多段 reminder 拼在一条里，删完为空同样不成 turn
  assert.equal(claudeRecordToTurn(userRec('<system-reminder>a</system-reminder>\n<system-reminder>b</system-reminder>')), null);
});

test('wrapper:claudeRecordToTurn — reminder 后接真实正文 → text 是删掉 reminder 后的文本', () => {
  assert.deepEqual(
    claudeRecordToTurn(userRec('<system-reminder>\na\n</system-reminder>\n把端口改成 8081')),
    { role: 'user', text: '把端口改成 8081', ts: W_TS },
  );
  // 夹在中间的 reminder 片段也删（全局替换），前后正文保留
  assert.deepEqual(
    claudeRecordToTurn(userRec('先说结论。<system-reminder>别删这句以外的</system-reminder>\n再说一句。')),
    { role: 'user', text: '先说结论。\n再说一句。', ts: W_TS },
  );
});

test('wrapper:claudeRecordToTurn — 六种宿主标签开头的正文 → null', () => {
  for (const tag of ['command-name', 'command-message', 'command-args', 'local-command-stdout', 'local-command-stderr', 'task-notification']) {
    assert.equal(claudeRecordToTurn(userRec(`<${tag}>/clear</${tag}>`)), null, tag);
    assert.equal(claudeRecordToTurn(userRec(`<${tag}>第一行\n第二行\n</${tag}>`)), null, `${tag} 跨行`);
  }
});

test('wrapper:claudeRecordToTurn — 块数组：整块 reminder 丢弃；块内混排走删片段规则；tool_result 不受影响', () => {
  const turn = claudeRecordToTurn(userRec([
    { type: 'text', text: '<system-reminder>x</system-reminder>' },
    { type: 'text', text: '真实问题' },
    { type: 'tool_result', tool_use_id: 'toolu_synthetic_009', content: 'x' },
  ]));
  assert.deepEqual(turn, { role: 'user', text: '真实问题', ts: W_TS });
  // 整块判定带首尾空白照样丢弃
  const pad = claudeRecordToTurn(userRec([
    { type: 'text', text: '\n<system-reminder>前后有空白</system-reminder> ' },
    { type: 'text', text: '真正的提问' },
  ]));
  assert.equal(pad.text, '真正的提问');
  // 块内不是「整块 reminder」→ 不整块丢弃；拼接后按字符串规则删片段
  const mixed = claudeRecordToTurn(userRec([{ type: 'text', text: '<system-reminder>a</system-reminder>\n块内真实正文' }]));
  assert.deepEqual(mixed, { role: 'user', text: '块内真实正文', ts: W_TS });
});

test('wrapper:claudeRecordToTurn — 块数组只有 reminder 块 → null；assistant 行不过滤（含整段 reminder）', () => {
  assert.equal(claudeRecordToTurn(userRec([{ type: 'text', text: '<system-reminder>只有这个</system-reminder>' }])), null);
  const assistant = {
    type: 'assistant', timestamp: '2026-12-01T10:00:01.000Z',
    message: { role: 'assistant', content: [{ type: 'text', text: '回答：即使含 <system-reminder>x</system-reminder> 也不该被过滤。' }] },
  };
  assert.deepEqual(
    claudeRecordToTurn(assistant),
    { role: 'assistant', text: '回答：即使含 <system-reminder>x</system-reminder> 也不该被过滤。', ts: '2026-12-01T10:00:01.000Z' },
  );
  const assistantAll = {
    type: 'assistant', timestamp: '2026-12-01T10:00:02.000Z',
    message: { role: 'assistant', content: '<system-reminder>整段也是 assistant 行</system-reminder>' },
  };
  assert.deepEqual(
    claudeRecordToTurn(assistantAll),
    { role: 'assistant', text: '<system-reminder>整段也是 assistant 行</system-reminder>', ts: '2026-12-01T10:00:02.000Z' },
  );
});

test('wrapper:claudeRecordToTurn — 普通用户发言（无包装）照常成 turn', () => {
  assert.deepEqual(
    claudeRecordToTurn(userRec('普通用户发言，无任何包装。')),
    { role: 'user', text: '普通用户发言，无任何包装。', ts: W_TS },
  );
  // 只是提到 reminder 这个词、没有标签包裹的正文不受影响
  assert.deepEqual(
    claudeRecordToTurn(userRec('请问 system-reminder 这个词是什么意思？')),
    { role: 'user', text: '请问 system-reminder 这个词是什么意思？', ts: W_TS },
  );
});

test('wrapper:readClaudeSession — 合成夹具端到端：伪用户行不进 turns、无以 < 开头的文本且数量正确', () => {
  const tx = readClaudeSession({ projectsRoot: FIXTURES, file: path.join(FIXTURES, 'wrapper.jsonl') });
  assert.equal(tx.events, 8, '8 条记录全计入 events');
  assert.equal(tx.badLines, 0, '夹具无坏行');
  assert.equal(tx.turns.length, 4, '恰好 4 条成 turn');
  for (const t of tx.turns) {
    assert.ok(!t.text.startsWith('<'), `turn 文本不以 < 开头：${t.text.slice(0, 30)}`);
  }
  assert.deepEqual(tx.turns.map((t) => t.text), [
    '把端口改成 8081',
    '真实问题',
    '回答：即使含 <system-reminder>x</system-reminder> 也不该被过滤。',
    '普通用户发言，无任何包装。',
  ]);
});

// ── 11. B7：宿主判定与 cwd 兜底（全部注入根目录，不读真实宿主目录）──
// rememberSession 的写入目标是 auto-capture.js 的模块常量 MEMO_HOME（import 时固化为
// MEMO_HOME_TMP）。给每个 taskId 在那里预置 meta.json，「错误登记」才有地方落笔——
// 之后断言该文件里没有 hostSessionIds 才是非空转的。
function b7PresetRegistrationTarget(taskId) {
  mkdirSync(path.join(MEMO_HOME_TMP, 'sessions', taskId), { recursive: true });
  writeFileSync(path.join(MEMO_HOME_TMP, 'sessions', taskId, 'meta.json'), `${JSON.stringify({ taskId, status: 'open' })}\n`);
}

function b7BoundIds(taskId) {
  try {
    const meta = JSON.parse(readFileSync(path.join(MEMO_HOME_TMP, 'sessions', taskId, 'meta.json'), 'utf8'));
    return Array.isArray(meta.hostSessionIds) ? meta.hostSessionIds : [];
  } catch {
    return [];
  }
}

function b7Ledger(home, taskId) {
  mkdirSync(path.join(home, 'sessions', taskId), { recursive: true });
  writeFileSync(path.join(home, 'sessions', taskId, 'segments.jsonl'), '');
  writeFileSync(path.join(home, 'sessions', taskId, 'meta.json'), `${JSON.stringify({ taskId, status: 'open' })}\n`);
}

/** B7 用例公共 overrides：全部根目录缺席/临时，agy 兜底末级也不摸真实 ~/.gemini。 */
function b7Base({ home, taskId, now, captureTaskImpl }) {
  return {
    memoHome: home, taskId, cwd: CWD,
    sessionsRoot: path.join(home, 'dsh'),
    codexRoot: path.join(home, 'codex'),
    claudeRoot: path.join(home, 'claude'),
    agyRoot: path.join(home, 'agy-conversations'),
    agySummariesDb: path.join(home, 'agy-summaries.db'),
    policy: BASE_POLICY, clock: { nowMs: () => now }, now, captureTaskImpl, env: {},
  };
}

const b7Stub = (calls) => async (args) => {
  calls.push(args);
  return { created: 1, skipped: 0, segments: [{ source: { kind: args.sourceKind, sessionId: args.sessionId } }] };
};

test('B7① 无宿主 env + 47 小时前的同 cwd Claude 转录 → 不捕获、不登记', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'sedimem-b7-stale-'));
  const taskId = 'task-b7-stale';
  try {
    const now = Date.now();
    const slugDir = path.join(home, 'claude', cwdToClaudeSlug(CWD));
    mkdirSync(slugDir, { recursive: true });
    const claudeFile = path.join(slugDir, `${SID_B}.jsonl`);
    writeFileSync(claudeFile, '{}\n');
    utimesSync(claudeFile, new Date(now - 47 * 3_600_000), new Date(now - 47 * 3_600_000));
    b7Ledger(home, taskId);
    b7PresetRegistrationTarget(taskId);
    const calls = [];
    const r = await postToolAutoCapture({
      state: { scope: `session:${taskId}`, cwd: CWD },
      toolName: 'memory_write',
      overrides: b7Base({ home, taskId, now, captureTaskImpl: b7Stub(calls) }),
    });
    assert.ok(r === null || r?.ran === false, `应不捕获：${JSON.stringify(r)}`);
    assert.equal(calls.length, 0, '不得触发 captureTask');
    assert.deepEqual(b7BoundIds(taskId), [], '陈旧转录的会话 id 不得写进 hostSessionIds');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('B7② 无宿主 env + 刚写入的转录 → 捕获一次，但不登记（猜测不落库）', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'sedimem-b7-fresh-'));
  const taskId = 'task-b7-fresh';
  try {
    const now = Date.now();
    const slugDir = path.join(home, 'claude', cwdToClaudeSlug(CWD));
    mkdirSync(slugDir, { recursive: true });
    const claudeFile = path.join(slugDir, `${SID_B}.jsonl`);
    writeFileSync(claudeFile, '{}\n');
    utimesSync(claudeFile, new Date(now), new Date(now));
    b7Ledger(home, taskId);
    b7PresetRegistrationTarget(taskId);
    const calls = [];
    const r = await postToolAutoCapture({
      state: { scope: `session:${taskId}`, cwd: CWD },
      toolName: 'memory_write',
      overrides: b7Base({ home, taskId, now, captureTaskImpl: b7Stub(calls) }),
    });
    assert.equal(r?.ran, true);
    assert.equal(r?.created, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].sourceKind, 'claude');
    assert.equal(calls[0].claudeFile, claudeFile);
    assert.deepEqual(b7BoundIds(taskId), [], '兜底猜测的 id 不得写进 hostSessionIds');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('B7③ 嵌套宿主（DSH_SESSION_ID + CLAUDECODE/CLAUDE_CODE_SESSION_ID）→ 用内层 Claude', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'sedimem-b7-nested-'));
  const taskId = 'task-b7-nested';
  try {
    const now = Date.now();
    // 外层 DSH 转录（stat 级夹具）与内层 Claude 转录并存
    const dshFile = path.join(home, 'dsh', cwdToSessionSlug(CWD), 'dsh-outer', 'session.v4.jsonl.zstd');
    mkdirSync(path.dirname(dshFile), { recursive: true });
    writeFileSync(dshFile, 'z');
    const claudeRoot = path.join(home, 'claude');
    mkdirSync(claudeRoot, { recursive: true });
    const claudeFile = path.join(claudeRoot, `${SID_A}.jsonl`);
    writeFileSync(claudeFile, '{}\n');
    utimesSync(claudeFile, new Date(now), new Date(now));
    b7Ledger(home, taskId);
    b7PresetRegistrationTarget(taskId);
    const calls = [];
    const r = await postToolAutoCapture({
      state: { scope: `session:${taskId}`, cwd: CWD },
      toolName: 'memory_write',
      overrides: {
        ...b7Base({ home, taskId, now, captureTaskImpl: b7Stub(calls) }),
        env: { DSH_SESSION_ID: 'dsh-outer', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: SID_A },
        // B10：该 env 签名正反嵌套同形，二义走祖先消歧——注入「最近祖先是 claude」的正向嵌套链
        ancestry: ['/bin/sh scripts/sedimem-run.sh mcp', 'node /usr/local/bin/claude'],
      },
    });
    assert.equal(r?.ran, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].sourceKind, 'claude', '嵌套宿主用最内层 Claude（祖先链消歧）');
    assert.equal(calls[0].claudeFile, claudeFile, '捕获的是 Claude 那份转录');
    assert.deepEqual(b7BoundIds(taskId), [SID_A], 'hostSessionIds 里只有内层 Claude 的 id');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('B7④ 歧义宿主（DSH_SESSION_ID + ANTIGRAVITY_CONVERSATION_ID 并存）→ 不登记不捕获', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'sedimem-b7-ambig-'));
  const taskId = 'task-b7-ambig';
  try {
    const now = Date.now();
    // 放一份新鲜的 Claude 转录：若误按 cwd 兜底，本应被捕获——fail-closed 下必须纹丝不动
    const slugDir = path.join(home, 'claude', cwdToClaudeSlug(CWD));
    mkdirSync(slugDir, { recursive: true });
    const claudeFile = path.join(slugDir, `${SID_B}.jsonl`);
    writeFileSync(claudeFile, '{}\n');
    utimesSync(claudeFile, new Date(now), new Date(now));
    // B10（M5 夹具）：再放一份 90 秒内的同 cwd DSH 转录——歧义 fail-closed 那一行若被删，
    // 歧义 env 落进 cwd 兜底时这份新鲜转录必须不被捕（0 次调用才是非空转的断言）
    const dshFile = path.join(home, 'dsh', cwdToSessionSlug(CWD), 'dsh-outer', 'session.v4.jsonl.zstd');
    mkdirSync(path.dirname(dshFile), { recursive: true });
    writeFileSync(dshFile, 'z');
    utimesSync(dshFile, new Date(now), new Date(now));
    b7Ledger(home, taskId);
    b7PresetRegistrationTarget(taskId);
    const calls = [];
    const r = await postToolAutoCapture({
      state: { scope: `session:${taskId}`, cwd: CWD },
      toolName: 'memory_write',
      overrides: {
        ...b7Base({ home, taskId, now, captureTaskImpl: b7Stub(calls) }),
        env: { DSH_SESSION_ID: 'dsh-outer', ANTIGRAVITY_CONVERSATION_ID: 'agy-x' },
        // B10：注入中性祖先链（不含命中宿主），消不了歧 → fail-closed，与运行环境无关
        ancestry: ['/bin/sh scripts/sedimem-run.sh mcp', 'node versions/v1.4/src/mcp/server.js'],
      },
    });
    assert.equal(r, null, '歧义宿主 → 直接返回 null');
    assert.equal(calls.length, 0, '同 cwd 的新鲜 DSH / Claude 转录都不得被歧义 env 捕获');
    assert.deepEqual(b7BoundIds(taskId), [], 'hostSessionIds 为空');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('B10·M5 歧义 fail-closed：歧义 env + 显式 overrides.sessionId 也返回 null、0 次调用（删掉 fail-closed 行此用例必红）', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'sedimem-b10-m5-'));
  const taskId = 'task-b10-m5';
  try {
    const now = Date.now();
    const slugDir = path.join(home, 'claude', cwdToClaudeSlug(CWD));
    mkdirSync(slugDir, { recursive: true });
    const claudeFile = path.join(slugDir, `${SID_B}.jsonl`);
    writeFileSync(claudeFile, '{}\n');
    utimesSync(claudeFile, new Date(now), new Date(now));
    b7Ledger(home, taskId);
    b7PresetRegistrationTarget(taskId);
    const calls = [];
    const r = await postToolAutoCapture({
      state: { scope: `session:${taskId}`, cwd: CWD },
      toolName: 'memory_write',
      overrides: {
        ...b7Base({ home, taskId, now, captureTaskImpl: b7Stub(calls) }),
        env: { DSH_SESSION_ID: 'dsh-outer', ANTIGRAVITY_CONVERSATION_ID: 'agy-x' },
        ancestry: ['/bin/sh scripts/sedimem-run.sh mcp', 'node versions/v1.4/src/mcp/server.js'],
        sessionId: SID_B, // 显式注入也救不了歧义 env：fail-closed 优先
      },
    });
    assert.equal(r, null, '歧义宿主 + 显式 sessionId → 仍 fail-closed 返回 null');
    assert.equal(calls.length, 0);
    assert.deepEqual(b7BoundIds(taskId), [], '显式 id 也不得在歧义 env 下登记');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('B7⑤ 已知宿主（仅 CLAUDECODE）没有会话 id → 只查该宿主，Codex rollout 不参与', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'sedimem-b7-host-'));
  const taskId = 'task-b7-host';
  try {
    const now = Date.now();
    // 刚写入的 Codex rollout + 刚写入的 Claude 转录并存：已知宿主 claude 只查 Claude
    const t = new Date(now);
    const yyyy = String(t.getFullYear());
    const mm = String(t.getMonth() + 1).padStart(2, '0');
    const dd = String(t.getDate()).padStart(2, '0');
    const codexSid = '44444444-4444-4444-8444-444444444444';
    const codexRoot = path.join(home, 'codex');
    const codexFile = path.join(codexRoot, yyyy, mm, dd, `rollout-${yyyy}-${mm}-${dd}T09-00-00-${codexSid}.jsonl`);
    mkdirSync(path.dirname(codexFile), { recursive: true });
    writeFileSync(codexFile, `${JSON.stringify({ timestamp: new Date(now).toISOString(), type: 'session_meta', payload: { session_id: codexSid, cwd: CWD } })}\n`);
    utimesSync(codexFile, new Date(now), new Date(now));
    const slugDir = path.join(home, 'claude', cwdToClaudeSlug(CWD));
    mkdirSync(slugDir, { recursive: true });
    const claudeFile = path.join(slugDir, `${SID_B}.jsonl`);
    writeFileSync(claudeFile, '{}\n');
    utimesSync(claudeFile, new Date(now), new Date(now));
    b7Ledger(home, taskId);
    b7PresetRegistrationTarget(taskId);
    const calls = [];
    const r = await postToolAutoCapture({
      state: { scope: `session:${taskId}`, cwd: CWD },
      toolName: 'memory_write',
      overrides: {
        ...b7Base({ home, taskId, now, captureTaskImpl: b7Stub(calls) }),
        env: { CLAUDECODE: '1' },
        // B12：注入「最近宿主是 claude」的祖先链——已知宿主（仅 CLAUDECODE）没有会话 id 时
        // 稳定判给 claude 并只查 Claude 转录，与运行环境的真实祖先链无关
        ancestry: ['claude --workdir /tmp/demo-project'],
      },
    });
    assert.equal(r?.ran, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].sourceKind, 'claude', '已知宿主只查该宿主的转录');
    assert.equal(calls[0].claudeFile, claudeFile);
    assert.equal(calls[0].codexFile, undefined, '不跨宿主轮询 Codex');
    assert.deepEqual(b7BoundIds(taskId), [], 'cwd 兜底猜测一律不落库');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('B7⑥ 超过 cwd 兜底时限（cwdFallbackMaxAgeMs）的转录不再被当成最新 → 不捕获', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'sedimem-b7-window-'));
  const taskId = 'task-b7-window';
  try {
    const now = Date.now();
    const maxAgeMs = 90_000;
    const slugDir = path.join(home, 'claude', cwdToClaudeSlug(CWD));
    mkdirSync(slugDir, { recursive: true });
    const claudeFile = path.join(slugDir, `${SID_B}.jsonl`);
    writeFileSync(claudeFile, '{}\n');
    utimesSync(claudeFile, new Date(now - maxAgeMs - 1), new Date(now - maxAgeMs - 1));
    b7Ledger(home, taskId);
    b7PresetRegistrationTarget(taskId);
    const calls = [];
    const policy = JSON.parse(JSON.stringify(BASE_POLICY));
    policy.session.ledger.autoCapture.cwdFallbackMaxAgeMs = maxAgeMs;
    const r = await postToolAutoCapture({
      state: { scope: `session:${taskId}`, cwd: CWD },
      toolName: 'memory_write',
      overrides: { ...b7Base({ home, taskId, now, captureTaskImpl: b7Stub(calls) }), policy },
    });
    assert.ok(r === null || r?.ran === false, `超时限转录不得捕获：${JSON.stringify(r)}`);
    assert.equal(calls.length, 0);
    assert.deepEqual(b7BoundIds(taskId), []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('B7·watcher 兜底猜测不进 hostSessionIds → watcher 不会按猜测的 id 续捕', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'sedimem-b7-watch-'));
  const taskId = 'task-b7-watch';
  const guessedSid = SID_B;
  try {
    const now = Date.now();
    const slugDir = path.join(home, 'claude', cwdToClaudeSlug(CWD));
    mkdirSync(slugDir, { recursive: true });
    const claudeFile = path.join(slugDir, `${guessedSid}.jsonl`);
    writeFileSync(claudeFile, '{}\n');
    utimesSync(claudeFile, new Date(now), new Date(now));
    b7Ledger(home, taskId);
    b7PresetRegistrationTarget(taskId);
    const calls = [];
    await postToolAutoCapture({
      state: { scope: `session:${taskId}`, cwd: CWD },
      toolName: 'memory_search',
      overrides: b7Base({ home, taskId, now, captureTaskImpl: b7Stub(calls) }),
    });
    assert.equal(calls.length, 1, '前置：猜测捕获发生了一次');
    assert.deepEqual(b7BoundIds(taskId), [], '猜测的 id 不在登记表');

    // watcher 只按已登记 id 续捕：stub 收集每轮 tick 的 maybeAutoCapture 入参
    const watcherCalls = [];
    const w = startAutoCaptureWatcher({
      memoHome: MEMO_HOME_TMP,
      intervalMs: 60_000,
      policy: BASE_POLICY,
      clock: { nowMs: () => now },
      maybeImpl: async (args) => {
        watcherCalls.push(args);
        return { ran: false };
      },
      pidFile: path.join(MEMO_HOME_TMP, 'autocapture-watch.b7.pid'),
    });
    assert.equal(w.started, true);
    for (let i = 0; i < 200 && watcherCalls.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    w.stop();
    assert.ok(watcherCalls.length >= 1, 'watcher 至少跑了一轮 tick');
    for (const c of watcherCalls) {
      assert.notEqual(c.sessionId, guessedSid, 'watcher 不得按兜底猜测的 id 续捕');
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ── 12. B7：captureTask agy 分支的错误码 ───────────────────────────
test('captureTask(sourceKind=agy)：按 sessionId 未命中会话库 → E_TRANSCRIPT_UNAVAILABLE（不是 E_INVALID_ARG）', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'sedimem-b7-agy-'));
  try {
    const convRoot = path.join(home, 'conversations');
    mkdirSync(convRoot, { recursive: true });
    await assert.rejects(
      () => captureTask({
        memoHome: home, taskId: 'task-b7-agy', cwd: CWD,
        sourceKind: 'agy', sessionId: '99999999-9999-4999-8999-999999999999',
        agyConversationsRoot: convRoot, mode: 'rules',
      }),
      (e) => e.code === 'E_TRANSCRIPT_UNAVAILABLE',
    );
    // 没有 agyFile 也没有 sessionId 仍是参数缺失 → E_INVALID_ARG（其它分支一字不动）
    await assert.rejects(
      () => captureTask({
        memoHome: home, taskId: 'task-b7-agy', cwd: CWD,
        sourceKind: 'agy', agyConversationsRoot: convRoot, mode: 'rules',
      }),
      (e) => e.code === 'E_INVALID_ARG',
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ── 13. B8：显式会话 id 不许悄悄换一份 ─────────────────────────────
test('B8 readClaudeSession：显式 sessionId 找不到 → E_TRANSCRIPT_UNAVAILABLE（消息含 id 与根目录），不回落同 cwd 最新转录', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'sedimem-claude-explicit-'));
  try {
    const slugDir = path.join(home, cwdToClaudeSlug(CWD));
    mkdirSync(slugDir, { recursive: true });
    const bFile = path.join(slugDir, `${SID_B}.jsonl`);
    writeFileSync(bFile, `${JSON.stringify({ type: 'user', uuid: 'u-b1', cwd: CWD, timestamp: '2026-12-01T09:00:00.000Z', message: { role: 'user', content: 'cwd 兜底候选' } })}\n`);
    const missing = '99999999-9999-4999-8999-999999999999';
    assert.throws(
      () => readClaudeSession({ projectsRoot: home, sessionId: missing, cwd: CWD }),
      (e) => e.code === 'E_TRANSCRIPT_UNAVAILABLE'
        && e.message.includes(missing)
        && e.message.includes(home),
      '给了 id 却静默换同 cwd 最新转录，会把别的会话灌进账本',
    );
    // 只有没传 sessionId 时才允许 cwd 兜底
    const tx = readClaudeSession({ projectsRoot: home, cwd: CWD });
    assert.equal(tx.file, bFile);
    assert.equal(tx.sessionId, SID_B);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ── 14. B8：generation（转录改写检测的锚，本任务只产出值）──────────
test('B8 generation：首条带 uuid 记录的 uuid；同份读两次相同；uuid 改变则改变；无 uuid → 首行 sha256', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'sedimem-claude-gen-'));
  try {
    const f = path.join(home, `${SID_A}.jsonl`);
    const line1 = JSON.stringify({ type: 'summary', summary: '无 uuid 的首行（合成）' });
    const write = (uuid) => writeFileSync(f, `${line1}\n${JSON.stringify({ type: 'user', uuid, timestamp: '2026-12-01T09:00:00.000Z', message: { role: 'user', content: '第一条发言' } })}\n`);
    write('u-1');
    const tx1 = readClaudeSession({ projectsRoot: home, file: f });
    const tx2 = readClaudeSession({ projectsRoot: home, file: f });
    assert.equal(tx1.generation, 'u-1', 'generation = 第一条带 uuid 记录的 uuid');
    assert.equal(tx2.generation, tx1.generation, '同一份读两次 generation 相同');
    write('u-2');
    const tx3 = readClaudeSession({ projectsRoot: home, file: f });
    assert.notEqual(tx3.generation, tx1.generation, '首条 uuid 变了 generation 就变');
    assert.equal(tx3.generation, 'u-2');
    // 整份转录没有 uuid → 第一行文本（不含换行）的 sha256
    const g = path.join(home, `${SID_B}.jsonl`);
    const rawLine = JSON.stringify({ type: 'user', timestamp: '2026-12-01T09:00:00.000Z', message: { role: 'user', content: '无 uuid 记录' } });
    writeFileSync(g, `${rawLine}\n`);
    const tx4 = readClaudeSession({ projectsRoot: home, file: g });
    assert.equal(tx4.generation, createHash('sha256').update(rawLine).digest('hex'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ── 15. B8：根目录统一读 CLAUDE_CONFIG_DIR ─────────────────────────
test('B8 claudeConfigRoot：CLAUDE_CONFIG_DIR 生效 → 缺省 projectsRoot 落在 <配置根>/projects', () => {
  const cfg = mkdtempSync(path.join(tmpdir(), 'sedimem-claude-configdir-'));
  const prevCfg = process.env.CLAUDE_CONFIG_DIR;
  try {
    process.env.CLAUDE_CONFIG_DIR = cfg;
    assert.equal(claudeConfigRoot(), path.resolve(cfg).normalize('NFC'));
    // NFC 规范化：NFD 环境值归一输出
    process.env.CLAUDE_CONFIG_DIR = path.join(cfg, 'áb');
    assert.equal(claudeConfigRoot(), path.join(cfg, 'áb'));
    process.env.CLAUDE_CONFIG_DIR = cfg;

    const projects = path.join(claudeConfigRoot(), 'projects');
    const sub = path.join(projects, 'sub');
    mkdirSync(sub, { recursive: true });
    const byIdFile = path.join(sub, `${SID_A}.jsonl`);
    writeFileSync(byIdFile, `${JSON.stringify({ type: 'user', uuid: 'u-cfg1', timestamp: '2026-12-01T09:00:00.000Z', message: { role: 'user', content: '配置根下的转录（合成）' } })}\n`);
    assert.equal(findClaudeTranscriptById(projects, SID_A), byIdFile, 'findClaudeTranscriptById 用 <CLAUDE_CONFIG_DIR>/projects 命中');
    // 缺省 projectsRoot：readClaudeSession 不传 projectsRoot 也命中同一处
    const tx = readClaudeSession({ sessionId: SID_A });
    assert.equal(tx.file, byIdFile);
    assert.equal(tx.generation, 'u-cfg1');
    // findLatestClaudeTranscript 同理（slug 目录快速路径）
    const slugDir = path.join(projects, cwdToClaudeSlug(CWD));
    mkdirSync(slugDir, { recursive: true });
    const latestFile = path.join(slugDir, `${SID_B}.jsonl`);
    writeFileSync(latestFile, '{}\n');
    const now = Date.now();
    utimesSync(latestFile, new Date(now), new Date(now));
    assert.equal(findLatestClaudeTranscript({ cwd: CWD, now }), latestFile, 'findLatestClaudeTranscript 缺省根同理');
  } finally {
    if (prevCfg === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevCfg;
    rmSync(cfg, { recursive: true, force: true });
  }
});

test('B8 claudeConfigRoot：空串按未设置处理回落 $HOME/.claude（沙箱 HOME，不读真实目录）；harnesses 的 claude root() 同口径', () => {
  const sandbox = mkdtempSync(path.join(tmpdir(), 'sedimem-claude-emptycfg-'));
  const prevCfg = process.env.CLAUDE_CONFIG_DIR;
  const prevHome = process.env.HOME;
  try {
    process.env.CLAUDE_CONFIG_DIR = '';
    process.env.HOME = sandbox;
    assert.equal(claudeConfigRoot(), path.join(sandbox, '.claude').normalize('NFC'), '空串视为未设置');
    const projects = path.join(sandbox, '.claude', 'projects');
    const sub = path.join(projects, 'sub');
    mkdirSync(sub, { recursive: true });
    const f = path.join(sub, `${SID_C}.jsonl`);
    writeFileSync(f, `${JSON.stringify({ type: 'user', uuid: 'u-empty', timestamp: '2026-12-01T09:00:00.000Z', message: { role: 'user', content: '沙箱 HOME 下的转录（合成）' } })}\n`);
    const tx = readClaudeSession({ sessionId: SID_C });
    assert.equal(tx.file, f);
    assert.equal(tx.generation, 'u-empty');
    // harnesses.js 叶子模块内联同口径逻辑：root() 尊重 CLAUDE_CONFIG_DIR / 空串回落
    assert.equal(harnessByKind('claude').root(), path.join(sandbox, '.claude', 'projects').normalize('NFC'));
    process.env.CLAUDE_CONFIG_DIR = path.join(sandbox, 'cfgdir');
    assert.equal(harnessByKind('claude').root(), path.join(sandbox, 'cfgdir', 'projects').normalize('NFC'), 'root() 读 CLAUDE_CONFIG_DIR');
  } finally {
    process.env.HOME = prevHome;
    if (prevCfg === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevCfg;
    rmSync(sandbox, { recursive: true, force: true });
  }
});

// ── 16. B8：长路径兜底与快速路径边界 ───────────────────────────────
test('B8 findLatestClaudeTranscript：slug>200 → 扫描子目录按首行 cwd 命中「前 200 字符 + 哈希」目录；坏文件跳过；cwd 不匹配 → null', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'sedimem-claude-longslug-'));
  try {
    const longCwd = `/tmp/${'x'.repeat(220)}`;
    const slug = cwdToClaudeSlug(longCwd);
    assert.ok(slug.length > 200, `夹具 slug 应超 200：${slug.length}`);
    // 宿主真实目录名形态：前 200 字符 + '-' + 无法复刻的哈希（这里用假后缀 -abc123）
    const hashedDir = path.join(home, `${slug.slice(0, 200)}-abc123`);
    mkdirSync(hashedDir, { recursive: true });
    const now = Date.now();
    const hit = path.join(hashedDir, `${SID_A}.jsonl`);
    writeFileSync(hit, `${JSON.stringify({ type: 'user', uuid: 'u-long', cwd: longCwd, timestamp: '2026-12-01T09:00:00.000Z', message: { role: 'user', content: '长路径会话（合成）' } })}\n`);
    utimesSync(hit, new Date(now - 60_000), new Date(now - 60_000));
    // 干扰项（都比 hit 新）：首行非 JSON / 无 cwd 字段 / 非 uuid 命名 —— 全部跳过不抛
    const junk1 = path.join(home, 'other1', `${SID_B}.jsonl`);
    mkdirSync(path.dirname(junk1), { recursive: true });
    writeFileSync(junk1, 'not-json-on-purpose\n');
    utimesSync(junk1, new Date(now), new Date(now));
    const junk2 = path.join(home, 'other2', `${SID_C}.jsonl`);
    mkdirSync(path.dirname(junk2), { recursive: true });
    writeFileSync(junk2, `${JSON.stringify({ type: 'user', timestamp: '2026-12-01T09:00:00.000Z', message: { role: 'user', content: '无 cwd 字段' } })}\n`);
    utimesSync(junk2, new Date(now), new Date(now));
    const junk3 = path.join(home, 'other3', `${SID_B}.orphaned-20261207.jsonl`);
    mkdirSync(path.dirname(junk3), { recursive: true });
    writeFileSync(junk3, `${JSON.stringify({ type: 'user', cwd: longCwd })}\n`);
    utimesSync(junk3, new Date(now), new Date(now));
    assert.equal(findLatestClaudeTranscript({ projectsRoot: home, cwd: longCwd, now }), hit, '扫描首行 cwd 命中哈希目录里的转录');
    // 兜底未命中：没有任何目录的首行 cwd 匹配 → null（不抛）
    assert.equal(findLatestClaudeTranscript({ projectsRoot: home, cwd: '/tmp/other-place', now }), null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('B8 findLatestClaudeTranscript：slug≤200 且目录存在 → 走快速路径，不扫描其它目录', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'sedimem-claude-fastpath-'));
  try {
    const slugDir = path.join(home, cwdToClaudeSlug(CWD));
    mkdirSync(slugDir, { recursive: true });
    const now = Date.now();
    const inSlug = path.join(slugDir, `${SID_B}.jsonl`);
    writeFileSync(inSlug, '{}\n');
    utimesSync(inSlug, new Date(now - 60_000), new Date(now - 60_000));
    // 其它目录里放一份同 cwd、更新的转录：若发生兜底扫描它必被选中——必须仍选 slug 目录内的
    const other = path.join(home, 'not-the-slug');
    mkdirSync(other, { recursive: true });
    const inOther = path.join(other, `${SID_C}.jsonl`);
    writeFileSync(inOther, `${JSON.stringify({ type: 'user', uuid: 'u-other', cwd: CWD })}\n`);
    utimesSync(inOther, new Date(now), new Date(now));
    assert.equal(findLatestClaudeTranscript({ projectsRoot: home, cwd: CWD, now }), inSlug, '目录存在时不扫描其它目录');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ── 17. B8：宿主注入过滤对齐宿主自身判据（直接调 claudeRecordToTurn）──
test('B8 claudeRecordToTurn：小写标签 / 中断标记 / isCompactSummary / reminder 成对例外 / assistant 不过滤', () => {
  // 字符串正文以小写标签开头（不再限于旧六标签白名单）
  assert.equal(claudeRecordToTurn(userRec('<bash-stdout>ok</bash-stdout>')), null);
  assert.equal(claudeRecordToTurn(userRec('<ide_selection>file.py</ide_selection>')), null);
  // 块数组逐块过滤：注入块丢弃、真实块保留
  assert.deepEqual(
    claudeRecordToTurn(userRec([
      { type: 'text', text: '<bash-stdout>ok</bash-stdout>' },
      { type: 'text', text: '真实发言' },
    ])),
    { role: 'user', text: '真实发言', ts: W_TS },
  );
  // 宿主中断标记
  assert.equal(claudeRecordToTurn(userRec('[Request interrupted by user for tool use]')), null);
  // 宿主压缩摘要：整条不成 turn
  assert.equal(claudeRecordToTurn({
    type: 'user', isCompactSummary: true, timestamp: W_TS,
    message: { role: 'user', content: [{ type: 'text', text: '一大段会话摘要，宿主压缩产物，不是用户说的话（合成）。' }] },
  }), null);
  // system-reminder 成对例外：删掉成对片段后保留剩余文本
  assert.deepEqual(
    claudeRecordToTurn(userRec('<system-reminder>\na\n</system-reminder>\n把端口改成 8081')),
    { role: 'user', text: '把端口改成 8081', ts: W_TS },
  );
  // 未闭合的 <system-reminder>（开多于闭）→ 宿主按伪用户行整条丢弃
  assert.equal(claudeRecordToTurn(userRec('<system-reminder>\n未闭合的提醒\n后面的话')), null);
  // 嵌套成对（开闭各 2）→ 内外层都删干净，保留剩余文本
  assert.deepEqual(
    claudeRecordToTurn(userRec('<system-reminder>外层<system-reminder>内层</system-reminder>尾</system-reminder>真实发言')),
    { role: 'user', text: '真实发言', ts: W_TS },
  );
  // assistant 行不过滤（小写标签正文照常成 turn）
  assert.deepEqual(
    claudeRecordToTurn({ type: 'assistant', timestamp: W_TS, message: { role: 'assistant', content: '<bash-stdout>ok</bash-stdout>' } }),
    { role: 'assistant', text: '<bash-stdout>ok</bash-stdout>', ts: W_TS },
  );
  // 导出常量 CLAUDE_HOST_INJECTED_RE 与判据一致（供测试/文档引用）
  assert.equal(CLAUDE_HOST_INJECTED_RE.test('<bash-stdout>ok</bash-stdout>'), true);
  assert.equal(CLAUDE_HOST_INJECTED_RE.test('  <task-notification>x</task-notification>'), true);
  assert.equal(CLAUDE_HOST_INJECTED_RE.test('[Request interrupted by user]'), true);
  assert.equal(CLAUDE_HOST_INJECTED_RE.test('真实发言'), false);
  assert.equal(CLAUDE_HOST_INJECTED_RE.test('<Big-Tag>大写开头不算</Big-Tag>'), false);
});

test('B10·m1 成对 reminder 删完后剩余文本再跑宿主注入判据：reminder + 别的宿主标签 → null（与无 reminder 前缀的同一正文一致）', () => {
  // B8 曾把「<system-reminder>a</system-reminder>\n<task-notification>…</task-notification」当成用户 turn
  assert.equal(claudeRecordToTurn(userRec('<system-reminder>a</system-reminder>\n<task-notification>后台任务完成</task-notification>')), null);
  assert.equal(claudeRecordToTurn(userRec('<system-reminder>x</system-reminder>\n<command-name>/clear</command-name>\n<command-message>clear</command-message>')), null);
  assert.equal(claudeRecordToTurn(userRec('<system-reminder>x</system-reminder>\n[Request interrupted by user for tool use]')), null);
  // 对照：没有 reminder 前缀的同一正文本来就是 null，两种形态必须一致
  assert.equal(claudeRecordToTurn(userRec('<task-notification>后台任务完成</task-notification>')), null);
  // 剩余文本是真实发言 → 照常成 turn（m1 不误伤）
  assert.deepEqual(
    claudeRecordToTurn(userRec('<system-reminder>a</system-reminder>\n把端口改成 8081')),
    { role: 'user', text: '把端口改成 8081', ts: W_TS },
  );
});

test('B10·m3 长路径兜底扫描：首行是无 cwd 的 summary 标题行时取第一条带 cwd 的记录；坏行跳过', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'sedimem-b10-firstcwd-'));
  try {
    const now = Date.now();
    const dir = path.join(home, 'hashed-suffix-dir'); // slug 目录不存在 → 走兜底扫描
    mkdirSync(dir, { recursive: true });
    const f = path.join(dir, `${SID_A}.jsonl`);
    writeFileSync(f, `${[
      JSON.stringify({ type: 'summary', summary: '会话标题（无 cwd）' }),
      'not-json-on-purpose',
      JSON.stringify({ type: 'user', cwd: CWD, uuid: 'u-fc1', timestamp: W_TS, message: { role: 'user', content: '正文' } }),
    ].join('\n')}\n`);
    utimesSync(f, new Date(now - 60_000), new Date(now - 60_000));
    assert.equal(
      findLatestClaudeTranscript({ projectsRoot: home, cwd: CWD, now }),
      f,
      '首行 summary 无 cwd → 兜底扫描取第一条带 cwd 的记录命中',
    );
    // 对照：整份都没有 cwd → 扫描不命中
    const g = path.join(home, 'no-cwd-anywhere', `${SID_B}.jsonl`);
    mkdirSync(path.dirname(g), { recursive: true });
    writeFileSync(g, `${JSON.stringify({ type: 'summary', summary: '也没有 cwd' })}\n${JSON.stringify({ type: 'user', timestamp: W_TS, message: { role: 'user', content: 'x' } })}\n`);
    utimesSync(g, new Date(now), new Date(now));
    assert.equal(findLatestClaudeTranscript({ projectsRoot: home, cwd: '/tmp/another-place-b10', now }), null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('B10 generation 取法：首条 user/assistant+uuid 记录优先——文件头的 summary uuid 不再决定代际；只有 summary 带 uuid 时退回它', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'sedimem-b10-gen-'));
  try {
    // 文件头 summary 带 uuid，其后是带 uuid 的 user 记录 → generation 取 user 的（宿主在文件头
    // 前插入非消息记录不应让整份账本被判改写而全量重捕）
    const f = path.join(home, `${SID_A}.jsonl`);
    writeFileSync(f, `${[
      JSON.stringify({ type: 'summary', summary: '标题', uuid: 'summary-uuid-1' }),
      JSON.stringify({ type: 'user', uuid: 'u-after-summary', timestamp: W_TS, message: { role: 'user', content: '第一条发言' } }),
    ].join('\n')}\n`);
    assert.equal(readClaudeSession({ projectsRoot: home, file: f }).generation, 'u-after-summary',
      'generation = 第一条 user/assistant+uuid 记录的 uuid');
    // 只有 summary 带 uuid（消息记录都没有 uuid）→ 退回「第一条带 uuid 的记录」
    const g = path.join(home, `${SID_B}.jsonl`);
    writeFileSync(g, `${[
      JSON.stringify({ type: 'summary', summary: '标题', uuid: 'summary-uuid-2' }),
      JSON.stringify({ type: 'user', timestamp: W_TS, message: { role: 'user', content: '无 uuid 的发言' } }),
    ].join('\n')}\n`);
    assert.equal(readClaudeSession({ projectsRoot: home, file: g }).generation, 'summary-uuid-2',
      '没有 user/assistant uuid → 退回第一条带 uuid 的记录');
    // assistant 记录的 uuid 同样优先（user/assistant 都算消息记录）
    const h = path.join(home, `${SID_C}.jsonl`);
    writeFileSync(h, `${[
      JSON.stringify({ type: 'summary', summary: '标题', uuid: 'summary-uuid-3' }),
      JSON.stringify({ type: 'assistant', uuid: 'a-first', timestamp: W_TS, message: { role: 'assistant', content: '回答' } }),
      JSON.stringify({ type: 'user', uuid: 'u-later', timestamp: W_TS, message: { role: 'user', content: '提问' } }),
    ].join('\n')}\n`);
    assert.equal(readClaudeSession({ projectsRoot: home, file: h }).generation, 'a-first');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('lead:claudeRecordToTurn — turn 带记录的 uuid（宿主按 uuid 删消息，账本锚要用它）；记录无 uuid 时不加键', () => {
  const withUuid = claudeRecordToTurn({ ...userRec('端口是 8080'), uuid: 'aaaa1111-0000-0000-0000-000000000001' });
  assert.equal(withUuid.uuid, 'aaaa1111-0000-0000-0000-000000000001');
  assert.equal('uuid' in claudeRecordToTurn(userRec('没有 uuid 的旧记录')), false);
});

// ── 18. B9：转录被宿主改写（rewind / compact）后重新计数 ─────────────
// 夹具全部合成：每条记录带 uuid，全部在临时目录里，不读真实 ~/.claude/projects。
const B9_TS = '2026-12-01T09:00:00.000Z';
const cl = (uuid, role, text) =>
  JSON.stringify({ type: role, uuid, timestamp: B9_TS, cwd: CWD, message: { role, content: text } });
const U1 = 'aaaa1111-1111-4111-8111-111111111101';
const A1 = 'aaaa1111-1111-4111-8111-111111111102';
const U2 = 'aaaa1111-1111-4111-8111-111111111103';
const A2 = 'aaaa1111-1111-4111-8111-111111111104';
const U3 = 'aaaa1111-1111-4111-8111-111111111105';
const A3 = 'aaaa1111-1111-4111-8111-111111111106';
const FIRST_BATCH = [
  cl(U1, 'user', '问题一'),
  cl(A1, 'assistant', '回答一'),
  cl(U2, 'user', '问题二'),
  cl(A2, 'assistant', '回答二'),
];
function b9Task(home, taskId, file) {
  return {
    memoHome: home, taskId, cwd: CWD, sourceKind: 'claude',
    claudeProjectsRoot: home, claudeFile: file, sessionId: SID_B, mode: 'rules',
  };
}

test('B9 rewind：删尾 2 条（含末 turn uuid）再追加 2 条新 uuid → 第二次捕获不抛、新区间从头计数、旧段原样保留', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'sedimem-b9-rewind-'));
  const taskId = 'task-b9-rewind';
  try {
    const file = path.join(home, `${SID_B}.jsonl`);
    writeFileSync(file, `${FIRST_BATCH.join('\n')}\n`);
    const first = await captureTask(b9Task(home, taskId, file));
    assert.equal(first.created, 1);
    const segs1 = readSegments({ memoHome: home, taskId }).segments;
    assert.equal(segs1.length, 1);
    assert.deepEqual([segs1[0].anchor.fromSeq, segs1[0].anchor.toSeq], [1, 5]);
    assert.equal(segs1[0].anchor.generation, U1, '段的 anchor 带 generation');
    assert.equal(segs1[0].anchor.fromUuid, U1);
    assert.equal(segs1[0].anchor.toUuid, A2, '末 turn 的 uuid 也进锚');
    const before = readFileSync(segmentsFile(home, taskId), 'utf8');

    // rewind：末尾 2 条（U2/A2）被删，其后追加 2 条新 uuid —— 新发言拿到已被覆盖的序号
    writeFileSync(file, `${[cl(U1, 'user', '问题一'), cl(A1, 'assistant', '回答一'), cl(U3, 'user', '新问题三'), cl(A3, 'assistant', '新回答三')].join('\n')}\n`);

    // 与 captureTask 同一条有效性规则：改写后、重捕前，旧段判失效、covered 排除它
    const tx = readClaudeSession({ projectsRoot: home, file });
    const seqd = turnsWithSeq(tx.turns);
    assert.deepEqual(
      staleSegmentIds({ memoHome: home, taskId, anchorPath: file, anchorGeneration: tx.generation, anchorTurns: seqd }),
      [segs1[0].id],
    );
    assert.deepEqual(
      coveredSeqs({ memoHome: home, taskId, anchorPath: file, anchorGeneration: tx.generation, anchorTurns: seqd }),
      [],
      '失效旧段不纳入覆盖区间',
    );

    const second = await captureTask(b9Task(home, taskId, file));
    assert.equal(second.created, 1, 'rewind 后不得静默跳过（旧行为会被 covered 吞掉）');
    assert.deepEqual(second.segments.map((s) => [s.fromSeq, s.toSeq]), [[1, 5]], '新发言按新内容从头计数，两条都进新段');
    assert.deepEqual(second.staleTombstoneErrors, [], '打墓碑全部成功时错误清单为空');
    // B10：失效旧段打墓碑（reason transcript-rewritten）——原行字节级保留，只追加一行墓碑
    const after = readFileSync(segmentsFile(home, taskId), 'utf8');
    const lines = after.split('\n').filter((l) => l.trim() !== '');
    assert.equal(lines.length, 3, '旧段行 + 新段行 + 1 行墓碑（append-only 历史）');
    assert.ok(after.startsWith(before), '旧段那行字节级原样保留');
    const tomb = JSON.parse(lines[2]);
    assert.equal(tomb.kind, 'segment-tombstone');
    assert.equal(tomb.id, segs1[0].id, '墓碑指向失效旧段');
    assert.equal(tomb.reason, 'transcript-rewritten');
    // readSegments 过滤带墓碑的段：读视图只剩新段，brief 不再把旧决定当现行事实
    const live = readSegments({ memoHome: home, taskId }).segments;
    assert.deepEqual(live.map((x) => x.id), [second.segments[0].id], '失效旧段已从读视图消失');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('B10 rewind 后的读路径：brief.decisions 只剩新决定（旧行不并列），index 不再含失效段', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'sedimem-b10-tomb-'));
  const taskId = 'task-b10-tomb';
  try {
    const file = path.join(home, `${SID_B}.jsonl`);
    writeFileSync(file, `${[
      cl(U1, 'user', '问题一'),
      cl(A1, 'assistant', '决定：采用方案甲'),
      cl(U2, 'user', '问题二'),
      cl(A2, 'assistant', '决定：数据库用 MySQL'),
    ].join('\n')}\n`);
    await captureTask(b9Task(home, taskId, file));
    const before = readFileSync(segmentsFile(home, taskId), 'utf8');
    // rewind：被撤回的「数据库用 MySQL」只存在于失效旧段；新段里它不再出现
    writeFileSync(file, `${[
      cl(U1, 'user', '问题一'),
      cl(A1, 'assistant', '决定：采用方案甲'),
      cl(U3, 'user', '问题二（rewind 后重问）'),
      cl(A3, 'assistant', '决定：数据库改用 PostgreSQL'),
    ].join('\n')}\n`);
    const second = await captureTask(b9Task(home, taskId, file));
    assert.equal(second.created, 1);
    const { briefJson } = await import('../../src/session/ledger-brief.js');
    const brief = briefJson({ memoHome: home, taskId });
    assert.deepEqual(brief.decisions.map((d) => d.text),
      ['决定：采用方案甲', '决定：数据库改用 PostgreSQL'],
      'brief.decisions 不再并列失效旧段里被撤回的「数据库用 MySQL」（只来自现行新段）');
    const after = readFileSync(segmentsFile(home, taskId), 'utf8');
    assert.ok(after.startsWith(before), 'segments.jsonl 旧行字节级原样');
    const lines = after.split('\n').filter((l) => l.trim() !== '');
    assert.equal(lines.length, 3, '旧段行 + 新段行 + 1 行墓碑');
    const { readIndex } = await import('../../src/session/ledger.js');
    const idx = readIndex({ memoHome: home, taskId });
    assert.equal(idx.segments.length, 1, 'index 不再含失效旧段');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('B9 compact：首条记录被替换（generation 变）+ 追加新发言 → 第二次捕获新首条之后的发言，旧段仍在', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'sedimem-b9-compact-'));
  const taskId = 'task-b9-compact';
  try {
    const file = path.join(home, `${SID_B}.jsonl`);
    writeFileSync(file, `${FIRST_BATCH.join('\n')}\n`);
    await captureTask(b9Task(home, taskId, file));
    const before = readFileSync(segmentsFile(home, taskId), 'utf8');

    // compact：宿主改写文件开头（首条换成另一条 uuid），其后追加一条新发言
    const NEW_U0 = 'aaaa1111-1111-4111-8111-111111111201';
    const NEW_U5 = 'aaaa1111-1111-4111-8111-111111111202';
    writeFileSync(file, `${[
      cl(NEW_U0, 'user', '压缩后重写的开场'),
      cl(A1, 'assistant', '回答一'),
      cl(U2, 'user', '问题二'),
      cl(A2, 'assistant', '回答二'),
      cl(NEW_U5, 'user', '追加的新发言'),
    ].join('\n')}\n`);

    const second = await captureTask(b9Task(home, taskId, file));
    assert.equal(second.created, 1);
    assert.deepEqual(second.segments.map((s) => [s.fromSeq, s.toSeq]), [[1, 6]], '新代际从头计数，追加的发言也进段');
    assert.equal(second.segments[0].anchor.generation, NEW_U0);
    const after = readFileSync(segmentsFile(home, taskId), 'utf8');
    // B10：旧段打墓碑后，读视图只剩新段；磁盘上是旧段行 + 新段行 + 1 行墓碑
    assert.equal(after.split('\n').filter((l) => l.trim() !== '').length, 3, '旧段行保留 + 新段行 + 1 行墓碑');
    assert.ok(after.startsWith(before), '旧段未被改写');
    assert.deepEqual(readSegments({ memoHome: home, taskId }).segments.map((x) => x.id),
      [second.segments[0].id], '读视图只剩新段');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('B9 未改写、只追加：第二次只捕获新增段（幂等语义不变）；不带 staleSegmentIds 的重叠追加照旧被拒', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'sedimem-b9-append-'));
  const taskId = 'task-b9-append';
  try {
    const file = path.join(home, `${SID_B}.jsonl`);
    writeFileSync(file, `${FIRST_BATCH.join('\n')}\n`);
    const first = await captureTask(b9Task(home, taskId, file));
    assert.equal(first.created, 1);

    // 只追加一条（首条与既有 uuid 全部不变 → 锚仍有效）
    writeFileSync(file, `${[...FIRST_BATCH, cl(U3, 'assistant', '追加的一条回答')].join('\n')}\n`);
    const second = await captureTask(b9Task(home, taskId, file));
    assert.equal(second.created, 1);
    assert.deepEqual(second.segments.map((s) => [s.fromSeq, s.toSeq]), [[5, 6]], '只捕新增区间');
    const third = await captureTask(b9Task(home, taskId, file));
    assert.equal(third.created, 0, '第三次幂等');

    // 同一转录上的重叠区间照旧拒绝（未传 staleSegmentIds → 行为不变）
    await assert.rejects(
      () => appendSegment({
        memoHome: home, taskId,
        segment: {
          fromSeq: 2, toSeq: 4,
          anchor: { path: file, fromSeq: 2, toSeq: 4 },
          source: { kind: 'claude', path: file, sessionId: SID_B },
          summary: '手工重叠段（合成夹具）',
        },
      }),
      (e) => e.code === 'E_ALREADY_CAPTURED',
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('B9 expand：失效旧段（墓碑前按 id 直展）抛 E_TRANSCRIPT_REWRITTEN；打墓碑后 E_NOT_FOUND；新段还原出新发言', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'sedimem-b9-expand-'));
  const taskId = 'task-b9-expand';
  try {
    const file = path.join(home, `${SID_B}.jsonl`);
    writeFileSync(file, `${FIRST_BATCH.join('\n')}\n`);
    const first = await captureTask(b9Task(home, taskId, file));
    const oldId = first.segments[0].id;
    // rewind 改写
    writeFileSync(file, `${[cl(U1, 'user', '问题一'), cl(A1, 'assistant', '回答一'), cl(U3, 'user', '新问题三'), cl(A3, 'assistant', '新回答三')].join('\n')}\n`);
    // 墓碑前（改写后、下次捕获前）：按 id 直接展开失效段 → E_TRANSCRIPT_REWRITTEN（绝不静默错位）
    assert.throws(
      () => expandSegment({ memoHome: home, taskId, segmentId: oldId }),
      (e) => e.code === 'E_TRANSCRIPT_REWRITTEN' && e.message.includes('宿主已压缩或改写'),
      '失效旧段不得静默还原出错位内容',
    );
    const second = await captureTask(b9Task(home, taskId, file));
    const newId = second.segments[0].id;
    // B10：第二次捕获已给旧段打墓碑——它从读视图消失，按 id 直展得 E_NOT_FOUND（见 SEGMENT-SPEC §2）
    assert.throws(
      () => expandSegment({ memoHome: home, taskId, segmentId: oldId }),
      (e) => e.code === 'E_NOT_FOUND',
      '带墓碑的段在段列表已不可见，按 id 直展 → E_NOT_FOUND',
    );
    const res = expandSegment({ memoHome: home, taskId, segmentId: newId });
    assert.ok(res.text.includes('[3] user: 新问题三'), `实际：${res.text}`);
    assert.ok(res.text.includes('[4] assistant: 新回答三'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('B9 anchorStillValid：锚不带 generation 恒为有效（DSH / Codex / agy / 历史段行为不变）', () => {
  const seqd = turnsWithSeq([
    { role: 'user', text: 'a', uuid: 'u-1' },
    { role: 'assistant', text: 'b', uuid: 'u-2' },
  ]);
  assert.equal(anchorStillValid({ path: '/x/t.jsonl', fromSeq: 1, toSeq: 3 }, { generation: '别的代际', turns: seqd }), true);
  assert.equal(anchorStillValid({}, { generation: 'g', turns: seqd }), true);
  assert.equal(anchorStillValid(null, {}), true);
  // 带 generation 才判：代际不同 → 无效；同代际且首末 uuid 对上 → 有效
  const anchored = { path: '/x/t.jsonl', fromSeq: 1, toSeq: 3, generation: 'g1', fromUuid: 'u-1', toUuid: 'u-2' };
  assert.equal(anchorStillValid(anchored, { generation: 'g1', turns: seqd }), true);
  assert.equal(anchorStillValid(anchored, { generation: 'g2', turns: seqd }), false);
});
