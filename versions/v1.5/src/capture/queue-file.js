// capture/queue-file.js — 两个捕获队列（queue.js / quarantine.js）共用的文件读写件。
// 原本 read（同 id 最后一行胜出 + 坏行计数）与 append（O_APPEND + 字节配额）在两处
// 各持一份同义实现，这里收敛成单一来源。差异点全部参数化：
// - appendQuotaRows 的 label 进 E_QUEUE_QUOTA 消息前缀（'capture queue' / 'quarantine'）；
// - quotaKey 是 err.detail 里携带上限值的字段名（queue 用 maxQueueBytes、quarantine 用
//   maxBytes），保持两处错误 detail 的形状不变。
// 配额按字节而不是条数：一条 2 MB 的粘贴正文能把「50 条」撑爆。追加语义（对抗审核 B4）：
// O_APPEND 追加，不整文件重读重写；锁保证同一时刻只有本进程写，读者按「同 id 最后一行胜出」折叠。

import { mkdirSync, readFileSync, openSync, fstatSync, writeSync, closeSync } from 'node:fs';

/**
 * 读 JSONL 队列文件：同 id 最后一行胜出；坏行（半行 JSON / 非对象 / 无 id）计数不抛
 * （坏行不阻断 add/list/accept，对抗审核 S-3；计数结果由调用方写入 lastCorrupt 供 doctor 用）。
 */
export function readLastWinsRows(file) {
  const byId = new Map();
  let corrupt = 0;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      corrupt++;
      continue;
    }
    if (row && typeof row === 'object' && typeof row.id === 'string') byId.set(row.id, row);
    else corrupt++;
  }
  return { rows: [...byId.values()], corrupt };
}

/** 无锁配额追加（调用方**必须**已持 withLockSync；同步锁不可重入）。 */
export function appendQuotaRows({ file, dir, rows, maxBytes, label, quotaKey }) {
  if (rows.length === 0) return;
  mkdirSync(dir, { recursive: true });
  const payload = `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;
  const bytes = Buffer.byteLength(payload, 'utf8');
  const fd = openSync(file, 'a');
  try {
    const current = fstatSync(fd).size;
    if (current + bytes > maxBytes) {
      const err = new Error(`${label}: 写入 ${bytes} 字节会超过上限 ${maxBytes}（当前 ${current}）`);
      err.code = 'E_QUEUE_QUOTA';
      err.detail = { file, current, bytes, [quotaKey]: maxBytes };
      throw err;
    }
    writeSync(fd, payload);
  } finally {
    closeSync(fd);
  }
}
