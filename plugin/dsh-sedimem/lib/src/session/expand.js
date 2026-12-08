// session/expand.js — 账本段展开（B2，契约：versions/v1.2/docs/SEGMENT-SPEC.md §6；B9 按来源还原）
//
// 只允许本地 CLI 调用（MCP 只回简报，不提供 expand）：按段的 anchor 重新读原始转录，
// 把 [anchor.fromSeq, anchor.toSeq) 区间内的 turn 还原成 `[seq] role: text` 行文本。
// 为什么重读转录而不在段里存原文：段是「不可变摘要」，转录才是真相层；展开必须与当时看到的一致，
// 且能跟随转录的 zstd 多帧格式（每帧独立压缩）。
//
// B9：按段的 source.kind 选择读取器——dsh（或历史段缺 kind）走原有 zstd/JSONL 路径；
// claude / codex / agy 分别用各自的会话读取器（不再拿 DSH 解析器硬读 Codex / 把 agy 的
// SQLite 库当文本）。序号一律经 capture.js 的 turnsWithSeq（唯一口径）；Claude 段的锚带
// generation / fromUuid / toUuid，还原前先 anchorStillValid 判定——转录被宿主 compact /
// rewind 改写后锚失效，抛 E_TRANSCRIPT_REWRITTEN，绝不静默返回错位内容。
//
// 错误契约（SPEC §7 + B9）：
//   - 任务/段不存在 → E_NOT_FOUND
//   - 转录缺失/无 zstd/锚点失效 → E_TRANSCRIPT_UNAVAILABLE
//   - 转录被宿主改写（Claude 段锚失效）→ E_TRANSCRIPT_REWRITTEN
//   - 不支持的 source.kind → E_TRANSCRIPT_UNAVAILABLE
//   - 参数非法（segmentId、toFile、sessionsRoot）→ E_INVALID_ARG

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

import { coded } from '../core/errors.js';
import { anchorStillValid, readSegments } from './ledger.js';
import { turnsWithSeq } from './capture.js';
import { decompressZstdFrames, parseJsonl, readCodexSession, toTurns } from './transcript.js';
import { readClaudeSession } from './transcript-claude.js';
import { readAgyConversation } from './transcript-agy.js';

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const SEGMENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TRANSCRIPT_FILENAME = 'session.v4.jsonl.zstd';

/**
 * 读转录文本。识别「整体 zstd」（magic 开头）与「多帧 zstd」；不是 zstd 时按 UTF-8 纯 JSONL 读。
 * 多帧解码走 transcript.js 的唯一实现 decompressZstdFrames（本文件调用点保证 buf 以帧 magic
 * 开头——headIsZstd 为真才走到这里，无 magic 时整块当一帧试的分支不会触发）。
 * @param {string} file
 * @returns {{text: string, zstd: boolean}}
 */
function readTranscriptText(file) {
  const buf = readFileSync(file);
  const headIsZstd = buf.length >= 4 && buf.subarray(0, 4).equals(ZSTD_MAGIC);
  if (typeof zlib.zstdDecompressSync !== 'function') {
    if (headIsZstd) {
      throw coded('E_TRANSCRIPT_UNAVAILABLE', `expand: 当前 Node 不支持 zstd（需 ≥22 内置 zlib），无法读 ${file}`);
    }
    return { text: buf.toString('utf8'), zstd: false };
  }
  if (headIsZstd) return { text: decompressZstdFrames(buf).text, zstd: true };
  // 非 zstd：可能整块就是一帧（无 magic 变体），试一次，失败按纯文本
  try {
    return { text: zlib.zstdDecompressSync(buf).toString('utf8'), zstd: true };
  } catch {
    return { text: buf.toString('utf8'), zstd: false };
  }
}

/**
 * 解析 anchor.path 到真实转录文件。
 * 解析顺序：绝对路径 → sessionsRoot 相对 → <memoHome>/sessions/<taskId>/ 相对 → <memoHome> 相对。
 * 如果解析结果是个目录，找目录下的 session.v4.jsonl.zstd。
 * @param {string} anchorPath
 * @param {{memoHome: string, taskId: string, sessionsRoot?: string}} ctx
 * @returns {string}
 */
function resolveAnchorFile(anchorPath, { memoHome, taskId, sessionsRoot }) {
  const tried = [];
  const candidates = [];
  if (path.isAbsolute(anchorPath)) {
    candidates.push(anchorPath);
  } else {
    if (typeof sessionsRoot === 'string' && sessionsRoot !== '') {
      candidates.push(path.resolve(sessionsRoot, anchorPath));
    }
    candidates.push(path.resolve(memoHome, 'sessions', taskId, anchorPath));
    candidates.push(path.resolve(memoHome, anchorPath));
  }
  for (const candidate of candidates) {
    tried.push(candidate);
    let stat;
    try {
      stat = statSync(candidate);
    } catch {
      continue;
    }
    if (stat.isFile()) return candidate;
    if (stat.isDirectory()) {
      const nested = path.join(candidate, TRANSCRIPT_FILENAME);
      tried.push(nested);
      if (existsSync(nested)) return nested;
    }
  }
  throw coded('E_TRANSCRIPT_UNAVAILABLE',
    `expand: 找不到段 anchor 指向的转录文件 ${JSON.stringify(anchorPath)}（已尝试：${tried.join(' , ')}）`);
}

/**
 * DSH 转录（含历史段缺 source.kind 的形态）的 turn 还原。B10：与捕获同一个口径——直接复用
 * transcript.js 的 toTurns（readDshTranscript 同款：跳过非消息记录、有 seq 的记录按 seq 升序），
 * 再由 turnsWithSeq 按「产生 turn 的记录序」从 1 起编号。不再把事件自带的 rec.seq 挂到 turn 上
 * （turn/start 这类非消息事件也占号，会让同一段 [fromSeq,toSeq) 展开出错位的两三行——R2-B1 M1）。
 * @param {object[]} records
 * @returns {Array<{turn: object, seq: number}>}
 */
function dshTurnsWithSeq(records) {
  const { turns } = toTurns(Array.isArray(records) ? records : []);
  return turnsWithSeq(turns);
}

/**
 * 按段的 source.kind 读转录 → { turns(带 seq), generation? }。
 * claude → readClaudeSession（返回 generation）；codex → readCodexSession；
 * agy → readAgyConversation；dsh / 缺 kind（历史段）→ 原有 zstd/JSONL 路径；
 * 其它 kind → E_TRANSCRIPT_UNAVAILABLE（不支持的来源，绝不猜测）。
 * 文件定位复用 resolveAnchorFile（相对路径的几种基准与 DSH 时代一致）。
 */
function readTranscriptBySource({ file, sourceKind }) {
  if (sourceKind === 'claude') {
    const tx = readClaudeSession({ file });
    return { seqd: turnsWithSeq(tx.turns), generation: tx.generation };
  }
  if (sourceKind === 'codex' || sourceKind === 'agy') {
    const tx = sourceKind === 'codex'
      ? readCodexSession({ sessionsRoot: path.dirname(file), file })
      : readAgyConversation({ file });
    return { seqd: turnsWithSeq(tx.turns) };
  }
  if (sourceKind === 'dsh' || sourceKind === undefined || sourceKind === null) {
    const text = readTranscriptText(file).text;
    const { records } = parseJsonl(text);
    return { seqd: dshTurnsWithSeq(records) };
  }
  throw coded('E_TRANSCRIPT_UNAVAILABLE',
    `expandSegment: 不支持的转录来源 source.kind=${JSON.stringify(sourceKind)}（已知：dsh/claude/codex/agy）`);
}

/**
 * 展开一个账本段（SPEC §6）。
 *
 * @param {object} args
 * @param {string} args.memoHome $MEMO_HOME
 * @param {string} args.taskId 任务 id
 * @param {string} args.segmentId 段 id（seg_ 前缀 ULID 风格）
 * @param {boolean|string} [args.toFile] true → 写到 sessions/<taskId>/expanded/<segmentId>.txt；字符串 → 显式输出路径
 * @param {string} [args.sessionsRoot] 转录根目录（anchor.path 为相对路径时的第一基准）
 * @returns {{text: string, chars: number, file?: string}}
 */
export function expandSegment({ memoHome, taskId, segmentId, toFile = false, sessionsRoot } = {}) {
  for (const [name, v] of [['memoHome', memoHome], ['taskId', taskId]]) {
    if (typeof v !== 'string' || v === '') {
      throw coded('E_INVALID_ARG', `expandSegment: ${name} 必须是非空字符串，收到 ${JSON.stringify(v)}`);
    }
  }
  if (typeof segmentId !== 'string' || !SEGMENT_ID_RE.test(segmentId)) {
    throw coded('E_INVALID_ARG',
      `expandSegment: segmentId 必须是 1-64 位 [A-Za-z0-9_-]，收到 ${JSON.stringify(segmentId)}`);
  }
  let wantsFile = null;
  if (toFile === true) wantsFile = 'auto';
  else if (typeof toFile === 'string' && toFile !== '') wantsFile = 'explicit';
  else if (toFile === false || toFile === undefined || toFile === null) wantsFile = null;
  else throw coded('E_INVALID_ARG', `expandSegment: toFile 必须是 boolean 或非空路径字符串，收到 ${JSON.stringify(toFile)}`);

  // ---- 找段（readSegments 是唯一真相层；坏行由 ledger 层跳过）----
  let segments = [];
  try {
    const res = readSegments({ memoHome, taskId });
    segments = Array.isArray(res?.segments) ? res.segments : [];
  } catch (e) {
    if (e && (e.code === 'E_NOT_FOUND' || e.code === 'ENOENT')) {
      throw coded('E_NOT_FOUND', `expandSegment: 任务 ${taskId} 不存在（${path.join(memoHome, 'sessions', taskId)}）`);
    }
    throw e;
  }
  const segment = segments.find((s) => s && typeof s === 'object' && s.id === segmentId);
  if (!segment) {
    throw coded('E_NOT_FOUND', `expandSegment: 任务 ${taskId} 下不存在段 ${segmentId}`);
  }

  const anchor = segment.anchor;
  if (!anchor || typeof anchor !== 'object' || typeof anchor.path !== 'string' || anchor.path === '') {
    throw coded('E_TRANSCRIPT_UNAVAILABLE',
      `expandSegment: 段 ${segmentId} 缺 anchor.path，无法定位转录（段契约被破坏）`);
  }
  const fromSeq = Number.isFinite(anchor.fromSeq) ? anchor.fromSeq : segment.fromSeq;
  const toSeq = Number.isFinite(anchor.toSeq) ? anchor.toSeq : segment.toSeq;
  if (!Number.isFinite(fromSeq) || !Number.isFinite(toSeq) || !(fromSeq < toSeq)) {
    throw coded('E_TRANSCRIPT_UNAVAILABLE',
      `expandSegment: 段 ${segmentId} 的 anchor 区间非法 (${fromSeq}, ${toSeq})`);
  }

  // ---- 重读转录（按 source.kind 选择读取器）→ 改写检测 → 取 [fromSeq, toSeq) 的 turn ----
  const file = resolveAnchorFile(anchor.path, { memoHome, taskId, sessionsRoot });
  const sourceKind = segment.source && typeof segment.source === 'object' ? segment.source.kind : undefined;
  let seqd;
  let generation;
  try {
    ({ seqd, generation } = readTranscriptBySource({ file, sourceKind }));
  } catch (e) {
    // 读取器自身抛的 E_TRANSCRIPT_UNAVAILABLE / E_AGY_FORMAT_UNSUPPORTED / E_INVALID_ARG 原样透出
    //（agy 格式漂移要保留更精确的错误码）；其余意外错误统一收进 E_TRANSCRIPT_UNAVAILABLE。
    if (e && (e.code === 'E_TRANSCRIPT_UNAVAILABLE' || e.code === 'E_AGY_FORMAT_UNSUPPORTED' || e.code === 'E_INVALID_ARG')) throw e;
    throw coded('E_TRANSCRIPT_UNAVAILABLE', `expandSegment: 读转录失败 ${file}：${e && e.message ? e.message : e}`);
  }
  // B9 改写检测：Claude 段的锚带 generation / fromUuid / toUuid，转录被宿主 compact / rewind
  // 改写后锚失效——按原区间还原必然错位，必须 fail-loud。DSH / Codex / agy 段的锚不带
  // generation，anchorStillValid 恒为真（行为不变）。
  if (!anchorStillValid(anchor, { generation, turns: seqd })) {
    throw coded('E_TRANSCRIPT_REWRITTEN',
      `expandSegment: 宿主已压缩或改写该转录，无法按原区间还原（段 ${segmentId}，anchor ${anchor.path}）`);
  }
  const inRange = seqd.filter((x) => x.seq >= fromSeq && x.seq < toSeq);
  const body = inRange.map((x) => `[${x.seq}] ${x.turn.role}: ${x.turn.text}`).join('\n');

  // ---- 可选写文件（本地 CLI 默认行为；MCP 永不走到这里）----
  if (wantsFile !== null) {
    let filePath;
    if (wantsFile === 'auto') {
      const dir = path.join(memoHome, 'sessions', taskId, 'expanded');
      mkdirSync(dir, { recursive: true });
      filePath = path.join(dir, `${segmentId}.txt`);
    } else {
      filePath = toFile;
      mkdirSync(path.dirname(filePath), { recursive: true });
    }
    writeFileSync(filePath, body);
    return { text: body, chars: body.length, file: filePath };
  }
  return { text: body, chars: body.length };
}
