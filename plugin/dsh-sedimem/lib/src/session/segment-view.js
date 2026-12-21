// 共享账本读视图。元数据和晋升路径不反向依赖 ledger 的写入逻辑。
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { defaultPolicy } from '../config/policy.js';
import { detectSuspicious } from '../hygiene/suspicious.js';

/** 一行解析出的对象是否是可用的段（坏行判定；只要求区间合法，其余字段宽容） */
function isSegmentShape(seg) {
  return seg !== null && typeof seg === 'object' && !Array.isArray(seg)
    && Number.isInteger(seg.fromSeq) && Number.isInteger(seg.toSeq)
    && seg.fromSeq >= 0 && seg.fromSeq < seg.toSeq;
}

export function readSegmentFile(file) {
  let raw;
  try { raw = readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return { segments: [], badLines: 0 };
    throw error;
  }
  const segments = [];
  const tombstones = new Set();
  let badLines = 0;
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (t === '') continue;
    let seg;
    try {
      seg = JSON.parse(t);
    } catch {
      badLines++;
      continue;
    }
    // 段删除是 append-only 的墓碑行：不物理改写历史，只让该 id 从读视图消失。
    if (seg && seg.kind === 'segment-tombstone' && typeof seg.id === 'string' && seg.id !== '') {
      tombstones.add(seg.id);
      continue;
    }
    if (!isSegmentShape(seg)) { badLines++; continue; }
    segments.push(seg);
  }
  return { segments: segments.filter((s) => !tombstones.has(s.id)), badLines };
}

export function usableSegment(seg, policy = defaultPolicy) {
  if (seg.quarantined === true || seg.taint?.includes('suspicious')) return false;
  const patterns = policy?.suspiciousPatterns ?? defaultPolicy.suspiciousPatterns;
  const heuristics = policy?.suspiciousHeuristics ?? defaultPolicy.suspiciousHeuristics;
  return ['summary', 'facts', 'decisions', 'gotchas', 'pendingJobs', 'files', 'nextSteps'].every(key =>
    [seg[key]].flat().every(text => typeof text !== 'string' || !detectSuspicious(text, patterns, { heuristics }).suspicious));
}

export function liveSegmentIds(memoHome, taskId, asOfMs = null, policy, excludeIds) {
  const file = path.join(memoHome, 'sessions', taskId, 'segments.jsonl');
  if (!existsSync(file)) return excludeIds?.size ? new Set() : null;
  return new Set(readSegmentFile(file).segments.filter(seg => !excludeIds?.has(seg.id) && usableSegment(seg, policy)
    && (asOfMs === null || !seg.createdAt || Date.parse(seg.createdAt) <= asOfMs)).map(seg => seg.id));
}

export function unsupportedCapture(record, liveIds) {
  if (!liveIds || record.source?.agent !== 'capture') return false;
  const ids = (record.tags ?? []).filter(t => typeof t === 'string' && t.startsWith('from-segment:'))
    .map(tag => tag.slice('from-segment:'.length));
  return ids.length > 0 && !ids.some(id => liveIds.has(id));
}
