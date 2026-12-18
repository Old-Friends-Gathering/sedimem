// tests/unit/session-agy-capture.test.js — 跨 harness：Antigravity CLI（agy / Gemini）会话 → 任务账本段（v1.4.4）
// agy 1.5.23 的会话事实（由主控逆向核实，本文件照此合成，不读真实会话）：
//   ~/.gemini/antigravity-cli/conversations/<conversation-uuid>.db 的 steps 表，
//   对话正文在 step_payload（protobuf）；元数据在 conversation_summaries.db。
// 夹具全部在测试里用代码合成（小型 protobuf 编码器 + node:sqlite 临时库），
// 不提交任何二进制文件；假 conversation id、编造对话文本，不含任何真实会话内容。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { captureTask } from '../../src/session/capture.js';
import { cwdToSessionSlug } from '../../src/session/transcript.js';
import {
  decodeProtobuf, agyStepToTurn, readAgyConversation, findAgyConversationById,
  findLatestAgyConversation, agyConversationsRoot, agySummariesDb,
} from '../../src/session/transcript-agy.js';
import { readSegments } from '../../src/session/ledger.js';

// postToolAutoCapture / rememberSession 用模块常量 MEMO_HOME（import 时固化）：
// 必须在动态 import auto-capture.js 之前把 MEMO_HOME 指到临时目录，避免测试写真实 ~/.memo。
const MEMO_HOME_TMP = mkdtempSync(path.join(tmpdir(), 'sedimem-agy-memohome-'));
process.env.MEMO_HOME = MEMO_HOME_TMP;
const { postToolAutoCapture, resolveSessionSource, probeAgyConversation } =
  await import('../../src/session/auto-capture.js');

after(() => rmSync(MEMO_HOME_TMP, { recursive: true, force: true }));

const SID = '22222222-2222-4222-8222-222222222222';
const SID_OLD = '11111111-1111-4111-8111-111111111111';
const CWD = '/tmp/demo-agy-project';
const TS_SEC = 1790000000;
const TS_ISO = new Date(TS_SEC * 1000).toISOString();

const BASE_POLICY = {
  session: {
    ledger: {
      enabled: true,
      captureOnClose: true,
      autoCapture: { enabled: true, captureTokens: 1000, bytesPerToken: 1, minIntervalMs: 60_000, cooldownMs: 5_000 },
    },
  },
};

// ── 夹具：小型 protobuf 编码器（只覆盖本格式用到的线类型）────────────
function pbVarint(n) {
  let v = typeof n === 'bigint' ? n : BigInt(n);
  if (v < 0n) v += 1n << 64n; // protobuf 负整数 = 64 位二补码 varint（10 字节）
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
function pbLenDelim(field, bytes) {
  return Buffer.concat([pbTag(field, 2), pbVarint(bytes.length), Buffer.from(bytes)]);
}
function pbStr(field, s) { return pbLenDelim(field, Buffer.from(String(s), 'utf8')); }
function pbMsg(field, inner) { return pbLenDelim(field, inner); }
function pbInt(field, n) { return Buffer.concat([pbTag(field, 0), pbVarint(n)]); }

/**
 * 合成一条 steps.step_payload（照任务书的字段号表，B9 对齐真实布局）：
 *   公共：f1=step_type；f4=状态（varint，DONE=3）；f5(message)=元数据，其中 f5.f1(message).f1=创建秒、
 *   f2=纳秒、f5.f3=来源（用户=4、系统=5）。
 *   14 用户消息：f19(message).f2=正文，空则 f19.f1，再空则 f19.f3(message).f1。
 *   15 模型回复：f20(message).f1=正文；为空退 f20.f8。
 *   132 通用步：真实样本里工具调用在 f5.f4（id/名/参数 JSON）——不成 turn。
 */
function stepPayload({ type, text, fallbackText, sec = TS_SEC, nano = 0, status, source, f1Text } = {}) {
  const timeMsg = pbMsg(1, Buffer.concat([pbInt(1, sec), pbInt(2, nano)]));
  const meta = [timeMsg];
  if (source !== undefined) meta.push(pbInt(3, source));
  const parts = [pbInt(1, type)];
  if (status !== undefined) parts.push(pbInt(4, status));
  parts.push(pbMsg(5, Buffer.concat(meta)));
  if (type === 14) {
    const inner = [];
    if (f1Text !== undefined) inner.push(pbStr(1, f1Text));
    inner.push(pbStr(2, text ?? ''));
    if (fallbackText !== undefined) inner.push(pbMsg(3, pbStr(1, fallbackText)));
    parts.push(pbMsg(19, Buffer.concat(inner)));
  } else if (type === 15) {
    const inner = [pbStr(1, text ?? '')];
    if (fallbackText !== undefined) inner.push(pbStr(8, fallbackText));
    parts.push(pbMsg(20, Buffer.concat(inner)));
  }
  return Buffer.concat(parts);
}

/** 在临时目录建一个 steps 表库并插入合成步（idx 按 1 起升序；status 缺省 3=DONE，与已完成会话一致）。 */
function createStepsDb(file, rows) {
  const db = new DatabaseSync(file);
  // status 可空（B10 m4：真实库里 status 列可能是 SQL NULL，读取端回退载荷 f4）
  db.exec(`CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0,
    status integer, step_payload blob)`);
  const ins = db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)');
  // B10：显式 status:null 写 NULL（测 m4 的「列 NULL → 回退载荷 f4」）；缺省 3=DONE
  rows.forEach((r, i) => ins.run(i + 1, r.stepType, 'status' in r ? r.status : 3, r.payload));
  db.close();
}

function tmpDir(name) {
  return mkdtempSync(path.join(tmpdir(), `sedimem-agy-${name}-`));
}

// ── 1. decodeProtobuf：最小 protobuf 解码器 ─────────────────────────
test('decodeProtobuf：varint(BigInt)/嵌套/string/重复字段号收集成数组；定长 1/5；截断与未知 wireType 抛 E_AGY_FORMAT_UNSUPPORTED', () => {
  // 超过 2^32 的时间戳必须走 BigInt 通路，值不能丢精度
  const big = 2n ** 33n + 5n;
  const buf = Buffer.concat([pbInt(1, big), pbStr(2, '你好'), pbMsg(3, pbInt(1, 7)), pbStr(2, '二')]);
  const m = decodeProtobuf(buf);
  assert.ok(m instanceof Map);
  assert.equal(m.get(1)[0].wireType, 0);
  assert.equal(m.get(1)[0].value, big);
  assert.equal(m.get(2).length, 2, '同一字段号出现两次收集成数组');
  assert.equal(m.get(2)[0].value.toString('utf8'), '你好');
  assert.equal(m.get(2)[1].value.toString('utf8'), '二');
  const nested = decodeProtobuf(m.get(3)[0].value);
  assert.equal(nested.get(1)[0].value, 7n);
  // wireType 1 / 5：value 为原始字节长度
  const fixed = Buffer.concat([pbTag(4, 1), Buffer.alloc(8, 0), pbTag(5, 5), Buffer.alloc(4, 0)]);
  const fm = decodeProtobuf(fixed);
  assert.deepEqual([fm.get(4)[0].wireType, fm.get(4)[0].value], [1, 8]);
  assert.deepEqual([fm.get(5)[0].wireType, fm.get(5)[0].value], [5, 4]);
  // 截断：长度前缀声明越界
  assert.throws(
    () => decodeProtobuf(pbLenDelim(1, Buffer.from('abcd')).subarray(0, 4)),
    (e) => e.code === 'E_AGY_FORMAT_UNSUPPORTED',
  );
  // varint 超过 10 字节（全 0x81 永不终止）
  assert.throws(
    () => decodeProtobuf(Buffer.concat([pbTag(1, 0), Buffer.alloc(11, 0x81)])),
    (e) => e.code === 'E_AGY_FORMAT_UNSUPPORTED',
  );
  // 未知 wireType（3/4 = 弃用的 group）
  assert.throws(
    () => decodeProtobuf(pbVarint((1n << 3n) | 3n)),
    (e) => e.code === 'E_AGY_FORMAT_UNSUPPORTED',
  );
});

// ── 2. agyStepToTurn：单步 → turn ──────────────────────────────────
test('agyStepToTurn：14→user、15→assistant、132 与未知类型→null；ts=秒+纳秒合成 ISO；空正文→null；退路 f19.f3.f1 与 f20.f8', () => {
  const user = agyStepToTurn({ stepType: 14, payload: stepPayload({ type: 14, text: '把 agy 会话接进账本捕获。' }) });
  assert.deepEqual(user, { role: 'user', text: '把 agy 会话接进账本捕获。', ts: TS_ISO });
  const assistant = agyStepToTurn({
    stepType: 15,
    payload: stepPayload({ type: 15, text: '结论：用 node:sqlite 只读打开 steps，按 idx 升序解 protobuf。' }),
  });
  assert.equal(assistant.role, 'assistant');
  assert.equal(assistant.ts, TS_ISO);
  // 132 工具调用不成 turn；未知类型也不成
  assert.equal(agyStepToTurn({ stepType: 132, payload: stepPayload({ type: 132 }) }), null);
  assert.equal(agyStepToTurn({ stepType: 7, payload: stepPayload({ type: 7 }) }), null);
  // 纳秒进 ts：1790000000s + 5_000_000ns = 同一秒的 5ms
  const withNano = agyStepToTurn({ stepType: 14, payload: stepPayload({ type: 14, text: 'x', nano: 5_000_000 }) });
  assert.equal(withNano.ts, new Date(TS_SEC * 1000 + 5).toISOString());
  // 14 的 f2 为空 → 退 f19.f3.f1
  const fb14 = agyStepToTurn({ stepType: 14, payload: stepPayload({ type: 14, text: '', fallbackText: '用户退路正文' }) });
  assert.equal(fb14.text, '用户退路正文');
  // 15 的 f1 为空 → 退 f20.f8
  const fb15 = agyStepToTurn({ stepType: 15, payload: stepPayload({ type: 15, text: '', fallbackText: '回复退路正文' }) });
  assert.equal(fb15.text, '回复退路正文');
  // 去首尾空白后为空 → null（无退路可用）
  assert.equal(agyStepToTurn({ stepType: 14, payload: stepPayload({ type: 14, text: '   ' }) }), null);
  // 缺时间戳 → ts undefined
  const bare = Buffer.concat([pbInt(1, 14), pbMsg(19, pbStr(2, '没有时间戳'))]);
  assert.equal(agyStepToTurn({ stepType: 14, payload: bare }).ts, undefined);
});

// ── 3. readAgyConversation：正常路径 ────────────────────────────────
test('readAgyConversation：turns 顺序与角色正确、skippedSteps 计数（132+未知）、坏 blob 计 badPayloads=1、sessionId 取文件名', () => {
  const dir = tmpDir('read');
  const file = path.join(dir, `${SID}.db`);
  createStepsDb(file, [
    { stepType: 1, payload: stepPayload({ type: 1 }) },
    { stepType: 14, payload: stepPayload({ type: 14, text: '第一问：agy 的 steps 表怎么读？' }) },
    { stepType: 15, payload: stepPayload({ type: 15, text: '用 node:sqlite 只读打开，按 idx 升序解 protobuf。' }) },
    { stepType: 132, payload: stepPayload({ type: 132 }) },
    { stepType: 132, payload: stepPayload({ type: 132 }) },
    { stepType: 7, payload: stepPayload({ type: 7 }) },
    { stepType: 14, payload: stepPayload({ type: 14, text: '第二问：坏 blob 会怎样？' }) },
    { stepType: 15, payload: Buffer.from([0xff, 0xff, 0xff]) },
    { stepType: 15, payload: stepPayload({ type: 15, text: '计数 badPayloads，不影响其它步。' }) },
  ]);
  const tx = readAgyConversation({ file });
  assert.equal(tx.file, file);
  assert.equal(tx.sessionId, SID, 'sessionId = 文件名去 .db');
  assert.equal(tx.events, 9, '全部步计入 events');
  assert.equal(tx.badPayloads, 1, '恰好一条坏 blob');
  assert.deepEqual(tx.skippedSteps, { 1: 1, 132: 2, 7: 1 }, '132 与未知类型按 step_type 计数');
  assert.deepEqual(tx.turns.map((t) => [t.role, t.text]), [
    ['user', '第一问：agy 的 steps 表怎么读？'],
    ['assistant', '用 node:sqlite 只读打开，按 idx 升序解 protobuf。'],
    ['user', '第二问：坏 blob 会怎样？'],
    ['assistant', '计数 badPayloads，不影响其它步。'],
  ]);
  assert.equal(tx.turns[0].ts, TS_ISO);
  rmSync(dir, { recursive: true, force: true });
});

test('readAgyConversation：全是 132 也不 fail-loud（skippedSteps 有计数）', () => {
  const dir = tmpDir('tools-only');
  const file = path.join(dir, `${SID}.db`);
  createStepsDb(file, [
    { stepType: 132, payload: stepPayload({ type: 132 }) },
    { stepType: 132, payload: stepPayload({ type: 132 }) },
  ]);
  const tx = readAgyConversation({ file });
  assert.deepEqual(tx.turns, []);
  assert.deepEqual(tx.skippedSteps, { 132: 2 });
  rmSync(dir, { recursive: true, force: true });
});

// ── 4. readAgyConversation：fail-loud 与错误码 ──────────────────────
test('readAgyConversation：全是未知 step_type 且无正文→E_AGY_FORMAT_UNSUPPORTED；缺表/缺列→同；文件缺失→E_TRANSCRIPT_UNAVAILABLE；file 缺失→E_INVALID_ARG', () => {
  const dir = tmpDir('errs');
  // 未知 step_type 且 step_payload 为 NULL（无正文）：没有任何一步被识别 → fail-loud
  const unknownOnly = path.join(dir, 'unknown-only.db');
  createStepsDb(unknownOnly, [
    { stepType: 3, payload: null },
    { stepType: 9, payload: null },
  ]);
  assert.throws(() => readAgyConversation({ file: unknownOnly }), (e) => e.code === 'E_AGY_FORMAT_UNSUPPORTED');
  // 没有 steps 表
  const noSteps = path.join(dir, 'no-steps.db');
  const db1 = new DatabaseSync(noSteps);
  db1.exec('CREATE TABLE other (x integer)');
  db1.close();
  assert.throws(() => readAgyConversation({ file: noSteps }), (e) => e.code === 'E_AGY_FORMAT_UNSUPPORTED');
  // steps 表存在但没有 step_payload 列
  const noCol = path.join(dir, 'no-column.db');
  const db2 = new DatabaseSync(noCol);
  db2.exec('CREATE TABLE steps (idx integer PRIMARY KEY)');
  db2.close();
  assert.throws(() => readAgyConversation({ file: noCol }), (e) => e.code === 'E_AGY_FORMAT_UNSUPPORTED');
  // 文件不存在 / file 缺失
  assert.throws(
    () => readAgyConversation({ file: path.join(dir, 'absent.db') }),
    (e) => e.code === 'E_TRANSCRIPT_UNAVAILABLE',
  );
  assert.throws(() => readAgyConversation({}), (e) => e.code === 'E_INVALID_ARG');
  rmSync(dir, { recursive: true, force: true });
});

// ── 4b. B9：状态 / 来源 / 正文优先级 / seq / fail-loud 收紧 ─────────
test('B9 agyStepToTurn：14 正文优先级 f2 > f1 > f3.f1（只有 f1 的步不再漏读）；传 idx 时 turn 带 seq=idx+1', () => {
  // 只有 f1 有正文：真实样本里曾被漏读的形态
  const onlyF1 = agyStepToTurn({
    stepType: 14, payload: stepPayload({ type: 14, text: '', f1Text: '正文只在 f1 的用户步' }), idx: 5,
  });
  assert.equal(onlyF1.text, '正文只在 f1 的用户步');
  assert.equal(onlyF1.seq, 6, 'seq = idx + 1（idx 为数据库主键，从 1 起）');
  // f2 与 f1 同时存在 → 取 f2
  const both = agyStepToTurn({
    stepType: 14, payload: stepPayload({ type: 14, text: 'f2 的正文', f1Text: 'f1 的正文' }), idx: 0,
  });
  assert.equal(both.text, 'f2 的正文');
  assert.equal(both.seq, 1);
  // 不传 idx → 不加 seq 键（旧直调形态不变）
  const noIdx = agyStepToTurn({ stepType: 14, payload: stepPayload({ type: 14, text: '没有 idx' }) });
  assert.equal('seq' in noIdx, false);
});

test('B9 readAgyConversation：status 非 DONE（8=生成中）不成 turn 且 incompleteSteps=1；来源=5 系统步不成 turn 且 systemSteps=1；有其它正文步时不抛', () => {
  const dir = tmpDir('b9-status');
  const file = path.join(dir, `${SID}.db`);
  createStepsDb(file, [
    { stepType: 14, status: 8, payload: stepPayload({ type: 14, text: '还在生成中，不该成 turn' }) },
    { stepType: 14, payload: stepPayload({ type: 14, text: '已完成的提问' }) },
    { stepType: 14, payload: stepPayload({ type: 14, text: '系统注入的伪用户步', source: 5 }) },
  ]);
  const tx = readAgyConversation({ file });
  assert.deepEqual(tx.turns.map((t) => [t.seq, t.role, t.text]), [[3, 'user', '已完成的提问']]);
  assert.equal(tx.incompleteSteps, 1);
  assert.equal(tx.systemSteps, 1);
  assert.deepEqual(tx.unknownTypes, []);
  assert.equal(tx.events, 3);
  rmSync(dir, { recursive: true, force: true });
});

test('B9 同一 idx：生成中（无正文）→ 宿主原地 UPDATE 成 DONE 且补全正文 → 第二次读出该 turn，seq 前后一致', () => {
  const dir = tmpDir('b9-update');
  const file = path.join(dir, `${SID}.db`);
  createStepsDb(file, [
    { stepType: 14, status: 8, payload: stepPayload({ type: 14, text: '' }) },
    { stepType: 15, payload: stepPayload({ type: 15, text: '回答先到一步' }) },
  ]);
  const first = readAgyConversation({ file });
  assert.deepEqual(first.turns.map((t) => t.seq), [3], '第一次只有 idx2 的 assistant turn（seq=idx+1）');
  assert.equal(first.incompleteSteps, 1);
  // 宿主对同一 idx 原地 UPDATE（UPDATE steps SET step_type=?, status=?, …, step_payload=? WHERE idx=?）
  const db = new DatabaseSync(file);
  db.prepare('UPDATE steps SET status = 3, step_payload = ? WHERE idx = 1')
    .run(stepPayload({ type: 14, text: 'UPDATE 补全后的提问' }));
  db.close();
  const second = readAgyConversation({ file });
  assert.deepEqual(second.turns.map((t) => [t.seq, t.role, t.text]), [
    [2, 'user', 'UPDATE 补全后的提问'],
    [3, 'assistant', '回答先到一步'],
  ], '第二次解出该 turn；assistant 的 seq 在两次读取之间保持 3（由 idx 决定，不漂移）');
  assert.equal(second.incompleteSteps, 0);
  rmSync(dir, { recursive: true, force: true });
});

test('B9 fail-loud 收紧：DONE 的 14/15 步载荷可解但正文字段全空（正文迁到别的字段号）→ E_AGY_FORMAT_UNSUPPORTED', () => {
  const dir = tmpDir('b9-drift');
  const file = path.join(dir, `${SID}.db`);
  // 有 skippedSteps（132 被识别）→ 触发的是新条件 B：已知正文步一条正文都没解出来
  createStepsDb(file, [
    { stepType: 132, payload: stepPayload({ type: 132 }) },
    { stepType: 14, payload: stepPayload({ type: 14, text: '' }) },
    { stepType: 15, payload: stepPayload({ type: 15, text: '' }) },
  ]);
  assert.throws(() => readAgyConversation({ file }), (e) => e.code === 'E_AGY_FORMAT_UNSUPPORTED');
  rmSync(dir, { recursive: true, force: true });
});

test('B9 unknownTypes：全是工具步（132）与未知类型 → 不抛、turns 0、unknownTypes 升序去重', () => {
  const dir = tmpDir('b9-unknown');
  const file = path.join(dir, `${SID}.db`);
  createStepsDb(file, [
    { stepType: 9, payload: stepPayload({ type: 9 }) },
    { stepType: 132, payload: stepPayload({ type: 132 }) },
    { stepType: 9, payload: stepPayload({ type: 9 }) },
    { stepType: 7, payload: stepPayload({ type: 7 }) },
  ]);
  const tx = readAgyConversation({ file });
  assert.deepEqual(tx.turns, []);
  assert.deepEqual(tx.skippedSteps, { 9: 2, 132: 1, 7: 1 });
  assert.deepEqual(tx.unknownTypes, [7, 9, 132], '去重 + 升序');
  assert.equal(tx.incompleteSteps, 0);
  assert.equal(tx.systemSteps, 0);
  rmSync(dir, { recursive: true, force: true });
});

test('B9 秒数为负 varint（64 位二补码 10 字节）→ turn 保留、ts undefined、badPayloads 不增加', () => {
  const dir = tmpDir('b9-negts');
  const file = path.join(dir, `${SID}.db`);
  createStepsDb(file, [
    { stepType: 14, payload: stepPayload({ type: 14, text: '时间坏了但正文还在', sec: -1 }) },
  ]);
  const tx = readAgyConversation({ file });
  assert.equal(tx.turns.length, 1, '坏时间不丢正文');
  assert.equal(tx.turns[0].ts, undefined);
  assert.equal(tx.turns[0].seq, 2);
  assert.equal(tx.badPayloads, 0);
  rmSync(dir, { recursive: true, force: true });
});

test('B9 非 SQLite 文件 → E_TRANSCRIPT_UNAVAILABLE（不是格式错误），底层错误挂在 .cause', () => {
  const dir = tmpDir('b9-notdb');
  const file = path.join(dir, 'not-a-db.db');
  writeFileSync(file, '这绝不是 SQLite 库文件，只是一段普通文本。\n'.repeat(4));
  assert.throws(
    () => readAgyConversation({ file }),
    (e) => {
      assert.equal(e.code, 'E_TRANSCRIPT_UNAVAILABLE', '打不开不得误报成格式不支持');
      assert.ok(e.cause, '底层错误要挂在 .cause 上');
      return true;
    },
  );
  rmSync(dir, { recursive: true, force: true });
});

// ── 6e. B9：findLatestAgyConversation 的窗口上界 / id 校验 / %23 URI / 0 字节库 ──
test('B9 findLatestAgyConversation：9999 年不选（窗口上界）；../escape 的 id 跳过；%23 编码 URI 命中；0 字节 .db 不选', () => {
  const home = tmpDir('b9-latest');
  const convRoot = path.join(home, 'conversations');
  mkdirSync(convRoot, { recursive: true });
  const summariesDb = path.join(home, 'conversation_summaries.db');
  const now = Date.parse('2026-12-07T12:00:00.000Z');
  // 四行各一个独立 cwd，互不串扰
  createSummariesDb(summariesDb, [
    { id: '99999999-9999-4999-8999-999999999999', time: '9999-12-31 23:59:59+00:00', uris: JSON.stringify(['file:///tmp/b9-forever']) },
    { id: '../escape', time: '2026-12-07T11:00:00Z', uris: JSON.stringify(['file:///tmp/b9-escape']) },
    { id: 'aaaa1111-1111-4111-8111-111111111111', time: '2026-12-07T11:30:00Z', uris: JSON.stringify(['file:///tmp/b9-hash%23x']) },
    { id: 'bbbb2222-2222-4222-8222-222222222222', time: '2026-12-07T11:45:00Z', uris: JSON.stringify(['file:///tmp/b9-empty-db']) },
  ]);
  // 命中行给真库；0 字节行写空文件。B10（M6）：9999 行也配非空 .db——否则「窗口上界」那行
  // 会被「0 字节不选」挡掉，删掉上界照样 null（空落地）
  createStepsDb(path.join(convRoot, '99999999-9999-4999-8999-999999999999.db'), [
    { stepType: 14, payload: stepPayload({ type: 14, text: 'q' }) },
  ]);
  createStepsDb(path.join(convRoot, 'aaaa1111-1111-4111-8111-111111111111.db'), [
    { stepType: 14, payload: stepPayload({ type: 14, text: 'q' }) },
  ]);
  writeFileSync(path.join(convRoot, 'bbbb2222-2222-4222-8222-222222222222.db'), '');
  const q = (cwd) => findLatestAgyConversation({ conversationsRoot: convRoot, summariesDb, cwd, now });
  assert.equal(q('/tmp/b9-forever'), null, 'last_modified_time 在窗口上界之外（9999 年）→ 不选');
  assert.equal(q('/tmp/b9-escape'), null, 'conversation_id 非 uuid 形态（../escape）→ 跳过该行，绝不越出根');
  assert.equal(
    q('/tmp/b9-hash#x'),
    path.join(convRoot, 'aaaa1111-1111-4111-8111-111111111111.db'),
    'raw === encodeURI(want) 命中（宿主把 # 编成 %23，decodeURI 不会还原它）',
  );
  assert.equal(q('/tmp/b9-empty-db'), null, '选中行对应的 .db 为 0 字节 → 不选');
  rmSync(home, { recursive: true, force: true });
});

// ── 7b. B9：captureTask(sourceKind=agy) 的 source 透出新计数字段 ──
test('B9 captureTask(sourceKind=agy)：source 透出 badPayloads / incompleteSteps / unknownTypes', async () => {
  const home = tmpDir('b9-cap');
  const convRoot = path.join(home, 'conversations');
  mkdirSync(convRoot, { recursive: true });
  const dbFile = path.join(convRoot, `${SID}.db`);
  createStepsDb(dbFile, [
    { stepType: 14, status: 8, payload: stepPayload({ type: 14, text: '' }) },
    { stepType: 14, payload: stepPayload({ type: 14, text: '完成的提问' }) },
    { stepType: 3, payload: stepPayload({ type: 3 }) },
    { stepType: 15, payload: Buffer.from([0xff, 0x00, 0xff]) },
  ]);
  const dry = await captureTask({
    memoHome: home, taskId: 'task-b9-agy-src', cwd: CWD,
    sourceKind: 'agy', agyFile: dbFile, sessionId: SID, mode: 'rules', dryRun: true,
  });
  assert.equal(dry.segments.length, 1);
  const src = dry.segments[0].source;
  assert.equal(src.incompleteSteps, 1);
  assert.deepEqual(src.unknownTypes, [3]);
  assert.equal(src.badPayloads, 1);
  rmSync(home, { recursive: true, force: true });
});

// ── 5. findAgyConversationById ─────────────────────────────────────
test('findAgyConversationById：命中返回路径；未命中/非法 id → null', () => {
  const dir = tmpDir('byid');
  const file = path.join(dir, `${SID}.db`);
  writeFileSync(file, '');
  assert.equal(findAgyConversationById(dir, SID), file);
  assert.equal(findAgyConversationById(dir, '99999999-9999-4999-8999-999999999999'), null);
  // 带路径分隔符的 sessionId 不允许越出根（fail-closed）
  assert.equal(findAgyConversationById(dir, '../x'), null);
  rmSync(dir, { recursive: true, force: true });
});

// ── 6. findLatestAgyConversation：元数据库匹配 ──────────────────────
test('findLatestAgyConversation：workspace_uris 匹配（含百分号编码/逗号分隔）、按 last_modified_time 降序、窗口外→null、.db 缺失被跳过', () => {
  const home = tmpDir('latest');
  const convRoot = path.join(home, 'conversations');
  mkdirSync(convRoot, { recursive: true });
  const summariesDb = path.join(home, 'conversation_summaries.db');
  const now = Date.parse('2026-12-07T12:00:00.000Z');
  const CWD_SPACE = '/tmp/agy demo';
  const db = new DatabaseSync(summariesDb);
  db.exec(`CREATE TABLE conversation_summaries (conversation_id text, title text, preview text,
    step_count integer, last_modified_time text, workspace_uris text, status text)`);
  const ins = db.prepare(
    'INSERT INTO conversation_summaries (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  // 真实形态（agy 1.5.23）：workspace_uris 是 JSON 数组字符串，status 是枚举字符串。
  // 两条同 cwd 的记录：SID 更新（胜）；SID_OLD 更旧
  ins.run(SID, 'agy 侧对话', '预览', 3, '2026-12-07T11:00:00Z', JSON.stringify([`file://${CWD}`]), 'CASCADE_RUN_STATUS_IDLE');
  ins.run(SID_OLD, '更早一轮', '预览', 2, '2026-12-06T10:00:00Z', JSON.stringify([`file://${CWD}/subdir`]), 'CASCADE_RUN_STATUS_IDLE');
  // 别的项目：更新但 cwd 不匹配；带空格的 cwd：JSON 数组 + 百分号编码元素（%20，不再含 CWD 本身）
  ins.run('33333333-3333-4333-8333-333333333333', '别的项目', '预览', 2, '2026-12-07T11:30:00Z',
    JSON.stringify(['file:///tmp/other-agy-project']), 'CASCADE_RUN_STATUS_IDLE');
  ins.run('44444444-4444-4444-8444-444444444444', '编码路径', '预览', 5, '2026-12-07T11:45:00Z',
    JSON.stringify(['file:///elsewhere', `file://${encodeURI(CWD_SPACE)}`]), 'CASCADE_RUN_STATUS_IDLE');
  db.close();

  // 四个会话库都存在（SID_OLD 的正文落在 file://CWD/subdir 下，也算 CWD 的子路径匹配）
  for (const id of [SID, SID_OLD, '33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444']) {
    createStepsDb(path.join(convRoot, `${id}.db`), [{ stepType: 14, payload: stepPayload({ type: 14, text: 'q' }) }]);
  }
  assert.equal(
    findLatestAgyConversation({ conversationsRoot: convRoot, summariesDb, cwd: CWD, now }),
    path.join(convRoot, `${SID}.db`),
    '同 cwd 取 last_modified_time 最新的',
  );
  assert.equal(
    findLatestAgyConversation({ conversationsRoot: convRoot, summariesDb, cwd: CWD_SPACE, now }),
    path.join(convRoot, '44444444-4444-4444-8444-444444444444.db'),
    '百分号编码（JSON 数组元素）的 workspace_uris 能匹配',
  );
  // 窗口外 → null
  assert.equal(
    findLatestAgyConversation({ conversationsRoot: convRoot, summariesDb, cwd: CWD, now: now + 3 * 86_400_000 }),
    null,
    '回看窗口外 → null',
  );
  // .db 不存在的记录被跳过：删掉 SID 与编码路径的库后，同 cwd 只剩 SID_OLD
  rmSync(path.join(convRoot, `${SID}.db`));
  rmSync(path.join(convRoot, '44444444-4444-4444-8444-444444444444.db'));
  assert.equal(
    findLatestAgyConversation({ conversationsRoot: convRoot, summariesDb, cwd: CWD, now }),
    path.join(convRoot, `${SID_OLD}.db`),
    '.db 缺失的最新记录被跳过，落到次新',
  );
  rmSync(path.join(convRoot, `${SID_OLD}.db`));
  assert.equal(findLatestAgyConversation({ conversationsRoot: convRoot, summariesDb, cwd: CWD, now }), null);
  // 表不存在 / 元数据库不存在 → null
  const emptyDb = path.join(home, 'empty.db');
  const edb = new DatabaseSync(emptyDb);
  edb.exec('CREATE TABLE unrelated (x)');
  edb.close();
  assert.equal(findLatestAgyConversation({ conversationsRoot: convRoot, summariesDb: emptyDb, cwd: CWD, now }), null);
  assert.equal(
    findLatestAgyConversation({ conversationsRoot: convRoot, summariesDb: path.join(home, 'absent.db'), cwd: CWD, now }),
    null,
  );
  rmSync(home, { recursive: true, force: true });
});

/** 建元数据库（真实形态 schema）并插入行：workspace_uris 为 JSON 数组字符串、status 为枚举字符串。 */
function createSummariesDb(file, rows) {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE conversation_summaries (conversation_id text, title text, preview text,
    step_count integer, last_modified_time text, workspace_uris text, status text)`);
  const ins = db.prepare(
    'INSERT INTO conversation_summaries (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  for (const r of rows) {
    ins.run(r.id, r.title ?? 'agy 侧对话', '预览', r.stepCount ?? 1, r.time, r.uris, 'CASCADE_RUN_STATUS_IDLE');
  }
  db.close();
}

// ── 6b. findLatestAgyConversation：workspace_uris 匹配分支（真实形态 = JSON 数组字符串）──
test('findLatestAgyConversation：JSON 数组为主（别处/空数组不匹配、子路径命中、非字符串元素忽略）；非法 JSON 裸字符串退回逗号/空白切分', () => {
  const home = tmpDir('match');
  const convRoot = path.join(home, 'conversations');
  mkdirSync(convRoot, { recursive: true });
  const summariesDb = path.join(home, 'conversation_summaries.db');
  const now = Date.parse('2026-12-07T12:00:00.000Z');
  const T = '2026-12-07T11:00:00Z';
  const A = 'aaaa1111-1111-4111-8111-111111111111';
  const B = 'bbbb2222-2222-4222-8222-222222222222';
  const C = 'cccc3333-3333-4333-8333-333333333333';
  const D = 'dddd4444-4444-4444-8444-444444444444';
  const E = 'eeee5555-5555-4555-8555-555555555555';
  // 每行一个独立 cwd，互不串扰：q(cwd) 只可能命中自己的那行
  createSummariesDb(summariesDb, [
    { id: A, time: T, uris: `file:///elsewhere, file://${CWD}` }, // 旧格式：裸字符串、逗号分隔（非法 JSON → 切分分支）
    { id: B, time: T, uris: JSON.stringify(['file:///somewhere-else']) }, // 数组但 URI 指向别的目录
    { id: C, time: T, uris: JSON.stringify(['file:///tmp/agy-gamma/sub']) }, // 数组元素 = file://<cwd>/sub
    { id: D, time: T, uris: JSON.stringify([]) }, // 空数组
    { id: E, time: T, uris: JSON.stringify([42, 'file:///tmp/agy-eps']) }, // 混入非字符串元素
  ]);
  // 五个会话库都存在：null 结果只能来自 URI 不匹配，而不是 .db 缺失
  for (const id of [A, B, C, D, E]) {
    createStepsDb(path.join(convRoot, `${id}.db`), [{ stepType: 14, payload: stepPayload({ type: 14, text: 'q' }) }]);
  }
  const q = (cwd) => findLatestAgyConversation({ conversationsRoot: convRoot, summariesDb, cwd, now });
  assert.equal(q(CWD), path.join(convRoot, `${A}.db`), '非法 JSON 的裸字符串（逗号/空白分隔）走切分分支仍命中（兼容分支）');
  assert.equal(q('/tmp/agy-beta'), null, 'JSON 数组但 URI 指向别的目录 → null');
  assert.equal(q('/tmp/agy-gamma'), path.join(convRoot, `${C}.db`), '数组元素以 file://<cwd>/sub 开头 → 命中');
  assert.equal(q('/tmp/agy-delta'), null, '空数组 [] → null');
  assert.equal(q('/tmp/agy-eps'), path.join(convRoot, `${E}.db`), '非字符串元素忽略，字符串元素命中');
  rmSync(home, { recursive: true, force: true });
});

// ── 6c. findLatestAgyConversation：last_modified_time 真实形态 ─────────────
test('findLatestAgyConversation：真实 last_modified_time（空格+六位小数秒+时区）+1h 命中、+3d 窗口外；归一结果夹逼等于三位小数 ISO', () => {
  const home = tmpDir('reftime');
  const convRoot = path.join(home, 'conversations');
  mkdirSync(convRoot, { recursive: true });
  const summariesDb = path.join(home, 'conversation_summaries.db');
  const F = 'ffff6666-6666-4666-8666-666666666666';
  // agy 1.5.23 真实形态：空格分隔、六位小数秒、带时区偏移（不能依赖 V8 宽松解析）
  createSummariesDb(summariesDb, [
    { id: F, time: '2026-12-04 03:34:24.436483+00:00', uris: JSON.stringify([`file://${CWD}`]) },
  ]);
  createStepsDb(path.join(convRoot, `${F}.db`), [{ stepType: 14, payload: stepPayload({ type: 14, text: 'q' }) }]);
  const E = Date.parse('2026-12-04T03:34:24.436+00:00'); // 小数秒截到 3 位后的期望毫秒值
  const q = (now) => findLatestAgyConversation({ conversationsRoot: convRoot, summariesDb, cwd: CWD, now });
  assert.equal(q(E + 3_600_000), path.join(convRoot, `${F}.db`), 'now=真实时间+1h → 命中');
  assert.equal(q(E + 3 * 86_400_000), null, 'now=真实时间+3d → 窗口外 null');
  // agyTimeToMs 未导出（不新增导出名），用窗口边界夹逼间接断言「归一结果 === Date.parse('2026-12-04T03:34:24.436+00:00')」：
  // 默认回看窗 2 天 → now=E+2d 时窗口起点恰为 E（含，t<E 才滤掉）→ 命中；now=E+2d+1ms 时起点为 E+1ms → null
  assert.equal(q(E + 2 * 86_400_000), path.join(convRoot, `${F}.db`), '窗口起点恰好=E → 命中（t≥E）');
  assert.equal(q(E + 2 * 86_400_000 + 1), null, '窗口起点=E+1ms → null（t≤E），夹逼出 t===E');
  rmSync(home, { recursive: true, force: true });
});

// ── 6d. findLatestAgyConversation：空会话（0001-01-01 00:00:00+00:00）绝不选中 ──
test('findLatestAgyConversation：空会话（0001-01-01 00:00:00+00:00、step_count 0）即使 URI 匹配也绝不选中；归一为公元 1 年的有限毫秒', () => {
  const home = tmpDir('empty');
  const convRoot = path.join(home, 'conversations');
  mkdirSync(convRoot, { recursive: true });
  const summariesDb = path.join(home, 'conversation_summaries.db');
  const EMPTY = '77777777-7777-4777-8777-777777777777';
  createSummariesDb(summariesDb, [
    { id: EMPTY, time: '0001-01-01 00:00:00+00:00', stepCount: 0, uris: JSON.stringify([`file://${CWD}`]) },
  ]);
  createStepsDb(path.join(convRoot, `${EMPTY}.db`), [{ stepType: 14, payload: stepPayload({ type: 14, text: 'q' }) }]);
  const q = (now) => findLatestAgyConversation({ conversationsRoot: convRoot, summariesDb, cwd: CWD, now });
  // 现实回看窗（2026 年 now）下：URI 匹配、.db 存在也绝不选中
  assert.equal(q(Date.parse('2026-12-07T12:00:00.000Z')), null, '现实 now 下空会话绝不选中');
  // 钉住所选处理：归一结果是「公元 1 年」的有限毫秒（V8 对 ISO 形式的 0001 年可解析，不取 NaN 分支），
  // 且不是宽松解析误读成的 2001 年。夹逼：now=YEAR1+2d → 命中（t≥YEAR1）；now=YEAR1+2d+1ms → null（t≤YEAR1）；
  // 若被误读成 2001 年（宽松解析）或返回 NaN，两条断言必有一条变红。
  const YEAR1 = Date.parse('0001-01-01T00:00:00+00:00'); // = -62135596800000
  assert.equal(q(YEAR1 + 2 * 86_400_000), path.join(convRoot, `${EMPTY}.db`), '窗口压到公元 1 年 → 命中（有限毫秒且 t≥YEAR1）');
  assert.equal(q(YEAR1 + 2 * 86_400_000 + 1), null, '窗口起点=YEAR1+1ms → null（t≤YEAR1，排除 2001 误读与 NaN）');
  rmSync(home, { recursive: true, force: true });
});

// ── 6e. findLatestAgyConversation：符号链接两种形态的 cwd（B14，agy 1.5.25 端到端实测）──────
test('B14 findLatestAgyConversation：workspace URI 与 cwd 是同一目录的符号链接两种形态（macOS /tmp ↔ /private/tmp）→ 仍命中；链接指向别的目录照旧不命中', () => {
  const home = tmpDir('realpath');
  const realProj = path.join(home, 'real', 'proj');
  mkdirSync(realProj, { recursive: true });
  const linkProj = path.join(home, 'link-proj');
  symlinkSync(realProj, linkProj, 'dir');
  const convRoot = path.join(home, 'conversations');
  mkdirSync(convRoot, { recursive: true });
  const summariesDb = path.join(home, 'conversation_summaries.db');
  const now = Date.now();
  const file = path.join(convRoot, `${SID}.db`);
  createStepsDb(file, [{ stepType: 14, payload: stepPayload({ type: 14, text: 'q' }) }]);
  const seed = (uris) => {
    rmSync(summariesDb, { force: true }); // 每个场景重建一份元数据库
    createSummariesDb(summariesDb, [{ id: SID, time: new Date(now).toISOString(), uris: JSON.stringify(uris) }]);
  };
  const q = (cwd) => findLatestAgyConversation({ conversationsRoot: convRoot, summariesDb, cwd, now });
  // 实测形态（macOS 上从 /tmp/… 启动 agy）：agy 记的是启动时的 $PWD 形态，MCP server 的
  // process.cwd() 是内核规范形态——只按字面比对时 cwd 兜底永远找不到会话
  seed([`file://${linkProj}`]);
  assert.equal(q(realProj), file, '记链接形态、查真实路径 → 命中');
  seed([`file://${realProj}`]);
  assert.equal(q(linkProj), file, '记真实路径、查链接形态 → 命中');
  // 子路径语义保留：workspace 是 cwd（链接形态）的子目录（目录要真实存在，realpath 才解析得了）
  mkdirSync(path.join(realProj, 'sub'), { recursive: true });
  seed([`file://${path.join(linkProj, 'sub')}`]);
  assert.equal(q(realProj), file, 'workspace = cwd 的子目录 → 命中');
  // 链接指向别的目录（proj 的上一级）→ 仍不命中：realpath 比对不是「有链接就放行」
  const otherLink = path.join(home, 'link-other');
  symlinkSync(path.join(home, 'real'), otherLink, 'dir');
  seed([`file://${otherLink}`]);
  assert.equal(q(realProj), null, '链接指向别的目录 → 不命中');
  rmSync(home, { recursive: true, force: true });
});

// ── 7. captureTask(sourceKind=agy) ─────────────────────────────────
test('captureTask(sourceKind=agy)：source.kind/sessionId/skippedSteps 透出；dryRun 零写入；重复捕获幂等；sessionId 可经根目录解析', async () => {
  const home = tmpDir('cap');
  const convRoot = path.join(home, 'conversations');
  mkdirSync(convRoot, { recursive: true });
  const dbFile = path.join(convRoot, `${SID}.db`);
  createStepsDb(dbFile, [
    { stepType: 14, payload: stepPayload({ type: 14, text: '决定：agy 捕获先走 dry-run 验证段来源字段。' }) },
    { stepType: 15, payload: stepPayload({ type: 15, text: '注意：skippedSteps 要透出到段来源，便于核对跳过口径。' }) },
    { stepType: 132, payload: stepPayload({ type: 132 }) },
  ]);
  const args = {
    memoHome: home, taskId: 'task-agy', cwd: CWD,
    sourceKind: 'agy', agyFile: dbFile, sessionId: SID, mode: 'rules',
  };
  const dry = await captureTask({ ...args, dryRun: true });
  assert.equal(dry.created, 0, 'dryRun 不落盘');
  assert.equal(dry.segments[0].source.kind, 'agy');
  assert.equal(dry.segments[0].source.sessionId, SID);
  assert.equal(dry.segments[0].source.path, dbFile);
  assert.deepEqual(dry.segments[0].source.skippedSteps, { 132: 1 });
  assert.equal(readSegments({ memoHome: home, taskId: 'task-agy' }).segments.length, 0, 'dryRun 零写入');

  // 只给 sessionId + agyConversationsRoot：经 findAgyConversationById 解析（幂等捕获前先验，避免 covered 吞掉）
  const viaId = await captureTask({ ...args, agyFile: undefined, agyConversationsRoot: convRoot, dryRun: true });
  assert.equal(viaId.segments[0].source.path, dbFile);

  const first = await captureTask(args);
  assert.equal(first.created, 1);
  const segs = readSegments({ memoHome: home, taskId: 'task-agy' }).segments;
  assert.equal(segs.length, 1);
  assert.equal(segs[0].source.kind, 'agy');
  const second = await captureTask(args);
  assert.equal(second.created, 0, '同一转录第二次捕获幂等');
  assert.equal(second.skipped, 1);
  rmSync(home, { recursive: true, force: true });
});

// ── 8. resolveSessionSource：四级优先级 ─────────────────────────────
test('resolveSessionSource：DSH → Codex → Claude → Antigravity；只给 cwd 且前三级为空落到 agy 最新', () => {
  const home = tmpDir('resolve');
  const sessionsRoot = path.join(home, 'dsh');
  const codexRoot = path.join(home, 'codex');
  const claudeRoot = path.join(home, 'claude');
  const agyRoot = path.join(home, 'conversations');
  const agySummaries = path.join(home, 'conversation_summaries.db');
  // DSH 转录（stat 级夹具即可）
  const dshFile = path.join(sessionsRoot, cwdToSessionSlug(CWD), SID, 'session.v4.jsonl.zstd');
  mkdirSync(path.dirname(dshFile), { recursive: true });
  writeFileSync(dshFile, 'z');
  // Codex rollout
  const codexFile = path.join(codexRoot, '2026', '12', '07', `rollout-2026-12-07T09-00-00-${SID}.jsonl`);
  mkdirSync(path.dirname(codexFile), { recursive: true });
  writeFileSync(codexFile, '{}\n');
  // Claude 转录
  const claudeFile = path.join(claudeRoot, `${SID}.jsonl`);
  mkdirSync(claudeRoot, { recursive: true });
  writeFileSync(claudeFile, '{}\n');
  // agy 会话库 + 元数据
  const agyFile = path.join(agyRoot, `${SID}.db`);
  mkdirSync(agyRoot, { recursive: true });
  createStepsDb(agyFile, [{ stepType: 14, payload: stepPayload({ type: 14, text: 'q' }) }]);
  const sdb = new DatabaseSync(agySummaries);
  sdb.exec(`CREATE TABLE conversation_summaries (conversation_id text, last_modified_time text, workspace_uris text)`);
  sdb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)')
    .run(SID, new Date(Date.parse('2026-12-07T12:00:00.000Z')).toISOString(), JSON.stringify([`file://${CWD}`]));
  sdb.close();

  const base = { sessionId: SID, cwd: CWD, sessionsRoot, codexRoot, claudeRoot, agyRoot, agySummariesDb: agySummaries };
  assert.equal(resolveSessionSource(base).kind, 'dsh', 'DSH 优先');
  rmSync(path.join(sessionsRoot, cwdToSessionSlug(CWD)), { recursive: true, force: true });
  assert.equal(resolveSessionSource(base).kind, 'codex', 'DSH 缺席 → Codex');
  rmSync(codexFile);
  assert.equal(resolveSessionSource(base).kind, 'claude', 'Codex 也缺席 → Claude');
  rmSync(claudeFile);
  const r4 = resolveSessionSource(base);
  assert.equal(r4.kind, 'agy', 'Claude 也缺席 → Antigravity');
  assert.equal(r4.file, agyFile);
  assert.equal(r4.probe.kind, 'agy');

  // 只给 cwd：DSH / Codex / Claude 根均为空 → 经 summaries 库落到 agy 最新
  // 夹具的 last_modified_time 是写死的时刻：必须同时注入 now——走真实时钟的话，
  // 两天回看窗口一过该会话就落在窗外，用例随日历自己变红。
  const r5 = resolveSessionSource({
    cwd: CWD,
    now: Date.parse('2026-12-07T12:00:00.000Z'),
    sessionsRoot: path.join(home, 'absent-dsh'),
    codexRoot: path.join(home, 'absent-codex'),
    claudeRoot: path.join(home, 'absent-claude'),
    agyRoot,
    agySummariesDb: agySummaries,
  });
  assert.equal(r5.kind, 'agy', '只给 cwd 且前三级为空 → agy');
  assert.equal(r5.file, agyFile);
  assert.equal(r5.sessionId, SID);
  // 四级全空 → null
  assert.equal(resolveSessionSource({
    cwd: CWD,
    sessionsRoot: path.join(home, 'absent-dsh'),
    codexRoot: path.join(home, 'absent-codex'),
    claudeRoot: path.join(home, 'absent-claude'),
    agyRoot: path.join(home, 'absent-agy'),
    agySummariesDb: path.join(home, 'absent-summaries.db'),
  }), null);
  rmSync(home, { recursive: true, force: true });
});

// ── 9. probe / 挂车捕获宿主判定 ────────────────────────────────────
test('probeAgyConversation：stat 级探测 kind=agy、sessionId 取文件名去 .db', () => {
  const dir = tmpDir('probe');
  const file = path.join(dir, `${SID}.db`);
  writeFileSync(file, '');
  const p = probeAgyConversation({ file });
  assert.equal(p.kind, 'agy');
  assert.equal(p.sessionId, SID);
  assert.equal(p.file, file);
  assert.ok(p.mtimeMs > 0 && p.size >= 0);
  assert.equal(probeAgyConversation({ file: path.join(dir, 'absent.db') }), null);
  assert.equal(probeAgyConversation({}), null);
  rmSync(dir, { recursive: true, force: true });
});

// ── 9b. probe 的 WAL 口径（B14，agy 1.5.25 端到端实测）────────────────────
test('B14 probeAgyConversation：WAL 模式——mtime 取主库与 -wal 的较大者；size 取内容字节数（单调，不随 checkpoint 回落）；读不出时取 0', () => {
  const dir = tmpDir('probe-wal');
  const file = path.join(dir, `${SID}.db`);
  // 真实形态：宿主用写连接开着 WAL 模式的库，新步只提交到 -wal，主库文件不动
  const writer = new DatabaseSync(file);
  writer.exec('PRAGMA journal_mode = WAL');
  writer.exec(`CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0,
    status integer, step_payload blob)`);
  const ins = writer.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, 3, ?)');
  ins.run(1, 14, Buffer.alloc(100, 1));
  const past = new Date(Date.now() - 3_600_000);
  utimesSync(file, past, past); // 主库一小时前落盘；之后的写入都在 WAL 里
  ins.run(2, 15, Buffer.alloc(300, 2));
  const wal = `${file}-wal`;
  assert.ok(existsSync(wal) && statSync(wal).size > 0, '前提：写连接开着时新步在 -wal 里');
  const p = probeAgyConversation({ file });
  assert.equal(p.mtimeMs, statSync(wal).mtimeMs, 'mtime 取 -wal 的（只看主库 → 一小时前，cwd 兜底判为陈旧）');
  assert.equal(p.size, 400, 'size = step_payload 长度之和（不是主库 + WAL 的文件大小）');
  ins.run(3, 14, Buffer.alloc(100, 3));
  assert.equal(probeAgyConversation({ file }).size, 500, '新步入账后内容字节数增长');
  writer.close(); // 宿主退出：checkpoint 回主库并删掉 WAL
  assert.equal(existsSync(wal), false, '前提：最后一个连接关闭后 WAL 被 checkpoint 并删除');
  const p2 = probeAgyConversation({ file });
  assert.equal(p2.size, 500, 'checkpoint 后内容字节数不变（按「主库 + WAL」文件大小计会回落，增长量变成负数，下一次捕获被推迟）');
  assert.equal(p2.mtimeMs, statSync(file).mtimeMs, '没有 WAL 时 mtime 取主库的');
  // 0 字节 WAL：宿主只是打开过库（真实目录里常见），不含内容——不参与 mtime / size。
  // 在主库副本上探测（CodeQL js/file-system-race：上面刚断言过「WAL 已被 checkpoint 删除」，
  // 对同一路径再 writeFileSync 会构成先检查后写；对副本 file2 的新建 -wal 没有这个竞争）
  const file2 = path.join(dir, `${SID}-copy.db`);
  cpSync(file, file2);
  utimesSync(file2, past, past); // 副本的 mtime 也拨到一小时前（checkpoint 已把原件刷成「现在」）
  writeFileSync(`${file2}-wal`, Buffer.alloc(0));
  const p0 = probeAgyConversation({ file: file2 });
  assert.equal(p0.size, 500, '空 WAL 不计 size');
  assert.equal(p0.mtimeMs, statSync(file2).mtimeMs, '空 WAL 不得把一小时前的库刷成「新鲜」');
  // 读不出内容字节数（不是 SQLite 库 / 没有 steps 表）→ size 取 0，不拿文件大小顶替：两种口径混写在
  // 同一个 size 里，一次读失败就会让随后的捕获把文件大小记成基线、之后的增长量长期为负
  const plain = path.join(dir, 'plain.db');
  writeFileSync(plain, Buffer.alloc(1000, 1));
  writeFileSync(`${plain}-wal`, Buffer.alloc(300, 2));
  assert.equal(probeAgyConversation({ file: plain }).size, 0, '读不出内容时取 0');
  // mtime 取主库与非空 WAL 的较大者：主库更新（例如被 touch 过）时取主库的
  const later = new Date(Date.now() + 5000);
  utimesSync(plain, later, later);
  assert.equal(probeAgyConversation({ file: plain }).mtimeMs, statSync(plain).mtimeMs, '主库比 WAL 新 → 取主库的 mtime');
  rmSync(dir, { recursive: true, force: true });
});

test('postToolAutoCapture：ANTIGRAVITY_CONVERSATION_ID 命中 → sourceKind=agy，agyFile/agyConversationsRoot 透传 captureTask', async () => {
  const home = tmpDir('post');
  const agyRoot = path.join(home, 'conversations');
  mkdirSync(agyRoot, { recursive: true });
  const agyFile = path.join(agyRoot, `${SID}.db`);
  createStepsDb(agyFile, [{ stepType: 14, payload: stepPayload({ type: 14, text: 'q' }) }]);
  mkdirSync(path.join(home, 'sessions', 'task-agy'), { recursive: true });
  writeFileSync(path.join(home, 'sessions', 'task-agy', 'segments.jsonl'), '');

  const calls = [];
  const captureTaskImpl = async (args) => {
    calls.push(args);
    return { created: 1, skipped: 0, segments: [{ source: { kind: args.sourceKind, sessionId: args.sessionId } }] };
  };
  const r = await postToolAutoCapture({
    state: { scope: 'session:task-agy' },
    toolName: 'memory_write',
    overrides: {
      memoHome: home, taskId: 'task-agy', cwd: CWD,
      sessionsRoot: path.join(home, 'dsh'),
      codexRoot: path.join(home, 'codex'),
      claudeRoot: path.join(home, 'claude'),
      agyRoot, agySummariesDb: path.join(home, 'conversation_summaries.db'),
      policy: BASE_POLICY, clock: { nowMs: () => 1_000_000 }, captureTaskImpl,
      env: { ANTIGRAVITY_CONVERSATION_ID: SID },
      // B12：宿主判定不再对单命中走 env 快路径（真实祖先链里可能有别的宿主）——注入无宿主的
      // 中性链 → envOnly → {agy, SID}，与运行环境的真实祖先链无关。
      ancestry: ['/bin/sh scripts/sedimem-run.sh mcp'],
    },
  });
  assert.equal(r?.ran, true);
  assert.equal(calls[0].sourceKind, 'agy', 'ANTIGRAVITY_CONVERSATION_ID → sourceKind=agy');
  assert.equal(calls[0].sessionId, SID);
  assert.equal(calls[0].agyFile, agyFile);
  assert.equal(calls[0].agyConversationsRoot, agyRoot);
  rmSync(home, { recursive: true, force: true });
});

test('postToolAutoCapture：无 env 会话 id 且 Codex/Claude 均空 → Antigravity 最新兜底', async () => {
  const home = tmpDir('post-fallback');
  const agyRoot = path.join(home, 'conversations');
  mkdirSync(agyRoot, { recursive: true });
  const agyFile = path.join(agyRoot, `${SID}.db`);
  createStepsDb(agyFile, [{ stepType: 14, payload: stepPayload({ type: 14, text: 'q' }) }]);
  const sdb = new DatabaseSync(path.join(home, 'conversation_summaries.db'));
  sdb.exec('CREATE TABLE conversation_summaries (conversation_id text, last_modified_time text, workspace_uris text)');
  sdb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)')
    .run(SID, new Date().toISOString(), JSON.stringify([`file://${CWD}`]));
  sdb.close();
  mkdirSync(path.join(home, 'sessions', 'task-fallback'), { recursive: true });
  writeFileSync(path.join(home, 'sessions', 'task-fallback', 'segments.jsonl'), '');

  const calls = [];
  const captureTaskImpl = async (args) => {
    calls.push(args);
    return { created: 1, skipped: 0, segments: [{ source: { kind: args.sourceKind, sessionId: args.sessionId } }] };
  };
  const r = await postToolAutoCapture({
    state: { scope: 'session:task-fallback', cwd: CWD },
    toolName: 'memory_search',
    overrides: {
      memoHome: home, taskId: 'task-fallback', cwd: CWD,
      sessionsRoot: path.join(home, 'dsh'),
      codexRoot: path.join(home, 'codex'),
      claudeRoot: path.join(home, 'claude'),
      agyRoot, agySummariesDb: path.join(home, 'conversation_summaries.db'),
      // B9 起 findLatestAgyConversation 的窗口有上界（now+1h），clock 桩只服务 captureTask 的
      // id 生成；扫描 summaries 必须传真实 now，否则 2026 年的 last_modified_time 落在窗外。
      now: Date.now(),
      policy: BASE_POLICY, clock: { nowMs: () => 1_000_000 }, captureTaskImpl,
      env: {},
    },
  });
  assert.equal(r?.ran, true);
  assert.equal(calls[0].sourceKind, 'agy', 'Codex/Claude 均空 → Antigravity 最新兜底');
  assert.equal(calls[0].agyFile, agyFile);
  assert.equal(calls[0].sessionId, SID);
  rmSync(home, { recursive: true, force: true });
});

// ── 9c. tools/call 的 _meta 会话 id（B14，agy 1.5.25 端到端实测：env 不传
// ANTIGRAVITY_CONVERSATION_ID，会话 id 只随每次工具调用的 _meta 下发）──────────────────
const AGY_META_KEY = 'antigravity.google/conversation_id';

test('B14 postToolAutoCapture：agy 无 env 会话 id，_meta 带 conversation_id → 按 id 精确定位（cwd 兜底不可用也能捕），等同 env 会话 id', async () => {
  const home = tmpDir('post-meta');
  const agyRoot = path.join(home, 'conversations');
  mkdirSync(agyRoot, { recursive: true });
  const agyFile = path.join(agyRoot, `${SID}.db`);
  createStepsDb(agyFile, [{ stepType: 14, payload: stepPayload({ type: 14, text: 'q' }) }]);
  mkdirSync(path.join(home, 'sessions', 'task-meta'), { recursive: true });
  writeFileSync(path.join(home, 'sessions', 'task-meta', 'segments.jsonl'), '');
  const calls = [];
  const captureTaskImpl = async (args) => {
    calls.push(args);
    return { created: 1, skipped: 0, segments: [{ source: { kind: args.sourceKind, sessionId: args.sessionId } }] };
  };
  // 账本 meta.json 已存在（memo session bind 建立的形态）→ 精确 id 要登记进 hostSessionIds
  mkdirSync(path.join(MEMO_HOME_TMP, 'sessions', 'task-meta'), { recursive: true });
  writeFileSync(path.join(MEMO_HOME_TMP, 'sessions', 'task-meta', 'meta.json'), JSON.stringify({ taskId: 'task-meta', status: 'open' }));

  // topMeta：经 server 透传的顶层 meta 入参（不是测试注入的 overrides.meta）
  const run = (extra, topMeta) => postToolAutoCapture({
    state: { scope: 'session:task-meta' },
    toolName: 'memory_write',
    ...(topMeta ? { meta: topMeta } : {}),
    overrides: {
      memoHome: home, taskId: 'task-meta', cwd: CWD,
      sessionsRoot: path.join(home, 'dsh'),
      codexRoot: path.join(home, 'codex'),
      claudeRoot: path.join(home, 'claude'),
      // summaries 库不存在：cwd 兜底必然找不到——捕获只能来自 _meta 的 id
      agyRoot, agySummariesDb: path.join(home, 'absent-summaries.db'),
      policy: BASE_POLICY, clock: { nowMs: () => 1_000_000 }, captureTaskImpl,
      // 真实形态：祖先链最近宿主是 agy、env 里没有任何宿主标记
      env: {}, ancestry: ['agy --print …'],
      ...extra,
    },
  });
  const r = await run({ meta: { 'antigravity.google/root_conversation_id': SID, [AGY_META_KEY]: SID, progressToken: 'p' } });
  assert.equal(r?.ran, true);
  assert.equal(calls[0].sourceKind, 'agy');
  assert.equal(calls[0].sessionId, SID);
  assert.equal(calls[0].agyFile, agyFile);
  assert.equal(calls[0].agyConversationsRoot, agyRoot);
  assert.deepEqual(
    JSON.parse(readFileSync(path.join(MEMO_HOME_TMP, 'sessions', 'task-meta', 'meta.json'), 'utf8')).hostSessionIds,
    [SID], '精确 id 要登记（watcher / 收官捕获按它续捕）',
  );
  // 优先级与 fail-closed：显式注入 > 宿主 env 会话 id > _meta；歧义宿主最先 fail-closed
  const OTHER = '33333333-3333-4333-8333-333333333333';
  const THIRD = '44444444-4444-4444-8444-444444444444';
  for (const id of [OTHER, THIRD]) {
    createStepsDb(path.join(agyRoot, `${id}.db`), [{ stepType: 14, payload: stepPayload({ type: 14, text: 'q' }) }]);
  }
  // 每个子用例用不同的会话库与时钟：守卫链按会话记状态（首次才不看增长量），同一会话重复跑会落进冷却 / unchanged
  calls.length = 0;
  assert.equal((await run({ clock: { nowMs: () => 2_000_000 }, env: { ANTIGRAVITY_CONVERSATION_ID: OTHER }, meta: { [AGY_META_KEY]: SID } }))?.ran, true);
  assert.equal(calls[0].sessionId, OTHER, '宿主 env 会话 id 优先于 _meta');
  calls.length = 0;
  assert.equal((await run({ clock: { nowMs: () => 3_000_000 }, sessionId: THIRD, meta: { [AGY_META_KEY]: SID } }))?.ran, true);
  assert.equal(calls[0].sessionId, THIRD, '显式注入优先于 _meta');
  assert.equal(
    await run({
      clock: { nowMs: () => 4_000_000 }, ancestry: [],
      env: { ANTIGRAVITY_CONVERSATION_ID: SID, CLAUDE_CODE_SESSION_ID: '11111111-1111-4111-8111-111111111111' },
    }, { [AGY_META_KEY]: SID }),
    null,
    '歧义宿主：_meta 带着合法 id 也不采信（fail-closed）',
  );
  rmSync(home, { recursive: true, force: true });
});

test('B14 postToolAutoCapture：_meta 的 id 不采用的三种形态——会话库不存在 / 非 uuid / 祖先链认出的宿主不是同一家 → 都照旧走 cwd 兜底（此处兜底为空 → null），零捕获', async () => {
  const home = tmpDir('post-meta-neg');
  const agyRoot = path.join(home, 'conversations');
  mkdirSync(agyRoot, { recursive: true });
  createStepsDb(path.join(agyRoot, `${SID}.db`), [{ stepType: 14, payload: stepPayload({ type: 14, text: 'q' }) }]);
  mkdirSync(path.join(home, 'sessions', 'task-neg'), { recursive: true });
  writeFileSync(path.join(home, 'sessions', 'task-neg', 'segments.jsonl'), '');
  const OTHER = '33333333-3333-4333-8333-333333333333';
  const run = (extra) => postToolAutoCapture({
    state: { scope: 'session:task-neg' },
    toolName: 'memory_write',
    overrides: {
      memoHome: home, taskId: 'task-neg', cwd: CWD,
      sessionsRoot: path.join(home, 'dsh'), codexRoot: path.join(home, 'codex'), claudeRoot: path.join(home, 'claude'),
      agyRoot, agySummariesDb: path.join(home, 'absent-summaries.db'),
      policy: BASE_POLICY, clock: { nowMs: () => 1_000_000 },
      captureTaskImpl: async () => { assert.fail('不该捕获'); },
      env: {}, ancestry: ['agy --print …'],
      ...extra,
    },
  });
  assert.equal(await run({ meta: { [AGY_META_KEY]: OTHER } }), null, 'id 对应的会话库不存在 → 不采用');
  assert.equal(await run({ meta: { [AGY_META_KEY]: `../../escape/${SID}` } }), null, '非 uuid 形态 → 不采用');
  assert.equal(
    await run({
      meta: { [AGY_META_KEY]: SID },
      // 祖先链 + env 认出的宿主是 claude（内层 Claude Code 里起的 server），_meta 却带 Antigravity 的键 → 证据互相矛盾，不采信
      env: { CLAUDECODE: '1' }, ancestry: ['claude --workdir /tmp/x'],
    }),
    null,
    '祖先链认出的宿主不是同一家 → 不采信',
  );
  assert.equal(existsSync(path.join(home, 'sessions', 'task-neg', 'autocapture.json')), false, '零捕获、零状态写入');
  rmSync(home, { recursive: true, force: true });
});

// ── B10：m4（status 列 NULL 回退载荷 f4）与 m5（枚举越界 fail-loud / 全部步非 DONE 不抛）──
test('B10·m4 status 列 NULL：回退读载荷 f4；列与载荷都缺 → 按已写完处理（此前 Number(null)===0 被静默当未完成跳过）', () => {
  const dir = tmpDir('b10-nullstatus');
  const file = path.join(dir, `${SID}.db`);
  createStepsDb(file, [
    // 列 NULL + 载荷 f4=3（DONE）→ 正常解出 turn
    { stepType: 14, status: null, payload: stepPayload({ type: 14, text: '列 NULL 但载荷已完成' }) },
    // 列 NULL + 载荷没有 f4 → 两者都缺，按已写完处理
    { stepType: 15, status: null, payload: stepPayload({ type: 15, text: '两边都没状态' }) },
    // 列 NULL + 载荷 f4=8（生成中）→ 仍按未完成跳过
    { stepType: 14, status: null, payload: stepPayload({ type: 14, text: '', status: 8 }) },
    { stepType: 15, payload: stepPayload({ type: 15, text: '已完成回答' }) },
  ]);
  const tx = readAgyConversation({ file });
  assert.deepEqual(tx.turns.map((t) => [t.seq, t.role, t.text]), [
    [2, 'user', '列 NULL 但载荷已完成'],
    [3, 'assistant', '两边都没状态'],
    [5, 'assistant', '已完成回答'],
  ], '列 NULL 回退载荷 f4；两边都缺按已写完；载荷 8 仍跳过');
  assert.equal(tx.incompleteSteps, 1);
  rmSync(dir, { recursive: true, force: true });
});

test('B10·m5a 枚举越界 → 整份抛 E_AGY_FORMAT_UNSUPPORTED（status 列 / 载荷 f4 / 来源 f5.f3；非数字列同样抛），不计 badPayloads', () => {
  const dir = tmpDir('b10-enum');
  // 每份库都带一步正常的 14 步 + 一步 132（已识别）：保证「枚举漂移被吞进 badPayloads」的变异
  // 下整份照常返回 1 条 turn、不抛——断言的 throws 只能来自枚举越界的 fail-loud 透传
  const healthy = [
    { stepType: 132, payload: stepPayload({ type: 132 }) },
    { stepType: 14, payload: stepPayload({ type: 14, text: '正常完成的提问' }) },
  ];
  // status 列 = 99（状态枚举只有 0–11）
  const f1 = path.join(dir, 'status-col-99.db');
  createStepsDb(f1, [...healthy, { stepType: 14, status: 99, payload: stepPayload({ type: 14, text: 'x' }) }]);
  assert.throws(() => readAgyConversation({ file: f1 }), (e) => e.code === 'E_AGY_FORMAT_UNSUPPORTED');
  // 载荷 f4 = 42
  const f2 = path.join(dir, 'status-payload-42.db');
  createStepsDb(f2, [...healthy, { stepType: 14, status: null, payload: stepPayload({ type: 14, text: 'x', status: 42 }) }]);
  assert.throws(() => readAgyConversation({ file: f2 }), (e) => e.code === 'E_AGY_FORMAT_UNSUPPORTED');
  // 来源 f5.f3 = 9（来源枚举只有 0–5）
  const f3 = path.join(dir, 'source-9.db');
  createStepsDb(f3, [...healthy, { stepType: 14, payload: stepPayload({ type: 14, text: 'x', source: 9 }) }]);
  assert.throws(() => readAgyConversation({ file: f3 }), (e) => e.code === 'E_AGY_FORMAT_UNSUPPORTED');
  // status 列是字符串（非数字）→ 不再静默当未完成，fail-loud
  const f4 = path.join(dir, 'status-str.db');
  createStepsDb(f4, [...healthy, { stepType: 14, status: 'DONE', payload: stepPayload({ type: 14, text: 'x' }) }]);
  assert.throws(() => readAgyConversation({ file: f4 }), (e) => e.code === 'E_AGY_FORMAT_UNSUPPORTED');
  rmSync(dir, { recursive: true, force: true });
});

test('B10·m5b 枚举内但全部正文步非 DONE → 仍返回 0 条 turn 不抛；captureTask 在 created:0 时带 sourceStats', async () => {
  const dir = tmpDir('b10-alldone');
  const file = path.join(dir, `${SID}.db`);
  createStepsDb(file, [
    { stepType: 14, status: 8, payload: stepPayload({ type: 14, text: '还在生成的提问', status: 8 }) },
    { stepType: 15, status: 11, payload: stepPayload({ type: 15, text: '还在排队的回答', status: 11 }) },
  ]);
  const tx = readAgyConversation({ file });
  assert.deepEqual(tx.turns, [], '枚举内非 DONE → 跳过，0 条 turn');
  assert.equal(tx.incompleteSteps, 2, 'incompleteSteps 计数（可能真在生成中）');
  assert.equal(tx.events, 2);
  // captureTask：created:0 + sourceStats 让调用方看见「为什么零段」
  const r = await captureTask({
    memoHome: dir, taskId: 'task-b10-zeroseg', cwd: CWD,
    sourceKind: 'agy', agyFile: file, sessionId: SID, mode: 'rules',
  });
  assert.equal(r.created, 0);
  assert.deepEqual(r.sourceStats, { incompleteSteps: 2, systemSteps: 0, unknownTypes: [], badPayloads: 0 });
  rmSync(dir, { recursive: true, force: true });
});

// #313（agy 1.6.0 二进制里的枚举描述符）：DONE=3、CLEARED=5、CANCELED=6、ERROR=7、GENERATING=8、QUEUED=11、
// INTERRUPTED=12。上下文被清空后旧步整批改成 CLEARED——正文完整、已经写完，必须照常成 turn（否则重采丢历史）；
// INTERRUPTED=12 在枚举内，不能再按「越界」整份抛。
test('#313 CLEARED(5) 的正文步照常成 turn；INTERRUPTED(12) 在枚举内、跳过不抛；13 仍越界', () => {
  const dir = tmpDir('313-cleared');
  const file = path.join(dir, `${SID}.db`);
  createStepsDb(file, [
    { stepType: 14, status: 5, payload: stepPayload({ type: 14, text: '清空前的提问', status: 5 }) },
    { stepType: 132, status: 5, payload: stepPayload({ type: 132 }) },
    { stepType: 15, status: 5, payload: stepPayload({ type: 15, text: '清空前的回答', status: 5 }) },
    { stepType: 15, status: 12, payload: stepPayload({ type: 15, text: '被打断的半句', status: 12 }) },
    { stepType: 14, status: 3, payload: stepPayload({ type: 14, text: '清空后的提问' }) },
  ]);
  const tx = readAgyConversation({ file });
  assert.deepEqual(tx.turns.map((t) => [t.role, t.text, t.seq]), [
    ['user', '清空前的提问', 2], ['assistant', '清空前的回答', 4], ['user', '清空后的提问', 6],
  ]);
  assert.equal(tx.incompleteSteps, 1, '只有 INTERRUPTED 那步算未完成');
  const f13 = path.join(dir, 'status-13.db');
  createStepsDb(f13, [
    { stepType: 14, payload: stepPayload({ type: 14, text: '正常' }) },
    { stepType: 15, status: 13, payload: stepPayload({ type: 15, text: 'x', status: 13 }) },
  ]);
  assert.throws(() => readAgyConversation({ file: f13 }), (e) => e.code === 'E_AGY_FORMAT_UNSUPPORTED');
  rmSync(dir, { recursive: true, force: true });
});

// ── B10·M4 conversation_id 校验空落地：../escape 在根上一级真有非空 .db → 仍不返回（删校验此用例必红）──
test('B10·M4 ../escape 在 conversationsRoot 上一级有非空 escaped.db → findLatestAgyConversation 不返回它', () => {
  const base = tmpDir('b10-escape');
  const convRoot = path.join(base, 'conversations');
  mkdirSync(convRoot, { recursive: true });
  const summariesDb = path.join(base, 'conversation_summaries.db');
  createSummariesDb(summariesDb, [
    { id: '../escape', time: new Date(Date.parse('2026-12-07T12:00:00.000Z')).toISOString(), uris: JSON.stringify([`file://${CWD}`]) },
  ]);
  // 根的上一级真放一个非空 .db：id '../escape' 经 path.join 归一后是 <base>/escape.db——
  // 删掉 id 校验后这个库会被选中（用例必红）
  createStepsDb(path.join(base, 'escape.db'), [
    { stepType: 14, payload: stepPayload({ type: 14, text: '根目录之外的库' }) },
  ]);
  const r = findLatestAgyConversation({
    conversationsRoot: convRoot, summariesDb, cwd: CWD, now: Date.parse('2026-12-07T12:00:00.000Z'),
  });
  assert.equal(r, null, '非法 id（../escape）必须整行跳过，绝不越出根');
  rmSync(base, { recursive: true, force: true });
});

// ── 10. 默认路径 ───────────────────────────────────────────────────
test('agyConversationsRoot / agySummariesDb：默认指向 ~/.gemini/antigravity-cli/ 下', () => {
  // 运行时拼出同值样例串，避免字面量里出现真实 home 形态的路径（S4）
  const geminiSample = ['', '.gemini', 'antigravity-cli', 'conversations'].join('/');
  assert.ok(agyConversationsRoot().endsWith(geminiSample), `conversations 根：${agyConversationsRoot()}`);
  assert.ok(agySummariesDb().endsWith(path.join('gemini', 'antigravity-cli', 'conversation_summaries.db')));
});
