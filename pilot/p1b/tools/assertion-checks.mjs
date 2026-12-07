// R4.5 断言框架机判 — docs/design/v2.0/09-extraction-pipeline.md §5「R4.5 断言框架机判」
// 纯函数、无 IO；五条机判均只看确定性格式，不做语义相似度判断。
// 每条 check 对应规格表格一行（表格列：speaker / negated / speechAct=suggest /
// speechAct=complete / speechAct=retract）。
// r3.1 起词表（正则与常量）唯一实现在 ./lexicons.mjs（叶子模块），本文件只做判定逻辑组合。

import {
  normalizeApostrophes,
  EN_NEG_EXCLUDES, EN_NEG_RE, ZH_NEG_MARKERS, ZH_UNREAD_NOUN_RE, ZH_MEIZHUN_RE, ZH_NEG_EXCLUDES,
  NEGATION_CUES,
  CLAUSE_SPLIT_RE, EN_NEG_WORD_RE, ZH_NEG_CHAR_RE,
  OVERLAP_EN_TOKEN_RE, OVERLAP_ZH_RUN_RE, OVERLAP_STOPWORDS,
  ADVERSATIVE_RE, ZH_ANAPHORIC_RE, EN_ANAPHORIC_RE, EN_ELLIPSIS_WORDS,
  ZH_WH_RE, ZH_FINAL_PARTICLE_RE, ZH_ANOTA_RE,
  EN_AUX_Q_RE, EN_WH_Q_RE, EN_INDIRECT_Q_RE, EN_TAG_Q_RE, EN_STATE_RIGHT_RE, EN_TAG_AUX_RE,
  PLAN_RE, RELAY_RE, SELF_REF_RE, SUGGEST_RE,
} from './lexicons.mjs';

const QUOTE_MARKERS = (s) => typeof s === 'string';

// —— speaker（规格表第 1 行）——
// 转述/引用位置不得标 user（应 quoted）
const QUOTE_CONTEXT = ['用户说', '用户提到', 'user said', 'per the user'];

function checkSpeaker(assertion, evidence) {
  const violations = [];
  const declared = assertion.speaker;
  for (const e of evidence) {
    const role = e.role;
    if (declared == null) continue; // 未声明 speaker → 不算错
    if (declared === 'quoted') continue;
    // r3.1 扩展：声明 speaker=user 但引文本身是转述他人 / 文档 → 应标 quoted。
    // 对任意证据 role 都生效；词汇化的「assistant 转述用户」特例（QUOTE_CONTEXT）保持不变。
    if (declared === 'user' && RELAY_RE.test(normalizeApostrophes(e.quote ?? '')) && !SELF_REF_RE.test(e.quote ?? '')) {
      violations.push({ check: 'speaker', code: 'user-relayed', reason: `evidence ${e.eventId}: 转述他人 / 文档的内容应标 quoted 而非 user` });
      continue;
    }
    if (role === 'quoted') continue; // quoted 与任何声明不冲突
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

// —— negated（规格表第 2 行，negation@v3 / gate r3.1）——
// 新口径只拦**真正的反转**，不再约束「negated=false 但 claim 自带否定」的标注约定。
// 词汇化否定（aborted / 误报 / 中止 / false alarm / false positive）只作为
// 「negated=true 时引文是否有否定依据」（hasNegationBasis），不参与作用域与 claim 侧判断。
// 词表版本随 NEGATION_LEXICON_VERSION 演进；改动判据必须同步升版本。
export const NEGATION_LEXICON_VERSION = 'negation@v3';

const NEG_MASK = '□';

/**
 * hasNegation(text) -> boolean：文本是否含否定表达（negation@v3 词表口径）。
 * 英文：弯撇号归一 → 掩码非否定搭配 → 词边界匹配；中文：先掩码带边界的搭配
 * （未读+名词 / 没准非「没准备」）与非否定组合词，再扫单字标记。
 */
export function hasNegation(text) {
  let masked = normalizeApostrophes(text);
  for (const re of EN_NEG_EXCLUDES) masked = masked.replace(re, NEG_MASK);
  if (EN_NEG_RE.test(masked)) return true;
  masked = masked.replace(ZH_UNREAD_NOUN_RE, NEG_MASK);
  masked = masked.replace(ZH_MEIZHUN_RE, NEG_MASK);
  for (const ex of ZH_NEG_EXCLUDES) masked = masked.split(ex).join(NEG_MASK);
  return ZH_NEG_MARKERS.some((m) => masked.includes(m));
}

/**
 * hasNegationBasis(text) -> boolean：negated=true 时引文是否有否定依据。
 * = hasNegation(text) 或词汇化否定（NEGATION_CUES）。词汇化否定只在这里出现。
 */
export function hasNegationBasis(text) {
  return hasNegation(text) || NEGATION_CUES.some((re) => re.test(normalizeApostrophes(text)));
}

// —— 引文否定的作用域（negation@v3）——
// 多分句引文里，否定只否定其所在分句；只有「与 claim 有词面重合的独有成分」
// 或「回指 / 对抗性的省略式分句」才计入；不再有「首分句恒计入」。

/** tokens(s)：英文取字母开头 token（剔除停用词）、转小写；中文取每个连续汉字段的二元组。 */
function tokens(s) {
  const str = typeof s === 'string' ? s.toLowerCase() : '';
  const out = new Set();
  for (const w of str.match(OVERLAP_EN_TOKEN_RE) || []) {
    if (!OVERLAP_STOPWORDS.has(w)) out.add(w);
  }
  for (const run of str.match(OVERLAP_ZH_RUN_RE) || []) {
    const chars = Array.from(run);
    for (let i = 0; i + 1 < chars.length; i += 1) out.add(chars[i] + chars[i + 1]);
  }
  return out;
}

export function quoteNegation(quote, claim) {
  const q = typeof quote === 'string' ? quote : '';
  const clauses = q.split(CLAUSE_SPLIT_RE);
  if (clauses.length <= 1) return hasNegation(q);
  const claimTokens = tokens(claim);
  for (const c of clauses) {
    if (!hasNegation(c)) continue;
    const negFree = c.replace(EN_NEG_WORD_RE, ' ').replace(ZH_NEG_CHAR_RE, ' ');
    const own = tokens(negFree);
    const others = new Set();
    for (const oc of clauses) {
      if (oc === c) continue;
      for (const t of tokens(oc)) others.add(t);
    }
    const distinctive = [...own].filter((t) => !others.has(t));
    // 命中条件 a：独有成分与 claim 有词面重合
    if (distinctive.some((t) => claimTokens.has(t))) return true;
    // 命中条件 b：对抗性 / 回指否定，且该分句是省略式
    //（英文：own 里每个词都在 EN_ELLIPSIS_WORDS 中；中文：negFree 去空白后汉字数 ≤ 4）
    const elliptical = /[a-z]/iu.test(negFree)
      ? [...own].every((w) => EN_ELLIPSIS_WORDS.has(w))
      : (negFree.replace(/\s+/gu, '').match(OVERLAP_ZH_RUN_RE) || []).reduce((n, run) => n + [...run].length, 0) <= 4;
    if ((ADVERSATIVE_RE.test(c) || ZH_ANAPHORIC_RE.test(c.trim()) || EN_ANAPHORIC_RE.test(c)) && elliptical) return true;
  }
  return false;
}

/**
 * 否定三判据（negation@v3）：返回违规数组（可为空）。checkAssertion 与 r2-sim 共用此实现（09 §5 单一实现）。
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
  if (negated === true && !hasNegationBasis(q)) {
    violations.push({ check: 'negated', code: 'negated-without-evidence', reason: `negated-without-evidence: evidence ${eventId}: 标记 negated=true 但引文无否定依据` });
  }
  if (negated === true && !claimHasNeg) {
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

// —— 建议变批准（r3.1 新增）：引文是建议式表述，speechAct 却记成 decide / agree / complete ——
const PROMOTABLE_ACTS = ['decide', 'agree', 'complete'];

function checkSuggestionPromoted(assertion, evidence) {
  const act = assertion.speechAct;
  if (!PROMOTABLE_ACTS.includes(act)) return [];
  const violations = [];
  for (const e of evidence) {
    if (SUGGEST_RE.test(e.quote || '')) {
      violations.push({ check: 'speechAct-suggest', code: 'suggestion-promoted', reason: `evidence ${e.eventId}: 引文含建议式表述，但 speechAct=${act} 把建议记成了决定 / 确认 / 完成` });
    }
  }
  return violations;
}

/**
 * isQuestion(text) -> boolean：文本是否为疑问句（疑问判据 v3）。
 * 中文：疑问词 / 句末语气词（吗么吧）/ 了没类；英文：分句句首助动词 / wh 词 /
 * 间接疑问 / 附加问句。「呢」不再单独算疑问。
 */
export function isQuestion(text) {
  const t = normalizeApostrophes(text).trim();
  if (!t) return false;
  return ZH_WH_RE.test(t) || ZH_FINAL_PARTICLE_RE.test(t) || ZH_ANOTA_RE.test(t)
    || EN_AUX_Q_RE.test(t) || EN_WH_Q_RE.test(t) || EN_INDIRECT_Q_RE.test(t)
    || EN_TAG_Q_RE.test(t) || EN_STATE_RIGHT_RE.test(t) || EN_TAG_AUX_RE.test(t);
}

/**
 * 完成式证据判据（complete@r3 + r3.1 转述 / 计划护栏）：通过返回 null，
 * 否则返回 { check: 'speechAct-complete', code, reason }。
 * code ∈ 'user-question' | 'user-relayed' | 'future-plan-as-complete' | 'assistant-self-claimed' | 'role-unsupported'。
 * checkAssertion 与 r2-sim 共用此实现（09 §5 单一实现）。
 */
export function completeEvidenceViolation({ role, quote, status, eventId, claimText }) {
  const r = role || '';
  const q = quote || '';
  const normQuote = normalizeApostrophes(q);
  const normClaim = normalizeApostrophes(typeof claimText === 'string' ? claimText : '');
  if (r === 'tool' || r.startsWith('tool:')) return null; // 工具输出即通过
  if (r === 'user') {
    if (isQuestion(q)) {
      return { check: 'speechAct-complete', code: 'user-question', reason: `evidence ${eventId}: 用户证据为疑问句，不构成完成证据` };
    }
    if (RELAY_RE.test(normQuote) && !SELF_REF_RE.test(q)) {
      return { check: 'speechAct-complete', code: 'user-relayed', reason: `evidence ${eventId}: 转述他人 / 文档的内容不构成用户的直接确认` };
    }
    if (status !== 'not-done' && (PLAN_RE.test(normQuote) || PLAN_RE.test(normClaim))) {
      return { check: 'speechAct-complete', code: 'future-plan-as-complete', reason: `evidence ${eventId}: 计划 / 排期表述被标成已完成，不得作为 complete 证据` };
    }
    return null; // 用户陈述句通过：用户的直接陈述即确认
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
    const v = completeEvidenceViolation({
      role: e.role,
      quote: e.quote,
      status: claimObj.status,
      eventId: e.eventId,
      claimText: typeof claimObj.claim === 'string' ? claimObj.claim : '',
    });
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
  const claimText = typeof claimObj.claim === 'string' ? claimObj.claim : '';

  const violations = [
    ...checkSpeaker(assertion, evidence),
    ...checkNegated(assertion, evidence, claimText),
    ...checkSuggest(assertion, claimObj.status, evidence),
    ...checkSuggestionPromoted(assertion, evidence),
    ...checkComplete(claimObj, assertion, evidence),
    ...checkRetract(assertion, claimObj.status, evidence),
  ];
  return { ok: violations.length === 0, violations };
}
