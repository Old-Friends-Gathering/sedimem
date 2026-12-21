// CLI 和 MCP 共用收官和晋升。session 层通过端口操作 service，避免反向依赖。
import path from 'node:path';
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
  const live = liveSegmentIds(service.memoHome, scope.slice(SESSION_PREFIX.length));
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
  if (task?.status === 'closing') return { autoCapture: { ran: false, reason: 'closing' }, partialErrors: [] };
  let autoCapture;
  try {
    autoCapture = await withCaptureTimeout(async signal => {
      const harness = detectHarnessEnv(env);
      // 已有物化快照（包括人工墓碑）不是待补写项。新段有独立来源，仍由写门禁合并。
      await service.refreshView();
      const existing = new Set();
      const key = (tag, r) => JSON.stringify([tag, r.kind, r.text]);
      for (const r of service._records.values()) {
        if (r.source?.agent !== 'capture') continue;
        for (const tag of r.tags) if (tag.startsWith('from-segment:')) existing.add(key(tag, r));
      }
      const writeSessionRecord = ({ record, checkActive }) => record.tags.some(tag => existing.has(key(tag, record)))
        ? { action: 'noop_duplicate' } : service.write(record, { checkActive });
      const result = harness?.kind === AMBIGUOUS_HARNESS
        ? { ran: false, reason: 'ambiguous-harness' }
        : await maybeImpl({
          memoHome, taskId, captureOnClose: true, force: true, signal, policy, env,
          writeSessionRecord, forgetStaleRecords: args => forgetStaleRecords(service, args),
          ...(resolveCallMetaSource(callMeta, harness) ?? { sessionId: harness?.sessionId || undefined }),
          ...(harness ? { harnessKind: harness.kind } : {}),
        });
      // 宿主不明或原转录已移走时，仍补写本任务账本里尚未物化的安全段（不碰任何外部转录）。
      if (['no-transcript', 'ambiguous-harness'].includes(result.reason) && task?.status === 'open') {
        const checkActive = () => {
          const live = readUnifiedTaskMeta(memoHome, taskId)?.meta;
          if (signal.aborted || live?.status !== 'open' || live.startedAt !== task.startedAt) {
            throw coded('E_ABORTED', '补写已取消');
          }
        };
        for (const segment of readSegments({ memoHome, taskId }).segments) {
          const { written, errors } = await materializeSegment({ segment, taskId, writeSessionRecord, signal, checkActive });
          result.materialized = (result.materialized ?? 0) + written;
          (result.materializeErrors ??= []).push(...errors);
        }
      }
      return result;
    }, timeoutMs);
  } catch (e) {
    autoCapture = { ran: false, reason: 'error', code: e.code ?? 'E_CAPTURE_FAILED', message: e.message };
  }
  const partialErrors = [...(autoCapture.materializeErrors ?? []), ...(autoCapture.staleTombstoneErrors ?? [])];
  if (!autoCapture.ran && ['timeout', 'error'].includes(autoCapture.reason)) partialErrors.push(autoCapture);
  if (policy?.session?.ledger?.requireCapture === true && partialErrors.length) {
    throw coded('E_CAPTURE_REQUIRED', '收官捕获未完成，任务保持打开：' + (partialErrors[0].code ?? autoCapture.reason));
  }
  return { autoCapture, partialErrors };
}

function handoffInput(memoHome, sessionId, meta, policy) {
  let { checkpoint } = readLatestSessionCheckpoint(memoHome, sessionId);
  const fromLedger = !checkpoint;
  if (fromLedger) {
    const brief = briefJson({ memoHome, taskId: sessionId, maxChars: Number.MAX_SAFE_INTEGER });
    if (!brief.summary && !brief.nextSteps.length) return { checkpoint: null };
    const segments = readSegments({ memoHome, taskId: sessionId }).segments
      .filter(seg => usableSegment(seg) && Date.parse(seg.createdAt) <= Date.parse(brief.generatedAt));
    checkpoint = {
      intent: safeTaskText(meta.title), currentState: safeTaskText(brief.summary),
      nextSteps: brief.nextSteps.map(x => safeTaskText(x.text)), files: brief.references.map(x => safeTaskText(x.file)),
      pendingJobs: [], concepts: [], errorsAndFixes: [], criticalContext: '',
      trust: weakestTrust('T2', ...segments.map(s => s.trust)), taint: unionTaint(...segments.map(s => s.taint)),
    };
  }
  const valueMax = policy?.write?.valueHardMaxChars ?? 2000;
  const textMax = policy?.write?.hardMaxChars ?? 4000;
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

export async function closeSessionWithPromotion({ service, main, memoHome, scope, meta, closedAt, policy = main?.policy }) {
  const sessionId = scope.slice(SESSION_PREFIX.length);
  const meta0 = meta ?? { id: sessionId };
  const sync = patch => syncTaskMeta({ memoHome, taskId: sessionId, patch, writeRegistry: true });
  // 与普通写入和 append 共用锁。只持锁到快照建立，晋升通过正常写端口独立拿锁。
  const snapshot = await withLock(memoHome, async () => {
    const current = readUnifiedTaskMeta(memoHome, sessionId)?.meta;
    if (current?.status === 'closed') return null;
    sync({ ...(!current ? meta0 : {}), status: 'closing' });
    await service._reload();
    service._ensureOpen();
    const active = [...service._records.values()].filter(r => r.status === 'active');
    const ids = current?.closingIds ?? active.map(r => r.id);
    const snapshotIds = new Set(ids);
    if (!current?.closingIds) sync({ closingIds: ids });
    return { snapshotIds, records: active.filter(r => snapshotIds.has(r.id)), cleanupReady: current?.cleanupReady };
  });
  const handoffPath = path.join(memoHome, 'handoffs', sessionId + '.md');
  if (!snapshot) return { promoted: [], checkpoint: null, handoffPath, forgotten: 0 };
  let checkpoint = null;
  let promoted = [];
  if (!snapshot.cleanupReady) {
    const input = handoffInput(memoHome, sessionId, meta0, policy);
    checkpoint = input.checkpoint;
    promoted = await promote(main, snapshot.records, sessionId, liveSegmentIds(memoHome, sessionId));
    if (input.state) await main.write(input.state);
    const safeMeta = { title: safeTaskText(meta0.title), repo: safeTaskText(meta0.repo), startedAt: safeTaskText(meta0.startedAt) };
    const markdown = renderHandoff({ sessionId, meta: safeMeta, checkpoint, promoted, pending: [] });
    writeHandoff({ memoHome, sessionId, markdown: safeTaskText(markdown) });
    // 中途退出后可以从清理阶段重试，不能用残缺记录重新覆盖完整交接文档。
    sync({ cleanupReady: true });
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
  });
  sync({ ...patch, closingIds: undefined, cleanupReady: undefined });
  return { promoted, checkpoint, handoffPath, forgotten };
}
