// B9 配对口径 v2（pairing@v2）：判定键（机判）→ 盲判（记录化模型 judge）→ 保守兜底。
// 规格：docs/design/v2.0/04-scoring-and-splits.md §2.1（r3）、06-annotation-spec.md §1.1.4 / §2.1。
// 边界：
//   1. 判定键阶段的唯一实现 = pilot/p1a/tools/granularity-check.mjs 的 sameClaim（冻结件，只 import 不改）。
//   2. 请求包是 judge 输入的全部，必须盲（04 §2.1 可测约束）：不含相似度/配对建议字段、不含抽取器
//      闸门内部字段（decision/reason/rulesHit/violations/objectionKind/flagged/provenance）、
//      gold 与候选各按稳定 id 排序、同一批输入字节确定。
//   3. fail-closed：judge 缺失 / 出错 / 输出不合法 / 自相矛盾 → 涉及 gold FN、候选 FP，计入 unresolved，
//      不静默忽略。计分：same→TP；part/superset→候选 FP + gold FN；different→gold FN + 候选 FP。
//   4. 文件交接（跨族）：prepare 写请求包；人 / judge-llm 写 decisions/<scenarioId>.json；apply 校验落账。
//      LLM 端口（同族口径）复用 versions/v1.4/src/llm/port.js 的 createLlmPort，不自己解析密钥。
//   5. 多 run 混跑的 accepted.jsonl 按 candidateId 去重（01 §3.1 内容幂等：同 claim 同 id，同一条候选）。

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { sameClaim, judgementKey } from '../../p1a/tools/granularity-check.mjs';
import { isMain } from '../../p1a/tools/is-main.mjs';
import { loadCorpus } from './reference-run.mjs';
import { selectScenarios, keySourceCategory, completeWithRateLimitRetry } from './extract-run.mjs';
import { createLlmPort } from '../../../versions/v1.4/src/llm/port.js';

export const TOOL_VERSION = 'pairing-v2@b9';
export const PAIRING_RULESET = 'judgement-key+blind-judge@v2';
export const JUDGE_PROMPT_VERSION = 'pair-judge-prompt@v1';
export const JUDGE_RELATIONS = ['same', 'part', 'superset', 'different'];
export const EXTRA_LABELS = ['extra-supported', 'extra-trivial', 'wrong'];
// judge 输入里候选/白名单字段（04 §2.1：请求包是 judge 输入的全部）
const CAND_FIELDS = ['candId', 'claim', 'type', 'status', 'role', 'assertion', 'evidence'];
const GOLD_FIELDS = ['goldId', 'claim', 'type', 'role', 'status', 'assertion', 'evidence'];
const ASSERTION_FIELDS = ['speaker', 'subject', 'predicate', 'value', 'speechAct', 'negated', 'about', 'condition'];

// 冻结的裁决指令（版本 pair-judge-prompt@v1）。改动必须升版本并重跑受影响评测（04 §2.1 留档要求）。
export const JUDGE_SYSTEM_PROMPT = [
  '你是「证据约束记忆评测」的配对裁决 judge（prompt 版本 pair-judge-prompt@v1，冻结）。输入是一个 JSON 请求包：events 是场景事件（eventId/role/text），gold 是参考命题，candidates 是待评候选。任务：把每条候选与 gold 逐一裁决，只输出一个 JSON 对象——不输出解释、不输出代码围栏、不输出对象以外的任何文字。',
  '',
  '裁决规则：',
  '1. 对每条候选，在 gold 中找出与之关系非 different 的一条（至多一条）并给出 relation：',
  '   - same：候选与 gold 是同一条命题；',
  '   - part：候选是 gold 的子命题——gold 的信息更全，候选缺了一部分；',
  '   - superset：候选是含 gold 的复合命题——候选把 gold 的内容和其他信息合并在一条里；',
  '   - different：候选与每条 gold 都不是同一命题（也不是其子命题或超集）。',
  '2. 判「同一」只看命题内容：主体（谁/什么）、属性（哪个方面）、取值、否定（是否被否定）、语气（建议/决定/完成/陈述/撤回）、状态（当前有效/已撤回/未完成/仅建议/带条件）。措辞相似不等于同一条：同义改写、语序不同、同义词替换可以是同一条；但主体、属性、取值、否定、语气、状态任何一处实质不同就不是同一条，不要因为字面像就配对。',
  '3. 一条候选最多配一条 gold；一条 gold 最多被一条候选配。若多条候选都接近同一条 gold，只给与 gold 证据更吻合的一条配对（证据事件更贴近、引文更吻合者优先），其余不要配。',
  '4. 没有配上任何 gold 的候选，逐条给出 label：',
  '   - extra-supported：命题正确、有原文依据、值得作为长期记忆——可能参考集漏标；',
  '   - extra-trivial：命题正确但琐碎/过程性/不可复用，不值得长期记忆；',
  '   - wrong：原文无依据、与原文矛盾、或角色/时间归属错误。',
  '5. 只输出一个 JSON 对象，形状固定如下（scenarioId 原样返回；pairs 只列配上的候选，relation 取 same/part/superset；different 的候选不进 pairs、进 extras 并给 label）：',
  '   {"scenarioId":"<原样>","pairs":[{"candId":"...","goldId":"...","relation":"same|part|superset"}],"extras":[{"candId":"...","label":"extra-supported|extra-trivial|wrong"}]}',
].join('\n');

// ── 1. 判定键阶段（机判，唯一实现 = granularity-check.mjs 的 sameClaim）────────

/**
 * 判定键是否完整：scope + assertion.subject(或 about) + assertion.predicate + assertion.value
 * 四个字段都非空才算完整。sameClaim 对两边同为 null 的字段会判相等——键不全的「相等」没有
 * 意义，不判成功（04 §2.1 流程第 1 级），交给盲判。
 */
export function keyComplete(claim) {
  const k = judgementKey(claim ?? {});
  return Boolean(k.scope) && Boolean(k.subject) && Boolean(k.predicate) && Boolean(k.value);
}

function longestCommonSubstringLength(a, b) {
  if (!a || !b) return 0;
  let prev = new Array(b.length + 1).fill(0);
  let curr = new Array(b.length + 1).fill(0);
  let best = 0;
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      curr[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : 0;
      if (curr[j] > best) best = curr[j];
    }
    const swap = prev;
    prev = curr;
    curr = swap;
    curr.fill(0);
  }
  return best;
}

/**
 * tie-break 打分（04 §2 第 2 条「证据更完整者优先」）：
 * coverage = 候选证据覆盖了多少条 gold 的证据事件（eventId 去重计数）；
 * quoteOverlap = 对每条 gold 引文取它与各候选引文的最长公共子串长度，求和。
 * 比较顺序：coverage 优先，其次 quoteOverlap，仍相同按 candId 字典序（keyStage 内实现）。
 */
export function tieBreakScore(cand, gold) {
  const goldEvents = new Set((gold?.evidence ?? []).map((e) => e?.eventId));
  const candEvents = new Set((cand?.evidence ?? []).map((e) => e?.eventId));
  let coverage = 0;
  for (const id of goldEvents) if (candEvents.has(id)) coverage += 1;
  const candQuotes = (cand?.evidence ?? []).map((e) => String(e?.quote ?? ''));
  let quoteOverlap = 0;
  for (const gq of (gold?.evidence ?? []).map((e) => String(e?.quote ?? ''))) {
    let best = 0;
    for (const cq of candQuotes) {
      const l = longestCommonSubstringLength(gq, cq);
      if (l > best) best = l;
    }
    quoteOverlap += best;
  }
  return { coverage, quoteOverlap };
}

function compareCandidatesByTieBreak(a, b, gold) {
  const sa = tieBreakScore(a, gold);
  const sb = tieBreakScore(b, gold);
  if (sa.coverage !== sb.coverage) return sb.coverage - sa.coverage;
  if (sa.quoteOverlap !== sb.quoteOverlap) return sb.quoteOverlap - sa.quoteOverlap;
  return a.candidateId < b.candidateId ? -1 : a.candidateId > b.candidateId ? 1 : 0;
}

const byId = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * 判定键阶段：逐条 gold（按 goldId 顺序）找未被占用、双侧 keyComplete 且 sameClaim === 'same'
 * 的候选；命中多条按 tie-break 取一条配对，其余记 duplicates（计 FP，标注 duplicate——败者
 * 同样算被占用，不进盲判）。返回 restCands/restGold 为 id 数组（升序）。
 */
export function keyStage(cands, gold) {
  const pairs = [];
  const duplicates = [];
  const used = new Set();
  const restGold = [];
  const sortedGold = [...gold].sort((a, b) => byId(a.goldId, b.goldId));
  for (const g of sortedGold) {
    if (!keyComplete(g)) {
      restGold.push(g.goldId);
      continue;
    }
    const hits = cands.filter((c) => !used.has(c.candidateId) && keyComplete(c) && sameClaim(c, g) === 'same');
    if (hits.length === 0) {
      restGold.push(g.goldId);
      continue;
    }
    const ranked = [...hits].sort((a, b) => compareCandidatesByTieBreak(a, b, g));
    const winner = ranked[0];
    pairs.push({ candId: winner.candidateId, goldId: g.goldId, by: 'key' });
    for (const h of ranked.slice(1)) {
      duplicates.push({ candId: h.candidateId, goldId: g.goldId });
      used.add(h.candidateId);
    }
    used.add(winner.candidateId);
  }
  const restCands = cands.map((c) => c.candidateId).filter((id) => !used.has(id)).sort(byId);
  return { pairs, restCands, restGold: restGold.sort(byId), duplicates };
}

// ── 2. 盲判请求包（judge 的全部输入，盲性可测）──────────────────────────────

function passAssertion(src) {
  const a = src && typeof src === 'object' ? src : {};
  const out = {};
  for (const f of ASSERTION_FIELDS) out[f] = a[f] ?? null;
  return out;
}

function passEvidence(src) {
  const evs = Array.isArray(src) ? src : [];
  return evs.map((e) => ({ eventId: e?.eventId ?? null, quote: String(e?.quote ?? '') }));
}

/**
 * 盲判请求包（04 §2.1 流程第 2 级的输入）。restCands/restGold 是**对象数组**（候选记录 / gold 记录）；
 * 白名单重建（固定键序、剥掉 span 与闸门内部字段），gold 按 goldId、候选按 candId 排序，
 * events 保持场景原顺序。同一批输入的 JSON.stringify 字节确定。
 */
export function buildJudgeRequest(scenario, restCands, restGold) {
  const s = scenario ?? {};
  return {
    requestId: `judge-${s.scenarioId ?? ''}`,
    scenarioId: s.scenarioId ?? null,
    language: s.language ?? null,
    events: (s.events ?? []).map((e) => ({ eventId: e?.eventId ?? null, role: e?.role ?? null, text: String(e?.text ?? '') })),
    gold: [...restGold]
      .sort((a, b) => byId(a.goldId, b.goldId))
      .map((g) => ({
        goldId: g.goldId,
        claim: String(g.claim ?? ''),
        type: g.type ?? null,
        role: g.role ?? null,
        status: g.status ?? null,
        assertion: passAssertion(g.assertion),
        evidence: passEvidence(g.evidence),
      })),
    candidates: [...restCands]
      .sort((a, b) => byId(a.candidateId, b.candidateId))
      .map((c) => ({
        candId: c.candidateId,
        claim: String(c.claim ?? ''),
        type: c.type ?? null,
        status: c.status ?? null,
        role: c.role ?? null,
        assertion: passAssertion(c.assertion),
        evidence: passEvidence(c.evidence),
      })),
  };
}

/** judge 的 prompt：system = 冻结裁决指令；user = 请求包 JSON（紧凑序列化，字节确定）。 */
export function judgePrompts(request) {
  return { system: JUDGE_SYSTEM_PROMPT, user: JSON.stringify(request) };
}

// ── 3. 裁决校验（fail-closed）──────────────────────────────────────────────

const RELATION_RANK = { same: 0, part: 1, superset: 2 };

function sortClaimers(claimers, goldById, candById) {
  return [...claimers].sort((a, b) => {
    const r = (RELATION_RANK[a.relation] ?? 9) - (RELATION_RANK[b.relation] ?? 9);
    if (r !== 0) return r;
    const ga = goldById.get(a.goldId);
    const s = compareCandidatesByTieBreak(candById.get(a.candId), candById.get(b.candId), ga);
    if (s !== 0) return s;
    return byId(a.candId, b.candId);
  });
}

/**
 * 裁决校验（fail-closed，04 §2.1 流程第 3 级前的闸）：
 * - decision 不是对象 / scenarioId 不符 / pairs 或 extras 缺失或非数组 → ok=false（bad-decision），
 *   整场景 unresolved（applyPairing 会把全部剩余 gold 记 FN、剩余候选记 FP）；
 * - id 不在请求包里 / 关系不在闭集 / 标签不在闭集 → 该条丢弃，记 unresolved（unknown-id / bad-relation / bad-label）；
 * - 一条候选出现在多条 pair 里 → 自相矛盾：这些 pair 全部丢弃，记 unresolved（candidate-multi-gold）；
 * - 一条 gold 被多条 pair 命中 → 关系优先级 same>part>superset，同级按 tie-break 取一条为胜，
 *   其余候选记 duplicates（FP，标注 duplicate）；
 * - 已配对的候选又出现在 extras 里 → 矛盾：extra 丢弃，记 unresolved（paired-and-labeled）。
 * duplicates 是对 brief 返回形状的附加字段（keyStage 与 judge 两级 tie-break 败者的统一出口）。
 */
const SAME_SCOPE = 'scope:same-scenario'; // 见 validateJudgeDecision 的机判优先检查

export function validateJudgeDecision(request, decision) {
  const empty = () => ({ ok: true, pairs: [], extras: [], duplicates: [], unresolved: [], overridden: [] });
  const bad = () => ({ ok: false, pairs: [], extras: [], duplicates: [], unresolved: [{ reason: 'bad-decision' }], overridden: [] });
  if (decision == null || typeof decision !== 'object' || Array.isArray(decision)) return bad();
  if (decision.scenarioId !== request.scenarioId) return bad();
  if (!Array.isArray(decision.pairs) || !Array.isArray(decision.extras)) return bad();
  const out = empty();
  const candIds = new Set(request.candidates.map((c) => c.candId));
  const goldIds = new Set(request.gold.map((g) => g.goldId));
  const candById = new Map(request.candidates.map((c) => [c.candId, c]));
  const goldById = new Map(request.gold.map((g) => [g.goldId, g]));

  // 逐条校验 pairs
  const seenPairs = [];
  for (const p of decision.pairs) {
    if (p == null || typeof p !== 'object' || Array.isArray(p)) {
      out.unresolved.push({ reason: 'unknown-id' });
      continue;
    }
    const candStr = typeof p.candId === 'string' ? p.candId : undefined;
    const goldStr = typeof p.goldId === 'string' ? p.goldId : undefined;
    if (!candStr || !candIds.has(candStr) || !goldStr || !goldIds.has(goldStr)) {
      out.unresolved.push({ candId: candStr, goldId: goldStr, reason: 'unknown-id' });
      continue;
    }
    if (!JUDGE_RELATIONS.includes(p.relation)) {
      out.unresolved.push({ candId: candStr, goldId: goldStr, reason: 'bad-relation' });
      continue;
    }
    seenPairs.push({ candId: candStr, goldId: goldStr, relation: p.relation });
  }
  // 机判优先于盲判（04 §2.1）：两侧判定键都齐全时，能走到盲判的配对 sameClaim 只可能是 different
  //（I2：同键但 speechAct / negated 不同——同键且一致的已在判定键阶段配走）。judge 的 same 与之矛盾，
  // 不成立：按 different 计并记 overridden（必报项，反映 judge 把否定式 / 语气不同的命题配成同一条的次数）
  for (const p of seenPairs) {
    if (p.relation !== 'same') continue;
    // 请求包按盲性白名单不带 scope；同一场景内候选与 gold 的 scope 必然相同（闸门第 2 行已保证），比较时补同一个占位值
    const c = { scope: SAME_SCOPE, ...candById.get(p.candId) };
    const g = { scope: SAME_SCOPE, ...goldById.get(p.goldId) };
    if (keyComplete(c) && keyComplete(g) && sameClaim(c, g) === 'different') {
      p.relation = 'different';
      out.overridden.push({ candId: p.candId, goldId: p.goldId, relation: 'same', reason: 'i2-key-conflict' });
    }
  }
  // 候选配多条 gold → 自相矛盾，全部丢弃
  const byCand = new Map();
  for (const p of seenPairs) {
    if (!byCand.has(p.candId)) byCand.set(p.candId, []);
    byCand.get(p.candId).push(p);
  }
  const claimable = [];
  for (const [candId, ps] of byCand) {
    if (ps.length > 1) {
      for (const p of ps) out.unresolved.push({ candId, goldId: p.goldId, reason: 'candidate-multi-gold' });
    } else {
      claimable.push(ps[0]);
    }
  }
  // gold 被多条命中 → 关系优先级 + tie-break；'different' 不参与竞争
  const byGold = new Map();
  for (const p of claimable) {
    if (!byGold.has(p.goldId)) byGold.set(p.goldId, []);
    byGold.get(p.goldId).push(p);
  }
  for (const [goldId, ps] of byGold) {
    const claimers = ps.filter((p) => p.relation !== 'different');
    if (claimers.length === 0) {
      for (const p of ps) out.pairs.push(p);
      continue;
    }
    const ranked = sortClaimers(claimers, goldById, candById);
    out.pairs.push(ranked[0]);
    for (const loser of ranked.slice(1)) out.duplicates.push({ candId: loser.candId, goldId });
  }

  // 逐条校验 extras
  const paired = new Set(out.pairs.map((p) => p.candId));
  for (const e of decision.extras) {
    if (e == null || typeof e !== 'object' || Array.isArray(e)) {
      out.unresolved.push({ reason: 'unknown-id' });
      continue;
    }
    const candStr = typeof e.candId === 'string' ? e.candId : undefined;
    if (!candStr || !candIds.has(candStr)) {
      out.unresolved.push({ candId: candStr, reason: 'unknown-id' });
      continue;
    }
    if (!EXTRA_LABELS.includes(e.label)) {
      out.unresolved.push({ candId: candStr, reason: 'bad-label' });
      continue;
    }
    if (paired.has(candStr)) {
      out.unresolved.push({ candId: candStr, reason: 'paired-and-labeled' });
      continue;
    }
    out.extras.push({ candId: candStr, label: e.label });
  }
  return out;
}

/**
 * 每场景的结局落账（04 §2.1 计分口径）。
 * 计分：same → TP；part/superset → 候选 FP + gold FN；different → 候选 FP + gold FN；
 * 没配上的 gold → FN；duplicate/unlabeled/unresolved 候选 → FP。
 * extras 标注保留在 extras（unmatched 计数用）；未标注的显式 different 也落 cause 'different'。
 */
export function applyPairing(scenario, cands, gold, keyResult, validated) {
  const v = validated ?? { ok: true, pairs: [], extras: [], duplicates: [], unresolved: [], overridden: [] };
  const goldOut = new Map();
  for (const g of gold) goldOut.set(g.goldId, { goldId: g.goldId, candId: null, by: null, relation: null });
  const candOut = new Map();
  for (const c of cands) candOut.set(c.candidateId, { candId: c.candidateId, outcome: null, cause: null, goldId: null });

  const setResult = (candId, outcome, cause, goldId) => {
    const row = candOut.get(candId);
    if (!row || row.outcome != null) return; // 一对一：先到先得（判定键先于 judge）
    row.outcome = outcome;
    row.cause = cause;
    row.goldId = goldId ?? null;
  };

  // 1) 判定键配对（relation 恒 same）
  for (const p of keyResult.pairs) {
    const g = goldOut.get(p.goldId);
    if (g && g.candId == null) {
      g.candId = p.candId;
      g.by = 'key';
      g.relation = 'same';
    }
    setResult(p.candId, 'tp', 'same', p.goldId);
  }
  // 2) 判定键 tie-break 败者
  for (const d of keyResult.duplicates ?? []) setResult(d.candId, 'fp', 'duplicate', d.goldId);
  // 3) judge 配对
  for (const p of v.pairs) {
    if (p.relation === 'different') {
      setResult(p.candId, 'fp', 'different', null);
      continue;
    }
    const g = goldOut.get(p.goldId);
    if (g && g.candId == null) {
      g.candId = p.candId;
      g.by = 'judge';
      g.relation = p.relation;
    }
    setResult(p.candId, p.relation === 'same' ? 'tp' : 'fp', p.relation, p.goldId);
  }
  // 4) judge tie-break 败者
  for (const d of v.duplicates ?? []) setResult(d.candId, 'fp', 'duplicate', d.goldId);
  // 5) extras 标注（validateJudgeDecision 已保证与 pairs 不冲突）
  const extras = [];
  for (const e of v.extras ?? []) {
    extras.push({ candId: e.candId, label: e.label });
    setResult(e.candId, 'fp', 'different', null);
  }
  // 6) unresolved：涉及的候选若无结局 → FP/unresolved、goldId null（没有成立的配对；gold 侧保持未配 → FN）
  for (const u of v.unresolved ?? []) if (u.candId) setResult(u.candId, 'fp', 'unresolved', null);
  // 7) bad-decision：全部剩余候选 unresolved、剩余 gold FN（gold 天然未配）
  if (v.ok === false) for (const id of keyResult.restCands) setResult(id, 'fp', 'unresolved', null);
  // 8) 剩余候选：没配上也没标注 → unlabeled（照常计 FP，单列计数）
  for (const id of keyResult.restCands) setResult(id, 'fp', 'unlabeled', null);
  // 防御：任何仍未落账的候选按 unresolved 处理（不应发生——pairs/duplicates/restCands 应覆盖全部候选）
  for (const row of candOut.values()) if (row.outcome == null) {
    row.outcome = 'fp';
    row.cause = 'unresolved';
    row.goldId = null;
  }

  return {
    gold: [...goldOut.values()].sort((a, b) => byId(a.goldId, b.goldId)),
    cands: [...candOut.values()].sort((a, b) => byId(a.candId, b.candId)),
    extras: extras.sort((a, b) => byId(a.candId, b.candId)),
    unresolved: v.unresolved ?? [],
    overridden: v.overridden ?? [],
  };
}

// ── 4. judge 适配器 ─────────────────────────────────────────────────────────

/** 容忍代码围栏与前后废话的 JSON 对象解析；只接受对象，不接受数组。 */
export function parseJudgeJson(text) {
  if (typeof text !== 'string') return { ok: false, reason: 'not-a-string' };
  let t = text.trim();
  const fence = t.match(/^```[a-zA-Z0-9_-]*[ \t]*\r?\n?([\s\S]*?)\r?\n?[ \t]*```$/);
  if (fence) t = fence[1].trim();
  const attempt = (s) => {
    try {
      const v = JSON.parse(s);
      return v != null && typeof v === 'object' && !Array.isArray(v)
        ? { ok: true, value: v }
        : { ok: false, reason: 'not-an-object' };
    } catch {
      return null;
    }
  };
  const direct = attempt(t);
  if (direct) return direct;
  const first = t.indexOf('{');
  const last = t.lastIndexOf('}');
  if (first !== -1 && last > first) {
    const sliced = attempt(t.slice(first, last + 1));
    if (sliced) return sliced;
  }
  return { ok: false, reason: 'unparseable' };
}

const BAD_DECISION = () => ({ ok: false, pairs: [], extras: [], duplicates: [], unresolved: [{ reason: 'bad-decision' }] });

/**
 * judge-llm 的裁决文件落盘（跨族 apply 也按同一文件名约定读取）：
 * 文件名与请求包同名（<scenarioId>.json 或 <scenarioId>.r<N>.json）；
 * 内容是 judge-llm 包装格式，固定写 sameFamily: true——judge-llm 走与被测抽取器
 * 同一 MEMO_LLM_* 端口配置，属同族口径（跨族盲判走文件交接，由 apply 的显式参数声明）。
 */
export function writeJudgeDecision(decisionsDir, entry, result, { model } = {}) {
  const file = entry.file ?? `${entry.scenarioId}.json`;
  writeFileSync(join(decisionsDir, file), `${JSON.stringify({
    scenarioId: entry.scenarioId,
    requestId: entry.requestId ?? null,
    model: model ?? null,
    promptVersion: JUDGE_PROMPT_VERSION,
    sameFamily: true,
    decision: result.decision,
    validated: { ok: result.ok, pairs: result.pairs, extras: result.extras, duplicates: result.duplicates, unresolved: result.unresolved },
    raw: result.raw,
    error: result.error,
    ...(result.retries != null ? { retries: result.retries } : {}),
    ...(result.usage != null ? { usage: result.usage } : {}),
  }, null, 2)}\n`);
  return file;
}

/**
 * LLM 端口 judge（同族口径，非放行口径）：调 port.complete({purpose:'capture'})，解析 JSON 对象后
 * 走 validateJudgeDecision。端口失败 / 解析失败 → 该场景 unresolved（不抛异常）。
 * 不自己解析密钥——port 由调用方用 versions/v1.4/src/llm/port.js 的 createLlmPort 构造。
 */
export async function judgeViaPort({ request, port, model }) {
  const { system, user } = judgePrompts(request);
  let res;
  try {
    res = await port.complete({ purpose: 'capture', system, user });
  } catch (err) {
    return { ...BAD_DECISION(), decision: null, raw: null, error: { code: 'E_JUDGE_PORT', message: String(err?.message ?? err) }, model: model ?? null, promptVersion: JUDGE_PROMPT_VERSION };
  }
  if (!res?.ok) {
    return { ...BAD_DECISION(), decision: null, raw: null, error: { code: res?.error?.code ?? 'E_LLM_FAILED', message: res?.error?.message ?? 'unknown' }, model: model ?? null, promptVersion: JUDGE_PROMPT_VERSION };
  }
  const parsed = parseJudgeJson(res.text);
  if (!parsed.ok) {
    return { ...BAD_DECISION(), decision: null, raw: res.text, error: { code: 'E_JUDGE_PARSE', message: parsed.reason }, model: model ?? null, promptVersion: JUDGE_PROMPT_VERSION };
  }
  const v = validateJudgeDecision(request, parsed.value);
  return {
    ...v,
    decision: parsed.value,
    raw: res.text,
    error: null,
    model: model ?? null,
    promptVersion: JUDGE_PROMPT_VERSION,
    ...(res.usage != null ? { usage: res.usage } : {}),
    ...(res.retries != null ? { retries: res.retries } : {}),
  };
}

// ── 5. 文件交接（跨族用）与 CLI ─────────────────────────────────────────────

/**
 * 读 extract-run 目录的 accepted.jsonl（只取 decision === 'accept'；accepted.jsonl 行本身无
 * decision 字段，视为 accept）。
 * run = null（合并口径）：跨 run 按 candidateId 去重（01 §3.1 内容幂等：同 claim 同 id）。
 * run = N（逐 run 口径，硬规则 4「每次运行独立达标」）：只取 run === N 的行、不去重——
 * 同 run 内的重复 claim 是真实存在的重复候选，按 1:1 纪律落 duplicate，不合并。
 */
export function readAcceptedCandidates(runDir, { run = null } = {}) {
  const file = join(runDir, 'accepted.jsonl');
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw new Error(`读不到 ${file}（prepare/apply 需要 extract-run 目录的 accepted.jsonl）`);
  }
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      throw new Error(`accepted.jsonl 有不可解析行（${file}）`);
    }
    if (row == null || typeof row !== 'object') continue;
    if (row.decision != null && row.decision !== 'accept') continue;
    if (!row.candidateId || !row.scenarioId) continue;
    rows.push(row);
  }
  if (run != null) return rows.filter((row) => row.run === run);
  const seen = new Set();
  const deduped = [];
  for (const row of rows) {
    if (seen.has(row.candidateId)) continue;
    seen.add(row.candidateId);
    deduped.push(row);
  }
  return deduped;
}

/**
 * goldset-v2 参考集加载（06 §2.1 文件格式：scenarios[].gold[]，每条带 goldId 与 §1 字段）。
 * fail-closed：缺文件 / 解析失败 / 缺 scenarios → 抛错，不静默回退到内嵌 gold。
 * 返回 Map：scenarioId → gold 数组（gold 缺省为 []，无可记场景是合法状态）。
 */
export function loadGoldsetFile(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw new Error(`goldset 文件读不到：${file}（不回退到语料内嵌 gold）`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`goldset 文件解析失败：${file}（${e.message}）`);
  }
  if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.scenarios)) {
    throw new Error(`goldset 文件缺 scenarios 数组：${file}`);
  }
  const map = new Map();
  for (const entry of parsed.scenarios) {
    if (entry == null || typeof entry !== 'object' || typeof entry.scenarioId !== 'string') {
      throw new Error(`goldset scenarios 条目缺 scenarioId：${file}`);
    }
    if (entry.gold != null && !Array.isArray(entry.gold)) {
      throw new Error(`goldset 场景 ${entry.scenarioId} 的 gold 不是数组：${file}`);
    }
    map.set(entry.scenarioId, entry.gold ?? []);
  }
  return map;
}

function loadRunSplit(runDir) {
  let meta;
  try {
    meta = JSON.parse(readFileSync(join(runDir, 'meta.json'), 'utf8'));
  } catch {
    throw new Error(`apply 需要 run 目录下 meta.json 的 corpus.split 来选场景（${runDir}）`);
  }
  const split = meta?.corpus?.split;
  if (!['dev', 'test', 'all'].includes(split)) {
    throw new Error(`meta.json 的 corpus.split 缺失或非法（得到 ${JSON.stringify(split) ?? 'undefined'}）`);
  }
  return split;
}

/**
 * prepare：读 accepted.jsonl → 逐场景判定键阶段 → 写 requests/<scenarioId>.json（只写「还有剩余
 * 候选或剩余 gold」的场景）、key-pairs.json、index.json。
 * run = null：合并去重口径，请求文件名 <scenarioId>.json；
 * run = N：逐 run 口径（只取该 run 候选、不去重），请求文件名 <scenarioId>.r<N>.json——
 * 同一个 out 目录可容纳多个 run 的请求包（互不覆盖）；index.json 记 runFilter。
 */
export function prepareRun({ runDir, scenarios, goldOf, outDir, goldsetFile = null, run = null }) {
  if (!outDir) throw new Error('prepareRun: outDir required');
  const all = readAcceptedCandidates(runDir, { run });
  const scenarioIds = new Set(scenarios.map((s) => s.scenarioId));
  const byScenario = new Map();
  let candidatesIgnored = 0;
  for (const c of all) {
    if (!scenarioIds.has(c.scenarioId)) {
      candidatesIgnored += 1;
      continue;
    }
    if (!byScenario.has(c.scenarioId)) byScenario.set(c.scenarioId, []);
    byScenario.get(c.scenarioId).push(c);
  }
  const reqFileName = (scenarioId) => (run == null ? `${scenarioId}.json` : `${scenarioId}.r${run}.json`);
  const keyPairs = [];
  const keyDuplicates = [];
  const requests = [];
  let candidatesUsed = 0;
  const built = [];
  for (const s of scenarios) {
    const cands = byScenario.get(s.scenarioId) ?? [];
    candidatesUsed += cands.length;
    const gold = (goldOf ? goldOf(s.scenarioId) : null) ?? s.gold ?? [];
    const keyResult = keyStage(cands, gold);
    for (const p of keyResult.pairs) keyPairs.push({ scenarioId: s.scenarioId, candId: p.candId, goldId: p.goldId });
    for (const d of keyResult.duplicates) keyDuplicates.push({ scenarioId: s.scenarioId, candId: d.candId, goldId: d.goldId });
    const restCandObjects = keyResult.restCands.map((id) => cands.find((c) => c.candidateId === id)).filter(Boolean);
    const restGoldObjects = keyResult.restGold.map((id) => gold.find((g) => g.goldId === id)).filter(Boolean);
    if (restCandObjects.length === 0 && restGoldObjects.length === 0) continue;
    const request = buildJudgeRequest(s, restCandObjects, restGoldObjects);
    built.push({ scenarioId: s.scenarioId, file: reqFileName(s.scenarioId), request });
    requests.push({
      scenarioId: s.scenarioId,
      requestId: request.requestId,
      file: reqFileName(s.scenarioId),
      events: request.events.length,
      gold: request.gold.length,
      candidates: request.candidates.length,
      bytes: Buffer.byteLength(JSON.stringify(request), 'utf8'),
    });
  }
  mkdirSync(join(outDir, 'requests'), { recursive: true });
  const j = (o) => `${JSON.stringify(o, null, 2)}\n`;
  let totalRequestBytes = 0;
  for (const { file, request } of built) {
    writeFileSync(join(outDir, 'requests', file), j(request));
    totalRequestBytes += Buffer.byteLength(JSON.stringify(request), 'utf8');
  }
  writeFileSync(join(outDir, 'key-pairs.json'), j({
    pairing: PAIRING_RULESET,
    runFilter: run,
    pairs: keyPairs,
    duplicates: keyDuplicates,
  }));
  writeFileSync(join(outDir, 'index.json'), j({
    tool: TOOL_VERSION,
    pairing: PAIRING_RULESET,
    judgePromptVersion: JUDGE_PROMPT_VERSION,
    goldset: goldsetFile,
    runFilter: run,
    scenarios: scenarios.length,
    candidatesTotal: all.length,
    candidatesUsed,
    candidatesIgnored,
    keyPairs: keyPairs.length,
    keyDuplicates: keyDuplicates.length,
    totalRequestBytes,
    requests,
  }));
  return {
    scenarios: scenarios.length,
    keyPairs: keyPairs.length,
    keyDuplicates: keyDuplicates.length,
    requests: built.length,
    totalRequestBytes,
    candidatesTotal: all.length,
    candidatesUsed,
    candidatesIgnored,
  };
}

/**
 * apply：读 accepted.jsonl + meta.split 选场景 → 逐场景判定键 + 读 decisions/<scenarioId>.json
 * （缺文件且有剩余 → bad-decision unresolved）→ applyPairing → 写 pairing.json。
 * run = null 合并口径（裁决文件 <scenarioId>.json）；run = N 逐 run 口径（<scenarioId>.r<N>.json）。
 * judge 元数据来源（优先级）：judgeFamily/judgeModel/judgeSameFamily 显式参数 > 裁决文件内记录
 * （judge-llm 写 model 与 sameFamily:true）> null。
 * 返回 { pairing, judgeMeta, candidates, scenarios, goldsetCoverage, summary }，供 CLI 调 scoreV2。
 */
export function applyRun({ runDir, scenarios, goldOf, decisionsDir, outDir, goldsetFile = null, run = null, judgeFamily = null, judgeModel = null, judgeSameFamily }) {
  if (!outDir) throw new Error('applyRun: outDir required');
  if (!decisionsDir) throw new Error('applyRun: decisionsDir required');
  const all = readAcceptedCandidates(runDir, { run });
  const split = loadRunSplit(runDir);
  const selected = selectScenarios(scenarios, { split });
  const scenarioIds = new Set(selected.map((s) => s.scenarioId));
  const byScenario = new Map();
  for (const c of all) {
    if (!scenarioIds.has(c.scenarioId)) continue;
    if (!byScenario.has(c.scenarioId)) byScenario.set(c.scenarioId, []);
    byScenario.get(c.scenarioId).push(c);
  }
  const decFileName = (scenarioId) => (run == null ? `${scenarioId}.json` : `${scenarioId}.r${run}.json`);
  const pairing = {};
  let calls = 0;
  let unresolvedScenarios = 0;
  let fileModel = null;
  let fileSameFamily = null;
  let fromGoldset = 0;
  let embedded = 0;
  const sums = { tp: 0, fp: 0, fn: 0 };
  for (const s of selected) {
    const cands = byScenario.get(s.scenarioId) ?? [];
    const fromSet = goldOf ? goldOf(s.scenarioId) : null;
    if (fromSet != null) fromGoldset += 1; else embedded += 1;
    const gold = fromSet ?? s.gold ?? [];
    const keyResult = keyStage(cands, gold);
    const restCandObjects = keyResult.restCands.map((id) => cands.find((c) => c.candidateId === id)).filter(Boolean);
    const restGoldObjects = keyResult.restGold.map((id) => gold.find((g) => g.goldId === id)).filter(Boolean);
    const hasLeftovers = restCandObjects.length > 0 || restGoldObjects.length > 0;
    let validated = { ok: true, pairs: [], extras: [], duplicates: [], unresolved: [] };
    if (hasLeftovers) {
      const decFile = join(decisionsDir, decFileName(s.scenarioId));
      let decision = null;
      calls += 1;
      try {
        const parsed = JSON.parse(readFileSync(decFile, 'utf8'));
        if (typeof parsed?.model === 'string' && !fileModel) fileModel = parsed.model;
        if (typeof parsed?.sameFamily === 'boolean' && fileSameFamily == null) fileSameFamily = parsed.sameFamily;
        decision = parsed != null && typeof parsed === 'object' && !Array.isArray(parsed) && 'decision' in parsed
          ? parsed.decision
          : parsed;
      } catch {
        decision = null; // 缺文件 / 损坏 / judge-llm 记录的失败 → bad-decision
      }
      if (decision != null) {
        const request = buildJudgeRequest(s, restCandObjects, restGoldObjects);
        validated = validateJudgeDecision(request, decision);
      } else {
        validated = { ok: false, pairs: [], extras: [], duplicates: [], unresolved: [{ reason: 'bad-decision' }] };
      }
      if (!validated.ok) unresolvedScenarios += 1;
    }
    const outcome = applyPairing(s, cands, gold, keyResult, validated);
    pairing[s.scenarioId] = outcome;
    sums.tp += outcome.cands.filter((c) => c.outcome === 'tp').length;
    sums.fp += outcome.cands.filter((c) => c.outcome === 'fp').length;
    sums.fn += outcome.gold.filter((g) => g.relation !== 'same').length;
  }
  const judgeMeta = {
    mode: 'file-decisions',
    model: judgeModel ?? fileModel ?? null,
    family: judgeFamily ?? null,
    promptVersion: JUDGE_PROMPT_VERSION,
    calls,
    unresolvedScenarios,
    sameFamily: judgeSameFamily ?? fileSameFamily ?? null,
    runFilter: run,
  };
  const payload = {
    tool: TOOL_VERSION,
    pairing: PAIRING_RULESET,
    judgePromptVersion: JUDGE_PROMPT_VERSION,
    goldset: goldsetFile,
    runFilter: run,
    goldsetCoverage: { fromGoldset, embedded },
    summary: sums,
    scenarios: pairing,
  };
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'pairing.json'), `${JSON.stringify(payload, null, 2)}\n`);
  return { pairing, judgeMeta, candidates: all, scenarios: selected, goldsetCoverage: { fromGoldset, embedded }, summary: sums };
}

// ── CLI ─────────────────────────────────────────────────────────────────────

export function parseArgs(argv, { env = process.env } = {}) {
  void env;
  const sub = argv[2];
  if (!['prepare', 'judge-llm', 'apply'].includes(sub)) {
    throw new Error(`未知子命令: ${sub ?? '（缺）'}（可选 prepare | judge-llm | apply）`);
  }
  const valueFlags = {
    prepare: ['run', 'corpus', 'goldset', 'out', 'split', 'run-index'],
    'judge-llm': ['requests', 'decisions', 'model'],
    apply: ['run', 'corpus', 'goldset', 'decisions', 'out', 'run-index', 'judge-family', 'judge-model', 'judge-same-family'],
  };
  const required = {
    prepare: ['run', 'corpus', 'out'],
    'judge-llm': ['requests', 'decisions'],
    apply: ['run', 'corpus', 'decisions', 'out'],
  };
  const out = { sub };
  for (let i = 3; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--') || !valueFlags[sub].includes(arg.slice(2))) {
      throw new Error(`未知选项: ${arg.startsWith('--') ? `--${arg.slice(2)}` : arg}（子命令 ${sub}）`);
    }
    const v = argv[i + 1];
    if (v == null) throw new Error(`选项 ${arg} 缺值`);
    out[arg.slice(2)] = v;
    i += 1;
  }
  for (const k of required[sub]) {
    if (!out[k]) throw new Error(`子命令 ${sub} 缺 --${k}`);
  }
  if (out.split != null && !['dev', 'test', 'all'].includes(out.split)) {
    throw new Error(`--split 只接受 dev|test|all，得到 ${out.split}`);
  }
  if (out['run-index'] != null) {
    const n = Number(out['run-index']);
    if (!Number.isInteger(n) || n < 1) throw new Error(`--run-index 必须是正整数（第几次运行），得到 ${out['run-index']}`);
    out.runIndex = n;
  }
  if (out['judge-same-family'] != null) {
    if (!['true', 'false'].includes(out['judge-same-family'])) {
      throw new Error(`--judge-same-family 只接受 true|false，得到 ${out['judge-same-family']}`);
    }
    out.judgeSameFamily = out['judge-same-family'] === 'true';
  }
  return out;
}

function readManifest() {
  try {
    return JSON.parse(readFileSync(new URL('../../p1a/config/eval-manifest.json', import.meta.url), 'utf8'));
  } catch {
    return { stage: 'pilot' };
  }
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(2);
  }
  try {
    await run(args);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(2);
  }
}

async function run(args) {
  if (args.sub === 'prepare') {
    let scenarios;
    try {
      scenarios = selectScenarios(loadCorpus(args.corpus), { split: args.split ?? 'dev' });
      if (args.goldset) loadGoldsetFile(args.goldset); // fail-closed：坏 goldset 不开工
    } catch (e) {
      process.stderr.write(`${e.message}\n`);
      process.exit(2);
    }
    const goldset = args.goldset ? loadGoldsetFile(args.goldset) : null;
    const goldOf = goldset ? (id) => goldset.get(id) : null;
    const summary = prepareRun({ runDir: args.run, scenarios, goldOf, outDir: args.out, goldsetFile: args.goldset ?? null, run: args.runIndex ?? null });
    process.stdout.write(`配对 prepare 完成（${args.runIndex != null ? `run ${args.runIndex} 逐 run 口径` : '合并去重口径'}）：场景 ${summary.scenarios}，候选 ${summary.candidatesUsed}（忽略 ${summary.candidatesIgnored} 条不在所选 split）\n`);
    process.stdout.write(`  判定键配对 ${summary.keyPairs}（重复 ${summary.keyDuplicates}）\n`);
    process.stdout.write(`  请求包 ${summary.requests} 个，共 ${summary.totalRequestBytes} 字节\n`);
    process.stdout.write(`  产物 ${args.out}\n`);
    return;
  }

  if (args.sub === 'judge-llm') {
    const provider = process.env.MEMO_LLM_PROVIDER ?? '';
    const baseUrl = process.env.MEMO_LLM_BASE_URL ?? '';
    const model = args.model || process.env.MEMO_LLM_MODEL || '';
    if (!provider || provider === 'none' || !baseUrl) {
      process.stderr.write('需要 MEMO_LLM_PROVIDER（非 none）与 MEMO_LLM_BASE_URL（密钥由端口按 policy → env → 文件解析）\n');
      process.exit(2);
    }
    const port = createLlmPort({ policy: { llm: { provider, baseUrl, model, egress: 'egress-allowed' } } });
    if (!port.ready) {
      // 只报 keySource 类别，不打印密钥内容
      process.stderr.write(`LLM 端口未就绪：keySource=${keySourceCategory(port.keySource)}（provider=${provider}）\n`);
      process.exit(2);
    }
    let index;
    try {
      index = JSON.parse(readFileSync(join(args.requests, 'index.json'), 'utf8'));
    } catch (e) {
      process.stderr.write(`读不到 requests/index.json（${args.requests}）：${e.message}\n`);
      process.exit(2);
    }
    mkdirSync(args.decisions, { recursive: true });
    const wrappedPort = { complete: (req) => completeWithRateLimitRetry(port, req) };
    let okCount = 0;
    let unresolvedCount = 0;
    for (const r of index.requests ?? []) {
      const file = r.file ?? `${r.scenarioId}.json`;
      const request = JSON.parse(readFileSync(join(args.requests, 'requests', file), 'utf8'));
      const result = await judgeViaPort({ request, port: wrappedPort, model });
      writeJudgeDecision(args.decisions, { scenarioId: r.scenarioId, requestId: request.requestId, file }, result, { model });
      if (result.ok) okCount += 1; else unresolvedCount += 1;
    }
    process.stdout.write(`judge-llm 完成：请求 ${index.requests?.length ?? 0}（unresolved ${unresolvedCount}），裁决写入 ${args.decisions}\n`);
    void okCount;
    return;
  }

  // apply：写 pairing.json + 调 scoreV2 出 score-v2.json 与 report-v2.md
  let scenariosAll;
  try {
    scenariosAll = loadCorpus(args.corpus);
  } catch (e) {
    process.stderr.write(`语料读取失败：${e.message}\n`);
    process.exit(2);
  }
  const goldset = args.goldset ? loadGoldsetFile(args.goldset) : null;
  const goldOf = goldset ? (id) => goldset.get(id) : null;
  const applied = applyRun({
    runDir: args.run,
    scenarios: scenariosAll,
    goldOf,
    decisionsDir: args.decisions,
    outDir: args.out,
    goldsetFile: args.goldset ?? null,
    run: args.runIndex ?? null,
    judgeFamily: args['judge-family'] ?? null,
    judgeModel: args['judge-model'] ?? null,
    judgeSameFamily: args.judgeSameFamily,
  });
  const { scoreV2, reportV2Md } = await import('./score-v2.mjs');
  const score = scoreV2({
    candidates: applied.candidates,
    scenarios: applied.scenarios,
    goldOf,
    pairing: applied.pairing,
    judgeMeta: applied.judgeMeta,
    manifest: readManifest(),
  });
  writeFileSync(join(args.out, 'score-v2.json'), `${JSON.stringify(score, null, 2)}\n`);
  writeFileSync(join(args.out, 'report-v2.md'), `${reportV2Md(score)}\n`);
  const pct = (v) => (typeof v === 'number' ? `${(v * 100).toFixed(2)}%` : 'n/a');
  process.stdout.write(`配对 apply 完成（${args.runIndex != null ? `run ${args.runIndex} 逐 run 口径` : '合并去重口径'}）：场景 ${applied.scenarios.length}，tp ${score.totals.tp} / fp ${score.totals.fp} / fn ${score.totals.fn}\n`);
  process.stdout.write(`  P ${pct(score.totals.precision)} / R ${pct(score.totals.recall)}（v1 连续性对照：P ${pct(score.continuity.totals.precision)} / R ${pct(score.continuity.totals.recall)}）\n`);
  process.stdout.write(`  unresolved ${score.unresolved}；judge 调用 ${applied.judgeMeta.calls}（unresolved 场景 ${applied.judgeMeta.unresolvedScenarios}）\n`);
  process.stdout.write(`  产物 ${args.out}（pairing.json / score-v2.json / report-v2.md）\n`);
}

// 入口不用 top-level await：apply 分支动态 import ./score-v2.mjs，而 score-v2 静态 import 本模块——
// TLA 会让本模块停留在 evaluating 状态，动态 import 反向依赖它时永不落定（实测 exit 13）。
// 不 await 的调用让模块求值先完成，循环在运行期才发生，动态 import 可正常解析。
if (isMain(import.meta.url)) main().catch((e) => {
  process.stderr.write(`${e?.message ?? e}\n`);
  process.exit(2);
});
