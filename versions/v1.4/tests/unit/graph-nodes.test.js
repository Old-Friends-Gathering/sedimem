// tests/unit/graph-nodes.test.js — 图谱节点聚合（裁决 60 / issue #61）
// 起因：实测 118 条记录的图里 51% 节点与别人重名（同 subject 写 7 条 = 7 个一样的标签）。
// 现在同 subject 合并成一个点，用 count + predicates 表达「一个主题的多条记录」。

import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createMemoryService } from '../../src/api/service.js';
import { apiGraph } from '../../src/web/api/read.js';
import { createAuthedWebServer as createWebServer, installAuthFetch } from '../support/web-auth.js';

// B4：所有 /api/* 需要会话 token；本垫片对登记过的 server 自动补 Authorization（非 GET 再补同源 Origin）
installAuthFetch();

async function setup() {
  const memoHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'memo-graph-'));
  const service = await createMemoryService({ memoHome, scope: 'repo:g', cwd: memoHome });
  const web = await createWebServer({ memoHome, scope: 'repo:g', service, port: 0, includeUi: false });
  return {
    memoHome,
    service,
    base: web.url,
    async close() {
      await web.close();
      await service.close?.();
      await fsp.rm(memoHome, { recursive: true, force: true });
    },
  };
}

test('同 subject 聚合：count / predicates / label 用 title', async () => {
  const ctx = await setup();
  try {
    // 同一主题 3 条（不同 predicate），其中一条给 title
    await ctx.service.write({ text: '端口 8080', kind: 'fact', subject: 'svc', predicate: 'port', value: '8080', source: { agent: 'test' } });
    await ctx.service.write({ text: '超时 30s', kind: 'fact', subject: 'svc', predicate: 'timeout', value: '30s', source: { agent: 'test' } });
    await ctx.service.write({ text: '重试 3 次', kind: 'fact', subject: 'svc', predicate: 'retry', value: '3', source: { agent: 'test' } });
    // 另一个主题，带 title
    await ctx.service.write({ text: '真相层只追加', kind: 'fact', subject: 'truth', predicate: 'storage', value: 'jsonl', title: '真相层是追加写的 JSONL', source: { agent: 'test' } });

    const g = await (await fetch(`${ctx.base}api/graph?limit=300&days=90`)).json();
    assert.equal(g.ok, true);

    const svc = g.nodes.filter((n) => n.subject === 'svc');
    assert.equal(svc.length, 1, '同 subject 应只出现一个节点');
    assert.equal(svc[0].count, 3);
    assert.deepEqual([...svc[0].predicates].sort(), ['port', 'retry', 'timeout']);
    assert.equal(svc[0].label, 'svc', '没有 title 时退回 subject');

    const truth = g.nodes.find((n) => n.subject === 'truth');
    assert.equal(truth.label, '真相层是追加写的 JSONL', '有 title 时 label 用 title');

    // 聚合后不应出现自环边
    for (const e of g.edges ?? []) assert.notEqual(e.from, e.to);
    // 采样信息带上「记录数」，与「节点数」区分开
    assert.equal(g.sampled.records, 4);
    assert.ok(g.sampled.shown <= 2);
  } finally {
    await ctx.close();
  }
});

test('不同 subject 不合并；非结构化每条独立成点', async () => {
  const ctx = await setup();
  try {
    await ctx.service.write({ text: 'A 事实', kind: 'fact', subject: 'alpha', predicate: 'p', value: '1', source: { agent: 'test' } });
    await ctx.service.write({ text: 'B 事实', kind: 'fact', subject: 'beta', predicate: 'p', value: '2', source: { agent: 'test' } });
    await ctx.service.write({ text: '自由文本一，讲的是部署', kind: 'fact', source: { agent: 'test' } });
    await ctx.service.write({ text: '自由文本二，讲的是门禁', kind: 'fact', source: { agent: 'test' } });

    const g = await (await fetch(`${ctx.base}api/graph?limit=300&days=90`)).json();
    const structured = g.nodes.filter((n) => n.subject !== 'text');
    assert.equal(structured.length, 2);
    const unstruct = g.nodes.filter((n) => n.subject === 'text');
    assert.equal(unstruct.length, 2, '非结构化没有 subject 可聚合，必须各自成点');
    assert.equal(unstruct[0].count, 1);
    assert.ok(unstruct.every((n) => n.label && !n.label.includes('text')));
  } finally {
    await ctx.close();
  }
});

test('disputed-with 边：同 slot 的 active + disputed 各自成点后成边（#292）', async () => {
  const ctx = await setup();
  try {
    // 数据形态（#292 排查结论）：subject 传字面 'text' + 真实 predicate——
    //   写入口径（hygiene/write-gate）里它不是 unstructured（isUnstructured 要求 subject
    //   与 predicate 归一化后都是 'text'），同 slot 异值且新值更小 → 走 2d 冲突裁决 → disputed；
    //   图谱聚合口径（裁决 60）里 subject === 'text' 视为非结构化 → 各自成点（R:<id>），
    //   两条同 slot 记录落在不同节点，disputed-with 边才不会被 a === b 跳掉。
    //   纯自由文本（text/text）走 2c 永不 disputed；同真实 subject 的记录会聚成同一个
    //   AGG 点，边同样画不出来——其余数据形态下这条边不可达（见 FIX-2 报告）。
    const w1 = await ctx.service.write({ text: 'web tier runs redis six', kind: 'fact', subject: 'text', predicate: 'cache', value: '6', source: { agent: 'test' } });
    const w2 = await ctx.service.write({ text: 'queue bus holds rabbit three', kind: 'fact', subject: 'text', predicate: 'cache', value: '3', source: { agent: 'test' } });
    assert.equal(w1.action, 'created');
    assert.equal(w2.action, 'disputed', '前提：同 slot 异值且新值更小 → disputed');

    const g = await (await fetch(`${ctx.base}api/graph?limit=300&days=90`)).json();
    assert.equal(g.ok, true);
    const nodeById = new Map(g.nodes.map((n) => [n.id, n]));
    const dw = g.edges.filter((e) => e.type === 'disputed-with');
    assert.equal(dw.length, 1, `应恰有一条 disputed-with 边（现有边：${JSON.stringify(g.edges)}）`);
    const na = nodeById.get(dw[0].from);
    const nb = nodeById.get(dw[0].to);
    assert.ok(na && nb, 'disputed-with 两端必须是已存在的节点');
    assert.notEqual(dw[0].from, dw[0].to, '两端必须是不同节点（各自成点）');
    const ids = new Set([na, nb].flatMap((n) => (n.chain ?? []).map((c) => c.id)));
    assert.ok(ids.has(w1.record.id), '边一端应链到 active 记录');
    assert.ok(ids.has(w2.record.id), '边另一端应链到 disputed 记录');
    const statuses = [na.status, nb.status].sort();
    assert.deepEqual(statuses, ['active', 'disputed'], '两端节点一个是 active、一个是 disputed');
  } finally {
    await ctx.close();
  }
});

test('apiGraph：单条 get 抛错不拖垮请求，失败的记录走回退分支（#292）', async () => {
  // 直调 apiGraph + stub service：一条 get 抛错（库已关 / 读取出错的形态），其余照常。
  // 修复前：get 的 Promise 不被 await——rejected Promise 进了 fullById 又无人接，
  // unhandledRejection 直接把测试进程打红；修复后：逐条 try/catch，失败等同「取不到」，
  // 该记录不进 fullById（与修复前「恒走回退分支」的容错语义一致），图谱照常返回。
  // apiGraph 的 days 窗口按真实 Date.now() 截（不可注入）：createdAt 必须相对真实时刻，
  // 写死日期的话窗口一过（写死日 + 90 天）两条记录就都不成点。
  const minuteAgo = Date.now() - 60_000;
  const recActive = {
    id: 'rec-active', status: 'active', kind: 'fact', subject: 'text', predicate: 'cache',
    value: '6', text: 'web tier runs redis six', createdAt: new Date(minuteAgo).toISOString(), hits: 0, scope: 'repo:stub',
  };
  const recDisputed = {
    id: 'rec-disputed', status: 'disputed', kind: 'fact', subject: 'text', predicate: 'cache',
    value: '3', text: 'queue bus holds rabbit three', createdAt: new Date(minuteAgo + 1000).toISOString(), hits: 0, scope: 'repo:stub',
  };
  const stub = {
    scope: 'repo:stub',
    exportRecords: async () => ({ records: [recActive, recDisputed], total: 2, limited: false }),
    get: async (id) => {
      if (id === 'rec-disputed') throw new Error('simulated read failure');
      return recActive;
    },
    events: async () => ({ events: [] }),
    dedupeScan: async () => ({ clusters: [], totalClusters: 0 }),
  };
  const g = await apiGraph(stub, new URLSearchParams('limit=300&days=90'));
  assert.ok(Array.isArray(g.nodes) && g.nodes.length === 2, '两条记录都成点，请求不因单条 get 失败而失败');
  assert.equal(g.edges.filter((e) => e.type === 'disputed-with').length, 0, 'disputed 记录取不到 → 不出 disputed-with 边（回退分支）');
  assert.ok(g.nodes.every((n) => (n.predicates ?? []).includes('cache')), '可读记录的 predicate 仍进节点详情');
});

test('supersedes 边（记录自身字段来源）：事件流不可读时仍恰有一条（#295）', async () => {
  const ctx = await setup();
  try {
    // 用非结构化记录（不传 subject）：supersede 会继承旧记录的 subject，同 subject 的两条记录
    // 会聚成同一个 AGG 节点（a === b 被跳过），这条边就画不出来了；非结构化各自成点（R:<id>）。
    const w1 = await ctx.service.write({ text: '部署端口原来是 8080', kind: 'fact', source: { agent: 'test' } });
    const sup = await ctx.service.supersede({ oldId: w1.record.id, value: '9090', text: '部署端口改成 9090', source: { agent: 'test' } });
    assert.equal(sup.record.supersedes, w1.record.id, '前提：新记录带 supersedes 字段');
    // 事件流不可读（#295 场景）：supersedes 边只能靠记录自身的 supersedes 字段画出来
    ctx.service.events = async () => { throw new Error('simulated events unreadable'); };
    const g = await (await fetch(`${ctx.base}api/graph?limit=300&days=90`)).json();
    assert.equal(g.ok, true);
    const supEdges = g.edges.filter((e) => e.type === 'supersedes');
    assert.equal(supEdges.length, 1, `应恰有一条 supersedes 边（现有边：${JSON.stringify(g.edges)}）`);
    const nodeByRecordId = new Map();
    for (const n of g.nodes) for (const c of n.chain ?? []) nodeByRecordId.set(c.id, n.id);
    assert.equal(supEdges[0].from, nodeByRecordId.get(w1.record.id), 'from 应是旧记录所在节点');
    assert.equal(supEdges[0].to, nodeByRecordId.get(sup.record.id), 'to 应是新记录所在节点');
    assert.notEqual(supEdges[0].from, supEdges[0].to, '两端必须是不同节点');
  } finally {
    await ctx.close();
  }
});

test('supersedes 边：事件流可读时记录字段与审计事件两路去重，仍恰一条（#295）', async () => {
  const ctx = await setup();
  try {
    const w1 = await ctx.service.write({ text: '缓存阈值原来是 0.85', kind: 'fact', source: { agent: 'test' } });
    const sup = await ctx.service.supersede({ oldId: w1.record.id, value: '0.80', text: '缓存阈值改成 0.80', source: { agent: 'test' } });
    // 事件流可读：op=supersede 事件（id=旧 id，detail.by=新 id）与记录自身 supersedes 字段指向同一条边，
    // 共用同一个 seen 去重 → 不能翻倍。
    const g = await (await fetch(`${ctx.base}api/graph?limit=300&days=90`)).json();
    assert.equal(g.ok, true);
    const supEdges = g.edges.filter((e) => e.type === 'supersedes');
    assert.equal(supEdges.length, 1, `应恰有一条 supersedes 边，不得因两路来源重复（现有边：${JSON.stringify(g.edges)}）`);
    const nodeByRecordId = new Map();
    for (const n of g.nodes) for (const c of n.chain ?? []) nodeByRecordId.set(c.id, n.id);
    assert.equal(supEdges[0].from, nodeByRecordId.get(w1.record.id));
    assert.equal(supEdges[0].to, nodeByRecordId.get(sup.record.id));
  } finally {
    await ctx.close();
  }
});
