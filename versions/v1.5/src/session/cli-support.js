// CLI 和 MCP 共用收官和晋升。session 层通过端口操作 service，避免反向依赖。
import path from 'node:path';
import { effectiveWriteCaps } from '../core/record.js';
import { coded } from '../core/errors.js';
import { defaultPolicy } from '../config/policy.js';
import { effectiveTaint, unionTaint, weakestTrust } from '../core/trust.js';
import { withLock } from '../storage/lock.js';
import { SESSION_PREFIX } from './lifecycle.js';
import { readLatestSessionCheckpoint, readUnifiedTaskMeta, safeTaskText, syncTaskMeta } from './task-meta.js';
import { readSegments } from './ledger.js';
import { liveSegmentIds, unsupportedCapture, usableSegment } from './segment-view.js';
import { briefJson } from './ledger-brief.js';
import { renderHandoff, writeHandoff } from './handoff.js';
import { maybeAutoCapture, resolveCallMetaSource, withCaptureTimeout } from './auto-capture.js';
import { detectHarnessEnv, AMBIGUOUS_HARNESS } from './harnesses.js';
import { materializeSegment } from './materialize.js';

export const PROMOTE_KINDS = new Set(['decision', 'gotcha']);

export async function forgetStaleRecords(service, { scope, segmentIds, checkActive }) {
  if (scope !== service.scope) throw coded('E_SCOPE_MISMATCH', '失效段与任务不匹配');
  const stale = new Set(segmentIds.map(id => 'from-segment:' + id));
  await service.refreshView();
  const live = liveSegmentIds(service.memoHome, scope.slice(SESSION_PREFIX.length), null, service.policy);
  for (const r of service._records.values()) {
    if (r.status !== 'active' || r.source?.agent !== 'capture') continue;
    const tags = r.tags.filter(tag => tag.startsWith('from-segment:'));
    if (tags.some(tag => stale.has(tag)) && (tags.every(tag => stale.has(tag)) || unsupportedCapture(r, live))) {
      checkActive?.();
      await service.forget({ id: r.id, reason: 'transcript-rewritten' });
    }
  }
}

export async function runCloseCapture({
  service, memoHome, taskId, callMeta, env = process.env, policy = service.policy ?? defaultPolicy,
  timeoutMs = 15_000, maybeImpl = maybeAutoCapture,
}) {
  const task = readUnifiedTaskMeta(memoHome, taskId)?.meta;
  if (task?.status === 'closing') {
    return { autoCapture: { ran: false, reason: 'closing' }, partialErrors: [], staleIds: task.closingExcludedSegmentIds ?? [] };
  }
  // 每轮从刷新后的快照重建去重集合，保留用户主动遗忘的墓碑。
  const writer = signal => {
    const existing = new Set();
    const key = (tag, r) => JSON.stringify([tag, r.kind, r.text]);
    const remember = r => {
      for (const tag of r.tags) if (tag.startsWith('from-segment:')) existing.add(key(tag, r));
    };
    for (const r of service._records.values()) if (r.source?.agent === 'capture') remember(r);
    return ({ record, checkActive }) => {
      const guard = () => {
        if (signal?.aborted) throw coded('E_ABORTED', '捕获已取消');
        checkActive?.();
      };
      guard();
      if (record.tags.some(tag => existing.has(key(tag, record)))) return { action: 'noop_duplicate' };
      remember(record);
      return service.write(record, { checkActive: guard });
    };
  };
  const discoveredStale = new Set();
  let autoCapture = { ran: false, reason: 'ambiguous-harness' };
  try {
    const harness = detectHarnessEnv(env);
    if (harness?.kind !== AMBIGUOUS_HARNESS) {
      await service.refreshView();
      autoCapture = await withCaptureTimeout(signal => maybeImpl({
        memoHome, taskId, captureOnClose: true, force: true, signal, policy, env,
        onStaleIds: ids => { for (const id of ids) discoveredStale.add(id); },
        writeSessionRecord: writer(signal), forgetStaleRecords: args => forgetStaleRecords(service, args),
        ...(resolveCallMetaSource(callMeta, harness) ?? { sessionId: harness?.sessionId || undefined }),
        ...(harness ? { harnessKind: harness.kind } : {}),
      }), timeoutMs);
    }
  } catch (e) {
    autoCapture = { ran: false, reason: 'error', code: e.code ?? 'E_CAPTURE_FAILED', message: e.message };
  }
  const staleIds = [...new Set([...discoveredStale, ...(autoCapture.staleIds ?? [])])];
  if (staleIds.length) autoCapture.materialized ??= 0;
  if (task?.status === 'open') {
    const checkActive = () => {
      const live = readUnifiedTaskMeta(memoHome, taskId)?.meta;
      if (live?.status !== 'open' || live.startedAt !== task.startedAt) throw coded('E_ABORTED', '补写已取消');
    };
    try {
      await service.refreshView();
      checkActive();
      const writeSessionRecord = writer();
      for (const segment of readSegments({ memoHome, taskId }).segments) {
        if (staleIds.includes(segment.id) || !usableSegment(segment, policy)) continue;
        const { written, errors } = await materializeSegment({ segment, taskId, writeSessionRecord, checkActive, policy });
        autoCapture.materialized = (autoCapture.materialized ?? 0) + written;
        (autoCapture.materializeErrors ??= []).push(...errors);
      }
    } catch (e) {
      (autoCapture.materializeErrors ??= []).push({ code: e.code ?? 'E_MATERIALIZE', message: e.message });
    }
  }
  const partialErrors = [...(autoCapture.materializeErrors ?? []), ...(autoCapture.staleTombstoneErrors ?? [])];
  const required = policy?.session?.ledger?.requireCapture === true;
  if (['timeout', 'error'].includes(autoCapture.reason)
      || (required && (!autoCapture.ran || autoCapture.reason === 'capture-on-close-disabled'))) partialErrors.push(autoCapture);
  if (required && partialErrors.length) {
    throw coded('E_CAPTURE_REQUIRED', '收官捕获未完成，任务保持打开：' + (partialErrors[0].code ?? autoCapture.reason));
  }
  return { autoCapture, partialErrors, staleIds };
}

function handoffInput(memoHome, sessionId, meta, policy, excludeIds) {
  let { checkpoint } = readLatestSessionCheckpoint(memoHome, sessionId, { policy, excludeIds });
  const fromLedger = !checkpoint;
  if (fromLedger) {
    const brief = briefJson({ memoHome, taskId: sessionId, policy, excludeIds, maxChars: Number.MAX_SAFE_INTEGER });
    if (!brief.summary && !brief.nextSteps.length) return { checkpoint: null };
    const segments = readSegments({ memoHome, taskId: sessionId }).segments
      .filter(seg => !excludeIds.has(seg.id) && usableSegment(seg, policy) && Date.parse(seg.createdAt) <= Date.parse(brief.generatedAt));
    checkpoint = {
      intent: safeTaskText(meta.title), currentState: safeTaskText(brief.summary),
      nextSteps: brief.nextSteps.map(x => safeTaskText(x.text)), files: brief.references.map(x => safeTaskText(x.file)),
      pendingJobs: [], concepts: [], errorsAndFixes: [], criticalContext: '',
      trust: weakestTrust('T2', ...segments.map(s => s.trust)), taint: unionTaint(...segments.map(s => s.taint)),
    };
  }
  const { value: valueMax, text: textMax } = effectiveWriteCaps(policy);
  const prefix = 'session ' + sessionId + ' handoff: ';
  const packed = [];
  const pack = steps => JSON.stringify({ sessionId, nextSteps: steps });
  for (const step of checkpoint.nextSteps) {
    const next = [...packed, step];
    if (pack(next).length > valueMax || prefix.length + next.join('；').length > textMax) break;
    packed.push(step);
  }
  const body = packed.join('；') || (fromLedger && checkpoint.currentState);
  if (!body || pack(packed).length > valueMax || prefix.length >= textMax) return { checkpoint };
  const state = {
    text: safeTaskText(prefix + body).slice(0, textMax), kind: 'state', subject: 'session', predicate: 'handoff',
    value: pack(packed), tags: ['from-session:' + sessionId],
    source: { agent: fromLedger ? 'capture' : 'cli' }, trust: weakestTrust('T2', checkpoint.trust),
    ...(checkpoint.taint?.length ? { taint: checkpoint.taint } : {}),
  };
  return { checkpoint, state };
}

async function promote(main, records, sessionId, liveIds) {
  const promoted = [];
  for (const r of records) {
    if (!PROMOTE_KINDS.has(r.kind) || unsupportedCapture(r, liveIds)) continue;
    if (r.subject === 'session' && ['meta', 'checkpoint'].includes(r.predicate)) continue;
    if (r.suspicious || r.tags?.includes('suspicious') || effectiveTaint(r).includes('suspicious')
        || [r.text, r.title, r.value].some(s => safeTaskText(s) === '[suspicious withheld]')) continue;
    const tags = [...new Set([...(r.tags ?? []), 'from-session:' + sessionId])];
    const w = await main.write({
      text: r.text, ...(r.title ? { title: r.title } : {}), kind: r.kind,
      subject: r.subject, predicate: r.predicate, value: r.value, confidence: r.confidence, tags, privacy: r.privacy,
      source: r.source ?? { agent: tags.includes('capture') ? 'capture' : 'cli' },
      trust: weakestTrust('T2', r.trust), ...(r.taint?.length ? { taint: r.taint } : {}),
    });
    promoted.push({ kind: r.kind, id: w.record.id, title: r.title, text: r.text });
  }
  return promoted;
}

export async function closeSessionWithPromotion({ service, main, memoHome, scope, meta, closedAt, policy = main?.policy, excludeSegmentIds = [] }) {
  const sessionId = scope.slice(SESSION_PREFIX.length);
  const meta0 = meta ?? { id: sessionId };
  const sync = patch => syncTaskMeta({ memoHome, taskId: sessionId, patch, writeRegistry: true });
  // 与普通写入和 append 共用锁。只持锁到快照建立，晋升通过正常写端口独立拿锁。
  const snapshot = await withLock(memoHome, async () => {
    const current = readUnifiedTaskMeta(memoHome, sessionId)?.meta;
    if (!current) throw coded('E_NOT_FOUND', '收官任务已删除');
    if (meta0.startedAt && current.startedAt && current.startedAt !== meta0.startedAt) {
      throw coded('E_SESSION_CLOSED', '收官任务已更换');
    }
    if (current.status === 'closed') return null;
    const excludedIds = new Set([...(current.closingExcludedSegmentIds ?? []), ...excludeSegmentIds]);
    const { startedAt } = sync({ status: 'closing', closingExcludedSegmentIds: [...excludedIds] }).meta;
    await service._reload();
    service._ensureOpen();
    const active = [...service._records.values()].filter(r => r.status === 'active');
    const ids = current?.closingIds ?? active.map(r => r.id);
    const snapshotIds = new Set(ids);
    if (!current?.closingIds) sync({ closingIds: ids });
    return { startedAt, snapshotIds, excludedIds, records: active.filter(r => snapshotIds.has(r.id)), cleanupReady: current?.cleanupReady };
  });
  const handoffPath = path.join(memoHome, 'handoffs', sessionId + '.md');
  if (!snapshot) return { promoted: [], checkpoint: null, handoffPath, forgotten: 0 };
  const checkClosing = () => {
    const current = readUnifiedTaskMeta(memoHome, sessionId)?.meta;
    if (!current) throw coded('E_NOT_FOUND', '收官任务已删除');
    if (current.status !== 'closing' || current.startedAt !== snapshot.startedAt) {
      throw coded('E_SESSION_CLOSED', '收官任务已关闭或已更换');
    }
  };
  const updateClosing = patch => withLock(memoHome, () => { checkClosing(); sync(patch); });
  let checkpoint = null;
  let promoted = [];
  if (!snapshot.cleanupReady) {
    const input = handoffInput(memoHome, sessionId, meta0, policy, snapshot.excludedIds);
    checkpoint = input.checkpoint;
    promoted = await promote(main, snapshot.records, sessionId, liveSegmentIds(memoHome, sessionId, null, policy, snapshot.excludedIds));
    if (input.state) await main.write(input.state);
    const safeMeta = { title: safeTaskText(meta0.title), repo: safeTaskText(meta0.repo), startedAt: safeTaskText(meta0.startedAt) };
    const markdown = renderHandoff({ sessionId, meta: safeMeta, checkpoint, promoted, pending: [] });
    writeHandoff({ memoHome, sessionId, markdown: safeTaskText(markdown) });
    // 中途退出后可以从清理阶段重试，不能用残缺记录重新覆盖完整交接文档。
    await updateClosing({ cleanupReady: true });
  }
  let forgotten = 0;
  for (const id of snapshot.snapshotIds) {
    const r = service._records.get(id);
    if (r?.status !== 'active' || (r.subject === 'session' && r.predicate === 'meta')) continue;
    await service.forget({ id, reason: 'session-closed' });
    forgotten++;
  }
  const patch = { status: 'closed', closedAt: closedAt() };
  await service.write({
    text: 'session ' + sessionId + ' 关闭', kind: 'state', subject: 'session', predicate: 'meta',
    value: JSON.stringify({ ...meta0, ...patch }), source: { agent: 'cli' }, _sessionInternal: true,
  }, { checkActive: checkClosing });
  await updateClosing({ ...patch, closingIds: undefined, closingExcludedSegmentIds: undefined, cleanupReady: undefined });
  return { promoted, checkpoint, handoffPath, forgotten };
}
