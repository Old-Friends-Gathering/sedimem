// session/auto-capture.js — 任务账本自动捕获（v1.4.x，issue #223）
//
// 设计（docs/06 §22.1）：v1.2 的账本捕获只有 CLI 手动入口，`captureOnClose`/`autoWatch`
// 在 policy 里声明了但从未实现，任务库长期使用时账本停在最后一次手动捕获。
// 本模块补两条自动路径：
//   1) MCP 挂车捕获：tools/call 分发完成后（session scope + 候选工具），检查绑定转录是否
//      增长；守卫链全部 stat 级（不解压 zstd、零 token），达阈值才 captureTask（rules 模式）。
//   2) close 捕获：memory_session_close 成功后 force 一次（兑现 captureOnClose）。
// fail-closed：任何失败只返回 {ran:false, reason}，绝不影响主工具调用。
// 运行状态 $MEMO_HOME/sessions/<taskId>/autocapture.json：可删（删了重新积累守卫基线）。
//
// 硬规则：
//   - 自动捕获一律 rules 模式（确定性零 token；LLM 模式只留给显式手动捕获）。
//   - captureTask 自带幂等（covered 去重）与账本锁（防重叠），这里不重复加锁。
//   - 非注入路径不产生任何记忆写入：本模块只写 sessions/<taskId>/autocapture.json 状态。

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { defaultPolicy } from '../config/policy.js';
import { systemClock } from '../core/clock.js';
import { cwdToSessionSlug, findCodexRolloutById, findLatestCodexRollout } from './transcript.js';
import { readBoundSessionIds, rememberSession } from './ledger.js';
import { claudeConfigRoot, findClaudeTranscriptById, findLatestClaudeTranscript } from './transcript-claude.js';
import {
  findAgyConversationById, findLatestAgyConversation,
  agyConversationsRoot as defaultAgyConversationsRoot,
  agySummariesDb as defaultAgySummariesDb,
} from './transcript-agy.js';
import { detectHarnessEnv, AMBIGUOUS_HARNESS, sessionIdFromCallMeta } from './harnesses.js';
import { createLlmPort } from '../llm/port.js';

const TASK_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** cwd 兜底 mtime 的未来上界余量：刚写完的文件 mtimeMs 常比 Date.now() 大零点几毫秒，
 * +1h 覆盖抖动；更远的未来（时钟回拨 / 异常文件）不当作「新鲜」（B10，四种来源统一）。 */
const CWD_FALLBACK_FUTURE_SLACK_MS = 3_600_000;

/**
 * 默认阈值（可被 config/policy.json 的 session.ledger.autoCapture 整体覆盖）。
 * captureTokens=30000 落实设计决定（docs/research/task-context-ledger-design.md §捕获时机）：
 * 「--if-needed：按 policy.session.captureTokens（默认 30000，真正实现旧 hintTokens）判断」。
 * 转录增长量在 stat 级只能拿到字节——用 bytesPerToken 折算阈值（中英混合 ≈4.4 B/token），
 * 30000 × 4.4 ≈ 132000 字节。要精确 token 数必须解压 zstd 全量重读，违背零成本守卫。
 */
const DEFAULTS = Object.freeze({
  enabled: true, captureTokens: 30_000, bytesPerToken: 4.4, minIntervalMs: 1_800_000, cooldownMs: 60_000,
  // cwd 兜底时限：候选转录的 mtime 必须在 now - cwdFallbackMaxAgeMs 之后（B7）。
  // 90 秒——停笔几分钟后另一个客户端进来，同 cwd 的旧转录不再被当成「当前会话」。
  cwdFallbackMaxAgeMs: 90_000,
});

/** 会触发挂车检查的工具（memory_session_close 的捕获走 handler 内部，不在挂车层）。 */
export const OFF_FILE = 'autocapture.off';

export function autoCaptureOff(memoHome) {
  return existsSync(path.join(memoHome, OFF_FILE));
}

export const AUTO_CAPTURE_TOOLS = Object.freeze(new Set([
  'memory_write', 'memory_supersede', 'memory_search', 'memory_brief',
  'memory_session_start', 'memory_session_checkpoint', 'memory_session_status',
  'memory_session_brief', 'memory_session_segments',
]));

/** MCP server 进程 cwd 可能不等于转录 cwd；可用 MEMO_CAPTURE_CWD 显式指定。 */
const CAPTURE_CWD = process.env.MEMO_CAPTURE_CWD || process.cwd();
const MEMO_HOME = process.env.MEMO_HOME || path.join(os.homedir(), '.memo');

function nowMs(clock = systemClock) {
  const v = clock?.nowMs?.() ?? clock?.now?.() ?? Date.now();
  return typeof v === 'number' ? v : Date.now();
}

export function autoCapturePolicy(policy = defaultPolicy) {
  const raw = policy?.session?.ledger?.autoCapture;
  return { ...DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) };
}

export function captureOnCloseEnabled(policy = defaultPolicy) {
  return policy?.session?.ledger?.captureOnClose !== false;
}

function ledgerDirExists(memoHome, taskId) {
  const dir = path.join(memoHome, 'sessions', taskId);
  return existsSync(path.join(dir, 'meta.json'))
    || existsSync(path.join(dir, 'segments.jsonl'))
    || existsSync(path.join(dir, 'index.json'));
}

/**
 * stat 级探测绑定转录（不解压）。绑定顺序：
 *   ① 显式 probe（仅测试注入）
 *   ② DSH_SESSION_ID 环境变量 → sessionsRoot/<slug>/<sessionId>/session.v4.jsonl.zstd
 *     （精确绑定——转录目录名唯一，与进程 cwd 是否等于会话 cwd 无关）
 *   ③ cwd → cwdToSessionSlug(cwd) 下 mtime 最新的转录（进程 cwd = 会话 cwd 的部署形态）
 * 找不到 → null。
 */
export function probeTranscript({ cwd, sessionsRoot, sessionId }) {
  const root = sessionsRoot || path.join(process.env.HOME ?? os.homedir(), '.dsh', 'sessions');
  if (!existsSync(root)) return null;
  if (sessionId) {
    let entries = [];
    try {
      entries = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory());
    } catch {
      return null;
    }
    for (const slug of entries) {
      const f = path.join(root, slug.name, sessionId, 'session.v4.jsonl.zstd');
      if (!existsSync(f)) continue;
      try {
        const st = statSync(f);
        return { mtimeMs: st.mtimeMs, size: st.size, sessionId };
      } catch {
        /* stat 失败继续找下一个 slug */
      }
    }
    return null; // 有 env 绑定但转录不存在：精确失败优于模糊猜测
  }
  const slugDir = path.join(root, cwdToSessionSlug(cwd));
  if (!existsSync(slugDir)) return null;
  let best = null;
  let entries = [];
  try {
    entries = readdirSync(slugDir, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    return null;
  }
  for (const e of entries) {
    const f = path.join(slugDir, e.name, 'session.v4.jsonl.zstd');
    if (!existsSync(f)) continue;
    try {
      const st = statSync(f);
      if (!best || st.mtimeMs > best.mtimeMs) best = { mtimeMs: st.mtimeMs, size: st.size, sessionId: e.name };
    } catch {
      /* stat 失败的目录跳过 */
    }
  }
  return best;
}

/** Codex 转录根（~/.codex/sessions；测试可注入）。 */
function codexSessionsRoot() {
  return path.join(process.env.HOME ?? os.homedir(), '.codex', 'sessions');
}

/** 探测 Codex rollout 的 stat（不存在返回 null）。 */
export function probeCodexTranscript({ file } = {}) {
  if (!file) return null;
  try {
    const st = statSync(file);
    return { mtimeMs: st.mtimeMs, size: st.size, sessionId: codexIdFromPath(file), file, kind: 'codex' };
  } catch {
    return null;
  }
}

/** 从 rollout 文件名取 Codex session id（rollout-...-<uuid>.jsonl）。 */
export function codexIdFromPath(file) {
  const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_[0-9a-f-]{36})?\.jsonl$/i.exec(String(file));
  return m ? m[1] : path.basename(String(file)).replace(/^rollout-/, '').replace(/\.jsonl$/, '');
}

/** Claude Code 转录根（<CLAUDE_CONFIG_DIR ?? ~/.claude>/projects，B8 与宿主同口径；测试可注入）。 */
function claudeProjectsRoot() {
  return path.join(claudeConfigRoot(), 'projects');
}

/** 探测 Claude Code 转录的 stat（不存在返回 null）。 */
export function probeClaudeTranscript({ file } = {}) {
  if (!file) return null;
  try {
    const st = statSync(file);
    return { mtimeMs: st.mtimeMs, size: st.size, sessionId: claudeSessionIdFromPath(file), file, kind: 'claude' };
  } catch {
    return null;
  }
}

/** 从转录文件名取 Claude session id（<uuid>.jsonl）；找不到就返回去扩展名的 basename。 */
export function claudeSessionIdFromPath(file) {
  const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(String(file));
  return m ? m[1] : path.basename(String(file)).replace(/\.jsonl$/, '');
}

/** 从 agy 会话库文件名取 conversation id（<uuid>.db → <uuid>）。 */
function agySessionIdFromPath(file) {
  return path.basename(String(file)).replace(/\.db$/, '');
}

/**
 * 探测 Antigravity CLI 会话库的 stat（不存在返回 null）。与 probeClaudeTranscript 对称。
 * B14（agy 1.5.25 端到端实测）：会话库是 WAL 模式——宿主运行期间新步只提交到 <file>-wal，
 * 主库文件到 checkpoint（进程退出，或 WAL 超过自动 checkpoint 阈值）才变；只看主库会把
 * 正在进行的会话判成「陈旧」。mtime 取两者较大、size 取两者之和（WAL checkpoint 回主库后
 * 清零，总和只增不减）。0 字节 WAL 只是宿主打开过库、不含内容，不计。
 */
export function probeAgyConversation({ file } = {}) {
  if (!file) return null;
  try {
    const st = statSync(file);
    let { mtimeMs, size } = st;
    try {
      const wal = statSync(`${file}-wal`);
      if (wal.size > 0) {
        mtimeMs = Math.max(mtimeMs, wal.mtimeMs);
        size += wal.size;
      }
    } catch {
      /* 没有 WAL：已 checkpoint，或宿主没在运行 */
    }
    return { mtimeMs, size, sessionId: agySessionIdFromPath(file), file, kind: 'agy' };
  } catch {
    return null;
  }
}

/**
 * 解析一个绑定会话的来源：先 DSH，再 Codex、Claude Code，最后 Antigravity CLI。
 * 返回 {kind:'dsh'|'codex'|'claude'|'agy', file?} 或 null；不读全文，只做 stat/文件名/元数据库。
 */
export function resolveSessionSource({
  sessionId, cwd, sessionsRoot, codexRoot, claudeRoot, agyRoot, agySummariesDb,
  lookbackDays = 2, now = Date.now(),
} = {}) {
  if (sessionId) {
    const dsh = probeTranscript({ cwd, sessionsRoot, sessionId });
    if (dsh) return { kind: 'dsh', probe: dsh };
    const codexFile = findCodexRolloutById(codexRoot || codexSessionsRoot(), sessionId);
    if (codexFile) return { kind: 'codex', file: codexFile, probe: probeCodexTranscript({ file: codexFile }) };
    const claudeFile = findClaudeTranscriptById(claudeRoot || claudeProjectsRoot(), sessionId);
    if (claudeFile) return { kind: 'claude', file: claudeFile, probe: probeClaudeTranscript({ file: claudeFile }) };
    const agyFile = findAgyConversationById(agyRoot || defaultAgyConversationsRoot(), sessionId);
    if (agyFile) return { kind: 'agy', file: agyFile, probe: probeAgyConversation({ file: agyFile }) };
    return null;
  }
  if (cwd) {
    const dsh = probeTranscript({ cwd, sessionsRoot });
    if (dsh) return { kind: 'dsh', probe: dsh };
    const codexFile = findLatestCodexRollout({ sessionsRoot: codexRoot || codexSessionsRoot(), cwd, lookbackDays, now });
    if (codexFile) return { kind: 'codex', file: codexFile, probe: probeCodexTranscript({ file: codexFile }), sessionId: codexIdFromPath(codexFile) };
    const claudeFile = findLatestClaudeTranscript({ projectsRoot: claudeRoot || claudeProjectsRoot(), cwd, lookbackDays, now });
    if (claudeFile) {
      return {
        kind: 'claude',
        file: claudeFile,
        probe: probeClaudeTranscript({ file: claudeFile }),
        sessionId: claudeSessionIdFromPath(claudeFile),
      };
    }
    const agyFile = findLatestAgyConversation({
      conversationsRoot: agyRoot || defaultAgyConversationsRoot(),
      summariesDb: agySummariesDb || defaultAgySummariesDb(),
      cwd,
      lookbackDays,
      now,
    });
    if (agyFile) {
      return {
        kind: 'agy',
        file: agyFile,
        probe: probeAgyConversation({ file: agyFile }),
        sessionId: agySessionIdFromPath(agyFile),
      };
    }
  }
  return null;
}

export function readAutoCaptureState(memoHome, taskId, sessionId) {
  const file = path.join(memoHome, 'sessions', taskId, 'autocapture.json');
  if (!existsSync(file)) return null;
  let v;
  try {
    v = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null; // 坏状态文件 = 重新积累
  }
  if (!v || typeof v !== 'object') return null;
  if (typeof sessionId === 'string' && sessionId !== '') {
    const per = v.sessions && typeof v.sessions === 'object' ? v.sessions[sessionId] : null;
    if (per && typeof per === 'object') return per;
    // 旧格式只有顶层状态：只有主会话能复用它，其它会话视为首次。
    return v.sessionId === sessionId ? v : null;
  }
  return v;
}

function writeAutoCaptureState(memoHome, taskId, patch, sessionId) {
  const dir = path.join(memoHome, 'sessions', taskId);
  mkdirSync(dir, { recursive: true });
  const prev = readAutoCaptureState(memoHome, taskId) ?? {};
  const next = { ...prev };
  if (typeof sessionId === 'string' && sessionId !== '') {
    const sessions = prev.sessions && typeof prev.sessions === 'object' ? prev.sessions : {};
    sessions[sessionId] = { ...(sessions[sessionId] ?? {}), ...patch };
    next.sessions = sessions;
    // 主会话（最近一次 bind）才更新顶层，保持旧读法兼容。
    if (!prev.sessionId || prev.sessionId === sessionId) {
      next.sessionId = sessionId;
      Object.assign(next, patch);
    }
  } else {
    Object.assign(next, patch);
  }
  // 尾换行（Q8：文件末尾必须有换行符）
  writeFileSync(path.join(dir, 'autocapture.json'), `${JSON.stringify(next)}\n`);
  return next;
}

/**
 * 守卫链（纯函数，便于单测）：
 *   disabled > bad-task-id > no-transcript > no-ledger(非 force)
 *   > first-run(ok) > unchanged > cooldown > threshold-reached(ok) > interval-elapsed(ok) > below-threshold
 */
export function decideAutoCapture({ memoHome, taskId, policy = defaultPolicy, clock, probe, state, force = false, requireLedger = true }) {
  const pol = autoCapturePolicy(policy);
  if (!pol.enabled) return { ok: false, reason: 'disabled' };
  if (autoCaptureOff(memoHome)) return { ok: false, reason: 'disabled-by-file' };
  if (!TASK_ID_RE.test(String(taskId ?? ''))) return { ok: false, reason: 'bad-task-id' };
  if (!probe) return { ok: false, reason: 'no-transcript' };
  if (requireLedger && !force && !ledgerDirExists(memoHome, taskId)) return { ok: false, reason: 'no-ledger' };
  if (!state) return { ok: true, reason: 'first-run' };
  if (!force && probe.mtimeMs === state.mtimeMs && probe.size === state.size) return { ok: false, reason: 'unchanged' };
  const now = nowMs(clock);
  if (!force && typeof state.lastSuccessAt === 'number' && now - state.lastSuccessAt < pol.cooldownMs) {
    return { ok: false, reason: 'cooldown', waitMs: pol.cooldownMs - (now - state.lastSuccessAt) };
  }
  const growth = probe.size - (Number.isFinite(state.size) ? state.size : 0);
  if (force) return { ok: true, reason: 'forced', growth };
  const byteThreshold = Math.max(1, Math.round(pol.captureTokens * pol.bytesPerToken));
  if (growth >= byteThreshold) return { ok: true, reason: 'threshold-reached', growth };
  // 只按 30k 阈值捕获；不再用 interval-elapsed 在任意增长时兜底（会产生大量小段）。
  return { ok: false, reason: 'below-threshold', growth };
}

/**
 * cwd 兜底按宿主限定（B12，终审 R3-7）：在 kind 宿主**自己的转录**里找「新鲜」候选。
 * 三处共用（挂车层 cwd 兜底 / 周期扫描 / 收官捕获的 maybeAutoCapture harnessKind 路径），
 * 时限与上界一致：候选 mtime 必须落在 [now - maxAgeMs, now + CWD_FALLBACK_FUTURE_SLACK_MS]。
 * 未知 kind 显式返回 null（终审 R3-11 空落地：将来加宿主时不会误捕 DSH）。
 * 返回 {kind, probe, sessionId, file?}（dsh 无 file——读转录时按 cwd slug 再定位），没有新鲜候选 → null。
 */
function scanHostCwdTranscript(kind, {
  cwd, now, maxAgeMs, sessionsRoot, codexRoot, claudeRoot, agyRoot, agySummariesDb,
} = {}) {
  if (!cwd || !Number.isFinite(now)) return null;
  const max = Number.isFinite(maxAgeMs) && maxAgeMs >= 0 ? maxAgeMs : DEFAULTS.cwdFallbackMaxAgeMs;
  const minMtimeMs = now - max;
  const maxMtimeMs = now + CWD_FALLBACK_FUTURE_SLACK_MS;
  const fresh = (probe) => (probe && probe.mtimeMs >= minMtimeMs && probe.mtimeMs <= maxMtimeMs ? probe : null);
  if (kind === 'codex') {
    const file = findLatestCodexRollout({ sessionsRoot: codexRoot || codexSessionsRoot(), cwd, now });
    const probe = fresh(probeCodexTranscript({ file }));
    return probe ? { kind, probe, sessionId: codexIdFromPath(file), file } : null;
  }
  if (kind === 'claude') {
    const file = findLatestClaudeTranscript({ projectsRoot: claudeRoot || claudeProjectsRoot(), cwd, now });
    const probe = fresh(probeClaudeTranscript({ file }));
    return probe ? { kind, probe, sessionId: claudeSessionIdFromPath(file), file } : null;
  }
  if (kind === 'agy') {
    const file = findLatestAgyConversation({
      conversationsRoot: agyRoot || defaultAgyConversationsRoot(),
      summariesDb: agySummariesDb || defaultAgySummariesDb(),
      cwd,
      now,
    });
    const probe = fresh(probeAgyConversation({ file }));
    return probe ? { kind, probe, sessionId: agySessionIdFromPath(file), file } : null;
  }
  // dsh：进程 cwd 折算 slug 目录下 mtime 最新的转录（绑定顺序 ③）。只在兜底链末位走到
  //（注册表里 dsh 没有 envMark，有 DSH_SESSION_ID 时已经拿到 sid）。
  if (kind !== 'dsh') return null;
  const probe = fresh(probeTranscript({ cwd, sessionsRoot }));
  return probe ? { kind, probe, sessionId: probe.sessionId } : null;
}

/**
 * 挂车自动捕获。返回（成功）：
 *   { ran:true, reason, created, skipped, segments, staleTombstoneErrors? }
 *   staleTombstoneErrors：本次 captureTask 带回的「失效段打墓碑失败清单」（B12，仅非空时带上——
 *   失败不得静默：读视图里被撤回的旧决定仍与新段并列，调用方要能看见）。
 * （跳过/失败）：
 *   { ran:false, reason, code?, message? }
 * captureOnClose 场景传 force:true + captureOnClose:true —— 额外要求 policy 允许 close 捕获。
 * B12 新增可选入参 harnessKind：调用方（周期扫描 / 收官捕获）传 detectHarnessEnv(process.env)
 * 的无歧义 kind——没有会话 id、按 cwd 兜底时只在**该宿主**的转录里找（时限与挂车层一致）；
 * 歧义时调用方不传（收官捕获歧义时照旧不捕获）。没有任何宿主标记时也不传：按
 * DSH → Codex → Claude → agy 的既有顺序找，受 cwd 兜底时限约束。
 */
export async function maybeAutoCapture({
  memoHome, taskId, cwd = CAPTURE_CWD, sessionsRoot, sessionId, policy = defaultPolicy, clock = systemClock,
  captureTaskImpl, probe, force = false, requireLedger = true, captureOnClose = false, llmPort, harnessKind,
  sourceKind, codexFile, codexRoot, claudeFile, claudeRoot, agyFile, agyRoot, agySummariesDb, now,
} = {}) {
  try {
    if (captureOnClose && !captureOnCloseEnabled(policy)) return { ran: false, reason: 'capture-on-close-disabled' };
    // now 可注入（postToolAutoCapture 经 overrides 透传，测试用它对齐夹具 mtime/日期目录）；
    // 缺省取 nowMs(clock)。
    const resolvedNow = Number.isFinite(now) ? now : nowMs(clock);
    const state = readAutoCaptureState(memoHome, taskId, sessionId);
    // 绑定优先级：显式参数/env（MCP 层注入）→ meta.json.hostSessionId（memo session bind，agent shell
    // 里有 DSH_SESSION_ID 而宿主 spawn 的 server 进程没有——issue #225 后续）。都不在才退 cwd slug。
    const sid = sessionId ?? readBoundSessionId(memoHome, taskId) ?? undefined;
    // 来源解析优先级：
    //   ① 显式 sourceKind（挂车层按宿主 env 会话 id 注入的形态）
    //   ② B12：没有会话 id 且给了 harnessKind（周期扫描 / 收官捕获传 detectHarnessEnv 的无歧义
    //      kind）→ cwd 兜底只在**该宿主**的转录里找（时限与挂车层一致；未知 kind → null，
    //      fail-closed 不回退全宿主扫描）；找不到新鲜候选按 no-transcript 返回。
    //   ③ 其余（显式/env/绑定的会话 id，或无宿主信息的 cwd 兜底）→ 按 DSH → Codex → Claude → agy
    //      解析（docs/06 绑定顺序；无宿主标记时保持既有顺序，受 cwd 兜底时限约束）。
    let resolved;
    if (sourceKind) {
      resolved = { kind: sourceKind, file: sourceKind === 'claude' ? claudeFile : sourceKind === 'agy' ? agyFile : codexFile };
    } else if (!sid && harnessKind) {
      const found = scanHostCwdTranscript(harnessKind, {
        cwd, now: resolvedNow, maxAgeMs: autoCapturePolicy(policy).cwdFallbackMaxAgeMs,
        sessionsRoot, codexRoot, claudeRoot, agyRoot, agySummariesDb,
      });
      if (!found) return { ran: false, reason: 'no-transcript' };
      resolved = found;
    } else {
      resolved = resolveSessionSource({ sessionId: sid, cwd, sessionsRoot, codexRoot, claudeRoot, agyRoot, agySummariesDb, now: resolvedNow });
    }
    // 显式 sourceKind 但没带转录文件（挂车层只注入 env 会话 id 的形态）：仍按同源把文件解析出来
    if (sourceKind && !resolved.file) {
      const found = resolveSessionSource({ sessionId: sid, cwd, sessionsRoot, codexRoot, claudeRoot, agyRoot, agySummariesDb, now: resolvedNow });
      if (found && found.kind === sourceKind) resolved = found;
    }
    const kind = resolved?.kind ?? 'dsh';
    const resolvedFile = resolved?.file ?? (kind === 'claude' ? claudeFile : kind === 'agy' ? agyFile : codexFile);
    const tx = probe ?? (kind === 'codex'
      ? probeCodexTranscript({ file: resolvedFile })
      : kind === 'claude'
        ? probeClaudeTranscript({ file: resolvedFile })
        : kind === 'agy'
          ? probeAgyConversation({ file: resolvedFile })
          : probeTranscript({ cwd, sessionsRoot, sessionId: sid }));
    const d = decideAutoCapture({ memoHome, taskId, policy, clock, probe: tx, state, force, requireLedger });
    if (!d.ok) return { ran: false, reason: d.reason, ...(d.waitMs !== undefined ? { waitMs: d.waitMs } : {}) };
    // B10：没有任何会话 id（显式参数 / 宿主 env / 绑定 id 都没有）而按 cwd 兜底解析到转录时，
    // probe.mtimeMs 必须落在 [now - cwdFallbackMaxAgeMs, now + 3600000] 之内——周期扫描与收官
    // 捕获（captureOnClose）一视同仁，收官捕获不再豁免；否则同 cwd 里几十小时前的陈旧转录会在
    // 关库时入账。按 id（显式 / env / 绑定）定位的路径不受时限约束（绑定的会话停笔几小时后再
    // 关库，收官捕获照常工作）。放在 decideAutoCapture 守卫之后：disabled / no-transcript 等
    // 既有原因优先于这个新原因。
    if (!sid && resolved?.kind && resolved.probe) {
      const pol = autoCapturePolicy(policy);
      const maxAgeMs = Number.isFinite(pol.cwdFallbackMaxAgeMs) && pol.cwdFallbackMaxAgeMs >= 0
        ? pol.cwdFallbackMaxAgeMs
        : DEFAULTS.cwdFallbackMaxAgeMs;
      const m = resolved.probe.mtimeMs;
      if (!(m >= resolvedNow - maxAgeMs && m <= resolvedNow + CWD_FALLBACK_FUTURE_SLACK_MS)) {
        return { ran: false, reason: 'cwd-fallback-stale' };
      }
    }
    const impl = captureTaskImpl ?? (await import('./capture.js')).captureTask;
    // sid 必须透传给 captureTask：否则它按 cwd slug 找转录——MCP server 进程 cwd 是宿主
    // profiles 目录，slug 永远匹配不上（bind 的意义就是让捕获用对转录，issue #225/#230）。
    // 捕获模式按 policy.session.ledger.llmMode（用户要求 llm 录入）；llm 模式注入就绪的
    // llmPort（key 解析 policy→env→~/.config/sedimem/llm-key），未就绪不透传——captureTask
    // 内部回落 rules + fallbackReason，fail-closed 永不抛。
    const ledgerPolicy = policy?.session?.ledger ?? {};
    const mode = ledgerPolicy.llmMode === 'llm' ? 'llm' : 'rules';
    let port;
    if (mode === 'llm') {
      port = llmPort ?? globalThis.__memoLlmPort ?? createLlmPort({ policy });
      const ready = typeof port?.ready === 'function' ? port.ready() : port?.ready;
      if (ready === false) port = undefined;
    }
    const res = await impl({
      memoHome, taskId, cwd, mode, sessionId: sid,
      sourceKind: kind,
      ...(kind === 'codex' ? { codexFile: resolvedFile, codexSessionsRoot: codexRoot } : {}),
      ...(kind === 'claude' ? { claudeFile: resolvedFile, claudeProjectsRoot: claudeRoot } : {}),
      ...(kind === 'agy' ? { agyFile: resolvedFile, agyConversationsRoot: agyRoot } : {}),
      ...(port ? { llmPort: port } : {}),
    });
    writeAutoCaptureState(memoHome, taskId, {
      mtimeMs: tx.mtimeMs,
      size: tx.size,
      sessionId: res?.segments?.[0]?.source?.sessionId ?? state?.sessionId ?? tx.sessionId ?? sid ?? null,
      lastSuccessAt: resolvedNow,
      lastAttemptAt: resolvedNow,
    }, sid);
    return {
      ran: true,
      reason: d.reason,
      created: res?.created ?? 0,
      skipped: res?.skipped ?? 0,
      segments: res?.segments?.length ?? 0,
      // B12（终审 R3-5）：失效段打墓碑失败不静默——非空时随成功返回值带出（watcher 据此打日志）
      ...(Array.isArray(res?.staleTombstoneErrors) && res.staleTombstoneErrors.length > 0
        ? { staleTombstoneErrors: res.staleTombstoneErrors }
        : {}),
    };
  } catch (e) {
    try {
      const sid2 = sessionId ?? readBoundSessionId(memoHome, taskId) ?? undefined;
      const tx2 = probe ?? probeTranscript({ cwd, sessionsRoot, sessionId: sid2 });
      const now = nowMs(clock);
      writeAutoCaptureState(memoHome, taskId, {
        lastAttemptAt: now,
        ...(tx2 && !readAutoCaptureState(memoHome, taskId, sid2) ? { mtimeMs: tx2.mtimeMs, size: tx2.size } : {}),
      }, sid2);
    } catch {
      /* 状态写失败不影响 fail-closed 返回 */
    }
    return { ran: false, reason: 'error', code: e?.code ?? 'E_CAPTURE_FAILED', message: e?.message ?? String(e) };
  }
}

export function isAutoCaptureCandidateTool(name) {
  return AUTO_CAPTURE_TOOLS.has(name);
}

/**
 * 读 meta.json 里 agent 显式绑定的宿主会话 id（`memo session bind --session-id`）。
 * 背景（issue #225 后续）：DSH_SESSION_ID 在 agent 的 bash env 里有、在宿主 spawn 的
 * MCP server 进程 env 里没有；server 进程 cwd 也不是会话目录，cwd slug 兜底会跟错文件。
 * 所以由 agent 在开工时把当前会话 id 绑进任务 meta，自动捕获按它精确定位转录。
 * @returns {string|null} hostSessionId（非空字符串）或 null
 */
export function readBoundSessionId(memoHome, taskId) {
  let raw;
  try {
    raw = readFileSync(path.join(memoHome, 'sessions', taskId, 'meta.json'), 'utf8');
  } catch {
    return null;
  }
  try {
    const meta = JSON.parse(raw);
    const ids = Array.isArray(meta?.hostSessionIds) ? meta.hostSessionIds : [];
    const primary = typeof meta?.hostSessionId === 'string' ? meta.hostSessionId : '';
    const all = [primary, ...ids].filter((x) => typeof x === 'string' && x.trim() !== '');
    return all.length > 0 ? all[0].trim() : null;
  } catch {
    return null;
  }
}

/** 单次挂车检查硬超时：捕获慢（大 zstd）也不拖住工具响应。 */
const POST_TOOL_TIMEOUT_MS = 15_000;

/**
 * server.js tools/call 成功路径的挂钩。非 session scope / 非候选工具 → null；
 * 宿主歧义（AMBIGUOUS_HARNESS）或 cwd 兜底找不到可用转录 → null（不登记、不捕获）；
 * 其余 → maybeAutoCapture（自带 try/catch + 超时，绝不抛出）。
 * meta 是 tools/call 的 params._meta（宿主可能随每次调用下发会话 id，B14）。
 * overrides 仅测试注入（memoHome/taskId/cwd/policy/clock/captureTaskImpl/probe/env/
 * sessionId/codexRoot/claudeRoot/agyRoot/agySummariesDb/now/ancestry/meta）。
 */
export async function postToolAutoCapture({ state, toolName, args, meta, overrides = {} } = {}) {
  try {
    // 生效 scope：调用参数显式给的就优先（memory_write --scope / memory_session_* --task），
    // 否则退回连接级 scope。只认 session:<taskId>——挂车捕获只维护任务账本。
    let scope = typeof state?.scope === 'string' ? state.scope : '';
    const argScope = typeof args?.scope === 'string' ? args.scope : '';
    if (argScope.startsWith('session:')) {
      scope = argScope;
    } else if (typeof args?.task === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(args.task)) {
      scope = `session:${args.task}`;
    }
    if (!scope.startsWith('session:')) return null;
    if (!isAutoCaptureCandidateTool(toolName)) return null;
    const taskId = scope.slice('session:'.length);
    // MCP 层负责把宿主环境绑定进来：会话 id（精确）+ server 进程 cwd（兜底 slug）。
    // env 可经 overrides 注入（测试）；宿主判定一律走 detectHarnessEnv（harnesses.js 注册表），
    // env 二义时由 detectHarnessEnv 内部沿祖先链消歧（overrides.ancestry 仅测试注入）。
    const env = overrides.env && typeof overrides.env === 'object' ? overrides.env : process.env;
    const harness = detectHarnessEnv(env, Array.isArray(overrides.ancestry) ? { ancestry: overrides.ancestry } : undefined);
    // 歧义（多个宿主同时命中、无法判定最内层）：fail-closed，不登记、不按 env/cwd 捕获。
    if (harness?.kind === AMBIGUOUS_HARNESS) return null;
    // 会话 id 取值顺序：显式注入 → 宿主 env（最内层宿主的 sessionEnv）→ 之前登记的 state。
    let sid = overrides.sessionId || harness?.sessionId || state?.sessionId || undefined;
    let source = {};
    // 取到的会话 id 来自当前宿主的 sessionEnv（detectHarnessEnv 命中）→ 按该宿主的转录捕获
    //（dsh / claude / agy）；显式注入 / state 回落时不在此定 kind，交给 resolveSessionSource
    // 按 DSH→Codex→Claude→Antigravity 解析。
    if (!overrides.sessionId && harness
      && typeof harness.sessionId === 'string' && harness.sessionId !== ''
      && sid === harness.sessionId) {
      source = { sourceKind: harness.kind };
    }
    // B14（agy 1.5.25 实测）：宿主不给 env 会话 id，而是随每次 tools/call 的 _meta 下发。与 env
    // 会话 id 同等对待——精确 id，不是 cwd 猜的：只认 uuid 形态且会话库存在的值；祖先链 / env
    // 认出的宿主与它不是同一家 → 证据矛盾，不采信（照旧走下面的 cwd 兜底）。
    if (!sid) {
      const callMeta = overrides.meta && typeof overrides.meta === 'object' ? overrides.meta : meta;
      const hit = sessionIdFromCallMeta(callMeta);
      const agyFile = (!harness || harness.kind === hit?.kind) && hit?.kind === 'agy'
        ? findAgyConversationById(overrides.agyRoot || defaultAgyConversationsRoot(), hit.sessionId)
        : null;
      if (agyFile) {
        sid = hit.sessionId;
        source = { sourceKind: 'agy', agyFile };
      }
    }
    if (!sid) {
      // cwd 兜底（一次性）：猜出来的 id 只做本次捕获，一律不 rememberSession——不进
      // hostSessionIds，watcher 也就不会按它续捕。已知宿主只查该宿主自己的转录（Claude 就只查
      // Claude，agy 就只查 agy）；未知宿主（无任何宿主标记的进程——DSH 宿主 spawn 的 server 进程
      // 就是这种形态）按 Codex→Claude→agy→DSH cwd slug（docs/06 绑定顺序 ③，v1.4.x 起就有），
      // 但候选 mtime 必须落在 now - cwdFallbackMaxAgeMs（默认 90s）之内——防止把同 cwd 里陈旧的
      // 其他会话转录误当「当前会话」捕获。四家都找不到就返回。
      // B12：fresh + scanHost 抽成模块级 scanHostCwdTranscript，供三处共用（时限与上界一致）。
      // 与下面 maybeAutoCapture 的 cwd 取值保持同一口径（overrides.cwd 可注入，测试用）
      const fallbackCwd = (typeof state?.cwd === 'string' && state.cwd) || (typeof overrides.cwd === 'string' && overrides.cwd) || CAPTURE_CWD;
      const pol = autoCapturePolicy(overrides.policy);
      const fallbackNow = Number.isFinite(overrides.now) ? overrides.now : nowMs(overrides.clock);
      const scanHost = (kind) => {
        const found = scanHostCwdTranscript(kind, {
          cwd: fallbackCwd, now: fallbackNow, maxAgeMs: pol.cwdFallbackMaxAgeMs,
          sessionsRoot: overrides.sessionsRoot,
          codexRoot: overrides.codexRoot, claudeRoot: overrides.claudeRoot,
          agyRoot: overrides.agyRoot, agySummariesDb: overrides.agySummariesDb,
        });
        if (!found) return null;
        return {
          sid: found.sessionId,
          source: {
            sourceKind: kind,
            ...(kind === 'codex' ? { codexFile: found.file } : {}),
            ...(kind === 'claude' ? { claudeFile: found.file } : {}),
            ...(kind === 'agy' ? { agyFile: found.file } : {}),
          },
        };
      };
      const order = harness ? [harness.kind] : ['codex', 'claude', 'agy', 'dsh'];
      let found = null;
      for (const kind of order) {
        found = scanHost(kind);
        if (found) break;
      }
      if (!found) return null;
      sid = found.sid;
      source = found.source;
    } else {
      // 非猜测的会话 id（显式注入 / 宿主 env / 已登记 state）→ 照旧登记，watcher 按它续捕。
      rememberSession({ memoHome: MEMO_HOME, taskId, hostSessionId: sid });
    }
    const run = maybeAutoCapture({
      memoHome: MEMO_HOME, taskId, cwd: CAPTURE_CWD,
      sessionId: sid,
      ...source,
      ...overrides,
    });
    const timer = new Promise((resolve) => {
      const t = setTimeout(() => resolve({ ran: false, reason: 'timeout' }), POST_TOOL_TIMEOUT_MS);
      if (typeof t.unref === 'function') t.unref();
    });
    return await Promise.race([run, timer]);
  } catch {
    return null;
  }
}


// ===== 周期扫描（v1.4.1）：不依赖 memory_* 工具调用，后台按转录增长触发 =====

const WATCHER_PID_NAME = 'autocapture-watch.pid';

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

/** 列出 open 任务 id（读登记文件；不看目录，避免把已删任务算进来）。 */
export function listOpenTaskIds(memoHome) {
  const dir = path.join(memoHome, 'sessions');
  let names = [];
  try {
    names = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  const seen = new Set();
  const add = (id) => {
    if (TASK_ID_RE.test(id) && !seen.has(id)) { seen.add(id); out.push(id); }
  };
  for (const ent of names) {
    if (ent.isFile() && ent.name.endsWith('.json')) {
      // 旧登记文件：sessions/<taskId>.json
      let reg;
      try { reg = JSON.parse(readFileSync(path.join(dir, ent.name), 'utf8')); } catch { continue; }
      if (reg && reg.status === 'open') add(String(reg.id ?? ent.name.slice(0, -5)));
    } else if (ent.isDirectory()) {
      // v1.4 账本目录：sessions/<taskId>/meta.json（登记文件可能已被删/从未写过）
      try {
        const meta = JSON.parse(readFileSync(path.join(dir, ent.name, 'meta.json'), 'utf8'));
        if (meta && meta.status === 'open') add(String(meta.taskId ?? ent.name));
      } catch { /* 无 meta 的目录不是任务库 */ }
    }
  }
  return out;
}

function acquireWatcherPid(memoHome) {
  const file = path.join(memoHome, WATCHER_PID_NAME);
  const readPid = () => {
    try {
      return Number.parseInt(readFileSync(file, 'utf8').trim(), 10);
    } catch {
      return NaN;
    }
  };
  try {
    mkdirSync(memoHome, { recursive: true });
    writeFileSync(file, `${process.pid}\n`, { flag: 'wx' });
    return { file, acquired: true };
  } catch (e) {
    if (e?.code !== 'EEXIST') return { file, acquired: false };
    const old = readPid();
    if (pidAlive(old)) return { file, acquired: false };
    try { writeFileSync(file, `${process.pid}\n`); } catch { return { file, acquired: false }; }
    return { file, acquired: true };
  }
}

/**
 * 启动周期扫描（单例）。每个 tick 对每个 open 任务调用 maybeAutoCapture。
 * 返回 { started, stop }；started=false 表示已有存活 watcher 或 disabled。
 */
export function startAutoCaptureWatcher({
  memoHome = MEMO_HOME, intervalMs = 60_000, policy = defaultPolicy, clock = systemClock,
  log = () => {}, maybeImpl = maybeAutoCapture, pidFile,
} = {}) {
  const pol = autoCapturePolicy(policy);
  if (!pol.enabled) return { started: false, reason: 'disabled', stop: () => {} };
  if (autoCaptureOff(memoHome)) return { started: false, reason: 'disabled-by-file', stop: () => {} };
  const lock = pidFile
    ? (() => { try { mkdirSync(path.dirname(pidFile), { recursive: true }); writeFileSync(pidFile, `${process.pid}\n`, { flag: 'wx' }); return { file: pidFile, acquired: true }; } catch { return { file: pidFile, acquired: false }; } })()
    : acquireWatcherPid(memoHome);
  if (!lock.acquired) return { started: false, reason: 'already-running', stop: () => {} };

  let running = false;
  let stopped = false;
  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try {
      // B12：tick 先做宿主判定——无歧义时把 harnessKind 传给 maybeAutoCapture，cwd 兜底只在
      // 该宿主的转录里找（终审 R3-7）；歧义时不传（各任务无绑定 id 时保持既有全宿主顺序）。
      const harness = detectHarnessEnv(process.env);
      const harnessKind = harness && harness.kind !== AMBIGUOUS_HARNESS ? harness.kind : undefined;
      for (const taskId of listOpenTaskIds(memoHome)) {
        const ids = readBoundSessionIds(memoHome, taskId);
        const targets = ids.length > 0 ? ids : [undefined];
        for (const sid of targets) {
          const r = await maybeImpl({
            memoHome, taskId, policy, clock,
            ...(sid ? { sessionId: sid } : {}),
            ...(harnessKind ? { harnessKind } : {}),
          });
          if (r?.ran) log(`[autocapture] ${taskId}${sid ? ` (${sid.slice(-6)})` : ''}: ${r.reason} created=${r.created ?? 0}`);
          // B12（终审 R3-5）：失效段打墓碑失败不静默——日志带段 id 与错误码
          if (r?.ran && Array.isArray(r.staleTombstoneErrors)) {
            for (const t of r.staleTombstoneErrors) {
              log(`[autocapture] ${taskId}: 失效段打墓碑失败 id=${t.id} code=${t.code ?? 'E_TOMBSTONE_FAILED'} ${t.message ?? ''}`);
            }
          }
        }
      }
    } catch (e) {
      log(`[autocapture] tick failed: ${e?.message ?? e}`);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => { void tick(); }, Math.max(5_000, Number(intervalMs) || 60_000));
  if (typeof timer.unref === 'function') timer.unref();
  void tick();
  return {
    started: true,
    stop: () => {
      stopped = true;
      clearInterval(timer);
      try {
        if (readFileSync(lock.file, 'utf8').trim() === String(process.pid)) unlinkSync(lock.file);
      } catch { /* 文件已被别的进程替换/删除都无妨 */ }
    },
  };
}
