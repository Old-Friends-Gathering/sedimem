// 任务元数据只有两种磁盘布局。读取和枚举不补文件，只有显式生命周期操作才同步。
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { clockMs, systemClock } from '../core/clock.js';
import { coded } from '../core/errors.js';
import { parseJsonl } from '../core/jsonl.js';
import { itemsFileName } from '../config/paths.js';
import { MEMO_DIR_MODE, MEMO_FILE_MODE } from '../config/perms.js';
import { defaultPolicy } from '../config/policy.js';
import { isTrustLevel, effectiveTaint } from '../core/trust.js';
import { liveSegmentIds, unsupportedCapture } from './segment-view.js';
import { isSuspicious } from '../hygiene/suspicious.js';

const PUBLIC_FIELDS = ['id', 'parentScope', 'title', 'titleHistory', 'startedAt', 'closedAt', 'cwd', 'repo', 'status'];
const nonempty = (x) => typeof x === 'string' && x.trim() !== '';
const isObject = (x) => x && typeof x === 'object' && !Array.isArray(x);

function checkTaskId(taskId) {
  if (!nonempty(taskId) || taskId === '.' || taskId === '..' || /[/\\\0]/.test(taskId)) {
    throw coded('E_INVALID_ARG', 'taskId 必须是单段目录名');
  }
}

export function readTaskObject(file) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    return isObject(value) ? value : null;
  } catch { return null; }
}

function sources(memoHome, taskId) {
  checkTaskId(taskId);
  const dir = path.join(memoHome, 'sessions');
  const registryFile = path.join(dir, taskId + '.json');
  const ledgerMetaFile = path.join(dir, taskId, 'meta.json');
  return { registryFile, ledgerMetaFile, registry: readTaskObject(registryFile), ledger: readTaskObject(ledgerMetaFile) };
}

function hostId(value) {
  return nonempty(value) && value.length <= 200 && !/[\r\n\0]/.test(value) ? value.trim() : null;
}

function mergeMeta(taskId, registry, ledger, patch = {}) {
  const ordered = [patch, registry, ledger].filter(Boolean);
  // 外部字段留在各自文件，登记文件不能通过扩展字段覆盖账本的绑定信息。
  const meta = { ...ledger, ...patch, id: taskId, taskId };
  for (const key of ['parentScope', 'repo', 'cwd', 'startedAt', 'closedAt', 'updatedAt']) {
    meta[key] = ordered.find((src) => nonempty(src[key]))?.[key] ?? null;
  }
  const history = ordered.find(src => Array.isArray(src.titleHistory))?.titleHistory;
  if (history) meta.titleHistory = history;
  else delete meta.titleHistory;
  const titles = ordered.map((src) => src.title).filter(nonempty);
  meta.title = nonempty(patch.title) ? patch.title : titles.find((title) => title.trim() !== taskId) ?? titles[0] ?? '';
  // closed 不可逆，包括旧账本只有 closedAt 的情况。
  meta.status = meta.closedAt || ordered.some((src) => src.status === 'closed')
    ? 'closed' : ordered.some(src => src.status === 'closing') ? 'closing' : ordered.find((src) => nonempty(src.status))?.status;
  const ids = new Set();
  for (const src of [ledger, registry, patch]) {
    const list = Array.isArray(src?.hostSessionIds) ? src.hostSessionIds : [];
    for (const value of [...list, src?.hostSessionId]) {
      const id = hostId(value);
      if (id) ids.add(id);
    }
  }
  meta.hostSessionIds = [...ids];
  meta.hostSessionId = hostId(patch.hostSessionId) ?? hostId(ledger?.hostSessionId) ?? hostId(registry?.hostSessionId);
  return meta;
}

/** hasRegistry / hasLedgerMeta 表示对应文件可解析为对象。 */
export function readUnifiedTaskMeta(memoHome, taskId) {
  const { registryFile, ledgerMetaFile, registry, ledger } = sources(memoHome, taskId);
  if (!registry && !ledger) return null;
  return {
    meta: mergeMeta(taskId, registry, ledger),
    hasRegistry: !!registry, hasLedgerMeta: !!ledger, ledgerMetaFile, registryFile,
  };
}

function writeObject(file, data) {
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { mode: MEMO_FILE_MODE });
}

/** 账本保存宿主关联，登记文件只同步公共字段，保留旧版本的额外键。 */
export function syncTaskMeta({ memoHome, taskId, patch = {}, clock = systemClock, writeRegistry = false }) {
  const { registryFile, ledgerMetaFile, registry, ledger } = sources(memoHome, taskId);
  const meta = mergeMeta(taskId, registry, ledger, patch);
  meta.status ??= 'open';
  meta.startedAt ??= new Date(clockMs(clock)).toISOString();
  if (!meta.title && !registry && !ledger && !('title' in patch)) meta.title = taskId;
  mkdirSync(path.dirname(ledgerMetaFile), { recursive: true, mode: MEMO_DIR_MODE });
  writeObject(ledgerMetaFile, meta);
  if (writeRegistry || registry || existsSync(registryFile)) {
    const updated = { ...registry };
    for (const field of PUBLIC_FIELDS) updated[field] = meta[field];
    if (!registry || PUBLIC_FIELDS.some((key) => registry[key] !== updated[key])) {
      writeObject(registryFile, updated);
    }
  }
  return { meta, ledgerMetaFile, registryFile };
}

/** 只合并元数据，转录归属由 continuity 另行核对。 */
export function listTaskMetas(memoHome) {
  let entries;
  try { entries = readdirSync(path.join(memoHome, 'sessions'), { withFileTypes: true }); }
  catch { return []; }
  const ids = new Set();
  for (const entry of entries) {
    const id = entry.isDirectory() ? entry.name
      : entry.isFile() && entry.name.endsWith('.json') ? entry.name.slice(0, -5) : '';
    if (/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)) ids.add(id);
  }
  return [...ids].sort().map((id) => readUnifiedTaskMeta(memoHome, id)?.meta).filter(Boolean);
}

const suspicious = (text) => isSuspicious(text, defaultPolicy.suspiciousPatterns, {
  heuristics: defaultPolicy.suspiciousHeuristics,
});

/** checkpoint 不经过普通写入门禁，展示前对完整字段做检测，不能先截断再检查。 */
export function safeTaskText(value) {
  if (!nonempty(value)) return '';
  return suspicious(value) ? '[suspicious withheld]' : value;
}

const validDate = (s) => nonempty(s) && Number.isFinite(Date.parse(s));
const flagged = (tags) => Array.isArray(tags) && tags.includes('suspicious');

function parseCheckpoint(record) {
  let data;
  try { data = typeof record.value === 'string' ? JSON.parse(record.value) : record.value; } catch { return null; }
  if (!isObject(data)) return null;
  const list = (arr) => Array.isArray(arr) ? arr.filter(nonempty).map(safeTaskText) : [];
  return {
    trust: isTrustLevel(record.trust) ? record.trust : 'T2', taint: effectiveTaint(record), recordId: record.id,
    intent: safeTaskText(data.intent), currentState: safeTaskText(data.currentState),
    nextSteps: list(data.nextSteps), pendingJobs: list(data.pendingJobs),
    criticalContext: safeTaskText(data.criticalContext), errorsAndFixes: list(data.errorsAndFixes),
    files: list(data.files), recordedAt: [data.recordedAt, record.createdAt, record.validFrom].find(validDate),
  };
}

/** 先折叠再筛选，避免旧行因新版本被删、失效或可疑而重新出现。 */
export function readLatestSessionCheckpoint(memoHome, taskId, { asOfMs = null, policy, excludeIds } = {}) {
  checkTaskId(taskId);
  const result = { checkpoint: null, decisions: [], gotchas: [] };
  const file = path.join(memoHome, 'items', itemsFileName('session:' + taskId));
  let raw;
  try { raw = readFileSync(file, 'utf8'); } catch { return result; }
  const byId = new Map();
  for (const r of parseJsonl(raw).records) {
    if (!nonempty(r.id)) continue;
    if (asOfMs !== null) {
      const start = validDate(r.createdAt) ? r.createdAt : r.validFrom;
      if (validDate(start) && Date.parse(start) > asOfMs) continue;
      if (validDate(r.validFrom) && Date.parse(r.validFrom) > asOfMs) continue;
      // 关闭快照沿用原 createdAt，变更真正生效于 validTo。无时间的墓碑仍遮蔽旧行。
      if (validDate(r.validTo) && Date.parse(r.validTo) > asOfMs &&
          (r.status === 'superseded' || r.status === 'tombstoned' || r.tombstone || r.kind === 'tombstone')) {
        if (!byId.has(r.id) && ['superseded', 'tombstoned'].includes(r.status)) {
          byId.set(r.id, { ...r, status: 'active', validTo: null });
        }
        continue;
      }
    }
    byId.set(r.id, r);
  }
  const liveIds = liveSegmentIds(memoHome, taskId, asOfMs, policy, excludeIds);
  let latest = -Infinity;
  for (const record of byId.values()) {
    if (unsupportedCapture(record, liveIds) || record.status !== 'active' || record.tombstone || record.kind === 'tombstone'
      || record.suspicious || flagged(record.tags) || flagged(record.taint)) continue;
    const ms = Date.parse(validDate(record.createdAt) ? record.createdAt : record.validFrom);
    if (asOfMs !== null && (!Number.isFinite(ms) || ms > asOfMs
      || (record.validFrom != null && !(Date.parse(record.validFrom) <= asOfMs))
      || (record.validTo != null && !(asOfMs < Date.parse(record.validTo))))) continue;
    if (record.subject === 'session') {
      if (record.predicate !== 'checkpoint' || !Number.isFinite(ms) || ms < latest) continue;
      const checkpoint = parseCheckpoint(record);
      if (checkpoint) {
        latest = ms;
        result.checkpoint = checkpoint;
      }
    } else if (record.kind === 'decision' || record.kind === 'gotcha') {
      if (nonempty(record.text) && !suspicious(record.text)) {
        (record.kind === 'decision' ? result.decisions : result.gotchas).push(record);
      }
    }
  }
  return result;
}

/** 只给已选中的任务读取 checkpoint。跨库提示只需数量，不应加载其它项目正文。 */
export function listTaskSummaries(memoHome, { status = 'open', parentScope } = {}) {
  const tasks = [];
  let otherCount = 0;
  for (const meta of listTaskMetas(memoHome)) {
    if (status !== 'all' && meta.status !== status) continue;
    if (parentScope !== undefined && meta.parentScope !== parentScope) {
      otherCount++;
      continue;
    }
    const { id, repo, cwd, startedAt, hostSessionIds } = meta;
    const { checkpoint } = readLatestSessionCheckpoint(memoHome, id);
    const updatedAt = [meta.closedAt, checkpoint?.recordedAt, meta.updatedAt, startedAt]
      .filter(validDate).sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;
    tasks.push({
      id, scope: 'session:' + id, title: safeTaskText(meta.title) || id, status: meta.status ?? 'unknown',
      parentScope: meta.parentScope, repo, cwd, startedAt, updatedAt, hostSessionIds,
      checkpointTrust: checkpoint?.trust, checkpointTaint: checkpoint?.taint, checkpointRecordId: checkpoint?.recordId,
      currentState: checkpoint?.currentState ?? '', nextSteps: checkpoint?.nextSteps ?? [],
    });
  }
  const time = (t) => t.updatedAt ? Date.parse(t.updatedAt) : -Infinity;
  tasks.sort((a, b) => time(b) - time(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { tasks, otherCount };
}

export function listOpenTaskSummaries(memoHome, { parentScope } = {}) {
  return listTaskSummaries(memoHome, { parentScope }).tasks.map(({ status, ...task }) => task);
}
