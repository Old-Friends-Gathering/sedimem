// B7.7 参考集重跑（gate r3 口径）：把语料内嵌的 gold claim（corpus-r3，353 条；不是 goldset-v1）当作**抽取输出**喂给真管线，
// 只测量「闸门」行为——真陈述能否被接纳、严重错误是否为零、异议/纠正是否能被消解。
//
// 边界（必须遵守）：
//   1. 这不是抽取质量评测：抽取器仍是 p1a 的规则基线（`pilot/p1a/tools/baseline-runner.mjs`），
//      「抽取 P/R」以 BASELINE.md（B4 报告）为准；本工具测的是**接纳闸门**。
//   2. 只读参考集与语料；不写真相层文件、不联网、不打打补丁式后门（不传 ctx.objection）。
//   3. 输出含每个场景的行级结果（含 rulesHit/violations/detail 逐行归因），便于逐条复核；聚合指标交给 `pilot/p1a/tools/score.mjs`。
//   4. 评测口径（09 §11.3 / 04 §6）：test 集已暴露，结果只能作为 regression 结论，不得当作泛化结论。
//
// 用法：
//   node pilot/p1b/tools/reference-run.mjs --corpus pilot/p1a/corpus --out pilot/p1b/out/ref-run
//   可选 --only S001,S002 只跑指定场景（别名 --scenarios，调试用）；--timing 输出 ingest/decide/commit 耗时统计

import { readdirSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createPipeline, POLICY_VERSION } from './pipeline.mjs';
import { NEGATION_LEXICON_VERSION } from './assertion-checks.mjs';
import { createSnapshotStore } from './evidence.mjs';
import { isMain } from '../../p1a/tools/is-main.mjs';

export const PIPELINE_VERSION = 'pipeline@b12-gate-r5';

/**
 * 读取语料目录下所有 scenarios-*.jsonl。
 * @param {string} dir 语料目录
 * @returns {Array<object>} 场景数组
 */
export function loadCorpus(dir) {
  const files = readdirSync(dir).filter((f) => f.startsWith('scenarios-') && f.endsWith('.jsonl')).sort();
  const out = [];
  for (const f of files) {
    const text = readFileSync(join(dir, f), 'utf8');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      out.push(JSON.parse(line));
    }
  }
  return out;
}

/** 事件表与快照仓（与真管线同构：快照用于 hash 比对） */
export function buildSources(scenarios) {
  const events = new Map();
  const snapshots = createSnapshotStore();
  for (const s of scenarios) {
    for (const e of s.events ?? []) {
      events.set(e.eventId, e);
      snapshots.put({ sourceId: s.scenarioId, sourceEpoch: s.source?.sourceEpoch ?? 1, eventId: e.eventId, text: e.text });
    }
  }
  return { events, snapshots };
}

/**
 * 把一条 gold 转成「抽取输出」形态的 claim（oracle 模式：不做抽取推理）。
 * @param {object} g gold claim
 * @param {object} s 所属场景
 * @returns {object} 管线 ingest 入参
 */
export function goldToClaim(g, s) {
  const ev = (g.evidence ?? [])[0];
  const quote = ev?.quote ?? '';
  const event = (s.events ?? []).find((e) => e.eventId === ev?.eventId);
  return {
    claim: g.claim,
    scope: g.scope,
    type: g.type,
    status: g.status,
    assertion: {
      subject: g.assertion?.about ?? null,
      predicate: g.assertion?.predicate ?? null,
      value: g.assertion?.value ?? null,
      speechAct: g.assertion?.speechAct,
      negated: g.assertion?.negated,
      about: g.assertion?.about ?? null,
      condition: g.assertion?.condition ?? null,
      assertedValidFrom: g.time?.assertedValidFrom ?? null,
      assertedValidTo: g.time?.assertedValidTo ?? null,
    },
    evidence: ev
      ? [{ eventId: ev.eventId, quote, ts: event?.ts ?? null }]
      : [],
    role: g.role ?? event?.role ?? null,
  };
}

/**
 * 单场景跑管线：ingest → decide → （accept 才）commit。
 * @param {object} s 场景
 * @param {{events:Map,snapshots:object}} src 来源
 * @param {object} opts {clock, timing}
 * @returns {{scenarioId:string, rows:Array<object>, accepted:Array<object>, rowsByDecision:object, timings?:object}}
 */
export function runScenario(s, src, { clock = () => new Date().toISOString(), timing = false } = {}) {
  const scenarioEvents = new Map((s.events ?? []).map((e) => [e.eventId, e]));
  const p = createPipeline({
    events: scenarioEvents,
    snapshots: src.snapshots,
    sourceId: s.scenarioId,
    sourceEpoch: s.source?.sourceEpoch ?? 1,
    sourceScope: s.source?.scope ?? null,
    policy: {},
    clock,
  });

  const rows = [];
  const accepted = [];
  const timings = timing ? { ingest: [], decide: [], commit: [] } : null;
  const claims = (s.gold ?? []).map((g) => goldToClaim(g, s));
  if (claims.length === 0) {
    return timing ? { scenarioId: s.scenarioId, rows, accepted, rowsByDecision: {}, timings } : { scenarioId: s.scenarioId, rows, accepted, rowsByDecision: {} };
  }
  let t0 = 0;
  if (timing) t0 = performance.now();
  const ingested = p.ingest({ runKey: `ref-${s.scenarioId}`, claims });
  if (timing) timings.ingest.push(performance.now() - t0);
  let opSeq = 0;
  ingested.forEach((item, idx) => {
    const g = s.gold[idx];
    if (timing) t0 = performance.now();
    const r = p.decide(item.candidateId);
    if (timing) timings.decide.push(performance.now() - t0);
    rows.push({
      goldId: g.goldId,
      candidateId: item.candidateId,
      row: r.row,
      decision: r.decision,
      reason: r.reason,
      rulesHit: r.rulesHit,
      violations: r.violations ?? null,
      detail: r.detail ?? null,
      objectionKind: r.objectionKind ?? null,
    });
    if (r.decision === 'accept') {
      opSeq += 1;
      // r3.2（09 §6 / §8）：expected 的三个字段取自 decide() 返回值（决策时刻），
      // 不再读 get() + 提交时刻的 truthRevision——后者会让互斥候选用「提交时刻」版本先后落库
      if (timing) t0 = performance.now();
      const commit = p.commit(item.candidateId, {
        opId: `ref-${s.scenarioId}-op${opSeq}`,
        expected: { candidateVersion: r.candidateVersion, evidenceHash: r.evidenceHash, expectedTruthRevision: r.expectedTruthRevision },
      });
      if (timing) timings.commit.push(performance.now() - t0);
      accepted.push({ goldId: g.goldId, claim: g.claim, commitKind: commit.kind, recordId: commit.recordId ?? null });
    }
  });
  const rowsByDecision = rows.reduce((acc, r) => {
    acc[r.decision] = (acc[r.decision] ?? 0) + 1;
    return acc;
  }, {});
  return timing ? { scenarioId: s.scenarioId, rows, accepted, rowsByDecision, timings } : { scenarioId: s.scenarioId, rows, accepted, rowsByDecision };
}

/** 计时统计：{ n, p50, p90, p99, max }（毫秒，4 位小数；分位数取排序后 ceil((n-1)*q) 位置的值——最近邻秩法） */
export function timingStat(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const r4 = (x) => Math.round(x * 10000) / 10000;
  if (sorted.length === 0) return { n: 0, p50: 0, p90: 0, p99: 0, max: 0 };
  const at = (q) => r4(sorted[Math.ceil((sorted.length - 1) * q)]);
  return { n: sorted.length, p50: at(0.5), p90: at(0.9), p99: at(0.99), max: r4(sorted[sorted.length - 1]) };
}

/**
 * 全量参考集重跑。
 * @param {object[]} scenarios 场景
 * @param {object} opts {clock, only, timing}
 * @returns {object} 报告对象
 */
export function runReference(scenarios, { clock = () => new Date().toISOString(), only = null, timing = false } = {}) {
  const list = only ? scenarios.filter((s) => only.includes(s.scenarioId)) : scenarios;
  const src = buildSources(list);
  const perScenario = list.map((s) => runScenario(s, src, { clock, timing }));
  const totals = { gold: 0, accept: 0, hold: 0, reject: 0 };
  const rowHistogram = {};
  const rejectReasons = {};
  const holdReasons = {};
  const rejectRulesHit = {};
  const violationsByCode = {};
  for (const r of perScenario) {
    totals.gold += r.rows.length;
    totals.accept += r.rowsByDecision.accept ?? 0;
    totals.hold += r.rowsByDecision.hold ?? 0;
    totals.reject += r.rowsByDecision.reject ?? 0;
    for (const row of r.rows) {
      const k = `${row.row}:${row.reason}`;
      rowHistogram[k] = (rowHistogram[k] ?? 0) + 1;
      if (row.decision === 'reject') {
        rejectReasons[row.reason] = (rejectReasons[row.reason] ?? 0) + 1;
        const firstRule = Array.isArray(row.rulesHit) && row.rulesHit.length > 0 ? row.rulesHit[0] : 'none';
        rejectRulesHit[firstRule] = (rejectRulesHit[firstRule] ?? 0) + 1;
      }
      if (row.decision === 'hold') holdReasons[row.reason] = (holdReasons[row.reason] ?? 0) + 1;
      for (const v of Array.isArray(row.violations) ? row.violations : []) {
        const code = v?.code ?? v?.check ?? 'unknown';
        violationsByCode[code] = (violationsByCode[code] ?? 0) + 1;
      }
    }
  }
  const payload = {
    pipelineVersion: PIPELINE_VERSION,
    policyVersion: POLICY_VERSION,
    lexiconVersion: NEGATION_LEXICON_VERSION,
    generatedAt: clock(),
    evaluationLabel: 'regression',
    note: 'test 集已暴露，按 04 §6 只能作为 regression 结果，不得当作泛化结论',
    scenarioCount: list.length,
    totals,
    acceptRate: totals.gold ? totals.accept / totals.gold : null,
    rowHistogram,
    rejectReasons,
    holdReasons,
    rejectRulesHit,
    violationsByCode,
    perScenario,
  };
  if (timing) {
    const merged = { ingest: [], decide: [], commit: [] };
    for (const r of perScenario) {
      merged.ingest.push(...r.timings.ingest);
      merged.decide.push(...r.timings.decide);
      merged.commit.push(...r.timings.commit);
    }
    payload.timing = { ingest: timingStat(merged.ingest), decide: timingStat(merged.decide), commit: timingStat(merged.commit) };
  }
  payload.contentDigest = createHash('sha256')
    .update(JSON.stringify({ scenarioCount: list.length, totals, rowHistogram }))
    .digest('hex');
  return payload;
}

/** 落盘（含 gitignored out 目录）；返回目录 */
export function writeReport(report, outDir) {
  mkdirSync(outDir, { recursive: true });
  const dir = join(outDir, `ref-${report.generatedAt.replace(/[:.]/gu, '-')}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  return dir;
}

function parseArgs(argv) {
  const out = { corpus: 'pilot/p1a/corpus', out: 'pilot/p1b/out/ref-run', only: null, timing: false };
  const boolFlags = new Set(['timing']); // 布尔开关：出现在 argv 中即为真，不取值
  const valueFlags = new Set(['corpus', 'out', 'only', 'scenarios']); // --scenarios 是 --only 的等价别名
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    const k = arg.replace(/^--/u, '');
    // A6：未知选项一律报错（fail-closed），不得静默跑全量
    if (!arg.startsWith('--') || !(boolFlags.has(k) || valueFlags.has(k))) {
      process.stderr.write(`未知选项: ${arg.startsWith('--') ? `--${k}` : arg}\n`);
      process.exit(2);
    }
    if (boolFlags.has(k)) {
      out[k] = true;
      continue;
    }
    const v = argv[i + 1];
    i += 1;
    if (k === 'only' || k === 'scenarios') out.only = String(v).split(',').map((x) => x.trim()).filter(Boolean);
    else out[k] = v;
  }
  return out;
}

if (isMain(import.meta.url)) {
  const args = parseArgs(process.argv);
  const scenarios = loadCorpus(args.corpus);
  const report = runReference(scenarios, { only: args.only, timing: args.timing });
  const dir = writeReport(report, args.out);
  const { gold, accept, hold, reject } = report.totals;
  process.stdout.write(`参考集重跑完成：场景 ${report.scenarioCount} / gold ${gold}\n`);
  process.stdout.write(`  accept ${accept} / hold ${hold} / reject ${reject}（accept 率 ${(report.acceptRate * 100).toFixed(2)}%）\n`);
  process.stdout.write(`  行分布 ${JSON.stringify(report.rowHistogram)}\n`);
  process.stdout.write(`  reject 首规则 ${JSON.stringify(report.rejectRulesHit)}\n`);
  if (report.violationsByCode && Object.keys(report.violationsByCode).length > 0) {
    process.stdout.write(`  违规分布 ${JSON.stringify(report.violationsByCode)}\n`);
  }
  if (args.timing) process.stdout.write(`  timing ${JSON.stringify(report.timing)}\n`);
  process.stdout.write(`  产物 ${dir}\n`);
}
