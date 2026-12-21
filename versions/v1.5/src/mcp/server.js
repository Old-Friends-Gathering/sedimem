#!/usr/bin/env node
/**
 * memo MCP server —— stdio JSON-RPC 2.0（换行分隔，非 Content-Length 分帧）。
 * 契约：docs/02-data-model-and-contract.md §3 `src/mcp/server.js`。
 * 入口层：只做 JSON-RPC 编解码与参数透传，业务全部委托 MemoryService。
 * 工具表与常量在 tools.js，会话工具与 scope/service 基础设施在 session-tools.js（v1.0 W5 拆分）。
 */
import process from 'node:process';
import readline from 'node:readline';
import { validateArgs } from './validate.js';
import { SERVER_INFO, INSTRUCTIONS, MAX_LINE_BYTES, toolsForSurface } from './tools.js';
import {
  getService, closeAllServices, initConnScope, makeServiceFacade,
} from './session-tools.js';
import { checkMcpToken, createMcpTokenGate } from './token-gate.js';
import { coded } from '../core/errors.js';
import { postToolAutoCapture, startAutoCaptureWatcher } from '../session/auto-capture.js';
import { forgetStaleRecords } from '../session/cli-support.js';

const writeSessionRecord = async ({ scope, record, checkActive }) => (await getService(scope)).write(record, { checkActive });
const forgetStale = async args => forgetStaleRecords(await getService(args.scope), args);

/**
 * 解析 server 参数（B6）：`memo mcp --surface core|all [--session-tools]`。
 * 默认 all：v1.4 之前的所有客户端都不带参数，改默认会让它们静默少工具（兼容性红线）。
 * @param {string[]} argv
 * @returns {{surface: 'core'|'all', sessionTools: boolean, help: boolean}}
 */
export function parseServerArgs(argv = []) {
  let surface = 'all';
  let sessionTools = false;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { help = true; continue; }
    if (a === '--session-tools') { sessionTools = true; continue; }
    if (a === '--surface' || a.startsWith('--surface=')) {
      const value = a === '--surface' ? argv[++i] : a.slice('--surface='.length);
      if (value !== 'core' && value !== 'all') {
        throw coded('E_USAGE', `--surface 只接受 core|all，收到 ${JSON.stringify(value)}`);
      }
      surface = value;
      continue;
    }
    throw coded('E_USAGE', `未知参数: ${a}`);
  }
  return { surface, sessionTools, help };
}

const SERVER_USAGE = '用法: memo-mcp [--surface core|all] [--session-tools]\n' +
  '  --surface core   只暴露 search/write/brief 三个工具（默认 all）\n' +
  '  --session-tools  core 下额外暴露 8 个会话/任务库工具\n';

const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-06-18', '2025-03-26', 20241105].map(String));
const FALLBACK_PROTOCOL_VERSION = '2025-06-18';

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}
function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

async function handleMessage(msg, _service, state) {
  // 容忍通知与残缺输入：无 method 或非对象 → 忽略（JSON-RPC 通知没有 id，不回包）
  if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') {
    return null;
  }
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  // B4：token 门禁在 initialize 之前——未认证请求连「服务器初始化状态」都不该看到。
  const authError = checkMcpToken(state.auth, params);
  if (authError) {
    if (isNotification) return null;
    return rpcError(id, -32001, authError);
  }

  // 任务 C（审核建议）：initialize 门禁——未初始化前除 initialize/ping 外的方法
  // 一律返回 -32002（Server not initialized），且绝不触达任何存储操作（提前返回，handler 不执行）。
  if (!state.initialized && method !== 'initialize' && method !== 'ping') {
    if (isNotification) return null; // 初始化前后的通知一律静默忽略
    return rpcError(id, -32002, 'Server not initialized');
  }

  switch (method) {
    case 'initialize': {
      const requested = params && params.protocolVersion != null ? String(params.protocolVersion) : undefined;
      const protocolVersion = requested && SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : FALLBACK_PROTOCOL_VERSION;
      state.initialized = true; // 收到 initialize 即视为已初始化（后续请求放行）
      state.client = (params && params.clientInfo && params.clientInfo.name) || 'unknown';
      const st = await initConnScope(state.client);
      state.scope = st.scope;
      state.scopeSource = st.source;
      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }
    case 'notifications/initialized':
    case 'notifications/cancelled':
    case 'notifications/roots/list_changed':
      return null; // 通知：忽略，不回包
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, {
        tools: [...state.tools.values()].map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
      });
    case 'tools/call': {
      const toolName = params && params.name;
      const tool = state.tools.get(toolName);
      if (!tool) {
        if (isNotification) return null;
        return rpcError(id, -32601, `未知工具: ${toolName}`);
      }
      const args = (params && params.arguments) || {};
      // 严格参数校验（fail-loud）：不合法输入绝不进入 handler（即绝不落库）
      const v = validateArgs(tool.inputSchema, args);
      if (!v.ok) {
        return rpcResult(id, {
          content: [{ type: 'text', text: `[E_INVALID_ARGS] ${v.errors.join('；')}` }],
          isError: true,
        });
      }
      // tools/call 串行处理，元信息只对本次 handler 有效（包括失败路径）。
      state._callMeta = params?._meta ?? null;
      try {
        const { text, structured } = await tool.handler(makeServiceFacade(state), args, state);
        const result = { content: [{ type: 'text', text }] };
        if (structured !== undefined) result.structuredContent = structured;
        // 挂车自动捕获（issue #223）：任务路由命中且候选工具调用成功后，检查绑定转录是否
        // 增长并按守卫链决定是否入账。fail-closed —— 任何失败只记进 structuredContent.autoCapture，
        // 绝不影响主调用的返回（docs/06 §22.1）。
        // meta（params._meta）：宿主可能随每次调用下发自己的会话 id（agy 实测形态，B14）。
        const autoCap = await postToolAutoCapture({ state, toolName, args, meta: state._callMeta, result: structured, writeSessionRecord, forgetStaleRecords: forgetStale });
        if (autoCap) result.structuredContent = { ...(result.structuredContent ?? {}), autoCapture: autoCap };
        return rpcResult(id, result);
      } catch (err) {
        // 业务错误 → isError:true，不用 JSON-RPC error
        return rpcResult(id, {
          content: [{ type: 'text', text: `[${err.code || 'E_UNKNOWN'}] ${err.message}` }],
          isError: true,
        });
      } finally {
        state._callMeta = null;
      }
    }
    default:
      if (isNotification) return null; // 未知通知也必须忽略（客户端可能先发 initialize 前的通知）
      return rpcError(id, -32601, `未知方法: ${method}`);
  }
}

async function main() {
  // 分库在 initialize 时按 clientInfo 决定（见 initConnScope）：不同客户端的覆盖文件互不干扰。
  const args = parseServerArgs(process.argv.slice(2));
  if (args.help) {
    process.stderr.write(SERVER_USAGE);
    return;
  }
  // B4：默认信任本机 stdio；MEMO_MCP_TOKEN / MEMO_MCP_REQUIRE_TOKEN=1 时强制 token（取舍见 token-gate.js）。
  // 必须先解析门禁（可能读 ~/.memo/web-token）再建 readline：
  // readline 一旦创建就开始消费 stdin，await 期间到达的行会没有监听者，管道输入会被整段丢掉。
  const tokenGate = await createMcpTokenGate();
  // v1.4.1：周期扫描 open 任务（不依赖 memory_* 工具调用）。pid 锁保证多端只有一个 watcher。
  const autoWatcher = startAutoCaptureWatcher({
    writeSessionRecord, forgetStaleRecords: forgetStale,
    log: (m) => process.stderr.write(`[memo] ${m}\n`),
  });

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  // 每连接独立：initialize 门禁 + 运行期 scope（client/scope 在 initialize 时填充）
  const connState = {
    initialized: false, client: 'unknown', scope: null, scopeSource: null, auth: tokenGate,
    // B6 工具面：在连接建立前就定好，tools/list 与 tools/call 用同一张表（不可能列了却调不到）。
    surface: args.surface,
    tools: new Map(toolsForSurface(args.surface, { sessionTools: args.sessionTools }).map((t) => [t.name, t])),
  };
  // v1.0 W3 裁决 86：MCP 空闲时排空派生队列（第二顺位 drain 者）。
  // 只在端口就绪且已初始化时工作：未配置 LLM 时零成本，协议处理路径完全不受影响。
  const idleDeriver = (() => {
    let stopped = false;
    const timer = setInterval(async () => {
      if (stopped || !connState.initialized || !connState.scope) return;
      try {
        const svc = await getService(connState.scope);
        if (!svc?.llmPort?.ready) return;
        const out = await svc.drainDerive({ limit: 5 });
        if (out.claimed > 0) {
          process.stderr.write(`[memo] idle derive: claimed=${out.claimed} ok=${out.ok} failed=${out.failed}\n`);
        }
      } catch (err) {
        process.stderr.write(`[memo] idle derive skipped: ${err?.message ?? err}\n`);
      }
    }, 30000);
    timer.unref?.();
    return { stop() { stopped = true; clearInterval(timer); } };
  })();
  let inFlight = 0; // 正在处理的请求数；stdin EOF 时必须等它清零再退出
  // 串行处理（A 项）：按到达顺序逐条处理，响应顺序与请求顺序一致，
  // 前一条的副作用（写入）对后一条可见；单条抛错不打断链。
  let queue = Promise.resolve();
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (Buffer.byteLength(trimmed, 'utf8') > MAX_LINE_BYTES) {
      // 大行防护：>1MB 的单行直接按 Invalid Request 拒绝（id 未知，用 null），
      // 不进入 JSON.parse，避免畸形超大输入拖垮进程。
      send(rpcError(null, -32600, `Invalid Request: 单行超过 ${MAX_LINE_BYTES} 字节上限`));
      return;
    }
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      // 非法 JSON 行：无法确定 id，只能按 JSON-RPC Parse error 回 -32700（id 用 null）
      send(rpcError(null, -32700, `Parse error: 不是一个合法 JSON 行`));
      return;
    }
    inFlight++;
    queue = queue
      .then(() => handleMessage(msg, null, connState))
      .then((resp) => {
        if (resp) send(resp);
      })
      .catch((err) => {
        send(rpcError(msg.id ?? null, -32603, `Internal error: ${err.message}`));
      })
      .finally(() => {
        inFlight--;
      });
  });

  // 排空在途请求后统一退出。单飞：信号一路的 rl.close() 会同步触发下面的 'close'，两路退出只能走同一次收尾
  // ——否则后进来的看到已被清空的缓存会立刻 process.exit(0)，截断前一次还在写的 flush（实测 SIGTERM 必丢 hits）。
  let exiting;
  const drainAndExit = () => (exiting ??= (async () => {
    idleDeriver.stop();
    while (inFlight > 0) await new Promise((r) => setTimeout(r, 10));
    try {
      autoWatcher.stop();
      await closeAllServices();
    } finally {
      process.exit(0);
    }
  })());
  const shutdown = () => {
    rl.close();
    return drainAndExit();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // SIGHUP（关终端挂断）与 SIGINT/SIGTERM 同路：不走收尾会让「退出前落盘」（#292）在这条
  // 退出路径上失效（#295）——挂在同一个 shutdown 上，单飞逻辑保证两路退出只收一次尾。
  process.on('SIGHUP', shutdown);
  rl.on('close', drainAndExit);
}

main().catch((err) => {
  process.stderr.write(`memo MCP server 启动失败 [${err.code ?? 'E_UNKNOWN'}]: ${err.message}\n`);
  process.exit(1);
});
