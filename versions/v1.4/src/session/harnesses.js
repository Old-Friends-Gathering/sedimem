// session/harnesses.js — 宿主 CLI 注册表（v1.4.4）
//
// 收拢「哪些宿主 CLI 的会话转录可以进任务账本」：kind / 展示名 / 会话 env / 转录根目录。
// 新接一个宿主（如 Antigravity）只需在 HARNESSES 里加一项；来源解析（auto-capture.js）
// 与探测逻辑按 kind 分发，不再散落手写 env 名与根目录。
//
// 叶子模块：不得 import 同目录其它模块（transcript.js / auto-capture.js 等），避免环。

import { spawnSync } from 'node:child_process';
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
 * - exeNames（B10，主控收紧）：宿主进程的可执行名（小写）——env 二义时沿进程祖先链消歧用。
 *   只看可执行名与命令串里的裸宿主名，**不**在整条命令行里找子串：包装进程的命令行里常带
 *   `.claude/shell-snapshots/…` 这类路径片段，按子串匹配会把它误判成宿主（匹配规则见 harnessMatchesProcess）。
 */
export const HARNESSES = Object.freeze([
  {
    kind: 'dsh', label: 'DSH', sessionEnv: ['DSH_SESSION_ID'],
    root: () => path.join(os.homedir(), '.dsh', 'sessions'),
    exeNames: ['dsh'],
  },
  {
    kind: 'codex', label: 'Codex CLI', sessionEnv: [],
    root: () => path.join(os.homedir(), '.codex', 'sessions'),
    exeNames: ['codex'],
  },
  {
    kind: 'claude',
    label: 'Claude Code',
    sessionEnv: ['CLAUDE_CODE_SESSION_ID'],
    root: () => path.join(claudeConfigRootInline(), 'projects'),
    envMark: 'CLAUDECODE',
    exeNames: ['claude'],
  },
  {
    kind: 'agy',
    label: 'Antigravity CLI',
    sessionEnv: ['ANTIGRAVITY_CONVERSATION_ID'],
    root: () => path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversations'),
    format: 'agy-steps-sqlite+protobuf@1.5',
    // 实测口径：格式逆向自单机 agy 1.5.23（样本有限）；宿主已升到 1.5.25、其格式未验证（见 transcript-agy.js 文件头）。
    validatedWith: 'agy 1.5.23（单机、样本有限；1.5.25 未验证）',
    exeNames: ['agy', 'antigravity'],
  },
]);

/** 全部合法来源 kind（冻结数组）。 */
export const SOURCE_KINDS = Object.freeze(HARNESSES.map((h) => h.kind));

/**
 * detectHarnessEnv 的歧义返回值：多个宿主同时命中、无法判定最内层时，kind 取这个值。
 * 调用方（auto-capture.js）见到它必须 fail-closed：不得登记 hostSessionIds、不得按 env/cwd 捕获。
 */
export const AMBIGUOUS_HARNESS = 'ambiguous-harness';

// ── B10：进程祖先链（env 二义时的消歧依据）────────────────────────────

/** 祖先链最多向上走几层（防超长链 / 环）；到 ppid 0/1 为止。 */
const ANCESTRY_MAX_DEPTH = 12;

/** hostAncestry() 的模块级缓存：每个进程只跑一次 ps。 */
let ancestryCache = null;

/**
 * 本进程的祖先链命令行（B10）：从近到远的字符串数组。
 * 经 `ps -axo pid=,ppid=,args=` 一次性取全表，从 process.pid 沿 ppid 向上走
 * （祖先链含 run.sh（sh）与宿主进程；本项目的 server 经 /bin/sh scripts/sedimem-run.sh mcp
 * 启动，所以必须沿链向上找，不能只看直接父进程）。最多 12 层，到 ppid 0/1 为止；
 * 结果模块级缓存。ps 不存在或失败 → []（于是 env 二义 → ambiguous-harness，fail-closed）。
 * 本项目的 run.sh 与 server 的命令行里没有 dsh/claude/codex/agy 字样（有测试断言把关），
 * 所以自己的祖先链不会把二义判给任何一个宿主。
 * @returns {string[]}
 */
export function hostAncestry() {
  if (ancestryCache) return ancestryCache;
  const out = [];
  try {
    const res = spawnSync('ps', ['-axo', 'pid=,ppid=,args='], { encoding: 'utf8' });
    if (res.status === 0 && typeof res.stdout === 'string' && res.stdout !== '') {
      const byPid = new Map();
      for (const line of res.stdout.split('\n')) {
        const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
        if (m) byPid.set(Number(m[1]), { ppid: Number(m[2]), args: m[3] });
      }
      const seen = new Set();
      let pid = process.pid;
      for (let depth = 0; depth < ANCESTRY_MAX_DEPTH && byPid.has(pid) && !seen.has(pid); depth++) {
        seen.add(pid);
        const { ppid, args } = byPid.get(pid);
        if (typeof args === 'string' && args !== '') out.push(args);
        if (!Number.isInteger(ppid) || ppid <= 1) break;
        pid = ppid;
      }
    }
  } catch {
    /* ps 不存在或失败 → 空链：env 二义时消不了歧，fail-closed */
  }
  ancestryCache = out;
  return out;
}

/** 命令行的可执行名之外还可能包着解释器 / 包装器：此时第二个 token 才是真正的程序。 */
const WRAPPER_EXES = new Set(['node', 'sh', 'bash', 'zsh', 'dash', 'env', 'exec', 'command', 'sudo', 'nohup', 'open']);

/**
 * 祖先进程的一条命令行是否是某宿主的进程（B10；主控收紧为只认可执行名与裸宿主名）。
 * - 可执行名：首个 token 的 basename；首 token 是解释器 / 包装器时再加第二个 token 的 basename；
 * - 裸宿主名：前 6 个 token 里不含 `/` 且与宿主可执行名**完全相等**的（`sh -c dsh mcp`）；
 * - DSH 桌面版的 App 路径（`DeepSeek Harness.app/…`，可执行名含空格）单独认。
 * 路径片段（`.claude/shell-snapshots/…`）、带前后缀的名字（`claudecode-helper`）都不算。
 * @param {object} h 注册表里的宿主
 * @param {string} line 祖先进程命令行
 * @returns {boolean}
 */
export function harnessMatchesProcess(h, line) {
  if (!h || !Array.isArray(h.exeNames) || typeof line !== 'string' || line.trim() === '') return false;
  const tokens = line.trim().split(/\s+/);
  const base = (t) => (t.includes('/') ? t.slice(t.lastIndexOf('/') + 1) : t).toLowerCase();
  const names = h.exeNames;
  const first = base(tokens[0] ?? '');
  if (names.includes(first)) return true;
  if (WRAPPER_EXES.has(first) && names.includes(base(tokens[1] ?? ''))) return true;
  const bare = tokens.slice(0, 6).filter((t) => !t.includes('/')).map((t) => t.toLowerCase());
  if (bare.some((n) => names.includes(n))) return true;
  return h.kind === 'dsh' && /(?:^|[\s/])DeepSeek Harness(?:[\s/]|$|\.app)/.test(line);
}

/** env 变量的有效值：字符串且去空白后非空；`0 / false / no / off` 这类关闭值视为未设置。 */
function envValue(e, name) {
  const v = e?.[name];
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (t === '' || t === '0' || t.toLowerCase() === 'false' || t.toLowerCase() === 'no' || t.toLowerCase() === 'off') return null;
  return t;
}

/** 该宿主在 env 里的 sessionEnv 会话 id（有效值），没有则 null。 */
function sessionEnvValue(h, e) {
  for (const name of h.sessionEnv) {
    const v = envValue(e, name);
    if (v !== null) return v;
  }
  return null;
}

/**
 * 从环境变量判断当前宿主（v1.4.4；B10 起 env 二义时用进程祖先链消歧，消不了就 fail-closed）。
 * 1) 收集 env 命中：envMark 命中的宿主集合 M、各宿主 sessionEnv 命中的集合 S。
 *    - M ∪ S 恰好一个宿主 → 照常返回 {kind, sessionId}（sessionId 取它的 sessionEnv，没有则 null）；
 *      都没有 → null。
 * 2) 多个宿主命中（M 里有宿主、S 里还有别的宿主；或 M 多于一个；或 S 多于一个）→ 用 ancestry 消歧：
 *    ancestry 是从近到远的祖先进程命令行数组；未传时由 hostAncestry() 惰性计算。
 *    从最近的祖先往远处找，第一个由 `harnessMatchesProcess` 判为「命中宿主」的祖先决定结果——返回该宿主的
 *    {kind, sessionId}（sessionId 取它的 sessionEnv，没有则 null）。正向嵌套（外层 DSH → 内层
 *    Claude）与反向嵌套（外层 Claude 的 Bash 里跑内层 DSH）的 env 签名完全相同
 *    （{CLAUDECODE, CLAUDE_CODE_SESSION_ID, DSH_SESSION_ID}），只有祖先链能区分方向。
 *    找不到任何命中宿主的祖先 → {kind: AMBIGUOUS_HARNESS, sessionId: null}（fail-closed）。
 * env / ancestry 参数可注入（测试），env 缺省读 process.env。
 * @param {object} [env]
 * @param {{ancestry?: string[]}} [opts]
 * @returns {{kind: string, sessionId: string|null}|null} kind 可能是 'ambiguous-harness'
 *   （AMBIGUOUS_HARNESS）；此时调用方不得登记、不得按 env/cwd 捕获。
 */
export function detectHarnessEnv(env = process.env, { ancestry } = {}) {
  const e = env && typeof env === 'object' ? env : {};
  const marked = HARNESSES.filter((h) => h.envMark && envValue(e, h.envMark) !== null);
  const sessionHits = [];
  for (const h of HARNESSES) {
    if (sessionEnvValue(h, e) !== null) sessionHits.push(h);
  }
  const hitKinds = new Set([...marked.map((h) => h.kind), ...sessionHits.map((h) => h.kind)]);
  if (hitKinds.size === 0) return null;
  if (hitKinds.size === 1) {
    // 单宿主命中：envMark 优先给「有标记无 id」的形态兜底（{CLAUDECODE:'1'} → claude + null）
    const h = marked.length === 1 ? marked[0] : sessionHits[0];
    return { kind: h.kind, sessionId: sessionEnvValue(h, e) };
  }
  // 多宿主命中：祖先链消歧（从近到远，第一个命中宿主胜出）；消不了 → fail-closed
  const chain = Array.isArray(ancestry) ? ancestry : hostAncestry();
  const hitList = HARNESSES.filter((h) => hitKinds.has(h.kind));
  for (const line of chain) {
    if (typeof line !== 'string' || line === '') continue;
    const winner = hitList.find((h) => harnessMatchesProcess(h, line));
    if (winner) return { kind: winner.kind, sessionId: sessionEnvValue(winner, e) };
  }
  return { kind: AMBIGUOUS_HARNESS, sessionId: null };
}

/**
 * 按 kind 取注册项；未知 kind 返回 null。
 * @param {string} kind
 * @returns {object|null}
 */
export function harnessByKind(kind) {
  return HARNESSES.find((h) => h.kind === kind) ?? null;
}
