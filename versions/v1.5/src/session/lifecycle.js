// session/lifecycle.js — 会话临时库生命周期（v0.6 W2，契约：docs/plans/v0.6-memory-quality-and-session.md §2.2/§2.3）
// session 是「可丢弃、可晋升」的中间层：scope 前缀 session:<id>，只有 state/checkpoint 与
// 白名单 kind（decision/gotcha）有意义；close 时白名单晋升主库，其余 tombstone。
// 本模块只做数据层，不自动触发（不做自动建库/自动压缩/自动关闭）。

import { randomBytes } from 'node:crypto';
import {
  readdirSync, readFileSync, existsSync, mkdirSync, writeFileSync,
  renameSync, statSync,
} from 'node:fs';
import path from 'node:path';
import { systemClock } from '../core/clock.js';
import { coded } from '../core/errors.js';
import { parseJsonl } from '../core/jsonl.js';
import { itemsFileName, scopeFromItemsFileName } from '../config/paths.js';
import { withLockSync } from '../storage/lock.js';
import { appendAuditedEventSync } from '../storage/audit.js';
import { MEMO_DIR_MODE, MEMO_FILE_MODE } from '../config/perms.js';
import { readTaskObject, listTaskMetas, readUnifiedTaskMeta, syncTaskMeta } from './task-meta.js';
// 只取形状常量，scope-state.js 无反向依赖（无循环）
import { SCOPE_PATTERN } from '../core/scope-state.js';

/** session scope 前缀 */
export const SESSION_PREFIX = 'session:';

/** session 下禁止写入的 kind（临时库里 fact 没有意义：close 时不会被晋升，等于写了就丢） */
export const SCRATCH_FORBIDDEN_KINDS = new Set(['fact']);

/** session scope 门禁（E_INVALID_ARG；label 为「函数名: 参数名 必须…」前缀，逐字拼进错误文本） */
function requireSessionScope(label, scope) {
  if (!isSessionScope(scope)) {
    throw coded('E_INVALID_ARG', `${label} ${SESSION_PREFIX}<id>，收到 ${JSON.stringify(scope)}`);
  }
}

/**
 * 本地时间戳串：yyyymmdd-HHMMSS；withSeconds=false → yyyymmdd-HHmm（createSessionId 的粒度）。
 * removeSession 的回收站目录名与 ledger.archiveTask 的归档目录名共用同一口径（ledger 引此实现）。
 * @param {number} nowMs
 * @param {boolean} [withSeconds=true]
 * @returns {string}
 */
export function formatSessionStamp(nowMs, withSeconds = true) {
  const d = new Date(nowMs);
  const p2 = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}`
    + `-${p2(d.getHours())}${p2(d.getMinutes())}${withSeconds ? p2(d.getSeconds()) : ''}`;
}

/**
 * 生成 session id：YYYYMMDD-HHmm-<4hex>（hex 来自 crypto.randomBytes，同一分钟内也不撞）。
 * @param {{nowMs?: Function}} [clock] 时钟端口（测试可注入固定值）
 * @returns {string}
 */
export function createSessionId(clock = systemClock) {
  const stamp = formatSessionStamp(clock.nowMs ? clock.nowMs() : Date.now(), false);
  const hex = randomBytes(2).toString('hex');
  return `${stamp}-${hex}`;
}

/**
 * 判断 scope 是否是 session 临时库。
 * @param {string} scope
 * @returns {boolean}
 */
export function isSessionScope(scope) {
  return typeof scope === 'string' && scope.startsWith(SESSION_PREFIX)
    && scope.length > SESSION_PREFIX.length;
}

/**
 * 写入门禁：session scope 下禁 fact（E_SCRATCH_KIND_FORBIDDEN）；
 * 且禁止普通写入 subject=session & predicate=meta（E_SESSION_META_PROTECTED，对抗审核 B-02：
 * 伪造 meta 可把 close 晋升重定向到任意库——meta 真相移到记忆流之外后，
 * 记忆流里的 meta 只允许 lifecycle 内部写，走 opts.internal 旁路）。
 * @param {string} scope
 * @param {string} kind
 * @param {{internal?: boolean, input?: object}} [opts] internal=true 为 lifecycle 自身写 meta 的旁路
 */
export function assertWritableKind(scope, kind, opts = {}) {
  if (!isSessionScope(scope)) return;
  if (!opts.internal && opts.input
    && opts.input.subject === 'session' && opts.input.predicate === 'meta') {
    throw coded('E_SESSION_META_PROTECTED',
      `session meta（subject=session & predicate=meta）是生命周期内部记录，普通写入被禁止` +
      `（防伪造 meta 重定向晋升目标）；请通过 session start / close 管理。`);
  }
  if (SCRATCH_FORBIDDEN_KINDS.has(kind)) {
    throw coded('E_SCRATCH_KIND_FORBIDDEN',
      `session scope (${scope}) 下禁止写 kind=${kind}：临时库里的 fact 不会被晋升，` +
      `close 时只保留 decision/gotcha。要写长期事实请写主库。`);
  }
}

// B-02：晋升目标优先取登记文件，防止记忆流中伪造的 meta 重定向晋升。
// B-03：状态、展示和绑定统一读 task-meta.js，任一侧关闭即拒写。

/** 登记文件路径：<memoHome>/sessions/<sessionId>.json */
export function sessionRegistryPath(memoHome, sessionId) {
  return path.join(memoHome, 'sessions', `${sessionId}.json`);
}

/** 读登记文件；scope 非 session / 文件缺失 / 损坏 → null（缺失按 open 处理） */
export function readSessionRegistry(memoHome, scope) {
  if (!isSessionScope(scope)) return null;
  return readTaskObject(sessionRegistryPath(memoHome, scope.slice(SESSION_PREFIX.length)));
}

/** 写/覆盖登记文件（startSession 与 close 用） */
export function writeSessionRegistry(memoHome, scope, data) {
  requireSessionScope('writeSessionRegistry: scope 必须是', scope);
  const file = sessionRegistryPath(memoHome, scope.slice(SESSION_PREFIX.length));
  mkdirSync(path.dirname(file), { recursive: true, mode: MEMO_DIR_MODE });
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { mode: MEMO_FILE_MODE });
  return file;
}

/** 增量更新登记文件（如 close 置 status='closed'）；无登记文件 → 返回 null 不新建 */
export function updateSessionRegistry(memoHome, scope, patch) {
  const cur = readSessionRegistry(memoHome, scope);
  if (!cur) return null;
  return writeSessionRegistry(memoHome, scope, { ...cur, ...patch });
}

/**
 * 解析 close 的晋升目标（parentScope）：登记文件优先；文件缺失回落 meta，
 * 回落时只接受非 session 型且匹配 SCOPE_PATTERN 的 parentScope（对抗 B-02 重定向）。
 * @returns {{parentScope: string|null, source: 'registry'|'meta-fallback'|'none'}}
 */
export function resolveParentScope(memoHome, scope, meta) {
  const reg = readSessionRegistry(memoHome, scope);
  if (reg && typeof reg.parentScope === 'string' && SCOPE_PATTERN.test(reg.parentScope)) {
    return { parentScope: reg.parentScope, source: 'registry' };
  }
  const ps = meta?.parentScope;
  if (typeof ps === 'string' && !isSessionScope(ps) && SCOPE_PATTERN.test(ps)) {
    return { parentScope: ps, source: 'meta-fallback' };
  }
  return { parentScope: null, source: 'none' };
}

// 登记或账本任一进入 closing/closed 即拒写。无元数据的旧任务仍兼容普通写入。
export function assertSessionOpen(memoHome, scope) {
  if (!isSessionScope(scope)) return;
  if (['closed', 'closing'].includes(readUnifiedTaskMeta(memoHome, scope.slice(SESSION_PREFIX.length))?.meta.status)) {
    throw coded('E_SESSION_CLOSED',
      `任务库 ${scope} 已关闭，不再接受写入；被 close 后写入的记录既不会晋升也不会被清理。` +
      `请用 memory_session_start 新建任务库，或把当前 scope 切回主库。`);
  }
}

/**
 * 从记录集合里取 session meta（subject=session & predicate=meta 的最后一个版本）。
 * @param {Iterable<object>} records
 * @returns {object|null} 解析后的 meta JSON；无 → null
 */
function readMetaFrom(records) {
  let last = null;
  for (const r of records) {
    if (r.subject === 'session' && r.predicate === 'meta') {
      if (!last || (r.createdAt ?? '') >= (last.createdAt ?? '')) last = r;
    }
  }
  if (!last) return null;
  try {
    const parsed = JSON.parse(last.value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 入口 service 必须绑定主库。工厂由调用方注入，避免 lifecycle → service → write-path 的环。
 * @returns {Promise<{scope: string, meta: object, parentScope: string}>}
 */
export async function startSession({
  service, title, repo, clock = systemClock, sessionScope, serviceFactory,
}) {
  if (!service) throw coded('E_INVALID_ARG', 'startSession: service is required');
  if (sessionScope !== undefined) requireSessionScope('startSession: sessionScope 必须形如', sessionScope);
  // 对抗审核 B1（session-in-session 静默丢数据）：入口 service 绑定的是 session scope 时，
  // parentScope 会指向 session 自身，close 晋升写回自身后被 tombstone 循环当场丢弃。
  // 直接拒绝——要求用绑定主库（repo:/dir:）的服务执行 session start。
  if (isSessionScope(service.scope)) {
    throw coded('E_INVALID_ARG',
      `startSession: 入口 service 绑定的是 session scope (${service.scope})，不能作为晋升目标；` +
      `请用绑定主库（repo:/dir:）的服务执行 session start`);
  }
  const id = sessionScope ? sessionScope.slice(SESSION_PREFIX.length) : createSessionId(clock);
  const scope = SESSION_PREFIX + id;
  if (typeof serviceFactory !== 'function') {
    throw coded('E_INVALID_ARG',
      'startSession: 未提供 serviceFactory；生成新 session 需要工厂来现开 session-scoped 服务' +
      '（请传 serviceFactory，或直接传 sessionScope 让调用方自行绑定）');
  }
  const svc = await serviceFactory({ memoHome: service.memoHome, scope, clock });
  const parentScope = service.scope;
  const meta = {
    id, title: title ?? '', startedAt: clock.now(), cwd: process.cwd(), repo: repo ?? null, status: 'open', parentScope,
  };
  try {
    await svc.write({
      text: `session ${id}${title ? `: ${title}` : ''} 开始`,
      kind: 'state',
      subject: 'session',
      predicate: 'meta',
      value: JSON.stringify(meta),
      source: { agent: 'cli' },
      _sessionInternal: true, // 内部旁路：meta 只允许 lifecycle 写（E_SESSION_META_PROTECTED）
    });
    // 真相源（B-02）：parentScope/status 写进记忆流之外的登记文件，close 以此为准
    const patch = { ...meta, titleHistory: [{ title: meta.title, at: meta.startedAt }] };
    syncTaskMeta({ memoHome: service.memoHome, taskId: id, patch, clock, writeRegistry: true });
  } finally {
    await svc.close();
  }
  return { scope, meta, parentScope };
}

/** 状态实时合并，计数仍含 superseded 历史记录，不含墓碑。 */
export function sessionStatus({ service }) {
  if (!service) throw coded('E_INVALID_ARG', 'sessionStatus: service is required');
  requireSessionScope('sessionStatus: service.scope 必须是', service.scope);
  const { scope, memoHome, _records } = service;
  const sessionId = scope.slice(SESSION_PREFIX.length);
  const current = readUnifiedTaskMeta(memoHome, sessionId)?.meta;
  const meta = readMetaFrom(_records.values()) ?? (current ? { id: sessionId } : null);
  // 只同步公共字段，避免把宿主会话列表写回记忆流或交接文档。
  if (current) {
    for (const key of ['title', 'parentScope', 'repo', 'cwd', 'startedAt', 'status', 'closedAt']) {
      if (current[key] != null) meta[key] = current[key];
    }
  }
  let checkpoints = 0;
  let facts = 0;
  let lastCheckpointAt = null;
  for (const r of _records.values()) {
    if (r.status === 'tombstoned' || (r.subject === 'session' && r.predicate === 'meta')) continue;
    if (r.subject === 'session' && r.predicate === 'checkpoint') {
      checkpoints++;
      if ((r.createdAt ?? '') > (lastCheckpointAt ?? '')) lastCheckpointAt = r.createdAt;
    } else facts++;
  }
  return { scope, sessionId, meta, checkpoints, facts, lastCheckpointAt, status: meta?.status ?? 'unknown' };
}

/** 只报告超过年龄阈值的 open 会话，不自动关闭。 */
export function sweepSessions({ service, memoHome, olderThanMs, clock = systemClock }) {
  const home = memoHome ?? service?.memoHome;
  if (!home) throw coded('E_INVALID_ARG', 'sweepSessions: memoHome is required');
  if (!Number.isFinite(olderThanMs) || olderThanMs <= 0) {
    throw coded('E_INVALID_ARG', `sweepSessions: olderThanMs must be positive ms, got ${olderThanMs}`);
  }
  const itemsDir = path.join(home, 'items');
  const nowMs = clock.nowMs();
  const candidates = [];
  let scanned = 0;
  if (!existsSync(itemsDir)) return { scanned, candidates };
  for (const name of readdirSync(itemsDir)) {
    const scope = scopeFromItemsFileName(name);
    if (!scope || !isSessionScope(scope)) continue;
    scanned++;
    // 两份元数据都不可用时，兼容仅在记忆流中登记的早期会话。
    const info = readUnifiedTaskMeta(home, scope.slice(SESSION_PREFIX.length))?.meta
      ?? readMetaFrom(parseJsonl(readFileSync(path.join(itemsDir, itemsFileName(scope)), 'utf8')).records);
    if (!info || info.status !== 'open' || !info.startedAt) continue;
    const ageMs = nowMs - Date.parse(info.startedAt);
    if (!Number.isFinite(ageMs) || ageMs < olderThanMs) continue;
    candidates.push({
      scope,
      sessionId: info.id ?? scope.slice(SESSION_PREFIX.length),
      title: info.title ?? '',
      startedAt: info.startedAt,
      ageMs,
    });
  }
  return { scanned, candidates };
}

/** items/<scope>.jsonl 里 status==='active' 的行数；文件缺失/坏行按 0 处理 */
function countActiveRecords(itemsPath) {
  try {
    return parseJsonl(readFileSync(itemsPath, 'utf8')).records.filter((r) => r.status === 'active').length;
  } catch { /* 文件缺失等 → 0 */ }
  return 0;
}

/** 只读任务列表。保留旧版 records 的 active 行计数与 items 修改时间排序。 */
export function listSessions({ memoHome }) {
  if (!memoHome) throw coded('E_INVALID_ARG', 'listSessions: memoHome is required');
  const tasks = [];
  for (const meta of listTaskMetas(memoHome)) {
    const id = meta.id;
    const scope = SESSION_PREFIX + id;
    const itemsPath = path.join(memoHome, 'items', itemsFileName(scope));
    // updatedAt：优先真相层文件 mtime（写入越晚越新），缺失回落 startedAt
    let updatedAt = typeof meta.startedAt === 'string' ? meta.startedAt : '';
    try {
      updatedAt = statSync(itemsPath).mtime.toISOString();
    } catch { /* items 缺失回落 */ }
    tasks.push({
      scope, id, parentScope: meta.parentScope, repo: meta.repo, title: meta.title || id,
      status: meta.status ?? 'unknown', startedAt: meta.startedAt, closedAt: meta.closedAt,
      records: countActiveRecords(itemsPath), updatedAt,
    });
  }
  tasks.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  return { tasks };
}

/** 改名后同步已有账本。title 去首尾空白后须 1..80 字符且不含换行。 */
export function renameSession({ memoHome, scope, title, clock = systemClock }) {
  if (!memoHome) throw coded('E_INVALID_ARG', 'renameSession: memoHome is required');
  requireSessionScope('renameSession: scope 必须形如', scope);
  if (typeof title !== 'string') {
    throw coded('E_INVALID_ARG', `renameSession: title 必须是非空字符串，收到 ${typeof title}`);
  }
  const trimmed = title.trim();
  if (trimmed.length === 0 || trimmed.length > 80 || /[\n\r]/.test(trimmed)) {
    throw coded('E_INVALID_ARG',
      `renameSession: title 去首尾空白后须 1..80 字符且不含换行，收到长度 ${trimmed.length}`);
  }
  const cur = readSessionRegistry(memoHome, scope);
  if (!cur) {
    throw coded('E_NOT_FOUND', `renameSession: session ${scope} 不存在（sessions/<id>.json 缺失或损坏）`);
  }
  const previous = typeof cur.title === 'string' ? cur.title : '';
  const taskId = scope.slice(SESSION_PREFIX.length);
  const history = readUnifiedTaskMeta(memoHome, taskId).meta.titleHistory ?? [];
  const patch = { title: trimmed, titleHistory: [...history, { title: trimmed, at: clock.now() }] };
  if (existsSync(path.join(memoHome, 'sessions', taskId, 'meta.json'))) {
    syncTaskMeta({ memoHome, taskId, patch });
  } else writeSessionRegistry(memoHome, scope, { ...cur, ...patch });
  return { scope, title: trimmed, previous };
}

/** 删除预览和实际移动共用同一组存在性与文件类型检查。 */
export function listTaskRemovalPaths(memoHome, scope) {
  if (!memoHome) throw coded('E_INVALID_ARG', 'removeSession: memoHome is required');
  requireSessionScope('removeSession: scope 必须形如', scope);
  const sessionId = scope.slice(SESSION_PREFIX.length);
  const itemsPath = path.join(memoHome, 'items', itemsFileName(scope));
  const regPath = sessionRegistryPath(memoHome, sessionId);
  // 不能把 sessions 本身或其父目录作为待移动账本。
  if (!SCOPE_PATTERN.test(scope)) throw coded('E_INVALID_ARG', 'removeSession: 非法任务库 scope');
  const ledgerDir = path.join(memoHome, 'sessions', sessionId);
  const sources = [itemsPath, regPath].filter((p) => statSync(p, { throwIfNoEntry: false })?.isFile());
  if (statSync(ledgerDir, { throwIfNoEntry: false })?.isDirectory()) sources.push(ledgerDir);
  if (sources.length === 0) {
    throw coded('E_NOT_FOUND', `removeSession: session ${scope} 不存在（items 与 sessions 文件均缺失）`);
  }
  return sources;
}

export function removeSession({ memoHome, scope, clock = systemClock }) {
  if (!memoHome) throw coded('E_INVALID_ARG', 'removeSession: memoHome is required');
  requireSessionScope('removeSession: scope 必须是', scope);
  return withLockSync(memoHome, () => {
    if (readUnifiedTaskMeta(memoHome, scope.slice(SESSION_PREFIX.length))?.meta.status === 'closing') {
      throw coded('E_SESSION_CLOSING', '任务正在关闭，不能删除');
    }
    return moveToTrash(memoHome, scope, clock);
  });
}

function moveToTrash(memoHome, scope, clock) {
  const sources = listTaskRemovalPaths(memoHome, scope);
  const movedTo = path.join(memoHome, 'trash', formatSessionStamp(clock.nowMs ? clock.nowMs() : Date.now()));
  mkdirSync(movedTo, { recursive: true });
  const files = [];
  for (const src of sources) {
    const dest = path.join(movedTo, path.basename(src));
    renameSync(src, dest);
    files.push(path.basename(src));
  }
  // 审计事件：与 store.appendEvent 同一条链（kind/seq/prevHash/hash）。
  // removeSession 是同步数据层 API（CLI/Web 直接调），这里用同步版链头读取，避免为一条事件改成 async。
  const ts = clock.now ? clock.now() : new Date().toISOString();
  appendAuditedEventSync(
    path.join(memoHome, 'events.jsonl'),
    { ts, op: 'session_remove', scope, id: null, detail: { movedTo } },
  );
  return { scope, movedTo, files };
}
