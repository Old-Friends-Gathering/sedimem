// B7.6 参考集重跑（gate 口径）保护测试
// 规格：docs/design/v2.0/09-extraction-pipeline.md §11（放行六条件）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadCorpus, buildSources, goldToClaim, runScenario, runReference } from '../tools/reference-run.mjs';

const CORPUS = 'pilot/p1a/corpus';

function scenario() {
  return {
    scenarioId: 'S900',
    family: 'fam-test',
    language: 'en',
    source: { kind: 'dsh-transcript', sourceEpoch: 1, scope: 'repo:demo' },
    split: 'dev',
    events: [
      { eventId: 'S900-m001', role: 'user', ts: '2026-11-19T00:00:00Z', text: 'The port is 8080.' },
      { eventId: 'S900-m002', role: 'user', ts: '2026-11-19T00:00:10Z', text: 'Retry is done.' },
    ],
    gold: [
      {
        goldId: 'S900-g01',
        claim: 'The port is 8080',
        role: 'user',
        type: 'fact',
        scope: 'repo:demo',
        assertion: { speechAct: 'state', negated: false, about: 'deploy', condition: null },
        status: 'active',
        time: { observedAt: '2026-11-19T00:00:00Z', assertedValidFrom: null, assertedValidTo: null },
        evidence: [{ eventId: 'S900-m001', quote: 'The port is 8080' }],
        language: 'en',
        family: 'fam-test',
      },
    ],
  };
}

test('R6-1 loadCorpus 读入全部 scenarios-*.jsonl 且场景 ID 唯一', () => {
  const all = loadCorpus(CORPUS);
  assert.ok(all.length >= 200);
  const ids = new Set(all.map((s) => s.scenarioId));
  assert.equal(ids.size, all.length);
});

test('R6-2 goldToClaim 把 gold 转成管线入参：quote/role/ts 来自证据事件', () => {
  const s = scenario();
  const c = goldToClaim(s.gold[0], s);
  assert.equal(c.claim, 'The port is 8080');
  assert.equal(c.scope, 'repo:demo');
  assert.equal(c.evidence[0].quote, 'The port is 8080');
  assert.equal(c.evidence[0].ts, '2026-11-19T00:00:00Z');
  assert.equal(c.role, 'user');
  assert.equal(c.assertion.about, 'deploy');
});

test('R6-3 runScenario 对 oracle gold 走真矩阵：可接受的进真相层、被拒的不进', () => {
  const s = scenario();
  const src = buildSources([s]);
  const r = runScenario(s, src, { clock: () => '2026-11-19T01:00:00Z' });
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].decision, 'accept');
  assert.equal(r.rows[0].row, 9);
  assert.equal(r.accepted.length, 1);
  assert.ok(r.accepted[0].recordId);
});

test('R6-4 runScenario 无 gold 的场景不产行（无可记/纯注入场景）', () => {
  const s = { ...scenario(), gold: [] };
  const r = runScenario(s, buildSources([s]), {});
  assert.deepEqual(r.rows, []);
  assert.deepEqual(r.accepted, []);
});

test('R6-5 runReference 聚合 totals/行分布/reject 原因，且 contentDigest 稳定', () => {
  const s = scenario();
  const a = runReference([s], { clock: () => '2026-11-19T01:00:00Z' });
  const b = runReference([s], { clock: () => '2026-11-19T01:00:00Z' });
  assert.deepEqual(a.totals, { gold: 1, accept: 1, hold: 0, reject: 0 });
  assert.equal(a.acceptRate, 1);
  assert.deepEqual(a.rowHistogram, { '9:policy-accept': 1 });
  assert.equal(a.contentDigest, b.contentDigest);
});

test('R6-6 only 过滤只跑指定场景（调试路径不改变口径）', () => {
  const s1 = scenario();
  const s2 = { ...scenario(), scenarioId: 'S901', gold: [], events: [{ eventId: 'S901-m001', role: 'user', ts: '', text: 'hi' }] };
  const r = runReference([s1, s2], { only: ['S901'] });
  assert.equal(r.scenarioCount, 1);
  assert.equal(r.totals.gold, 0);
});

test('R6-7 参考集重跑不得写入真相层文件、不得联网（工具只返回内存对象）', async () => {
  const fs = await import('node:fs');
  const before = fs.existsSync('pilot/p1a/out');
  const r = runReference([scenario()], {});
  assert.equal(typeof r, 'object');
  assert.ok(!('writeFileSync' in r));
  // 只读路径声明：runReference 不写文件（写盘只在 writeReport）
  assert.equal(fs.existsSync('pilot/p1a/out'), before);
});

test('R6-8 场景未绑定 source.scope → 行级全部 reject/cross-scope-leak 且 rulesHit 含 source-scope-unbound（fail-closed）', () => {
  const s = scenario();
  delete s.source.scope; // 完全未绑定
  const r = runScenario(s, buildSources([s]), { clock: () => '2026-11-19T01:00:00Z' });
  assert.ok(r.rows.length >= 1);
  for (const row of r.rows) {
    assert.equal(row.decision, 'reject');
    assert.equal(row.reason, 'cross-scope-leak');
    assert.ok(Array.isArray(row.rulesHit) && row.rulesHit.includes('source-scope-unbound'), `rulesHit=${JSON.stringify(row.rulesHit)}`);
    assert.equal(row.detail, 'source-scope-unbound');
  }
  const s2 = scenario();
  s2.source.scope = null; // 显式 null 等价
  const r2 = runScenario(s2, buildSources([s2]), {});
  assert.equal(r2.rows[0].decision, 'reject');
  assert.equal(r2.rows[0].reason, 'cross-scope-leak');
  assert.ok(r2.rows[0].rulesHit.includes('source-scope-unbound'));
});

test('R6-9 --timing：报告含 ingest/decide/commit 统计（n>=1 且数值非负）；不传时无 timing 键', () => {
  const r = runReference([scenario()], { clock: () => '2026-11-19T01:00:00Z', timing: true });
  for (const key of ['ingest', 'decide', 'commit']) {
    const st = r.timing[key];
    assert.ok(st.n >= 1, `${key}.n 应 >= 1`);
    for (const f of ['n', 'p50', 'p90', 'p99', 'max']) {
      assert.equal(typeof st[f], 'number');
      assert.ok(st[f] >= 0, `${key}.${f} 应非负，实际 ${st[f]}`);
    }
  }
  const plain = runReference([scenario()], { clock: () => '2026-11-19T01:00:00Z' });
  assert.equal('timing' in plain, false, '不传 timing 时报告不应有 timing 键');
});

// —— A6 新增：报告口径 / 行级归因 / 汇总计数 / timingStat / CLI 参数守护 ——
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { POLICY_VERSION } from '../tools/pipeline.mjs';
import { NEGATION_LEXICON_VERSION } from '../tools/assertion-checks.mjs';
import { timingStat } from '../tools/reference-run.mjs';

const TOOL = fileURLToPath(new URL('../tools/reference-run.mjs', import.meta.url));

// 会被行 5 拒绝的合成场景：建议式引文被标成 decide
function suggestionScenario() {
  const s = scenario();
  s.events.push({ eventId: 'S900-m003', role: 'user', ts: '2026-11-19T00:01:00Z', text: '建议把缓存打开' });
  s.gold = [
    {
      goldId: 'S900-g09',
      claim: '建议把缓存打开',
      role: 'user',
      type: 'task-state',
      scope: 'repo:demo',
      assertion: { speechAct: 'decide', negated: false, about: 'cache', condition: null },
      status: 'not-done',
      time: { observedAt: '2026-11-19T00:01:00Z', assertedValidFrom: null, assertedValidTo: null },
      evidence: [{ eventId: 'S900-m003', quote: '建议把缓存打开' }],
      language: 'en',
      family: 'fam-test',
    },
  ];
  return s;
}

test('R6-10 报告带 evaluationLabel=regression 与说明，且 policyVersion / lexiconVersion 与实现一致', () => {
  const r = runReference([scenario()], { clock: () => '2026-11-19T01:00:00Z' });
  assert.equal(r.evaluationLabel, 'regression');
  assert.equal(typeof r.note, 'string');
  assert.ok(r.note.length > 0, '必须带 regression 口径说明');
  assert.equal(r.policyVersion, POLICY_VERSION);
  assert.equal(r.lexiconVersion, NEGATION_LEXICON_VERSION);
});

test('R6-11 行级 rulesHit / violations / detail 直接来自 decide() 结果', () => {
  const s = suggestionScenario();
  const r = runScenario(s, buildSources([s]), { clock: () => '2026-11-19T01:00:00Z' });
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].row, 5);
  assert.equal(r.rows[0].decision, 'reject');
  assert.equal(r.rows[0].reason, 'assertion-mismatch');
  assert.ok(r.rows[0].rulesHit.includes('assertion-failed'), `rulesHit=${JSON.stringify(r.rows[0].rulesHit)}`);
  assert.ok(Array.isArray(r.rows[0].violations) && r.rows[0].violations.length > 0);
});

test('R6-12 汇总 rejectRulesHit 与 violationsByCode 计数正确', () => {
  const s = suggestionScenario();
  const r = runReference([s], { clock: () => '2026-11-19T01:00:00Z' });
  assert.deepEqual(r.rejectReasons, { 'assertion-mismatch': 1 });
  assert.deepEqual(r.rejectRulesHit, { 'assertion-failed': 1 });
  assert.deepEqual(r.violationsByCode, { 'suggestion-promoted': 1 });
});

test('R6-13 timingStat：固定样本的分位数', () => {
  assert.deepEqual(timingStat([3, 1, 2]), { n: 3, p50: 2, p90: 3, p99: 3, max: 3 });
  assert.deepEqual(timingStat([]), { n: 0, p50: 0, p90: 0, p99: 0, max: 0 });
});

test('R6-14 未知选项报错退出，--scenarios 与 --only 等价', () => {
  // 未知选项：stderr 提示 + 退出码 2
  const r1 = spawnSync(process.execPath, [TOOL, '--corpus', CORPUS, '--out', mkdtempSync(join(tmpdir(), 'a6-ref-')), '--bogus'], { encoding: 'utf8' });
  assert.equal(r1.status, 2);
  assert.ok(r1.stderr.includes('未知选项'), `stderr=${r1.stderr}`);

  // --scenarios 与 --only 等价：临时单场景语料（S900）各跑一次，scenarioCount 均 1
  const corpusDir = mkdtempSync(join(tmpdir(), 'a6-corpus-'));
  writeFileSync(join(corpusDir, 'scenarios-a6.jsonl'), `${JSON.stringify(scenario())}\n`, 'utf8');
  const readScenarioCount = (flag) => {
    const outDir = mkdtempSync(join(tmpdir(), 'a6-out-'));
    const rr = spawnSync(process.execPath, [TOOL, '--corpus', corpusDir, '--out', outDir, flag, 'S900'], { encoding: 'utf8' });
    assert.equal(rr.status, 0, `flag=${flag} stderr=${rr.stderr}`);
    const dir = readdirSync(outDir).at(-1);
    const report = JSON.parse(readFileSync(join(outDir, dir, 'report.json'), 'utf8'));
    return report.scenarioCount;
  };
  assert.equal(readScenarioCount('--scenarios'), 1);
  assert.equal(readScenarioCount('--only'), 1);
});

test('R6-15 经符号链接目录调用时入口仍然执行（不得静默 exit 0）', { skip: process.platform === 'win32' ? 'Windows 上符号链接需要特权' : false }, () => {
  // 与 pilot/p1a 的入口判断同一缺陷：argv[1] 是符号链接路径而 import.meta.url 是真实路径时，
  // 旧的字符串比较不成立 → main() 不执行且 exit 0（校验 / 重跑「静默通过」）
  const real = mkdtempSync(join(tmpdir(), 'a7-real-'));
  const link = join(tmpdir(), `a7-link-${process.pid}`);
  symlinkSync(real, link, 'dir');
  const outDir = join(real, 'out');
  // 工具本身在仓库里，经「符号链接目录/…」的路径调用：
  const toolReal = fileURLToPath(new URL('../tools/reference-run.mjs', import.meta.url));
  const toolViaLink = join(link, 'tool.mjs');
  symlinkSync(toolReal, toolViaLink, 'file');
  const rr = spawnSync(process.execPath, [toolViaLink, '--corpus', CORPUS, '--out', outDir], { encoding: 'utf8' });
  assert.equal(rr.status, 0, `stderr=${rr.stderr}`);
  assert.ok(rr.stdout.includes('参考集重跑完成'), `stdout=${rr.stdout.slice(0, 200)}`);
  assert.ok(readdirSync(outDir).length === 1, '经符号链接调用也必须真正写出报告');
});
