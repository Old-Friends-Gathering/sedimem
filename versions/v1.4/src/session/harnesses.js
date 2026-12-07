// session/harnesses.js — 宿主 CLI 注册表（v1.4.4）
//
// 收拢「哪些宿主 CLI 的会话转录可以进任务账本」：kind / 展示名 / 会话 env / 转录根目录。
// 新接一个宿主（如 Antigravity）只需在 HARNESSES 里加一项；来源解析（auto-capture.js）
// 与探测逻辑按 kind 分发，不再散落手写 env 名与根目录。
//
// 叶子模块：不得 import 同目录其它模块（transcript.js / auto-capture.js 等），避免环。

import os from 'node:os';
import path from 'node:path';

/**
 * 宿主注册表（冻结）。
 * - sessionEnv：能精确给出宿主会话 id 的环境变量（按序探测，命中即返回 {kind, sessionId}）。
 * - envMark：没有会话 id、但能标记「当前宿主」的环境变量（命中返回 {kind, sessionId: null}）。
 * - root()：该宿主的会话转录根目录（函数，保持惰性，测试可不打真实 FS）。
 */
export const HARNESSES = Object.freeze([
  { kind: 'dsh', label: 'DSH', sessionEnv: ['DSH_SESSION_ID'], root: () => path.join(os.homedir(), '.dsh', 'sessions') },
  { kind: 'codex', label: 'Codex CLI', sessionEnv: [], root: () => path.join(os.homedir(), '.codex', 'sessions') },
  {
    kind: 'claude',
    label: 'Claude Code',
    sessionEnv: ['CLAUDE_CODE_SESSION_ID'],
    root: () => path.join(os.homedir(), '.claude', 'projects'),
    envMark: 'CLAUDECODE',
  },
  {
    kind: 'agy',
    label: 'Antigravity CLI',
    sessionEnv: ['ANTIGRAVITY_CONVERSATION_ID'],
    root: () => path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversations'),
    format: 'agy-steps-sqlite+protobuf@1.5',
  },
]);

/** 全部合法来源 kind（冻结数组）。 */
export const SOURCE_KINDS = Object.freeze(HARNESSES.map((h) => h.kind));

/**
 * 从环境变量判断当前宿主。按 HARNESSES 顺序：
 * 先看 sessionEnv（有命中且非空 → {kind, sessionId}），再看 envMark（命中 → {kind, sessionId: null}）；
 * 都没有 → null。env 参数可注入（测试），缺省读 process.env。
 * @param {object} [env]
 * @returns {{kind: string, sessionId: string|null}|null}
 */
export function detectHarnessEnv(env = process.env) {
  const e = env && typeof env === 'object' ? env : {};
  for (const h of HARNESSES) {
    for (const name of h.sessionEnv) {
      const v = e[name];
      if (typeof v === 'string' && v !== '') return { kind: h.kind, sessionId: v };
    }
    if (h.envMark && e[h.envMark]) return { kind: h.kind, sessionId: null };
  }
  return null;
}

/**
 * 按 kind 取注册项；未知 kind 返回 null。
 * @param {string} kind
 * @returns {object|null}
 */
export function harnessByKind(kind) {
  return HARNESSES.find((h) => h.kind === kind) ?? null;
}
