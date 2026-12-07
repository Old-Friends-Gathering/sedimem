// session/transcript-agy.js — Antigravity CLI 会话转录（agy / Gemini，v1.4.4，B4 自 transcript.js 拆出）
// 每个会话是 SQLite 库 ~/.gemini/antigravity-cli/conversations/<uuid>.db，对话正文在
// steps.step_payload（protobuf）；元数据在 ~/.gemini/antigravity-cli/conversation_summaries.db。
// step_payload 字段路径（agy 1.5.23）：公共 f1=step_type、f5.f1.f1=创建秒、f5.f1.f2=纳秒；
// 14 用户消息 f19.f2（空退 f19.f3.f1）；15 模型回复 f20.f1（空退 f20.f8）；
// 132 工具调用 f4.f1 id / f4.f2 名 / f4.f3 参数 JSON —— 不成 turn，与其它类型一起计入跳过统计。

import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function err(code, msg) {
  const e = new Error(msg);
  e.code = code;
  return e;
}

/** 惰性加载 node:sqlite（缺失时返回 null；Node 22 会打印 ExperimentalWarning，属正常）。 */
function loadSqliteMod() {
  try { return require('node:sqlite'); } catch { return null; }
}

function agyErr(msg) {
  const e = new Error(`E_AGY_FORMAT_UNSUPPORTED: ${msg}`);
  e.code = 'E_AGY_FORMAT_UNSUPPORTED';
  return e;
}

/** 从 b[i] 起读一个 varint（BigInt，时间戳超 2^32 不丢精度）；越界 / 超 10 字节 → E_AGY_FORMAT_UNSUPPORTED。 */
function readVarint(b, i) {
  let v = 0n;
  let n = 0;
  while (i < b.length && n < 10) {
    const byte = b[i++];
    v |= BigInt(byte & 0x7f) << BigInt(n * 7);
    n++;
    if ((byte & 0x80) === 0) return { value: v, next: i };
  }
  throw agyErr(n >= 10 ? 'varint 超过 10 字节' : `varint 越界 @ ${i}`);
}

/**
 * 最小 protobuf 解码器（零依赖）。每字段 = tag varint（field = tag >> 3、wireType = tag & 7）；
 * wireType 0 = varint、1 = 64 位定长、2 = len varint + 字节、5 = 32 位定长。返回
 * Map<fieldNumber, Array<{wireType, value}>>：0 的 value 为 BigInt，2 为字节视图，1/5 为字节长度；
 * 同一字段号多次出现收集成数组。越界 / 未知 wireType / varint 超 10 字节 → E_AGY_FORMAT_UNSUPPORTED。
 */
export function decodeProtobuf(buf) {
  if (!(buf instanceof Uint8Array)) throw agyErr('decodeProtobuf: 需要 Buffer/Uint8Array');
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  const out = new Map();
  const push = (field, entry) => (out.has(field) ? out.get(field).push(entry) : out.set(field, [entry]));
  let i = 0;
  while (i < b.length) {
    const tag = readVarint(b, i);
    i = tag.next;
    const field = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);
    if (field <= 0) throw agyErr(`非法字段号 ${field}`);
    if (wireType === 0) {
      const v = readVarint(b, i);
      i = v.next;
      push(field, { wireType, value: v.value });
    } else if (wireType === 1) {
      if (i + 8 > b.length) throw agyErr(`64 位定长越界（field ${field}）`);
      i += 8;
      push(field, { wireType, value: 8 });
    } else if (wireType === 2) {
      const len = readVarint(b, i);
      i = len.next;
      const l = Number(len.value);
      if (i + l > b.length) throw agyErr(`载荷长度越界（field ${field}，len=${l}）`);
      push(field, { wireType, value: b.subarray(i, i + l) });
      i += l;
    } else if (wireType === 5) {
      if (i + 4 > b.length) throw agyErr(`32 位定长越界（field ${field}）`);
      i += 4;
      push(field, { wireType, value: 4 });
    } else {
      throw agyErr(`未知 wireType ${wireType}（field ${field}）`);
    }
  }
  return out;
}

/** 字段（length-delim）第一条的字节视图；缺失 / 非 length-delim → undefined。 */
function pbField(fields, num) {
  const v = fields.get(num)?.[0]?.value;
  return v instanceof Uint8Array ? v : undefined;
}

/** 字段（length-delim）第一条按 UTF-8 解码；缺失 → undefined。 */
function pbText(fields, num) {
  const v = pbField(fields, num);
  return v === undefined ? undefined : Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('utf8');
}

/** 字段（varint）第一条值；缺失 → undefined。 */
function pbVarintField(fields, num) {
  const v = fields.get(num)?.[0]?.value;
  return typeof v === 'bigint' ? v : undefined;
}

/** 步正文：14 取 f19.f2（空退 f19.f3.f1）；15 取 f20.f1（空退 f20.f8）。 */
function agyTextOf(fields, type) {
  const msg = pbField(fields, type === 14 ? 19 : 20);
  if (!msg) return undefined;
  const m = decodeProtobuf(msg);
  const primary = pbText(m, type === 14 ? 2 : 1);
  if (typeof primary === 'string' && primary.trim() !== '') return primary;
  if (type === 14) {
    const f3 = pbField(m, 3);
    return f3 ? pbText(decodeProtobuf(f3), 1) : primary;
  }
  return pbText(m, 8);
}

/** 由 f5.f1.f1（秒）+ f5.f1.f2（纳秒）合成 ISO 时间串；取不到 → undefined。 */
function agyStepTs(fields) {
  const f5 = pbField(fields, 5);
  if (!f5) return undefined;
  const f1 = pbField(decodeProtobuf(f5), 1);
  if (!f1) return undefined;
  const t = decodeProtobuf(f1);
  const sec = pbVarintField(t, 1);
  if (sec === undefined) return undefined;
  const nano = pbVarintField(t, 2) ?? 0n;
  return new Date(Number(sec) * 1000 + Math.round(Number(nano) / 1e6)).toISOString();
}

/**
 * agy 单步 → 统一 turn：14 → 'user'、15 → 'assistant'；132（工具调用）与其它类型不成 turn → null。
 * 先解码再分发：payload 解不开时无论类型都抛 E_AGY_FORMAT_UNSUPPORTED（readAgyConversation 捕获计
 * badPayloads；「未知类型且无正文」的库要能 fail-loud）。正文去首尾空白后为空 → null；ts 由秒 + 纳秒
 * 合成 ISO 字符串，取不到 → undefined。
 */
export function agyStepToTurn({ stepType, payload } = {}) {
  const fields = decodeProtobuf(payload);
  const type = Number(stepType);
  if (type !== 14 && type !== 15) return null;
  const text = agyTextOf(fields, type);
  if (typeof text !== 'string' || text.trim() === '') return null;
  return { role: type === 14 ? 'user' : 'assistant', text, ts: agyStepTs(fields) };
}

/** 只读打开 SQLite 库；node:sqlite 缺失 / 打不开 → null。 */
function openAgyDbReadOnly(file) {
  const DatabaseSync = loadSqliteMod()?.DatabaseSync;
  if (typeof DatabaseSync !== 'function') return null;
  try {
    return new DatabaseSync(file, { readOnly: true });
  } catch {
    return null;
  }
}

/**
 * 读 agy 会话库 → 统一 turns：按 idx 升序逐行 agyStepToTurn；工具调用与未知类型按 step_type
 * 计入 skippedSteps，解码失败的步计入 badPayloads。有步数但没有任何一步被识别（turns 与
 * skippedSteps 都为空）→ 抛 E_AGY_FORMAT_UNSUPPORTED（格式变了要 fail-loud）。sessionId = 文件名去 .db。
 * @throws E_INVALID_ARG（file 缺失）/ E_TRANSCRIPT_UNAVAILABLE（文件不存在 / node:sqlite 不可用）
 *   / E_AGY_FORMAT_UNSUPPORTED（缺 steps 表或 step_payload 列、全步未被识别）
 */
export function readAgyConversation({ file } = {}) {
  if (typeof file !== 'string' || file === '') throw err('E_INVALID_ARG', 'readAgyConversation: file 必填');
  if (!existsSync(file)) throw err('E_TRANSCRIPT_UNAVAILABLE', `agy 会话库不存在: ${file}`);
  const db = openAgyDbReadOnly(file);
  if (!db) throw err('E_TRANSCRIPT_UNAVAILABLE', `agy 会话库无法只读打开（需 Node >= 22.5 的 node:sqlite）: ${file}`);
  let turns = [], events = 0, badPayloads = 0;
  const skippedSteps = {};
  try {
    let cols = null;
    try {
      cols = db.prepare("SELECT name FROM pragma_table_info('steps')").all().map((r) => String(r.name));
    } catch { /* steps 表不存在 → cols null */ }
    if (!cols || !cols.includes('step_payload')) throw agyErr(`steps 表或 step_payload 列不存在: ${file}`);
    const rows = db.prepare('SELECT idx, step_type, step_payload FROM steps ORDER BY idx ASC').all();
    events = rows.length;
    for (const row of rows) {
      let turn = null;
      try {
        turn = agyStepToTurn({ stepType: Number(row.step_type), payload: row.step_payload });
      } catch {
        badPayloads++;
        continue;
      }
      if (turn) turns.push(turn);
      else {
        const key = String(row.step_type);
        skippedSteps[key] = (skippedSteps[key] ?? 0) + 1;
      }
    }
  } finally {
    db.close();
  }
  if (events > 0 && turns.length === 0 && Object.keys(skippedSteps).length === 0) {
    throw agyErr(`会话库有 ${events} 步但没有任何一步被识别（格式可能已变化）: ${file}`);
  }
  return { turns, events, skippedSteps, badPayloads, file, sessionId: path.basename(file).replace(/\.db$/, '') };
}

/** 按 sessionId 找 agy 会话库：<root>/<sessionId>.db 存在则返回，否则 null；带路径分隔符 → null（防越出根）。 */
export function findAgyConversationById(conversationsRoot, sessionId) {
  if (typeof conversationsRoot !== 'string' || conversationsRoot === '') return null;
  if (typeof sessionId !== 'string' || sessionId === '' || /[\\/]/.test(sessionId) || sessionId === '..') return null;
  const f = path.join(conversationsRoot, `${sessionId}.db`);
  return existsSync(f) ? f : null;
}

/**
 * summaries 库的 datetime → 毫秒。真实形态（agy 1.5.23）：'YYYY-MM-DD HH:MM:SS[.ffffff][+HH:MM]'——
 * 空格分隔、六位小数秒、带时区偏移；空会话是 '0001-01-01 00:00:00+00:00'。显式归一成 ISO 再解析
 * （空格换 T、小数秒截到 3 位、时区偏移保留），不依赖 V8 宽松解析——宽松会把 0001 年读成 2001 年。
 * 归一后 Date.parse 仍失败 → 退回 Date.parse(原文)；再失败 → NaN。数字（有限）直返。
 */
function agyTimeToMs(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const s = String(v ?? '').trim();
  if (s === '') return NaN;
  const normalized = s.replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1');
  let t = Date.parse(normalized);
  if (Number.isNaN(t)) t = Date.parse(s);
  return t;
}

/**
 * workspace_uris 是否命中 file://<cwd> 或其子路径。真实形态（agy 1.5.23）是 JSON 数组字符串
 * （如 '["file:///abs/path"]'，元素带百分号编码、末尾不带斜杠）→ 优先 JSON.parse 成数组逐元素处理
 * （非字符串元素忽略）；解析失败（将来格式变化 / 手工写入的裸字符串）退回按逗号/空白切分。
 * 逐个元素先 decodeURI（失败用原文）再比较：编码后的 URI（空格是 %20）内部没有裸空白，先切分后解码
 * 的次序不能反——解码会把 URI 里的空格误当分隔符。
 */
function agyUrisMatch(raw, want) {
  const s = String(raw ?? '');
  if (s === '') return false;
  let uris = null;
  try {
    const parsed = JSON.parse(s);
    if (Array.isArray(parsed)) uris = parsed;
  } catch { /* 非法 JSON → 走切分分支 */ }
  if (uris === null) uris = s.split(/[,\s]+/).filter((u) => u !== '');
  return uris.some((u) => {
    if (typeof u !== 'string') return false;
    let decoded = u;
    try { decoded = decodeURI(u); } catch { /* 编码坏就用原文 */ }
    return decoded === want || decoded.startsWith(`${want}/`);
  });
}

/** 找某个 cwd 最近活跃的 agy 会话（兜底）：只读打开 summariesDb 遍历 conversation_summaries，取
 * last_modified_time 在窗口内且 workspace_uris 任一 URI 命中 file://<cwd>（或其子路径）的记录；
 * 按时间降序返回第一个 .db 存在的会话路径；元库 / 表不存在 → null。 */
export function findLatestAgyConversation({ conversationsRoot, summariesDb, cwd, lookbackDays = 2, now = Date.now() } = {}) {
  if (!conversationsRoot || !summariesDb || !cwd) {
    throw err('E_INVALID_ARG', 'findLatestAgyConversation: conversationsRoot/summariesDb/cwd 必填');
  }
  if (!existsSync(summariesDb)) return null;
  const db = openAgyDbReadOnly(summariesDb);
  if (!db) return null;
  let rows = [];
  try {
    const cols = db.prepare("SELECT name FROM pragma_table_info('conversation_summaries')")
      .all().map((r) => String(r.name));
    if (!cols.includes('workspace_uris') || !cols.includes('last_modified_time')) return null;
    rows = db.prepare('SELECT conversation_id, last_modified_time, workspace_uris FROM conversation_summaries').all();
  } catch {
    return null;
  } finally {
    db.close();
  }
  const windowStart = now - Math.max(1, lookbackDays) * 86_400_000;
  const want = `file://${String(cwd)}`;
  const scored = [];
  for (const row of rows) {
    const t = agyTimeToMs(row.last_modified_time);
    if (!Number.isFinite(t) || t < windowStart) continue;
    if (!agyUrisMatch(row.workspace_uris, want)) continue;
    scored.push({ t, f: path.join(String(conversationsRoot), `${String(row.conversation_id)}.db`) });
  }
  scored.sort((a, b) => b.t - a.t);
  return scored.find((c) => existsSync(c.f))?.f ?? null;
}

/** agy 会话库根（~/.gemini/antigravity-cli/conversations）。 */
export function agyConversationsRoot() {
  return path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversations');
}

/** agy 元数据库（~/.gemini/antigravity-cli/conversation_summaries.db）。 */
export function agySummariesDb() {
  return path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversation_summaries.db');
}
