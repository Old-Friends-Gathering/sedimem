// R4 异议生成器（B7.4）——独立于决策矩阵的「第二遍核对」，只提异议、不当裁判。
// 规格：docs/design/v2.0/09-extraction-pipeline.md §5「R4 异议生成器（B7.4 落地）」
// 纪律：
//   - 不读决策矩阵中间状态，不接收调用方布尔开关（生产入口由管线自己生成）；
//   - 输出 { objection: {kind, resolvable, reason, targetRecordId} | null }；
//   - 判定顺序固定：scope-alias → temporal-drift → quote-value-mismatch → value-conflict。

// 更正式标记（M2：裸「不是」不算，必须是否定式更正「不是…而是/应…」或显式改写词）
const CORRECTION_MARKERS = ['改成', '改为', '应为', '应该是', '纠正', '而应', 'instead', 'correct to', 'should be', 'rather than'];
const NOT_BUT_RE = /不是[^。；;\n]{0,20}(而是|应|改成|改为)/u;

const DIGITS_RE = /\d+(?:\.\d+)?/gu;

const ZH_DIGITS = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const ZH_UNITS = { 十: 10, 百: 100, 千: 1000, 万: 10000 };

/**
 * 中文数字串转阿拉伯数字（支持 三十 / 一百二十 / 八千零八十；不支持小数与「亿」级）。
 * @param {string} zh 中文数字串
 * @returns {number|null} 无法解析返回 null
 */
export function zhToNumber(zh) {
  const s = String(zh ?? '');
  if (!s) return null;
  let total = 0;
  let section = 0;
  let digit = 0;
  let seen = false;
  for (const ch of s) {
    if (ch in ZH_DIGITS) {
      digit = ZH_DIGITS[ch];
      seen = true;
      continue;
    }
    const unit = ZH_UNITS[ch];
    if (unit === undefined) return null;
    seen = true;
    if (unit === 10000) {
      section = (section + digit) * unit;
      total += section;
      section = 0;
      digit = 0;
    } else {
      section += (digit || 1) * unit;
      digit = 0;
    }
  }
  return seen ? total + section + digit : null;
}

// m2：数字归一再比较（v2.0 → 2，30.0 → 30），避免同值不同写法误报
function normalizeNumber(raw) {
  const t = String(raw).replace(/^[vV]/u, '');
  if (/^\d+(?:\.\d+)?$/u.test(t)) return String(Number(t));
  return t;
}

const ZH_NUMBER_RE = /[零〇一二两三四五六七八九十百千万]{1,12}/gu;

export function numbersIn(text) {
  const raw = String(text ?? '');
  const out = new Set();
  for (const m of raw.match(DIGITS_RE) ?? []) out.add(normalizeNumber(m));
  for (const m of raw.match(/[vV]\d+(?:\.\d+)?/gu) ?? []) out.add(normalizeNumber(m));
  // N1：中文数字同样计入（「八千零八十」等价 8080），否则中文引文会误判值缺失
  for (const m of raw.match(ZH_NUMBER_RE) ?? []) {
    const n = zhToNumber(m);
    if (n != null) out.add(String(n));
  }
  return out;
}

function hasCorrectionMarker(text) {
  const t = String(text ?? '').toLowerCase();
  return CORRECTION_MARKERS.some((m) => t.includes(m.toLowerCase())) || NOT_BUT_RE.test(String(text ?? ''));
}

// —— r5（B12-D1，09 §6 行 6）：冲突对象唯一实现（管线行 6 与异议生成器共用）——
// 判定键 = 同 scope、subject 与 predicate 相同（任一侧缺失即不同键，r3.2 口径）；
// 在此之上 r5 收窄为五条全满足才算冲突对象：
//   ① record.status ∉ {retracted, suggestion-only}；conditional 只与同样 conditional 的候选互为冲突对象；
//   ② negated 布尔相同（06 §1.1.4 I2：negated 不同即不同条）；
//   ③ speechAct 相同（同 I2）；
//   ④ 两侧取值都不缺失（null / 全空白 = 缺失，是粒度不同 I3，不是值冲突；空串 '' 是显式空值，06 §1.1.4 I3′）；
//   ⑤ 取值不等。
// 另保留既有行为：被取代（superseded）的记录不是冲突对象。
function sameConflictKey(record, claim) {
  const a = claim?.assertion ?? {};
  const t = record?.assertion ?? {};
  if (!a.subject || !a.predicate || !t.subject || !t.predicate) return false;
  return record?.scope === claim?.scope && t.subject === a.subject && t.predicate === a.predicate;
}

// 取值缺失 = null / undefined / 全空白串。空串 '' 不是缺失而是显式空值（06 §1.1.4 I3′：与 null 不可混同，
// 「超时未设置」对「超时是 30s」是矛盾事实；审核 J M3）。
export function isMissingValue(v) {
  if (v == null) return true;
  return typeof v === 'string' && v !== '' && v.trim() === '';
}

function isConditionalSide(x) {
  return x?.status === 'conditional';
}

/**
 * 判定键相同、但不是冲突对象时的稳定排除代码（09 §6 行 6 r5，供评测归因）。
 * 判定键不同 / 已被取代 / 取值相等 / 确为冲突对象 → null（前三者本无冲突可归因）。
 */
export function conflictExclusion(record, claim) {
  if (!sameConflictKey(record, claim) || record.superseded) return null;
  if (record.status === 'retracted') return 'status-retracted';
  if (record.status === 'suggestion-only') return 'status-suggestion-only';
  if (isConditionalSide(record) !== isConditionalSide(claim)) return 'conditional-mismatch';
  const t = record.assertion ?? {};
  const a = claim.assertion ?? {};
  if (Boolean(t.negated) !== Boolean(a.negated)) return 'negation-differs';
  if ((t.speechAct ?? null) !== (a.speechAct ?? null)) return 'speech-act-differs';
  if (isMissingValue(t.value) || isMissingValue(a.value)) return 'value-missing';
  return null;
}

/**
 * r5 冲突对象判定（唯一实现）：管线 findConflict 与 generateObjection 共用。
 * @param {object} record 真相层记录（至少 scope / status / assertion，可带 superseded）
 * @param {object} claim 候选（至少 scope / status? / assertion）
 * @returns {boolean}
 */
export function isConflictObject(record, claim) {
  if (!sameConflictKey(record, claim) || record?.superseded) return false;
  const t = record.assertion ?? {};
  const a = claim.assertion ?? {};
  if (isMissingValue(t.value) || isMissingValue(a.value) || String(t.value) === String(a.value)) return false;
  return conflictExclusion(record, claim) === null;
}

function findConflict(truth, claim) {
  const a = claim.assertion ?? {};
  if (!a.subject || !a.predicate) return null;
  return (truth ?? []).find((t) => isConflictObject(t, claim)) ?? null;
}

// r5（09 §5 quote-value-mismatch 行）：比较前的确定性归一——只做数字与时刻，不做其它词面。
// ① 点 / 时 / 分 / 秒前面的中文数字归成阿拉伯数字（「凌晨两点到四点」→「凌晨2点到4点」）；
// ② HH:MM 与「H 点 M 分」互化（「02:00-04:00」→「2点-4点」，零分省略）。复用 zhToNumber，不新增词面。
// 只认独立的时刻：前面不能紧跟数字或小数点、后面不能紧跟数字——否则「192.0.2.10:8080」「db-1:8080」这类
// IP:端口 / 标识符会被改写成「1点80分80」，端口数字从引文的数字集合里消失（审核 J M2）。
export function normalizeNumeralsForCompare(text) {
  let t = String(text ?? '');
  t = t.replace(/[零〇一二两三四五六七八九十百千万]{1,6}(?=[点时分秒])/gu, (m) => {
    const n = zhToNumber(m);
    return n == null ? m : String(n);
  });
  t = t.replace(/(?<![\d.])(\d{1,2}):(\d{2})(?!\d)/gu, (m, h, min) => (Number(min) === 0 ? `${Number(h)}点` : `${Number(h)}点${Number(min)}分`));
  return t;
}

/**
 * generateObjection({ claim, truth, sourceScope }) → { objection, ignoredCallerObjection? }
 * claim = { claim, scope, status?, assertion:{subject,predicate,value,assertedValidFrom}, evidence:[{eventId,quote,ts}] }
 * （r5：status 参与冲突对象判定——conditional 只与 conditional 互为冲突对象；truth 记录须带 scope / status / assertion）
 */
export function generateObjection({ claim, truth = [], sourceScope = null, objection = undefined } = {}) {
  const out = { objection: null };
  if (objection !== undefined) out.ignoredCallerObjection = true; // 生产入口不得注入
  if (!claim || typeof claim !== 'object') return out;

  const a = claim.assertion ?? {};
  const evidence = Array.isArray(claim.evidence) ? claim.evidence : [];
  // r5：数字比较前统一做中文数字 / 时刻归一（09 §5 quote-value-mismatch 行；只影响数字集合，不改词面判定）
  const norm = (s) => normalizeNumeralsForCompare(s);
  const texts = [norm(claim.claim ?? ''), ...evidence.map((e) => norm(e.quote ?? ''))];
  const evidenceText = texts.slice(1).join(' ');
  const declaredValueNums = () => numbersIn(norm(String(a.value ?? '')));

  // 1) scope-alias：与来源绑定 scope 不同但主体同名 → 不可消解
  if (sourceScope && claim.scope && claim.scope !== sourceScope) {
    out.objection = {
      kind: 'scope-alias',
      resolvable: false,
      reason: `候选 scope="${claim.scope}" 与来源绑定 scope="${sourceScope}" 不同`,
      targetRecordId: null,
    };
    return out;
  }

  // 2) temporal-drift（r3，09 §5）：只查真矛盾——完成类命题的业务生效起点晚于全部证据时间。
  //    计划/排期类命题（speechAct != complete）合法携带晚于证据时间的 assertedValidFrom，不算漂移；
  //    任一证据 ts 不可解析 → 无法判定，不生成。
  const fromMs = Date.parse(a.assertedValidFrom ?? '');
  const tsMsList = evidence.map((e) => Date.parse(e.ts ?? ''));
  if (
    a.speechAct === 'complete' &&
    Number.isFinite(fromMs) &&
    evidence.length > 0 &&
    tsMsList.every((ms) => Number.isFinite(ms)) &&
    tsMsList.every((ms) => ms < fromMs)
  ) {
    out.objection = {
      kind: 'temporal-drift',
      resolvable: false,
      reason: '完成类命题的业务生效起点晚于全部证据时间',
      targetRecordId: null,
    };
    return out;
  }

  // 3) quote-value-mismatch：引文字面值不含 assertion.value → 需要更正信息才能消解
  if (evidenceText && a.value != null && String(a.value).trim() !== '') {
    const quoted = numbersIn(evidenceText);
    const declared = declaredValueNums();
    const missing = [...declared].filter((n) => !quoted.has(n));
    if (quoted.size > 0 && missing.length > 0) {
      // N7：与 value-conflict 统一——有更正标记且全部声明数字在文本中出现（不再要求「全部缺失」）
      const mentioned = numbersIn(texts.join(' '));
      const resolvable = hasCorrectionMarker(texts.join(' ')) && declared.size > 0 && [...declared].every((n) => mentioned.has(n));
      out.objection = {
        kind: 'quote-value-mismatch',
        resolvable,
        reason: `引文数值 ${[...quoted].join(',')} 不含声明值 ${a.value}`,
        targetRecordId: null,
      };
      return out;
    }
  }

  // 4) value-conflict：真相层同 scope+subject+predicate 但值不同（r5：仅限 §6 行 6 定义的冲突对象）
  const conflict = findConflict(truth, claim);
  if (conflict) {
    const declared = [...declaredValueNums()];
    const mentioned = numbersIn(texts.join(' '));
    // M2：可消解要求（a）显式更正标记（b）全部声明数字都在文本出现（不是只中第一个）
    const resolvable = hasCorrectionMarker(texts.join(' ')) && declared.length > 0 && declared.every((n) => mentioned.has(n));
    out.objection = {
      kind: 'value-conflict',
      resolvable,
      reason: `既有记录 ${conflict.recordId} 的值为 ${conflict.assertion?.value}，候选为 ${a.value}`,
      targetRecordId: conflict.recordId ?? null,
    };
    return out;
  }

  return out;
}
