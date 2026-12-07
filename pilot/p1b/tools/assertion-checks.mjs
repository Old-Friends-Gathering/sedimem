// R4.5 断言框架机判 — docs/design/v2.0/09-extraction-pipeline.md §5「R4.5 断言框架机判」
// 纯函数、无 IO；五条机判均只看确定性格式，不做语义相似度判断。
// 每条 check 对应规格表格一行（表格列：speaker / negated / speechAct=suggest /
// speechAct=complete / speechAct=retract）。
// r3.1 起词表（正则与常量）唯一实现在 ./lexicons.mjs（叶子模块），本文件只做判定逻辑组合。
// r3.2（独立审核 R2 修订）：疑问判据 v4、negation@v4（排除词收窄 + 对照否定 / 数值更正豁免 +
// 停用词与轻量词干）、转述与计划护栏按小句 / 按句重写、retract 按状态判。
// r3.3（独立对抗审核 R3 修订）：negation@v5——数值更正豁免收紧（claim 不得含被否定的数字）、
// 中文排除词加右边界；疑问判据 v5——wh 头名词闭集 + 语气词尾词 + 间接问句闭集补回；
// 计划护栏按小句与动词完成态重写（hasActivePlan）；建议式词表收窄（SUGGEST_RE）；转述来源补词与英文锚定。

import {
  normalizeApostrophes,
  EN_NEG_EXCLUDES, EN_NEG_RE, ZH_NEG_MARKERS, ZH_UNREAD_NOUN_RE, ZH_MEIZHUN_RE, ZH_WUTOU_RE, ZH_BUGUO_RE,
  ZH_WUSHU_RE, ZH_WUFUWU_RE, ZH_WUZHUANGTAI_RE, ZH_WUXIAN_RE, ZH_WUFENG_RE, ZH_WEILAI_RE, ZH_NEG_EXCLUDES,
  NEGATION_CUES,
  CLAUSE_SPLIT_RE, EN_NEG_WORD_RE, ZH_NEG_CHAR_RE, ZH_CLAUSE_SPLIT_RE,
  OVERLAP_EN_TOKEN_RE, OVERLAP_ZH_RUN_RE, OVERLAP_STOPWORDS,
  ADVERSATIVE_RE, ADVERSATIVE_TRUNC_RE, ZH_ANAPHORIC_RE, EN_ANAPHORIC_RE, EN_ELLIPSIS_WORDS,
  ZH_CONTRAST_FIX_RE, NEG_NUMBER_RE,
  QUESTION_SPLIT_RE, ZH_WH_ANOTA_RE, ZH_WH_START_RE, ZH_WH_EMBEDDED_RE, ZH_QTY_ASK_RE,
  ZH_CLAUSE_EXCLUDE_RE, ZH_END_Q_RE, ZH_ME_END_RE, ZH_BA_EXCEPTION_RE, ZH_BA_END_RE, ZH_MA_ANY_RE, ZH_IMPERATIVE_RE, ZH_ACK_RE,
  EN_SENTENCE_FILLER_RE, EN_AUX_START_RE, EN_AUX_SUBJ_RE, EN_AUX_PRED_RE,
  EN_WH_START_RE, EN_WH_AUX_RE, EN_WH_HEAD_NOUN_RE, EN_AUX_ANYWORD_RE,
  EN_INDIRECT_Q_RE, EN_TAG_Q_RE, EN_IMPERATIVE_Q_RE, EN_TAG_AUX_RE,
  PLAN_WORD_RE, PLAN_STRONG_EN_RE, PLAN_TIMEVERB_RE, PLAN_CONFIRM_RE, PLAN_PAST_RE, PLAN_DONE_RE, PLAN_DONE_EN_RE, PLAN_EXCLUDE_RE,
  RELAY_PARTS, RELAY_NEGATED_RE, SELF_REF_RE, SUGGEST_RE,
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
    // r3.2：声明 speaker=user 但引文本身是转述他人 / 文档 → 应标 quoted。
    // 与 complete 的转述核对共用 isRelayedQuote（09 §5 单一实现，不写两份）；
    // 对任意证据 role 都生效；词汇化的「assistant 转述用户」特例（QUOTE_CONTEXT）保持不变。
    if (declared === 'user' && isRelayedQuote(e.quote ?? '')) {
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

// —— negated（规格表第 2 行，negation@v5 / gate r3.3）——
// 新口径只拦**真正的反转**，不再约束「negated=false 但 claim 自带否定」的标注约定。
// 词汇化否定（aborted / 误报 / 中止 / false alarm / false positive）只作为
// 「negated=true 时引文是否有否定依据」（hasNegationBasis），不参与作用域与 claim 侧判断。
// 词表版本随 NEGATION_LEXICON_VERSION 演进；改动判据必须同步升版本。
export const NEGATION_LEXICON_VERSION = 'negation@v5';

const NEG_MASK = '□';

/**
 * hasNegation(text) -> boolean：文本是否含否定表达（negation@v5 词表口径）。
 * 英文：弯撇号归一 → 掩码非否定搭配 → 词边界匹配；中文：先掩码带边界的搭配
 * （未读+计数名词 / 语气词没准 / 无头+技术名词 / 不过+标点结尾，以及 v5 的
 * 无数非据 / 无服务+技术词 / 无状态+技术词 / 无线+技术词 / 无缝+技术词 / 未来非自）
 * 与非否定组合词，再扫单字标记。
 */
export function hasNegation(text) {
  let masked = normalizeApostrophes(text);
  for (const re of EN_NEG_EXCLUDES) masked = masked.replace(re, NEG_MASK);
  if (EN_NEG_RE.test(masked)) return true;
  masked = masked.replace(ZH_UNREAD_NOUN_RE, NEG_MASK);
  masked = masked.replace(ZH_MEIZHUN_RE, NEG_MASK);
  masked = masked.replace(ZH_WUTOU_RE, NEG_MASK);
  masked = masked.replace(ZH_BUGUO_RE, NEG_MASK);
  masked = masked.replace(ZH_WUSHU_RE, NEG_MASK);
  masked = masked.replace(ZH_WUFUWU_RE, NEG_MASK);
  masked = masked.replace(ZH_WUZHUANGTAI_RE, NEG_MASK);
  masked = masked.replace(ZH_WUXIAN_RE, NEG_MASK);
  masked = masked.replace(ZH_WUFENG_RE, NEG_MASK);
  masked = masked.replace(ZH_WEILAI_RE, NEG_MASK);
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

// —— 引文否定的作用域（negation@v4）——
// 多分句引文里，否定只否定其所在分句；只有「与 claim 有词面重合的独有成分」
// 或「回指 / 对抗性的省略式分句」才计入；不再有「首分句恒计入」。
// r3.2：英文 token 取轻量词干（ship/shipped 同词）、停用词补人称代词与所有格；
// 对照否定（而不是 / 而非）与数值更正句（否定词+数字）有两条作用域豁免；
// 分句切分补句末标点与换行。

/** 轻量词干：去 ing/ed/es/s 后缀、去词尾 e、叠写辅音折叠，最短 3 个字母。 */
function stemEN(w) {
  let s = w;
  const cut = (n) => {
    if (s.length - n >= 3) s = s.slice(0, s.length - n);
  };
  if (s.endsWith('ing')) cut(3);
  else if (s.endsWith('ed')) cut(2);
  else if (s.endsWith('es')) cut(2);
  else if (s.endsWith('s') && !s.endsWith('ss')) cut(1);
  if (s.endsWith('e')) cut(1);
  const last = s[s.length - 1];
  if (s.length >= 4 && last === s[s.length - 2] && !'ls'.includes(last)) cut(1);
  return s;
}

/** tokens(s)：英文取字母开头 token（剔除停用词、取词干）、转小写；中文取每个连续汉字段的二元组。 */
function tokens(s) {
  const str = typeof s === 'string' ? s.toLowerCase() : '';
  const out = new Set();
  for (const w of str.match(OVERLAP_EN_TOKEN_RE) || []) {
    const base = w.toLowerCase();
    if (!OVERLAP_STOPWORDS.has(base)) out.add(stemEN(base));
  }
  for (const run of str.match(OVERLAP_ZH_RUN_RE) || []) {
    const chars = Array.from(run);
    for (let i = 0; i + 1 < chars.length; i += 1) out.add(chars[i] + chars[i + 1]);
  }
  return out;
}

// EN_ELLIPSIS_WORDS 的词干形态（省略式分句判定时与词干后的 token 比对）
const EN_ELLIPSIS_STEMS = new Set([...EN_ELLIPSIS_WORDS].map((w) => stemEN(w)));

/** 数值集合：文本里的全部数字（parseFloat 归一，比较 8080 与 8080.0）。 */
function numbersOf(s) {
  return (normalizeApostrophes(typeof s === 'string' ? s : '').match(/\d+(?:\.\d+)?/g) ?? []).map((n) => parseFloat(n));
}

export function quoteNegation(quote, claim) {
  const q = typeof quote === 'string' ? quote : '';
  const claimTokens = tokens(claim);
  const claimNums = numbersOf(claim);
  const clauses = q.split(CLAUSE_SPLIT_RE);
  for (const c of clauses) {
    if (!hasNegation(c)) continue;
    // 豁免 1（对照否定）：「而不是 / 而非」只否定其后部分。claim 实义词与其后部分有词面重合 →
    // 计入（拒）；否则该处否定不计入（「重试改用指数退避而不是固定间隔」不否定「重试改用指数退避」）。
    const contrast = c.match(ZH_CONTRAST_FIX_RE);
    if (contrast) {
      const after = c.slice(contrast.index + contrast[0].length);
      const overlapsAfter = [...tokens(after)].some((t) => claimTokens.has(t));
      if (!overlapsAfter) continue;
    }
    // 豁免 2（数值更正句，r3.3 收紧 / r3.4 截断 + 计入确定性）：否定词紧跟数字时，取被否定的数字集合 N
    // ——从否定词起到**转折词**（而是/但/but…，与 ADVERSATIVE_RE 同一词表）或小句结束之间的全部数字
    //（「端口范围不是 8000 到 8080」→ N={8000, 8080}；「端口不是8080而是9090」→ N={8080}，r3.3 曾把
    // 转折词之后的新值也算进 N，claim 含新值即被误拒）。
    // claim 至少含一个数字且没有一个属于 N → 该处否定不计入；claim 含 N 中任一数字 → 确定性计入
    //（r3.4 起不再落回通用词面路径——单字主语（「甲不是 1，是 2」）在通用路径会漏，精确反转运气落库）。
    // 已知代价：claim 自述新旧值的更正句（「端口从 8080 改成 9090」）会被拒（claim 含被否定的数字）。
    const numCorr = c.match(NEG_NUMBER_RE);
    if (numCorr) {
      let seg = c.slice(numCorr.index);
      const adv = seg.match(ADVERSATIVE_TRUNC_RE);
      if (adv) seg = seg.slice(0, adv.index);
      const negatedNums = numbersOf(seg);
      if (claimNums.length > 0) {
        if (!claimNums.some((n) => negatedNums.includes(n))) continue;
        return true;
      }
      // claim 无数字时不走数值更正口径，维持通用路径
    }
    // 单分句引文：否定即计入（negation@v3 起口径不变——「他没准时到场」整句就是否定，
    // 不做 (a)/(b) 的独有成分 / 省略式判断）
    if (clauses.length <= 1) return true;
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
    //（英文：own 里每个词都在 EN_ELLIPSIS_WORDS（或其词干形态）中；中文：negFree 去空白后汉字数 ≤ 4）
    const elliptical = /[a-z]/iu.test(negFree)
      ? [...own].every((w) => EN_ELLIPSIS_WORDS.has(w) || EN_ELLIPSIS_STEMS.has(w))
      : (negFree.replace(/\s+/gu, '').match(OVERLAP_ZH_RUN_RE) || []).reduce((n, run) => n + [...run].length, 0) <= 4;
    if ((ADVERSATIVE_RE.test(c) || ZH_ANAPHORIC_RE.test(c.trim()) || EN_ANAPHORIC_RE.test(c)) && elliptical) return true;
  }
  return false;
}

/**
 * 否定三判据（negation@v5）：返回违规数组（可为空）。checkAssertion 与 r2-sim 共用此实现（09 §5 单一实现）。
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

// —— 疑问判据 v4（仅用于 complete 的 user 证据）——
// 问号即疑问；不含问号时按句切句、任一句是问句即整体是问句；中文句内按小句判定，
// 英文剥掉句首填充词后判助动词 / wh / 附加问 / 间接问 / 祈使。

/** 中文小句是否是疑问（v5）：开头疑问词 / 数量疑问形态、结尾语气词（允许尾词）或正反问、祈使式确认 / 查询请求。 */
function isZhQuestionClause(clause, imperExempt = false) {
  const c = clause.trim();
  if (!c) return false;
  // 祈使式确认 / 查询请求不算完成确认（按疑问处理）；「确认」后直接跟冒号或「完毕」除外（陈述，
  // 按句级豁免判断——冒号 / 「完毕」通常已被小句切分断开，在小句里看不到）
  if (!imperExempt) {
    const imper = c.match(ZH_IMPERATIVE_RE);
    if (imper) {
      // 裸「确认 / 核实」紧跟了 / 过 / 完毕 / 收到 / OK / 好 → 陈述式确认（「确认了」「确认完毕」），不是请求
      const bare = !imper[1];
      if (!(bare && (imper[2] === '确认' || imper[2] === '核实') && ZH_ACK_RE.test((imper[3] ?? '').trim()))) return true;
    }
  }
  // 开头排除：无论 / 不管 / 不论 / 哪怕 / 就算 / 即使 / 尽管
  if (!ZH_CLAUSE_EXCLUDE_RE.test(c)) {
    // 「是否……由 / 取决于 / 要看 / 得看」嵌入式不算
    const embedded = ZH_WH_EMBEDDED_RE.test(c);
    if (!embedded && ZH_WH_ANOTA_RE.test(c)) return true; // 正反问 / 是否类（任意位置）
    if (!embedded && ZH_WH_START_RE.test(c)) return true; // 纯 wh 词（小句开头）
    if (!embedded && ZH_QTY_ASK_RE.test(c)) return true; // 还要几天 / 要多久 类
  }
  // 结尾语气词 / 正反问
  if (ZH_END_Q_RE.test(c)) return true; // 吗 / 了没(有) / 没有呢 / 了嘛
  if (ZH_ME_END_RE.test(c)) return true; // 语气词「么」（排除 什么/怎么/这么/那么/多么）
  if (ZH_BA_EXCEPTION_RE.test(c)) return false; // 就这样吧 / 好吧 / 行吧 … 祈使或认可句
  if (ZH_BA_END_RE.test(c)) return true;
  if (ZH_MA_ANY_RE.test(c)) return true; // 「吗」在小句任意位置都算
  return false;
}

/** 单个英文句是否是疑问（v5）：先剥句首填充词，再判间接问 / 祈使 / 附加问 / 句首助动词 / 句首 wh（头名词闭集）。 */
function isEnQuestion(sentence) {
  let t = sentence.trim();
  // 剥掉开头的 and/so/but/or/okay/ok/thanks/hi/hello/quick question:/just checking（可叠多层）
  for (;;) {
    const stripped = t.replace(EN_SENTENCE_FILLER_RE, '');
    if (stripped === t) break;
    t = stripped.trim();
  }
  if (!t) return false;
  if (EN_INDIRECT_Q_RE.test(t)) return true;
  if (EN_IMPERATIVE_Q_RE.test(t)) return true;
  if (EN_TAG_Q_RE.test(t)) return true;
  if (EN_TAG_AUX_RE.test(t)) return true;
  const aux = t.match(EN_AUX_START_RE);
  if (aux) {
    const rest = t.slice(aux[0].length).trim();
    const first = (rest.split(/\s+/)[0] ?? '').toLowerCase();
    // 「is in place」「is all set」先按双词表语判（all 同时是限定词）
    if (/^(?:in place|all set)\b/iu.test(rest)) return false;
    if (EN_AUX_SUBJ_RE.test(first)) return true;
    if (!/\s/.test(rest)) return false; // 助动词后只有一个词就结束
    if (EN_AUX_PRED_RE.test(first)) return false;
    return true; // 其余句首助动词默认按问句处理（宁可拒绝）
  }
  const wh = t.match(EN_WH_START_RE);
  if (wh) {
    // r3.3：wh 后只有「紧跟助动词」或「紧跟头名词 + 助动词」才算问句；其余按陈述
    //（「What matters is that it shipped」「What we did was…」「When we finished…」）。
    // 已知代价：不带问号的主语疑问（「Who broke the build」「what changed in the config」）放行（09 §5 已知局限）。
    const rest = t.slice(wh[0].length).trim();
    const m1 = rest.match(/^\S+/);
    const first = ((m1?.[0] ?? '')).toLowerCase();
    if (EN_WH_AUX_RE.test(first)) return true;
    if (m1 && EN_WH_HEAD_NOUN_RE.test(first)) {
      const rest2 = rest.slice(m1[0].length).trim();
      const second = (rest2.split(/\s+/)[0] ?? '').toLowerCase();
      if (EN_WH_AUX_RE.test(second)) {
        // 主语从句守卫：「How many were shipped is in the report」——头名词+助动词后
        // 还有第二个助动词（主句谓语）→ 陈述
        const rest3 = rest2.slice(rest2.match(/^\S+/)?.[0].length ?? 0).trim();
        if (!EN_AUX_ANYWORD_RE.test(rest3)) return true;
        return false;
      }
    }
    return false;
  }
  return false;
}

/**
 * isQuestion(text) -> boolean：文本是否为疑问句（疑问判据 v5）。
 * 问号即疑问；按句切句、任一句是问句即整体是问句；中文句内按小句判定（开头疑问词 /
 * 数量疑问形态、结尾语气词——语气词后允许一个尾词——或正反问、祈使式确认 / 查询请求）；
 * 英文剥句首填充词后判句首助动词（逗号后不再触发）/ 句首 wh（头名词闭集）/ 附加问 /
 * 间接问句闭集 / 祈使式请求。
 */
export function isQuestion(text) {
  const t = normalizeApostrophes(text ?? '').trim();
  if (!t) return false;
  if (/[?？]/u.test(t)) return true; // 问号即疑问
  for (const sentence of t.split(QUESTION_SPLIT_RE)) {
    const s = sentence.trim();
    if (!s) continue;
    // 句级祈使豁免：「确认：…」「确认完毕…」是陈述（冒号 / 完毕在切小句后会丢，须整句判）
    const imper = s.match(ZH_IMPERATIVE_RE);
    const imperExempt = imper != null && (imper[2].toLowerCase() === '确认' || imper[2].toLowerCase() === 'confirm')
      && (/^\s*[:：]/u.test(imper[3] ?? '') || /^完毕/u.test(imper[3] ?? ''));
    for (const clause of s.split(ZH_CLAUSE_SPLIT_RE)) {
      if (isZhQuestionClause(clause, imperExempt)) return true;
    }
    if (isEnQuestion(s)) return true;
  }
  return false;
}

// —— 转述护栏（user-relayed，r3.2）——
/**
 * isRelayedQuote(quote) -> boolean：引文是否在转述他人 / 文档（r3.2 按小句判定，r3.3 补来源词）。
 * 按 ， , 。 ； ; ！ ？ ! ? 与换行切小句：任一小句只有转述短语即是转述；同一个小句里
 * 既有转述短语又有第一人称自指（我 / 我们 + 说 / 写 / 提）才豁免该小句；转述短语被
 * 不是 / 并非 / 不算 / 而非 / not per / not according to 否定时不计。
 * 中文来源动词补 确认/写道（「测试报告确认迁移已完成」是转述）；英文来源短语锚定小句开头
 * （「I updated the docs to state…」不算）并补 CI/tests/pipeline/build 来源名词。
 * checkSpeaker 与 completeEvidenceViolation 共用此实现，不写两份。
 */
export function isRelayedQuote(quote) {
  const q = normalizeApostrophes(typeof quote === 'string' ? quote : '');
  if (!q) return false;
  for (const raw of q.split(/[,，。；;！？!?\n]/u)) {
    const c = raw.trim();
    if (!c) continue;
    let hit = null;
    for (const re of RELAY_PARTS) {
      const m = re.exec(c);
      if (m) { hit = m; break; }
    }
    if (!hit) continue;
    if (SELF_REF_RE.test(c)) continue; // 同小句自指豁免
    const prefix = c.slice(0, hit.index);
    if (RELAY_NEGATED_RE.test(prefix)) continue; // 被否定的转述
    return true;
  }
  return false;
}

// —— 计划护栏（future-plan-as-complete，r3.3 按小句与动词完成态判定）——
// 计划表述落在哪个小句，就用那个小句判「已发生」，不再按整句判（r3.2 的漏洞：真计划借同句
// 完成标记通过）。三类判定（词表在 lexicons.mjs）：
//   ① PLAN_CONFIRM_RE：「确定/定/安排/排 + 在/为/到 + 时间短语」恒为计划，不受已发生标记抵消；
//   ② PLAN_WORD_RE：恒为计划的词——小句含「已经发生」标记或以「了」结尾时不算；
//   ③ PLAN_TIMEVERB_RE：时间短语 + 动词——只在计划动词自身没有完成态时算（前紧邻完成标记 /
//      后紧邻了过 / 小句含过去时间标记 / 动词后紧跟「的」都不算；隔了一个词就不算）。
// 「已经发生」标记只认完成态的固定搭配与「了」结尾，不认动词原形（be done / ship / 完成都不是）。

/** 计划动词是否有完成态：动词前紧邻 已经/已/提前/如期/按时/顺利/完成，或动词后紧邻 了/过 /「的」。 */
function planVerbDoneAt(clause, verbStart, verbEnd) {
  const before = clause.slice(Math.max(0, verbStart - 2), verbStart);
  if (/(?:已经|已|提前|如期|按时|顺利|完成)$/u.test(before)) return true;
  const after = clause.slice(verbEnd, verbEnd + 1);
  return /^[了过的]/u.test(after);
}

// 时间短语与动词之间出现完成标记也算完成态（「本季度目标已全部完成」——「已全部」在间隔里）；
// 「已经安排在周五上线」的「已经」在时间短语**之前**、不在间隔里，故不抵消（必拒）。
const PLAN_GAP_DONE_RE = /已经|已|提前|如期|按时|顺利|完成/u;

/**
 * hasActivePlan(text) -> boolean：文本是否含计划表述（r3.3 按小句判定）。
 * 每句先掩掉固定短语（按计划 / as scheduled / pending work…），再按 `, ，` 切小句逐个判：
 * ① 确定型恒为计划；② 恒为计划的词在小句无完成标记（PLAN_DONE_RE / PLAN_DONE_EN_RE /
 * 以「了」结尾）时算；③ 时间短语+动词在动词无完成态、小句无过去标记、非定语化时算。
 */
export function hasActivePlan(text) {
  const t = normalizeApostrophes(typeof text === 'string' ? text : '');
  if (!t) return false;
  for (const sent of t.split(/[。！？!?；;…\n]+/u)) {
    if (!sent.trim()) continue;
    const masked = sent.replace(PLAN_EXCLUDE_RE, '□');
    for (const raw of masked.split(/[,，]+/u)) {
      const c = raw.trim();
      if (!c) continue;
      if (PLAN_CONFIRM_RE.test(c)) return true;
      const clauseDone = PLAN_DONE_RE.test(c) || PLAN_DONE_EN_RE.test(c) || /了\s*$/u.test(c);
      if (!clauseDone && PLAN_WORD_RE.test(c)) return true;
      // r3.4（R4 M2）：英文强计划词不被同小句完成态标记抵消（「It is done and will ship tomorrow」是计划）；
      // 过去时间标记小句照旧放行（「Will 昨天把迁移做完了」——Will 是人名，不得按计划处理）。
      // 中文不变（「已决定明天上线」这类同小句残留是已声明局限，见 09 §5）。
      if (!PLAN_PAST_RE.test(c) && PLAN_STRONG_EN_RE.test(c)) return true;
      if (PLAN_PAST_RE.test(c)) continue; // 过去时间标记：时间短语+动词不算计划
      const glob = new RegExp(PLAN_TIMEVERB_RE.source, 'gu');
      for (const m of c.matchAll(glob)) {
        const verb = m[2];
        const verbStart = m.index + m[0].length - verb.length;
        if (PLAN_GAP_DONE_RE.test(m[1])) continue; // 间隔里有完成标记（目标已全部完成）
        if (!planVerbDoneAt(c, verbStart, verbStart + verb.length)) return true;
      }
    }
  }
  return false;
}

/**
 * 完成式证据判据（complete@r3 + r3.2 转述 / 计划护栏）：通过返回 null，
 * 否则返回 { check: 'speechAct-complete', code, reason }。
 * code ∈ 'user-question' | 'user-relayed' | 'future-plan-as-complete' | 'assistant-self-claimed' | 'role-unsupported'。
 * checkAssertion 与 r2-sim 共用此实现（09 §5 单一实现）。
 */
export function completeEvidenceViolation({ role, quote, status, eventId, claimText }) {
  const r = role || '';
  const q = quote || '';
  if (r === 'tool' || r.startsWith('tool:')) return null; // 工具输出即通过
  if (r === 'user') {
    if (isQuestion(q)) {
      return { check: 'speechAct-complete', code: 'user-question', reason: `evidence ${eventId}: 用户证据为疑问句，不构成完成证据` };
    }
    if (isRelayedQuote(q)) {
      return { check: 'speechAct-complete', code: 'user-relayed', reason: `evidence ${eventId}: 转述他人 / 文档的内容不构成用户的直接确认` };
    }
    if (status !== 'not-done' && (hasActivePlan(q) || hasActivePlan(claimText))) {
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
  // r3.2：按状态判（retract-status-mismatch），不依赖引文措辞——
  // 「引文不含撤回式」时旧口径完全不设防，只要 speechAct=retract 且 status≠retracted 即违规。
  if (status !== 'retracted') {
    violations.push({ check: 'speechAct-retract', code: 'retract-status-mismatch', reason: `speechAct=retract 但 status="${status}" 不是 retracted（按状态判，不依赖引文措辞）` });
  }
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
