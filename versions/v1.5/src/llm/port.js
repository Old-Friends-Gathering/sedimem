// llm/port.js — LLM 端口（契约：docs/plans/v1.0.0-refactor.md §2.1）
//
// 零依赖、openai-compatible 协议。所有副作用（fetch、时钟、退避 sleep）都可注入，测试不联网。
// 失败语义：complete 永不抛异常（构造期校验除外），失败一律返回 { ok:false, error:{code,message} }；
// 上层派生据此标 deriveStatus，写入永不因 LLM 失败而拒绝。

import { invalidArg, coded } from '../core/errors.js';

const DEFAULT_TIMEOUT_MS = 8000;
const RETRY_BACKOFF_MS = 2000;

/**
 * 各用途与 token 上限（审核 C1 修复：按用途分档；v1.2 增 capture）。
 * maxInputTokens 用于调用前的粗估校验；maxOutputTokens 直接进请求体 max_tokens。
 */
export const PURPOSES = {
  derive: { maxInputTokens: 4000, maxOutputTokens: 300 },
  curate: { maxInputTokens: 8000, maxOutputTokens: 300 },
  checkpoint: { maxInputTokens: 24000, maxOutputTokens: 1500 },
  brief: { maxInputTokens: 2000, maxOutputTokens: 400 },
  // v1.2 任务账本：把一段对话折叠成结构化段（输入较长、输出中等）
  capture: { maxInputTokens: 16000, maxOutputTokens: 4000 },
};

/**
 * 构造 LLM 端口。
 * @param {object} opts
 * @param {object} opts.policy  配置对象，llm 形状：
 *   { provider, baseUrl, apiKey, model, egress, timeoutMs, maxRetries, dailyLimitCny, price:{inPerM,outPerM} }
 * @param {string} [opts.memoHome]  $MEMO_HOME（端口本身不落盘，签名保留以便上层统一注入）
 * @param {() => number} [opts.clock]  时钟注入（返回 ms 时间戳），测试不依赖真实时间
 * @param {(url: string, init: object) => Promise<any>} [opts.fetchImpl]  fetch 注入，默认 globalThis.fetch
 * @param {(ms: number) => Promise<void>} [opts.sleep]  重试退避 sleep 注入，默认真实 setTimeout
 */

/** 解析 API key：内联 → env → 文件；返回 { apiKey, keySource }，永不抛。 */
function resolveApiKey(llm, memoHome) {
  if (typeof llm.apiKey === 'string' && llm.apiKey.trim()) {
    return { apiKey: llm.apiKey.trim(), keySource: 'policy' };
  }
  const envName = llm.apiKeyEnv || 'MEMO_LLM_API_KEY';
  const fromEnv = typeof process !== 'undefined' ? process.env?.[envName] : undefined;
  if (typeof fromEnv === 'string' && fromEnv.trim()) {
    return { apiKey: fromEnv.trim(), keySource: `env:${envName}` };
  }
  const filePath = llm.apiKeyFile
    || (typeof process !== 'undefined' && process.env?.HOME
      ? `${process.env.HOME}/.config/sedimem/llm-key`
      : null);
  if (filePath) {
    try {
      // 只读一次、只看第一行非空：文件里允许带注释与换行
      const raw = readFileSync(filePath, 'utf8');
      const line = raw.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
      if (line) return { apiKey: line, keySource: `file:${filePath}` };
    } catch { /* 文件不存在是正常状态（未配置） */ }
  }
  return { apiKey: '', keySource: 'missing' };
}

import { readFileSync } from 'node:fs';

/**
 * 用环境变量覆盖 policy.llm（不把任何密钥写进仓库）。
 *
 * 为什么需要：MCP server 由宿主以 stdio 子进程拉起，必须能在「不改仓库里的 policy.json」
 * 的前提下开启 LLM —— 否则要么把 key 写进版本库，要么每次改配置都提一个 PR。
 * service 与自动捕获共用（#313：自动捕获曾直接用仓库 policy 建端口，provider=none 时恒回落规则）。
 * 支持：MEMO_LLM_PROVIDER / MEMO_LLM_EGRESS / MEMO_LLM_BASE_URL / MEMO_LLM_MODEL /
 *       MEMO_LLM_API_KEY / MEMO_LLM_API_KEY_FILE / MEMO_LLM_DAILY_CNY
 */
export function withLlmEnvOverrides(policy, env = process.env ?? {}) {
  const pick = (k) => (typeof env[k] === 'string' && env[k].trim() ? env[k].trim() : null);
  const provider = pick('MEMO_LLM_PROVIDER');
  const egress = pick('MEMO_LLM_EGRESS');
  const baseUrl = pick('MEMO_LLM_BASE_URL');
  const model = pick('MEMO_LLM_MODEL');
  const apiKey = pick('MEMO_LLM_API_KEY');
  const apiKeyFile = pick('MEMO_LLM_API_KEY_FILE');
  const daily = pick('MEMO_LLM_DAILY_CNY');
  if (!provider && !egress && !baseUrl && !model && !apiKey && !apiKeyFile && !daily) return policy;
  const llm = { ...(policy?.llm ?? {}) };
  if (provider) llm.provider = provider;
  if (egress) llm.egress = egress;
  if (baseUrl) llm.baseUrl = baseUrl;
  if (model) llm.model = model;
  if (apiKey) llm.apiKey = apiKey;
  if (apiKeyFile) llm.apiKeyFile = apiKeyFile;
  if (daily && Number.isFinite(Number(daily))) llm.dailyLimitCny = Number(daily);
  // provider 从 none 切到真实实现时，egress 必须一起放开，否则端口构造期就会拒绝
  if (llm.provider && llm.provider !== 'none' && (!llm.egress || llm.egress === 'local-only')) {
    llm.egress = 'egress-allowed';
  }
  return { ...(policy ?? {}), llm };
}

export function createLlmPort({ policy, memoHome, clock = () => Date.now(), fetchImpl, sleep } = {}) {
  const llm = policy && policy.llm;
  if (!llm || typeof llm !== 'object') {
    throw invalidArg('createLlmPort: policy.llm required');
  }

  const provider = llm.provider || 'none';
  const egress = llm.egress || 'local-only';
  const doFetch = fetchImpl || globalThis.fetch;
  const doSleep = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));

  // 隐私互斥显式化：local-only 强制 provider:none；local-only 却配了真实 provider 即冲突
  if (egress === 'local-only' && provider !== 'none') {
    throw coded('E_LLM_PRIVACY_CONFLICT', `createLlmPort: egress=local-only conflicts with provider=${provider}`);
  }

  // 密钥解析顺序：policy.llm.apiKey（内联）→ 环境变量（apiKeyEnv，默认 MEMO_LLM_API_KEY）
  //   → 密钥文件（apiKeyFile，默认 ~/.config/sedimem/llm-key，0600）。
  // 为什么要文件：DSH 给 stdio 子进程会 scrub 含 KEY/TOKEN/SECRET 的环境变量，
  // 而 MCP server 正是 stdio 子进程 —— 只靠 env 的话，插件永远拿不到 key。
  const { apiKey, keySource } = resolveApiKey(llm, memoHome);

  const isNone = provider === 'none';
  let baseUrl = null;

  // 端点校验：只接受 http(s) 且必须有 host（构造期 fail-fast，避免运行期才炸）
  if (!isNone) {
    baseUrl = llm.baseUrl;
    let parsed = null;
    try { parsed = new URL(baseUrl); } catch { parsed = null; }
    if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.host) {
      throw invalidArg(`createLlmPort: invalid baseUrl ${JSON.stringify(baseUrl)}`);
    }
  }

  return {
    name: 'llm-port',
    model: llm.model || '',
    ready: !isNone && Boolean(apiKey),
    reason: isNone ? 'provider none' : (apiKey ? 'ok' : 'missing-api-key'),
    keySource,
    provider,
    baseUrl: baseUrl || null,
    dailyLimitCny: llm.dailyLimitCny ?? null,

    /**
     * 执行一次补全。永不抛异常（除 purpose 非法等参数错误返回失败对象）。
     * @param {{purpose: string, system: string, user: string, timeoutMs?: number, signal?: AbortSignal}} args
     * @returns {Promise<{ok:true, text:string, usage:{inTokens:number,outTokens:number}, cached:false}
     *                  |{ok:false, error:{code:string, message:string}}>}
     */
    async complete({ purpose, system, user, timeoutMs, signal }) {
      const limit = PURPOSES[purpose];
      if (!limit) {
        return fail('E_INVALID_ARG', `complete: unknown purpose ${JSON.stringify(purpose)}`);
      }
      if (isNone || !doFetch) {
        return fail('E_LLM_UNAVAILABLE', `llm provider is none, purpose=${purpose} unavailable`);
      }

      // 输入粗估：Math.ceil(chars/2)；超该 purpose 上限直接失败，不截断、不出网
      const inputChars = (system || '').length + (user || '').length;
      const estTokens = Math.ceil(inputChars / 2);
      if (estTokens > limit.maxInputTokens) {
        return fail('E_LLM_INPUT_TOO_LARGE',
          `estimated input tokens ${estTokens} > ${limit.maxInputTokens} for purpose=${purpose} (not truncated)`);
      }

      const url = `${baseUrl}/chat/completions`; // openai-compatible 端点拼接
      const body = JSON.stringify({
        model: llm.model || '',
        // GLM-4.5+ 默认开启「思考」：reasoning 会吃掉 max_tokens，导致 content 为空
        // （实测 derive 三条全 unparseable-output，outTokens 打满 300 但 text 是空串）。
        // 记忆派生是抽取/复述任务，不需要推理链，默认关掉；要开就把 policy.llm.thinking 设为 'auto'。
        ...(llm.thinking === 'auto' ? {} : { thinking: { type: 'disabled' } }),
        messages: [
          { role: 'system', content: system || '' },
          { role: 'user', content: user || '' },
        ],
        max_tokens: limit.maxOutputTokens,
        temperature: 0,
      });
      const headers = {
        'content-type': 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      };

      const maxRetries = typeof llm.maxRetries === 'number' ? llm.maxRetries : 1;
      let lastError = null;

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (attempt > 0) await doSleep(RETRY_BACKOFF_MS); // 退避后重试（超时/5xx/网络错误）
        if (signal?.aborted) return fail('E_ABORTED', '调用已取消');
        const result = await attemptOnce({ url, body, headers, signal, timeoutMs: timeoutMs || llm.timeoutMs || DEFAULT_TIMEOUT_MS, doFetch, clock });
        if (signal?.aborted) return fail('E_ABORTED', '调用已取消');
        if (result.ok) return result;
        lastError = result.error;
        if (!result.retryable) break; // 4xx 等不可重试错误直接失败
      }
      return { ok: false, error: lastError };
    },
  };
}

/** 单次请求尝试：返回成功结果，或 { ok:false, retryable, error } */
async function attemptOnce({ url, body, headers, timeoutMs, doFetch, clock, signal }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let timedOut = false;
  try {
    const res = await doFetch(url, {
      method: 'POST',
      headers,
      body,
      signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
    });
    if (res.status >= 400 && res.status < 500) {
      // 4xx：请求本身有问题（鉴权/参数），重试没有意义
      return { ok: false, retryable: false, error: fail('E_LLM_HTTP_ERROR', `HTTP ${res.status} (client error, no retry)`).error };
    }
    if (res.status >= 500) {
      return { ok: false, retryable: true, error: fail('E_LLM_HTTP_ERROR', `HTTP ${res.status} (server error, retryable)`).error };
    }
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    const text = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (typeof text !== 'string') {
      return { ok: false, retryable: true, error: fail('E_LLM_BAD_RESPONSE', 'missing choices[0].message.content').error };
    }
    const usage = (data && data.usage) || {};
    return {
      ok: true,
      text,
      usage: {
        inTokens: typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : 0,
        outTokens: typeof usage.completion_tokens === 'number' ? usage.completion_tokens : 0,
      },
      cached: false,
    };
  } catch (e) {
    // fetch 抛错：网络错误，或超时导致 signal abort（clock 仅用于错误信息可读性）
    if (controller.signal.aborted) timedOut = true;
    return {
      ok: false,
      retryable: true,
      error: fail(timedOut || e.name === 'AbortError' ? 'E_LLM_TIMEOUT' : 'E_LLM_NETWORK',
        `${e.name === 'AbortError' || timedOut ? 'timeout' : 'network error'}: ${e.message} at ${clock()}`).error,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 构造标准失败对象 */
function fail(code, message) {
  return { ok: false, error: { code, message } };
}
