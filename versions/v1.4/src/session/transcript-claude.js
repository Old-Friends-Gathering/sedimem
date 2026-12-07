// session/transcript-claude.js — Claude Code 会话转录读取（v1.4.4，B4 自 transcript.js 拆出，B8 对齐宿主）
// 转录是 JSONL：<配置根>/projects/<cwd-slug>/<session-uuid>.jsonl，每行一个 JSON 对象；
// 配置根 = CLAUDE_CONFIG_DIR（空串视为未设置）?? ~/.claude，再 NFC 规范化（B8，与宿主二进制同口径）。
// 只取文本：content 为字符串时整体当文本；为数组时只拼 type:'text' 块（\n 连接）。
// 没有任何文本块的消息不成 turn（含只有 tool_result 的 user 消息，与 DSH 跳过 tool/ 同口径）；
// isSidechain（子 agent）/ isMeta（元消息）/ isCompactSummary（压缩摘要，B8）/ 非 user|assistant 一律跳过。
// 不解析 tool_result 正文。
//
// 宿主注入的伪用户行过滤（v1.4.4 B4 引入，B8 对齐宿主自身判据）：真实转录里约一半「user 发言」
// 是宿主自己注入的（system-reminder、斜杠命令回显、后台任务通知），不是用户说的话，不进任务账本——
// 仅对 role==='user' 生效、逐块判断（块数组每个 text 块与字符串正文各自处理）：
//   - 以 <system-reminder> 开头且开闭标签成对（个数相等且 ≥1）→ 删掉全部成对片段后保留剩余文本
//     （真实转录里提醒与用户发言常在同一段字符串里）；剩余去首尾空白为空 → 不成 turn；
//   - 其余以小写标签开头（<[a-z][\w-]*[\s>]）或以「[Request interrupted by user…]」开头的 → 不成 turn
//     （宿主常量 C2n 的判据；未闭合的 <system-reminder> 也在此整条丢弃，宿主同样如此）；
//   - 不以标签开头的正文里夹带的成对 reminder 片段仍删（B4 行为保留）。
//   已知局限：用户自己把 <system-reminder>…</system-reminder> 当文字写出来同样会被处理——宿主
//   无法区分，我们对齐宿主。
// assistant 行不过滤。
//
// B8 其它：cwd → slug 先 NFC 再替换；候选转录必须形如 <uuid>.jsonl；mtime 窗口加上界（+1h）；
// slug 目录不存在或 slug>200 时扫描全部子目录按首行 cwd 兜底；显式 sessionId 找不到即抛
// E_TRANSCRIPT_UNAVAILABLE（不再退「同 cwd 最新」）；readClaudeSession 返回 generation
// （首条带 uuid 记录的 uuid，整份无 uuid 取首行 sha256），供后续任务在宿主 compact / rewind
// 改写转录后重新计数。

import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { parseJsonl } from './transcript.js';

function err(code, msg) {
  const e = new Error(msg);
  e.code = code;
  return e;
}

function safeDirs(p) {
  try { return readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return []; }
}
function safeDirFiles(p) {
  try { return readdirSync(p, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name); } catch { return []; }
}

/**
 * Claude Code 配置根目录（B8）：CLAUDE_CONFIG_DIR（空串视为未设置）?? ~/.claude，再 NFC 规范化。
 * 与宿主二进制同口径（Claude Code 2.1.268：`(env ?? join(homedir, '.claude')).normalize('NFC')`）。
 * 项目转录在 <claudeConfigRoot()>/projects/<cwd-slug>/ 下。
 * @returns {string}
 */
export function claudeConfigRoot() {
  const configured = process.env.CLAUDE_CONFIG_DIR;
  return (typeof configured === 'string' && configured !== ''
    ? configured
    : path.join(os.homedir(), '.claude')
  ).normalize('NFC');
}

/** 候选转录文件名：形如 <uuid>.jsonl（<id>.orphaned-*.jsonl 之类不算，B8）。 */
const CLAUDE_SESSION_FILE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/i;
/** cwd slug 超过这个长度时宿主会追加无法复刻的哈希后缀，只能走兜底扫描（B8）。 */
const CLAUDE_LONG_SLUG_LIMIT = 200;
/** mtime 窗口上界余量：刚写完的文件 mtimeMs 常比 Date.now() 大零点几毫秒，+1h 覆盖抖动（B8）。 */
const CLAUDE_MTIME_FUTURE_SLACK_MS = 3_600_000;
/** 长路径兜底读文件头部的字节上限（B8）。 */
const CLAUDE_SCAN_HEAD_BYTES = 64 * 1024;

/**
 * 宿主注入的伪用户行判据（B8，对齐 Claude Code 2.1.268 二进制常量 C2n）：正文去首尾空白后，
 * 以小写标签开头（<tag 后跟空白或 >，标签名 [a-z][\w-]*），或以「[Request interrupted by user…]」
 * 开头，即视为宿主注入、不成 turn。覆盖旧六标签白名单（command-name/command-message/
 * command-args/local-command-stdout/local-command-stderr/task-notification）的全部成员。
 */
export const CLAUDE_HOST_INJECTED_RE = /^(?:\s*<[a-z][\w-]*[\s>]|\[Request interrupted by user[^\]]*\])/;

const CLAUDE_REMINDER_OPEN = '<system-reminder>';
const CLAUDE_REMINDER_CLOSE = '</system-reminder>';

/** 子串计数（数 token 出现次数）。 */
function countSub(s, token) {
  return s.split(token).length - 1;
}

/**
 * 删掉所有成对（含嵌套）的 <system-reminder>…</system-reminder> 片段（B8）。
 * 栈式配对：遇到开标签找它对应的闭标签（中间可嵌套更内层的开闭），整段删除；
 * 无法配对的残余（孤立闭标签 / 未闭合开标签）原样保留。
 * @param {string} s
 * @returns {string}
 */
function stripPairedReminders(s) {
  let out = '';
  let i = 0;
  while (i < s.length) {
    const openAt = s.indexOf(CLAUDE_REMINDER_OPEN, i);
    if (openAt === -1) {
      out += s.slice(i);
      break;
    }
    out += s.slice(i, openAt);
    let depth = 1;
    let j = openAt + CLAUDE_REMINDER_OPEN.length;
    let matched = false;
    while (j <= s.length) {
      const nextOpen = s.indexOf(CLAUDE_REMINDER_OPEN, j);
      const nextClose = s.indexOf(CLAUDE_REMINDER_CLOSE, j);
      if (nextClose === -1) break; // 配不上对：放弃删除，原样保留
      if (nextOpen !== -1 && nextOpen < nextClose) {
        depth += 1;
        j = nextOpen + CLAUDE_REMINDER_OPEN.length;
      } else {
        depth -= 1;
        j = nextClose + CLAUDE_REMINDER_CLOSE.length;
        if (depth === 0) {
          matched = true;
          break;
        }
      }
    }
    if (!matched) {
      out += s.slice(openAt); // 无法配对：保留从开标签起的原文
      break;
    }
    i = j;
  }
  return out;
}

/**
 * user 行的一条「正文候选」（字符串正文或单个 text 块）按宿主判据过滤（B8）。
 * 返回过滤后的文本（去首尾空白）；整条丢弃返回 null。
 * 规则见文件头注释。已知局限：用户自己写出成对的标签同样会被处理，与宿主一致。
 * B10（m1）：删完成对的 <system-reminder> 后，对剩余文本再跑一次宿主注入判据——
 * 「<system-reminder>a</system-reminder>\n<task-notification>…</task-notification」这类
 * reminder 前缀 + 另一种宿主标签的正文，应与去掉 reminder 前缀的同一正文一样不成 turn。
 * @param {string} piece
 * @returns {string|null}
 */
function claudeUserPieceText(piece) {
  const t = piece.trim();
  if (t === '') return null;
  if (t.startsWith(CLAUDE_REMINDER_OPEN)) {
    const opens = countSub(t, CLAUDE_REMINDER_OPEN);
    const closes = countSub(t, CLAUDE_REMINDER_CLOSE);
    if (opens >= 1 && opens === closes) {
      const rest = stripPairedReminders(piece).trim();
      if (rest === '' || CLAUDE_HOST_INJECTED_RE.test(rest)) return null; // m1：剩余文本仍是宿主注入
      return rest;
    }
    return null; // 未闭合（开多于闭）→ 宿主按伪用户行整条丢弃
  }
  if (CLAUDE_HOST_INJECTED_RE.test(t)) return null;
  const rest = stripPairedReminders(piece).trim();
  return rest === '' ? null : rest;
}

/**
 * cwd → Claude Code projects 目录名（slug）：先 NFC 规范化（B8，宿主对配置根目录做 NFC，
 * cwd 按同样方式处理），再把每个非 [a-zA-Z0-9] 字符替换成 '-'（按 UTF-16 码元，emoji 得到
 * 两个 '-'），不做折叠、不去首尾（与 DSH 的 cwdToSessionSlug 折叠规则不同，勿混用）。
 * slug 超过 200 字符时宿主的真实目录名是「前 200 字符 + '-' + 哈希」，哈希无法复刻——
 * 调用方应改走 findLatestClaudeTranscript 的兜底扫描。
 * 例：/tmp/demo-project → -tmp-demo-project（开头的 / 也变成 -）。
 * @param {string} cwd
 * @returns {string}
 */
export function cwdToClaudeSlug(cwd) {
  if (typeof cwd !== 'string' || cwd === '') {
    throw err('E_INVALID_ARG', 'cwdToClaudeSlug: cwd 必须是非空字符串');
  }
  // 逐字符替换、不折叠（`a//b` → `a--b`）；与 DSH slug 的 `+` 折叠写法刻意不同
  return cwd.normalize('NFC').replace(/[^A-Za-z0-9]/g, '-');
}

/**
 * Claude Code 单条 JSONL 记录 → {role, text, ts}；抽不出有效文本返回 null。
 * ts 取 rec.timestamp（ISO 字符串），缺失则 undefined。
 * user 行先过宿主注入过滤（见文件头注释；B8 起逐块判断、对齐宿主自身判据）；
 * isCompactSummary（宿主压缩摘要）整条不成 turn；返回的 text 是删掉 reminder 片段后的文本；
 * 记录带 uuid 时 turn 一并带 uuid（否则不加这个键）。
 * @param {object} rec
 * @returns {{role: string, text: string, ts?: string, uuid?: string}|null}
 */
export function claudeRecordToTurn(rec) {
  if (!rec || typeof rec !== 'object') return null;
  if (rec.isSidechain === true || rec.isMeta === true) return null;
  if (rec.isCompactSummary === true) return null; // B8：宿主文件级压缩摘要不是用户发言
  if (rec.type !== 'user' && rec.type !== 'assistant') return null;
  const msg = rec.message && typeof rec.message === 'object' ? rec.message : null;
  const role = msg && (msg.role === 'user' || msg.role === 'assistant')
    ? msg.role
    : rec.type; // type:'user'|'assistant' 已在上方过滤，message.role 缺失时以 type 兜底
  const content = msg ? msg.content : undefined;
  let text = null;
  if (typeof content === 'string') {
    // B8：字符串正文整体按宿主判据判断一次
    if (role === 'user') {
      text = claudeUserPieceText(content);
    } else {
      text = content === '' ? null : content;
    }
  } else if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
        // B8：user 行逐块按宿主判据过滤（整块注入的丢弃、成对 reminder 删片段）；
        // assistant 行不过滤
        if (role === 'user') {
          const piece = claudeUserPieceText(block.text);
          if (piece !== null) parts.push(piece);
        } else {
          parts.push(block.text);
        }
      }
    }
    if (parts.length > 0) text = parts.join('\n');
  }
  if (!text) return null;
  const ts = typeof rec.timestamp === 'string' && rec.timestamp !== '' ? rec.timestamp : undefined;
  // turn 带 uuid：宿主按 uuid 删消息（rewind），账本锚靠它发现「同一序号已不是同一条发言」
  if (typeof rec.uuid === 'string' && rec.uuid !== '') return { role, text, ts, uuid: rec.uuid };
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
 * 读文件开头 ≤64KB（B8 长路径兜底），取**第一条带 cwd 的记录**的 cwd 字段（B10 m3：
 * 首行常是宿主的 summary 标题行、没有 cwd——只读首行会永远匹配不上）；
 * 坏 JSON 行 / 没有 cwd 的记录跳过继续找，全部没有返回 null（调用方跳过该文件）。
 * @param {string} file
 * @returns {string|null}
 */
function claudeFirstRecordCwd(file) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const buf = Buffer.alloc(CLAUDE_SCAN_HEAD_BYTES);
    const n = readSync(fd, buf, 0, CLAUDE_SCAN_HEAD_BYTES, 0);
    if (n <= 0) return null;
    const head = buf.toString('utf8', 0, n);
    for (const line of head.split('\n')) {
      const t = line.trim();
      if (t === '') continue;
      let rec;
      try {
        rec = JSON.parse(t);
      } catch {
        continue; // 坏行（含被 64KB 截断的行）跳过，继续找带 cwd 的记录
      }
      if (rec && typeof rec === 'object' && typeof rec.cwd === 'string' && rec.cwd !== '') return rec.cwd;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* 已关闭/无效 fd 忽略 */ }
    }
  }
}

/**
 * 找某个 cwd 最近活跃的 Claude Code 转录（自动捕获兜底用；B8 重写）：
 * 候选文件名必须形如 <uuid>.jsonl（<id>.orphaned-*.jsonl 之类不算）；mtime 窗口
 * [now - lookbackDays, now + 1h]（上界覆盖 statSync().mtimeMs 的亚毫秒抖动，
 * 又能把远未来的异常文件挡在窗外）。
 * slug 目录存在且 slug ≤200 → 只看该目录（快速路径，不扫描其它目录）。
 * slug 目录不存在，或 slug >200（宿主真实目录名是「前 200 字符 + '-' + 无法复刻的哈希」）→
 * 扫描 projectsRoot 下每个目录里 uuid 命名、窗口内的 .jsonl，读文件头 ≤64KB 解析首行记录的
 * cwd，path.resolve 相等（两侧 NFC）者入候选，取 mtime 最新；读不出/解析失败/无 cwd 跳过。
 * projectsRoot 缺省 <claudeConfigRoot()>/projects。没有候选返回 null。
 */
export function findLatestClaudeTranscript({ projectsRoot, cwd, lookbackDays = 2, now = Date.now() } = {}) {
  if (!cwd) throw err('E_INVALID_ARG', 'findLatestClaudeTranscript: cwd 必填');
  const root = typeof projectsRoot === 'string' && projectsRoot !== ''
    ? projectsRoot
    : path.join(claudeConfigRoot(), 'projects');
  const windowStart = now - Math.max(1, lookbackDays) * 86_400_000;
  const windowEnd = now + CLAUDE_MTIME_FUTURE_SLACK_MS;
  const inWindow = (mtime) => mtime >= windowStart && mtime <= windowEnd;
  const latest = (list) => {
    list.sort((a, b) => b.mtime - a.mtime);
    return list.length > 0 ? list[0].f : null;
  };

  const slug = cwdToClaudeSlug(cwd);
  const dir = path.join(root, slug);
  let dirExists = false;
  try { dirExists = statSync(dir).isDirectory(); } catch { /* 不存在走兜底 */ }
  if (slug.length <= CLAUDE_LONG_SLUG_LIMIT && dirExists) {
    const scored = safeDirFiles(dir)
      .filter((n) => CLAUDE_SESSION_FILE_RE.test(n))
      .map((n) => {
        const f = path.join(dir, n);
        let mtime = 0;
        try { mtime = statSync(f).mtimeMs; } catch { /* 文件恰好消失/不可 stat 就跳过 */ }
        return { f, mtime };
      })
      .filter((c) => c.mtime > 0 && inWindow(c.mtime));
    return latest(scored);
  }
  // 长路径兜底：slug 目录不存在（含 >200 的哈希目录名无法复刻）→ 扫描全部子目录比对首行 cwd
  const target = path.resolve(cwd).normalize('NFC');
  const hits = [];
  for (const d of safeDirs(root)) {
    const sub = path.join(root, d);
    for (const n of safeDirFiles(sub)) {
      if (!CLAUDE_SESSION_FILE_RE.test(n)) continue;
      const f = path.join(sub, n);
      let mtime = 0;
      try { mtime = statSync(f).mtimeMs; } catch { continue; }
      if (!inWindow(mtime)) continue;
      const recCwd = claudeFirstRecordCwd(f);
      if (recCwd === null) continue;
      if (path.resolve(recCwd).normalize('NFC') !== target) continue;
      hits.push({ f, mtime });
    }
  }
  return latest(hits);
}

/**
 * 转录 generation（B8；B10 改取法）：第一条 `type` 为 user / assistant 且带非空 uuid 的记录的
 * uuid；没有则退回「第一条带非空 uuid 的记录」的 uuid（如宿主写在文件头的 summary 标题行）；
 * 整份转录都没有 uuid 时取第一行文本（不含换行）的 sha256（hex）。
 * 同一份转录多次读取得到同一个值；宿主文件级压缩（compact）/ 按 uuid 删消息（rewind）改写后
 * 值改变——段锚靠它发现「代际变了」。B10 取法的理由：宿主日后若在文件头前插入非消息记录
 * （如 summary 标题行），不应让整份账本被判改写而全量重捕——以第一条消息记录的 uuid 为准。
 * @param {string} raw 转录原文
 * @param {object[]} records 解析后的记录
 * @returns {string}
 */
function claudeTranscriptGeneration(raw, records) {
  for (const rec of Array.isArray(records) ? records : []) {
    if (rec && (rec.type === 'user' || rec.type === 'assistant')
      && typeof rec.uuid === 'string' && rec.uuid !== '') return rec.uuid;
  }
  for (const rec of Array.isArray(records) ? records : []) {
    if (rec && typeof rec.uuid === 'string' && rec.uuid !== '') return rec.uuid;
  }
  return createHash('sha256').update(String(raw).split('\n')[0]).digest('hex');
}

/**
 * 读 Claude Code 会话并转成统一 turns（B8）。定位优先级：file → sessionId（findClaudeTranscriptById，
 * 找不到即抛 E_TRANSCRIPT_UNAVAILABLE——给了会话 id 就不许悄悄换成「同 cwd 最新转录」）
 * → cwd（仅未传 sessionId 时兜底，findLatestClaudeTranscript 取最新）。
 * projectsRoot 缺省 <claudeConfigRoot()>/projects。逐条 claudeRecordToTurn，保持原顺序。
 * @param {{projectsRoot?: string, file?: string, sessionId?: string, cwd?: string}} args
 * @returns {{turns: Array<{role: string, text: string, ts?: string}>, events: number,
 *            badLines: number, file: string, sessionId: string, generation: string}}
 * @throws E_INVALID_ARG（file/sessionId/cwd 全缺）/ E_TRANSCRIPT_UNAVAILABLE（定位不到转录文件）
 */
export function readClaudeSession({ projectsRoot, file, sessionId, cwd } = {}) {
  const root = typeof projectsRoot === 'string' && projectsRoot !== ''
    ? projectsRoot
    : path.join(claudeConfigRoot(), 'projects');
  let target = file;
  if (!target && sessionId) {
    target = findClaudeTranscriptById(root, sessionId);
    if (!target) {
      // B8：显式 sessionId 找不到 → fail-closed，绝不退「同 cwd 最新」（会把别的会话灌进账本）
      throw err('E_TRANSCRIPT_UNAVAILABLE', `Claude Code 转录不存在（sessionId=${sessionId}，projectsRoot=${root}）`);
    }
  }
  if (!target && cwd) {
    target = findLatestClaudeTranscript({ projectsRoot: root, cwd });
  }
  if (!target) {
    // 有 file/sessionId/cwd 之一才谈得上「文件不存在」；三个定位手段都没有是调用方传参错误
    if (!file && !sessionId && !cwd) {
      throw err('E_INVALID_ARG', 'readClaudeSession: 需要 file/sessionId/cwd 之一');
    }
    throw err('E_TRANSCRIPT_UNAVAILABLE', `Claude Code 转录不存在（projectsRoot=${root}）`);
  }
  if (!existsSync(target)) throw err('E_TRANSCRIPT_UNAVAILABLE', `Claude Code 转录不存在: ${target}`);
  const raw = readFileSync(target, 'utf8');
  const { records, badLines } = parseJsonl(raw);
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
    generation: claudeTranscriptGeneration(raw, records),
  };
}
