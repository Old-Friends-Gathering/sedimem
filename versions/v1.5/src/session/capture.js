// 任务账本段捕获（SEGMENT-SPEC §4）：读转录 → 跳过已覆盖区间 → 抽取 → 追加 → 可选写回。
// 所有抽取先脱敏再检测可疑内容。dryRun 不落盘，LLM 不可用时回落规则。
import path from 'node:path';
import { defaultPolicy } from '../config/policy.js';
import { readUnifiedTaskMeta } from './task-meta.js';
import { clockMs, systemClock } from '../core/clock.js';
import { newId } from '../core/ids.js';
import { coded } from '../core/errors.js';
import { detectSuspicious } from '../hygiene/suspicious.js';
import { redactText } from '../hygiene/redact.js';
import { readSegments, appendSegment, coveredSeqs, deleteSegment, staleSegmentIds, SEGMENT_LIMITS } from './ledger.js';
import { compactTranscript, readCodexSession, readDshTranscript } from './transcript.js';
import { claudeConfigRoot, readClaudeSession } from './transcript-claude.js';
import { findAgyConversationById, readAgyConversation } from './transcript-agy.js';
import { materializeSegment } from './materialize.js';
import { extractJson } from './checkpoint-llm.js';

/** summary 每条 turn 取前多少字（SPEC §4：首尾各 2 条 turn 拼接；单条只取前 120 字防长 turn 吞预算） */
const SUMMARY_EDGE_CHARS = 120;

/** 规则抽取的句子切分（中英文句末 + 换行） */
const SENTENCE_SPLIT_RE = /[。！？!?；;\n]+/;

/**
 * 会话里的「非对话噪声」：系统注入的运行时快照、时间采样、ACP 元数据、工具回执开头等。
 * 这些既不是用户诉求也不是结论，进摘要只会把真信息挤掉。
 */
const NOISE_RES = [
  /^Time sampled (while|during)/i,
  /^Current runtime context/i,
  /^Current working directory/i,
  /^Current DSH (file|implementation)/i,
  /^This snapshot supersedes/i,
  /^Browser time zone for this request/i,
  /^Elapsed since/i,
  /^<system-reminder>/i,
  /^<acp /i,
  /^\[Compressed conversation section\]/i,
  /^The following information describes your current session/i,
  /^You are (the root agent|a coding agent|the Team Lead)/i,
  /^Use list_agents\(/i,
  /^Time sampled: /i,
  /^<goal_/i,
  /^Objective:/i,
  /^##\s/, // markdown 二级标题开头
];

/** 是否是噪声 turn（噪声 turn 不参与摘要与抽取，但仍计入区间） */
function isNoiseTurn(turn) {
  const text = String(turn?.text ?? '').trim();
  if (text === '') return true;
  const head = text.slice(0, 120);
  if (NOISE_RES.some((re) => re.test(head))) return true;
  // 整段都是代码块/JSON 的 turn 也当噪声
  if (/^```[\s\S]*```$/.test(text)) return true;
  return false;
}

/** 关键词：决定/改为/采用/不再 → decisions；坑/注意/踩了/原来/必须 → gotchas；
 *  TODO/待/还没 → pendingJobs；下一步/接着/然后 → nextSteps（SPEC §4） */
const DECISION_RE = /(决定|改为|改成|采用|不再|确定用|统一为|统一用)/;
// 决策的判据必须更强：句首（可带「所以/因此/这里/我们/我」等引导）直接给结论，
// 或者句中出现「决定/改为/…」且**没有**假设语气/反问。否则「更糟的是：平移会把…」这类描述会被误收。
const DECISION_HEAD_RE = /^(?:所以|因此|那么|最后|这边|这里|我们|我|这块)?[，,]?\s*(决定|改为|改成|采用|不再|确定用|统一为|统一用)/;
const HEDGE_RE = /(如果|假如|也许|可能|似乎|要不要|是不是|？|\?|更糟|反而|否则会|可以考虑)/;
const GOTCHA_RE = /(坑|注意|踩了|原来|必须)/;
const PENDING_RE = /(TODO|待|还没)/i;
const NEXT_STEP_RE = /(下一步|接着|然后)/;

/** 决策句判据：句首下结论，或 cue 出现在句首 12 字内（主语很短）且整句 ≤80、无假设/反问语气 */
function isDecisionSentence(s) {
  if (HEDGE_RE.test(s)) return false;
  if (DECISION_HEAD_RE.test(s)) return true;
  const idx = s.search(DECISION_RE);
  return idx >= 0 && idx <= 12 && s.length <= 80;
}

/** 文件路径：只收 src/ tests/ docs/ 下的仓库相对路径（SPEC §4） */
const FILE_RE = /(?:src|tests|docs)\/[A-Za-z0-9_.@%+\-/]+/g;

/** 转录根参数：显式传了非空字符串就用它，否则用该来源的默认根。 */
function rootOr(root, fallback) {
  return typeof root === 'string' && root !== '' ? root : fallback;
}

function textsOf(turns) {
  const out = [];
  for (const t of Array.isArray(turns) ? turns : []) {
    if (t && typeof t.text === 'string' && t.text.trim() !== '') out.push(t.text);
  }
  return out;
}

/** 去代码和 Markdown 标记，折叠成一行简报。 */
function toOneLine(text, max = SUMMARY_EDGE_CHARS) {
  const flat = String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')      // 代码围栏整体丢弃
    .replace(/`([^`]*)`/g, '$1')            // 行内代码保留内容
    .replace(/\*\*/g, '')                    // 粗体标记
    .replace(/\|/g, ' ')                     // 表格竖线
    .replace(/-{3,}/g, ' ')                   // 表格分隔线
    .replace(/^\s{0,3}[#>*+-]+\s*/gm, ' ')  // 标题/列表/引用前缀
    .replace(/\s+/g, ' ')
    .trim();
  if (flat === '') return;
  return flat.length <= max ? flat : flat.slice(0, max).replace(/[，,、;；:：\s]+$/, '') + '…';
}

function buildSummary(turns, fromSeq, toSeq) {
  const clean = turns.filter((t) => !isNoiseTurn(t));
  if (clean.length === 0) return `段 ${fromSeq}–${toSeq}：${turns.length} 轮对话（无可读内容）`;
  const users = clean.filter((t) => t.role === 'user');
  const assistants = clean.filter((t) => t.role === 'assistant');
  const ask = toOneLine(users[0]?.text ?? clean[0].text, 120);
  const last = assistants.length > 0 ? toOneLine(assistants[assistants.length - 1].text, 140) : undefined;
  const stats = `${clean.length} 轮对话${users.length ? ` · ${users.length} 次提问` : ''}`;
  const parts = [];
  if (ask) parts.push(`诉求：${ask}`);
  else parts.push(`过程：${stats}`);
  if (ask) parts.push(stats);
  if (last) parts.push(`结论：${last}`);
  const joined = parts.join('；');
  return joined.length <= SEGMENT_LIMITS.summary ? joined : joined.slice(0, SEGMENT_LIMITS.summary - 1) + '…';
}

/** 句子列表：切句、去首尾列表符号、去重、单句截 200 字 */
function sentencesOf(texts) {
  const out = [];
  const seen = new Set();
  for (const text of texts) {
    if (isNoiseTurn({ text })) continue;
    for (const raw of text.split(SENTENCE_SPLIT_RE)) {
      const s = raw.trim().replace(/^[-*+>·\d.\s]+/, '').trim();
      if (s === '' || seen.has(s)) continue;
      if (s.length < 8) continue;                        // 太短的多是标签/标题（「待办：还没跑测试」这类要留）
      if (/^\|/.test(s) || s.includes(' | ')) continue;    // markdown 表格行
      if (/^\s*(const|let|var|function|import|export|return|if|for|await)\b/.test(s)) continue; // 代码行
      if (/^(Time sampled|Current runtime|Elapsed)/i.test(s)) continue;
      if (/^(git|npm|pnpm|node|npx|memo|curl|cd|ls|rm|cp|mv|bash|sh|cat|grep|find)\b/.test(s)) continue; // 命令
      if (/^[├└│|][─\-\s]*\S/.test(s)) continue;                            // 目录树
      if (/^#{1,6}\s/.test(s) || /^【/.test(s)) continue;                    // 标题/方括号小标题
      if (/^\$\s/.test(s)) continue;
      if (!/[\u4e00-\u9fa5]/.test(s) && s.split(' ').length < 8) continue; // 非中文短串
      seen.add(s);
      out.push(s.length > SEGMENT_LIMITS.factItem ? s.slice(0, SEGMENT_LIMITS.factItem) : s);
    }
  }
  return out;
}

/** 命中关键词的句子，最多 cap 条。可选 accept 做更强的语义过滤 */
function pickBy(sentences, re, cap, accept) {
  const out = [];
  const seenPrefix = new Set();
  for (const s of sentences) {
    if (!re.test(s)) continue;
    if (accept && !accept(s)) continue;
    if (s.length > 120) continue;                      // 长句多半是叙述，不是结论
    if (s.includes('**') || s.includes('|') || s.includes('](')) continue; // markdown 残留
    if ((s.match(/[\u4e00-\u9fa5]/g) ?? []).length < 6) continue;         // 中文太少
    const key = s.slice(0, 14);
    if (seenPrefix.has(key)) continue;                  // 近重复只留第一条
    seenPrefix.add(key);
    out.push(s);
    if (out.length >= cap) break;
  }
  return out;
}

/** 从文本抽 src/ tests/ docs/ 路径（去重、去尾标点、上限 20） */
function filesOf(texts) {
  const seen = new Set();
  const out = [];
  for (const text of texts) {
    for (const m of text.matchAll(FILE_RE)) {
      const f = m[0].replace(/[.,;:，。；：、)）\]】」』]+$/, '');
      if (f === '' || seen.has(f)) continue;
      seen.add(f);
      out.push(f);
      if (out.length >= SEGMENT_LIMITS.files) return out;
    }
  }
  return out;
}

/**
 * 统一收口：逐条 redactText（先）→ detectSuspicious（后），命中即整段 quarantined。
 * 同时套 spec 上限，补默认 trust/taint/mode。
 */
function finalizeSegment(raw, {
  mode, policy = defaultPolicy, fromSeq, toSeq, anchor, source, fallbackReason,
}) {
  const patterns = policy?.suspiciousPatterns ?? defaultPolicy.suspiciousPatterns;
  const heuristics = policy?.suspiciousHeuristics ?? defaultPolicy.suspiciousHeuristics;
  const detectOpts = heuristics && typeof heuristics === 'object' ? { heuristics } : {};
  let suspicious = false;

  const clean = (value) => {
    const red = redactText(String(value ?? ''), { policy });
    const det = detectSuspicious(red.text, patterns, detectOpts);
    if (det.suspicious) suspicious = true;
    return red.text;
  };
  const cleanList = (arr, cap, itemCap) => {
    const list = Array.isArray(arr) ? arr : [];
    const out = [];
    for (const item of list) {
      const s = clean(item).slice(0, itemCap).trim();
      if (s !== '' && out.length < cap) out.push(s);
    }
    return out;
  };

  const summary = clean(raw.summary ?? '').slice(0, SEGMENT_LIMITS.summary).trim()
    || `段 [${fromSeq}, ${toSeq})`;

  const segment = {
    fromSeq,
    toSeq,
    summary,
    facts: cleanList(raw.facts, SEGMENT_LIMITS.facts, SEGMENT_LIMITS.factItem),
    decisions: cleanList(raw.decisions, SEGMENT_LIMITS.decisions, SEGMENT_LIMITS.factItem),
    gotchas: cleanList(raw.gotchas, SEGMENT_LIMITS.gotchas, SEGMENT_LIMITS.factItem),
    pendingJobs: cleanList(raw.pendingJobs, SEGMENT_LIMITS.pendingJobs, SEGMENT_LIMITS.factItem),
    files: cleanList(raw.files, SEGMENT_LIMITS.files, 300),
    nextSteps: cleanList(raw.nextSteps, SEGMENT_LIMITS.nextSteps, SEGMENT_LIMITS.factItem),
    tokens: raw.tokens ?? null,
    trust: typeof raw.trust === 'string' && raw.trust !== '' ? raw.trust : 'T1',
    taint: suspicious ? ['suspicious'] : [],
    quarantined: suspicious,
    mode,
  };
  if (anchor) segment.anchor = anchor;
  if (source) segment.source = source;
  if (fallbackReason) segment.fallbackReason = fallbackReason;
  return segment;
}

/** 规则模式抽取（零 token，确定性） */
function extractRules({ turns, fromSeq, toSeq, policy, anchor, source }) {
  const texts = textsOf(turns);
  // decisions/gotchas 只从 assistant 的发言里抽（用户消息里的"决定"多是转述需求）；
  // pendingJobs/nextSteps 允许来自双方（用户也会说"下一步做 X"，助手会说"我接着做"）
  const assistantTexts = turns.filter((t) => t.role === 'assistant').map((t) => String(t.text ?? ''));
  const sentences = sentencesOf(assistantTexts.length > 0 ? assistantTexts : texts);
  const allSentences = sentencesOf(texts);
  return finalizeSegment({
    summary: buildSummary(turns, fromSeq, toSeq),
    facts: [],
    decisions: pickBy(sentences, DECISION_RE, SEGMENT_LIMITS.decisions, isDecisionSentence),
    gotchas: pickBy(sentences, GOTCHA_RE, SEGMENT_LIMITS.gotchas),
    pendingJobs: pickBy(allSentences, PENDING_RE, SEGMENT_LIMITS.pendingJobs),
    nextSteps: pickBy(allSentences, NEXT_STEP_RE, SEGMENT_LIMITS.nextSteps),
    files: filesOf(texts),
    tokens: null,
  }, { mode: 'rules', policy, fromSeq, toSeq, anchor, source });
}

function asStringArray(v) {
  if (!Array.isArray(v)) return [];
  return v.filter((x) => typeof x === 'string').map((x) => x);
}

/** LLM 模式抽取：失败/未就绪一律回落规则，段上 mode='rules' + fallbackReason（永不抛） */
async function extractWithLlm({ turns, fromSeq, toSeq, llmPort, policy, anchor, source, signal }) {
  // extractRules 经 finalizeSegment 固定产出 mode:'rules'，这里只需补 fallbackReason
  const rules = () => extractRules({ turns, fromSeq, toSeq, policy, anchor, source });
  if (!llmPort) {
    const seg = rules();
    seg.fallbackReason = '未提供 llmPort';
    return seg;
  }
  try {
    const ready = typeof llmPort.ready === 'function' ? llmPort.ready() : llmPort.ready;
    if (ready === false) throw new Error('llm 未就绪（ready=false）');
    const user = [
      '把下面会话转录折叠成一个 JSON 对象，字段：summary, facts, decisions, gotchas, pendingJobs, files, nextSteps。',
      '硬性要求：summary ≤180 字、一句话概括这一段在做什么与结论；每个数组最多 4 条、每条 ≤60 字、只写结论不写过程；',
      'files 只收真实出现过的仓库相对路径；不要编造转录里没有的内容；只输出 JSON，不要任何解释。',
      '```',
      compactTranscript(turns),
      '```',
    ].join('\n');
    const res = await llmPort.complete({
      purpose: 'capture', signal,
      system: '你是会话上下文折叠器。严格 JSON 输出，禁止编造。',
      user,
    });
    if (res === null || res === undefined) throw new Error('llm 返回空');
    if (typeof res === 'object' && res.ok === false) {
      throw new Error(`llm 调用失败: ${res.error?.code ?? 'unknown'}`);
    }
    const text = typeof res === 'string' ? res : (res.text ?? res.content ?? '');
    const parsed = extractJson(text);
    if (!parsed) throw new Error('llm 输出无法解析为 JSON');
    const raw = {
      summary: typeof parsed.summary === 'string' ? parsed.summary : '',
      facts: asStringArray(parsed.facts),
      decisions: asStringArray(parsed.decisions),
      gotchas: asStringArray(parsed.gotchas),
      pendingJobs: asStringArray(parsed.pendingJobs),
      files: asStringArray(parsed.files),
      nextSteps: asStringArray(parsed.nextSteps),
      tokens: null,
    };
    if (raw.summary.trim() === '') raw.summary = buildSummary(turns, fromSeq, toSeq);
    return finalizeSegment(raw, { mode: 'llm', policy, fromSeq, toSeq, anchor, source });
  } catch (e) {
    const seg = rules();
    seg.fallbackReason = `llm 回落: ${e?.code ?? e?.message ?? String(e)}`;
    return seg;
  }
}

// plan、锚校验和 expand 共用序号。agy 的 seq = idx+1，可有洞；其余缺省用下标 + 1。
export function turnsWithSeq(turns) {
  const list = Array.isArray(turns) ? turns : [];
  const out = [];
  for (let idx = 0; idx < list.length; idx++) {
    const turn = list[idx];
    const rawSeq = turn && typeof turn === 'object' ? turn.seq : undefined;
    out.push({ turn, seq: Number.isFinite(rawSeq) ? rawSeq : idx + 1 });
  }
  return out;
}

/** 按 turn 数切段，保证每段的半开区间均不与 covered 相交。 */
export function planSegments({ turns, covered = [], maxTurnsPerSegment = 120 } = {}) {
  const list = Array.isArray(turns) ? turns : [];
  const max = Number.isInteger(maxTurnsPerSegment) && maxTurnsPerSegment > 0 ? maxTurnsPerSegment : 120;
  const ranges = (Array.isArray(covered) ? covered : [])
    .filter((r) => Array.isArray(r) && Number.isFinite(r[0]) && Number.isFinite(r[1]) && r[0] < r[1])
    .map((r) => [Number(r[0]), Number(r[1])]);
  const isCovered = (seq) => ranges.some(([from, to]) => seq >= from && seq < to);

  // 1) 过滤 covered + 去重，按 seq 切 run：只有相邻两条之间夹着 covered 区间才断开（#313：agy 的
  //    seq = idx+1，正文步之间夹工具步，序号天然有洞；按「不连续即断」会把每轮对话切成一段）
  const free = [];
  const seen = new Set();
  for (const { turn, seq } of turnsWithSeq(list)) {
    if (isCovered(seq) || seen.has(seq)) continue;
    seen.add(seq);
    free.push({ turn, seq });
  }
  const runs = [];
  let run = [];
  for (const item of free) {
    const prev = run[run.length - 1];
    if (prev && ranges.some(([from, to]) => from < item.seq && to > prev.seq + 1)) {
      runs.push(run);
      run = [];
    }
    run.push(item);
  }
  if (run.length > 0) runs.push(run);

  // 2) 每个 run 按 turn 数切块（不跨 run，保证区间内没有已覆盖的洞）
  const plans = [];
  for (const r of runs) {
    for (let i = 0; i < r.length; i += max) {
      const chunk = r.slice(i, i + max);
      const fromSeq = chunk[0].seq;
      const toSeq = chunk[chunk.length - 1].seq + 1;
      if (fromSeq < toSeq) plans.push({ fromSeq, toSeq, turns: chunk.map((x) => x.turn) });
    }
  }
  return plans;
}

/** rules 同步返回，llm 异步抽取，均由 captureTask 补齐 id 与来源。 */
export function extractSegment({
  turns, fromSeq, toSeq, mode = 'rules', llmPort, policy = defaultPolicy, anchor, source, signal,
} = {}) {
  if (!Number.isInteger(fromSeq) || !Number.isInteger(toSeq) || fromSeq < 0 || fromSeq >= toSeq) {
    throw coded('E_INVALID_ARG', `extractSegment: 需要 0 <= fromSeq < toSeq，收到 [${fromSeq}, ${toSeq})`);
  }
  if (mode === 'llm') {
    return extractWithLlm({ turns, fromSeq, toSeq, llmPort, policy, anchor, source, signal });
  }
  return extractRules({ turns, fromSeq, toSeq, policy, anchor, source });
}

// Claude rewind/compact 后，先写完新段再撤下失效段。单条失败返回清单，下次捕获即使零新段也重试。
async function tombstoneStaleSegments({ memoHome, taskId, staleIds, clock, forgetStaleRecords, checkActive }) {
  const errors = [];
  const removed = [];
  for (const id of Array.isArray(staleIds) ? staleIds : []) {
    try {
      await deleteSegment({ memoHome, taskId, id, reason: 'transcript-rewritten', clock, checkActive });
      removed.push(id);
    } catch (e) {
      errors.push({
        id,
        code: typeof e?.code === 'string' && e.code !== '' ? e.code : 'E_TOMBSTONE_FAILED',
        message: e?.message ?? String(e),
      });
    }
  }
  if (removed.length && forgetStaleRecords) {
    checkActive?.();
    try {
      await forgetStaleRecords({ scope: 'session:' + taskId, segmentIds: removed, checkActive });
    } catch (e) {
      errors.push({ id: removed.join(','), code: e.code ?? 'E_FORGET_STALE', message: e.message });
    }
  }
  return errors;
}

/**
 * 从四宿主按文件或会话 id 捕获未覆盖的区间。返回 created、skipped、segments、staleTombstoneErrors。
 * agy 无正文时附 sourceStats。注入 writeSessionRecord 时另附 materialized 和 materializeErrors。
 */
export async function captureTask({
  memoHome, taskId, cwd, mode = 'rules', llmPort, dryRun = false,
  sessionId, sessionsRoot, policy = defaultPolicy, clock = systemClock, maxTurnsPerSegment,
  sourceKind = 'dsh', codexSessionsRoot, codexFile, claudeProjectsRoot, claudeFile,
  agyConversationsRoot, agyFile, writeSessionRecord, forgetStaleRecords, captureOnClose = false,
  signal, checkActive, allowCreate,
} = {}) {
  for (const [name, v] of [['memoHome', memoHome], ['taskId', taskId], ['cwd', cwd]]) {
    if (typeof v !== 'string' || v === '') throw coded('E_INVALID_ARG', `captureTask: ${name} 必填`);
  }

  // 1) 读转录（失败抛 E_TRANSCRIPT_UNAVAILABLE；此时零写入 = fail-closed）
  const guard = () => {
    if (signal?.aborted) throw coded('E_ABORTED', '捕获已取消');
    checkActive?.();
  };
  guard();
  // 手工 capture 可从空库起步。自动调用方显式禁用创建。
  allowCreate ??= !readUnifiedTaskMeta(memoHome, taskId);
  let tx;
  if (sourceKind === 'codex') {
    const root = rootOr(codexSessionsRoot, path.join(process.env.HOME ?? '', '.codex', 'sessions'));
    tx = readCodexSession({ sessionsRoot: root, file: codexFile, sessionId });
  } else if (sourceKind === 'claude') {
    const root = rootOr(claudeProjectsRoot, path.join(claudeConfigRoot(), 'projects')); // B8：<CLAUDE_CONFIG_DIR ?? ~/.claude>/projects
    tx = readClaudeSession({ projectsRoot: root, file: claudeFile, sessionId, cwd });
  } else if (sourceKind === 'agy') {
    let agyPath = agyFile;
    let agyById = false;
    if (!agyPath && sessionId) {
      agyById = true;
      const root = rootOr(agyConversationsRoot, path.join(process.env.HOME ?? '', '.gemini', 'antigravity-cli', 'conversations'));
      agyPath = findAgyConversationById(root, String(sessionId));
    }
    if (!agyPath) {
      // 只给了 sessionId 而会话库不存在 → 转录不可用（E_TRANSCRIPT_UNAVAILABLE）；
      // 连 sessionId 都没有才是参数缺失（E_INVALID_ARG）。B7 前两者曾误分类。
      throw agyById
        ? coded('E_TRANSCRIPT_UNAVAILABLE', `captureTask: sourceKind=agy 按 sessionId(${String(sessionId)}) 在 agyConversationsRoot 下未找到会话库`)
        : coded('E_INVALID_ARG', 'captureTask: sourceKind=agy 需要 agyFile 或 sessionId（经 agyConversationsRoot 解析）');
    }
    tx = readAgyConversation({ file: agyPath });
  } else {
    const root = rootOr(sessionsRoot, path.join(process.env.HOME ?? '', '.dsh', 'sessions'));
    tx = readDshTranscript({ sessionsRoot: root, cwd, sessionId });
  }

  // 换绑按路径隔离；Claude 改写还需比对代际及首尾 turn 的 uuid。
  const origin = { memoHome, taskId, anchorPath: tx.file };
  if (sourceKind === 'claude') {
    origin.anchorGeneration = tx.generation;
    origin.anchorTurns = turnsWithSeq(tx.turns);
  }
  const staleIds = sourceKind === 'claude' ? staleSegmentIds(origin) : [];
  const plans = planSegments({ turns: tx.turns, covered: coveredSeqs(origin), maxTurnsPerSegment });
  const materialization = typeof writeSessionRecord === 'function'
    ? { materialized: 0, materializeErrors: [] } : null;
  const retire = () => tombstoneStaleSegments({ memoHome, taskId, staleIds, clock, forgetStaleRecords, checkActive: guard });
  const materialize = async segment => {
    const { written, errors } = await materializeSegment({
      segment, taskId, writeSessionRecord, signal, checkActive: guard, policy,
    });
    materialization.materialized += written;
    materialization.materializeErrors.push(...errors);
  };
  if (captureOnClose && materialization && !dryRun) {
    for (const segment of readSegments({ memoHome, taskId }).segments) {
      if (!staleIds.includes(segment.id)) await materialize(segment);
    }
  }
  const segments = [];
  let created = 0;
  for (const plan of plans) {
    guard();
    const anchor = { path: tx.file, fromSeq: plan.fromSeq, toSeq: plan.toSeq };
    if (sourceKind === 'claude') {
      // 段锚带上代际与首、末 turn 的 uuid（turn 没有 uuid 时不加对应键，老转录形态兼容）
      anchor.generation = tx.generation;
      const firstTurn = plan.turns[0];
      const lastTurn = plan.turns[plan.turns.length - 1];
      if (firstTurn && typeof firstTurn.uuid === 'string' && firstTurn.uuid !== '') anchor.fromUuid = firstTurn.uuid;
      if (lastTurn && typeof lastTurn.uuid === 'string' && lastTurn.uuid !== '') anchor.toUuid = lastTurn.uuid;
    }
    const source = sourceKind === 'agy'
      ? {
        kind: 'agy', path: tx.file, sessionId: tx.sessionId, events: tx.events,
        skippedSteps: tx.skippedSteps, badPayloads: tx.badPayloads,
        incompleteSteps: tx.incompleteSteps, unknownTypes: tx.unknownTypes,
      }
      : sourceKind === 'codex' || sourceKind === 'claude'
        ? { kind: sourceKind, path: tx.file, sessionId: tx.sessionId, events: tx.events }
        : { kind: 'dsh', path: tx.file, sessionId: tx.sessionId, frames: tx.frames };
    const extracted = await extractSegment({ ...plan, mode, llmPort, signal, policy, anchor, source });
    const segment = { id: newId(clockMs(clock)), taskId, createdAt: clock.now(), ...extracted, anchor, source };
    if (!dryRun) {
      await appendSegment({ memoHome, taskId, segment, clock, staleSegmentIds: staleIds,
        signal, checkActive: guard, allowCreate });
      created++;
      // appendSegment 已释放账本锁，写门禁失败不能回滚已落盘的段。
      if (materialization) await materialize(segment);
    }
    segments.push(segment);
  }
  const staleTombstoneErrors = !dryRun && staleIds.length ? await retire() : [];
  const result = { created, skipped: plans.length ? 0 : 1, segments, staleTombstoneErrors, ...(staleIds.length ? { staleIds } : {}), ...materialization };
  if (!plans.length && sourceKind === 'agy') {
    const { incompleteSteps = 0, systemSteps = 0, unknownTypes = [], badPayloads = 0 } = tx;
    result.sourceStats = { incompleteSteps, systemSteps, unknownTypes, badPayloads };
  }
  return result;
}
