// session/cli-support.js —— session 域里被 CLI 与 MCP 共用的纯常量/纯函数与关库公共主体。
// 单向依赖：本模块只依赖 session/* 与 core/*，cli 与 mcp 都可以安全 import；
// 本模块严禁 import cli/* 或 mcp/*（由 tests/unit/arch-boundaries.test.js 断言）。
// 放这里而非 lifecycle.js：关库主体要 import checkpoint.js，而 checkpoint → lifecycle，
// lifecycle 再反过来 import 会成环（arch 门禁「src 内 import 图无环」）。

import { SESSION_PREFIX, updateSessionRegistry } from './lifecycle.js';
import { normalizeCheckpoint } from './checkpoint.js';
import { renderHandoff, writeHandoff } from './handoff.js';

/** close 时晋升主库的白名单 kind（其余记录随库 tombstone） */
export const PROMOTE_KINDS = new Set(['decision', 'gotcha']);

/**
 * 关库公共主体（CLI `memo session close` 与 MCP memory_session_close 的同一流程）：
 * ① 白名单 kind 晋升主库（tags 加 from-session:<id>）→ 取最后一个 checkpoint 做交接底稿 →
 * ② nextSteps 写成主库一条 handoff state（§2.5）→ ③ 写交接文档 <memoHome>/handoffs/<id>.md →
 * ④ meta 置 closed（同 slot 新值 → write 门禁走 supersede；内部旁路写 meta）+ 登记文件同步置
 * closed（B-03：此后该 scope 写入被拒）→ 其余记录 tombstone（保留 closed meta）。
 * 「已关闭」的幂等判定与分支文案两边不同（CLI 看 meta.status，MCP 看 registry 优先的 status
 * 并附带恢复 scope / 交接文件存在性），由调用方先行处理后再进来。
 * @param {{service: object, main: object, memoHome: string, scope: string,
 *          meta?: object|null, closedAt: () => string}} args
 *   service：绑定 session scope 的服务（读 records、写 closed meta、forget）；main：晋升目标主库；
 *   meta：sessionStatus().meta（缺省用 { id: <sessionId> }）；
 *   closedAt：取 ISO 时间串的函数——晋升、handoff state、交接文档都写完之后、写 closed meta 之前才调用
 *   （与两份旧实现同一时点：可晋升记录越多，这个值越晚；CLI 传 () => clock.now()，MCP 传墙钟）。
 * @returns {Promise<{promoted: object[], checkpoint: object|null, handoffPath: string, forgotten: number}>}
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
      source: { agent: r.source?.agent ?? 'cli' },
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

  // ② nextSteps 写成主库一条 handoff state（§2.5）
  if (checkpoint && Array.isArray(checkpoint.nextSteps) && checkpoint.nextSteps.length > 0) {
    await main.write({
      text: `session ${sessionId} handoff: ${checkpoint.nextSteps.join('；')}`,
      kind: 'state',
      subject: 'session',
      predicate: 'handoff',
      value: JSON.stringify({ sessionId, nextSteps: checkpoint.nextSteps }),
      tags: [`from-session:${sessionId}`],
      source: { agent: 'cli' },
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
  updateSessionRegistry(memoHome, scope, { status: 'closed', closedAt: closedMeta.closedAt });
  let forgotten = 0;
  for (const r of service._records.values()) {
    if (r.status !== 'active') continue;
    if (r.subject === 'session' && r.predicate === 'meta') continue; // 保留 closed meta
    await service.forget({ id: r.id, reason: 'session-closed' });
    forgotten++;
  }

  return { promoted, checkpoint, handoffPath, forgotten };
}
