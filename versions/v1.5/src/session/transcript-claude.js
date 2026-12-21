// Claude Code 转录位于 projects/<cwd-slug>/<session-uuid>.jsonl。
// 仅抽取文本，跳过子代理、元消息、压缩摘要、纯工具结果和宿主注入。
// 用户亲手输入的 system-reminder 与宿主注入无法区分，沿用宿主过滤规则。

import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { coded } from '../core/errors.js';
import { normPath, parseJsonl, safeDirs, safeDirFiles } from './transcript.js';

// 配置根优先用非空 CLAUDE_CONFIG_DIR，默认 ~/.claude，与宿主一样按 NFC 规范化。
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

// Claude slug 按 NFC 后的 UTF-16 码元将每个非 ASCII 字母数字替换为短横线，不折叠、不去首尾。
// 长度超过 200 时宿主追加哈希，需退回扫描 projects 目录。
export function cwdToClaudeSlug(cwd) {
  if (typeof cwd !== 'string' || cwd === '') {
    throw coded('E_INVALID_ARG', 'cwdToClaudeSlug: cwd 必须是非空字符串');
  }
  // 逐字符替换、不折叠（`a//b` → `a--b`）；与 DSH slug 的 `+` 折叠写法刻意不同
  return cwd.normalize('NFC').replace(/[^A-Za-z0-9]/g, '-');
}

// 只对用户消息逐块过滤宿主注入，保留 assistant 的文本块和真实消息 UUID。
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

// 精确 id 优先查根目录直置文件，再扫描项目子目录。找不到时不按 cwd 猜。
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

// 长路径回退扫描只预读文件头 64 KiB，跳过坏行，取首个非空 cwd。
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

// 短 slug 只预筛同目录候选，长路径或缺目录时改按文件头 cwd 筛选。
// 自动挂载前复核真实 cwd 和有效用户消息，窗口上界放宽一小时容纳时钟偏差。
export function findLatestClaudeTranscript({ projectsRoot, cwd, lookbackDays = 2, now = Date.now(), accept, requireUser = false } = {}) {
  if (!cwd) throw coded('E_INVALID_ARG', 'findLatestClaudeTranscript: cwd 必填');
  const root = typeof projectsRoot === 'string' && projectsRoot !== ''
    ? projectsRoot
    : path.join(claudeConfigRoot(), 'projects');
  const windowStart = now - Math.max(1, lookbackDays) * 86_400_000;
  const windowEnd = now + CLAUDE_MTIME_FUTURE_SLACK_MS;
  const inWindow = (mtime) => mtime >= windowStart && mtime <= windowEnd;
  const latest = (list) => {
    list.sort((a, b) => b.mtime - a.mtime);
    return list.find(({ f, mtime }) => {
      if (accept && !accept(f, mtime)) return false;
      if (!requireUser) return true;
      try {
        const { records } = parseJsonl(readFileSync(f, 'utf8'));
        const dirs = records.map(r => r?.cwd).filter(Boolean);
        const target = normPath(cwd);
        if (!dirs.length || [...new Set(dirs)].some(dir => normPath(dir) !== target)) return false;
        return records.some(r => r?.message?.role === 'user' && claudeRecordToTurn(r)?.text.trim());
      } catch { return false; }
    })?.f ?? null;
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
  const target = normPath(cwd);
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
      if (normPath(recCwd) !== target) continue;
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

// 定位优先级为文件、精确 id、cwd。显式 id 不存在时抛 E_TRANSCRIPT_UNAVAILABLE。
export function readClaudeSession({ projectsRoot, file, sessionId, cwd } = {}) {
  const root = typeof projectsRoot === 'string' && projectsRoot !== ''
    ? projectsRoot
    : path.join(claudeConfigRoot(), 'projects');
  let target = file;
  if (!target && sessionId) {
    target = findClaudeTranscriptById(root, sessionId);
    if (!target) {
      // B8：显式 sessionId 找不到 → fail-closed，绝不退「同 cwd 最新」（会把别的会话灌进账本）
      throw coded('E_TRANSCRIPT_UNAVAILABLE', `Claude Code 转录不存在（sessionId=${sessionId}，projectsRoot=${root}）`);
    }
  }
  if (!target && cwd) {
    target = findLatestClaudeTranscript({ projectsRoot: root, cwd });
  }
  if (!target) {
    // 有 file/sessionId/cwd 之一才谈得上「文件不存在」；三个定位手段都没有是调用方传参错误
    if (!file && !sessionId && !cwd) {
      throw coded('E_INVALID_ARG', 'readClaudeSession: 需要 file/sessionId/cwd 之一');
    }
    throw coded('E_TRANSCRIPT_UNAVAILABLE', `Claude Code 转录不存在（projectsRoot=${root}）`);
  }
  if (!existsSync(target)) throw coded('E_TRANSCRIPT_UNAVAILABLE', `Claude Code 转录不存在: ${target}`);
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
