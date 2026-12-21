// capture/queue.js — 待审捕获队列（D3，任务 B2）
// 存储 $MEMO_HOME/inbox/<scopeKey>.jsonl（append-only；同 id 最后一行胜出，与真相层同口径）。
// 候选绝不直接入库：accept 逐条走 service.write（V1–V5 门禁/去重/redaction 照常生效）。

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { scopeKeyOf } from '../config/paths.js';
import { kindNames, defaultPolicy } from '../config/policy.js';
import { normalizeText } from '../core/hash.js';
import { invalidArg } from '../core/errors.js';
// 同步锁、按 id 折叠读取与配额追加与 capture/quarantine.js 共用同一实现（queue-file.js / storage/lock.js）
import { withLockSync } from '../storage/lock.js';
import { readLastWinsRows, appendQuotaRows } from './queue-file.js';

/** policy kinds 无 bug：accept 落库时回落（候选行本身保留原 kind，不篡改历史） */
const KIND_FALLBACK = { bug: 'gotcha' };

/**
 * 创建捕获队列。
 * @param {{memoHome: string, scope?: string}} args
 * @returns {{add: Function, list: Function, accept: Function, reject: Function, read: Function, size: Function}}
 */
export function createCaptureQueue({ memoHome, scope = 'default', maxQueueBytes: maxBytes } = {}) {
  if (!memoHome || typeof memoHome !== 'string') {
    throw invalidArg('createCaptureQueue: memoHome is required');
  }
  const inboxDir = path.join(memoHome, 'inbox');
  const file = path.join(inboxDir, `${scopeKeyOf(scope)}.jsonl`);
  const maxQueueBytes = maxBytes ?? defaultPolicy.capture?.maxQueueBytes ?? 4 * 1024 * 1024;
  /** 最近一次读取遇到的坏行数（doctor/排障用；坏行不阻断队列，对抗审核 S-3） */
  let lastCorrupt = 0;

  /** 读取全部行：坏行跳过并计数（不再让一行坏 JSON 永久阻断 add/list/accept） */
  function read() {
    if (!existsSync(file)) return [];
    const { rows, corrupt } = readLastWinsRows(file);
    lastCorrupt = corrupt;
    return rows;
  }

  /**
   * 无锁追加（调用方**必须**已持 withLockSync，同步锁不可重入）；字节配额超限抛 E_QUEUE_QUOTA。
   * 追加语义（对抗审核 B4）：O_APPEND 追加 + 同步互斥锁内读改写，不再「全量读 → 拼 → 整文件写」
   * （并发下会互相覆盖，200 条丢 100 条）。
   */
  function appendRaw(rows) {
    appendQuotaRows({ file, dir: inboxDir, rows, maxBytes: maxQueueBytes, label: 'capture queue', quotaKey: 'maxQueueBytes' });
  }

  /** 追加若干行（自带锁；锁内调用要用 appendRaw，同步锁不可重入）。 */
  function append(rows) {
    if (rows.length === 0) return;
    withLockSync(memoHome, () => appendRaw(rows), { ensureDirs: [inboxDir, memoHome], label: 'capture queue' });
  }

  /**
   * 批量入队候选。同 normalizeText 文本（队内既有或本批内）跳过。
   * @param {{text: string, kind?: string, reason?: string}[]} candidates
   * @param {{by?: string}} [opts] by 记录入队人（decidedBy 尚空，仅溯源）
   * @returns {{added: object[], skipped: {text: string, reason: string}[]}}
   */
  function add(candidates, { by } = {}) {
    if (!Array.isArray(candidates)) {
      throw invalidArg('add: candidates must be an array');
    }
    return withLockSync(memoHome, () => {
    const rows = read();
    const seen = new Set(rows.map((r) => normalizeText(String(r.text ?? ''))));
    const added = [];
    const skipped = [];
    for (const c of candidates) {
      if (!c || typeof c.text !== 'string' || c.text.length === 0) {
        skipped.push({ text: String(c?.text ?? ''), reason: 'invalid candidate' });
        continue;
      }
      const norm = normalizeText(c.text);
      if (seen.has(norm)) {
        skipped.push({ text: c.text, reason: 'duplicate' });
        continue;
      }
      seen.add(norm);
      const row = {
        id: randomUUID(),
        text: c.text,
        kind: c.kind ?? 'fact',
        reason: c.reason ?? '',
        at: new Date().toISOString(),
        status: 'pending',
        ...(by ? { addedBy: by } : {}),
      };
      added.push(row);
      rows.push(row);
    }
    if (added.length > 0) appendRaw(added);
    return { added, skipped };
    }, { ensureDirs: [inboxDir, memoHome], label: 'capture queue' });
  }

  /**
   * 确认入库：逐条 service.write（真实签名 write(input)，source 校验照抄 record.js：
   * source.agent 必须匹配 AGENT_PATTERN 且非保留名，不合格该条 failed 不中断）。
   * @param {string[]} ids
   * @param {{service: object, by?: string}} opts by 缺省 'capture'（写入 source.agent）
   * @returns {Promise<{accepted: object[], rejected: {id: string, reason: string}[]}>}
   */
  async function accept(ids, { service, by = 'capture' } = {}) {
    if (!service || typeof service.write !== 'function') {
      throw invalidArg('accept: service (with .write) is required');
    }
    if (!Array.isArray(ids)) {
      throw invalidArg('accept: ids must be an array');
    }
    const wanted = new Set(ids.map(String));
    const rows = read();
    const legalKinds = new Set(kindNames(defaultPolicy));
    const accepted = [];
    const rejected = [];
    const decided = [];
    for (const row of rows) {
      if (!wanted.has(row.id)) continue;
      if (row.status !== 'pending') {
        rejected.push({ id: row.id, reason: `already ${row.status}` });
        decided.push(row);
        continue;
      }
      // kind 落库回落（bug -> gotcha），原因留痕
      const kind = legalKinds.has(row.kind) ? row.kind : (KIND_FALLBACK[row.kind] ?? 'fact');
      try {
        const res = await service.write({
          text: row.text,
          kind,
          source: { agent: by, quote: row.reason ? `capture:${row.reason}` : 'capture' },
          tags: ['capture'],
        });
        accepted.push({ id: row.id, action: res.action, recordId: res.record?.id });
        decided.push({ ...row, kind, status: 'accepted', decidedAt: new Date().toISOString(), decidedBy: by });
      } catch (e) {
        // 单条失败不中断（D3：报告 failed 继续）
        rejected.push({ id: row.id, reason: `${e.code ?? 'E_WRITE_FAILED'}: ${e.message}` });
      }
    }
    const changed = decided.filter((r) => r.status === 'accepted');
    if (changed.length > 0) append(changed);
    return { accepted, rejected };
  }

  /**
   * 拒绝候选（不入库）。
   * @param {string[]} ids
   * @param {{note?: string}} [opts]
   * @returns {{rejected: object[], missing: string[]}}
   */
  function reject(ids, { note } = {}) {
    if (!Array.isArray(ids)) {
      throw invalidArg('reject: ids must be an array');
    }
    const wanted = new Set(ids.map(String));
    const rows = read();
    const out = [];
    const missing = [];
    const updates = [];
    for (const row of rows) {
      if (!wanted.has(row.id)) continue;
      if (row.status !== 'pending') { out.push(row); continue; }
      const upd = {
        ...row,
        status: 'rejected',
        decidedAt: new Date().toISOString(),
        decidedBy: 'user',
        ...(note ? { note } : {}),
      };
      out.push(upd);
      updates.push(upd);
    }
    for (const id of wanted) if (!rows.some((r) => r.id === id)) missing.push(id);
    if (updates.length > 0) append(updates);
    return { rejected: out, missing };
  }

  /** 按状态过滤列出（缺省全部） */
  function list({ status } = {}) {
    const rows = read();
    return status === undefined || status === null || status === ''
      ? rows
      : rows.filter((r) => r.status === status);
  }

  /** 队列总行数（含已决） */
  function size() { return read().length; }

  return {
    add, list, accept, reject, read, size, _file: file,
    /** 最近一次读取遇到的坏行数（doctor/排障用；坏行不阻断队列） */
    get lastCorrupt() { return lastCorrupt; },
  };
}
