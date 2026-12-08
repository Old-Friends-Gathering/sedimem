// core/jsonl.js — JSONL 文本解析的唯一实现（零依赖）。
// 与 DSH 转录、派生存储、出站队列原先各自的逐行解析同语义：空行跳过；坏行（非 JSON / 非对象）跳过。

/**
 * 逐行解析 JSONL 文本，坏行跳过并计数。
 * @param {string} raw
 * @returns {{records: object[], badLines: number}}
 */
export function parseJsonl(raw) {
  const records = [];
  let badLines = 0;
  for (const line of String(raw).split('\n')) {
    const t = line.trim();
    if (t === '') continue;
    try {
      const rec = JSON.parse(t);
      if (rec && typeof rec === 'object') records.push(rec);
      else badLines++;
    } catch {
      badLines++;
    }
  }
  return { records, badLines };
}
