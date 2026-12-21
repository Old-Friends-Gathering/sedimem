// hygiene/policy-loader.js — loadPolicySafe 的唯一实现（裁决 20：策略单一来源）。
// hygiene/quota.js、hygiene/write-gate.js、hygiene/decay.js、render/brief.js 原本各持一份
// 同义实现，收敛于此。语义：优先 src/config/policy.js 的 loadPolicy()（缺策略段的旧
// policy.json 也能跑）；该模块不可用时回退直接读 config/policy.json（裁决 5 的 URL 定位，
// 相对本模块 src/hygiene/ 解析，与原先四处等价）。调用方仍可在构造参数里覆盖策略。

import { readFileSync } from 'node:fs';

/** @returns {Promise<object>} 已加载的策略对象 */
export async function loadPolicySafe() {
  try {
    const m = await import('../config/policy.js');
    if (typeof m.loadPolicy === 'function') return m.loadPolicy();
  } catch { /* 模块缺失 → 回退 */ }
  const url = new URL('../../config/policy.json', import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8'));
}
