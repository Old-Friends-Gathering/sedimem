// MCP 挂车、收官和 watcher 共用增量守卫。只有精确会话或唯一项目发现可以登记。
// 捕获失败不影响工具调用；autocapture.json 同时保存一次性归属和各转录增长基线。
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { defaultPolicy } from '../config/policy.js';
import { coded } from '../core/errors.js';
import { systemClock } from '../core/clock.js';
import { pidAlive, withLock } from '../storage/lock.js';
import { normPath, matchesTranscript, codexIdFromPath, cwdToSessionSlug, safeDirs, findCodexRolloutById, findLatestCodexRollout } from './transcript.js';
import { readAutoCaptureState, claimedSessionIds, isSessionOwnedByOtherTask, discoverUnboundRepoSession, resolveAutoAttachTask, transcriptRoots } from './continuity.js';
import { listTaskMetas, readUnifiedTaskMeta } from './task-meta.js';
import { readBoundSessionIds, rememberSession } from './ledger.js';
import { findClaudeTranscriptById, findLatestClaudeTranscript } from './transcript-claude.js';
import {
  agyActivityTime, agyContentBytes, findAgyConversationById, findLatestAgyConversation,
  agyConversationsRoot as defaultAgyConversationsRoot,
} from './transcript-agy.js';
import { detectHarnessEnv, AMBIGUOUS_HARNESS, sessionIdFromCallMeta, SOURCE_KINDS } from './harnesses.js';
import { createLlmPort, withLlmEnvOverrides } from '../llm/port.js';

const TASK_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

// 为文件时钟偏差保留一小时余量。
const CWD_FALLBACK_FUTURE_SLACK_MS = 3_600_000;

// 增量阈值默认 30k token × 4.4 bytes，避免为守卫解压整份转录。
const DEFAULTS = Object.freeze({
  enabled: true, captureTokens: 30_000, bytesPerToken: 4.4, minIntervalMs: 1_800_000, cooldownMs: 60_000,
  cwdFallbackMaxAgeMs: 90_000, discoveryMaxAgeMs: 3_600_000,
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
  return typeof v === 'number' ? v : Date.parse(v);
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
  return ['meta.json', 'segments.jsonl', 'index.json'].some(name => existsSync(path.join(dir, name)));
}

/** DSH 有 id 时只按 id 查，缺省才按 cwd 的 slug 选最新。 */
export function probeTranscript({ cwd, sessionsRoot, sessionId }) {
  const root = sessionsRoot === undefined ? transcriptRoots().sessionsRoot : sessionsRoot;
  if (!root || !existsSync(root)) return null;
  const slugs = sessionId ? safeDirs(root) : [cwdToSessionSlug(cwd)];
  let best = null;
  for (const slug of slugs) {
    const dir = path.join(root, slug);
    for (const id of sessionId ? [sessionId] : safeDirs(dir)) {
      try {
        const file = path.join(dir, id, 'session.v4.jsonl.zstd');
        const st = statSync(file);
        if (st.isFile() && (!best || st.mtimeMs > best.mtimeMs)) {
          if (!sessionId && !matchesTranscript(file, 'dsh', cwd)) continue;
          best = { file, mtimeMs: st.mtimeMs, size: st.size, sessionId: id };
          if (sessionId) return best;
        }
      } catch { /* 不存在或刚移走 */ }
    }
  }
  return best;
}

/** 探测宿主转录文件的 stat（不存在返回 null）：sessionId 提取与 kind 因宿主而异（codex/claude 同构）。 */
function probeHostStat(file, idFromPath, kind) {
  if (!file) return null;
  try {
    const st = statSync(file);
    return { mtimeMs: st.mtimeMs, size: st.size, sessionId: idFromPath(file), file, kind };
  } catch {
    return null;
  }
}

/** 探测 Codex rollout 的 stat（不存在返回 null）。 */
export const probeCodexTranscript = ({ file } = {}) => probeHostStat(file, codexIdFromPath, 'codex');

export { codexIdFromPath } from './transcript.js';

/** 探测 Claude Code 转录的 stat（不存在返回 null）。 */
export const probeClaudeTranscript = ({ file } = {}) => probeHostStat(file, claudeSessionIdFromPath, 'claude');

/** 从转录文件名取 Claude session id（<uuid>.jsonl）；找不到就返回去扩展名的 basename。 */
export function claudeSessionIdFromPath(file) {
  const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(String(file));
  return m ? m[1] : path.basename(String(file)).replace(/\.jsonl$/, '');
}

/** WAL 决定活跃时间，正文长度决定增长量。读取失败时不用文件大小污染基线。 */
export function probeAgyConversation({ file } = {}) {
  if (!file) return null;
  try {
    const mtimeMs = agyActivityTime(file);
    const size = agyContentBytes(file);
    if (size === null) return null;
    return { mtimeMs, size, sessionId: path.basename(file, '.db'), file, kind: 'agy' };
  } catch {
    return null;
  }
}

/** 按宿主 kind 分发的三个小助手（codex / claude / agy 同构；dsh 走 probeTranscript 的 cwd slug 路径）。
 * resolveSessionSource / scanHostCwdTranscript / maybeAutoCapture 三处共用同一套「找文件 → 探测 → 组装」。 */
function probeHostTranscript(kind, { file, cwd, sessionsRoot, sessionId } = {}) {
  if (kind === 'codex') return probeCodexTranscript({ file });
  if (kind === 'claude') return probeClaudeTranscript({ file });
  if (kind === 'agy') return probeAgyConversation({ file });
  return probeTranscript({ cwd, sessionsRoot, sessionId });
}

function findLatestHostTranscript(kind, { cwd, now, lookbackDays, codexRoot, claudeRoot, agyRoot, agySummariesDb }) {
  const opts = { cwd, now, lookbackDays, requireUser: true };
  if (kind === 'codex') return codexRoot && findLatestCodexRollout({ sessionsRoot: codexRoot, ...opts });
  if (kind === 'claude') return claudeRoot && findLatestClaudeTranscript({ projectsRoot: claudeRoot, ...opts });
  return agyRoot && agySummariesDb && findLatestAgyConversation({
    conversationsRoot: agyRoot, summariesDb: agySummariesDb, ...opts,
  });
}

/** 绑定优先级 DSH → Codex → Claude → agy；精确查询找不到时不按 cwd 猜。 */
export function resolveSessionSource({ sessionId, cwd, lookbackDays = 2, now = Date.now(), ...options } = {}) {
  if (!sessionId && !cwd) return null;
  const roots = transcriptRoots(options);
  const { sessionsRoot, codexRoot, claudeRoot, agyRoot } = roots;
  const dsh = sessionsRoot && probeTranscript({ cwd, sessionsRoot, sessionId });
  if (dsh) return { kind: 'dsh', file: dsh.file, probe: dsh };
  const byId = {
    codex: () => codexRoot && findCodexRolloutById(codexRoot, sessionId),
    claude: () => claudeRoot && findClaudeTranscriptById(claudeRoot, sessionId),
    agy: () => agyRoot && findAgyConversationById(agyRoot, sessionId),
  };
  for (const kind of Object.keys(byId)) {
    const file = sessionId ? byId[kind]() : findLatestHostTranscript(kind, { cwd, now, lookbackDays, ...roots });
    if (!file) continue;
    const probe = probeHostTranscript(kind, { file });
    return { kind, file, probe, ...(!sessionId ? { sessionId: probe?.sessionId } : {}) };
  }
  return null;
}

export { readAutoCaptureState } from './continuity.js';

function writeAutoCaptureState(memoHome, taskId, patch, sessionId) {
  const dir = path.join(memoHome, 'sessions', taskId);
  mkdirSync(dir, { recursive: true });
  const prev = readAutoCaptureState(memoHome, taskId) ?? {};
  const next = { ...prev };
  if (typeof sessionId === 'string' && sessionId !== '') {
    const { sessions = {}, ...legacy } = prev;
    const previous = sessions?.[sessionId] ?? (legacy.sessionId === sessionId ? legacy : {});
    next.sessions = { ...sessions, [sessionId]: { ...previous, ...patch } };
    // 主会话（最近一次 bind）才更新顶层，保持旧读法兼容。
    if (!prev.sessionId || prev.sessionId === sessionId) {
      next.sessionId = sessionId;
      Object.assign(next, patch);
    }
  } else {
    Object.assign(next, patch);
  }
  const file = path.join(dir, 'autocapture.json');
  writeFileSync(file + '.tmp', JSON.stringify(next) + '\n', { mode: 0o600 });
  renameSync(file + '.tmp', file);
  return next;
}

export function decideAutoCapture({ memoHome, taskId, policy = defaultPolicy, clock, probe, state, force = false, requireLedger = true }) {
  const pol = autoCapturePolicy(policy);
  if (!pol.enabled) return { ok: false, reason: 'disabled' };
  if (autoCaptureOff(memoHome)) return { ok: false, reason: 'disabled-by-file' };
  if (!TASK_ID_RE.test(String(taskId ?? ''))) return { ok: false, reason: 'bad-task-id' };
  if (!probe) return { ok: false, reason: 'no-transcript' };
  if (requireLedger && !force && !ledgerDirExists(memoHome, taskId)) return { ok: false, reason: 'no-ledger' };
  if (typeof state?.lastSuccessAt !== 'number') return { ok: true, reason: 'first-run' };
  const byteThreshold = Math.max(1, Math.round(pol.captureTokens * pol.bytesPerToken));
  if (!force && probe.kind === 'agy' && (state.metricVersion ?? 0) < 2 && probe.size < state.size) {
    return probe.size >= byteThreshold
      ? { ok: true, reason: 'threshold-reached', growth: probe.size }
      : { ok: false, reason: 'below-threshold', growth: probe.size, migrate: true };
  }
  if (!force && probe.mtimeMs === state.mtimeMs && probe.size === state.size) return { ok: false, reason: 'unchanged' };
  const now = nowMs(clock);
  if (!force && typeof state.lastSuccessAt === 'number' && now - state.lastSuccessAt < pol.cooldownMs) {
    return { ok: false, reason: 'cooldown', waitMs: pol.cooldownMs - (now - state.lastSuccessAt) };
  }
  const growth = probe.size - (Number.isFinite(state.size) ? state.size : 0);
  if (force) return { ok: true, reason: 'forced', growth };
  if (growth >= byteThreshold) return { ok: true, reason: 'threshold-reached', growth };
  // 只按 30k 阈值捕获；不再用 interval-elapsed 在任意增长时兜底（会产生大量小段）。
  return { ok: false, reason: 'below-threshold', growth };
}

function freshCwdProbe(probe, now, maxAgeMs) {
  const max = Number.isFinite(maxAgeMs) && maxAgeMs >= 0 ? maxAgeMs : DEFAULTS.cwdFallbackMaxAgeMs;
  return probe && probe.mtimeMs >= now - max && probe.mtimeMs <= now + CWD_FALLBACK_FUTURE_SLACK_MS;
}

/** 已知宿主时只允许在同一宿主内按 cwd 找新鲜转录。 */
function scanHostCwdTranscript(kind, { cwd, now, maxAgeMs, ...roots }) {
  if (!SOURCE_KINDS.includes(kind) || !cwd || !Number.isFinite(now)) return null;
  const file = kind === 'dsh' ? undefined : findLatestHostTranscript(kind, { cwd, now, ...roots });
  const probe = probeHostTranscript(kind, { file, cwd, sessionsRoot: roots.sessionsRoot ?? null });
  if (!freshCwdProbe(probe, now, maxAgeMs)) return null;
  return { kind, probe, sessionId: probe.sessionId, ...(file ? { file } : {}) };
}

/** 失败返回 ran:false。收官可强制捕获，但不能绕过开关和 cwd 时限。 */
export async function maybeAutoCapture({
  memoHome, taskId, cwd, sessionsRoot, sessionId, policy = defaultPolicy, clock = systemClock,
  captureTaskImpl, writeSessionRecord, forgetStaleRecords, signal, probe, force = false, requireLedger = true, captureOnClose = false, llmPort, harnessKind,
  sourceKind, codexFile, codexRoot, claudeFile, claudeRoot, agyFile, agyRoot, agySummariesDb, now, env = process.env,
} = {}) {
  try {
    if (captureOnClose && !captureOnCloseEnabled(policy)) return { ran: false, reason: 'capture-on-close-disabled' };
    const resolvedNow = Number.isFinite(now) ? now : nowMs(clock);
    if (signal?.aborted) return { ran: false, reason: 'error', code: 'E_ABORTED' };
    const sid = sessionId ?? readBoundSessionId(memoHome, taskId) ?? undefined;
    const initial = readUnifiedTaskMeta(memoHome, taskId)?.meta;
    if (captureOnClose && !sid && !cwd && !initial?.repo && !initial?.cwd && !env.MEMO_CAPTURE_CWD) {
      return { ran: false, reason: 'no-transcript' };
    }
    cwd ??= initial?.repo || env.MEMO_CAPTURE_CWD || initial?.cwd || CAPTURE_CWD;
    const roots = transcriptRoots({ sessionsRoot, codexRoot, claudeRoot, agyRoot, agySummariesDb });
    const lookup = { sessionId: sid, cwd, ...roots, now: resolvedNow };
    const files = { __proto__: null, claude: claudeFile, agy: agyFile, codex: codexFile };
    let resolved;
    if (sourceKind) {
      resolved = { kind: sourceKind, file: files[sourceKind] };
    } else if (!sid && harnessKind) {
      const found = scanHostCwdTranscript(harnessKind, {
        cwd, now: resolvedNow, maxAgeMs: autoCapturePolicy(policy).cwdFallbackMaxAgeMs,
        ...roots,
      });
      if (!found) return { ran: false, reason: 'no-transcript' };
      resolved = found;
    } else {
      resolved = resolveSessionSource(lookup);
    }
    // 显式 sourceKind 但没带转录文件（挂车层只注入 env 会话 id 的形态）：仍按同源把文件解析出来
    if (sourceKind && !resolved.file) {
      const found = resolveSessionSource(lookup);
      if (found && found.kind === sourceKind) resolved = found;
    }
    const kind = resolved?.kind ?? 'dsh';
    const file = resolved?.file ?? files[kind];
    const tx = probe ?? resolved?.probe ?? probeHostTranscript(kind, { file, cwd, sessionsRoot: roots.sessionsRoot ?? null, sessionId: sid });
    const resolvedFile = resolved?.file ?? tx?.file ?? file;
    const canonicalFile = resolvedFile ? normPath(resolvedFile) : undefined;
    const targetId = sid ?? tx?.sessionId;
    const owned = () => isSessionOwnedByOtherTask(memoHome, taskId, targetId, canonicalFile);
    if (owned()) return { ran: false, reason: 'session-owned-by-other-task', created: 0 };
    if (tx?.sessionId && tx.sessionId !== targetId) return { ran: false, reason: 'session-id-mismatch' };
    const state = readAutoCaptureState(memoHome, taskId, targetId);
    const checkActive = () => {
      if (signal?.aborted) throw coded('E_ABORTED', '捕获已取消');
      const current = readUnifiedTaskMeta(memoHome, taskId)?.meta;
      if (!current || !initial) throw coded('E_NOT_FOUND', '任务已移除');
      if (current.status !== 'open' || current.startedAt !== initial.startedAt
          || current.parentScope !== initial.parentScope || (current.repo || current.cwd) !== (initial.repo || initial.cwd)) {
        throw coded('E_SESSION_CLOSED', '任务已关闭或已更换');
      }
    };
    // 先在锁内排他登记，再释放锁读取转录和调用模型。追加段时由账本在锁内复核任务代际。
    const saveState = patch => withLock(memoHome, () => {
      checkActive();
      if (owned()) throw coded('E_SESSION_OWNED', '会话已属于其他任务');
      writeAutoCaptureState(memoHome, taskId, { ...patch, ...(canonicalFile ? { file: canonicalFile } : {}) }, targetId);
    });
    const d = decideAutoCapture({ memoHome, taskId, policy, clock, probe: tx && { ...tx, kind }, state, force, requireLedger });
    if (d.migrate) await saveState({ metricVersion: 2, size: 0 });
    if (!d.ok) return { ran: false, reason: d.reason, ...(d.waitMs !== undefined ? { waitMs: d.waitMs } : {}) };
    // 时限只限制 cwd 猜测，已绑定的旧转录仍能收官。
    if (!sid && resolved?.probe && !freshCwdProbe(resolved.probe, resolvedNow, autoCapturePolicy(policy).cwdFallbackMaxAgeMs)) {
      return { ran: false, reason: 'cwd-fallback-stale' };
    }
    const impl = captureTaskImpl ?? (await import('./capture.js')).captureTask;
    const ledgerPolicy = policy?.session?.ledger ?? {};
    const mode = ledgerPolicy.llmMode === 'llm' ? 'llm' : 'rules';
    let port;
    if (mode === 'llm') {
      // #313：与 service 同一口径套 MEMO_LLM_* 覆盖（仓库 policy 的 provider 是 none，本机靠环境变量开启）
      port = llmPort ?? globalThis.__memoLlmPort ?? createLlmPort({ policy: withLlmEnvOverrides(policy, env), memoHome });
      const ready = typeof port?.ready === 'function' ? port.ready() : port?.ready;
      if (ready === false) port = undefined;
    }
    await saveState({ lastAttemptAt: resolvedNow, ...(!state ? { metricVersion: 2 } : {}) });
    checkActive();
    const res = await impl({
      memoHome, taskId, cwd, mode, sessionId: targetId, policy, captureOnClose,
      checkActive, signal, allowCreate: false, forgetStaleRecords,
      sourceKind: kind,
      ...(kind === 'dsh' ? { sessionsRoot } : {}),
      ...(writeSessionRecord ? { writeSessionRecord } : {}),
      ...(kind === 'codex' ? { codexFile: resolvedFile, codexSessionsRoot: codexRoot } : {}),
      ...(kind === 'claude' ? { claudeFile: resolvedFile, claudeProjectsRoot: claudeRoot } : {}),
      ...(kind === 'agy' ? { agyFile: resolvedFile, agyConversationsRoot: agyRoot } : {}),
      ...(port ? { llmPort: port } : {}),
    });
    await saveState({
      metricVersion: 2, mtimeMs: tx.mtimeMs, size: tx.size, sessionId: targetId, lastSuccessAt: resolvedNow,
    });
    return {
      ran: true, reason: d.reason, created: res?.created ?? 0, skipped: res?.skipped ?? 0, segments: res?.segments?.length ?? 0,
      ...(res?.materialized !== undefined ? { materialized: res.materialized, materializeErrors: res.materializeErrors } : {}),
      ...(res?.staleIds?.length ? { staleIds: res.staleIds } : {}),
      ...(Array.isArray(res?.staleTombstoneErrors) && res.staleTombstoneErrors.length ? { staleTombstoneErrors: res.staleTombstoneErrors } : {}),
    };
  } catch (e) {
    if (e?.code === 'E_SESSION_OWNED') return { ran: false, reason: 'session-owned-by-other-task', created: 0 };
    return { ran: false, reason: 'error', code: e?.code ?? 'E_CAPTURE_FAILED', message: e?.message ?? String(e) };
  }
}

export function isAutoCaptureCandidateTool(name) {
  return AUTO_CAPTURE_TOOLS.has(name);
}

/** 宿主没给 env 会话 id 时优先使用任务绑定，避免按 server 的 cwd 跟错转录（#225）。 */
export function readBoundSessionId(memoHome, taskId) {
  return readBoundSessionIds(memoHome, taskId)[0] ?? null;
}

/** 挂车与收官共用的精确来源校验。不能只凭 _meta 跨宿主选取会话。 */
export function resolveCallMetaSource(meta, harness, agyRoot) {
  const hit = sessionIdFromCallMeta(meta);
  if (hit?.kind !== 'agy' || (harness && harness.kind !== hit.kind)) return null;
  const agyFile = findAgyConversationById(agyRoot || defaultAgyConversationsRoot(), hit.sessionId);
  return agyFile ? { sessionId: hit.sessionId, sourceKind: 'agy', agyFile } : null;
}

/** 单次挂车检查硬超时：捕获慢（大 zstd）也不拖住工具响应。 */
export async function withCaptureTimeout(run, timeoutMs = 15_000) {
  const ac = new AbortController();
  let timer;
  const deadline = new Promise(resolve => {
    timer = setTimeout(() => {
      ac.abort();
      resolve({ ran: false, reason: 'timeout' });
    }, timeoutMs);
  });
  try { return await Promise.race([run(ac.signal), deadline]); }
  finally { clearTimeout(timer); }
}

/** tools/call 成功后的挂车。宿主歧义或无转录时不捕获，失败不影响工具。overrides 仅供测试。 */
export async function postToolAutoCapture({ state, toolName, args, meta, result, writeSessionRecord, forgetStaleRecords, overrides = {} } = {}) {
  try {
    if (!isAutoCaptureCandidateTool(toolName)) return null;
    const memoHome = overrides.memoHome ?? MEMO_HOME;
    if (autoCaptureOff(memoHome) || !autoCapturePolicy(overrides.policy).enabled) return null;
    const scope = args?.scope || (TASK_ID_RE.test(args?.task ?? '') ? 'session:' + args.task : state?.scope);
    const harness = detectHarnessEnv(overrides.env ?? process.env, { ancestry: overrides.ancestry });
    if (harness?.kind === AMBIGUOUS_HARNESS) return null;
    const roots = transcriptRoots(overrides);
    let source = {};
    let sid = [overrides.sessionId, harness?.sessionId, state?.sessionId]
      .find(id => typeof id === 'string' && id.trim())?.trim();
    if (sid && sid === harness?.sessionId) source = { sourceKind: harness.kind };
    if (sid && (sid.length > 200 || /[\/\\\r\n\0]/.test(sid))) return null;
    if (!sid && roots.agyRoot) {
      source = resolveCallMetaSource(overrides.meta ?? meta, harness, roots.agyRoot) ?? {};
      sid = source.sessionId;
    }
    const target = resolveAutoAttachTask({ memoHome, scope, toolName, result, sessionId: sid });
    if (!target) return null;
    const { taskId } = target;
    const task = readUnifiedTaskMeta(memoHome, taskId)?.meta;
    if (task?.status !== 'open') return null;
    const cwd = task.repo || task.cwd || overrides.cwd || state?.cwd;
    sid ??= readBoundSessionId(memoHome, taskId);
    if (!sid && !cwd) return null;
    if (sid) {
      const file = source.agyFile ?? overrides.claudeFile ?? overrides.codexFile ?? overrides.agyFile
        ?? overrides.probe?.file ?? resolveSessionSource({ ...roots, cwd, sessionId: sid })?.file;
      const registered = await withLock(memoHome, () => {
        if (isSessionOwnedByOtherTask(memoHome, taskId, sid, file)) return false;
        const latest = readUnifiedTaskMeta(memoHome, taskId)?.meta;
        if (latest?.status !== 'open' || latest.startedAt !== task.startedAt) return false;
        return rememberSession({ memoHome, taskId, hostSessionId: sid, expectedStartedAt: task.startedAt }).ids.includes(sid);
      });
      if (!registered) return null;
    } else {
      // start 或显式任务允许一次性 cwd 兜底，主库无精确 id 时路由已拒绝。
      const order = harness ? [harness.kind] : ['codex', 'claude', 'agy', 'dsh'];
      const now = overrides.now ?? nowMs(overrides.clock);
      for (const kind of order) {
        const found = scanHostCwdTranscript(kind, {
          ...roots, cwd, now, maxAgeMs: autoCapturePolicy(overrides.policy).cwdFallbackMaxAgeMs,
        });
        if (!found) continue;
        sid = found.sessionId;
        source = { sourceKind: kind, ...(found.file ? { [kind + 'File']: found.file } : {}) };
        break;
      }
      if (!sid) return null;
    }
    return await withCaptureTimeout(signal => maybeAutoCapture({
      requireLedger: !(toolName === 'memory_session_start' && task?.status === 'open'),
      ...source, ...overrides, memoHome, taskId, cwd, sessionId: sid, writeSessionRecord, forgetStaleRecords, signal,
    }), overrides.timeoutMs);
  } catch {
    return null;
  }
}


// ===== 周期扫描（v1.4.1）：不依赖 memory_* 工具调用，后台按转录增长触发 =====

const WATCHER_PID_NAME = 'autocapture-watch.pid';

/** 任一份元数据已关闭就排除，纯账本/纯登记文件均可被发现。 */
export function listOpenTaskIds(memoHome) {
  return listTaskMetas(memoHome).filter((meta) => meta.status === 'open').map((meta) => meta.id);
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
  log = () => {}, maybeImpl = maybeAutoCapture, pidFile, writeSessionRecord, forgetStaleRecords, roots, discover = true,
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
      if (autoCaptureOff(memoHome)) return;
      const harness = detectHarnessEnv(process.env);
      const harnessKind = harness && harness.kind !== AMBIGUOUS_HARNESS ? harness.kind : undefined;
      const all = listTaskMetas(memoHome);
      const allBoundIds = claimedSessionIds(memoHome);
      const open = all.filter(t => t.status === 'open');
      const counts = new Map();
      const keys = t => {
        const cwd = t.repo || t.cwd;
        return [t.parentScope, cwd && normPath(cwd)].filter(Boolean);
      };
      for (const task of open) {
        for (const key of keys(task)) counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      for (const task of open) {
        const { id: taskId, hostSessionIds: ids } = task;
        const cwd = task.repo || task.cwd;
        const capture = async (sid, source = {}) => {
          const r = await maybeImpl({
            ...roots, memoHome, taskId, policy, clock, forgetStaleRecords, ...source,
            ...(cwd ? { cwd } : {}), ...(sid ? { sessionId: sid } : {}),
            ...(writeSessionRecord ? { writeSessionRecord } : {}), ...(harnessKind ? { harnessKind } : {}),
          });
          for (const e of r?.materializeErrors ?? []) log(`[autocapture] ${taskId}: 物化失败 code=${e.code}`);
          if (r?.ran) log(`[autocapture] ${taskId}${sid ? ` (${sid.slice(-6)})` : ''}: ${r.reason} created=${r.created ?? 0}`);
          if (r?.ran && Array.isArray(r.staleTombstoneErrors)) {
            for (const t of r.staleTombstoneErrors) {
              log(`[autocapture] ${taskId}: 失效段打墓碑失败 id=${t.id} code=${t.code ?? 'E_TOMBSTONE_FAILED'} ${t.message ?? ''}`);
            }
          }
        };
        for (const sid of ids) {
          const live = readUnifiedTaskMeta(memoHome, taskId)?.meta;
          if (stopped || live?.status !== 'open' || live.startedAt !== task.startedAt) break;
          if (live.hostSessionIds.includes(sid) && !isSessionOwnedByOtherTask(memoHome, taskId, sid)) await capture(sid);
        }
        if (!cwd) continue;
        if (stopped || !discover || !keys(task).every(key => counts.get(key) === 1)) continue;
        const found = discoverUnboundRepoSession({
          ...roots, task, allBoundIds, now: nowMs(clock), maxAgeMs: pol.discoveryMaxAgeMs ?? 3_600_000,
        });
        if (!found) continue;
        const { sessionId, kind, file } = found;
        // 前面的捕获可能等待过 LLM。真正登记前再核对一次归属和唯一性。
        const added = await withLock(memoHome, () => {
          const current = listTaskMetas(memoHome);
          const latest = current.find(t => t.id === taskId);
          if (stopped || latest?.status !== 'open' || latest.startedAt !== task.startedAt
              || latest.parentScope !== task.parentScope || (latest.repo || latest.cwd) !== cwd) return false;
          const group = keys(task);
          if (current.some(t => t.id !== taskId && t.status === 'open' && keys(t).some(k => group.includes(k)))) return false;
          if (isSessionOwnedByOtherTask(memoHome, taskId, sessionId, file)) return false;
          return rememberSession({ memoHome, taskId, hostSessionId: sessionId, expectedStartedAt: task.startedAt }).added;
        });
        if (!added) continue;
        allBoundIds.add(sessionId);
        await capture(sessionId, { sourceKind: kind, ...(file ? { [kind + 'File']: file } : {}) });
      }
    } catch (e) {
      log(`[autocapture] tick failed: ${e?.message ?? e}`);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => { void tick(); }, Math.max(5_000, Number(intervalMs) || 60_000));
  if (typeof timer.unref === 'function') timer.unref();
  const initialScan = tick();
  return {
    started: true, initialScan,
    stop: () => {
      stopped = true;
      clearInterval(timer);
      try {
        if (readFileSync(lock.file, 'utf8').trim() === String(process.pid)) unlinkSync(lock.file);
      } catch { /* 文件已被别的进程替换/删除都无妨 */ }
    },
  };
}
