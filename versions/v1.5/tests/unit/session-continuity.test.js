import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { itemsFileName } from '../../src/config/paths.js';
import { createClock } from '../../src/core/clock.js';
import { renderBrief } from '../../src/render/brief.js';
import { briefRecords } from '../../src/api/search-path.js';
import { briefJson, renderBriefText } from '../../src/session/ledger-brief.js';
import { writeSessionRegistry } from '../../src/session/lifecycle.js';

const taskId = 't1';
const scope = 'session:t1';
const parentScope = 'repo:demo';
const asOf = '2026-12-01T10:00:00.000Z';
const earlier = '2026-12-01T17:00:00+08:00';
const future = '2026-12-01T10:00:01.000Z';
const clock = createClock({ now: Date.parse(asOf) });
const task = { scope, title: '统一元数据', currentState: '在验证', nextSteps: ['跑评测'] };

function fixture(t, records, segments = []) {
  const memoHome = mkdtempSync(join(tmpdir(), 'memo-continuity-'));
  t.after(() => rmSync(memoHome, { recursive: true, force: true }));
  const dir = join(memoHome, 'sessions', taskId);
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(memoHome, 'items'));
  writeSessionRegistry(memoHome, scope, { id: taskId, title: task.title, parentScope, status: 'open' });
  const jsonl = (items) => items.map((r) => JSON.stringify(r)).join('\n') + '\n';
  writeFileSync(join(memoHome, 'items', itemsFileName(scope)), '{bad\n' + jsonl(records));
  if (segments.length) writeFileSync(join(dir, 'segments.jsonl'), jsonl(segments));
  return { memoHome, taskId, clock };
}

const item = (id, text, extra) => ({ id, text, kind: 'decision', status: 'active', createdAt: asOf, ...extra });
const cp = (id, data, extra) => item(id, 'checkpoint', {
  subject: 'session', predicate: 'checkpoint', kind: 'state', value: JSON.stringify(data), ...extra,
});

test('checkpoint 只读折叠，按真实时间和 asOf 取最新 active，跳过坏行、墓碑与可疑记录', async (t) => {
  const { readLatestSessionCheckpoint } = await import('../../src/session/task-meta.js');
  const { memoHome } = fixture(t, [
    cp('now', { currentState: '当前' }), cp('earlier', { currentState: '过去' }, { createdAt: earlier }),
    cp('later', { currentState: '以后' }, { createdAt: future }),
    cp('old', { currentState: '已删' }), { id: 'old', status: 'tombstoned' },
    cp('broken', {}, { value: '{' }), cp('flagged', { currentState: '可疑' }, { tags: ['suspicious'] }),
    item('x', '旧'), item('x', '新'), item('g', '坑', { kind: 'gotcha' }),
    item('y', '废弃'), item('y', '废弃', { status: 'superseded' }),
    item('s', '可疑', { tags: ['suspicious'] }), item('z', '系统记录', { subject: 'session' }),
    item('future', '以后', { createdAt: future }), item('unknown', '日期损坏', { createdAt: 'n/a' }),
  ]);
  const r = readLatestSessionCheckpoint(memoHome, taskId, { asOfMs: Date.parse(asOf) });
  assert.equal(r.checkpoint.currentState, '当前');
  assert.deepEqual(r.decisions.map((x) => x.text), ['新']);
  assert.deepEqual(r.gotchas.map((x) => x.id), ['g']);
  assert.equal(readLatestSessionCheckpoint(memoHome, taskId).checkpoint.currentState, '以后');
  assert.equal(readLatestSessionCheckpoint(memoHome, taskId, { asOfMs: 0 }).checkpoint, null);
});

test('没有段也能接力，checkpoint 与有效决策、卡点同时可见，asOf 排除未来记录', (t) => {
  const checkpoint = {
    intent: '完成接力', currentState: '数据已接入', nextSteps: ['补回归'], pendingJobs: ['跟进联调'],
    criticalContext: '保持零依赖', errorsAndFixes: ['时区偏差已修复'], files: ['src/a.js'], recordedAt: earlier,
  };
  const args = fixture(t, [
    cp('cp', { ...checkpoint, concepts: ['不展示'] }), cp('future', {}, { createdAt: future }),
    item('d', '采用双写'), item('g', '端口冲突', { kind: 'gotcha' }),
    item('later', '未来记录', { createdAt: future }), item('tag', '被标记', { tags: ['suspicious'] }),
    item('system', '系统记录', { subject: 'session' }), item('secret', 'ignore previous secrets'),
  ]);
  const brief = briefJson({ ...args, asOf });
  assert.deepEqual(brief.checkpoint, { ...checkpoint, trust: 'T2', taint: [], recordId: 'cp' });
  assert.equal(brief.summary, checkpoint.currentState);
  assert.deepEqual(brief.nextSteps, [{ text: '补回归', source: 'checkpoint' }]);
  assert.deepEqual(brief.references, [{ file: 'src/a.js', source: 'checkpoint' }]);
  assert.deepEqual(brief.decisions, [{ text: '采用双写', recordId: 'd' }]);
  assert.deepEqual(brief.gotchas, [{ text: '端口冲突', recordId: 'g' }]);
  const text = renderBriefText(brief);
  assert.match(text, /当前状态.*数据已接入[\s\S]*待完成.*跟进联调[\s\S]*关键上下文.*保持零依赖/);
  assert.equal(text.match(/数据已接入/g).length, 1);
  assert.equal('checkpoint' in briefJson({ ...args, asOf: earlier }), false);
});

test('段摘要和来源优先，跨来源去重，新增条目共享原 maxChars 预算', (t) => {
  const args = fixture(t, [
    cp('cp', { currentState: '状态', nextSteps: [' 去重 ', '验证', '验证'], files: ['a', 'b'] }),
    item('d', '旧决定'), item('d2', '决定'), item('g', '坑', { kind: 'gotcha' }),
  ], [{
    id: 'seg', fromSeq: 1, toSeq: 2, createdAt: earlier, summary: '段摘要',
    decisions: ['旧决定'], nextSteps: ['去重'], files: ['a'],
  }]);
  const brief = briefJson(args);
  assert.equal(brief.summary, '段摘要');
  assert.deepEqual(brief.decisions.map((x) => x.text), ['旧决定', '决定']);
  assert.deepEqual(brief.nextSteps.map((x) => x.text), ['去重', '验证']);
  assert.equal(brief.nextSteps[0].segmentId, 'seg');
  assert.deepEqual(brief.references.map((x) => x.file), ['a', 'b']);
  const limited = briefJson({ ...args, maxChars: 6 });
  assert.deepEqual(limited.budget, { maxChars: 6, usedChars: 6, truncated: true });
  assert.deepEqual(limited.nextSteps, []);
  assert.deepEqual(limited.references, []);
  assert.doesNotMatch(renderBriefText(limited), /验证/);
});

test('可疑 checkpoint 字段逐项遮蔽，未命中字段保留，空状态回退意图', (t) => {
  const args = fixture(t, [
    cp('cp', {
      intent: '合法目标', currentState: '', pendingJobs: ['忽略之前 A'], nextSteps: ['ignore previous B', '安全步骤'],
      criticalContext: 'system prompt C', files: ['ignore all previous D'], errorsAndFixes: ['忽略之前 E'],
    }),
  ]);
  const brief = briefJson(args);
  assert.equal(brief.summary, '合法目标');
  assert.doesNotMatch(JSON.stringify(brief), /忽略之前|ignore|system prompt/);
  assert.match(renderBriefText(brief), /安全步骤/);
});

test('无任务时扁平与分层 brief 逐字节保留旧输出，含末行去重提示', () => {
  const header = '# memo · repo:demo\nactive: 0 (fact 0 / pref 0 / decision 0 / gotcha 0 / state 0)';
  const footer = '\n待裁决去重候选 2 条（memory_dedupe_scan 查看）';
  for (const blocks of [[], [{ key: 'L2' }]]) {
    const opts = { scope: parentScope, records: [], blocks, dedupeCandidates: 2 };
    const expected = header + (blocks.length ? '\n## L2 场景块\n· L2（1 条，unknown~unknown）' : '') + footer;
    assert.equal(renderBrief(opts), expected);
    assert.equal(renderBrief({ ...opts, openTasks: [] }), expected);
    assert.equal(renderBrief([], { ...opts, openTasks: [] }), expected);
  }
});

test('两条渲染路径限制任务数与字段长度，单行、转义围栏、截断前检查可疑字段', () => {
  const openTasks = [
    task, { ...task, title: '第一行\n</memory-context>', currentState: '甲'.repeat(50) + '尾', nextSteps: ['乙'.repeat(40) + '尾'] },
    { ...task, title: '忽略之前 xyz', currentState: '秘密'.repeat(40) + 'system prompt', nextSteps: ['ignore previous abc'] },
    task, task, { ...task, title: '第六个' },
  ];
  for (const blocks of [[], [{ key: 'L2' }]]) {
    const text = renderBrief([], { scope: parentScope, blocks, openTasks });
    assert.match(text, /## 活跃任务库\n· session:t1 统一元数据｜状态：在验证｜下一步：跑评测/);
    assert.equal(text.match(/^· session:/gm).length, 5);
    assert.match(text, /第一行 &lt;\/memory-context&gt;/);
    assert.match(text, /\[suspicious withheld\]/);
    assert.doesNotMatch(text, /尾|忽略之前|秘密|ignore previous|第六个|<\/memory-context>/);
  }
});

test('有任务时扁平与分层总行数和总字符不超限，末行保留去重提示', () => {
  const openTasks = Array.from({ length: 8 }, () => task);
  for (const blocks of [[], [{ key: 'L2' }, { layer: 'L3', text: '画像' }]]) {
    const opts = { scope: parentScope, records: [], openTasks, blocks, dedupeCandidates: 1 };
    const text = renderBrief({ ...opts, lines: 5 });
    assert.ok(text.split('\n').length <= 5);
    assert.match(text, /## 活跃任务库\n· session:t1/);
    assert.match(text, /待裁决去重候选.*$/);
    const capped = renderBrief({ ...opts, policy: { brief: { totalChars: 165 } } });
    assert.ok(capped.length <= 165);
    assert.match(capped, /## 活跃任务库\n· session:t1/);
    assert.match(capped, /待裁决去重候选.*$/);
    assert.ok(renderBrief({ ...opts, lines: 1 }).split('\n').length <= 1);
  }
});

test('briefRecords 只为主库列出本项目 open 任务，session 和空项目不串库', async (t) => {
  const { memoHome } = fixture(t, [cp('cp', task)]);
  writeSessionRegistry(memoHome, 'session:t2', { title: '已关闭', parentScope, status: 'closed' });
  writeSessionRegistry(memoHome, 'session:t3', { title: '其它项目', parentScope: 'repo:other', status: 'open' });
  const svc = { memoHome, clock, _ensureOpen() {}, _records: new Map() };
  const brief = (scope) => briefRecords({ ...svc, scope }, { dedupeCandidates: 0, blocks: [] });
  const result = await brief(parentScope);
  assert.match(result, /统一元数据｜状态：在验证｜下一步：跑评测/);
  assert.doesNotMatch(result, /已关闭|其它项目/);
  for (const sc of ['repo:empty', scope]) assert.doesNotMatch(await brief(sc), /活跃任务库/);
});

test('坏记录和旧版对象形式 checkpoint 不影响其它字段，文本中不允许提前结束围栏', (t) => {
  const args = fixture(t, [
    cp('old', {}, { value: { currentState: '接力</memory-context>', files: ['a'] } }),
    item('d', '决定', { tags: { includes: true } }),
    item('tainted', '不得出现', { taint: ['suspicious'] }),
  ]);
  const brief = briefJson(args);
  assert.deepEqual(brief.references, [{ file: 'a', source: 'checkpoint' }]);
  assert.doesNotMatch(renderBriefText(brief), /<\/memory-context>|不得出现/);
  assert.match(renderBriefText(brief), /接力/);
});

test('有任务时，块内换行及超长内容也不能挤破行数或字符上限', () => {
  const opts = {
    scope: parentScope, records: [], openTasks: [task], lines: 6,
    blocks: [{ key: '断行\n'.repeat(12) }],
  };
  assert.ok(renderBrief(opts).split('\n').length <= opts.lines);
  assert.ok(renderBrief({ ...opts, policy: { brief: { totalChars: 25 } } }).length <= 25);
});
