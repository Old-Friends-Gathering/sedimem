// session/transcript-agy.js — Antigravity CLI 会话转录（agy / Gemini，v1.4.4，B4 自 transcript.js 拆出，B9 对齐真实布局）
//
// 【实测口径】以下格式事实最初逆向自单机 agy 1.5.23 的一个含对话会话（样本有限）；B14 已在 agy 1.5.25
// （macOS，print 模式）端到端实测：1.5.25 写入的会话库可读，挂车捕获与收官捕获走通（交互式长会话
// 未测）。格式一旦变化（字段迁移 / 步类型扩充），本读取器按 fail-loud 抛 E_AGY_FORMAT_UNSUPPORTED，
// 绝不静默解出空文本。
//
// 布局（agy 1.5.23）：每个会话是 SQLite 库 ~/.gemini/antigravity-cli/conversations/<uuid>.db，
// 对话正文在 steps.step_payload（protobuf）；元数据在 conversation_summaries.db。
// steps 表列：idx（主键，稳定）、step_type、status、step_payload。宿主会原地 UPDATE 单条步
// （UPDATE steps SET step_type=?, status=?, …, step_payload=? WHERE idx=?），一条步会从
// 「生成中」逐步变成「完成」，内容随之补全——status 列与 payload 顶层 f4 携带同一枚举
// （B10：status 列为 NULL 时回退读 f4，两者都缺按已写完；取值不在枚举内 → 整份抛
// E_AGY_FORMAT_UNSUPPORTED，绝不静默跳过）。
// step_payload 字段路径（agy 1.5.23 真实样本）：
//   顶层 f1 = step_type；f4 = 状态（varint，取值见下方 AGY_READABLE_STATUSES 注释，#313 按 1.6.0 核实）；
//     f5 = 元数据（其中 f5.f1.f1 = 创建秒、f5.f1.f2 = 纳秒、f5.f3 = 来源：用户步=4、模型步=2）。
//   14 用户消息正文：f19.f2 → f19.f1 → f19.f3.f1 取第一个非空（真实样本正文在 f2 与 f3.f1；
//     只有 f1 有正文的步曾被漏读，B9 起补上）。15 模型回复：f20.f1（空退 f20.f8）。
//   132 是通用步（1.5.23 真实样本里工具调用在 f5.f4：id / 名 / 参数 JSON），不是「载荷在 f4」；
//     与其它类型一样不成 turn，计入 skippedSteps。
//   词汇化局限：当前只认 14/15 两种承载正文的步；宿主还有多种承载用户或模型文本的步（错误消息、
//     反馈、提问回答、通知等）未覆盖，全部计入 skippedSteps——如实计入统计，不猜测其内部布局。
//
// 打开方式：node:sqlite 只读连接（22.13 起免 flag）。真实库以 WAL 模式运行；只读连接会在 agy
// 目录留下 -wal / -shm 文件（属正常现象，SQLite 会话结束后由宿主清理）。

import { existsSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import { coded } from '../core/errors.js';

const require = createRequire(import.meta.url);

/** 惰性加载 node:sqlite（缺失时返回 null；Node 22 会打印 ExperimentalWarning，属正常）。 */
function loadSqliteMod() {
  try { return require('node:sqlite'); } catch { return null; }
}

/** 状态枚举（#313，取自 agy 1.6.0 二进制里的枚举描述符 CORTEX_STEP_STATUS_*）：UNSPECIFIED=0 PENDING=1
 *  RUNNING=2 DONE=3 INVALID=4 CLEARED=5 CANCELED=6 ERROR=7 GENERATING=8 WAITING=9 QUEUED=11 INTERRUPTED=12。
 *  可读正文 = DONE 与 CLEARED（上下文被清空后旧步整批改成 CLEARED，正文完整、早已写完；跳过会丢历史）。 */
const AGY_STEP_STATUS_DONE = 3;
const AGY_READABLE_STATUSES = new Set([AGY_STEP_STATUS_DONE, 5]);
/** 状态枚举的合法范围 0–12（含未见实例的 10）。越界即格式漂移，fail-loud（B10 m5）。 */
const AGY_STATUS_ENUM_MAX = 12;
/** 来源枚举里「系统」的值。主控对「用户步 = 4」有真实样本佐证；系统 = 5 取自宿主枚举
 * （用户隐式 / 用户显式 / 系统三类），无真实样本直证——按已知事实实现，若日后观察到
 * 系统步未被过滤，优先复核此值。 */
const AGY_STEP_SOURCE_SYSTEM = 5;
/** 来源枚举的合法范围：0–5（B10 m5）。越界即格式漂移，fail-loud。 */
const AGY_SOURCE_ENUM_MAX = 5;

function agyErr(msg) {
  // 错误文本自带错误码前缀（历史契约：message 以 E_AGY_FORMAT_UNSUPPORTED 开头）
  return coded('E_AGY_FORMAT_UNSUPPORTED', `E_AGY_FORMAT_UNSUPPORTED: ${msg}`);
}

/** 枚举越界（m5a）：格式漂移的一种，与「单条载荷解不开」（计 badPayloads）不同——
 * 必须整份 fail-loud 抛出，所以带上 enumDrift 标记，readAgyConversation 见到即透传。 */
function agyEnumErr(msg) {
  const e = agyErr(msg);
  e.enumDrift = true;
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

/** 步正文（第一个非空者；去首尾空白后为空视为无正文）：
 * 14 取 f19.f2 → f19.f1 → f19.f3.f1；15 取 f20.f1（空退 f20.f8）。 */
function agyTextOf(fields, type) {
  const msg = pbField(fields, type === 14 ? 19 : 20);
  if (!msg) return undefined;
  const m = decodeProtobuf(msg);
  if (type === 14) {
    for (const num of [2, 1]) {
      const t = pbText(m, num);
      if (typeof t === 'string' && t.trim() !== '') return t;
    }
    const f3 = pbField(m, 3);
    if (f3) {
      const t = pbText(decodeProtobuf(f3), 1);
      if (typeof t === 'string' && t.trim() !== '') return t;
    }
    return undefined;
  }
  const primary = pbText(m, 1);
  if (typeof primary === 'string' && primary.trim() !== '') return primary;
  return pbText(m, 8);
}

/** 由 f5.f1.f1（秒）+ f5.f1.f2（纳秒）合成 ISO 时间串。秒或纳秒不是有限非负数、或合成毫秒
 * 超出 Date 有效范围（含负秒按 64 位二补码解成超大正数）→ undefined——时间坏了不能丢正文。 */
function agyStepTs(fields) {
  const f5 = pbField(fields, 5);
  if (!f5) return undefined;
  const f1 = pbField(decodeProtobuf(f5), 1);
  if (!f1) return undefined;
  const t = decodeProtobuf(f1);
  const sec = pbVarintField(t, 1);
  if (sec === undefined) return undefined;
  const nano = pbVarintField(t, 2) ?? 0n;
  const secN = Number(sec);
  const nanoN = Number(nano);
  if (!Number.isFinite(secN) || secN < 0 || !Number.isFinite(nanoN) || nanoN < 0) return undefined;
  const ms = secN * 1000 + Math.round(nanoN / 1e6);
  if (!Number.isFinite(ms) || ms < 0 || ms > 8.64e15) return undefined; // Date 上限（约 275760-09-13）
  return new Date(ms).toISOString();
}

/**
 * agy 单步解析（B9；B10 m4/m5 收紧状态与来源的取值）。返回 { kind, turn }，kind ∈：
 *   'turn'       — 解出 { role, text, ts }（text 去首尾空白后非空）
 *   'incomplete' — 状态存在且不是 DONE / CLEARED（宿主还在生成/排队，或被取消/打断），跳过
 *   'system'     — 14 步且来源 = 系统（宿主注入的伪用户步），跳过
 *   'unknown'    — 14/15 之外的 step_type（工具调用、错误消息、通知……），跳过
 *   'empty'      — DONE 的已知正文步但正文为空（真空或格式漂移，由调用方参与 fail-loud 判定）
 * payload 解不开直接抛 E_AGY_FORMAT_UNSUPPORTED（readAgyConversation 捕获计 badPayloads）；
 * 枚举越界（status / 来源不在已知集合）抛带 enumDrift 标记的同一错误码——readAgyConversation
 * 见标记即整份透传，不计 badPayloads（B10 m5a，格式漂移必须 fail-loud）。
 * 传 idx（数据库主键）时解出的 turn 带 seq = idx + 1（与 DSH / Codex / Claude 一样从 1 起）。
 * 状态取值（B10 m4）：status 列为 null / undefined 时回退读载荷顶层 f4；两者都缺按已写完处理
 * （与「状态字段缺失 → 按已写完」一致）。此前 Number(null)===0 会被当成 UNSPECIFIED 静默按
 * 「未完成」跳过。状态取值不在 0–12 → 抛（m5a）。来源读 f5.f3，仅对 14 步生效，不在 0–5 → 抛。
 */
function agyParseStep({ stepType, payload, status, idx } = {}) {
  const fields = decodeProtobuf(payload);
  const type = Number(stepType);
  if (type !== 14 && type !== 15) return { kind: 'unknown' };
  const hasColumnStatus = status !== null && status !== undefined;
  const payloadStatus = pbVarintField(fields, 4);
  const effective = hasColumnStatus ? Number(status) : (payloadStatus !== undefined ? Number(payloadStatus) : undefined);
  if (effective !== undefined) {
    if (!Number.isInteger(effective) || effective < 0 || effective > AGY_STATUS_ENUM_MAX) {
      throw agyEnumErr(`status 枚举越界: ${String(status)}（已知枚举 0–${AGY_STATUS_ENUM_MAX}）`);
    }
    if (!AGY_READABLE_STATUSES.has(effective)) return { kind: 'incomplete' };
  }
  if (type === 14) {
    const f5 = pbField(fields, 5);
    const source = f5 ? pbVarintField(decodeProtobuf(f5), 3) : undefined;
    if (source !== undefined) {
      const s = Number(source);
      if (!Number.isInteger(s) || s < 0 || s > AGY_SOURCE_ENUM_MAX) {
        throw agyEnumErr(`来源枚举越界: ${s}（已知枚举 0–${AGY_SOURCE_ENUM_MAX}）`);
      }
      if (s === AGY_STEP_SOURCE_SYSTEM) return { kind: 'system' };
    }
  }
  const text = agyTextOf(fields, type);
  if (typeof text !== 'string' || text.trim() === '') return { kind: 'empty' };
  const turn = { role: type === 14 ? 'user' : 'assistant', text, ts: agyStepTs(fields) };
  const seq = Number(idx);
  if (Number.isFinite(seq)) turn.seq = seq + 1;
  return { kind: 'turn', turn };
}

/**
 * agy 单步 → 统一 turn：14 → 'user'、15 → 'assistant'；132（通用步/工具调用）与其它类型、
 * 未完成步、系统注入步、空正文步 → null。传 idx（数据库主键）时 turn 带 seq = idx + 1
 * （与 DSH / Codex / Claude 一样从 1 起）。抛 E_AGY_FORMAT_UNSUPPORTED 的情况见 agyParseStep。
 */
export function agyStepToTurn({ stepType, payload, idx, status } = {}) {
  const parsed = agyParseStep({ stepType, payload, status, idx });
  return parsed.kind === 'turn' ? parsed.turn : null;
}

/** 只读打开 SQLite 库：返回 { db, error }。node:sqlite 缺失 → error 带 E_NO_SQLITE；
 * 打开失败（非 SQLite 文件 / 目录 / WAL 目录不可写）→ error 为底层异常。 */
function openAgyDbReadOnly(file) {
  const DatabaseSync = loadSqliteMod()?.DatabaseSync;
  if (typeof DatabaseSync !== 'function') {
    return { db: null, error: coded('E_NO_SQLITE', '当前 Node 版本的 node:sqlite 不可用（需 Node >= 22.13，免 flag）') };
  }
  try {
    return { db: new DatabaseSync(file, { readOnly: true }), error: null };
  } catch (e) {
    return { db: null, error: e };
  }
}

/** 会话库的内容字节数（只计 14/15，排除大体积工具输出）：给自动捕获的守卫链当增长量用，只增不减——
 *  按「主库 + WAL」文件大小计会在 checkpoint 时回落。库打不开 / 没有 steps 表 → null（空表是 0）。 */
export function agyContentBytes(file) {
  const { db } = openAgyDbReadOnly(file);
  if (!db) return null;
  try {
    // COALESCE：空表是「读得出、0 字节」，不算读不出
    const row = db.prepare('SELECT COALESCE(SUM(length(step_payload)), 0) AS n FROM steps WHERE step_type IN (14, 15)').get();
    return Number.isFinite(row?.n) ? row.n : null;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

/** 只读打开 + 基础可用性探针。打不开（含非 SQLite 文件——node:sqlite 打开是惰性的，
 * 首条查询才报「file is not a database」）→ 抛 E_TRANSCRIPT_UNAVAILABLE，底层错误挂 .cause。 */
function openAgyDbOrThrow(file) {
  const { db, error } = openAgyDbReadOnly(file);
  if (!db) {
    const unavailable = coded('E_TRANSCRIPT_UNAVAILABLE',
      `agy 会话库无法只读打开（node:sqlite 需 Node >= 22.13；WAL 库的只读连接要求目录可写或已有 -shm；`
      + `只读连接会在同目录留下 -wal/-shm）: ${file}`);
    unavailable.cause = error;
    throw unavailable;
  }
  try {
    db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
  } catch (e) {
    try { db.close(); } catch { /* 已失效的连接关闭失败忽略 */ }
    const unavailable = coded('E_TRANSCRIPT_UNAVAILABLE',
      `agy 会话库不是可用的 SQLite 库（可能不是库文件 / WAL 目录不可写 / 文件损坏）: ${file}`);
    unavailable.cause = e;
    throw unavailable;
  }
  return db;
}

/**
 * 读 agy 会话库 → 统一 turns：按 idx 升序逐行解析（agyParseStep 分类）。
 * 返回字段：turns、events（全部步数）、skippedSteps（14/15 之外类型按 step_type 计数）、
 * badPayloads（解码失败步数）、incompleteSteps（状态非 DONE 被跳过）、systemSteps（来源为系统
 * 被跳过）、unknownTypes（被跳过的非 14/15 step_type 去重升序列表）。
 * fail-loud（events > 0 且 turns.length === 0 时，满足任一即抛 E_AGY_FORMAT_UNSUPPORTED）：
 *   A. 没有任何一步被识别（skippedSteps / incompleteSteps / systemSteps 全空——格式完全变了）；
 *   B. 存在 DONE（或状态缺失）的 14/15 非系统步，却一条正文都没解出来（载荷可解但已知正文字段
 *      全空——正文迁到别的字段号的典型格式漂移）。
 * 一份只有工具调用、或所有正文步都还在生成中的会话不抛，返回 0 条 turn。
 * sessionId = 文件名去 .db。
 * @throws E_INVALID_ARG（file 缺失）/ E_TRANSCRIPT_UNAVAILABLE（文件不存在 / 不是可用 SQLite 库 /
 *   node:sqlite 不可用）/ E_AGY_FORMAT_UNSUPPORTED（缺 steps 表或 step_payload 列、查询失败、
 *   全步未被识别、已知正文步零正文、status 或来源枚举取值越界）
 */
export function readAgyConversation({ file } = {}) {
  if (typeof file !== 'string' || file === '') throw coded('E_INVALID_ARG', 'readAgyConversation: file 必填');
  if (!existsSync(file)) throw coded('E_TRANSCRIPT_UNAVAILABLE', `agy 会话库不存在: ${file}`);
  const db = openAgyDbOrThrow(file);
  let turns = [], events = 0, badPayloads = 0, incompleteSteps = 0, systemSteps = 0, knownBodySteps = 0;
  const skippedSteps = {};
  const unknownTypes = new Set();
  try {
    let cols = null;
    try {
      cols = db.prepare("SELECT name FROM pragma_table_info('steps')").all().map((r) => String(r.name));
    } catch { /* steps 表不存在 → cols null */ }
    if (!cols || !cols.includes('step_payload')) throw agyErr(`steps 表或 step_payload 列不存在: ${file}`);
    let rows;
    try {
      rows = db.prepare('SELECT idx, step_type, status, step_payload FROM steps ORDER BY idx ASC').all();
    } catch (e) {
      throw agyErr(`steps 查询失败（列可能与已知布局不符）: ${file}（${e?.message ?? e}）`);
    }
    events = rows.length;
    for (const row of rows) {
      const stepTypeNum = Number(row.step_type);
      let parsed;
      try {
        parsed = agyParseStep({ stepType: stepTypeNum, payload: row.step_payload, status: row.status, idx: row.idx });
      } catch (e) {
        // B10 m5a：枚举越界是整份格式漂移，fail-loud 透传（不计 badPayloads、不静默吞掉）；
        // 单条载荷解不开才计 badPayloads 并跳过。
        if (e && e.enumDrift === true) throw e;
        badPayloads++;
        continue;
      }
      if (parsed.kind === 'turn') {
        turns.push(parsed.turn);
        knownBodySteps++;
      } else if (parsed.kind === 'unknown') {
        const key = String(stepTypeNum);
        skippedSteps[key] = (skippedSteps[key] ?? 0) + 1;
        unknownTypes.add(stepTypeNum);
      } else if (parsed.kind === 'incomplete') {
        incompleteSteps++;
      } else if (parsed.kind === 'system') {
        systemSteps++;
      } else if (parsed.kind === 'empty') {
        knownBodySteps++; // DONE 的已知正文步但零正文 → 参与 fail-loud 条件 B
      }
    }
  } finally {
    db.close();
  }
  const identified = Object.keys(skippedSteps).length > 0 || incompleteSteps > 0 || systemSteps > 0;
  if (events > 0 && turns.length === 0 && (!identified || knownBodySteps > 0)) {
    throw agyErr(`会话库有 ${events} 步但没有任何一条正文被解出（格式可能已变化）: ${file}`);
  }
  return {
    turns,
    events,
    skippedSteps,
    badPayloads,
    incompleteSteps,
    systemSteps,
    unknownTypes: [...unknownTypes].sort((a, b) => a - b),
    file,
    sessionId: path.basename(file).replace(/\.db$/, ''),
  };
}

/** agy 会话 id 的合法形态：uuid（conversation 文件即 <uuid>.db）。路径分隔符 / '..' / 非 uuid
 * 一律拒绝——调用方不得经 path.join 让非法 id 越出 conversationsRoot。 */
const AGY_CONVERSATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function validAgyConversationId(id) {
  return typeof id === 'string' && id !== ''
    && id !== '..' && !/[\\/]/.test(id) && AGY_CONVERSATION_ID_RE.test(id);
}

/** 按 sessionId 找 agy 会话库：<root>/<sessionId>.db 存在则返回，否则 null；非法 id（路径分隔符、
 * '..'、非 uuid 形态）→ null（防越出根，fail-closed）。 */
export function findAgyConversationById(conversationsRoot, sessionId) {
  if (typeof conversationsRoot !== 'string' || conversationsRoot === '') return null;
  if (!validAgyConversationId(sessionId)) return null;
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

// agy 记的是 $PWD，服务器拿到的可能是 realpath（例如 macOS /tmp 和 /private/tmp）。
// 同一工作区可有数百行，一次扫描只解析一次每个路径；失效路径仍按原文匹配。
function agyRealpath(p, cache) {
  if (!cache.has(p)) {
    let r = p;
    try { r = realpathSync(p); } catch { /* 保持原样 */ }
    cache.set(p, r);
  }
  return cache.get(p);
}

function agyPathHits(decodedUri, wantUri, cache) {
  if (decodedUri === wantUri || decodedUri.startsWith(`${wantUri}/`)) return true;
  // 只对 file:///绝对路径 做：`file://sub` 这种带 netloc 的形态去掉 scheme 后是相对路径，会被按进程 cwd 解析
  if (!decodedUri.startsWith('file:///') || !wantUri.startsWith('file:///')) return false;
  // 去掉 scheme `file://`（7 个字符）——保留紧随其后的那个斜杠，路径才是绝对的
  const a = agyRealpath(decodedUri.slice('file://'.length), cache);
  const b = agyRealpath(wantUri.slice('file://'.length), cache);
  return a === b || a.startsWith(`${b}/`);
}

// 先切分再解码，避免 %20 被当成分隔符。工作区可为 JSON 数组，也可为逗号或空格分隔的 URI。
function agyUrisMatch(raw, want, cache) {
  const s = String(raw ?? '');
  if (s === '') return false;
  let uris = null;
  try {
    const parsed = JSON.parse(s);
    if (Array.isArray(parsed)) uris = parsed;
  } catch { /* 非法 JSON → 走切分分支 */ }
  if (uris === null) uris = s.split(/[,\s]+/).filter((u) => u !== '');
  // want 的「宿主编码形态」候选：encodeURI 刻意不编码 # 等保留分隔符（encodeURI('#') === '#'），
  // 而宿主写 URI 时把它们编成 %23（decodeURI 不会还原 %23）——所以除 encodeURI 形态外，再把 '#'
  // 补编成 %23 生成第二个候选（只补 #，不整串 encodeURIComponent：路径分隔符 / 在宿主写出的
  // URI 里保持字面量，整串编码反而匹配不上）。任务书原文写的是 raw === encodeURI(want)，按
  // encodeURI 的实际语义改为这组候选（见实现笔记）。
  const wantRaw = String(want);
  const enc1 = encodeURI(wantRaw);
  const enc2 = enc1.replace(/#/g, '%23');
  const encodedVariants = enc2 === enc1 ? [enc1] : [enc1, enc2];
  const matchesEncoded = (u) => encodedVariants.some((v) => u === v || u.startsWith(`${v}/`));
  return uris.some((u) => {
    if (typeof u !== 'string') return false;
    let decoded = u;
    try { decoded = decodeURI(u); } catch { /* 编码坏就用原文 */ }
    return agyPathHits(decoded, wantRaw, cache) || matchesEncoded(u);
  });
}

// 宿主写入 WAL 期间主库可能数小时不动，空 WAL 则不代表有新内容。
export function agyActivityTime(file) {
  const { mtimeMs } = statSync(file);
  try {
    const wal = statSync(file + '-wal');
    if (wal.size > 0) return Math.max(mtimeMs, wal.mtimeMs);
  } catch { /* 已 checkpoint */ }
  return mtimeMs;
}

// 发现时只读用户步，避免为排除子代理而加载大量工具输出。
export function hasAgyUserTurn(file) {
  const { db } = openAgyDbReadOnly(file);
  if (!db) return false;
  try {
    const rows = db.prepare('SELECT status, step_payload FROM steps WHERE step_type = 14').iterate();
    for (const row of rows) {
      if (agyStepToTurn({ stepType: 14, status: row.status, payload: row.step_payload })) return true;
    }
    return false;
  } catch { return false; } finally { db.close(); }
}

export function agyWorkspaceFiles({ conversationsRoot, summariesDb, cwd, from = -Infinity, to = Infinity }) {
  if (!existsSync(summariesDb)) return [];
  const opened = openAgyDbReadOnly(summariesDb);
  if (!opened.db) return [];
  const db = opened.db;
  let rows = [];
  try {
    const cols = db.prepare("SELECT name FROM pragma_table_info('conversation_summaries')")
      .all().map((r) => String(r.name));
    if (!cols.includes('workspace_uris') || !cols.includes('last_modified_time')) return [];
    rows = db.prepare('SELECT conversation_id, last_modified_time, workspace_uris FROM conversation_summaries').all();
  } catch {
    return [];
  } finally {
    db.close();
  }
  const want = 'file://' + cwd;
  const cache = new Map();
  const files = [];
  for (const row of rows) {
    const id = String(row.conversation_id ?? '');
    if (!validAgyConversationId(id)) continue;
    const t = agyTimeToMs(row.last_modified_time);
    if (!(t >= from && t <= to) || !agyUrisMatch(row.workspace_uris, want, cache)) continue;
    files.push({ t, f: path.join(conversationsRoot, id + '.db') });
  }
  return files;
}

/**
 * 找某个 cwd 最近活跃的 agy 会话（兜底）：只读打开 summariesDb 遍历 conversation_summaries。
 * 过滤条件（按序）：conversation_id 是合法 uuid 形态（复用 findAgyConversationById 的校验，
 * 不得经 path.join 越出 conversationsRoot）→ last_modified_time 在窗口 [now - lookbackDays,
 * now + 1h] 之内（上界把 9999 年之类的异常行挡在窗外，不得恒被选中）→ workspace_uris 任一
 * URI 命中 file://<cwd>（或其子路径）。按时间降序取第一个 .db 存在且非空（0 字节不选）的会话路径；
 * 元库 / 表不存在 → null。
 */
export function findLatestAgyConversation({ conversationsRoot, summariesDb, cwd, lookbackDays = 2, now = Date.now() } = {}) {
  if (!conversationsRoot || !summariesDb || !cwd) {
    throw coded('E_INVALID_ARG', 'findLatestAgyConversation: conversationsRoot/summariesDb/cwd 必填');
  }
  const scored = agyWorkspaceFiles({ conversationsRoot, summariesDb, cwd,
    from: now - Math.max(1, lookbackDays) * 86_400_000, to: now + 3_600_000 });
  scored.sort((a, b) => b.t - a.t);
  for (const c of scored) {
    try {
      const st = statSync(c.f);
      if (st.isFile() && st.size > 0) return c.f;
    } catch { /* stat 失败按不可用，看下一个 */ }
  }
  return null;
}

/** agy 会话库根（~/.gemini/antigravity-cli/conversations）。 */
export function agyConversationsRoot() {
  return path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversations');
}

/** agy 元数据库（~/.gemini/antigravity-cli/conversation_summaries.db）。 */
export function agySummariesDb() {
  return path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversation_summaries.db');
}
