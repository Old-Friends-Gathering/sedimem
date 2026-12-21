// tests/unit/expand.test.js — B2 段展开（versions/v1.2/src/session/expand.js）
// 覆盖（SPEC §6）：按 anchor 重读转录，把 [fromSeq, toSeq) 的 turn 还原成 `[seq] role: text`；
//   - 用 tests/fixtures 的两帧 zstd fixture（同 transcript-real.test.js 做法），验证跨帧解码 + seq 对齐；
//   - turn/start 不算对话 turn，行数 = 区间内 turn 数；
//   - toFile=true 写到 sessions/<taskId>/expanded/<segmentId>.txt 并返回路径；
//   - 段不存在抛 E_NOT_FOUND；转录缺失抛 E_TRANSCRIPT_UNAVAILABLE；相对 anchor.path 走 sessionsRoot。
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { appendSegment } from '../../src/session/ledger.js';
import { newId } from '../../src/core/ids.js';
import { expandSegment } from '../../src/session/expand.js';
import { readClaudeSession } from '../../src/session/transcript-claude.js';
import { readCodexSession } from '../../src/session/transcript.js';
import { readAgyConversation } from '../../src/session/transcript-agy.js';
import { FIXTURE_FILE, generateFixture } from '../fixtures/transcript/generate.mjs';

const MS = Date.parse('2026-11-15T09:45:00.000Z');
const ISO = new Date(MS).toISOString();
const clock = { nowMs: () => MS, now: () => ISO };

let home;
let idCounter = 0;

beforeEach(() => {
  generateFixture(); // 幂等：CI 上二进制未必入库，就地生成
  home = mkdtempSync(path.join(tmpdir(), 'memo-expand-'));
  idCounter = 0;
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function makeSegment(fromSeq, toSeq, over = {}) {
  idCounter += 1;
  return {
    id: `seg_${newId(MS + idCounter)}`,
    taskId: 'unused',
    fromSeq,
    toSeq,
    createdAt: ISO,
    source: { kind: 'dsh', path: FIXTURE_FILE, sessionId: 'fixture-session', frames: 2 },
    anchor: { path: FIXTURE_FILE, fromSeq, toSeq },
    summary: `段 [${fromSeq}, ${toSeq}) 摘要`,
    facts: [],
    decisions: [],
    gotchas: [],
    pendingJobs: [],
    files: [],
    nextSteps: [],
    tokens: null,
    trust: 'T1',
    taint: [],
    quarantined: false,
    mode: 'rules',
    ...over,
  };
}

/** 造一个任务账本，返回写入的段（每段区间互不相交，appendSegment 会校验） */
async function seedTask(taskId, ranges) {
  const out = [];
  for (const [fromSeq, toSeq, over] of ranges) {
    const segment = makeSegment(fromSeq, toSeq, over);
    await appendSegment({ allowCreate: true, memoHome: home, taskId, segment, clock });
    out.push(segment);
  }
  return out;
}

/** 把展开文本解析回 [{seq, role, text}]，用于断言「行数与 seq 对得上」 */
function parseExpanded(text) {
  if (text === '') return [];
  return text.split('\n').map((line) => {
    const m = /^\[(\d+)\] ([a-zA-Z_]+): ([\s\S]*)$/.exec(line);
    assert.ok(m, `展开行格式必须是 "[seq] role: text"，实际：${JSON.stringify(line)}`);
    return { seq: Number(m[1]), role: m[2], text: m[3] };
  });
}

// agy 夹具：最小 protobuf 编码器（只覆盖 14/15 两种正文步），与 session-agy-capture.test.js
// 各自独立（测试文件之间不互相 import，避免把那边的测试与本文件的 side effect 串起来）。
function pbVarint(n) {
  let v = BigInt(n);
  const bytes = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    bytes.push(b);
  } while (v > 0n);
  return Buffer.from(bytes);
}
function pbTag(field, wireType) { return pbVarint((BigInt(field) << 3n) | BigInt(wireType)); }
function pbLenDelim(field, bytes) { return Buffer.concat([pbTag(field, 2), pbVarint(bytes.length), Buffer.from(bytes)]); }
function pbStr(field, s) { return pbLenDelim(field, Buffer.from(String(s), 'utf8')); }
function pbInt(field, n) { return Buffer.concat([pbTag(field, 0), pbVarint(n)]); }

/** 建 agy steps 库（idx 从 1 起，status=3 DONE；14 正文在 f19.f2、15 在 f20.f1）。 */
function createAgyStepsDb(file, rows) {
  const payloads = rows.map((r) => {
    const timeMsg = pbLenDelim(1, Buffer.concat([pbInt(1, 1790000000), pbInt(2, 0)]));
    const inner = r.stepType === 14 ? pbStr(2, r.text) : pbStr(1, r.text);
    const bodyField = r.stepType === 14 ? 19 : 20;
    return Buffer.concat([pbInt(1, r.stepType), pbLenDelim(5, timeMsg), pbLenDelim(bodyField, inner)]);
  });
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0,
    status integer NOT NULL DEFAULT 0, step_payload blob)`);
  const ins = db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)');
  payloads.forEach((p, i) => ins.run(i + 1, rows[i].stepType, 3, p));
  db.close();
}

describe('expand: fixture 两帧 zstd 的 seq 对齐（B10：DSH 序号按「产生 turn 的记录序」，turn/start 不占号）', () => {
  test('段 [1,3)：展开 user/assistant 两条，行首 seq 与转录一致', async () => {
    const [seg] = await seedTask('t-basic', [[1, 3]]);

    const res = expandSegment({ memoHome: home, taskId: 't-basic', segmentId: seg.id });

    assert.equal(res.text, [
      '[1] user: 你好，这是第一帧的用户消息。',
      '[2] assistant: 收到第一帧：上海天气晴。',
    ].join('\n'));
    assert.equal(res.chars, res.text.length);
    assert.equal(res.file, undefined, '未传 toFile 时不写文件');
    assert.ok(!existsSync(path.join(home, 'sessions', 't-basic', 'expanded')));

    const turns = parseExpanded(res.text);
    assert.equal(turns.length, 2, '行数 = 区间内对话 turn 数（turn/start 不算）');
    assert.deepEqual(turns.map((t) => t.seq), [1, 2]);
    assert.deepEqual(turns.map((t) => t.role), ['user', 'assistant']);
  });

  test('跨帧区间 [2,4)：跨两帧 zstd 拼接后按序对齐（事件 seq 3/5 的两条 turn 在新口径下是第 2、3 条）', async () => {
    const [seg] = await seedTask('t-cross', [[2, 4]]);

    const res = expandSegment({ memoHome: home, taskId: 't-cross', segmentId: seg.id });
    const turns = parseExpanded(res.text);

    assert.deepEqual(turns.map((t) => t.seq), [2, 3], 'turn/start 不占号：4 条 turn 的序号是 1..4');
    assert.deepEqual(turns.map((t) => t.text), [
      '收到第一帧：上海天气晴。',
      '第二帧：请总结一下。',
    ]);
  });

  test('整段 [1,5)：4 个 turn 全部展开，行数与 seq 一一对应', async () => {
    const [seg] = await seedTask('t-all', [[1, 5]]);
    const res = expandSegment({ memoHome: home, taskId: 't-all', segmentId: seg.id });
    const turns = parseExpanded(res.text);
    assert.deepEqual(turns.map((t) => t.seq), [1, 2, 3, 4]);
    assert.deepEqual(turns.map((t) => t.role), ['user', 'assistant', 'user', 'assistant']);
    assert.equal(turns[3].text, '第二帧总结：一切正常。', '第 2 帧 data.message.content 形状也要解出');
  });
});

describe('expand: toFile / 错误路径', () => {
  test('toFile=true 写到 sessions/<taskId>/expanded/<segmentId>.txt 并返回绝对路径', async () => {
    const [seg] = await seedTask('t-file', [[1, 3]]);

    const res = expandSegment({ memoHome: home, taskId: 't-file', segmentId: seg.id, toFile: true });

    const expected = path.join(home, 'sessions', 't-file', 'expanded', `${seg.id}.txt`);
    assert.equal(res.file, expected);
    assert.ok(existsSync(expected), '文件必须落盘');
    assert.equal(readFileSync(expected, 'utf8'), res.text);
  });

  test('toFile=显式路径：写到指定位置（本地 CLI --out）', async () => {
    const [seg] = await seedTask('t-out', [[1, 3]]);
    const out = path.join(home, 'exports', 'seg.txt');
    const res = expandSegment({ memoHome: home, taskId: 't-out', segmentId: seg.id, toFile: out });
    assert.equal(res.file, out);
    assert.equal(readFileSync(out, 'utf8'), res.text);
  });

  test('段不存在 / 任务不存在 → E_NOT_FOUND', async () => {
    const [seg] = await seedTask('t-missing', [[2, 4]]);
    assert.throws(
      () => expandSegment({ memoHome: home, taskId: 't-missing', segmentId: 'seg_nope000000000000000000000' }),
      (e) => e.code === 'E_NOT_FOUND' && /seg_nope/.test(e.message),
    );
    assert.throws(
      () => expandSegment({ memoHome: home, taskId: 't-no-task', segmentId: seg.id }),
      (e) => e.code === 'E_NOT_FOUND',
    );
  });

  test('anchor 指向的转录不存在 → E_TRANSCRIPT_UNAVAILABLE，错误里带已尝试路径', async () => {
    const [seg] = await seedTask('t-gone', [[2, 4, {
      anchor: { path: path.join(home, 'nope', 'missing.jsonl.zstd'), fromSeq: 2, toSeq: 4 },
    }]]);
    assert.throws(
      () => expandSegment({ memoHome: home, taskId: 't-gone', segmentId: seg.id }),
      (e) => e.code === 'E_TRANSCRIPT_UNAVAILABLE' && /已尝试/.test(e.message),
    );
  });

  test('anchor.path 为相对路径时按 sessionsRoot 解析', async () => {
    const sessionsRoot = path.dirname(FIXTURE_FILE);
    const [seg] = await seedTask('t-rel', [[1, 3, {
      anchor: { path: path.basename(FIXTURE_FILE), fromSeq: 2, toSeq: 4 },
    }]]);
    const res = expandSegment({
      memoHome: home, taskId: 't-rel', segmentId: seg.id, sessionsRoot,
    });
    assert.equal(parseExpanded(res.text).length, 2);
  });

  test('参数校验：非法 segmentId / toFile → E_INVALID_ARG', async () => {
    const [seg] = await seedTask('t-bad', [[2, 4]]);
    assert.throws(
      () => expandSegment({ memoHome: home, taskId: 't-bad', segmentId: '../escape' }),
      (e) => e.code === 'E_INVALID_ARG',
    );
    assert.throws(
      () => expandSegment({ memoHome: home, taskId: 't-bad', segmentId: seg.id, toFile: 7 }),
      (e) => e.code === 'E_INVALID_ARG',
    );
  });
});

// ── B9：按段的 source.kind 还原（claude / codex / agy），不再拿 DSH 解析器硬读 ──
describe('expand: B9 按来源还原', () => {
  const TS = '2026-12-07T09:00:00.000Z';

  test('claude 段：展开文本的行数、序号、role 与 readClaudeSession 的 turns 一致', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'memo-expand-claude-'));
    try {
      const f = path.join(dir, 'b9-claude-sess.jsonl');
      const line = (uuid, role, text) =>
        JSON.stringify({ type: role, uuid, timestamp: TS, message: { role, content: text } });
      writeFileSync(f, `${[
        line('u-ccc1', 'user', '把展开按来源接上。'),
        line('u-ccc2', 'assistant', '结论：claude 段用 readClaudeSession 还原。'),
        line('u-ccc3', 'user', '那 codex 与 agy 也一样处理。'),
      ].join('\n')}\n`);
      const tx = readClaudeSession({ file: f });
      const segment = makeSegment(1, 4, {
        anchor: { path: f, fromSeq: 1, toSeq: 4, generation: tx.generation, fromUuid: 'u-ccc1', toUuid: 'u-ccc3' },
        source: { kind: 'claude', path: f, sessionId: 'b9-claude-sess', events: 3 },
      });
      await appendSegment({ allowCreate: true, memoHome: home, taskId: 't-b9-claude', segment, clock });

      const res = expandSegment({ memoHome: home, taskId: 't-b9-claude', segmentId: segment.id });
      const parsed = parseExpanded(res.text);
      assert.deepEqual(parsed.map((t) => t.seq), [1, 2, 3]);
      assert.deepEqual(parsed.map((t) => t.role), tx.turns.map((t) => t.role));
      assert.deepEqual(parsed.map((t) => t.text), tx.turns.map((t) => t.text));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('codex 段：与 readCodexSession 的 turns 一致（用户发言与助手发言都在，序号从 1 起）', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'memo-expand-codex-'));
    try {
      const f = path.join(dir, 'rollout-b9.jsonl');
      const rec = (type, payload) => JSON.stringify({ timestamp: TS, type, payload });
      const msg = (role, text) => rec('response_item', { type: 'message', role, content: [{ type: 'input_text', text }] });
      writeFileSync(f, `${[
        rec('session_meta', { session_id: 'b9-codex-sess', id: 'b9-codex-sess' }),
        msg('user', '先读一下账本，再评估 expand。'),
        msg('assistant', '结论：codex 段用 readCodexSession 还原。'),
      ].join('\n')}\n`);
      const tx = readCodexSession({ sessionsRoot: dir, file: f });
      const segment = makeSegment(1, 3, {
        anchor: { path: f, fromSeq: 1, toSeq: 3 },
        source: { kind: 'codex', path: f, sessionId: 'b9-codex-sess', events: 3 },
      });
      await appendSegment({ allowCreate: true, memoHome: home, taskId: 't-b9-codex', segment, clock });

      const res = expandSegment({ memoHome: home, taskId: 't-b9-codex', segmentId: segment.id });
      const parsed = parseExpanded(res.text);
      assert.deepEqual(parsed.map((t) => t.seq), [1, 2]);
      assert.deepEqual(parsed.map((t) => t.role), tx.turns.map((t) => t.role));
      assert.deepEqual(parsed.map((t) => t.text), tx.turns.map((t) => t.text));
      assert.equal(parsed[0].role, 'user', '用户发言不再被 DSH 解析器丢掉');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('agy 段：与 readAgyConversation 的 turns 一致（SQLite 库不再被当文本读）', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'memo-expand-agy-'));
    try {
      const f = path.join(dir, 'b9-agy.db');
      createAgyStepsDb(f, [
        { stepType: 14, text: 'agy 的展开也要按来源走。' },
        { stepType: 15, text: '结论：agy 段用 readAgyConversation 解 SQLite。' },
      ]);
      const tx = readAgyConversation({ file: f });
      // agy 的 seq = idx + 1：两条步的 seq 是 2、3，capture 的 plan 区间也就是 [2,4)
      const segment = makeSegment(2, 4, {
        anchor: { path: f, fromSeq: 2, toSeq: 4 },
        source: { kind: 'agy', path: f, sessionId: 'b9-agy', events: 2 },
      });
      await appendSegment({ allowCreate: true, memoHome: home, taskId: 't-b9-agy', segment, clock });

      const res = expandSegment({ memoHome: home, taskId: 't-b9-agy', segmentId: segment.id });
      const parsed = parseExpanded(res.text);
      assert.deepEqual(parsed.map((t) => t.seq), tx.turns.map((t) => t.seq));
      assert.deepEqual(parsed.map((t) => t.role), tx.turns.map((t) => t.role));
      assert.deepEqual(parsed.map((t) => t.text), tx.turns.map((t) => t.text));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('段 source.kind 是未知值 → E_TRANSCRIPT_UNAVAILABLE（消息写明不支持的来源）', async () => {
    const [seg] = await seedTask('t-b9-unknown', [[2, 4, {
      source: { kind: 'gemini-web', path: FIXTURE_FILE, sessionId: 'x' },
    }]]);
    assert.throws(
      () => expandSegment({ memoHome: home, taskId: 't-b9-unknown', segmentId: seg.id }),
      (e) => e.code === 'E_TRANSCRIPT_UNAVAILABLE' && /gemini-web/.test(e.message),
    );
  });

  test('历史段（没有 source.kind）→ 仍走 DSH 现有路径', async () => {
    const [seg] = await seedTask('t-b9-legacy', [[1, 3, { source: { path: FIXTURE_FILE, sessionId: 'x' } }]]);
    const res = expandSegment({ memoHome: home, taskId: 't-b9-legacy', segmentId: seg.id });
    assert.equal(parseExpanded(res.text).length, 2);
  });
});
