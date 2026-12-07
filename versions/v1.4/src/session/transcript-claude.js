// session/transcript-claude.js — Claude Code 会话转录读取（v1.4.4，B4 自 transcript.js 拆出）
// 转录是 JSONL：~/.claude/projects/<cwd-slug>/<session-uuid>.jsonl，每行一个 JSON 对象。
// 只取文本：content 为字符串时整体当文本；为数组时只拼 type:'text' 块（\n 连接）。
// 没有任何文本块的消息不成 turn（含只有 tool_result 的 user 消息，与 DSH 跳过 tool/ 同口径）；
// isSidechain（子 agent）/ isMeta（元消息）/ 非 user|assistant 类型一律跳过。不解析 tool_result 正文。
//
// 宿主注入的伪用户行过滤（v1.4.4 B4）：真实转录里约一半「user 发言」是宿主自己注入的
// （system-reminder、斜杠命令回显、后台任务通知），不是用户说的话，不进任务账本——
// 仅对 role==='user' 生效：整块/整段的 <system-reminder>…</system-reminder> 删掉；删完为空，
// 或正文以 <command-name>/<command-message>/<command-args>/<local-command-stdout>/
// <local-command-stderr>/<task-notification> 之一开头（去首尾空白后）的记录不成 turn。
// assistant 行不过滤。

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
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

/** 整块就是一条 system-reminder（允许前后有空白）。.test() 用，不带 g/y 标志。 */
const CLAUDE_WHOLE_REMINDER_RE = /^\s*<system-reminder>[\s\S]*?<\/system-reminder>\s*$/;
/** 正文里的 system-reminder 片段（非贪婪、允许跨行）。只给 .replace() 用，带 g。 */
const CLAUDE_REMINDER_FRAG_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
/** 宿主注入的伪用户行：正文（去首尾空白后）以这些标签开头一律不成 turn。 */
const CLAUDE_HOST_TAG_RE = /^<(?:command-name|command-message|command-args|local-command-stdout|local-command-stderr|task-notification)>/;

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
 * user 行先过宿主注入过滤（见文件头注释）；返回的 text 是删掉 system-reminder 后的文本。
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
        // user 行：整块是 system-reminder 的块丢弃，其余照常拼接；assistant 行不过滤
        if (role === 'user' && CLAUDE_WHOLE_REMINDER_RE.test(block.text)) continue;
        parts.push(block.text);
      }
    }
    if (parts.length > 0) text = parts.join('\n');
  }
  if (!text) return null;
  if (role === 'user') {
    // 字符串 / 拼接后的文本统一走删片段规则；删完为空、或原文以宿主标签开头 → 不成 turn
    const original = text.trim();
    if (CLAUDE_HOST_TAG_RE.test(original)) return null;
    const remaining = text.replace(CLAUDE_REMINDER_FRAG_RE, '').trim();
    if (remaining === '') return null;
    text = remaining;
  }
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
