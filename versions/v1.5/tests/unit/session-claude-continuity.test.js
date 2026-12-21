// Claude 自动捕获的宿主选择和转录改写回归。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { captureTask, turnsWithSeq } from '../../src/session/capture.js';
import { cwdToSessionSlug } from '../../src/session/transcript.js';
import { cwdToClaudeSlug, readClaudeSession } from '../../src/session/transcript-claude.js';
import { postToolAutoCapture, startAutoCaptureWatcher } from '../../src/session/auto-capture.js';
import {
  anchorStillValid, appendSegment, coveredSeqs, readSegments, segmentsFile, staleSegmentIds,
} from '../../src/session/ledger.js';
import { expandSegment } from '../../src/session/expand.js';
const SID_A = '11111111-1111-4111-8111-111111111111';
const SID_B = '22222222-2222-4222-8222-222222222222';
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

// ── 11. B7：宿主判定与 cwd 兜底（全部注入根目录，不读真实宿主目录）──
function b7BoundIds(home, taskId) {
  try {
    const meta = JSON.parse(readFileSync(path.join(home, 'sessions', taskId, 'meta.json'), 'utf8'));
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
    writeFileSync(claudeFile, JSON.stringify({ type: 'user', cwd: CWD, message: { role: 'user', content: '继续工作' } }));
    utimesSync(claudeFile, new Date(now - 47 * 3_600_000), new Date(now - 47 * 3_600_000));
    b7Ledger(home, taskId);
    const calls = [];
    const r = await postToolAutoCapture({
      state: { scope: `session:${taskId}`, cwd: CWD },
      toolName: 'memory_write',
      overrides: b7Base({ home, taskId, now, captureTaskImpl: b7Stub(calls) }),
    });
    assert.ok(r === null || r?.ran === false, `应不捕获：${JSON.stringify(r)}`);
    assert.equal(calls.length, 0, '不得触发 captureTask');
    assert.deepEqual(b7BoundIds(home, taskId), [], '陈旧转录的会话 id 不得写进 hostSessionIds');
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
    writeFileSync(claudeFile, JSON.stringify({ type: 'user', cwd: CWD, message: { role: 'user', content: '继续工作' } }));
    utimesSync(claudeFile, new Date(now), new Date(now));
    b7Ledger(home, taskId);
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
    assert.deepEqual(b7BoundIds(home, taskId), [], '兜底猜测的 id 不得写进 hostSessionIds');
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
    writeFileSync(claudeFile, JSON.stringify({ type: 'user', cwd: CWD, message: { role: 'user', content: '继续工作' } }));
    utimesSync(claudeFile, new Date(now), new Date(now));
    b7Ledger(home, taskId);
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
    assert.deepEqual(b7BoundIds(home, taskId), [SID_A], 'hostSessionIds 里只有内层 Claude 的 id');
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
    writeFileSync(claudeFile, JSON.stringify({ type: 'user', cwd: CWD, message: { role: 'user', content: '继续工作' } }));
    utimesSync(claudeFile, new Date(now), new Date(now));
    // B10（M5 夹具）：再放一份 90 秒内的同 cwd DSH 转录——歧义 fail-closed 那一行若被删，
    // 歧义 env 落进 cwd 兜底时这份新鲜转录必须不被捕（0 次调用才是非空转的断言）
    const dshFile = path.join(home, 'dsh', cwdToSessionSlug(CWD), 'dsh-outer', 'session.v4.jsonl.zstd');
    mkdirSync(path.dirname(dshFile), { recursive: true });
    writeFileSync(dshFile, 'z');
    utimesSync(dshFile, new Date(now), new Date(now));
    b7Ledger(home, taskId);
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
    assert.deepEqual(b7BoundIds(home, taskId), [], 'hostSessionIds 为空');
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
    writeFileSync(claudeFile, JSON.stringify({ type: 'user', cwd: CWD, message: { role: 'user', content: '继续工作' } }));
    utimesSync(claudeFile, new Date(now), new Date(now));
    b7Ledger(home, taskId);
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
    assert.deepEqual(b7BoundIds(home, taskId), [], '显式 id 也不得在歧义 env 下登记');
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
    writeFileSync(codexFile, `${JSON.stringify({ timestamp: new Date(now).toISOString(), type: 'session_meta', payload: { session_id: codexSid, cwd: CWD } })}\n{"type":"response_item","payload":{"role":"user","content":"用户消息"}}\n`);
    utimesSync(codexFile, new Date(now), new Date(now));
    const slugDir = path.join(home, 'claude', cwdToClaudeSlug(CWD));
    mkdirSync(slugDir, { recursive: true });
    const claudeFile = path.join(slugDir, `${SID_B}.jsonl`);
    writeFileSync(claudeFile, JSON.stringify({ type: 'user', cwd: CWD, message: { role: 'user', content: '继续工作' } }));
    utimesSync(claudeFile, new Date(now), new Date(now));
    b7Ledger(home, taskId);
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
    assert.deepEqual(b7BoundIds(home, taskId), [], 'cwd 兜底猜测一律不落库');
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
    writeFileSync(claudeFile, JSON.stringify({ type: 'user', cwd: CWD, message: { role: 'user', content: '继续工作' } }));
    utimesSync(claudeFile, new Date(now - maxAgeMs - 1), new Date(now - maxAgeMs - 1));
    b7Ledger(home, taskId);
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
    assert.deepEqual(b7BoundIds(home, taskId), []);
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
    writeFileSync(claudeFile, JSON.stringify({ type: 'user', cwd: CWD, message: { role: 'user', content: '继续工作' } }));
    utimesSync(claudeFile, new Date(now), new Date(now));
    b7Ledger(home, taskId);
    const calls = [];
    await postToolAutoCapture({
      state: { scope: `session:${taskId}`, cwd: CWD },
      toolName: 'memory_search',
      overrides: b7Base({ home, taskId, now, captureTaskImpl: b7Stub(calls) }),
    });
    assert.equal(calls.length, 1, '前置：猜测捕获发生了一次');
    assert.deepEqual(b7BoundIds(home, taskId), [], '猜测的 id 不在登记表');

    b7Ledger(home, 'watch-control');
    writeFileSync(path.join(home, 'sessions', 'watch-control', 'meta.json'),
      JSON.stringify({ status: 'open', hostSessionId: SID_A }));
    // watcher 只按已登记 id 续捕：stub 收集每轮 tick 的 maybeAutoCapture 入参
    const watcherCalls = [];
    const w = startAutoCaptureWatcher({
      memoHome: home,
      intervalMs: 60_000,
      policy: BASE_POLICY,
      clock: { nowMs: () => now },
      maybeImpl: async (args) => {
        watcherCalls.push(args);
        return { ran: false };
      },
      pidFile: path.join(home, 'autocapture-watch.b7.pid'),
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
    assert.equal(lines.length, 3, '旧段行 + 1 行墓碑 + 新段行（append-only 历史）');
    assert.ok(after.startsWith(before), '旧段那行字节级原样保留');
    const tomb = JSON.parse(lines[1]);
    assert.equal(JSON.parse(lines[2]).id, second.segments[0].id);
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
    assert.equal(lines.length, 3, '旧段行 + 1 行墓碑 + 新段行');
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
    // B10：旧段打墓碑后，读视图只剩新段；磁盘上是旧段行 + 1 行墓碑 + 新段行
    assert.equal(after.split('\n').filter((l) => l.trim() !== '').length, 3, '旧段行保留 + 1 行墓碑 + 新段行');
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
        allowCreate: true,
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

test('M1 真实 service + LLM rewind 同步撤回物化记录，旧来源不能进入简报和晋升', async t => {
  const { serviceFactory } = await import('../support/session-factory.js');
  const { briefJson } = await import('../../src/session/ledger-brief.js');
  const support = await import('../../src/session/cli-support.js');
  const memoHome = mkdtempSync(path.join(tmpdir(), 'memo-llm-rewind-'));
  t.after(() => rmSync(memoHome, { recursive: true, force: true }));
  const taskId = 'rewind';
  const scope = 'session:rewind';
  b7Ledger(memoHome, taskId);
  const service = await serviceFactory({ memoHome, scope });
  const main = await serviceFactory({ memoHome, scope: 'repo:rewind' });
  t.after(() => Promise.all([service.close(), main.close()]));
  const file = path.join(memoHome, SID_B + '.jsonl');
  const run = (rows, db) => {
    writeFileSync(file, rows.join('\n') + '\n');
    return captureTask({ ...b9Task(memoHome, taskId, file), mode: 'llm',
      llmPort: { complete: async () => JSON.stringify({ summary: db, decisions: ['数据库改用 ' + db] }) },
      writeSessionRecord: ({ record }) => service.write(record),
      forgetStaleRecords: args => support.forgetStaleRecords(service, args) });
  };
  const first = await run(FIRST_BATCH, 'MySQL');
  const oldTag = 'from-segment:' + first.segments[0].id;
  const old = [...service._records.values()].find(r => r.tags.includes(oldTag));
  assert.ok(old);
  await run([...FIRST_BATCH.slice(0, 2), cl(U3, 'user', '重问'), cl(A3, 'assistant', '改用新库')], 'PostgreSQL');
  assert.equal(service._records.get(old.id).status, 'tombstoned');
  await service.write({ text: '漏撤回的 MySQL', kind: 'decision', tags: [oldTag], source: { agent: 'capture' } });
  await service.write({ text: '人工保留', kind: 'decision', tags: [oldTag], source: { agent: 'cli' } });
  const brief = briefJson({ memoHome, taskId });
  assert.doesNotMatch(JSON.stringify(brief), /MySQL/);
  const result = await support.closeSessionWithPromotion({ memoHome, service, scope, main, closedAt: () => new Date().toISOString() });
  assert.deepEqual(result.promoted.map(r => r.text).sort(), ['人工保留', '数据库改用 PostgreSQL'].sort());
  assert.doesNotMatch(JSON.stringify([...main._records.values()]), /MySQL/);
});

test('R3 Claude 墓碑 EIO 后补写、交接和重试晋升均排除失效段', async t => {
  const { default: fs } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const { serviceFactory } = await import('../support/session-factory.js');
  const { maybeAutoCapture } = await import('../../src/session/auto-capture.js');
  const { runCloseCapture, closeSessionWithPromotion } = await import('../../src/session/cli-support.js');
  const { syncTaskMeta, readUnifiedTaskMeta } = await import('../../src/session/task-meta.js');
  const memoHome = mkdtempSync(path.join(tmpdir(), 'memo-rewind-eio-'));
  t.after(() => rmSync(memoHome, { recursive: true, force: true }));
  const taskId = 'rewind';
  const scope = 'session:rewind';
  syncTaskMeta({ memoHome, taskId, patch: { repo: CWD, parentScope: 'repo:main' } });
  const service = await serviceFactory({ memoHome, scope });
  const main = await serviceFactory({ memoHome, scope: 'repo:main' });
  t.after(() => Promise.all([service.close(), main.close()]));
  const file = path.join(memoHome, SID_B + '.jsonl');
  const opts = b9Task(memoHome, taskId, file);
  writeFileSync(file, FIRST_BATCH.join('\n') + '\n');
  const first = await captureTask({ ...opts, mode: 'llm',
    llmPort: { complete: async () => JSON.stringify({ summary: '旧摘要', decisions: ['旧决定', '漏写内容'], nextSteps: ['旧步骤'] }) },
    writeSessionRecord: ({ record }) => record.text === '旧决定' ? service.write(record) : Promise.reject(new Error('漏写')),
  });
  assert.equal(first.materialized, 1);
  const old = first.segments[0].id;
  writeFileSync(file, [...FIRST_BATCH.slice(0, 2), cl(U3, 'user', '重问'), cl(A3, 'assistant', '新回答')].join('\n') + '\n');
  const append = fs.appendFileSync;
  const mock = t.mock.method(fs, 'appendFileSync', (target, data, ...rest) => {
    if (target === segmentsFile(memoHome, taskId) && JSON.parse(data).kind === 'segment-tombstone') {
      throw Object.assign(new Error('墓碑追加失败'), { code: 'EIO' });
    }
    return append(target, data, ...rest);
  });
  syncBuiltinESMExports();
  let capture;
  try {
    capture = await runCloseCapture({ memoHome, taskId, service, env: {},
      maybeImpl: args => maybeAutoCapture({ ...args, ...opts, claudeRoot: memoHome,
        policy: { session: { ledger: { llmMode: 'llm' } } },
        llmPort: { ready: true, complete: async () => JSON.stringify({ summary: '新摘要', nextSteps: ['新步骤'] }) } }),
    });
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(capture.autoCapture.staleTombstoneErrors[0].code, 'EIO');
  assert.equal(capture.partialErrors[0].id, old);
  assert.ok(readSegments({ memoHome, taskId }).segments.some(s => s.id === old));
  assert.equal(capture.autoCapture.materialized, 0);
  assert.deepEqual(capture.staleIds, [old]);
  const close = { memoHome, service, scope, main, closedAt: () => new Date().toISOString() };
  const write = main.write.bind(main);
  main.write = async () => { throw new Error('模拟中断'); };
  await assert.rejects(closeSessionWithPromotion({ ...close, excludeSegmentIds: capture.staleIds }), /模拟中断/);
  assert.deepEqual(readUnifiedTaskMeta(memoHome, taskId).meta.closingExcludedSegmentIds, [old]);
  main.write = write;
  const result = await closeSessionWithPromotion(close);
  assert.deepEqual(result.promoted, []);
  const handoff = readFileSync(result.handoffPath, 'utf8');
  assert.match(handoff, /新步骤/);
  assert.doesNotMatch(handoff + JSON.stringify([...main._records.values()]), /旧决定|漏写内容|旧摘要|旧步骤/);
  assert.equal(readUnifiedTaskMeta(memoHome, taskId).meta.status, 'closed');
});

for (const fail of [false, true]) test('R4 Claude 超时排除失效段 ' + (fail ? '墓碑 EIO' : '墓碑成功'), async t => {
  const { default: fs } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const { serviceFactory } = await import('../support/session-factory.js');
  const { maybeAutoCapture } = await import('../../src/session/auto-capture.js');
  const { runCloseCapture, closeSessionWithPromotion } = await import('../../src/session/cli-support.js');
  const { syncTaskMeta } = await import('../../src/session/task-meta.js');
  const memoHome = mkdtempSync(path.join(tmpdir(), 'memo-rewind-timeout-'));
  t.after(() => rmSync(memoHome, { recursive: true, force: true }));
  const taskId = 'rewind', scope = 'session:rewind';
  syncTaskMeta({ memoHome, taskId, patch: { repo: CWD, parentScope: 'repo:main' } });
  const service = await serviceFactory({ memoHome, scope });
  const main = await serviceFactory({ memoHome, scope: 'repo:main' });
  t.after(() => Promise.all([service.close(), main.close()]));
  const file = path.join(memoHome, SID_B + '.jsonl');
  writeFileSync(file, cl('old', 'user', '旧问题') + '\n');
  await appendSegment({ memoHome, taskId, segment: {
    id: 's1', mode: 'llm', fromSeq: 1, toSeq: 2, anchor: { path: file, generation: 'old', fromSeq: 1, toSeq: 2 },
    source: { kind: 'claude', sessionId: SID_B, path: file }, summary: '旧摘要', decisions: ['旧决定'], nextSteps: ['旧步骤'],
  } });
  writeFileSync(file, cl('new', 'user', '重写后的问题') + '\n');
  const events = [];
  const append = fs.appendFileSync;
  const mock = t.mock.method(fs, 'appendFileSync', (target, data, ...rest) => {
    if (target === segmentsFile(memoHome, taskId) && JSON.parse(data).kind === 'segment-tombstone') {
      events.push('retire');
      if (fail) throw Object.assign(new Error('墓碑追加失败'), { code: 'EIO' });
    }
    return append(target, data, ...rest);
  });
  syncBuiltinESMExports();
  let capture;
  try {
    capture = await runCloseCapture({ memoHome, taskId, service, env: {}, timeoutMs: 50,
      maybeImpl: args => maybeAutoCapture({ ...args, ...b9Task(memoHome, taskId, file), claudeRoot: memoHome,
        policy: { session: { ledger: { llmMode: 'llm' } } },
        llmPort: { ready: true, complete() { events.push('llm'); return new Promise(() => {}); } } }),
    });
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(capture.autoCapture.reason, 'timeout');
  const result = await closeSessionWithPromotion({ memoHome, taskId, service, scope, main,
    closedAt: () => new Date().toISOString(), excludeSegmentIds: capture.staleIds });
  assert.deepEqual(capture.staleIds, ['s1']);
  assert.equal(capture.autoCapture.materialized, 0);
  assert.deepEqual(events, ['retire', 'llm']);
  assert.equal(readSegments({ memoHome, taskId }).segments.some(s => s.id === 's1'), fail);
  assert.deepEqual(result.promoted, []);
  assert.doesNotMatch(readFileSync(result.handoffPath, 'utf8') + JSON.stringify([...main._records.values()]), /旧决定|旧步骤|旧摘要/);
});
