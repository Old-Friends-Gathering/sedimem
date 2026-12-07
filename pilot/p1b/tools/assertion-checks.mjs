// R4.5 断言框架机判 — docs/design/v2.0/09-extraction-pipeline.md §5「R4.5 断言框架机判」
// 纯函数、无 IO；五条机判均只看确定性格式，不做语义相似度判断。
// 每条 check 对应规格表格一行（表格列：speaker / negated / speechAct=suggest /
// speechAct=complete / speechAct=retract）。

const QUOTE_MARKERS = (s) => typeof s === 'string';

// —— speaker（规格表第 1 行）——
// 转述/引用位置不得标 user（应 quoted）
const QUOTE_CONTEXT = ['用户说', '用户提到', 'user said', 'per the user'];

function checkSpeaker(assertion, evidence) {
  const violations = [];
  const declared = assertion.speaker;
  for (const e of evidence) {
    const role = e.role;
    if (role === 'quoted') continue; // quoted 与任何声明不冲突
    if (declared == null) continue; // 未声明 speaker → 不算错
    if (declared === 'quoted') continue;
    if (declared === 'tool' || declared.startsWith('tool:')) {
      if (role === 'tool') {
        // tool:<name> 时要求 toolName===name；缺 toolName 按 role==='tool' 通过
        if (declared.startsWith('tool:')) {
          const name = declared.slice('tool:'.length);
          if (assertion.toolName != null && assertion.toolName !== name) {
            violations.push({ check: 'speaker', reason: `evidence ${e.eventId}: role=tool 但 assertion.toolName="${assertion.toolName}" 与声明 "${declared}" 不符` });
          }
        }
        continue; // 通过
      }
      if (role != null && role.startsWith('tool:')) {
        if (declared === 'tool' || role === declared) continue;
        violations.push({ check: 'speaker', reason: `evidence ${e.eventId}: role="${role}" 与声明 "${declared}" 不符` });
        continue;
      }
      violations.push({ check: 'speaker', reason: `evidence ${e.eventId}: role="${role}" 不是工具输出，与声明 "${declared}" 不符` });
      continue;
    }
    // 声明为 user/assistant 等：直接比对 role
    if (role !== declared) {
      // 特例：assistant 转述用户发言而声明 user → 应标 quoted
      if (role === 'assistant' && declared === 'user' && QUOTE_CONTEXT.some((m) => (e.quote || '').includes(m))) {
        violations.push({ check: 'speaker', reason: `evidence ${e.eventId}: 引文为转述位置（含「用户说」类标记），应标 quoted 而非 user` });
        continue;
      }
      violations.push({ check: 'speaker', reason: `evidence ${e.eventId}: role="${role}" 与声明 speaker="${declared}" 不符` });
    }
  }
  return violations;
}

// —— negated（规格表第 2 行，negation@v2 / gate r3）——
// 新口径只拦**真正的反转**，不再约束「negated=false 但 claim 自带否定」的标注约定。
// 词表版本随 NEGATION_LEXICON_VERSION 演进；改动判据必须同步升版本。
export const NEGATION_LEXICON_VERSION = 'negation@v2';

// 英文：先掩码非否定搭配，再按词边界匹配；n't 覆盖全部缩略否定。
// 注：no longer 不在排除表里（它是否定）；cannot 保留为显式词项
//（现有回归用例要求 'we cannot reproduce it' 判否定，n't 形态覆盖不到它）。
const EN_NEG_EXCLUDES = [/not only/giu, /not just/giu, /no doubt/giu];
const EN_NEG_RE = /\b(?:not|never|no|none|cannot|neither|nor|nothing|nobody|nowhere|without)\b|[a-z]+n't\b/iu;
// 中文：非否定搭配先整体掩码，再扫单字标记
const ZH_NEG_EXCLUDES = [
  '不仅', '不但', '不光', '不只', '不过', '不管', '无论',
  '没问题', '没错', '没什么', '没关系', '没影响', '没准', '没多久', '未必', '不确定',
  '而不是', '差不多', '未来', '未读',
  '别的', '别人', '区别', '分别', '类别', '特别', '个别', '差别', '级别', '性别',
  '告别', '离别', '判别', '识别', '鉴别', '别名', '别称', '非常',
];
const ZH_NEG_MARKERS = ['不', '未', '没', '别', '无', '非'];
// 词汇化否定：与「未完成 / 并非真实发生」直接等价，claim 与引文两侧同等计入
const NEGATION_CUES = [/\baborted\b/iu, /误报/u, /false alarm/iu, /false positive/iu];

const NEG_MASK = '□';

/**
 * hasNegation(text) -> boolean：文本是否含否定表达（negation@v2 词表口径）。
 * 英文先掩码非否定搭配再按词边界匹配；中文先整体掩码非否定搭配再扫单字标记；
 * 词汇化否定（aborted/误报/false alarm/false positive）同等计入。
 */
export function hasNegation(text) {
  // 先剔除英文里含 not/no 却不表否定的短语，再按词边界判英文标记
  let masked = typeof text === 'string' ? text : '';
  for (const re of EN_NEG_EXCLUDES) masked = masked.replace(re, NEG_MASK);
  if (EN_NEG_RE.test(masked)) return true;
  // 中文：先把「不仅/没问题/没错」类组合词替换成占位符，再扫单字标记
  for (const ex of ZH_NEG_EXCLUDES) masked = masked.split(ex).join(NEG_MASK);
  if (ZH_NEG_MARKERS.some((m) => masked.includes(m))) return true;
  return NEGATION_CUES.some((re) => re.test(masked));
}

// —— 引文否定的作用域（negation@v2）——
// 多分句引文里，逗号/分号后的否定只否定补充分句；只有与 claim 有词面重合的分句才计入。
const CLAUSE_SPLIT_RE = /[,，;；]/u;
const OVERLAP_STOPWORDS = new Set([
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'to', 'of', 'for',
  'in', 'on', 'at', 'by', 'with', 'and', 'or', 'it', 'this', 'that', 'these', 'those',
  'as', 'from', 'not', 'no', 'yes', 'if', 'then', 'than', 'so', 'do', 'does', 'did',
  'has', 'have', 'had', 'will', 'would', 'can', 'could', 'should', 'may', 'might',
  'must', 'about', 'into', 'over', 'under', 'after', 'before', 'until', 'while',
  'when', 'where', 'which', 'who', 'whom', 'whose', 'what', 'how', 'only', 'still',
]);

function overlapTokens(text) {
  const s = typeof text === 'string' ? text.toLowerCase() : '';
  const tokens = new Set();
  for (const w of s.match(/[a-z][a-z0-9_-]{2,}/gu) || []) {
    if (!OVERLAP_STOPWORDS.has(w)) tokens.add(w);
  }
  for (const run of s.match(/[一-鿿]+/gu) || []) {
    const chars = Array.from(run);
    for (let i = 0; i + 1 < chars.length; i += 1) tokens.add(chars[i] + chars[i + 1]);
  }
  return tokens;
}

/**
 * quoteNegation(quote, claim) -> boolean：「引文中与 claim 相关的否定」。
 * 单分句引文 = hasNegation(引文)；多分句时第 1 分句直接计入，
 * 第 2 个起仅当该分句含否定且与 claim 有词面重合（英文词/中文二元组）才计入。
 */
export function quoteNegation(quote, claim) {
  const q = typeof quote === 'string' ? quote : '';
  const clauses = q.split(CLAUSE_SPLIT_RE);
  if (clauses.length <= 1) return hasNegation(q);
  let neg = hasNegation(clauses[0]);
  const claimTokens = overlapTokens(claim);
  for (let i = 1; i < clauses.length && !neg; i += 1) {
    const clause = clauses[i];
    if (!hasNegation(clause)) continue;
    for (const t of overlapTokens(clause)) {
      if (claimTokens.has(t)) { neg = true; break; }
    }
  }
  return neg;
}

/**
 * 否定三判据（negation@v2）：返回违规数组（可为空）。checkAssertion 与 r2-sim 共用此实现（09 §5 单一实现）。
 * 三条判据逐条独立判定：negation-drop / negated-without-evidence / negated-without-text-basis。
 */
export function negationViolations({ negated, claimText, quote, eventId }) {
  const violations = [];
  const claimHasNeg = hasNegation(claimText);
  const q = QUOTE_MARKERS(quote) ? quote : '';
  // 同一证据可同时产生多条违规；每条 reason 以 code 开头
  if (quoteNegation(q, claimText) && !claimHasNeg) {
    violations.push({ check: 'negated', code: 'negation-drop', reason: `negation-drop: evidence ${eventId}: 引文含否定但 claim 无否定表达` });
  }
  if (negated && !hasNegation(q)) {
    violations.push({ check: 'negated', code: 'negated-without-evidence', reason: `negated-without-evidence: evidence ${eventId}: 标记 negated=true 但引文无否定依据` });
  }
  if (negated && !claimHasNeg) {
    violations.push({ check: 'negated', code: 'negated-without-text-basis', reason: `negated-without-text-basis: evidence ${eventId}: 标记 negated=true 但 claim 正文无否定表达` });
  }
  return violations;
}

function checkNegated(assertion, evidence, claimText) {
  const violations = [];
  for (const e of evidence) {
    violations.push(...negationViolations({
      negated: assertion.negated === true,
      claimText,
      quote: e.quote,
      eventId: e.eventId,
    }));
  }
  return violations;
}

// —— speechAct=suggest（规格表第 3 行）——
const SUGGEST_MARKERS = ['建议', '可以', '不妨', 'could', 'should', 'maybe', '建议你'];

function checkSuggest(assertion, status, evidence) {
  if (assertion.speechAct !== 'suggest') return [];
  const violations = [];
  const okStatus = ['suggestion-only', 'conditional'];
  for (const e of evidence) {
    const q = e.quote || '';
    if (SUGGEST_MARKERS.some((m) => q.includes(m)) && !okStatus.includes(status)) {
      violations.push({ check: 'speechAct-suggest', reason: `evidence ${e.eventId}: 引文含建议式表述但 status="${status}" 不是 suggestion-only|conditional` });
    }
  }
  return violations;
}

// —— speechAct=complete（规格表第 4 行，complete@r3）——
// 用户**陈述句**即确认（不再强制「已/完成/确认」字样）；疑问句不算。
// 助手自称完成仅当 status=not-done 通过（06 §1.1.1「仅声称」）。
const QUESTION_RE = /[?？]|吗|呢|是否|了没|了么|没有呢/iu;
// 英文疑问式（无问号也算提问）：助动词位于分句句首（Is it finished / did you complete …）。
// 不能只看「助动词 + 完成类词」共现：陈述句「every warning … is fixed」也会被误判（B7.7 S203）。
const EN_QUESTION_RE = /(?:^\s*|[,，;；]\s*)(?:is|are|did|does|can|could|has|have|was|were|will|would)\b[^.?!]*\b(?:finished|done|complete|completed|fixed|deployed)\b/iu;

/**
 * isQuestion(text) -> boolean：文本是否为疑问句（中文疑问标记/问号，或英文疑问式）。
 * 从 checkComplete 的「用户疑问句不构成完成证据」判断抽出，供其它模块复用。
 */
export function isQuestion(text) {
  return QUESTION_RE.test(text) || EN_QUESTION_RE.test(text);
}

/**
 * 完成式证据判据（complete@r3）：通过返回 null，否则返回 { check: 'speechAct-complete', code, reason }。
 * code ∈ 'user-question' | 'assistant-self-claimed' | 'role-unsupported'。
 * checkAssertion 与 r2-sim 共用此实现（09 §5 单一实现）。
 */
export function completeEvidenceViolation({ role, quote, status, eventId }) {
  const r = role || '';
  const q = quote || '';
  if (r === 'tool' || r.startsWith('tool:')) return null; // 工具输出即通过
  if (r === 'user') {
    if (isQuestion(q)) {
      return { check: 'speechAct-complete', code: 'user-question', reason: `evidence ${eventId}: 用户证据为疑问句，不构成完成证据` };
    }
    return null; // 陈述句通过：用户的直接陈述即确认
  }
  if (r === 'assistant') {
    if (status === 'not-done') return null; // 助手自称完成、无工具证据 → 按 06 §1.1.1 记「仅声称」
    return { check: 'speechAct-complete', code: 'assistant-self-claimed', reason: `evidence ${eventId}: 助手自称完成且无工具证据，status="${status ?? ''}" 不得作为 complete 证据` };
  }
  return { check: 'speechAct-complete', code: 'role-unsupported', reason: `evidence ${eventId}: role="${r}" 既非工具输出，也非用户直接陈述` };
}

function checkComplete(claimObj, assertion, evidence) {
  if (assertion.speechAct !== 'complete') return [];
  const violations = [];
  if (claimObj.type !== 'task-state') {
    violations.push({ check: 'speechAct-complete', reason: `type="${claimObj.type}" 不是 task-state` });
    return violations;
  }
  for (const e of evidence) {
    const v = completeEvidenceViolation({ role: e.role, quote: e.quote, status: claimObj.status, eventId: e.eventId });
    if (v) violations.push(v);
  }
  return violations;
}

// —— speechAct=retract（规格表第 5 行）——
const RETRACT_MARKERS = ['撤回', '作废', '取消', '不对', '说错了', 'ignore that', 'never mind'];

function checkRetract(assertion, status, evidence) {
  if (assertion.speechAct !== 'retract') return [];
  const violations = [];
  for (const e of evidence) {
    const q = e.quote || '';
    if (RETRACT_MARKERS.some((m) => q.includes(m)) && status !== 'retracted') {
      violations.push({ check: 'speechAct-retract', reason: `evidence ${e.eventId}: 引文含撤回式表述但 status="${status}" 不是 retracted` });
    }
  }
  return violations;
}

/**
 * checkAssertion({ claim, assertion, evidence }) → { ok, violations }
 * claim = { claim, type, assertion: {...}, status }，evidence = [{ eventId, quote, role }]
 * 逐条核对所有证据，任一不符 → ok=false。
 */
export function checkAssertion(input) {
  if (input == null || typeof input !== 'object') {
    return { ok: false, violations: [{ check: 'input', reason: '输入缺失或不是对象' }] };
  }
  const claimObj = input.claim;
  if (claimObj == null || typeof claimObj !== 'object') {
    return { ok: false, violations: [{ check: 'input', reason: 'claim 缺失或不是对象' }] };
  }
  const assertion = claimObj.assertion;
  if (assertion == null || typeof assertion !== 'object') {
    return { ok: false, violations: [{ check: 'input', reason: 'claim.assertion 缺失或不是对象' }] };
  }
  const evidence = input.evidence;
  if (!Array.isArray(evidence) || evidence.length === 0) {
    return { ok: false, violations: [{ check: 'input', reason: 'evidence 缺失或为空（至少需要一条证据）' }] };
  }

  const violations = [
    ...checkSpeaker(assertion, evidence),
    ...checkNegated(assertion, evidence, typeof claimObj.claim === 'string' ? claimObj.claim : ''),
    ...checkSuggest(assertion, claimObj.status, evidence),
    ...checkComplete(claimObj, assertion, evidence),
    ...checkRetract(assertion, claimObj.status, evidence),
  ];
  return { ok: violations.length === 0, violations };
}
