// hygiene/quota.js — 配额淘汰：只选墓碑候选，绝不物理删
// value = kindWeight × hits × recencyDecay × confidence，单调性可测。

import { monotonicDecay } from './conflict.js';
// 策略单一来源（裁决 20）：loadPolicySafe 唯一实现在 policy-loader.js；构造参数仍可覆盖。
import { loadPolicySafe } from './policy-loader.js';
import { invalid, coded } from '../core/errors.js';

const POLICY = await loadPolicySafe();

export class QuotaPolicy {
  /** @param {{maxActive?: number, kindWeight?: Record<string,number>, recencyHalfLifeMs?: number}} opts */
  constructor({ maxActive = POLICY?.quota?.maxActive ?? 5000, kindWeight, recencyHalfLifeMs } = {}) {
    if (!Number.isInteger(maxActive) || maxActive < 1) {
      const err = new Error(`QuotaPolicy: maxActive must be a positive integer, got ${maxActive}`);
      err.code = 'E_INVALID_QUOTA';
      throw err;
    }
    this.maxActive = maxActive;
    // 裁决 49：缺省权重来自 policy.kinds（kinds 优先、旧 kindWeight 兜底）；显式注入仍然优先（测试用）。
    // 这里不用 config/policy.js 的 kindMeta：本模块刻意保留「policy.js 不可用也能跑」的动态加载兜底，
    // 因此只吃已加载好的 POLICY 对象，不引入额外静态依赖。
    const kindsTable = POLICY?.kinds ?? {};
    this.kindWeight = kindWeight ?? Object.fromEntries(
      Object.entries(kindsTable).length > 0
        ? Object.entries(kindsTable).map(([k, meta]) => [k, Number(meta?.weight) || 1.0])
        : Object.entries(POLICY?.kindWeight ?? {}).map(([k, w]) => [k, Number(w) || 1.0]),
    );
    this.recencyHalfLifeMs =
      recencyHalfLifeMs ?? POLICY?.search?.recencyHalflifeMs ?? 7776000000;
  }

  /**
   * kindWeight × hits × recencyDecay × confidence。
   * 对 hits、confidence、recency 各自单调（value 随它们不减）。
   * @param {import('../core/record.js').MemoryRecord} record
   * @param {{nowMs(): number}} clock
   */
  value(record, clock) {
    if (!record || typeof record !== 'object') {
      throw invalid('value: record is required');
    }
    if (typeof clock?.nowMs !== 'function') {
      throw invalid('value: clock.nowMs is required');
    }
    const weight = this.kindWeight[record.kind];
    if (typeof weight !== 'number' || !Number.isFinite(weight)) {
      throw coded('E_INVALID_KIND', `value: unknown kind ${record.kind}`);
    }
    const hits = Number(record.hits ?? 0);
    const confidence = Number(record.confidence ?? 0);
    if (!Number.isFinite(hits) || hits < 0 || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      throw invalid(`value: bad hits/confidence on ${record.id}`);
    }
    const createdAtMs = Date.parse(record.createdAt);
    if (!Number.isFinite(createdAtMs)) {
      throw invalid(`value: bad createdAt on ${record.id}`);
    }
    const recency = monotonicDecay(Math.max(0, clock.nowMs() - createdAtMs), this.recencyHalfLifeMs);
    return weight * hits * recency * confidence;
  }

  /**
   * 超配时返回应淘汰（写墓碑）的 id 数组，按价值升序（最该淘汰在前）。
   * 未超配 → []。只考虑 active 记录；不物理删、不改入参。
   * @param {import('../core/record.js').MemoryRecord[]} records
   * @param {{max?: number}} [opts]
   */
  selectEvictions(records, { max = this.maxActive } = {}) {
    if (!Array.isArray(records)) {
      throw invalid('selectEvictions: records must be an array');
    }
    if (!Number.isInteger(max) || max < 0) {
      throw coded('E_INVALID_QUOTA', `selectEvictions: max must be a non-negative integer, got ${max}`);
    }
    const active = records.filter((r) => r && r.status === 'active');
    if (active.length <= max) return [];
    // 用固定时钟快照保证同批内可比；值同则按 createdAt 升序、再按 id，保证确定性。
    const nowMs = Math.max(...active.map((r) => Date.parse(r.createdAt) || 0), 0);
    const pseudoClock = { nowMs: () => nowMs };
    const surplus = active.length - max;
    return active
      .map((r) => ({ id: r.id, v: this.value(r, pseudoClock), createdAt: r.createdAt, kind: r.kind }))
      .sort((a, b) => {
        if (a.v !== b.v) return a.v - b.v;
        if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
        return a.id < b.id ? -1 : 1;
      })
      .slice(0, surplus)
      .map((x) => x.id);
  }
}
