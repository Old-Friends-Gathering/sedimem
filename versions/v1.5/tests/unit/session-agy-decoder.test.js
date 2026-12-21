import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { captureTask } from '../../src/session/capture.js';
import { decodeProtobuf, agyStepToTurn, readAgyConversation } from '../../src/session/transcript-agy.js';
import {
  SID, CWD, TS_SEC, TS_ISO, pbInt, pbLenDelim, pbMsg, pbStr, pbTag, pbVarint,
  createStepsDb, stepPayload, tmpDir,
} from '../support/agy-fixture.js';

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
