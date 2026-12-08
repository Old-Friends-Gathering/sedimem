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
 * - exeNames（B10，主控收紧）：宿主进程的可执行名（小写）——祖先链消歧用。
 *   只看可执行名（B12：命令串里的裸宿主名不算，包装 shell 的命令串里常出现宿主名），匹配规则见
 *   harnessMatchesProcess / classifyAncestorLine。
 * - callMetaKeys（B14）：宿主随每次 tools/call 的 `_meta` 下发会话 id 的键（按序取第一个非空
 *   字符串）。给不了 env 会话 id 的宿主（实测 agy 1.5.25）走这条路；取值见 sessionIdFromCallMeta。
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
    // 实测口径（B14，agy 1.5.25 端到端）：宿主进程名是 `agy`；不给 MCP server 传任何
    // ANTIGRAVITY_* / AGY_* / GEMINI_* 环境变量——会话 id 只随每次 tools/call 的 _meta 下发
    // （键名见 callMetaKeys）。sessionEnv 仍保留：用户手工经 env 指定时照旧生效。
    validatedWith: 'agy 1.5.25（macOS，print 模式端到端；格式逆向自 1.5.23）',
    exeNames: ['agy', 'antigravity'],
    callMetaKeys: ['antigravity.google/conversation_id', 'antigravity.google/root_conversation_id'],
  },
]);

/** 全部合法来源 kind（冻结数组）。 */
export const SOURCE_KINDS = Object.freeze(HARNESSES.map((h) => h.kind));

/**
 * detectHarnessEnv 的歧义返回值：多个宿主同时命中、无法判定最内层时，kind 取这个值。
 * 调用方（auto-capture.js）见到它必须 fail-closed：不得登记 hostSessionIds、不得按 env/cwd 捕获。
 */
export const AMBIGUOUS_HARNESS = 'ambiguous-harness';

// ── 进程祖先链（B10 引入；B12 起宿主判定以「最近的非包装祖先」为准）────────────

/** 祖先链最多向上走几层（防超长链 / 环）；到 ppid 0/1 为止。 */
const ANCESTRY_MAX_DEPTH = 12;

/** hostAncestry() 的模块级缓存：每个进程只在成功后跑一次 ps。 */
let ancestryCache = null;

/**
 * 本进程的祖先链命令行（从近到远，**不含本进程**）。
 *
 * 真实形态（B12 更正注释）：`scripts/sedimem-run.sh` 用 `exec` 启动 server，所以本项目 server
 * 的真实链是 `node ← 宿主`（DSH 桌面版多一层 Helper：`node ← DeepSeek Harness Helper ← DeepSeek
 * Harness`）；启动器 shell 属于 wrapper，宿主判定时被跳过。
 *
 * 实现：经 `ps -axo pid=,ppid=,args=` 一次性取全表，从 process.ppid 沿 ppid 向上走，
 * 最多 12 层，到 ppid ≤ 1 为止；成功才写模块级缓存，ps 失败 / 输出为空不写缓存（下次再试）。
 *
 * 测试与排障覆盖：环境变量 `MEMO_HOST_ANCESTRY` 存在时直接返回它的 JSON 数组（解析失败按空数组
 * 处理），不调用 ps、不写缓存。仅用于测试与排障——它与宿主会话 env 是同一信任级别：
 * 谁能给 server 设 env，谁就能设它。
 *
 * 隐私：ps 全表的命令行只在内存里用于祖先链匹配，绝不进日志、账本、工具返回值或错误消息
 * （其它进程的命令行可能含令牌）；MEMO_HOST_ANCESTRY 的值同样只在内存里使用。
 * @returns {string[]}
 */
export function hostAncestry() {
  const override = process.env.MEMO_HOST_ANCESTRY;
  if (typeof override === 'string') {
    try {
      const parsed = JSON.parse(override);
      return Array.isArray(parsed) ? parsed.map((x) => String(x)) : [];
    } catch {
      return [];
    }
  }
  if (ancestryCache) return ancestryCache;
  const out = [];
  let ok = false;
  try {
    const res = spawnSync('ps', ['-axo', 'pid=,ppid=,args='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    if (res.status === 0 && typeof res.stdout === 'string' && res.stdout !== '') {
      ok = true;
      const byPid = new Map();
      for (const line of res.stdout.split('\n')) {
        const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
        if (m) byPid.set(Number(m[1]), { ppid: Number(m[2]), args: m[3] });
      }
      const seen = new Set();
      let pid = process.ppid; // 从最近祖先开始（不含本进程）
      for (
        let depth = 0;
        depth < ANCESTRY_MAX_DEPTH && Number.isInteger(pid) && pid > 1 && byPid.has(pid) && !seen.has(pid);
        depth++
      ) {
        seen.add(pid);
        const { ppid, args } = byPid.get(pid);
        if (typeof args === 'string' && args !== '') out.push(args);
        pid = ppid;
      }
    }
  } catch {
    /* ps 不存在或失败 → 本轮空链且不写缓存，下次调用再试 */
  }
  if (ok) ancestryCache = out;
  return out;
}

/**
 * 包装进程的可执行名（B12 1.2）：首个 token 的可执行名是这些的行一律是 wrapper（跳过）。
 * shell 一律是包装——即使命令串里出现宿主名（`sh -c "claude --version"` 是一个将要启动
 * claude 的 shell，不是宿主本身；真正的宿主进程会在链上更远一层）。
 */
const WRAP_EXES = new Set(['sh', 'bash', 'zsh', 'dash', 'env', 'exec', 'command', 'sudo', 'nohup', 'open']);

/** token 的可执行名：取 basename 并小写。 */
function exeBase(token) {
  const t = String(token ?? '');
  return (t.includes('/') ? t.slice(t.lastIndexOf('/') + 1) : t).toLowerCase();
}

/**
 * 祖先进程的一条命令行归入三类（B12 1.2，宿主判定的新依据）：
 * - `wrapper`：首个 token 的可执行名是 WRAP_EXES 之一（sh/bash/zsh/dash/env/exec/command/sudo/
 *   nohup/open）。shell 一律是包装，跳过。
 * - `host`：可执行名（首个 token 的 basename；首 token 是 `node` 时取第二个 token 的 basename）
 *   等于某宿主的 exeNames，或整行匹配 DSH 桌面版 App 路径 / 以 DeepSeek Harness 开头的 Helper。
 * - `other`：其余（`node --test …`、`node /x/mcp-proxy`、`/usr/local/bin/my-harness` 等）。
 * @param {string} line 祖先进程命令行
 * @returns {'wrapper'|'host'|'other'}
 */
export function classifyAncestorLine(line) {
  if (typeof line !== 'string' || line.trim() === '') return 'other';
  const tokens = line.trim().split(/\s+/);
  if (WRAP_EXES.has(exeBase(tokens[0]))) return 'wrapper';
  const exe = tokens[0] !== undefined && exeBase(tokens[0]) === 'node' ? exeBase(tokens[1]) : exeBase(tokens[0]);
  for (const h of HARNESSES) {
    if (Array.isArray(h.exeNames) && h.exeNames.includes(exe)) return 'host';
  }
  if (harnessMatchesProcess(harnessByKind('dsh'), line)) return 'host';
  return 'other';
}

/**
 * 祖先进程的一条命令行是否是**特定宿主**的进程（B12 修订）：
 * - wrapper 行一律 false（shell 不是宿主；「前 6 个 token 里的裸宿主名」规则已删除——终审指出它
 *   会把 `sh -c "claude --version"` 这类包装 shell 判成宿主）；
 * - 可执行名：首个 token 的 basename；首 token 是 `node` 时取第二个 token 的 basename；
 * - DSH 桌面版的 App 路径（`DeepSeek Harness.app/…`）与以 `DeepSeek Harness` 开头的 Helper 单独认。
 * 路径片段（`.claude/shell-snapshots/…`）、带前后缀的名字（`claudecode-helper`）都不算。
 * @param {object} h 注册表里的宿主
 * @param {string} line 祖先进程命令行
 * @returns {boolean}
 */
export function harnessMatchesProcess(h, line) {
  if (!h || !Array.isArray(h.exeNames) || typeof line !== 'string' || line.trim() === '') return false;
  const tokens = line.trim().split(/\s+/);
  // wrapper 行一律 false（shell 不是宿主；与 classifyAncestorLine 的 wrapper 判据同一张表）
  if (WRAP_EXES.has(exeBase(tokens[0]))) return false;
  const first = exeBase(tokens[0]);
  const exe = first === 'node' ? exeBase(tokens[1]) : first;
  if (h.exeNames.includes(exe)) return true;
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
 * 从环境变量 + 进程祖先链判断当前宿主（B12：由最近的非包装祖先进程决定宿主）。
 *
 * 背景（终审 R3-B1 blocker）：真实的 DSH 宿主进程不把 DSH_* 传给 MCP server（dsh 的 MCP client
 * 会清掉），Codex 没有任何 env 标记；Claude Code 会把 CLAUDECODE / CLAUDE_CODE_SESSION_ID 都传。
 * 于是「外层 Claude 的 Bash 里起内层 DSH」时，内层 server 的 env 只有外层 Claude 的两个标记——
 * 单命中。env 里的宿主标记可能来自外层（泄漏）也可能根本没有，所以 env 只在两种情况下被采信：
 * 祖先链里**完全没有**宿主信息；或用来给「祖先链认出的那个宿主」补会话 id。
 *
 * 算法：
 * 1) hits = env 里命中的宿主集合（envMark 命中 ∪ sessionEnv 命中；空白串与 0/false/no/off 视为未设置）。
 *    hits 为空 → null。
 * 2) lines = 祖先链里所有非 wrapper 的行（从近到远；ancestry 未传时由 hostAncestry() 惰性计算）。
 *    - lines 为空 → envOnly（祖先链没有任何信息：测试、launchd 直启等）。
 *    - 最近的非包装祖先（lines[0]）是宿主 H：
 *        H.kind ∈ hits → { kind: H.kind, sessionId: H 的 sessionEnv 值（没有则 null） }；
 *        H.kind ∉ hits → { kind: H.kind, sessionId: null }（认得出内层宿主，但它没给 env 标记；
 *          外层泄漏的标记不得使用）。
 *    - lines[0] 是 other（未知启动器 / 代理）：链上任何一层还有宿主 → AMBIGUOUS_HARNESS
 *      （分不清是哪一层，fail-closed）；链上完全没有宿主 → envOnly。
 * 3) envOnly：恰一个命中 → { kind, sessionId }（sessionId 取它的 sessionEnv，没有则 null）；
 *    多个命中 → AMBIGUOUS_HARNESS。
 *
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
  const hitList = HARNESSES.filter((h) => hitKinds.has(h.kind));
  const envOnly = () => (hitList.length === 1
    ? { kind: hitList[0].kind, sessionId: sessionEnvValue(hitList[0], e) }
    : { kind: AMBIGUOUS_HARNESS, sessionId: null });
  const chain = Array.isArray(ancestry) ? ancestry : hostAncestry();
  const lines = (Array.isArray(chain) ? chain : [])
    .filter((line) => typeof line === 'string' && line.trim() !== '' && classifyAncestorLine(line) !== 'wrapper');
  if (lines.length === 0) return envOnly();
  const first = lines[0];
  const nearest = HARNESSES.find((h) => harnessMatchesProcess(h, first));
  if (nearest) {
    // 最内层宿主 = 离 server 最近的宿主进程；env 只用来补会话 id
    return hitKinds.has(nearest.kind)
      ? { kind: nearest.kind, sessionId: sessionEnvValue(nearest, e) }
      : { kind: nearest.kind, sessionId: null };
  }
  // 最近非包装祖先不是宿主：链上任何一层还有宿主 → 分不清是哪一层（fail-closed）
  if (lines.some((line) => HARNESSES.some((h) => harnessMatchesProcess(h, line)))) {
    return { kind: AMBIGUOUS_HARNESS, sessionId: null };
  }
  return envOnly();
}

/**
 * 宿主随 tools/call 的 `_meta` 下发的会话 id（B14）。MCP 规范允许客户端在 params._meta 放
 * namespaced 数据；实测 agy 1.5.25 每次工具调用都带 `antigravity.google/conversation_id`，而 env 里
 * 没有任何宿主标记。按注册表的 callMetaKeys 逐宿主、逐键取第一个非空白字符串。
 * 只做取值：不校验 id 形态、不碰文件系统——调用方按 kind 做各自的校验与定位
 * （agy：findAgyConversationById 只认 uuid 且要求会话库存在，否则不采用）。
 * @param {unknown} meta tools/call 的 params._meta
 * @returns {{kind: string, sessionId: string}|null} 没有任何命中 → null
 */
export function sessionIdFromCallMeta(meta) {
  if (!meta || typeof meta !== 'object') return null;
  for (const h of HARNESSES) {
    for (const key of h.callMetaKeys ?? []) {
      const v = meta[key];
      if (typeof v === 'string' && v.trim() !== '') return { kind: h.kind, sessionId: v.trim() };
    }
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
