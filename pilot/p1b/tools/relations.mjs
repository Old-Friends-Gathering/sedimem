// relations.mjs —— supersedes 关系校验与新值证据绑定（管线层纯函数）
// 规格：docs/design/v2.0/09-extraction-pipeline.md §6 行 6（r3.2）、§8（提交/写前复核）
// 单一实现：ingest 的入参校验、decide 的追加关系、（经同一判据推导的）commit 锁内复查共用本模块。
import { numbersIn, normalizeNumeralsForCompare } from './objection.mjs';

/**
 * 校验一条候选自带 / 待追加的 supersedes 关系（r3.2，09 §6 行 6）。
 * 判定顺序固定：kind → target → ambiguous → 存在性 → scope → subject/predicate → 已取代。
 * @param {object} rel 候选给出的关系对象（抽取器输出，不可信；非对象也安全）
 * @param {object} meta 候选 meta（至少含 scope / assertion）
 * @param {Array<{recordId, scope, assertion, superseded}>} truth 当前真相层
 * @param {{pipelineGenerated?: boolean}} [opts] pipelineGenerated=true 表示这条关系是管线自己生成的
 *   （聊天纠正：目标由 matcher 在未被取代的记录里选定，新候选的断言又继承自目标）——第 6 条
 *   「两侧都必须有 subject+predicate」不适用；其余各条照常。抽取器给的 relations 不得带这个标记。
 * @returns {{ok: true, targetRecordId: string} | {ok: false, dropped: {kind, target, reason}}}
 */
export function validateRelation(rel, meta, truth = [], { pipelineGenerated = false } = {}) {
  const kind = rel?.kind ?? null;
  const target = rel?.targetRecordId ?? rel?.target ?? null;
  const drop = (reason) => ({ ok: false, dropped: { kind, target, reason } });
  if (kind !== 'supersedes') return drop('kind-unsupported');
  const hasId = Boolean(rel.targetRecordId);
  const hasTarget = Boolean(rel.target);
  if (!hasId && !hasTarget) return drop('no-target');
  if (hasId && hasTarget && rel.targetRecordId !== rel.target) return drop('ambiguous-target');
  const targetRecordId = hasId ? rel.targetRecordId : rel.target;
  const t = truth.find((x) => x.recordId === targetRecordId);
  if (!t) return drop('target-not-found');
  if (t.scope !== meta.scope) return drop('cross-scope-target');
  // 两侧都必须有 subject+predicate：缺失时 `undefined===undefined` 恒真，
  // 会让无关记录被顶掉（01 现行 schema / 语料 gold 的断言恰好缺这两个字段，r3.2 补的就是这一条）
  const a = meta.assertion ?? {};
  const ta = t.assertion ?? {};
  if (!pipelineGenerated) {
    if (!a.subject || !a.predicate || !ta.subject || !ta.predicate) return drop('subject-predicate-missing');
    if (a.subject !== ta.subject || a.predicate !== ta.predicate) return drop('subject-predicate-mismatch');
  }
  if (t.superseded) return drop('target-already-superseded');
  return { ok: true, targetRecordId };
}

// A6：更正 / 修订的新值必须有证据绑定（09 §7 M3 口径扩到抽取路径）。
// 数值用数值集合精确比较（新值的每个数都必须出现在某条引文里）；非数值非空值用忽略大小写的子串；空值视为未绑定。
// 数字与时刻先做与 R4 同一把归一（审核 J 次要项）：否则「02:00-04:00」对引文「凌晨两点到四点」在异议层认相等、在绑定层判未绑定。
export function newValueBound(value, quotes) {
  const v = normalizeNumeralsForCompare(String(value ?? '').trim());
  if (!v) return false;
  const nums = numbersIn(v);
  const list = (Array.isArray(quotes) ? quotes : []).map((q) => normalizeNumeralsForCompare(String(q ?? '')));
  if (nums.size > 0) {
    return list.some((q) => {
      const qn = numbersIn(q);
      return [...nums].every((n) => qn.has(n));
    });
  }
  const lower = v.toLowerCase();
  return list.some((q) => q.toLowerCase().includes(lower));
}
