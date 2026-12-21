// 只接收会话域的写端口。去重、脱敏、关库门禁均由正常的 service.write 执行。
import { weakestTrust } from '../core/trust.js';
import { coded } from '../core/errors.js';
import { usableSegment } from './segment-view.js';
import { normalizeTitle } from '../core/record.js';
import { safeTaskText } from './task-meta.js';

export async function materializeSegment({ segment, taskId, writeSessionRecord, signal, checkActive, policy }) {
  const result = { written: 0, skipped: 0, errors: [] };
  if (segment?.mode !== 'llm' || !usableSegment(segment, policy) || typeof writeSessionRecord !== 'function') {
    return result;
  }
  for (const kind of ['decision', 'gotcha']) {
    const entries = segment[kind + 's'];
    if (!Array.isArray(entries)) continue;
    for (const raw of entries) {
      if (signal?.aborted) throw coded('E_ABORTED', '物化已取消');
      checkActive?.();
      const text = safeTaskText(raw).trim();
      const title = normalizeTitle(text);
      if (!title || text === '[suspicious withheld]') {
        result.skipped++;
        continue;
      }
      const record = {
        text, title, kind, trust: weakestTrust('T2', segment.trust),
        ...(segment.taint?.length ? { taint: segment.taint } : {}),
        tags: ['capture', 'from-segment:' + segment.id],
        source: { agent: 'capture', ...(segment.source?.sessionId ? { session: segment.source.sessionId } : {}) },
      };
      try {
        const { action } = await writeSessionRecord({ scope: 'session:' + taskId, record, checkActive });
        if (action === 'created' || action === 'supersede') result.written++;
        else result.skipped++;
      } catch (err) {
        result.errors.push({
          kind, text: title, code: err?.code ?? 'E_MATERIALIZE', message: err?.message ?? String(err),
        });
      }
    }
  }
  return result;
}
