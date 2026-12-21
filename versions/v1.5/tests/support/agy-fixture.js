// 只用合成的 protobuf 与 SQLite，测试不读取宿主会话。
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SID = '22222222-2222-4222-8222-222222222222';
const SID_OLD = '11111111-1111-4111-8111-111111111111';
const CWD = '/tmp/demo-agy-project';
const TS_SEC = 1790000000;
const TS_ISO = new Date(TS_SEC * 1000).toISOString();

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

export {
  SID, SID_OLD, CWD, TS_SEC, TS_ISO, pbInt, pbLenDelim, pbMsg, pbStr, pbTag, pbVarint,
  createStepsDb, createSummariesDb, stepPayload, tmpDir,
};
