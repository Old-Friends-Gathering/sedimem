// SEGMENT-SPEC §5：CLI、MCP 和 Web 共用的只读简报。按 asOf 筛选段和记录，
// 以段为先去重，决策、卡点、下一步、文件依次消耗预算，绝不写回事实。
import { readLatestSessionCheckpoint, readUnifiedTaskMeta, safeTaskText } from './task-meta.js';
import { coded } from '../core/errors.js';
import { neutraliseFence } from '../render/inject.js';
import { usableSegment } from './segment-view.js';
import { readSegments, readIndex } from './ledger.js';

export const DEFAULT_MAX_CHARS = 4000;
const SUMMARY_SEGMENTS = 3;
const SUMMARY_CHARS_PER_SEGMENT = 400;

function assertTaskArgs(memoHome, taskId) {
  if (typeof memoHome !== 'string' || memoHome === '') {
    throw coded('E_INVALID_ARG', `briefJson: memoHome 必须是非空字符串，收到 ${JSON.stringify(memoHome)}`);
  }
  if (typeof taskId !== 'string' || taskId === '') {
    throw coded('E_INVALID_ARG', `briefJson: taskId 必须是非空字符串，收到 ${JSON.stringify(taskId)}`);
  }
}

/** 保留旧返回形状，file 指向可用的账本文件，缺失时回落登记文件。 */
export function readTaskMeta(memoHome, taskId) {
  const result = readUnifiedTaskMeta(memoHome, taskId);
  if (!result) return null;
  const { meta, hasLedgerMeta, ledgerMetaFile, registryFile } = result;
  return { meta, file: hasLedgerMeta ? ledgerMetaFile : registryFile };
}

// readSegments 已校验 fromSeq。相同位置按 id 排序，缺 id 的旧段排在前面。
function compareSegments(a, b) {
  const left = typeof a.id === 'string' ? a.id : '';
  const right = typeof b.id === 'string' ? b.id : '';
  return a.fromSeq - b.fromSeq || (left < right ? -1 : left > right ? 1 : 0);
}

/** 段保留 segmentId，补充条目按来源带 recordId 或 source。相同内容取第一个出处。 */
function collectEntries(segments, field, key, extras = []) {
  const out = [];
  const seen = new Set();
  const add = (raw, origin) => {
    const text = safeTaskText(raw).trim();
    if (!text || seen.has(text)) return;
    seen.add(text);
    out.push({ [key]: text, ...origin });
  };
  for (const seg of segments) {
    if (!Array.isArray(seg[field])) continue;
    const origin = { segmentId: seg.id, ...(key === 'text' ? { fromSeq: seg.fromSeq } : {}) };
    for (const raw of seg[field]) add(raw, origin);
  }
  for (const extra of extras) {
    if (typeof extra === 'string') add(extra, { source: 'checkpoint' });
    else add(extra.text, { recordId: extra.id });
  }
  return out;
}

/**
 * 同一份数据和时钟生成逐字节相同的结果，无 checkpoint 时保留旧简报形状。
 * @param {{memoHome:string, taskId:string, asOf?:string, maxChars?:number, clock?:object}} args
 */
export function briefJson({ memoHome, taskId, asOf, policy, maxChars = DEFAULT_MAX_CHARS, clock } = {}) {
  assertTaskArgs(memoHome, taskId);
  if (!Number.isFinite(maxChars) || maxChars < 0) {
    throw coded('E_INVALID_ARG', `briefJson: maxChars 必须是非负有限数，收到 ${JSON.stringify(maxChars)}`);
  }
  const limit = Math.floor(maxChars);
  // 兼容仅提供 now() 的注入时钟。
  const generatedAt = clock?.now?.() ?? new Date().toISOString();
  const asOfIso = asOf === undefined ? generatedAt : asOf;
  if (typeof asOfIso !== 'string' || !Number.isFinite(Date.parse(asOfIso))) {
    throw coded('E_INVALID_ARG', `briefJson: asOf 必须是可解析的 ISO 时间字符串，收到 ${JSON.stringify(asOfIso)}`);
  }
  const asOfMs = Date.parse(asOfIso);

  const { segments } = readSegments({ memoHome, taskId });
  // fail-closed：index 声称有段、真相层却是空的 → 段文件被删/损坏（计划 §9 只能告警，这里显式报错）
  const index = readIndex({ memoHome, taskId });
  const indexCount = Array.isArray(index?.segments) ? index.segments.length : 0;
  if (segments.length === 0 && indexCount > 0) {
    throw coded('E_LEDGER_CORRUPT',
      `briefJson: index.json 记录 ${indexCount} 段，但 segments.jsonl 读到 0 段（段文件缺失或损坏，index 无法恢复内容）`);
  }

  const items = readLatestSessionCheckpoint(memoHome, taskId, { asOfMs, policy });
  const { checkpoint } = items;
  let quarantined = 0;
  let future = 0;
  const usable = [];
  for (const seg of segments) {
    if (!usableSegment(seg, policy)) quarantined++;
    else if (Date.parse(seg.createdAt ?? '') <= asOfMs) usable.push(seg);
    else future++; // 无法解析的时间也无法证明在截面内
  }
  usable.sort(compareSegments);
  const excluded = [];
  if (quarantined > 0) excluded.push({ kind: 'segment', reason: 'quarantined', count: quarantined });
  if (future > 0) excluded.push({ kind: 'segment', reason: 'future', count: future });

  // 按内容的 UTF-16 长度计价。某类首个装不下的条目及其后续条目一并排除。
  let usedChars = 0;
  const take = (field, extras, key = 'text') => {
    const items = collectEntries(usable, field, key, extras);
    for (const [i, item] of items.entries()) {
      if (usedChars + item[key].length > limit) {
        excluded.push({ kind: 'budget', reason: 'maxChars', count: items.length - i });
        return items.slice(0, i);
      }
      usedChars += item[key].length;
    }
    return items;
  };
  const decisions = take('decisions', items.decisions);
  const gotchas = take('gotchas', items.gotchas);
  const nextSteps = take('nextSteps', checkpoint?.nextSteps);
  const references = take('files', checkpoint?.files, 'file');
  const clip = text => {
    const part = text.slice(0, limit - usedChars);
    usedChars += part.length;
    if (part.length < text.length) excluded.push({ kind: 'budget', reason: 'maxChars', count: 1 });
    return part;
  };
  const summary = clip(usable.slice(-SUMMARY_SEGMENTS)
    .map((seg) => safeTaskText(seg.summary).trim().slice(0, SUMMARY_CHARS_PER_SEGMENT))
    .filter(Boolean).join('\n') || checkpoint?.currentState || checkpoint?.intent || '');
  if (checkpoint) {
    for (const key of ['currentState', 'intent', 'criticalContext']) checkpoint[key] = clip(checkpoint[key]);
    for (const key of ['nextSteps', 'pendingJobs', 'errorsAndFixes', 'files']) {
      checkpoint[key] = checkpoint[key].map(clip).filter(Boolean);
    }
  }
  const truncated = excluded.some((item) => item.kind === 'budget');
  const meta = readTaskMeta(memoHome, taskId)?.meta;
  const beforeStart = asOf !== undefined && Date.parse(meta?.startedAt) > asOfMs;
  let title = meta?.title;
  if (asOf !== undefined) {
    if (meta?.titleHistory?.length) {
      title = meta.titleHistory.findLast(entry => Date.parse(entry?.at) <= asOfMs)?.title;
    } else {
      const changes = [meta?.startedAt, meta?.updatedAt, meta?.closedAt].map(Date.parse).filter(Number.isFinite);
      if (!changes.length || Math.max(...changes) >= asOfMs) title = null;
    }
  }
  title = beforeStart ? null : safeTaskText(title) || null;
  const closed = asOf === undefined ? meta?.status === 'closed' : Date.parse(meta?.closedAt) <= asOfMs;
  const state = !beforeStart && closed ? 'closed' : 'open';

  return {
    task: { id: taskId, title, state },
    ...(checkpoint ? { checkpoint } : {}),
    summary, decisions, gotchas, references, nextSteps, excluded,
    budget: { maxChars: limit, usedChars, truncated },
    segments: { total: segments.length, used: usable.length, quarantined },
    generatedAt,
  };
}

/** 供 CLI 与 MCP 共享的纯文本简报，正文不能提前关闭宿主围栏。 */
export function renderBriefText(brief) {
  if (!brief || typeof brief !== 'object') {
    throw coded('E_INVALID_ARG', 'renderBriefText: brief 必须是 briefJson 的返回对象');
  }
  const lines = [];
  lines.push(`任务 ${brief.task.id}${brief.task.title ? `：${brief.task.title}` : ''}（${brief.task.state}）`);
  const cp = brief.checkpoint;
  if (cp) {
    if (cp.currentState) lines.push('当前状态：' + cp.currentState);
    if (cp.pendingJobs?.length) lines.push('待完成：' + cp.pendingJobs.join('、'));
    if (cp.criticalContext) lines.push('关键上下文：' + cp.criticalContext);
  }
  if (brief.summary && brief.summary !== cp?.currentState) {
    lines.push('', '— 上下文接力 —', brief.summary);
  }
  for (const [heading, entries] of [
    ['决策', brief.decisions], ['卡点', brief.gotchas], ['下一步', brief.nextSteps], ['关键文件', brief.references],
  ]) {
    if (!entries.length) continue;
    lines.push('', '— ' + heading + ' —');
    for (const entry of entries) lines.push('- ' + (entry.text ?? entry.file));
  }
  if (brief.budget.truncated) {
    lines.push('', `（预算 ${brief.budget.maxChars} 字已截断，已用 ${brief.budget.usedChars} 字；展开全部请用 expand）`);
  }
  return lines.map(neutraliseFence).join('\n');
}
