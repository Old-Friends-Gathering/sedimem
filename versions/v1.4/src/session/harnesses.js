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
 * claude 的转录配置根（B8）：与 transcript-claude.js 的 claudeConfigRoot() 同口径——
 * CLAUDE_CONFIG_DIR（空串视为未设置）?? ~/.claude，再 NFC 规范化（宿主二进制行为）。
 * 叶子模块不得 import 同目录其它模块（避免环），故就地展开；两处必须同步改。
 */
function claudeConfigRootInline(env = process.env) {
  const configured = env && typeof env === 'object' ? env.CLAUDE_CONFIG_DIR : undefined;
  return (typeof configured === 'string' && configured !== ''
    ? configured
    : path.join(os.homedir(), '.claude')
  ).normalize('NFC');
}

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
    root: () => path.join(claudeConfigRootInline(), 'projects'),
    envMark: 'CLAUDECODE',
  },
  {
    kind: 'agy',
    label: 'Antigravity CLI',
    sessionEnv: ['ANTIGRAVITY_CONVERSATION_ID'],
    root: () => path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversations'),
    format: 'agy-steps-sqlite+protobuf@1.5',
    // 实测口径：格式逆向自单机 agy 1.5.23（样本有限）；宿主已升到 1.5.25、其格式未验证（见 transcript-agy.js 文件头）。
    validatedWith: 'agy 1.5.23（单机、样本有限；1.5.25 未验证）',
  },
]);

/** 全部合法来源 kind（冻结数组）。 */
export const SOURCE_KINDS = Object.freeze(HARNESSES.map((h) => h.kind));

/**
 * detectHarnessEnv 的歧义返回值：多个宿主同时命中、无法判定最内层时，kind 取这个值。
 * 调用方（auto-capture.js）见到它必须 fail-closed：不得登记 hostSessionIds、不得按 env/cwd 捕获。
 */
export const AMBIGUOUS_HARNESS = 'ambiguous-harness';

/**
 * 从环境变量判断当前宿主（v1.4.4 起：最内层宿主优先）。
 * 1) envMark 命中的宿主视为最内层：
 *    - 恰好一个 → 它有非空 sessionEnv 值 → {kind, sessionId}；否则 {kind, sessionId: null}。
 *    - 多于一个（将来可能有多个带 envMark 的宿主同时出现）→ {kind: AMBIGUOUS_HARNESS, sessionId: null}。
 * 2) 没有 envMark 命中时看 sessionEnv：
 *    - 恰好一个宿主命中 → {kind, sessionId}。
 *    - 两个及以上（外层宿主的会话 id 经 shell 继承进来的形态）→ {kind: AMBIGUOUS_HARNESS,
 *      sessionId: null}，不静默取注册表第一个——选错宿主会把外层转录灌进内层账本。
 * 3) 都没有 → null。
 * env 参数可注入（测试），缺省读 process.env。
 * @param {object} [env]
 * @returns {{kind: string, sessionId: string|null}|null} kind 可能是 'ambiguous-harness'
 *   （AMBIGUOUS_HARNESS）；此时调用方不得登记、不得按 env/cwd 捕获。
 */
export function detectHarnessEnv(env = process.env) {
  const e = env && typeof env === 'object' ? env : {};
  const marked = HARNESSES.filter((h) => h.envMark && e[h.envMark]);
  if (marked.length === 1) {
    const h = marked[0];
    for (const name of h.sessionEnv) {
      const v = e[name];
      if (typeof v === 'string' && v !== '') return { kind: h.kind, sessionId: v };
    }
    return { kind: h.kind, sessionId: null };
  }
  if (marked.length > 1) return { kind: AMBIGUOUS_HARNESS, sessionId: null };
  const hits = [];
  for (const h of HARNESSES) {
    for (const name of h.sessionEnv) {
      const v = e[name];
      if (typeof v === 'string' && v !== '') {
        hits.push({ kind: h.kind, sessionId: v });
        break;
      }
    }
  }
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) return { kind: AMBIGUOUS_HARNESS, sessionId: null };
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
