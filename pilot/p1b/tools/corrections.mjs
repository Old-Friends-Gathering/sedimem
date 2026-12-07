// 聊天纠正 7 类 matcher（B7.5）——只做归类与目标定位，不写真相层。
// 规格：docs/design/v2.0/09-extraction-pipeline.md §7「纠正 matcher（B7.5 落地）」
// 判定顺序固定：retraction → correction → quote → assistant-claim → tool-failure → cross-scope → disputed → null
// 匹配键：先 scope+subject+predicate；缺 predicate 退化为 scope+about+归一文本并标 matcher='degraded'。

export const CORRECTION_KINDS = Object.freeze([
  'correction',
  'retraction',
  'quote',
  'assistant-claim',
  'cross-scope',
  'tool-failure',
  'disputed',
]);

const RETRACTION_RE = /(先别改|别改|不用改|仍然用|仍用|保持原值|撤销|作废|撤回|ignore that|never mind|revert)/iu;
const CORRECTION_RE = /(说错了|纠正|应为|应该是|改成|改为|而不是|不是.{0,12}而是|correct to|should be|rather than)/iu;
const QUOTE_RE = /(文档(里|中)?说|引用|代码示例|示例里|per the doc|the doc says|quoted from|according to the doc)/iu;
const ASSISTANT_CLAIM_RE = /(我已经|我已|助手|assistant).{0,12}(完成|部署|修好|done|finished)/iu;
const TOOL_FAILURE_RE = /(exit code [1-9]|退出码 [1-9]|执行失败|命令失败|failed with|non-zero exit)/iu;
const DISPUTED_RE = /(不知道哪个对|无法判定|两个来源冲突|互相矛盾|conflicting|cannot determine)/iu;

const DIGITS_RE = /\d+(?:\.\d+)?/gu;
const CROSS_PROJECT_RE = /(另一个项目|其他项目|别的项目|另一个仓库|other project)/iu;

function numbersIn(text) {
  return [...String(text ?? '').match(DIGITS_RE) ?? []];
}

// r3.2（09 §7）：常见两字虚词与纠正标记词不参与目标定位计分——否则「端口已经改好了，应为 9090」会
// 靠「已经」重合命中「超时已经改成 30 秒」这类无关记录；说错/应为等标记词本身也会稀释计分。
const TARGET_STOPWORDS = ['已经', '一直', '可以', '我们', '你们', '他们', '她们', '不是', '就是', '还是', '这个', '那个', '这些', '那些', '没有', '如果', '但是', '所以', '因为', '然后', '现在', '时候', '应该', '改为', '改成', '应为', '说错', '错了', '更正', '一下', '的话', '那么', '其实', '之前', '之后'];

// 目标定位的预处理（09 §7 r3.2）：去空白与句末标点 → 数字整体剔除（不换占位符——
// 80/08 这类数字碎片不得参与匹配）→ 剔除虚词与纠正标记词（以空位替代，避免跨词粘连出偶然公共子串）。
function cleanForTarget(text) {
  let t = String(text ?? '')
    .replace(/\s+/gu, '')
    .replace(/[。；;！!?？,，、]+$/u, '')
    .replace(/\d+(?:\.\d+)?/gu, '');
  for (const w of TARGET_STOPWORDS) t = t.split(w).join(' ');
  return t;
}

// 所有「极大公共子串」的长度之和：长度 ≥2 的公共子串才计入（长度 1 的零星重合计 0 分）；
// 一段匹配右侧不再延续、左侧也不能延长时才是极大段，避免重复累加。
function sumOfMaximalCommonRuns(a, b) {
  let total = 0;
  const prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i += 1) {
    const row = new Array(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j += 1) {
      if (a[i - 1] === b[j - 1]) row[j] = prev[j - 1] + 1;
    }
    for (let j = 1; j <= b.length; j += 1) {
      const v = row[j];
      if (v >= 2 && (i === a.length || j === b.length || a[i] !== b[j])) {
        const leftExtends = i - v - 1 >= 0 && j - v - 1 >= 0 && a[i - v - 1] === b[j - v - 1];
        if (!leftExtends) total += v;
      }
    }
    for (let j = 0; j <= b.length; j += 1) prev[j] = row[j];
  }
  return total;
}

const digitsOf = (x) => [...String(x ?? '').match(/\d+(?:\.\d+)?/gu) ?? []].map(Number);

function subjectOf(record) {
  return record.assertion?.subject ?? record.about ?? null;
}

export const TARGET_MIN_SCORE = 2;

// 单条记录的定位分（09 §7 r3.2）：预处理后两侧「极大公共子串」长度之和（≥2 才计）
// +（记录旧值的数字出现在纠正文本里 → +2，按数值相等比较，9090.0 ≡ 9090）
function targetScore(record, { cleanedText, textDigits }) {
  const overlap = sumOfMaximalCommonRuns(cleanedText, cleanForTarget(record.claim ?? ''));
  const valueHit = record.assertion?.value != null && digitsOf(record.assertion.value).some((n) => textDigits.includes(n));
  return overlap + (valueHit ? 2 : 0);
}

// 在候选池里取唯一最高分（≥ TARGET_MIN_SCORE）；三种结果（r3.3，09 §7）：
// 唯一最高分 → hit；并列最高分（≥2 条且达到阈值）→ tie=true 并带并列记录 id 列表（fail-closed，上层判 hold）；
// 最高分 < 阈值 → 无候选（tie=false）。
function pickBest(records, ctx) {
  const scored = records.map((t) => ({ t, score: targetScore(t, ctx) }));
  const bestScore = scored.reduce((m, { score }) => Math.max(m, score), 0);
  if (bestScore < TARGET_MIN_SCORE) return { hit: null, tie: false, tiedRecordIds: [] };
  const top = scored.filter(({ score }) => score === bestScore);
  if (top.length !== 1) return { hit: null, tie: true, tiedRecordIds: top.map(({ t }) => t.recordId) };
  return { hit: { target: top[0].t, matcher: ctx.matcher }, tie: false, tiedRecordIds: [] };
}

function pickTarget(truth, { text, scope }) {
  const cleanedText = cleanForTarget(text);
  const textDigits = digitsOf(text);
  const sameScope = (truth ?? []).filter((t) => t.scope === scope);

  // 精确：有 predicate 的记录按极大公共子串 + 值数字命中打分
  const exact = pickBest(sameScope.filter((t) => t.assertion?.predicate), { cleanedText, textDigits, matcher: 'exact' });
  if (exact.hit) return { ...exact.hit, tie: false, tiedRecordIds: [] };
  // r3.3：精确路径并列 → 直接 fail-closed，**不得**退化到缺 predicate 池（P17）
  if (exact.tie) return { target: null, matcher: 'exact', tie: true, tiedRecordIds: exact.tiedRecordIds };

  // 退化：缺 predicate 时用同一套计分（r3.2），标 matcher=degraded
  const degraded = pickBest(sameScope.filter((t) => !t.assertion?.predicate), { cleanedText, textDigits, matcher: 'degraded' });
  if (degraded.hit) return { ...degraded.hit, tie: false, tiedRecordIds: [] };
  if (degraded.tie) return { target: null, matcher: 'degraded', tie: true, tiedRecordIds: degraded.tiedRecordIds };
  return { target: null, matcher: 'exact', tie: false, tiedRecordIds: [] };
}

/**
 * matchCorrection({ text, truth, scope, role }) →
 *   { kind, targetRecordId, newValue, matcher, reason, tie, tiedRecordIds }
 * kind ∈ CORRECTION_KINDS ∪ {null}
 * tie（r3.3）：目标定位并列最高分时 true（附 tiedRecordIds）；唯一命中 / 无候选为 false。
 */
// M4：newValue 只在更正标记之后的窗口内取数，并剔除被否定/被对照的值与旧值本身
export const CORRECTION_WINDOW = 40;

/** 找出更正标记的位置（取最靠后一个，接近真实修订表述） */
function markerIndex(t) {
  const re = /改成|改为|应为|应该改为|纠正为|correct(?:ed)?\s+to|should\s+be|change\s+to/giu;
  let idx = -1;
  for (const m of t.matchAll(re)) idx = m.index;
  return idx;
}

/**
 * 在标记窗口内取新值：先排除旧值与「而不是/not」之后的数字。
 * @param {string} t 文本
 * @param {string|null} existingValue 既有值
 * @returns {string|null}
 */
// 注意：该正则用于 .test()，**禁止**加 g/y 标志（lastIndex 残留会让结果随调用次数翻转）
const KEEP_RE = /保持|不变|仍用|继续用|维持|still|keep\s+(?:it\s+)?(?:at|as)/iu;

/**
 * 文本是否声明「既有的这个值保持不变」（示例：「端口保持 8080」「8080 不变」）。
 * @param {string} t 文本
 * @param {string} v 既有值
 * @returns {boolean}
 */
export function isKept(t, v) {
  const s = String(t ?? '');
  const target = String(v ?? '');
  if (!s || !target) return false;
  const idx = s.indexOf(target);
  if (idx < 0) return false;
  const before = s.slice(Math.max(0, idx - 12), idx);
  const after = s.slice(idx + target.length, idx + target.length + 8);
  return KEEP_RE.test(before) || KEEP_RE.test(after);
}

export function pickNewValue(t, existingValue) {
  const idx = markerIndex(t);
  const windowText = idx >= 0 ? t.slice(idx, idx + CORRECTION_WINDOW) : t;
  const negated = new Set();
  const negRe = /而不是|不是|而非|not|instead\s+of/giu;
  for (const m of windowText.matchAll(negRe)) {
    const tail = windowText.slice(m.index + m[0].length, m.index + m[0].length + CORRECTION_WINDOW);
    for (const n of numbersIn(tail)) negated.add(n);
  }
  const inWindow = numbersIn(windowText).filter((n) => n !== existingValue && !negated.has(n));
  if (inWindow.length) return inWindow[0];
  // 窗口内无可用值时退化到全文（仍排除旧值与被否定值）
  const fallback = numbersIn(t).filter((n) => n !== existingValue && !negated.has(n));
  return fallback[0] ?? null;
}

export function matchCorrection({ text, truth = [], scope = null, role = 'user' } = {}) {
  const t = String(text ?? '');
  if (!t.trim()) return { kind: null, targetRecordId: null, newValue: null, matcher: 'exact', tie: false, tiedRecordIds: [], reason: '空文本' };

  const { target, matcher, tie, tiedRecordIds } = pickTarget(truth, { text: t, scope });
  // m3：目标须有足够置信（打分 ≥2），否则视为无目标（避免 supersede 同名错记录）
  const targetRecordId = target?.recordId ?? null;
  const existingValue = target?.assertion?.value != null ? String(target.assertion.value) : null;
  // N3 补：文本声明「保持/不变/仍用 <既有值>」时不得覆盖该记录（无人值守 fail-closed，交人工复核）
  if (existingValue && isKept(t, existingValue)) {
    if (RETRACTION_RE.test(t)) {
      return { kind: 'retraction', targetRecordId, newValue: null, matcher, tie, tiedRecordIds, confidence: 0.9, reason: '撤回式：既有值保持不变' };
    }
    // 非撤回式但显式保持 → 不覆盖、不产候选（交人工复核）
    return { kind: null, targetRecordId: null, newValue: null, matcher: 'exact', tie: false, tiedRecordIds: [], confidence: 0.5, reason: '既有值被显式保持' };
  }
  const newValue = pickNewValue(t, existingValue);

  // m5：确定性置信度（exact 依赖 predicate/值精确命中，degraded 走 text+about 退化）
  const confidence = matcher === 'exact' ? 0.9 : 0.6;
  const base = { targetRecordId, newValue, matcher, confidence, tie, tiedRecordIds };

  // 1) retraction：撤回式且没有可用的新值
  if (RETRACTION_RE.test(t) && newValue === null) {
    return { ...base, kind: 'retraction', reason: '撤回式且无新值' };
  }
  // 1b) cross-scope 守卫（先于类判定）：跨项目表述一律不得覆盖本 scope 记录
  if (CROSS_PROJECT_RE.test(t)) {
    return { ...base, kind: 'cross-scope', newValue: null, reason: '出现跨项目表述' };
  }
  // 2) correction：更正式且新值可解析
  if (CORRECTION_RE.test(t) && newValue !== null) {
    return { ...base, kind: 'correction', reason: '更正式且新值可解析' };
  }
  // 3) quote：引用他人/文档/示例
  if (QUOTE_RE.test(t)) {
    return { ...base, kind: 'quote', newValue: null, reason: '引用位置' };
  }
  // 4) assistant-claim：助手自称完成（角色必须是 assistant）
  if (role === 'assistant' && ASSISTANT_CLAIM_RE.test(t)) {
    return { ...base, kind: 'assistant-claim', newValue: null, reason: '助手自称完成' };
  }
  // 5) tool-failure：工具失败/退出码非 0
  if (TOOL_FAILURE_RE.test(t)) {
    return { ...base, kind: 'tool-failure', newValue: null, reason: '工具执行失败' };
  }
  // 6) disputed：两来源冲突且不可判定
  if (DISPUTED_RE.test(t)) {
    return { ...base, kind: 'disputed', newValue: null, reason: '两来源冲突不可判定' };
  }
  return { ...base, kind: null, reason: '不是纠正' };
}
