// CLI 和 MCP 共用关库流程。checkpoint 依赖 lifecycle，关库不能反向放回 lifecycle。
import { existsSync } from 'node:fs';
import path from 'node:path';
import { SESSION_PREFIX, updateSessionRegistry } from './lifecycle.js';
import { syncTaskMeta } from './task-meta.js';
import { briefJson } from './ledger-brief.js';
import { normalizeCheckpoint } from './checkpoint.js';
import { renderHandoff, writeHandoff } from './handoff.js';

/** close 时晋升主库的白名单 kind（其余记录随库 tombstone） */
export const PROMOTE_KINDS = new Set(['decision', 'gotcha']);

/**
 * 调用方先检查幂等性。晋升、handoff 与文档全部写完后才调用 closedAt()，
 * 用同一时间关闭记忆流、登记文件和账本，然后清理其余记录。
 * @param {{service:object, main:object, memoHome:string, scope:string, meta?:object|null, closedAt:()=>string}} args
 */
export async function closeSessionWithPromotion({ service, main, memoHome, scope, meta, closedAt }) {
  const sessionId = scope.slice(SESSION_PREFIX.length);
  const meta0 = meta ?? { id: sessionId };
  const records = [...service._records.values()].filter((r) => r.status === 'active');

  // ① 白名单 kind 晋升主库（tags 加 from-session:<id>）
  const promoted = [];
  for (const r of records) {
    // meta/checkpoint 是会话自身骨架，不晋升（checkpoint 内容走 handoff 文档/state）
    if (r.subject === 'session' && (r.predicate === 'meta' || r.predicate === 'checkpoint')) continue;
    if (!PROMOTE_KINDS.has(r.kind)) continue;
    const tags = Array.isArray(r.tags) ? [...r.tags] : [];
    const tag = `from-session:${sessionId}`;
    if (!tags.includes(tag)) tags.push(tag);
    const w = await main.write({
      text: r.text,
      ...(typeof r.title === 'string' && r.title !== '' ? { title: r.title } : {}),
      kind: r.kind,
      subject: r.subject,
      predicate: r.predicate,
      value: r.value,
      confidence: r.confidence,
      tags,
      privacy: r.privacy,
      source: r.source ?? { agent: tags.includes('capture') ? 'capture' : 'cli' },
      ...(r.trust || tags.includes('capture') || r.source?.agent === 'capture' ? { trust: r.trust ?? 'T2' } : {}),
      ...(r.taint?.length ? { taint: r.taint } : {}),
    });
    promoted.push({ kind: r.kind, id: w.record.id, title: r.title, text: r.text });
  }

  // 取最后一个 checkpoint（createdAt 最大）做交接底稿
  const lastCpRecord = records
    .filter((r) => r.subject === 'session' && r.predicate === 'checkpoint')
    .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))[0];
  let checkpoint = null;
  if (lastCpRecord) {
    try {
      checkpoint = normalizeCheckpoint(JSON.parse(lastCpRecord.value));
    } catch { /* 坏 checkpoint 不阻断 close，只是交接缺底稿 */ }
  }

  const fromLedger = !checkpoint;
  if (fromLedger) {
    try {
      const brief = briefJson({ memoHome, taskId: sessionId });
      if (brief.summary || brief.nextSteps.length) {
        checkpoint = {
          intent: meta0.title || '', currentState: brief.summary || '',
          nextSteps: brief.nextSteps.map(x => x.text), files: brief.references.map(x => x.file),
          pendingJobs: [], concepts: [], errorsAndFixes: [], criticalContext: '',
        };
      }
    } catch { /* 损坏或缺失的账本不阻断关库 */ }
  }

  // ② nextSteps 写成主库一条 handoff state（§2.5）
  const handoff = checkpoint?.nextSteps?.join('；') || (fromLedger && checkpoint?.currentState);
  if (handoff) {
    await main.write({
      text: `session ${sessionId} handoff: ${handoff}`,
      kind: 'state',
      subject: 'session',
      predicate: 'handoff',
      value: JSON.stringify({ sessionId, nextSteps: checkpoint.nextSteps }),
      tags: [`from-session:${sessionId}`],
      source: { agent: fromLedger ? 'capture' : 'cli' },
      ...(fromLedger ? { trust: 'T2' } : {}),
    });
  }

  // ③ 写交接文档 <memoHome>/handoffs/<id>.md（幂等覆盖）
  const markdown = renderHandoff({ sessionId, meta: meta0, checkpoint, promoted, pending: [] });
  const handoffPath = writeHandoff({ memoHome, sessionId, markdown });

  // ④ meta 置 closed（同 slot 新值 → write 门禁走 supersede；内部旁路写 meta），其余记录 tombstone
  const closedMeta = { ...meta0, status: 'closed', closedAt: closedAt() };
  await service.write({
    text: `session ${sessionId} 关闭`,
    kind: 'state',
    subject: 'session',
    predicate: 'meta',
    value: JSON.stringify(closedMeta),
    source: { agent: 'cli' },
    _sessionInternal: true, // lifecycle 内部写 meta 旁路（E_SESSION_META_PROTECTED 不拦）
  });
  // 登记文件同步置 closed（close/status 的状态真相源；B-03：此后该 scope 写入被拒）
  const patch = { status: 'closed', closedAt: closedMeta.closedAt };
  updateSessionRegistry(memoHome, scope, patch);
  if (existsSync(path.join(memoHome, 'sessions', sessionId, 'meta.json'))) {
    syncTaskMeta({ memoHome, taskId: sessionId, patch });
  }
  let forgotten = 0;
  for (const r of service._records.values()) {
    if (r.status !== 'active') continue;
    if (r.subject === 'session' && r.predicate === 'meta') continue; // 保留 closed meta
    await service.forget({ id: r.id, reason: 'session-closed' });
    forgotten++;
  }

  return { promoted, checkpoint, handoffPath, forgotten };
}
