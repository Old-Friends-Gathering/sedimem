// session/transcript.js — 会话转录读取与压缩（W4 / B0）
// 读取 DSH（session.v4.jsonl.zstd，多帧 zstd）与 Codex（rollout-*.jsonl）两类会话记录，
// 抽成统一的 {role, text, ts} turns；compactTranscript 超限时保留头尾、省略中间。
// 零依赖（只用 node 内置）；坏行/坏帧跳过并计数，不抛栈。
//
// B0 修复的三处真实数据不匹配（2026-11 实测）：
//   1. DSH 目录 slug 两侧各有一个 `--`（`--Users-yeager-work-yeager-ldywoker--`）；
//   2. 一个文件内含多帧 zstd（当前会话实测 17k+ 帧），必须按 magic 切帧逐帧解；
//   3. 事件 schema 是 `{type:"user/message", time, data:{content:[{type:"text",text}]}}`
//      （assistant 文本在 `data.message.content`），不是旧的 `user_message` 形状。

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as zlib from 'node:zlib';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function err(code, msg) {
  const e = new Error(msg);
  e.code = code;
  return e;
}

/** 跳过的事件类型：这些不是对话 turn（工具调用/审批/沙箱/状态机事件） */
const SKIP_TYPES = new Set(['turn/start', 'turn/end', 'session']);
const SKIP_PREFIXES = [
  'permission/', 'sandbox/', 'approval/', 'model/',
  'agent/inbox/', 'tool/',
];

function isSkippedType(type) {
  if (SKIP_TYPES.has(type)) return true;
  return SKIP_PREFIXES.some((p) => type.startsWith(p));
}

/**
 * cwd → DSH 会话目录名：非 [A-Za-z0-9._-] 折成 '-'，去掉首尾多余的 '-',
 * 再在两侧各加一个 '--'（与 DSH 实际目录命名一致）。
 * 例：绝对路径 `<root>/work/my-project` 折成 `--<root>-work-my-project--`（首尾各加一个 --）
 * @param {string} cwd
 * @returns {string}
 */
export function cwdToSessionSlug(cwd) {
  if (typeof cwd !== 'string' || cwd === '') {
    throw err('E_INVALID_ARG', 'cwdToSessionSlug: cwd 必须是非空字符串');
  }
  const core = cwd.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return `--${core}--`;
}

/** 宽松匹配用：去掉所有非字母数字字符并小写（同时抹掉 '-' 与路径分隔符） */
function normalizeForMatch(s) {
  return String(s).replace(/[^A-Za-z0-9]/g, '').toLowerCase();
}

/** 时间统一成 ISO 字符串（rec.time 毫秒数）或保留原字符串；取不到返回 undefined */
function normalizeTs(rec) {
  if (typeof rec.time === 'number' && Number.isFinite(rec.time)) {
    return new Date(rec.time).toISOString();
  }
  if (typeof rec.time === 'string' && rec.time !== '') return rec.time;
  for (const key of ['ts', 'timestamp']) {
    const v = rec[key];
    if (typeof v === 'string' && v !== '') return v;
    if (typeof v === 'number' && Number.isFinite(v)) return new Date(v).toISOString();
  }
  return undefined;
}

/**
 * 从 content（字符串或块数组）里抽文本：只取 `type:'text'` 的块，join('\n')。
 * 不是 DSH 的 text 块（reasoning / tool-call / image …）一律忽略。
 */
function textFromContent(content) {
  if (typeof content === 'string') return content === '' ? null : content;
  if (!Array.isArray(content)) return null;
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.length > 0 ? parts.join('\n') : null;
}

/**
 * 从一条记录里尽力抽 {role, text, ts}；抽不出有效文本返回 null。
 * 新 DSH schema 优先，旧形状（user_message / payload.role）最后兜底。
 */
function recordToTurn(rec) {
  if (!rec || typeof rec !== 'object') return null;
  const type = typeof rec.type === 'string' ? rec.type : '';
  if (type !== '' && isSkippedType(type)) return null;
  const ts = normalizeTs(rec);
  const data = rec.data && typeof rec.data === 'object' ? rec.data : null;

  // 形状 1（DSH v4 真实 schema）：
  //   user/message      → data.content[{type:'text',text}]
  //   assistant/message → data.content 或 data.message.content（真实数据用后者）
  //   agent/message     → 同 assistant 形状（存在时）
  if (type === 'user/message' || type === 'assistant/message' || type === 'agent/message') {
    const role = type === 'user/message' ? 'user' : 'assistant';
    const candidates = [
      data && data.content,
      data && data.message && data.message.content,
      data && data.text,
      data && data.message && data.message.text,
      rec.content,
      rec.message,
    ];
    for (const c of candidates) {
      const text = typeof c === 'string'
        ? (c === '' ? null : c)
        : textFromContent(c);
      if (text) return { role, text, ts };
    }
  }

  // 形状 2（旧 schema）：user_message / assistant_message（message 或 content 字符串）
  if (type === 'user_message' || type === 'assistant_message') {
    const text = typeof rec.message === 'string' ? rec.message
      : (typeof rec.content === 'string' ? rec.content : null);
    if (text) return { role: type === 'user_message' ? 'user' : 'assistant', text, ts };
  }

  // 形状 3（旧 schema 兜底）：response_item / message（payload 或自身携带 role + content）
  const body = rec.payload && typeof rec.payload === 'object' ? rec.payload : rec;
  const role = body.role === 'user' || body.role === 'assistant' ? body.role : null;
  if (role) {
    const c = body.content;
    let text = null;
    if (typeof c === 'string') text = c;
    else if (Array.isArray(c)) {
      // 旧形状不限块类型：取各块的 text / content 字段拼起来
      const parts = c.map((b) => (b && typeof b === 'object'
        && typeof (b.text ?? b.content) === 'string') ? (b.text ?? b.content) : null)
        .filter((s) => s !== null);
      if (parts.length > 0) text = parts.join('\n');
    }
    if (text) return { role, text, ts };
  }
  return null;
}

/**
 * 逐行解析 JSONL 文本，坏行跳过并计数。
 * @param {string} raw
 * @returns {{records: object[], badLines: number}}
 */
export function parseJsonl(raw) {
  const records = [];
  let badLines = 0;
  for (const line of String(raw).split('\n')) {
    const t = line.trim();
    if (t === '') continue;
    try {
      const rec = JSON.parse(t);
      if (rec && typeof rec === 'object') records.push(rec);
      else badLines++;
    } catch {
      badLines++;
    }
  }
  return { records, badLines };
}

/** zstd 帧 magic：0x28 0xB5 0x2F 0xFD */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/** 找出 buffer 里所有帧 magic 的起始偏移（Buffer.indexOf 是原生实现，比逐字节快） */
function findFrameStarts(buf) {
  const starts = [];
  let at = buf.indexOf(ZSTD_MAGIC, 0);
  while (at !== -1) {
    starts.push(at);
    at = buf.indexOf(ZSTD_MAGIC, at + 4);
  }
  return starts;
}

/**
 * 多帧 zstd → 完整 UTF-8 文本：按 magic 切帧、逐帧解压、数组 push 后 join。
 * 压缩载荷里偶然出现 magic 时先按下一个 magic 切会解压失败；此时把结束点扩到
 * 更后面的 magic 重试，避免把一帧误切成两帧而丢数据。
 * @param {Buffer} buf
 * @returns {{text: string, frames: number, badFrames: number, bytes: number}}
 */
function decompressZstdFrames(buf) {
  let starts = findFrameStarts(buf);
  if (starts.length === 0) starts = [0]; // 没有 magic（旧格式/异常）：整块当一帧试一次
  const chunks = [];
  let frames = 0;
  let badFrames = 0;
  let bytes = 0;
  let i = 0;
  while (i < starts.length) {
    frames++;
    let ok = false;
    // 结束点从「下一个 magic」开始尝试；失败就吞掉后续 magic 继续扩（应对误切）
    for (let j = i + 1; j <= starts.length; j++) {
      const end = j < starts.length ? starts[j] : buf.length;
      try {
        const out = zlib.zstdDecompressSync(buf.subarray(starts[i], end));
        bytes += out.length;
        chunks.push(out.toString('utf8'));
        ok = true;
        i = j;
        break;
      } catch {
        // 该切分不是完整帧，继续尝试更长的切分
      }
    }
    if (!ok) { badFrames++; i++; }
  }
  return { text: chunks.join(''), frames, badFrames, bytes };
}

/**
 * 在 sessionsRoot 下线性扫目录做宽松兜底：目录名归一化后以 cwd 归一化名结尾（或包含）即候选。
 * @returns {string|null} 命中的目录名
 */
function findLooseSessionDir(sessionsRoot, cwd) {
  let entries;
  try {
    entries = readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return null;
  }
  const cwdKey = normalizeForMatch(cwd);
  if (cwdKey === '') return null;
  let best = null;
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const key = normalizeForMatch(ent.name);
    if (key === '') continue;
    if (key === cwdKey) return ent.name; // 归一化后完全一致，最优
    if (key.endsWith(cwdKey) || key.includes(cwdKey)) {
      if (!best || key.length > best.key.length) best = { name: ent.name, key };
    }
  }
  return best ? best.name : null;
}


/** 在 sessionsRoot 的任意 slug 目录下按 sessionId 找转录（cwd 无关）。 */
function findTranscriptById(sessionsRoot, sessionId, fileName) {
  let dirs;
  try { dirs = readdirSync(sessionsRoot, { withFileTypes: true }); } catch { return null; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const f = path.join(sessionsRoot, d.name, sessionId, fileName);
    if (existsSync(f)) return f;
  }
  return null;
}

/**
 * 读 DSH 会话转录：<sessionsRoot>/<cwd-slug>/<sessionId>/session.v4.jsonl.zstd。
 * 先按 cwdToSessionSlug 精确找；找不到再在 sessionsRoot 里线性扫目录做宽松兜底。
 * 多帧 zstd：按 magic 切帧、逐帧解压、拼接；坏帧跳过并计数。
 * @param {{sessionsRoot: string, cwd: string, sessionId: string}} args
 * @returns {{turns: Array<{role: string, text: string, ts?: string}>,
 *            frames: number, badFrames: number, bytes: number, events: number}}
 *   frames=帧候选数，badFrames=解压失败的帧数，bytes=解压后 UTF-8 字节数，
 *   events=解析出的 JSONL 事件条数。
 */
export function readDshTranscript({ sessionsRoot, cwd, sessionId }) {
  if (typeof zlib.zstdDecompressSync !== 'function') {
    throw err('E_TRANSCRIPT_UNAVAILABLE',
      '当前 Node 版本的 node:zlib 不提供 zstdDecompressSync，无法解压 DSH 转录（需 Node >= 22.15）');
  }
  if (!sessionsRoot || !cwd) {
    throw err('E_INVALID_ARG', 'readDshTranscript: sessionsRoot/cwd 必填');
  }
  const fileName = 'session.v4.jsonl.zstd';
  const tried = [];
  // 1) 精确 slug 目录；2) 宽松兜底目录；3) 都没有则给可诊断错误
  let baseDir = path.join(sessionsRoot, cwdToSessionSlug(cwd));
  if (!existsSync(baseDir)) {
    const looseDir = findLooseSessionDir(sessionsRoot, cwd);
    if (looseDir) baseDir = path.join(sessionsRoot, looseDir);
  }
  tried.push(baseDir);
  let resolvedId = sessionId ? String(sessionId) : null;
  if (!resolvedId) {
    // 省略 sessionId：取该 cwd 下最新的会话（按转录文件 mtime 降序）
    const cands = existsSync(baseDir)
      ? readdirSync(baseDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => {
          const f = path.join(baseDir, d.name, fileName);
          let mtime = 0;
          try { mtime = statSync(f).mtimeMs; } catch { /* 没有转录就跳过 */ }
          return { id: d.name, mtime };
        })
        .filter((c) => c.mtime > 0)
        .sort((a, b) => b.mtime - a.mtime)
      : [];
    if (cands.length === 0) {
      throw err('E_TRANSCRIPT_UNAVAILABLE', `DSH 会话目录里没有 ${fileName}: ${baseDir}`);
    }
    resolvedId = cands[0].id;
  }
  let file = path.join(baseDir, resolvedId, fileName);
  if (!existsSync(file)) {
    // 指定了 sessionId 时，cwd 可能和宿主进程不一致（MCP watcher 的 cwd 是包目录）。
    // 在 sessionsRoot 下按 id 找一遍，不能让 cwd 决定能否自动捕获。
    const found = findTranscriptById(sessionsRoot, resolvedId, fileName);
    if (found) file = found;
  }
  if (!existsSync(file)) {
    throw err('E_TRANSCRIPT_UNAVAILABLE',
      `DSH 转录不存在（已尝试 ${tried.join(' ; ')} 下的 ${resolvedId}/${fileName}）`);
  }
  const { text, frames, badFrames, bytes } = decompressZstdFrames(readFileSync(file));
  const { records } = parseJsonl(text);
  const { turns } = toTurns(records);
  return { turns, frames, badFrames, bytes, events: records.length, sessionId: resolvedId, file };
}

/**
 * 读 Codex 会话 rollout：~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl。
 * @param {{sessionsRoot: string, date?: string, file?: string}} args
 *   date 形如 'YYYY-MM-DD'（省略 file 时按日期定位目录，取目录里第一个 rollout-*.jsonl）
 * @returns {{records: object[], badLines: number, file: string}}
 */

/**
 * 读 Codex 会话并转成统一 turns。
 * 优先 file；否则按 sessionId 在 sessionsRoot 下找 rollout-*<id>*.jsonl。
 * @param {{sessionsRoot: string, file?: string, sessionId?: string}} args
 * @returns {{turns: Array<{role: string, text: string, ts?: string}>, events: number, file: string, sessionId: string}}
 */
export function readCodexSession({ sessionsRoot, file, sessionId } = {}) {
  if (!sessionsRoot) throw err('E_INVALID_ARG', 'readCodexSession: sessionsRoot 必填');
  let target = file;
  if (!target && sessionId) {
    target = findCodexRolloutById(sessionsRoot, sessionId);
  }
  if (!target) throw err('E_INVALID_ARG', 'readCodexSession: 需要 file 或 sessionId');
  if (!existsSync(target)) throw err('E_TRANSCRIPT_UNAVAILABLE', `Codex rollout 不存在: ${target}`);
  const { records, badLines } = parseJsonl(readFileSync(target, 'utf8'));
  const { turns } = toTurns(records);
  const meta = records.find((r) => r && r.type === 'session_meta')?.payload ?? {};
  return {
    turns,
    events: records.length,
    badLines,
    file: target,
    sessionId: String(meta.session_id ?? meta.id ?? sessionId ?? path.basename(target)),
  };
}

/** 在 sessionsRoot 下按 sessionId 精确找 rollout 文件（文件名自带 id）。 */
export function findCodexRolloutById(sessionsRoot, sessionId) {
  if (!sessionId) return null;
  const needle = String(sessionId);
  const years = safeDirs(sessionsRoot).filter((n) => /^\d{4}$/.test(n)).sort().reverse();
  for (const y of years) {
    for (const m of safeDirs(path.join(sessionsRoot, y)).sort().reverse()) {
      for (const d of safeDirs(path.join(sessionsRoot, y, m)).sort().reverse()) {
        for (const n of safeDirFiles(path.join(sessionsRoot, y, m, d))) {
          if (n.startsWith('rollout-') && n.endsWith('.jsonl') && n.includes(needle)) {
            return path.join(sessionsRoot, y, m, d, n);
          }
        }
      }
    }
  }
  return null;
}

/**
 * 找某个 cwd 最近活跃的 Codex rollout（自动捕获用：Codex 没有 DSH_SESSION_ID）。
 * 只扫最近 lookbackDays 天；按 mtime 降序，读首条 session_meta 的 cwd 匹配。
 */
export function findLatestCodexRollout({ sessionsRoot, cwd, lookbackDays = 2, now = Date.now() } = {}) {
  if (!sessionsRoot || !cwd) throw err('E_INVALID_ARG', 'findLatestCodexRollout: sessionsRoot/cwd 必填');
  const want = path.resolve(cwd);
  const seen = [];
  for (let i = 0; i < Math.max(1, lookbackDays); i += 1) {
    const t = new Date(now - i * 86_400_000);
    const dir = path.join(sessionsRoot, String(t.getFullYear()), String(t.getMonth() + 1).padStart(2, '0'), String(t.getDate()).padStart(2, '0'));
    for (const n of safeDirFiles(dir)) {
      if (n.startsWith('rollout-') && n.endsWith('.jsonl')) seen.push(path.join(dir, n));
    }
  }
  const scored = seen.map((f) => { let mtime = 0; try { mtime = statSync(f).mtimeMs; } catch {} return { f, mtime }; })
    .sort((a, b) => b.mtime - a.mtime);
  for (const { f } of scored) {
    const meta = readFirstCodexMeta(f);
    if (meta && meta.cwd && path.resolve(meta.cwd) === want) return f;
  }
  return null;
}

function safeDirs(p) {
  try { return readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return []; }
}
function safeDirFiles(p) {
  try { return readdirSync(p, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name); } catch { return []; }
}
function readFirstCodexMeta(file) {
  try {
    const text = readFileSync(file, 'utf8');
    const first = text.split('\n', 1)[0];
    const rec = JSON.parse(first);
    return rec?.payload && typeof rec.payload === 'object' ? rec.payload : null;
  } catch { return null; }
}

export function readCodexRollout({ sessionsRoot, date, file }) {
  if (!sessionsRoot) throw err('E_INVALID_ARG', 'readCodexRollout: sessionsRoot 必填');
  let target = file;
  if (!target) {
    const m = typeof date === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
    if (!m) throw err('E_INVALID_ARG', 'readCodexRollout: 需要 file 或形如 YYYY-MM-DD 的 date');
    const dir = path.join(sessionsRoot, m[1], m[2], m[3]);
    if (!existsSync(dir)) throw err('E_TRANSCRIPT_UNAVAILABLE', `Codex rollout 目录不存在: ${dir}`);
    const names = readdirSync(dir).filter((n) => n.startsWith('rollout-') && n.endsWith('.jsonl')).sort();
    if (names.length === 0) throw err('E_TRANSCRIPT_UNAVAILABLE', `目录里没有 rollout-*.jsonl: ${dir}`);
    target = path.join(dir, names[0]);
  }
  if (!existsSync(target)) throw err('E_TRANSCRIPT_UNAVAILABLE', `Codex rollout 不存在: ${target}`);
  const { records, badLines } = parseJsonl(readFileSync(target, 'utf8'));
  return { records, badLines, file: target };
}

/**
 * 从记录集合抽统一 turns：{role, text, ts}；抽不出文本的记录跳过。
 * 有 seq 的按 seq 升序（稳定排序）；没有 seq 的保持原相对顺序。
 * @param {object[]} records
 * @returns {{turns: Array<{role: string, text: string, ts?: string}>}}
 */
export function toTurns(records) {
  const entries = [];
  for (const rec of Array.isArray(records) ? records : []) {
    const turn = recordToTurn(rec);
    if (!turn) continue;
    const seq = rec && typeof rec.seq === 'number' && Number.isFinite(rec.seq) ? rec.seq : null;
    entries.push({ turn, seq, idx: entries.length });
  }
  if (entries.some((e) => e.seq !== null)) {
    entries.sort((a, b) => {
      if (a.seq !== null && b.seq !== null) return a.seq - b.seq;
      return a.idx - b.idx; // 缺 seq 的按原始顺序参与
    });
  }
  return { turns: entries.map((e) => e.turn) };
}

/**
 * 压缩 turns 成一段文本：超 maxChars 时保留头 N 行 + 中间省略说明 + 尾 M 行。
 * @param {Array<{role: string, text: string, ts?: string}>} turns
 * @param {{maxChars?: number}} [opts] maxChars 缺省 12000
 * @returns {string}
 */
export function compactTranscript(turns, { maxChars = 12000 } = {}) {
  const list = Array.isArray(turns) ? turns : [];
  const render = (t) => `[${t.role}${t.ts ? ` ${t.ts}` : ''}] ${String(t.text).replace(/\s+/g, ' ').trim()}`;
  const lines = list.map(render);
  let out = lines.join('\n');
  if (out.length <= maxChars) return out;
  // 头 1/3 + 尾 1/3 预算，逐行装填直到逼近上限
  const budget = Math.max(200, maxChars - 200); // 留给省略说明
  const half = Math.floor(budget / 2);
  const head = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length + 1 > half || head.length >= lines.length) break;
    head.push(line);
    used += line.length + 1;
  }
  const tail = [];
  used = 0;
  for (let i = lines.length - 1; i > head.length; i--) {
    const line = lines[i];
    if (used + line.length + 1 > half) break;
    tail.unshift(line);
    used += line.length + 1;
  }
  const omitted = lines.length - head.length - tail.length;
  return [
    ...head,
    `……（中间省略 ${omitted} 行，原始共 ${lines.length} 行）……`,
    ...tail,
  ].join('\n');
}

// ===== Claude Code 会话转录（v1.4.4）=====
// 转录是 JSONL：~/.claude/projects/<cwd-slug>/<session-uuid>.jsonl，每行一个 JSON 对象。
// 只取文本：content 为字符串时整体当文本；为数组时只拼 type:'text' 块（\n 连接）。
// 没有任何文本块的消息不成 turn（含只有 tool_result 的 user 消息，与 DSH 跳过 tool/ 同口径）；
// isSidechain（子 agent）/ isMeta（元消息）/ 非 user|assistant 类型一律跳过。不解析 tool_result 正文。

/**
 * cwd → Claude Code projects 目录名（slug）：把每个非 [A-Za-z0-9] 字符替换成 '-'，
 * 不做折叠、不去首尾（与 DSH 的 cwdToSessionSlug 折叠规则不同，勿混用）。
 * 例：/tmp/demo-project → -tmp-demo-project（开头的 / 也变成 -）。
 * @param {string} cwd
 * @returns {string}
 */
export function cwdToClaudeSlug(cwd) {
  if (typeof cwd !== 'string' || cwd === '') {
    throw err('E_INVALID_ARG', 'cwdToClaudeSlug: cwd 必须是非空字符串');
  }
  // 逐字符替换、不折叠（`a//b` → `a--b`）；与 DSH slug 的 `+` 折叠写法刻意不同
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

/**
 * Claude Code 单条 JSONL 记录 → {role, text, ts}；抽不出有效文本返回 null。
 * ts 取 rec.timestamp（ISO 字符串），缺失则 undefined。
 * @param {object} rec
 * @returns {{role: string, text: string, ts?: string}|null}
 */
export function claudeRecordToTurn(rec) {
  if (!rec || typeof rec !== 'object') return null;
  if (rec.isSidechain === true || rec.isMeta === true) return null;
  if (rec.type !== 'user' && rec.type !== 'assistant') return null;
  const msg = rec.message && typeof rec.message === 'object' ? rec.message : null;
  const role = msg && (msg.role === 'user' || msg.role === 'assistant')
    ? msg.role
    : rec.type; // type:'user'|'assistant' 已在上方过滤，message.role 缺失时以 type 兜底
  const content = msg ? msg.content : undefined;
  let text = null;
  if (typeof content === 'string') {
    text = content === '' ? null : content;
  } else if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text);
      }
    }
    if (parts.length > 0) text = parts.join('\n');
  }
  if (!text) return null;
  const ts = typeof rec.timestamp === 'string' && rec.timestamp !== '' ? rec.timestamp : undefined;
  return { role, text, ts };
}

/**
 * 按 sessionId 找 Claude Code 转录（cwd 无关）：先找 <projectsRoot>/<sessionId>.jsonl，
 * 不存在时遍历 projectsRoot 下的目录找 <dir>/<sessionId>.jsonl；找不到返回 null。
 * sessionId 带路径分隔符时直接返回 null（防止越出 projectsRoot，fail-closed）。
 * @param {string} projectsRoot
 * @param {string} sessionId
 * @returns {string|null}
 */
export function findClaudeTranscriptById(projectsRoot, sessionId) {
  if (typeof projectsRoot !== 'string' || projectsRoot === '') return null;
  if (typeof sessionId !== 'string' || sessionId === '' || /[\\/]/.test(sessionId) || sessionId === '..') {
    return null;
  }
  const fileName = `${sessionId}.jsonl`;
  const direct = path.join(projectsRoot, fileName);
  if (existsSync(direct)) return direct;
  for (const d of safeDirs(projectsRoot)) {
    const f = path.join(projectsRoot, d, fileName);
    if (existsSync(f)) return f;
  }
  return null;
}

/**
 * 找某个 cwd 最近活跃的 Claude Code 转录（自动捕获兜底用）：在 <projectsRoot>/<slug>/ 下
 * 按 mtime 降序取第一个 mtime 在回看窗口内（>= now - lookbackDays）的 .jsonl；
 * 目录不存在 / 窗口内没有文件返回 null。
 * 只设回看下界、不设「未来」上界：statSync().mtimeMs 是亚毫秒精度，刚写完的文件
 * mtime 常比 Date.now() 大零点几毫秒，设上界会把热转录误判成窗口外。
 */
export function findLatestClaudeTranscript({ projectsRoot, cwd, lookbackDays = 2, now = Date.now() } = {}) {
  if (!projectsRoot || !cwd) throw err('E_INVALID_ARG', 'findLatestClaudeTranscript: projectsRoot/cwd 必填');
  const dir = path.join(projectsRoot, cwdToClaudeSlug(cwd));
  const windowStart = now - Math.max(1, lookbackDays) * 86_400_000;
  const scored = safeDirFiles(dir)
    .filter((n) => n.endsWith('.jsonl'))
    .map((n) => {
      const f = path.join(dir, n);
      let mtime = 0;
      try { mtime = statSync(f).mtimeMs; } catch { /* 文件恰好消失/不可 stat 就跳过 */ }
      return { f, mtime };
    })
    .filter((c) => c.mtime >= windowStart)
    .sort((a, b) => b.mtime - a.mtime);
  return scored.length > 0 ? scored[0].f : null;
}

/**
 * 读 Claude Code 会话并转成统一 turns。定位优先级：file → sessionId（findClaudeTranscriptById）
 * → cwd（findLatestClaudeTranscript 取最新）。逐条 claudeRecordToTurn，保持原顺序。
 * @param {{projectsRoot: string, file?: string, sessionId?: string, cwd?: string}} args
 * @returns {{turns: Array<{role: string, text: string, ts?: string}>, events: number,
 *            badLines: number, file: string, sessionId: string}}
 * @throws E_INVALID_ARG（projectsRoot 缺失）/ E_TRANSCRIPT_UNAVAILABLE（定位不到转录文件）
 */
export function readClaudeSession({ projectsRoot, file, sessionId, cwd } = {}) {
  if (!projectsRoot) throw err('E_INVALID_ARG', 'readClaudeSession: projectsRoot 必填');
  let target = file;
  if (!target && sessionId) {
    target = findClaudeTranscriptById(projectsRoot, sessionId);
  }
  if (!target && cwd) {
    target = findLatestClaudeTranscript({ projectsRoot, cwd });
  }
  if (!target) {
    // 有 file/sessionId/cwd 之一才谈得上「文件不存在」；三个定位手段都没有是调用方传参错误
    if (!file && !sessionId && !cwd) {
      throw err('E_INVALID_ARG', 'readClaudeSession: 需要 file/sessionId/cwd 之一');
    }
    throw err('E_TRANSCRIPT_UNAVAILABLE', `Claude Code 转录不存在（projectsRoot=${projectsRoot}）`);
  }
  if (!existsSync(target)) throw err('E_TRANSCRIPT_UNAVAILABLE', `Claude Code 转录不存在: ${target}`);
  const { records, badLines } = parseJsonl(readFileSync(target, 'utf8'));
  const turns = [];
  for (const rec of records) {
    const turn = claudeRecordToTurn(rec);
    if (turn) turns.push(turn);
  }
  return {
    turns,
    events: records.length,
    badLines,
    file: target,
    sessionId: path.basename(target).replace(/\.jsonl$/, ''),
  };
}

// ===== Antigravity CLI 会话转录（agy / Gemini，v1.4.4）=====
// 每个会话是 SQLite 库 ~/.gemini/antigravity-cli/conversations/<uuid>.db，对话正文在
// steps.step_payload（protobuf）；元数据在 ~/.gemini/antigravity-cli/conversation_summaries.db。
// step_payload 字段路径（agy 1.5.23）：公共 f1=step_type、f5.f1.f1=创建秒、f5.f1.f2=纳秒；
// 14 用户消息 f19.f2（空退 f19.f3.f1）；15 模型回复 f20.f1（空退 f20.f8）；
// 132 工具调用 f4.f1 id / f4.f2 名 / f4.f3 参数 JSON —— 不成 turn，与其它类型一起计入跳过统计。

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

/** summaries 库的 datetime → 毫秒；ISO 直解，SQLite 'YYYY-MM-DD HH:MM:SS' 风格按 UTC 兜底。 */
function agyTimeToMs(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const s = String(v ?? '').trim();
  if (s === '') return NaN;
  let t = Date.parse(s);
  if (Number.isNaN(t)) t = Date.parse(`${s.replace(' ', 'T')}Z`);
  return t;
}

/** workspace_uris 是否命中 file://<cwd> 或其子路径。先按逗号/空白切分再逐个 decodeURI：
 * 编码后的 URI（空格是 %20）内部没有裸空白；反过来先解码会把 URI 里的空格误当分隔符。解码失败用原文。 */
function agyUrisMatch(raw, want) {
  const s = String(raw ?? '');
  if (s === '') return false;
  return s.split(/[,\s]+/).filter((u) => u !== '')
    .some((u) => {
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
