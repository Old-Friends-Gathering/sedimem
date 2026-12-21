// 只接收会话域的写端口。去重、脱敏、关库门禁均由正常的 service.write 执行。
import { normalizeTitle } from '../core/record.js';
import { safeTaskText } from './task-meta.js';

export async function materializeSegment({ segment, taskId, writeSessionRecord }) {
  const result = { written: 0, skipped: 0, errors: [] };
  if (segment?.mode !== 'llm' || segment.quarantined === true || typeof writeSessionRecord !== 'function') {
    return result;
  }
  for (const kind of ['decision', 'gotcha']) {
    const entries = segment[kind + 's'];
    if (!Array.isArray(entries)) continue;
    for (const raw of entries) {
      const text = safeTaskText(raw).trim();
      const title = normalizeTitle(text);
      if (!title || text === '[suspicious withheld]') {
        result.skipped++;
        continue;
      }
      const record = {
        text, title, kind, trust: 'T2',
        tags: ['capture', 'from-segment:' + segment.id],
        source: { agent: 'capture', ...(segment.source?.sessionId ? { session: segment.source.sessionId } : {}) },
      };
      try {
        const { action } = await writeSessionRecord({ scope: 'session:' + taskId, record });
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
