#!/usr/bin/env node
/**
 * memo MCP server —— 会话临时库工具与运行期 scope/service 基础设施。
 * 从 src/mcp/server.js 拆出（v1.0 W5 拆大文件）：行为零变化，server.js re-export。
 * 入口层：只做 JSON-RPC 编解码与参数透传，业务全部委托 MemoryService。
 */
import process from 'node:process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
// 会话工具（v0.6 W2）：MCP 侧直接复用 session 数据层与 CLI 的晋升白名单，入口层只做参数校验
import {
  isSessionScope, startSession, sessionStatus, sweepSessions,
  resolveParentScope, updateSessionRegistry,
} from '../session/lifecycle.js';
import { normalizeCheckpoint, parseDshSummary, writeCheckpoint } from '../session/checkpoint.js';
import { renderHandoff, writeHandoff } from '../session/handoff.js';
import { maybeAutoCapture } from '../session/auto-capture.js';
import { detectHarnessEnv, AMBIGUOUS_HARNESS } from '../session/harnesses.js';
import { PROMOTE_KINDS } from '../session/cli-support.js';
import { readSegments } from '../session/ledger.js';
import { briefJson, readTaskMeta, renderBriefText } from '../session/ledger-brief.js';
import {
  clientKey,
  initScopeState as initScopeStateFrom,
  resolveUseTarget,
  writeScopeOverride,
} from './scope-state.js';

export const MEMO_HOME = process.env.MEMO_HOME || path.join(os.homedir(), '.memo');

/** scope → service 缓存：切换回来后不必重建索引。 */
const serviceCache = new Map();
export async function getService(scope) {
  const cached = serviceCache.get(scope);
  if (cached) return cached;
  let mod;
  try {
    mod = await import('../api/service.js');
  } catch (err) {
    const e = new Error(`memo MCP server: 无法加载 MemoryService (src/api/service.js)：${err.message}`);
    e.code = 'E_MISSING_SERVICE';
    throw e;
  }
  const svc = mod.createMemoryService({ memoHome: MEMO_HOME, cwd: process.cwd(), scope });
  serviceCache.set(scope, svc);
  return svc;
}

export function dropService(scope) {
  serviceCache.delete(scope);
}

export async function closeAllServices() {
  const all = [...serviceCache.values()];
  serviceCache.clear();
  await Promise.all(all.map((s) => s.close().catch(() => {})));
}

// ===== 会话工具辅助（业务在 TOOL_DEFS 里，工具函数在此） =====

/** 带错误码的 Error 工厂（与 src/session/* 同款风格） */
function ecode(code, msg) {
  const e = new Error(msg);
  e.code = code;
  return e;
}

// ===== 任务账本（v1.2 A3）：把 SEGMENT-SPEC §5 的 brief/段列表暴露给 MCP =====
// 只读：任务账本是 $MEMO_HOME/sessions/<taskId>/ 下的追加式文件，这里不做任何写入。
// 与 web 端点同口径：task 非法 → E_INVALID_ARG，任务不存在 → E_NOT_FOUND，错误统一 isError:true。

const LEDGER_TASK_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** 账本工具硬超时：文件读都在本地，15s 仍无结果说明磁盘/锁异常，直接失败而不是挂住 agent。 */
const LEDGER_TOOL_TIMEOUT_MS = 15000;

/** 任务存在判定（与 web/api/task-ledger.js 同口径：账本三件套或 v1.2 前登记文件任一存在）。 */
function ledgerTaskExists(taskId) {
  const dir = path.join(MEMO_HOME, 'sessions', taskId);
  return existsSync(path.join(dir, 'meta.json'))
    || existsSync(path.join(dir, 'segments.jsonl'))
    || existsSync(path.join(dir, 'index.json'))
    || existsSync(path.join(MEMO_HOME, 'sessions', `${taskId}.json`));
}

/**
 * 解析账本工具的目标任务：`scope`（session:<id>）优先，否则 `task`；两者都给时必须指向同一任务。
 * 不接受「缺省用当前 scope」——账本工具是只读的，静默落到某个分库上比报错更危险。
 */
function resolveLedgerTaskArg(a) {
  let taskId = null;
  if (a.scope !== undefined) {
    const scope = a.scope;
    if (typeof scope !== 'string' || !scope.startsWith('session:')) {
      throw ecode('E_INVALID_ARG', `scope 必须形如 session:<id>，收到 ${JSON.stringify(scope)}`);
    }
    taskId = scope.slice('session:'.length);
    if (!LEDGER_TASK_RE.test(taskId)) {
      throw ecode('E_INVALID_ARG', `scope 里的任务 id 不合法: ${JSON.stringify(taskId)}`);
    }
  }
  if (a.task !== undefined) {
    if (typeof a.task !== 'string' || !LEDGER_TASK_RE.test(a.task)) {
      throw ecode('E_INVALID_ARG', `task 必须形如 20261114-2221-6a5b，收到 ${JSON.stringify(a.task)}`);
    }
    if (taskId !== null && taskId !== a.task) {
      throw ecode('E_INVALID_ARG', `task=${a.task} 与 scope=${a.scope} 指向不同任务，请只给一个`);
    }
    taskId = a.task;
  }
  if (taskId === null) {
    throw ecode('E_INVALID_ARG', 'task 与 scope 至少给一个（task 形如 20261114-2221-6a5b，scope 形如 session:<id>）');
  }
  if (!ledgerTaskExists(taskId)) {
    throw ecode('E_NOT_FOUND', `任务 ${taskId} 不存在（${path.join(MEMO_HOME, 'sessions', taskId)} 与登记文件均缺失）`);
  }
  return taskId;
}

/** Promise.race 超时包装（清 timer，避免进程被挂起的定时器拖住）。 */
async function runWithTimeout(label, fn, ms = LEDGER_TOOL_TIMEOUT_MS) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(ecode('E_TIMEOUT', `${label} 超过 ${ms}ms 未完成`)), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  try {
    return await Promise.race([Promise.resolve().then(fn), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** summary 前 60 字（超长加省略号）。 */
function clampSummary(text, max = 60) {
  const s = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** start 时记录的「晋升目标」：session scope → start 时的主库 scope */
const sessionOrigins = new Map();

/** 解析会话工具的目标 scope：缺省用服务器当前 scope；非 session:* → 提示先 start */
function resolveSessionScopeArg(a, state) {
  const scope = a.scope ?? state.scope;
  if (!isSessionScope(scope)) {
    throw ecode(
      'E_INVALID_ARG',
      `目标 scope 必须是 session:<id>，当前是 ${JSON.stringify(scope)}；` +
      '如果任务库已存在，请传 scope:"session:<id>"；没有则先调用 memory_session_start 创建。',
    );
  }
  return scope;
}

/**
 * 打开绑定到 session scope 的真实 service（writeCheckpoint/sessionStatus 需要 .scope/_records）。
 * 目标就是当前 scope 时复用缓存（不 close），否则现开一个临时服务并在调用方关闭。
 */
async function openSessionService(scope, state) {
  if (scope === state.scope) return { svc: await getService(scope), owned: false };
  const { createMemoryService } = await import('../api/service.js');
  return { svc: await createMemoryService({ memoHome: MEMO_HOME, scope }), owned: true };
}

/** close 的晋升目标：登记文件 sessions/<id>.json（B-02 后的真相源）> meta 回落（仅非 session 型
 *  且匹配 SCOPE_PATTERN）> start 时记住的主库 > 当前 scope（非 session 时）> 按 cwd/env 重新解析 */
async function mainScopeFor(state, sessionScope, meta) {
  const { parentScope } = resolveParentScope(MEMO_HOME, sessionScope, meta);
  if (parentScope) return parentScope;
  if (sessionOrigins.has(sessionScope)) return sessionOrigins.get(sessionScope);
  if (!isSessionScope(state.scope)) return state.scope;
  const { resolveScope } = await import('../core/scope.js');
  return resolveScope({ cwd: process.cwd(), env: process.env });
}

/** memory_session_close 的业务（与 cli/session close 同一流程：晋升 → handoff → closed meta → tombstone） */
/** close 后若当前客户端仍停在已关闭的任务库，恢复到 start 时的主库（避免下一次写入撞 E_SESSION_CLOSED）。 */
async function restoreScopeAfterClose(state, closedScope, mainScope) {
  if (!mainScope || state.scope !== closedScope) return;
  state.scope = mainScope;
  state.scopeSource = 'runtime(close-restore)';
  try {
    writeScopeOverride(MEMO_HOME, mainScope, state.client);
  } catch {
    /* 覆盖文件写失败不阻断 close；至少进程内 scope 已恢复 */
  }
}

async function closeSessionTool(a, state) {
  const scope = resolveSessionScopeArg(a, state);
  const sessionId = scope.slice('session:'.length);
  const { svc, owned } = await openSessionService(scope, state);
  try {
    const status = sessionStatus({ service: svc });
    const closedHandoff = path.join(MEMO_HOME, 'handoffs', `${sessionId}.md`);
    // 幂等：meta 已是 closed → 直接返回，不再晋升/落盘
    if (status.status === 'closed') {
      let mainScope = await mainScopeFor(state, scope, status.meta);
      if (isSessionScope(mainScope)) mainScope = resolveParentScope(MEMO_HOME, scope, status.meta).parentScope || state.scope;
      if (isSessionScope(mainScope)) {
        const { resolveScope } = await import('../core/scope.js');
        mainScope = resolveScope({ cwd: process.cwd(), env: {} }).scope;
      }
      await restoreScopeAfterClose(state, scope, mainScope);
      return {
        text: `任务库 ${sessionId} 已关闭（幂等，无动作）`,
        structured: {
          ok: true, scope, alreadyClosed: true,
          promoted: [], forgotten: 0,
          handoffPath: existsSync(closedHandoff) ? closedHandoff : null,
        },
      };
    }

    const mainScope = await mainScopeFor(state, scope, status.meta);
    // 对抗 B1/B-02：晋升目标为空或仍是 session 型（session-in-session）→ 拒绝，与 CLI 对齐
    if (!mainScope || isSessionScope(mainScope)) {
      throw ecode('E_INVALID_ARG',
        `任务库 ${sessionId} 的晋升目标无效（${JSON.stringify(mainScope)}）；` +
        `请用绑定主库（repo:/dir:）的服务创建任务库后重试`);
    }
    const main = await getService(mainScope); // 晋升目标主库（真实 service，可 write）
    const records = [...svc._records.values()].filter((r) => r.status === 'active');

    // ① 白名单 kind 晋升主库（tags 加 from-session:<id>）
    const promoted = [];
    for (const r of records) {
      if (r.subject === 'session' && (r.predicate === 'meta' || r.predicate === 'checkpoint')) continue;
      if (!PROMOTE_KINDS.has(r.kind)) continue;
      const tags = Array.isArray(r.tags) ? [...r.tags] : [];
      const tag = `from-session:${sessionId}`;
      if (!tags.includes(tag)) tags.push(tag);
      const w = await main.write({
        text: r.text,
        ...(typeof r.title === 'string' && r.title !== '' ? { title: r.title } : {}),
        kind: r.kind,
        subject: r.subject,
        predicate: r.predicate,
        value: r.value,
        confidence: r.confidence,
        tags,
        privacy: r.privacy,
        source: { agent: r.source?.agent ?? 'cli' },
      });
      promoted.push({ kind: r.kind, id: w.record.id, title: r.title, text: r.text });
    }

    // 取最后一个 checkpoint（createdAt 最大）做交接底稿
    const lastCpRecord = records
      .filter((r) => r.subject === 'session' && r.predicate === 'checkpoint')
      .sort((x, y) => (y.createdAt ?? '').localeCompare(x.createdAt ?? ''))[0];
    let checkpoint = null;
    if (lastCpRecord) {
      try {
        checkpoint = normalizeCheckpoint(JSON.parse(lastCpRecord.value));
      } catch { /* 坏 checkpoint 不阻断 close，只是交接缺底稿 */ }
    }

    // ② nextSteps 写成主库一条 handoff state
    if (checkpoint && Array.isArray(checkpoint.nextSteps) && checkpoint.nextSteps.length > 0) {
      await main.write({
        text: `session ${sessionId} handoff: ${checkpoint.nextSteps.join('；')}`,
        kind: 'state',
        subject: 'session',
        predicate: 'handoff',
        value: JSON.stringify({ sessionId, nextSteps: checkpoint.nextSteps }),
        tags: [`from-session:${sessionId}`],
        source: { agent: 'cli' },
      });
    }

    // ③ 写交接文档 <memoHome>/handoffs/<id>.md（幂等覆盖）
    const meta = status.meta ?? { id: sessionId };
    const markdown = renderHandoff({ sessionId, meta, checkpoint, promoted, pending: [] });
    const handoffPath = writeHandoff({ memoHome: MEMO_HOME, sessionId, markdown });

    // ④ meta 置 closed，其余记录 tombstone（保留 closed meta）
    const closedMeta = { ...meta, status: 'closed', closedAt: new Date().toISOString() };
    await svc.write({
      text: `session ${sessionId} 关闭`,
      kind: 'state',
      subject: 'session',
      predicate: 'meta',
      value: JSON.stringify(closedMeta),
      source: { agent: 'cli' },
      _sessionInternal: true, // lifecycle 内部写 meta 旁路（E_SESSION_META_PROTECTED 不拦）
    });
    // 登记文件同步置 closed（状态真相源；B-03：此后该 scope 写入被拒）
    updateSessionRegistry(MEMO_HOME, scope, { status: 'closed', closedAt: closedMeta.closedAt });
    let forgotten = 0;
    for (const r of svc._records.values()) {
      if (r.status !== 'active') continue;
      if (r.subject === 'session' && r.predicate === 'meta') continue;
      await svc.forget({ id: r.id, reason: 'session-closed' });
      forgotten++;
    }
    await restoreScopeAfterClose(state, scope, mainScope);
    sessionOrigins.delete(scope);

    // 收官捕获（issue #223，兑现 policy.session.ledger.captureOnClose）：关库前账本可能
    // 落后于转录——force 一次自动捕获（绕过冷却/阈值，仍 rules 模式、仍 fail-closed）。
    // B12：与挂车同一套宿主判定（detectHarnessEnv）——宿主由最近的非包装祖先决定。歧义时
    // fail-closed 不捕获；无歧义时把 harnessKind 传下去（没有会话 id、按 cwd 兜底时只在该
    // 宿主的转录里找，终审 R3-7），会话 id 取该宿主 sessionEnv（内层 DSH / Codex 无标记时为
    // undefined → 走限定后的 cwd 兜底）。不再只认 DSH_SESSION_ID，也不会把外层泄漏的 env
    // 标记当成内层宿主（B12 blocker：外层转录不得写进内层账本）。
    let closeCapture = null;
    try {
      const harness = detectHarnessEnv(process.env);
      closeCapture = harness?.kind === AMBIGUOUS_HARNESS
        ? { ran: false, reason: 'ambiguous-harness' }
        : await maybeAutoCapture({
          memoHome: MEMO_HOME, taskId: sessionId, captureOnClose: true, force: true,
          sessionId: harness?.sessionId || undefined,
          ...(harness ? { harnessKind: harness.kind } : {}),
        });
    } catch {
      closeCapture = null; // 绝不影响 close 本身
    }

    return {
      text: `任务库 ${sessionId} 已关闭：晋升 ${promoted.length} 条到主库（${mainScope}），tombstone ${forgotten} 条；交接文档 ${handoffPath}`,
      structured: {
        ok: true, scope, alreadyClosed: false, promoted, forgotten, handoffPath,
        ...(closeCapture ? { autoCapture: closeCapture } : {}),
      },
    };
  } finally {
    if (owned) await svc.close().catch(() => {});
  }
}

/** 服务门面：每次方法调用按「当前 scope」解析服务，切换后所有工具立即跟随。 */
export function makeServiceFacade(state) {
  return new Proxy(
    {},
    {
      get: (_t, prop) => (...args) => getService(state.scope).then((svc) => svc[prop](...args)),
    },
  );
}

/**
 * 运行期分库（裁决 28）：env MEMO_SCOPE > 按客户端隔离的覆盖文件 > cwd 解析。
 * 客户端身份来自 initialize 的 clientInfo.name —— 覆盖文件必须按客户端分开，
 * 否则 DSH 把 scope 切到 A 之后，Claude 在项目 B 启动也会读到 A（跨项目污染）。
 */
export async function initConnScope(client) {
  const { resolveScope } = await import('../core/scope.js');
  let st = initScopeStateFrom({ memoHome: MEMO_HOME, cwd: process.cwd(), env: process.env, resolveScope, client });
  if (isSessionScope(st.scope)) {
    const svc = await getService(st.scope);
    const { status } = sessionStatus({ service: svc });
    if (status !== 'open') {
      // 旧版本 memory_scope use 允许切到任意/已关闭 session，覆盖文件可能残留；
      // 启动时自愈回主库，避免默认写入继续落进不存在的任务库、且再也建不出新任务库。
      dropService(st.scope);
      const fallback = resolveScope({ cwd: process.cwd(), env: {} }).scope;
      try { writeScopeOverride(MEMO_HOME, fallback, client); } catch { /* 覆盖文件写失败不阻断启动 */ }
      process.stderr.write(`[memo-mcp] 忽略无效任务库 scope=${st.scope}（${status}），回退主库 ${fallback}\n`);
      st = { scope: fallback, source: 'runtime(init-heal)' };
    }
  }
  process.stderr.write(
    `[memo-mcp] client=${clientKey(client)} scope=${st.scope}（来源：${st.source}）cwd=${process.cwd()} memoHome=${MEMO_HOME}\n` +
      (st.source === 'cwd'
        ? '[memo-mcp] 提示：分库按本进程 cwd 解析，常驻进程 cwd 固定；要与其它客户端共享分库，调用 memory_scope({action:"use", path:"/abs/path/to/project"})\n'
        : ''),
  );
  return st;
}

export async function scopeToolHandler(a, ctx) {
  if (a.action === 'get') {
    return {
      text: `scope=${ctx.scope}（来源：${ctx.scopeSource}）`,
      structured: { scope: ctx.scope, source: ctx.scopeSource, client: clientKey(ctx.client), memoHome: MEMO_HOME },
    };
  }
  const { resolveScope } = await import('../core/scope.js');
  const next = resolveUseTarget({ scope: a.scope, path: a.path, resolveScope });
  const svc = await getService(next); // 先建好；建失败则不改状态（fail-loud）
  if (isSessionScope(next)) {
    const st = sessionStatus({ service: svc });
    if (st.status === 'unknown') {
      serviceCache.delete(next);
      throw ecode('E_SESSION_NOT_FOUND',
        `任务库 ${next} 不存在：先 memory_session_start({ title }) 创建，再切过去。`);
    }
    if (st.status === 'closed') {
      throw ecode('E_SESSION_CLOSED', `任务库 ${next} 已关闭，不能再切过去；请用主库或新建任务库。`);
    }
  }
  ctx.scope = next;
  ctx.scopeSource = `runtime(${a.path ? 'path' : 'explicit'})`;
  const file = writeScopeOverride(MEMO_HOME, next, ctx.client);
  process.stderr.write(`[memo-mcp] client=${clientKey(ctx.client)} scope 切换 → ${next}（已持久化到 ${file}）\n`);
  return {
    text: `scope 已切换为 ${next}（本客户端后续所有工具立即生效，且已持久化，重启后仍生效）`,
    structured: { scope: next, source: ctx.scopeSource, client: clientKey(ctx.client), memoHome: MEMO_HOME },
  };
}

// ===== 会话临时库工具（v0.6 W2）：业务委托 src/session/* 与 cli/session 的晋升白名单 =====
export const SESSION_TOOL_DEFS = [
  {
    name: 'memory_session_start',
    description: '创建一个任务库（= 临时记忆库，scope 形如 session:<id>）：写 meta 并返回 scope。close 时只晋升 decision/gotcha，其余随库丢弃。',
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          pattern: '^[\\s\\S]{1,120}$',
          description: '任务库名称（必填，1..120 字；参数名是 title，不是 id/name/sessionId）',
        },
        repo: { type: 'string', description: '可选：关联仓库标识/路径' },
      },
      required: ['title'],
      additionalProperties: false,
    },
    handler: async (s, a, state) => {
      // startSession 需要带 memoHome/scope 的真实 service（facade 只有方法），用当前 scope 的缓存服务
      const svc = await getService(state.scope);
      const { scope, meta } = await startSession({
        service: svc,
        title: a.title,
        repo: a.repo,
        // 工厂：按新 session scope 现开服务（mcp→api 是允许方向）
        serviceFactory: async ({ memoHome, scope: sScope, clock }) => {
          const { createMemoryService } = await import('../api/service.js');
          return createMemoryService({ memoHome, scope: sScope, clock });
        },
      });
      sessionOrigins.set(scope, state.scope); // 记住晋升目标（close 时回到 start 时的主库）
      const hint =
        '这是任务库（临时库）：close 时只晋升 decision/gotcha 到主库，其余记录会被 tombstone；' +
        'checkpoint/status/close 需带 scope:"' + scope + '"（或先切到该库）；memory_write 也可带 scope 一次性写入，不必切库。';
      return { text: `任务库已创建: ${scope}\n${hint}`, structured: { ok: true, scope, hint, meta } };
    },
  },
  {
    name: 'memory_session_checkpoint',
    description: '向任务库（临时记忆库，session:<id>）追加一条 8 段 checkpoint（intent/concepts/files/errorsAndFixes/pendingJobs/currentState/nextSteps/criticalContext）。' +
      'checkpoint 与 fromSummary 至少给其一，都给时 checkpoint 优先。',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', description: '任务库 scope（session:<id>）；缺省用服务器当前 scope（必须是 session:*）' },
        checkpoint: {
          type: 'object',
          description: '8 段 checkpoint 对象；数组型五段（concepts/files/errorsAndFixes/pendingJobs/nextSteps），字符串型三段（intent/currentState/criticalContext）',
          properties: {
            intent: { type: 'string' },
            concepts: { type: 'array', items: { type: 'string' } },
            files: { type: 'array', items: { type: 'string' } },
            errorsAndFixes: { type: 'array', items: { type: 'string' } },
            pendingJobs: { type: 'array', items: { type: 'string' } },
            currentState: { type: 'string' },
            nextSteps: { type: 'array', items: { type: 'string' } },
            criticalContext: { type: 'string' },
          },
        },
        fromSummary: { type: 'object', description: 'DSH compaction/summary 事件 payload（自由形状，交给 parseDshSummary 解析）' },
      },
      additionalProperties: false,
    },
    handler: async (s, a, state) => {
      const scope = resolveSessionScopeArg(a, state);
      let checkpoint;
      let compactionId;
      if (a.checkpoint) {
        checkpoint = normalizeCheckpoint(a.checkpoint); // checkpoint 优先（两者都给时）
      } else if (a.fromSummary) {
        const parsed = parseDshSummary(a.fromSummary);
        checkpoint = parsed.checkpoint;
        compactionId = parsed.dsh.compactionId ?? undefined;
      } else {
        throw ecode('E_INVALID_ARG', 'checkpoint 与 fromSummary 至少给其一（都不给无法追加 checkpoint）');
      }
      const { svc, owned } = await openSessionService(scope, state);
      try {
        const r = await writeCheckpoint({ service: svc, scope, checkpoint, compactionId });
        return {
          text: `checkpoint 已追加 (${r.record.id} @ ${r.record.createdAt})`,
          structured: { ok: true, action: r.action, recordId: r.record.id, scope, checkpoint: r.checkpoint },
        };
      } finally {
        if (owned) await svc.close().catch(() => {});
      }
    },
  },
  {
    name: 'memory_session_status',
    description: '查看任务库（临时记忆库，session:<id>）概况：meta / checkpoint 数 / 期间事实数 / 最后一次 checkpoint 时间。',
    inputSchema: {
      type: 'object',
      properties: { scope: { type: 'string', description: '任务库 scope（session:<id>）；缺省用服务器当前 scope（必须是 session:*）' } },
      additionalProperties: false,
    },
    handler: async (s, a, state) => {
      const scope = resolveSessionScopeArg(a, state);
      const { svc, owned } = await openSessionService(scope, state);
      try {
        const st = sessionStatus({ service: svc });
        return {
          text: `任务库 ${st.sessionId} status=${st.status} checkpoints=${st.checkpoints} facts=${st.facts} lastCheckpointAt=${st.lastCheckpointAt ?? '无'}`,
          structured: {
            ok: true, scope, sessionId: st.sessionId, meta: st.meta,
            checkpoints: st.checkpoints, facts: st.facts,
            lastCheckpointAt: st.lastCheckpointAt, status: st.status,
          },
        };
      } finally {
        if (owned) await svc.close().catch(() => {});
      }
    },
  },
  {
    name: 'memory_session_close',
    description: '关闭任务库（临时记忆库，session:<id>）：白名单 decision/gotcha 晋升主库（tags 加 from-session:<id>），其余记录 tombstone，写交接文档。幂等：重复 close 返回 alreadyClosed。',
    inputSchema: {
      type: 'object',
      properties: { scope: { type: 'string', description: '任务库 scope（session:<id>）；缺省用服务器当前 scope（必须是 session:*）' } },
      additionalProperties: false,
    },
    handler: async (s, a, state) => closeSessionTool(a, state),
  },
  {
    name: 'memory_session_sweep',
    description: '兜底扫描僵尸任务库（临时记忆库）：只报告 startedAt 早于 olderThanMs 且仍 open 的候选，不删不改（自动关闭永远不做）。',
    inputSchema: {
      type: 'object',
      properties: {
        olderThanMs: { type: 'number', minimum: 1, description: '阈值毫秒，默认 14 天' },
      },
      additionalProperties: false,
    },
    handler: (s, a) => {
      const olderThanMs = a.olderThanMs ?? 14 * 86_400_000;
      const r = sweepSessions({ memoHome: MEMO_HOME, olderThanMs });
      return {
        text:
          `扫描 ${r.scanned} 个任务库，候选 ${r.candidates.length} 个（只报告，不删）\n` +
          r.candidates.map((c) => `  ${c.scope}  开始于 ${c.startedAt}  ${c.title}`).join('\n'),
        structured: { ok: true, scanned: r.scanned, candidates: r.candidates },
      };
    },
  },
  // ---- 任务账本（v1.2 A3）：简报与段列表。注意本版还没有 --session-tools 开关，
  //      与上面五个会话工具一样随 TOOL_DEFS 常驻暴露（入口层注册方式完全一致）。 ----
  {
    name: 'memory_session_brief',
    description: '读取任务账本简报（人类可读文本）：把段压成上下文接力/决策/卡点/下一步/关键文件，' +
      '供接力的下一个 agent 直接读。任务用 task 或 scope=session:<id> 指定（都给必须指向同一任务）；只读，不写盘。',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,63}$', description: '任务 id，形如 20261114-2221-6a5b（与 scope 二选一）' },
        scope: { type: 'string', pattern: '^session:[a-z0-9][a-z0-9._-]{0,63}$', description: '会话 scope（session:<任务 id>）；给了就优先用它' },
        asOf: { type: 'string', description: 'ISO-8601 时间：只采用 createdAt <= asOf 的段（冻结截面）' },
        maxChars: { type: 'number', minimum: 1, maximum: 100000, description: '简报字符预算，默认 2200' },
      },
      additionalProperties: false,
    },
    handler: (_s, a) => runWithTimeout('memory_session_brief', () => {
      const taskId = resolveLedgerTaskArg(a);
      const brief = briefJson({
        memoHome: MEMO_HOME,
        taskId,
        ...(a.asOf !== undefined ? { asOf: a.asOf } : {}),
        ...(a.maxChars !== undefined ? { maxChars: a.maxChars } : {}),
      });
      return {
        text: renderBriefText(brief),
        structured: {
          ok: true,
          task: brief.task,
          budget: brief.budget,
          segments: brief.segments,
          generatedAt: brief.generatedAt,
          brief,
        },
      };
    }),
  },
  {
    name: 'memory_session_segments',
    description: '列出任务账本的段（精简）：id / 区间 [fromSeq,toSeq) / mode / quarantined / summary 前 60 字。' +
      '任务用 task 或 scope=session:<id> 指定；asOf 过滤 createdAt <= asOf 的段，maxChars 只截断文本列表；只读。',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,63}$', description: '任务 id，形如 20261114-2221-6a5b（与 scope 二选一）' },
        scope: { type: 'string', pattern: '^session:[a-z0-9][a-z0-9._-]{0,63}$', description: '会话 scope（session:<任务 id>）；给了就优先用它' },
        asOf: { type: 'string', description: 'ISO-8601 时间：只列出 createdAt <= asOf 的段' },
        maxChars: { type: 'number', minimum: 1, maximum: 100000, description: '文本列表字符预算（可选）；structured 仍返回全部选定段' },
      },
      additionalProperties: false,
    },
    handler: (_s, a) => runWithTimeout('memory_session_segments', () => {
      const taskId = resolveLedgerTaskArg(a);
      const asOfMs = a.asOf === undefined ? null : Date.parse(a.asOf);
      if (asOfMs !== null && !Number.isFinite(asOfMs)) {
        throw ecode('E_INVALID_ARG', `asOf 必须是可解析的 ISO-8601 时间字符串，收到 ${JSON.stringify(a.asOf)}`);
      }
      const { segments, badLines } = readSegments({ memoHome: MEMO_HOME, taskId });
      const kept = segments
        .filter((seg) => {
          if (asOfMs === null) return true;
          const ms = typeof seg?.createdAt === 'string' ? Date.parse(seg.createdAt) : NaN;
          return Number.isFinite(ms) && ms <= asOfMs; // 不可解析的 createdAt 按 future 排除（与 brief 同口径）
        })
        .sort((x, y) => {
          const fx = Number.isFinite(x?.fromSeq) ? x.fromSeq : 0;
          const fy = Number.isFinite(y?.fromSeq) ? y.fromSeq : 0;
          if (fx !== fy) return fx - fy;
          return String(x?.id ?? '').localeCompare(String(y?.id ?? ''));
        })
        .map((seg) => ({
          id: seg.id,
          fromSeq: seg.fromSeq,
          toSeq: seg.toSeq,
          mode: seg.mode ?? 'rules',
          quarantined: seg.quarantined === true,
          summary: clampSummary(seg.summary),
        }));
      const title = readTaskMeta(MEMO_HOME, taskId)?.meta?.title ?? null;
      const budget = a.maxChars ?? null;
      const lines = [];
      let used = 0;
      let truncated = false;
      for (const seg of kept) {
        const line = `- ${seg.id} [${seg.fromSeq}, ${seg.toSeq}) mode=${seg.mode}`
          + `${seg.quarantined ? ' quarantined' : ''}${seg.summary ? `  ${seg.summary}` : ''}`;
        if (budget !== null && lines.length > 0 && used + line.length + 1 > budget) {
          truncated = true;
          break;
        }
        lines.push(line);
        used += line.length + 1;
      }
      if (truncated) lines.push(`……（共 ${kept.length} 段，文本已按 maxChars 截断）`);
      return {
        text:
          `任务 ${taskId}${title ? `：${title}` : ''}（段 ${kept.length}/${segments.length}，坏行 ${badLines}）`
          + `${lines.length ? `\n${lines.join('\n')}` : '\n（暂无段）'}`,
        structured: {
          ok: true,
          taskId,
          title,
          total: segments.length,
          count: kept.length,
          badLines,
          truncated,
          segments: kept,
        },
      };
    }),
  },
];
