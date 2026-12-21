// 任务账本以 sessions/<taskId>/segments.jsonl 为追加式真相层，index.json 可重建。
// 同一转录的有效段半开区间互斥。追加与段墓碑共用 memoHome/.lock。

import {
  appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { clockMs, systemClock } from '../core/clock.js';
import { coded } from '../core/errors.js';
import { parseJsonl } from '../core/jsonl.js';
import { newId } from '../core/ids.js';
import { readSegmentFile } from './segment-view.js';
import { withLock } from '../storage/lock.js';
import { readUnifiedTaskMeta, syncTaskMeta } from './task-meta.js';
import { formatSessionStamp } from './lifecycle.js';

/** index.json 的版本号（结构变更时递增） */
export const INDEX_VERSION = 1;

/** segments.jsonl 文件名 */
const SEGMENTS_FILE = 'segments.jsonl';
/** index.json 文件名 */
const INDEX_FILE = 'index.json';
/** 段记录上限（SPEC §2；appendSegment 只校验结构性字段，截断由 capture 负责） */
export const SEGMENT_LIMITS = Object.freeze({
  summary: 400,
  factItem: 200,
  facts: 12,
  decisions: 8,
  gotchas: 8,
  pendingJobs: 8,
  files: 20,
  nextSteps: 5,
});

function requireMemoHome(memoHome) {
  if (typeof memoHome !== 'string' || memoHome === '') {
    throw coded('E_INVALID_ARG', `memoHome 必须是非空字符串，收到 ${JSON.stringify(memoHome)}`);
  }
}

/** taskId 只允许单段目录名（防路径穿越 / 绝对路径） */
function requireTaskId(taskId) {
  if (typeof taskId !== 'string' || taskId === '' || taskId === '.' || taskId === '..'
    || /[/\\\0]/.test(taskId)) {
    throw coded('E_INVALID_ARG', `taskId 必须是单段目录名，收到 ${JSON.stringify(taskId)}`);
  }
}

function taskDir(memoHome, taskId) {
  requireMemoHome(memoHome);
  requireTaskId(taskId);
  return path.join(memoHome, 'sessions', taskId);
}

// 登记文件、账本元数据、段或索引任一存在即可读取旧任务。写入另行校验。
export function taskExists(memoHome, taskId) {
  const dir = taskDir(memoHome, taskId);
  return existsSync(path.join(dir, 'meta.json'))
    || existsSync(path.join(dir, 'segments.jsonl'))
    || existsSync(path.join(dir, 'index.json'))
    || existsSync(path.join(memoHome, 'sessions', `${taskId}.json`));
}

// 返回段真相层路径，校验 taskId 为单段目录名。
export function segmentsFile(memoHome, taskId) {
  return path.join(taskDir(memoHome, taskId), SEGMENTS_FILE);
}

/** index.json 绝对路径（内部用） */
function indexFilePath(memoHome, taskId) {
  return path.join(taskDir(memoHome, taskId), INDEX_FILE);
}

/** 段记录结构性校验：区间合法 + anchor 指向真实文件 + summary 非空（SPEC §2 不变式） */
function validateSegment(segment) {
  if (!segment || typeof segment !== 'object' || Array.isArray(segment)) {
    throw coded('E_INVALID_ARG', `appendSegment: segment 必须是对象，收到 ${typeof segment}`);
  }
  const { fromSeq, toSeq, anchor, summary } = segment;
  if (!Number.isInteger(fromSeq) || !Number.isInteger(toSeq)) {
    throw coded('E_INVALID_ARG',
      `appendSegment: fromSeq/toSeq 必须是整数，收到 ${JSON.stringify(fromSeq)} / ${JSON.stringify(toSeq)}`);
  }
  if (fromSeq < 0 || fromSeq >= toSeq) {
    throw coded('E_INVALID_ARG', `appendSegment: 需要 0 <= fromSeq < toSeq，收到 [${fromSeq}, ${toSeq})`);
  }
  if (!anchor || typeof anchor !== 'object' || Array.isArray(anchor)
    || typeof anchor.path !== 'string' || anchor.path === '') {
    throw coded('E_INVALID_ARG', 'appendSegment: anchor 必填且必须指向真实文件（anchor.path 非空字符串）');
  }
  if (typeof summary !== 'string' || summary.trim() === '') {
    throw coded('E_INVALID_ARG', 'appendSegment: summary 必填且非空（规则模式也要有兜底摘要）');
  }
}

export function readSegments({ memoHome, taskId } = {}) {
  return readSegmentFile(segmentsFile(memoHome, taskId));
}

// 追加墓碑并重建索引。重复撤销幂等，未知 id 报 E_SEGMENT_NOT_FOUND。
export async function deleteSegment({ memoHome, taskId, id, reason = '', clock = systemClock, checkActive } = {}) {
  requireMemoHome(memoHome);
  requireTaskId(taskId);
  if (typeof id !== 'string' || id === '') {
    throw coded('E_INVALID_ARG', `deleteSegment: id 必须是非空字符串，收到 ${JSON.stringify(id)}`);
  }
  return withLock(memoHome, async () => {
    const { segments } = readSegments({ memoHome, taskId });
    checkActive?.();
    const target = segments.find((s) => s.id === id);
    if (!target) {
      // 可能是已删除（墓碑已存在）：区分「从未存在」与「已删」。
      const raw = existsSync(segmentsFile(memoHome, taskId))
        ? readFileSync(segmentsFile(memoHome, taskId), 'utf8')
        : '';
      const already = parseJsonl(raw).records.some(
        (r) => r.kind === 'segment-tombstone' && r.id === id,
      );
      if (already) return { id, alreadyDeleted: true };
      throw coded('E_SEGMENT_NOT_FOUND', `deleteSegment: 段 ${id} 不存在`);
    }
    const file = segmentsFile(memoHome, taskId);
    appendFileSync(file, JSON.stringify({
      kind: 'segment-tombstone',
      id,
      taskId,
      deletedAt: clock.now(),
      reason: typeof reason === 'string' ? reason : '',
    }) + '\n');
    const next = segments.filter((s) => s.id !== id);
    writeIndex(memoHome, taskId, buildIndex(next, clock));
    return { id, alreadyDeleted: false };
  });
}

// 合并相邻或重叠的半开区间，结果升序。
function mergeCovered(segments) {
  const ranges = segments
    .map((s) => [s.fromSeq, s.toSeq])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [];
  for (const [from, to] of ranges) {
    const last = out[out.length - 1];
    if (last && from <= last[1]) {
      if (to > last[1]) last[1] = to;
    } else {
      out.push([from, to]);
    }
  }
  return out;
}

// 固定键顺序和时钟，保证重建结果逐字节一致。
function buildIndex(segments, clock) {
  return {
    version: INDEX_VERSION,
    builtAt: clock.now(),
    segments: segments.map((s) => ({
      id: typeof s.id === 'string' ? s.id : null,
      fromSeq: s.fromSeq,
      toSeq: s.toSeq,
      createdAt: typeof s.createdAt === 'string' ? s.createdAt : null,
      mode: typeof s.mode === 'string' ? s.mode : 'rules',
      quarantined: s.quarantined === true,
    })),
    coveredSeqs: mergeCovered(segments),
  };
}

/** 原子写 index.json：先写 .tmp 再 rename（同目录，rename 是原子的） */
function writeIndex(memoHome, taskId, index) {
  const file = indexFilePath(memoHome, taskId);
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(index, null, 2) + '\n');
  renameSync(tmp, file);
  return index;
}

// 从段文件重建派生索引。
export function rebuildIndex({ memoHome, taskId, clock = systemClock } = {}) {
  const { segments } = readSegments({ memoHome, taskId });
  return writeIndex(memoHome, taskId, buildIndex(segments, clock));
}

// 派生索引缺失或损坏时返回 null。
export function readIndex({ memoHome, taskId } = {}) {
  const file = indexFilePath(memoHome, taskId);
  if (!existsSync(file)) return null;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return parsed;
}

/**
 * 锚有效性判定（B9，唯一实现——coveredSeqs / staleSegmentIds / expand.js 都走这里）：
 * 一个锚在该转录的当前内容下是否仍然有效。
 *   - 锚不带 generation（DSH / Codex / agy 的段、历史段）→ 恒为有效（行为不变）。
 *   - 锚带 generation：anchor.generation === generation 才可能有效（不同代际 = 文件开头被改写）。
 *   - 锚带 fromUuid：区间第一条 turn（seq === anchor.fromSeq）的 uuid 必须相等（越界即无效）。
 *   - 锚带 toUuid：区间最后一条 turn（seq === anchor.toSeq - 1，toSeq 是半开区间上界）的 uuid
 *     必须相等。
 * @param {object|null} anchor 段的 anchor（{path, fromSeq, toSeq, generation?, fromUuid?, toUuid?}）
 * @param {{generation?: string, turns?: Array<{turn: object, seq: number}>}} ctx
 *   turns 是 capture.js 的 turnsWithSeq(turns) 结果（capture 与 expand 必须传同一种形状）；
 *   按 seq 查找（而非按下标），对 agy 这类序号有洞的转录同样成立。
 * @returns {boolean}
 */
export function anchorStillValid(anchor, { generation, turns } = {}) {
  if (!anchor || typeof anchor !== 'object' || Array.isArray(anchor)) return true;
  if (typeof anchor.generation !== 'string' || anchor.generation === '') return true;
  if (anchor.generation !== generation) return false;
  const seqd = Array.isArray(turns) ? turns : [];
  const turnAtSeq = (seq) => (Number.isInteger(seq) && seq >= 1
    ? seqd.find((x) => x && x.seq === seq)?.turn
    : undefined);
  if (typeof anchor.fromUuid === 'string' && anchor.fromUuid !== '') {
    const first = turnAtSeq(anchor.fromSeq);
    if (!first || first.uuid !== anchor.fromUuid) return false;
  }
  if (typeof anchor.toUuid === 'string' && anchor.toUuid !== '') {
    const last = turnAtSeq(Number.isInteger(anchor.toSeq) ? anchor.toSeq - 1 : undefined);
    if (!last || last.uuid !== anchor.toUuid) return false;
  }
  return true;
}

/**
 * 锚在该 path 上、已失效（anchorStillValid 为假）的段 id 列表（B9）。
 * 与 coveredSeqs 用同一条有效性规则（anchorStillValid，不写第二份）。
 * @param {{memoHome: string, taskId: string, anchorPath: string,
 *          anchorGeneration?: string, anchorTurns?: Array<{turn: object, seq: number}>}} args
 * @returns {string[]}
 */
export function staleSegmentIds({ memoHome, taskId, anchorPath, anchorGeneration, anchorTurns } = {}) {
  requireMemoHome(memoHome);
  requireTaskId(taskId);
  if (typeof anchorPath !== 'string' || anchorPath === '') return [];
  const turns = Array.isArray(anchorTurns) ? anchorTurns : [];
  const { segments } = readSegments({ memoHome, taskId });
  const out = [];
  for (const s of segments) {
    if (!s || s?.anchor?.path !== anchorPath) continue;
    if (anchorStillValid(s.anchor, { generation: anchorGeneration, turns })) continue;
    if (typeof s.id === 'string' && s.id !== '') out.push(s.id);
  }
  return out;
}

// 按转录统计有效覆盖区间，避免 compact 或 rewind 后新内容被旧序号遮住。
export function coveredSeqs({ memoHome, taskId, anchorPath, anchorGeneration, anchorTurns } = {}) {
  // 真相是 segments.jsonl：index.json 只是派生缓存。若两者不一致（例如手动删了段文件、
  // 或上次写入中途崩溃），以段文件为准 —— 否则会「以为覆盖了」而静默漏捕获。
  const { segments, badLines } = readSegments({ memoHome, taskId });
  // 按转录过滤（issue #223 端到端）：段序号是每条转录独立的，换绑转录后旧行
  // 「任务级合并覆盖」会把新转录的 turn 1..N 全判成已捕获（skipped=1 静默漏掉）。
  // 带 anchorPath 时只合并锚在该转录文件上的段；此时 index 快路径不适用（它只有任务级合并区间）。
  if (typeof anchorPath === 'string' && anchorPath !== '') {
    let scoped = segments.filter((s) => s?.anchor?.path === anchorPath);
    if (anchorGeneration !== undefined || anchorTurns !== undefined) {
      const turns = Array.isArray(anchorTurns) ? anchorTurns : [];
      scoped = scoped.filter((s) => anchorStillValid(s.anchor, { generation: anchorGeneration, turns }));
    }
    return mergeCovered(scoped);
  }
  const fromSegments = mergeCovered(segments);
  const idx = readIndex({ memoHome, taskId });
  const idxCovered = idx && Array.isArray(idx.coveredSeqs) ? idx.coveredSeqs.length : 0;
  if (segments.length === 0 && badLines === 0 && idxCovered > 0) {
    // 段文件空了但索引还在 → 索引不可信，按「未覆盖」处理，让 capture 重新折
    return [];
  }
  if (idx && Array.isArray(idx.coveredSeqs) && idxCovered === fromSegments.length) {
    return idx.coveredSeqs
      .filter((r) => Array.isArray(r) && Number.isFinite(r[0]) && Number.isFinite(r[1]) && r[0] < r[1])
      .map((r) => [r[0], r[1]]);
  }
  return fromSegments;
}

// 手动绑定主会话，保留已有会话列表。任务必须已存在。
export function bindSession({ memoHome, taskId, hostSessionId, clock = systemClock } = {}) {
  requireMemoHome(memoHome);
  requireTaskId(taskId);
  if (typeof hostSessionId !== 'string' || hostSessionId.trim() === '') {
    throw coded('E_INVALID_ARG', 'bindSession: hostSessionId 必须是非空字符串');
  }
  const sid = hostSessionId.trim();
  if (/[\r\n\0]/.test(sid) || sid.length > 200) {
    throw coded('E_INVALID_ARG', 'bindSession: hostSessionId 含非法字符或超长（>200）');
  }
  if (!taskExists(memoHome, taskId)) {
    throw coded('E_NOT_FOUND', `bindSession: 任务 ${taskId} 不存在（sessions/ 下无账本与登记文件）`);
  }
  const previous = readUnifiedTaskMeta(memoHome, taskId)?.meta.hostSessionId ?? null;
  const { meta, ledgerMetaFile } = syncTaskMeta({
    memoHome, taskId, clock, patch: { hostSessionId: sid, boundAt: new Date(clockMs(clock)).toISOString() },
  });
  return { file: ledgerMetaFile, previous, meta };
}

/**
 * 读任务关联的全部宿主会话（`hostSessionIds` + 旧字段 `hostSessionId`）。
 * 去重、保序（主会话在前），非法/空值忽略；meta 缺失返回 []。
 * @param {string} memoHome
 * @param {string} taskId
 * @returns {string[]}
 */
export function readBoundSessionIds(memoHome, taskId) {
  const meta = readUnifiedTaskMeta(memoHome, taskId)?.meta;
  return boundIds(meta);
}

function boundIds(meta) {
  if (!meta) return [];
  const { hostSessionId: primary, hostSessionIds: ids } = meta;
  return primary ? [primary, ...ids.filter((id) => id !== primary)] : ids;
}

// 自动登记仅追加，不覆盖已有主会话，任务已关闭或删除时跳过。
export function rememberSession({ memoHome, taskId, hostSessionId, expectedStartedAt, clock = systemClock } = {}) {
  requireMemoHome(memoHome);
  requireTaskId(taskId);
  const sid = typeof hostSessionId === 'string' ? hostSessionId.trim() : '';
  const current = readUnifiedTaskMeta(memoHome, taskId);
  const ids = boundIds(current?.meta);
  if (!current || current.meta.status !== 'open'
      || (expectedStartedAt !== undefined && current.meta.startedAt !== expectedStartedAt)
      || !sid || /[\r\n\0]/.test(sid) || sid.length > 200) {
    return { added: false, ids };
  }
  const added = !ids.includes(sid);
  if (!added && current.hasLedgerMeta) return { added, ids };
  if (added) ids.push(sid);
  syncTaskMeta({
    memoHome, taskId, clock, patch: { hostSessionIds: ids, hostSessionId: current.meta.hostSessionId || sid },
  });
  return { added, ids };
}

// 锁内校验任务、判重、追加并重建索引。只允许手工创建无元数据的账本。
// 重写转录可用 staleSegmentIds 豁免旧区间，成功后由 capture 追加墓碑。
export async function appendSegment({ memoHome, taskId, segment, clock = systemClock, staleSegmentIds, signal, allowCreate = false, checkActive } = {}) {
  requireMemoHome(memoHome);
  requireTaskId(taskId);
  validateSegment(segment);

  return withLock(memoHome, async () => {
    if (signal?.aborted) throw coded('E_ABORTED', '捕获已取消');
    checkActive?.();
    const current = readUnifiedTaskMeta(memoHome, taskId);
    if (!current && !allowCreate) throw coded('E_NOT_FOUND', '任务已移除或不存在');
    if (['closed', 'closing'].includes(current?.meta.status)) throw coded('E_SESSION_CLOSED', '任务已关闭或正在关闭');
    const { segments } = readSegments({ memoHome, taskId });
    const fromSeq = segment.fromSeq;
    const toSeq = segment.toSeq;
    // 半开区间相交：a.from < b.to && b.from < a.to。
    // 重叠守卫按转录锚过滤（issue #223 端到端）：段序号是每条转录独立的，任务换绑转录后
    // 新转录的 [1,N) 与旧转录的 [1,M) 不算重叠；只有锚在同一转录文件上的段才互斥。
    // 锚缺失（无 anchor.path）时保持旧行为：与全部段比（保守，防重复捕获）。
    // B9：失效旧段（staleSegmentIds 里的 id）跳过守卫——转录改写后从新内容重计数。
    const incomingPath = segment?.anchor?.path;
    const sameTranscript = (ex) =>
      typeof incomingPath === 'string' && incomingPath !== ''
        ? ex?.anchor?.path === incomingPath || ex?.anchor?.path == null
        : true;
    const stale = Array.isArray(staleSegmentIds)
      ? new Set(staleSegmentIds.filter((x) => typeof x === 'string' && x !== ''))
      : null;
    for (const ex of segments) {
      if (stale && typeof ex.id === 'string' && stale.has(ex.id)) continue;
      if (!sameTranscript(ex)) continue;
      if (fromSeq < ex.toSeq && ex.fromSeq < toSeq) {
        throw coded('E_ALREADY_CAPTURED',
          `区间 [${fromSeq}, ${toSeq}) 与已有段 ${ex.id ?? '<no-id>'} [${ex.fromSeq}, ${ex.toSeq}) 重叠，` +
          '该段已被捕获（E_ALREADY_CAPTURED）；重复 capture 是幂等的。');
      }
    }

    // 归一化键顺序：段文件一行一段，键序固定便于人工排查
    const record = {
      id: typeof segment.id === 'string' && segment.id !== '' ? segment.id : newId(clockMs(clock)),
      taskId: typeof segment.taskId === 'string' && segment.taskId !== '' ? segment.taskId : taskId,
      fromSeq,
      toSeq,
      createdAt: typeof segment.createdAt === 'string' && segment.createdAt !== ''
        ? segment.createdAt
        : clock.now(),
      source: segment.source ?? null,
      anchor: segment.anchor,
      summary: segment.summary,
      facts: Array.isArray(segment.facts) ? segment.facts : [],
      decisions: Array.isArray(segment.decisions) ? segment.decisions : [],
      gotchas: Array.isArray(segment.gotchas) ? segment.gotchas : [],
      pendingJobs: Array.isArray(segment.pendingJobs) ? segment.pendingJobs : [],
      files: Array.isArray(segment.files) ? segment.files : [],
      nextSteps: Array.isArray(segment.nextSteps) ? segment.nextSteps : [],
      tokens: segment.tokens ?? null,
      trust: typeof segment.trust === 'string' ? segment.trust : 'T1',
      taint: Array.isArray(segment.taint) ? segment.taint : [],
      quarantined: segment.quarantined === true,
      mode: typeof segment.mode === 'string' ? segment.mode : 'rules',
    };
    // LLM 回落原因等扩展字段保留（不参与 index）
    if (typeof segment.fallbackReason === 'string' && segment.fallbackReason !== '') {
      record.fallbackReason = segment.fallbackReason;
    }

    const file = segmentsFile(memoHome, taskId);
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, JSON.stringify(record) + '\n');
    // 追加后再重建派生层：段文件是真相，index 即使写失败也可后续 rebuild
    const index = writeIndex(memoHome, taskId, buildIndex([...segments, record], clock));
    return { segment: record, index };
  });
}

// 归档只移动账本和登记文件，目标为 archive/<taskId>-<时间戳>/。
export async function archiveTask({ memoHome, taskId, clock = systemClock } = {}) {
  requireMemoHome(memoHome);
  requireTaskId(taskId);

  return withLock(memoHome, async () => {
    if (readUnifiedTaskMeta(memoHome, taskId)?.meta.status === 'closing') {
      throw coded('E_SESSION_CLOSING', '任务正在关闭，不能归档');
    }
    const dir = taskDir(memoHome, taskId);
    const metaFile = path.join(memoHome, 'sessions', `${taskId}.json`);
    const hasDir = existsSync(dir);
    const hasMeta = existsSync(metaFile);
    if (!hasDir && !hasMeta) {
      throw coded('E_NOT_FOUND', `archiveTask: 任务 ${taskId} 不存在（sessions/${taskId}/ 与 sessions/${taskId}.json 均缺失）`);
    }

    const name = `${taskId}-${formatSessionStamp(clockMs(clock))}`;
    const archiveRoot = path.join(memoHome, 'archive');
    mkdirSync(archiveRoot, { recursive: true });
    const dest = path.join(archiveRoot, name);

    // 先整目录 rename（内容原样保留），再把同级 meta 放进去
    if (hasDir) renameSync(dir, dest);
    else mkdirSync(dest, { recursive: true });
    if (hasMeta) {
      // 双源并存时不能用登记文件覆盖归档账本中的 hostSessionIds。
      const file = existsSync(path.join(dest, 'meta.json')) ? 'registry.json' : 'meta.json';
      renameSync(metaFile, path.join(dest, file));
    }

    return { movedTo: dest, name };
  });
}
