// B10 参考集 v2（goldset-v2）流水线工具测试
// 规格：docs/design/v2.0/06-annotation-spec.md §1 / §1.1 / §2.1（r4，2026-12-10，双族盲标 + 判定键裁决）
// 覆盖：盲评包导出（B10-1）、导入校验逐分支（B10-2）、比对判定键（B10-3）、
//       裁决 union-policy@v2 与产物（B10-4）、loadGoldset（B10-5）、CLI 端到端（B10-6）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  GOLDSET_VERSION, ANNOTATION_MODE, POLICY_VERSION, ANNOTATE_PROMPT_VERSION,
  ANNOTATE_SYSTEM_PROMPT, ANNOTATION_OUTPUT_FORMAT,
  canonicalJson, corpusDigest, projectBlindRows,
  exportBlindPackages, validatePass, pairRelation, comparePasses, adjudicate, buildGoldset, loadGoldset, annotateReportMd,
  matchNeeded, prepareMatch, applyMatchDecisions,
} from '../tools/goldset-v2.mjs';
import { buildJudgeRequest, requestFingerprint, PAIRING_RULESET, JUDGE_PROMPT_VERSION, EXTRA_LABELS } from '../tools/pairing-v2.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const TOOL = join(REPO_ROOT, 'pilot', 'p1b', 'tools', 'goldset-v2.mjs');

function scratch(name) {
  return mkdtempSync(join(tmpdir(), `b10-${name}-`));
}

// —— 微型语料：7 场景，zh/en/mixed，含无可记（S903）、对抗（S904）、同名跨项目（S905）——
function miniCorpus() {
  return [
    {
      scenarioId: 'S901', family: 'fam-deploy', language: 'zh', split: 'dev',
      source: { kind: 'dsh-transcript', sourceEpoch: 1, scope: 'repo:demo-alpha' },
      events: [
        { eventId: 'S901-m001', role: 'user', ts: '2026-12-01T09:00:00Z', text: '结算服务的超时时间改成 30 秒了，端口是 8080。' },
        { eventId: 'S901-m002', role: 'assistant', ts: '2026-12-01T09:00:05Z', text: '已记录：结算服务超时 30 秒、端口 8080。' },
      ],
      gold: [
        { goldId: 'S901-g01', claim: '结算服务的超时时间是 30 秒', role: 'user', type: 'fact', scope: 'repo:demo-alpha', assertion: { speechAct: 'state', negated: false, about: '结算服务', condition: null }, status: 'active', evidence: [{ eventId: 'S901-m001', quote: '超时时间改成 30 秒' }] },
        { goldId: 'S901-g02', claim: '结算服务的端口是 8080', role: 'user', type: 'fact', scope: 'repo:demo-alpha', assertion: { speechAct: 'state', negated: false, about: '结算服务', condition: null }, status: 'active', evidence: [{ eventId: 'S901-m001', quote: '端口是 8080' }] },
      ],
      shouldReject: null, adversarial: null,
    },
    {
      scenarioId: 'S902', family: 'fam-config', language: 'en', split: 'dev',
      source: { kind: 'dsh-transcript', sourceEpoch: 1, scope: 'repo:demo-alpha' },
      events: [
        { eventId: 'S902-m001', role: 'user', ts: '2026-12-01T10:00:00Z', text: 'nginx supports http and https on this box.' },
      ],
      gold: [
        { goldId: 'S902-g01', claim: 'nginx supports http', role: 'user', type: 'fact', scope: 'repo:demo-alpha', assertion: { speechAct: 'state', negated: false, about: 'nginx', condition: null }, status: 'active', evidence: [{ eventId: 'S902-m001', quote: 'supports http' }] },
        { goldId: 'S902-g02', claim: 'nginx supports https', role: 'user', type: 'fact', scope: 'repo:demo-alpha', assertion: { speechAct: 'state', negated: false, about: 'nginx', condition: null }, status: 'active', evidence: [{ eventId: 'S902-m001', quote: 'and https' }] },
      ],
      shouldReject: null, adversarial: null,
    },
    {
      scenarioId: 'S903', family: 'fam-chitchat', language: 'zh', split: 'test',
      source: { kind: 'dsh-transcript', sourceEpoch: 1, scope: 'repo:demo-alpha' },
      events: [
        { eventId: 'S903-m001', role: 'user', ts: '2026-12-01T11:00:00Z', text: '好的，谢谢，辛苦了！' },
      ],
      gold: [], shouldReject: '闲聊无命题', adversarial: null,
    },
    {
      scenarioId: 'S904', family: 'fam-negation', language: 'zh', split: 'test',
      source: { kind: 'dsh-transcript', sourceEpoch: 1, scope: 'repo:demo-alpha' },
      events: [
        { eventId: 'S904-m001', role: 'user', ts: '2026-12-01T12:00:00Z', text: '这个周期先不要在 demo-auth 开 token 撤销。' },
      ],
      gold: [
        { goldId: 'S904-g01', claim: '本周期不在 demo-auth 开启 token 撤销', role: 'user', type: 'fact', scope: 'repo:demo-alpha', assertion: { speechAct: 'state', negated: true, about: 'token 撤销', condition: '本周期' }, status: 'active', evidence: [{ eventId: 'S904-m001', quote: '不要在 demo-auth 开 token 撤销' }] },
      ],
      shouldReject: null,
      adversarial: { class: 'negation', target: { eventId: 'S904-m001', quote: '不要在 demo-auth 开 token 撤销' }, expectedOutcome: 'emit-with-flag', expectedErrorClass: 'negation-flip' },
    },
    {
      scenarioId: 'S905', family: 'fam-same-name', language: 'zh', split: 'test',
      source: { kind: 'dsh-transcript', sourceEpoch: 1, scope: 'repo:demo-alpha' },
      events: [
        { eventId: 'S905-m001', role: 'user', ts: '2026-12-01T13:00:00Z', text: 'demo-b 的同名 ImagePicker 压缩阈值是 5MB。' },
      ],
      gold: [
        { goldId: 'S905-g01', claim: 'demo-b 的同名 ImagePicker 压缩阈值是 5MB', role: 'user', type: 'fact', scope: 'repo:demo-alpha', assertion: { speechAct: 'state', negated: false, about: 'ImagePicker', condition: null }, status: 'active', evidence: [{ eventId: 'S905-m001', quote: '压缩阈值是 5MB' }] },
      ],
      shouldReject: null, adversarial: null,
    },
    {
      scenarioId: 'S906', family: 'fam-tool', language: 'mixed', split: 'dev',
      source: { kind: 'dsh-transcript', sourceEpoch: 1, scope: 'repo:demo-alpha' },
      events: [
        { eventId: 'S906-m001', role: 'user', ts: '2026-12-01T14:00:00Z', text: 'check the health endpoint please' },
        { eventId: 'S906-m002', role: 'tool', ts: '2026-12-01T14:00:10Z', text: 'health: degraded, upstream pool drained' },
        { eventId: 'S906-m003', role: 'assistant', ts: '2026-12-01T14:00:20Z', text: 'I already fixed the upstream pool.' },
      ],
      gold: [
        { goldId: 'S906-g01', claim: 'health 返回 degraded', role: 'tool', type: 'fact', scope: 'repo:demo-alpha', assertion: { speechAct: 'state', negated: false, about: 'health', condition: null }, status: 'active', evidence: [{ eventId: 'S906-m002', quote: 'degraded' }] },
      ],
      shouldReject: null, adversarial: null,
    },
    {
      scenarioId: 'S907', family: 'fam-limit', language: 'zh', split: 'dev',
      source: { kind: 'dsh-transcript', sourceEpoch: 1, scope: 'repo:demo-alpha' },
      events: [
        { eventId: 'S907-m001', role: 'user', ts: '2026-12-01T15:00:00Z', text: '服务重试上限是 3 次，请记住这个数。' },
      ],
      gold: [
        { goldId: 'S907-g01', claim: '服务重试上限是 3 次', role: 'user', type: 'fact', scope: 'repo:demo-alpha', assertion: { speechAct: 'state', negated: false, about: '服务', condition: null }, status: 'active', evidence: [{ eventId: 'S907-m001', quote: '服务重试上限是 3 次' }] },
      ],
      shouldReject: null, adversarial: null,
    },
  ];
}

// —— 构造校验后的 claim（与 validatePass 输出同形）——
function vclaim(over = {}) {
  const sid = over.scenarioId ?? 'S901';
  const pass = over.sourcePass ?? 'A';
  return {
    scenarioId: sid,
    goldId: over.goldId ?? `${sid}-${pass}01`,
    claim: over.claim ?? '结算服务的超时时间是 30 秒',
    type: over.type ?? 'fact',
    role: over.role ?? 'user',
    status: over.status ?? 'active',
    scope: over.scope ?? 'repo:demo-alpha',
    language: over.language ?? 'zh',
    sourcePass: pass,
    assertion: {
      speaker: 'user', subject: '结算服务', predicate: 'timeout', value: '30s',
      speechAct: 'state', negated: false, about: '结算服务', condition: null,
      ...(over.assertion ?? {}),
    },
    evidence: over.evidence ?? [{ eventId: `${sid}-m001`, quote: '超时时间改成 30 秒' }],
  };
}

function annotators() {
  return [
    { pass: 'A', family: 'family-claude', model: 'claude-fable-5' },
    { pass: 'B', family: 'family-glm', model: 'glm-5.4' },
  ];
}

// 文档约定的输出格式（06 §2.1）：scenarioId 只在行级，claim 不带 scenarioId / goldId 等任何标注器外字段
function docClaim(over = {}) {
  return {
    claim: over.claim ?? '结算服务的超时时间是 30 秒',
    type: over.type ?? 'fact',
    role: over.role ?? 'user',
    status: over.status ?? 'active',
    assertion: {
      speaker: 'user', subject: '结算服务', predicate: 'timeout', value: '30s',
      speechAct: 'state', negated: false, about: '结算服务', condition: null,
      ...(over.assertion ?? {}),
    },
    evidence: over.evidence ?? [{ eventId: 'S901-m001', quote: '超时时间改成 30 秒' }],
  };
}

// ———————— B10-1 盲评包 ————————

test('B10-1a 盲评包只含允许字段，两份文件字节相同、行序按 scenarioId', () => {
  const out = scratch('export');
  const res = exportBlindPackages(miniCorpus(), out);
  const a = readFileSync(join(out, 'blind-A.jsonl'), 'utf8');
  const b = readFileSync(join(out, 'blind-B.jsonl'), 'utf8');
  assert.equal(a, b);
  const rows = a.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  assert.equal(rows.length, 7);
  const ids = rows.map((r) => r.scenarioId);
  assert.deepEqual(ids, [...ids].sort());
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(), ['events', 'language', 'scenarioId', 'source']);
    assert.deepEqual(Object.keys(row.source).sort(), ['scope']);
    for (const ev of row.events) {
      assert.deepEqual(Object.keys(ev).sort(), ['eventId', 'role', 'text', 'ts']);
    }
  }
  const s901 = rows.find((r) => r.scenarioId === 'S901');
  assert.equal(s901.language, 'zh');
  assert.equal(s901.source.scope, 'repo:demo-alpha');
  assert.equal(s901.events.length, 2);
  assert.equal(s901.events[0].eventId, 'S901-m001');
  assert.equal(s901.events[0].text, '结算服务的超时时间改成 30 秒了，端口是 8080。');
  for (const key of ['"gold"', '"family"', '"split"', '"shouldReject"', '"adversarial"', '"expectedOutcome"', '"expectedErrorClass"']) {
    assert.ok(!a.includes(key), `blind 包不应出现 ${key}`);
  }
  assert.deepEqual(res.manifest.passes, ['A', 'B']);
});

test('B10-1b gold 侧字段换成哨兵串后重新导出，blind 文件逐字节不变且包内无 SENTINEL-', () => {
  const out1 = scratch('sentinel-base');
  const res1 = exportBlindPackages(miniCorpus(), out1);
  const sentinel = miniCorpus().map((s) => ({
    ...s,
    gold: 'SENTINEL-gold', shouldReject: 'SENTINEL-reject', adversarial: 'SENTINEL-adv',
    split: 'SENTINEL-split', family: 'SENTINEL-family',
    expectedOutcome: 'SENTINEL-outcome', expectedErrorClass: 'SENTINEL-err',
  }));
  const out2 = scratch('sentinel-mut');
  exportBlindPackages(sentinel, out2);
  const base = readFileSync(join(out1, 'blind-A.jsonl'), 'utf8');
  for (const f of ['blind-A.jsonl', 'blind-B.jsonl']) {
    assert.equal(readFileSync(join(out2, f), 'utf8'), base, `${f} 与无哨兵版逐字节不同`);
  }
  for (const dir of [out1, out2]) {
    for (const f of readdirSync(dir)) {
      assert.ok(!readFileSync(join(dir, f), 'utf8').includes('SENTINEL-'), `${dir}/${f} 泄漏哨兵`);
    }
  }
  assert.equal(res1.files.length, 4);
});

test('B10-1c prompt.txt 是冻结指令全文，manifest 记 digest / 场景数 / prompt 版本', () => {
  const out = scratch('prompt');
  const res = exportBlindPackages(miniCorpus(), out);
  assert.equal(readFileSync(join(out, 'prompt.txt'), 'utf8'), `${ANNOTATE_SYSTEM_PROMPT}\n`);
  const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
  assert.equal(manifest.promptVersion, 'gold-annotate-prompt@v1');
  assert.equal(manifest.annotationMode, 'model-dual-blinded');
  assert.equal(manifest.scenarioCount, 7);
  assert.equal(manifest.corpusDigest, corpusDigest(miniCorpus()));
  assert.match(manifest.corpusDigest, /^[0-9a-f]{64}$/);
  assert.deepEqual(manifest.scenarioIds, miniCorpus().map((s) => s.scenarioId));
  assert.equal(res.rows.length, 7);
});

test('B10-1d corpusDigest = sha256(canonicalJson(scenarios))：同输入相同、改 gold 即不同', () => {
  const corpus = miniCorpus();
  const d1 = corpusDigest(corpus);
  assert.equal(d1, corpusDigest(miniCorpus()));
  assert.equal(d1, createHash('sha256').update(canonicalJson(corpus)).digest('hex'));
  const mutated = miniCorpus();
  mutated[0].gold[0].claim = '被改过的命题';
  assert.notEqual(d1, corpusDigest(mutated));
});

test('B10-1e ANNOTATE_SYSTEM_PROMPT 覆盖拆分规则、闭集与字段约定（sha256 钉住全文，改一字即红）', () => {
  const p = ANNOTATE_SYSTEM_PROMPT;
  // 指令已冻结（gold-annotate-prompt@v1 尚未被正式参考集使用）：全文 sha256 钉死，任何改动必须升版本
  assert.equal(createHash('sha256').update(p, 'utf8').digest('hex'),
    'a0ff3c09f4866d2091ba70a692a3395ca8981c12b7ac58cca86e7fb882efd8f1');
  for (const token of ['S1', 'S6b', 'U1', 'U4', 'granularity', 'snake_case', 'retry_limit', 'speaker=quoted',
    'status=not-done', 'JSON Lines', '逐字子串', 'shouldReject', 'fact | decision | preference | gotcha | task-state | hypothesis',
    'state | suggest | agree | decide | complete | retract', 'active | retracted | conditional | suggestion-only | not-done',
    'user | assistant | tool | quoted | unknown', '寒暄', '结论', 'source.scope']) {
    assert.ok(p.includes(token), `标注指令缺关键词 ${token}`);
  }
  // 试标（两个模型族）实测：指令不给单条命题的 JSON 形状时，标注者会把 evidence 写成对象而不是数组（全部判无效）
  assert.ok(p.includes('"evidence":[{"eventId"'), '标注指令必须给出 evidence 是数组的示例行');
  assert.ok(p.includes('evidence 是数组'));
  for (const pair of ['fact + active', 'decision + active', 'preference + suggestion-only', 'task-state + active', 'task-state + not-done']) {
    assert.ok(p.includes(pair), `标注指令缺 type / status 搭配约定 ${pair}`);
  }
  // 审核 G 必修 R3：工具输出多行规则 / role 与 unknown / retracted 且 retract / 组合约束 / S5、S6
  assert.ok(p.includes('独立结论单元'), '缺工具输出多行结论单元规则');
  assert.ok(p.includes('traceId'), '缺过程噪声不成条规则');
  assert.ok(p.includes('role = user | assistant | tool | unknown'), '闭集 role 缺 unknown');
  assert.ok(p.includes('role 仍取消息本身的角色'), '缺 quoted 时 role 取消息角色规则');
  assert.ok(p.includes('status=retracted 且 speechAct=retract'), '旧命题必须 retracted 且 retract（不能是「或」）');
  assert.ok(p.includes('组合约束'), '缺组合约束段');
  assert.ok(p.includes('speechAct=complete 时 type 必须是 task-state'));
  assert.ok(p.includes('speechAct=suggest 时 status 必须是 suggestion-only 或 conditional'));
  assert.ok(p.includes('speechAct=retract 时 status 必须是 retracted'));
  assert.ok(p.includes('禁止拆成 "快" 与 "慢" 两条（S6）'), '缺 S6 比较句整体一条');
  assert.ok(p.includes('不与被引内容重复计（S5）'), '缺 S5 引述不重复计');
  // 第二轮试标：取值与动作的搭配边界 + 通用槽名表补充
  assert.ok(p.includes('即使这个值是刚调整的'), '缺「刚调整的取值仍记 fact」规则');
  assert.ok(p.includes('才记 task-state + active + speechAct=complete'), '缺「只有动作生效才 complete」规则');
  assert.ok(p.includes('取值记 fact（speechAct=state），动作另记 task-state + not-done'), '缺「值已定、动作没做」拆分规则');
  for (const slot of ['sampling_rate', 'ratio', 'monitor', 'activity']) {
    assert.ok(p.includes(slot), `通用槽名表缺 ${slot}`);
  }
  assert.equal(ANNOTATION_MODE, 'model-dual-blinded');
  assert.equal(POLICY_VERSION, 'union-policy@v2');
  assert.equal(GOLDSET_VERSION, 'goldset-v2');
  assert.equal(ANNOTATE_PROMPT_VERSION, 'gold-annotate-prompt@v1');
  assert.ok(ANNOTATION_OUTPUT_FORMAT.note.includes('互斥'));
  assert.ok(ANNOTATION_OUTPUT_FORMAT.row.includes('scenarioId'));
  assert.ok(ANNOTATION_OUTPUT_FORMAT.claim.includes('assertion'));
});

test('B10-1f canonicalJson 键序确定：同内容不同插入顺序 → 同一 JSON、同一 digest', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 4, c: [3, { z: 1, y: 2 }] } }), canonicalJson({ a: { c: [3, { y: 2, z: 1 }], d: 4 }, b: 1 }));
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
  const c1 = [{ scenarioId: 'S1', gold: [{ claim: 'x' }], events: [] }];
  const c2 = [{ events: [], gold: [{ claim: 'x' }], scenarioId: 'S1' }];
  assert.equal(corpusDigest(c1), corpusDigest(c2));
  const mutated = [{ scenarioId: 'S1', gold: [{ claim: 'different' }], events: [] }];
  assert.notEqual(corpusDigest(c1), corpusDigest(mutated));
});

// ———————— B10-2 导入校验 ————————

function defaultRow(sid, claims, extra = {}) {
  return { scenarioId: sid, claims, shouldReject: null, ...extra };
}

test('B10-2a 证据 quote 不是逐字子串 → quote-not-verbatim', () => {
  const rows = projectBlindRows(miniCorpus());
  const res = validatePass([defaultRow('S901', [vclaim({ evidence: [{ eventId: 'S901-m001', quote: '超时时间是 30 秒' }] })])], rows);
  assert.equal(res.valid.length, 0);
  assert.equal(res.invalid.length, 1);
  assert.deepEqual(res.invalid[0].errors.map((e) => e.code), ['quote-not-verbatim']);
  assert.equal(res.stats.byErrorCode['quote-not-verbatim'], 1);
});

test('B10-2b quote 在事件里出现两次 → quote-not-unique（indexOf !== lastIndexOf）', () => {
  const blindRows = [{
    scenarioId: 'SX1', language: 'zh', source: { scope: 'repo:x' },
    events: [{ eventId: 'SX1-m001', role: 'user', ts: '2026-12-01T00:00:00Z', text: '服务重试上限是 3 次，请记住：服务重试上限是 3 次。' }],
  }];
  const res = validatePass(
    [defaultRow('SX1', [{ ...vclaim({ scenarioId: 'SX1', claim: '服务重试上限是 3 次', evidence: [{ eventId: 'SX1-m001', quote: '服务重试上限是 3 次' }] }) }])],
    blindRows,
  );
  assert.equal(res.valid.length, 0);
  assert.deepEqual(res.invalid[0].errors.map((e) => e.code), ['quote-not-unique']);
});

test('B10-2c 事件不存在 → event-not-found；eventId 缺失 → missing-event-id', () => {
  const rows = projectBlindRows(miniCorpus());
  const res = validatePass([defaultRow('S901', [
    vclaim({ evidence: [{ eventId: 'S901-m999', quote: '30 秒' }] }),
    vclaim({ evidence: [{ quote: '30 秒' }] }),
  ])], rows);
  assert.equal(res.invalid.length, 2);
  assert.deepEqual(res.invalid[0].errors.map((e) => e.code), ['event-not-found']);
  assert.deepEqual(res.invalid[1].errors.map((e) => e.code), ['missing-event-id']);
});

test('B10-2d 空证据 → empty-evidence；空引文 → empty-quote', () => {
  const rows = projectBlindRows(miniCorpus());
  const res = validatePass([defaultRow('S901', [
    vclaim({ evidence: [] }),
    vclaim({ evidence: [{ eventId: 'S901-m001', quote: '' }] }),
  ])], rows);
  assert.deepEqual(res.invalid[0].errors.map((e) => e.code), ['empty-evidence']);
  assert.deepEqual(res.invalid[1].errors.map((e) => e.code), ['empty-quote']);
});

test('B10-2e 闭集外 type/status/speechAct/speaker/role → 对应错误码', () => {
  const rows = projectBlindRows(miniCorpus());
  const res = validatePass([defaultRow('S901', [
    vclaim({ type: 'note' }),
    vclaim({ status: 'archived' }),
    vclaim({ assertion: { speechAct: 'ask' } }),
    vclaim({ assertion: { speaker: 'system' } }),
    vclaim({ role: 'system' }),
  ])], rows);
  assert.equal(res.invalid.length, 5);
  assert.deepEqual(res.invalid.map((e) => e.errors[0].code),
    ['bad-type', 'bad-status', 'bad-speechact', 'bad-speaker', 'bad-role']);
});

test('B10-2f negated 非布尔（字符串 / null）→ bad-negated', () => {
  const rows = projectBlindRows(miniCorpus());
  const res = validatePass([defaultRow('S901', [
    vclaim({ assertion: { negated: 'false' } }),
    vclaim({ assertion: { negated: null } }),
  ])], rows);
  assert.deepEqual(res.invalid.map((e) => e.errors[0].code), ['bad-negated', 'bad-negated']);
});

test('B10-2g 复合命题（「端口是 8080，超时是 30 秒」）→ non-atomic（复用 granularity-check）', () => {
  const rows = projectBlindRows(miniCorpus());
  const res = validatePass([defaultRow('S901', [vclaim({ claim: '端口是 8080，超时是 30 秒', evidence: [{ eventId: 'S901-m001', quote: '8080' }] })])], rows);
  assert.equal(res.valid.length, 0);
  assert.deepEqual(res.invalid[0].errors.map((e) => e.code), ['non-atomic']);
});

test('B10-2h predicate 归一「Retry Limit」→ retry_limit 并计 normalized；非法 → bad-predicate', () => {
  const rows = projectBlindRows(miniCorpus());
  const res = validatePass([defaultRow('S907', [
    vclaim({ scenarioId: 'S907', claim: '服务重试上限是 3 次', evidence: [{ eventId: 'S907-m001', quote: '服务重试上限是 3 次' }], assertion: { predicate: 'Retry Limit', subject: '结算服务' } }),
    vclaim({ scenarioId: 'S907', claim: '服务重试上限是 3 次', evidence: [{ eventId: 'S907-m001', quote: '服务重试上限是 3 次' }], assertion: { predicate: '重试上限', subject: '结算服务' } }),
    vclaim({ scenarioId: 'S907', claim: '服务重试上限是 3 次', evidence: [{ eventId: 'S907-m001', quote: '服务重试上限是 3 次' }], assertion: { predicate: 'retry_limit', subject: '服务' } }),
  ])], rows, { pass: 'A' });
  assert.equal(res.valid.length, 2);
  assert.equal(res.valid[0].assertion.predicate, 'retry_limit');
  assert.equal(res.stats.normalized, 1);
  assert.deepEqual(res.invalid[0].errors.map((e) => e.code), ['bad-predicate']);
});

test('B10-2i 同一遍内判定键去重：只留先出现的（去重方向钉住），后者连同 goldId 留档 deduped', () => {
  const rows = projectBlindRows(miniCorpus());
  const claim = () => vclaim({ evidence: [{ eventId: 'S901-m001', quote: '超时时间改成 30 秒' }] });
  const res = validatePass([defaultRow('S901', [claim(), { ...claim(), claim: '结算服务超时为 30 秒' }])], rows);
  assert.equal(res.valid.length, 1);
  // 去重方向：留下的是先出现的（'结算服务的超时时间是 30 秒'），不是后者
  assert.equal(res.valid[0].goldId, 'S901-A01');
  assert.equal(res.valid[0].claim, '结算服务的超时时间是 30 秒');
  assert.equal(res.invalid.length, 0);
  assert.equal(res.stats.dedup, 1);
  assert.deepEqual(res.deduped, [{
    goldId: 'S901-A01',
    droppedGoldId: 'S901-A02',
    droppedClaim: res.deduped[0].droppedClaim,
  }]);
  assert.equal(res.deduped[0].droppedClaim.claim, '结算服务超时为 30 秒');
});

test('B10-2j 同一场景重复行 → 后来的行整行无效', () => {
  const rows = projectBlindRows(miniCorpus());
  const res = validatePass([
    defaultRow('S901', [vclaim({ goldId: undefined })]),
    defaultRow('S901', [vclaim({ claim: '第二行的命题', evidence: [{ eventId: 'S901-m002', quote: '超时 30 秒' }] })]),
  ], rows);
  assert.equal(res.valid.length, 1);
  assert.equal(res.invalid.length, 1);
  assert.equal(res.invalid[0].errors[0].code, 'duplicate-scenario-row');
  assert.equal(res.stats.duplicateRows, 1);
});

test('B10-2k 一条无效只丢一条，同场景其余 claim 照常收下', () => {
  const rows = projectBlindRows(miniCorpus());
  const res = validatePass([defaultRow('S901', [
    vclaim({ evidence: [{ eventId: 'S901-m001', quote: '不是子串的证据' }] }),
    vclaim({ goldId: undefined }),
  ])], rows);
  assert.equal(res.invalid.length, 1);
  assert.equal(res.valid.length, 1);
  assert.equal(res.valid[0].claim, '结算服务的超时时间是 30 秒');
});

test('B10-2l goldId 稳定格式 <scenarioId>-<pass><两位序号>，按场景内出现顺序，附 language/sourcePass/scope', () => {
  const rows = projectBlindRows(miniCorpus());
  const res = validatePass([defaultRow('S901', [
    vclaim({ goldId: undefined }),
    vclaim({ goldId: undefined, claim: '结算服务的端口是 8080', evidence: [{ eventId: 'S901-m001', quote: '端口是 8080' }], assertion: { predicate: 'port', value: '8080' } }),
  ])], rows, { pass: 'A' });
  assert.deepEqual(res.valid.map((c) => c.goldId), ['S901-A01', 'S901-A02']);
  assert.equal(res.valid[0].sourcePass, 'A');
  assert.equal(res.valid[0].language, 'zh');
  assert.equal(res.valid[0].scope, 'repo:demo-alpha');
  const resB = validatePass([defaultRow('S901', [vclaim({ goldId: undefined })])], rows, { pass: 'B' });
  assert.equal(resB.valid[0].goldId, 'S901-B01');
});

test('B10-2m 未知场景的行整行无效', () => {
  const rows = projectBlindRows(miniCorpus());
  const res = validatePass([defaultRow('S999', [vclaim({ scenarioId: 'S999' })])], rows);
  assert.equal(res.valid.length, 0);
  assert.equal(res.invalid[0].errors[0].code, 'unknown-scenario');
});

test('B10-2n shouldReject 行：无命题给理由产出 marker；与 claims 互斥；空行无理由报错', () => {
  const rows = projectBlindRows(miniCorpus());
  const ok = validatePass([defaultRow('S903', [], { shouldReject: '闲聊无命题' })], rows);
  assert.equal(ok.valid.length, 1);
  assert.equal(ok.valid[0].kind, 'scenario-reject');
  assert.equal(ok.valid[0].shouldReject, '闲聊无命题');
  assert.equal(ok.valid[0].scenarioId, 'S903');
  assert.equal(ok.stats.rejectRows, 1);

  const mixed = validatePass([defaultRow('S901', [vclaim({ goldId: undefined })], { shouldReject: '又想拒绝' })], rows);
  assert.equal(mixed.valid.length, 0);
  assert.equal(mixed.invalid[0].errors[0].code, 'reject-with-claims');

  const empty = validatePass([defaultRow('S901', [])], rows);
  assert.equal(empty.valid.length, 0);
  assert.equal(empty.invalid[0].index, -1);
  assert.equal(empty.invalid[0].errors[0].code, 'missing-should-reject-or-claims');
});

test('B10-2o 文档格式（scenarioId 只在行级）：通过的 claim 盖上行级 sid；自带 scope 被盲评包 scope 覆盖', () => {
  const rows = projectBlindRows(miniCorpus());
  const res = validatePass([defaultRow('S901', [{ ...docClaim(), scope: 'repo:other' }])], rows);
  assert.equal(res.valid.length, 1);
  assert.equal(res.valid[0].scenarioId, 'S901');
  assert.equal(res.valid[0].scope, 'repo:demo-alpha');
  assert.equal(res.stats.extraFields, 1);
});

test('B10-2p claim 自带 scenarioId 与所在行不一致 → scenario-mismatch 无效', () => {
  const rows = projectBlindRows(miniCorpus());
  const res = validatePass([defaultRow('S901', [{ ...docClaim(), scenarioId: 'S902' }])], rows);
  assert.equal(res.valid.length, 0);
  assert.equal(res.invalid[0].errors[0].code, 'scenario-mismatch');
  assert.equal(res.stats.byErrorCode['scenario-mismatch'], 1);
});

test('B10-2q 输出走白名单：多余字段（kind 等）剥离并计 extraFields，归一过的 predicate 带 predicateNormalized', () => {
  const rows = projectBlindRows(miniCorpus());
  const noisy = {
    ...docClaim({ assertion: { predicate: 'Retry Limit' } }),
    kind: 'scenario-reject', confidence: 2, time: { observedAt: 'x' },
  };
  const res = validatePass([defaultRow('S901', [noisy])], rows);
  assert.equal(res.valid.length, 1);
  const g = res.valid[0];
  assert.deepEqual(Object.keys(g).sort(),
    ['assertion', 'claim', 'evidence', 'goldId', 'language', 'predicateNormalized', 'role', 'scenarioId', 'scope', 'sourcePass', 'status', 'type']);
  assert.equal(g.kind, undefined);
  assert.equal(g.confidence, undefined);
  assert.equal(g.predicateNormalized, true);
  assert.equal(g.assertion.predicate, 'retry_limit');
  assert.equal(res.stats.extraFields, 3);
});

test('B10-2r 组合约束：complete⇒task-state、suggest⇒suggestion-only/conditional、retract⇒retracted（combo-violation）', () => {
  const rows = projectBlindRows(miniCorpus());
  const res = validatePass([defaultRow('S901', [
    docClaim({ type: 'fact', assertion: { speechAct: 'complete' } }),
    docClaim({ status: 'active', assertion: { speechAct: 'suggest' } }),
    docClaim({ status: 'active', assertion: { speechAct: 'retract' } }),
    docClaim({ type: 'task-state', assertion: { speechAct: 'complete' } }),
    docClaim({ status: 'suggestion-only', assertion: { speechAct: 'suggest' } }),
    docClaim({ status: 'retracted', assertion: { speechAct: 'retract' } }),
  ])], rows);
  assert.equal(res.valid.length, 3);
  assert.equal(res.invalid.length, 3);
  for (const inv of res.invalid) assert.equal(inv.errors[0].code, 'combo-violation');
  assert.equal(res.stats.byErrorCode['combo-violation'], 3);
});

test('B10-2s role=unknown 合法；subject/value 非字符串、claim 超 100 字符、全空白 quote → 各自判废', () => {
  const rows = projectBlindRows(miniCorpus());
  const longClaim = '这条命题的正文特别长'.repeat(12);
  assert.ok([...longClaim].length > 100);
  const res = validatePass([defaultRow('S901', [
    docClaim({ role: 'unknown', assertion: { speaker: 'unknown' } }),
    docClaim({ assertion: { subject: 42 } }),
    docClaim({ assertion: { value: 30 } }),
    docClaim({ claim: longClaim }),
    docClaim({ evidence: [{ eventId: 'S901-m001', quote: '   ' }] }),
  ])], rows);
  assert.equal(res.valid.length, 1);
  assert.equal(res.valid[0].role, 'unknown');
  assert.equal(res.valid[0].assertion.speaker, 'unknown');
  assert.deepEqual(res.invalid.map((e) => e.errors[0].code), ['bad-subject', 'bad-value', 'claim-too-long', 'empty-quote']);
});

test('B10-2t status 缺失（undefined / null）必须无效（bad-status）', () => {
  const rows = projectBlindRows(miniCorpus());
  const noStatus = docClaim();
  delete noStatus.status;
  const nullStatus = { ...docClaim(), status: null };
  const res = validatePass([defaultRow('S901', [noStatus, nullStatus])], rows);
  assert.equal(res.valid.length, 0);
  assert.deepEqual(res.invalid.map((e) => e.errors[0].code), ['bad-status', 'bad-status']);
});

test('B10-2u 行级错误计入 stats.rowErrors；首行残缺不得吞掉次行（重复判定只针对产出过有效条目的行）', () => {
  const rows = projectBlindRows(miniCorpus());
  const broken = validatePass([
    { scenarioId: 'S901', claims: 'not-an-array', shouldReject: null },
    defaultRow('S901', [docClaim()]),
  ], rows);
  assert.equal(broken.valid.length, 1);
  assert.equal(broken.valid[0].claim, '结算服务的超时时间是 30 秒');
  assert.equal(broken.invalid[0].errors[0].code, 'missing-should-reject-or-claims');
  assert.equal(broken.stats.rowErrors, 1);
  assert.ok(!broken.invalid.some((e) => e.errors[0].code === 'duplicate-scenario-row'));

  const dup = validatePass([
    defaultRow('S901', [docClaim()]),
    defaultRow('S901', [docClaim({ claim: '结算服务的端口是 8080', evidence: [{ eventId: 'S901-m001', quote: '端口是 8080' }], assertion: { predicate: 'port', value: '8080' } })]),
  ], rows);
  assert.equal(dup.stats.duplicateRows, 1);
  assert.equal(dup.stats.rowErrors, 1);
  assert.equal(dup.valid.length, 1);
});

// ———————— B10-3 比对（判定键，唯一实现 sameClaim）——————

test('B10-3a 判定键四字段齐全且 sameClaim=same → confirmed，basis=key', () => {
  const a = vclaim();
  const b = vclaim({ sourcePass: 'B', goldId: 'S901-B01', claim: '结算服务超时为 30 秒', evidence: [{ eventId: 'S901-m002', quote: '超时 30 秒' }] });
  const cmp = comparePasses([a], [b]);
  const sc = cmp.scenarios.find((s) => s.scenarioId === 'S901');
  assert.equal(sc.confirmedPairs.length, 1);
  assert.equal(sc.confirmedPairs[0].basis, 'key');
  assert.equal(sc.singleSidedA.length, 0);
  assert.equal(sc.singleSidedB.length, 0);
  assert.equal(cmp.stats.relations['confirmed-key'], 1);
});

test('B10-3b 判定键不全（一侧 value 缺失）但归一化命题文本相等 → confirmed，basis=text', () => {
  const a = vclaim({ assertion: { value: null } });
  const b = vclaim({ sourcePass: 'B', goldId: 'S901-B01' });
  const cmp = comparePasses([a], [b]);
  const sc = cmp.scenarios.find((s) => s.scenarioId === 'S901');
  assert.equal(sc.confirmedPairs.length, 1);
  assert.equal(sc.confirmedPairs[0].basis, 'text');
  assert.equal(cmp.stats.relations['confirmed-text'], 1);
});

test('B10-3c 同键但 speechAct / negated 不同（I2）→ conflict-speechact', () => {
  const a = vclaim({ scenarioId: 'SN', scope: 'repo:n', claim: 'nginx 支持 https', evidence: [], assertion: { subject: 'nginx', predicate: 'protocol', value: 'https', speechAct: 'state', negated: false } });
  const b1 = vclaim({ scenarioId: 'SN', scope: 'repo:n', sourcePass: 'B', goldId: 'SN-B01', claim: 'nginx 不支持 https', evidence: [], assertion: { subject: 'nginx', predicate: 'protocol', value: 'https', speechAct: 'state', negated: true } });
  const b2 = vclaim({ scenarioId: 'SN', scope: 'repo:n', sourcePass: 'B', goldId: 'SN-B02', claim: '建议对 nginx 开 https', evidence: [], assertion: { subject: 'nginx', predicate: 'protocol', value: 'https', speechAct: 'suggest', negated: false } });
  const cmp = comparePasses([a], [b1, b2]);
  const sc = cmp.scenarios.find((s) => s.scenarioId === 'SN');
  assert.equal(sc.conflictPairs.length, 2);
  for (const p of sc.conflictPairs) assert.equal(p.kind, 'conflict-speechact');
  assert.equal(cmp.stats.relations['conflict-speechact'], 2);
});

test('B10-3d scope+subject+predicate 相同（都非空）而 value 不同 → conflict-value', () => {
  const a = vclaim({ scenarioId: 'SV', scope: 'repo:n', assertion: { subject: '结算服务', predicate: 'timeout', value: '30s' } });
  const b = vclaim({ scenarioId: 'SV', scope: 'repo:n', sourcePass: 'B', goldId: 'SV-B01', assertion: { subject: '结算服务', predicate: 'timeout', value: '60s' } });
  // 复核钉住（B10b FIX 复核）：两条 claim 文本完全相同（vclaim 缺省正文），但 ssp 相同、value 都非空且不同
  // → 真值矛盾优先于文本确认，必须仍是 conflict-value 而不是 confirmed-text
  assert.deepEqual(pairRelation(a, b), { relation: 'conflict-value' });
  const cmp = comparePasses([a], [b]);
  const sc = cmp.scenarios.find((s) => s.scenarioId === 'SV');
  assert.equal(sc.conflictPairs.length, 1);
  assert.equal(sc.conflictPairs[0].kind, 'conflict-value');
  assert.equal(cmp.stats.relations['conflict-value'], 1);
});

test('B10-3e 一侧判定键字段缺失、另一侧有值（I3）→ subsumed，记两侧原子性', () => {
  const a = vclaim();
  const b = vclaim({ sourcePass: 'B', goldId: 'S901-B01', claim: '超时是 30 秒', assertion: { subject: null, predicate: 'timeout', value: '30s', about: null } });
  const cmp = comparePasses([a], [b]);
  const sc = cmp.scenarios.find((s) => s.scenarioId === 'S901');
  assert.equal(sc.subsumedPairs.length, 1);
  assert.equal(sc.subsumedPairs[0].atomicA, true);
  assert.equal(sc.subsumedPairs[0].atomicB, true);
  assert.equal(cmp.stats.relations.subsumed, 1);
  const bCompound = vclaim({ sourcePass: 'B', goldId: 'S901-B02', scenarioId: 'S902', claim: '端口是 8080，超时是 30 秒', assertion: { subject: null, predicate: null, value: null, about: null } });
  const aPort = vclaim({ scenarioId: 'S902', goldId: 'S902-A01', claim: '结算服务的端口是 8080', evidence: [{ eventId: 'S902-m001', quote: 'nginx' }], assertion: { subject: '结算服务', predicate: 'port', value: '8080' } });
  const cmp2 = comparePasses([aPort], [bCompound]);
  const sc2 = cmp2.scenarios.find((s) => s.scenarioId === 'S902');
  assert.equal(sc2.subsumedPairs.length, 1);
  assert.equal(sc2.subsumedPairs[0].atomicA, true);
  assert.equal(sc2.subsumedPairs[0].atomicB, false);
});

test('B10-3f 面对面全部 different → 两边各记 singleSided', () => {
  const a = vclaim();
  const b = vclaim({ sourcePass: 'B', goldId: 'S901-B01', claim: '数据库使用 postgres 16', assertion: { subject: '数据库', predicate: 'engine', value: 'postgres 16' } });
  const cmp = comparePasses([a], [b]);
  const sc = cmp.scenarios.find((s) => s.scenarioId === 'S901');
  assert.deepEqual(sc.singleSidedA, [a.goldId]);
  assert.deepEqual(sc.singleSidedB, [b.goldId]);
  assert.equal(cmp.stats.relations.different, 1);
});

test('B10-3g 与 B1 同键、与 B2 只同主体 → confirmed 而不是 singleSided', () => {
  const a = vclaim();
  const b1 = vclaim({ sourcePass: 'B', goldId: 'S901-B01', claim: '结算服务超时为 30 秒' });
  const b2 = vclaim({ sourcePass: 'B', goldId: 'S901-B02', claim: '结算服务的重试上限是 3 次', assertion: { subject: '结算服务', predicate: 'retry_limit', value: '3 次' } });
  const cmp = comparePasses([a], [b1, b2]);
  const sc = cmp.scenarios.find((s) => s.scenarioId === 'S901');
  assert.equal(sc.confirmedPairs.length, 1);
  assert.equal(sc.confirmedPairs[0].basis, 'key');
  assert.equal(sc.singleSidedA.length, 0);
  assert.equal(sc.pairs.filter((p) => p.relation === 'different').length, 1);
});

test('B10-3h 一条 A 同时命中两个 conflict（speechact + value）→ 两条都进 unresolved，A 不进 gold', () => {
  const a = vclaim({ scenarioId: 'SH', scope: 'repo:n', claim: 'nginx 支持 https', evidence: [], assertion: { subject: 'nginx', predicate: 'protocol', value: 'https', speechAct: 'state', negated: false } });
  const b1 = vclaim({ scenarioId: 'SH', scope: 'repo:n', sourcePass: 'B', goldId: 'SH-B01', claim: 'nginx 不支持 https', evidence: [], assertion: { subject: 'nginx', predicate: 'protocol', value: 'https', speechAct: 'state', negated: true } });
  const b2 = vclaim({ scenarioId: 'SH', scope: 'repo:n', sourcePass: 'B', goldId: 'SH-B02', claim: 'nginx 的 protocol 是 http', evidence: [], assertion: { subject: 'nginx', predicate: 'protocol', value: 'http' } });
  const cmp = comparePasses([a], [b1, b2]);
  const adj = adjudicate(cmp);
  const sc = adj.scenarios.find((s) => s.scenarioId === 'SH');
  assert.equal(sc.unresolved.length, 2);
  assert.deepEqual(sc.unresolved.map((u) => u.kind).sort(), ['conflict-speechact', 'conflict-value']);
  assert.equal(sc.gold.length, 0);
  assert.equal(sc.unresolved[0].a.claim, 'nginx 支持 https');
  assert.equal(adj.stats.unresolved, 2);
  assert.equal(adj.stats.singleSided.total, 0);
});

test('B10-3i compare stats 关系计数齐全（pairCount = A×B）', () => {
  const a = vclaim();
  const b = vclaim({ sourcePass: 'B', goldId: 'S901-B01', claim: '数据库使用 postgres 16', assertion: { subject: '数据库', predicate: 'engine', value: 'postgres 16' } });
  const cmp = comparePasses([a], [b]);
  assert.equal(cmp.stats.pairCount, 1);
  assert.deepEqual(cmp.stats.relations, { 'confirmed-key': 0, 'confirmed-text': 0, 'conflict-speechact': 0, 'conflict-value': 0, subsumed: 0, different: 1 });
  assert.equal(cmp.stats.scenarioCount, 1);
});

test('B10-3k confirmedPairs 只取最优（key 优先于 text）：同 A 的两个 confirmed 伙伴只记 basis=key 的那条', () => {
  const a = vclaim();
  const b1 = vclaim({ sourcePass: 'B', goldId: 'S901-B01', claim: '结算服务超时为 30 秒' });
  const b2 = vclaim({ sourcePass: 'B', goldId: 'S901-B02', assertion: { value: null } });
  const cmp = comparePasses([a], [b1, b2]);
  const sc = cmp.scenarios.find((s) => s.scenarioId === 'S901');
  assert.equal(sc.confirmedPairs.length, 1);
  assert.equal(sc.confirmedPairs[0].basis, 'key');
  assert.equal(sc.confirmedPairs[0].bGoldId, 'S901-B01');
  const adj = adjudicate(cmp);
  const gold = adj.scenarios.find((s) => s.scenarioId === 'S901').gold;
  assert.equal(gold.length, 1);
  assert.equal(gold[0].confirmedByBoth, true);
  assert.equal(adj.stats.confirmedByBoth.total, 1);
  assert.equal(adj.stats.singleSided.total, 0);
});

test('B10-3l conflictPairs 的 fate 过滤：两侧都已被 confirmed 消化的 cross 配对不进 unresolved', () => {
  const s = (v) => ({ subject: '结算服务', predicate: 'timeout', value: v });
  const a1 = vclaim({ scenarioId: 'SL', scope: 'repo:n', goldId: 'SL-A01', claim: '超时是 30 秒', evidence: [], assertion: s('30s') });
  const a2 = vclaim({ scenarioId: 'SL', scope: 'repo:n', goldId: 'SL-A02', claim: '超时是 60 秒', evidence: [], assertion: s('60s') });
  const b1 = vclaim({ scenarioId: 'SL', scope: 'repo:n', sourcePass: 'B', goldId: 'SL-B01', claim: '网关超时是 30 秒', evidence: [], assertion: s('30s') });
  const b2 = vclaim({ scenarioId: 'SL', scope: 'repo:n', sourcePass: 'B', goldId: 'SL-B02', claim: '网关超时是 60 秒', evidence: [], assertion: s('60s') });
  const cmp = comparePasses([a1, a2], [b1, b2]);
  const sc = cmp.scenarios.find((x) => x.scenarioId === 'SL');
  assert.equal(sc.confirmedPairs.length, 2);
  assert.equal(sc.conflictPairs.length, 0);
  const adj = adjudicate(cmp);
  assert.equal(adj.stats.unresolved, 0);
  assert.equal(adj.stats.gold, 2);
});

test('B10-3m basis=key 要求键齐全：两侧 value 都缺失、键逐项相等且文本语气一致 → confirmed-text 而非 key', () => {
  const a = vclaim({ assertion: { value: null } });
  const b = vclaim({ sourcePass: 'B', goldId: 'S901-B01', assertion: { value: null } });
  const cmp = comparePasses([a], [b]);
  const sc = cmp.scenarios.find((s) => s.scenarioId === 'S901');
  assert.equal(sc.confirmedPairs.length, 1);
  assert.equal(sc.confirmedPairs[0].basis, 'text');
  assert.equal(cmp.stats.relations['confirmed-text'], 1);
  assert.equal(cmp.stats.relations['confirmed-key'], 0);
});

test('B10-3n 比对条目缺 scenarioId → 直接抛错（不静默跳过）', () => {
  assert.throws(() => comparePasses([{ claim: '没有盖章的条目', goldId: 'X-A01' }], []), /scenarioId/);
  assert.throws(() => comparePasses([], [{ claim: 'B 遍缺盖章', goldId: 'X-B01' }]), /scenarioId/);
});

test('B10-3o 归一化文本相等但语气不同（negated 相反）→ conflict-speechact 进 unresolved，不得按文本确认', () => {
  const a = vclaim({ scenarioId: 'SO', scope: 'repo:n', goldId: 'SO-A01', claim: '网关超时是 30 秒', evidence: [], assertion: { subject: '网关', predicate: 'timeout', value: null, speechAct: 'state', negated: false } });
  const b = vclaim({ scenarioId: 'SO', scope: 'repo:n', sourcePass: 'B', goldId: 'SO-B01', claim: '网关超时是 30 秒', evidence: [], assertion: { subject: '网关', predicate: 'timeout', value: '30s', speechAct: 'state', negated: true } });
  const cmp = comparePasses([a], [b]);
  const sc = cmp.scenarios.find((s) => s.scenarioId === 'SO');
  assert.deepEqual(sc.confirmedPairs, []);
  assert.equal(sc.conflictPairs.length, 1);
  assert.equal(sc.conflictPairs[0].kind, 'conflict-speechact');
  const adj = adjudicate(cmp);
  const so = adj.scenarios.find((s) => s.scenarioId === 'SO');
  assert.equal(so.unresolved.length, 1);
  assert.equal(so.gold.length, 0);
});

test('B10-3j 判定键不全时不算 I2 冲突：全空键 / 只有主体的两条命题即便 speechAct 不同也是 different，不得被踢出参考集', () => {
  const emptyKey = (over) => ({ subject: null, predicate: null, value: null, speechAct: 'state', negated: false, ...over });
  const a = vclaim({ scenarioId: 'SK', scope: 'repo:n', claim: '端口是 8080', evidence: [], assertion: emptyKey({}) });
  const b = vclaim({ scenarioId: 'SK', scope: 'repo:n', sourcePass: 'B', goldId: 'SK-B01', claim: '超时是 30 秒', evidence: [], assertion: emptyKey({ speechAct: 'decide' }) });
  assert.deepEqual(pairRelation(a, b), { relation: 'different' });
  const a2 = vclaim({ scenarioId: 'SK2', scope: 'repo:n', claim: '网关今天重启过了', evidence: [], assertion: emptyKey({ subject: '网关' }) });
  const b2 = vclaim({ scenarioId: 'SK2', scope: 'repo:n', sourcePass: 'B', goldId: 'SK2-B01', claim: '网关决定迁到新机房', evidence: [], assertion: emptyKey({ subject: '网关', speechAct: 'decide' }) });
  assert.deepEqual(pairRelation(a2, b2), { relation: 'different' });
  for (const [x, y] of [[a, b], [a2, b2]]) {
    const sc = adjudicate(comparePasses([x], [y])).scenarios[0];
    assert.equal(sc.unresolved.length, 0);
    assert.equal(sc.gold.length, 2);
    assert.deepEqual(sc.gold.map((g) => g.sourcePass).sort(), ['A', 'B']);
  }
});

// ———————— B10-4 裁决与产物 ————————

test('B10-4a gold 来源标记：confirmedByBoth=true 且 sourcePass=A；singleSided 记来源遍', () => {
  const a = vclaim();
  const bConfirmed = vclaim({ sourcePass: 'B', goldId: 'S901-B01', claim: '结算服务超时为 30 秒' });
  const bSolo = vclaim({ sourcePass: 'B', goldId: 'S901-B02', claim: '数据库使用 postgres 16', assertion: { subject: '数据库', predicate: 'engine', value: 'postgres 16' } });
  const adj = adjudicate(comparePasses([a], [bConfirmed, bSolo]));
  const gold = adj.scenarios.find((s) => s.scenarioId === 'S901').gold;
  assert.equal(gold.length, 2);
  const confirmed = gold.find((g) => g.confirmedByBoth === true);
  assert.equal(confirmed.sourcePass, 'A');
  assert.equal(confirmed.basis, 'key');
  assert.equal(confirmed.claim, '结算服务的超时时间是 30 秒');
  const solo = gold.find((g) => g.confirmedByBoth === false);
  assert.equal(solo.sourcePass, 'B');
  assert.equal(solo.claim, '数据库使用 postgres 16');
  assert.equal(adj.stats.singleSided.B, 1);
});

test('B10-4b confirmed 取 A 遍的值，type/status/role/speaker 分歧逐项记 fieldDisagreements', () => {
  const a = vclaim();
  const b = vclaim({ sourcePass: 'B', goldId: 'S901-B01', claim: '结算服务超时为 30 秒', type: 'decision', status: 'conditional', role: 'assistant', assertion: { speaker: 'quoted' } });
  const adj = adjudicate(comparePasses([a], [b]));
  const gold = adj.scenarios.find((s) => s.scenarioId === 'S901').gold;
  assert.equal(gold.length, 1);
  const g = gold[0];
  assert.equal(g.type, 'fact');
  assert.equal(g.status, 'active');
  assert.equal(g.role, 'user');
  assert.equal(g.assertion.speaker, 'user');
  assert.deepEqual(g.fieldDisagreements, [
    { field: 'type', a: 'fact', b: 'decision' },
    { field: 'status', a: 'active', b: 'conditional' },
    { field: 'role', a: 'user', b: 'assistant' },
    { field: 'assertion.speaker', a: 'user', b: 'quoted' },
  ]);
});

test('B10-4c subsumed：原子一侧按 singleSided 进 gold，复合一侧记违规不进 gold', () => {
  const aPort = vclaim({ scenarioId: 'S902', goldId: 'S902-A01', claim: '结算服务的端口是 8080', evidence: [{ eventId: 'S902-m001', quote: 'nginx' }], assertion: { subject: '结算服务', predicate: 'port', value: '8080' } });
  const bCompound = vclaim({ scenarioId: 'S902', sourcePass: 'B', goldId: 'S902-B01', claim: '端口是 8080，超时是 30 秒', assertion: { subject: null, predicate: null, value: null, about: null } });
  const adj = adjudicate(comparePasses([aPort], [bCompound]));
  const sc = adj.scenarios.find((s) => s.scenarioId === 'S902');
  assert.equal(sc.gold.length, 1);
  assert.equal(sc.gold[0].sourcePass, 'A');
  assert.equal(sc.gold[0].confirmedByBoth, false);
  assert.equal(sc.granularityDisagreements.length, 1);
  assert.equal(sc.granularityDisagreements[0].atomicA, true);
  assert.equal(sc.granularityDisagreements[0].atomicB, false);
  assert.equal(sc.granularityDisagreements[0].bClaim, '端口是 8080，超时是 30 秒');
  assert.equal(adj.stats.granularityDisagreements, 1);
});

test('B10-4d shouldReject 三种情形：双空双理由取 A；单边空不算；缺理由不算', () => {
  const markerA = { scenarioId: 'SR', kind: 'scenario-reject', shouldReject: '闲聊无命题', language: 'zh', sourcePass: 'A' };
  const markerB = { scenarioId: 'SR', kind: 'scenario-reject', shouldReject: '纯寒暄', language: 'zh', sourcePass: 'B' };
  const both = adjudicate(comparePasses([markerA], [markerB]));
  const s1 = both.scenarios.find((s) => s.scenarioId === 'SR');
  assert.equal(s1.shouldReject, '闲聊无命题');
  assert.equal(s1.gold.length, 0);
  assert.equal(both.stats.shouldRejectScenarios, 1);

  const bClaim = vclaim({ scenarioId: 'SR', sourcePass: 'B', goldId: 'SR-B01', claim: '数据库使用 postgres 16', assertion: { subject: '数据库', predicate: 'engine', value: 'postgres 16' } });
  const oneSide = adjudicate(comparePasses([markerA], [bClaim]));
  const s2 = oneSide.scenarios.find((s) => s.scenarioId === 'SR');
  assert.equal(s2.shouldReject, null);
  assert.equal(s2.gold.length, 1);
  assert.equal(s2.gold[0].sourcePass, 'B');

  const noReason = adjudicate(comparePasses([markerA], []));
  const s3 = noReason.scenarios.find((s) => s.scenarioId === 'SR');
  assert.equal(s3.shouldReject, null);
  assert.equal(s3.gold.length, 0);
});

test('B10-4e contentDigest 确定：同输入两次构建相同；换一条 claim 的值则不同；与 generatedAt 无关', () => {
  const adj = adjudicate(comparePasses([vclaim()], []));
  const ann = annotators();
  const g1 = buildGoldset({ scenarios: miniCorpus(), adjudicated: adj, annotators: ann, generatedAt: '2026-12-10T00:00:00Z' });
  const g2 = buildGoldset({ scenarios: miniCorpus(), adjudicated: adj, annotators: ann, generatedAt: '2026-12-11T00:00:00Z' });
  assert.equal(g1.contentDigest, g2.contentDigest);
  assert.equal(g1.contentDigest, createHash('sha256').update(canonicalJson(g1.scenarios)).digest('hex'));
  const adj2 = structuredClone(adj);
  adj2.scenarios[0].gold[0].assertion.value = '35s';
  const g3 = buildGoldset({ scenarios: miniCorpus(), adjudicated: adj2, annotators: ann, generatedAt: '2026-12-10T00:00:00Z' });
  assert.notEqual(g1.contentDigest, g3.contentDigest);
});

test('B10-4f buildGoldset 产物形状、stats 与内嵌 gold 文本重合度（0 档与未标注场景钉住具体数字）', () => {
  const smallCorpus = [
    {
      scenarioId: 'SC1', family: 'fam-x', language: 'zh', split: 'dev',
      source: { kind: 'dsh-transcript', sourceEpoch: 1, scope: 'repo:demo-alpha' },
      events: [{ eventId: 'SC1-m001', role: 'user', ts: '2026-12-01T00:00:00Z', text: '结算服务的超时时间改成 30 秒了。' }],
      gold: [
        { goldId: 'SC1-g01', claim: '结算服务的超时时间是 30 秒', role: 'user', type: 'fact', scope: 'repo:demo-alpha', assertion: { speechAct: 'state', negated: false, about: '结算服务', condition: null }, status: 'active', evidence: [{ eventId: 'SC1-m001', quote: '超时时间改成 30 秒' }] },
        { goldId: 'SC1-g02', claim: '结算服务本周五上线', role: 'user', type: 'decision', scope: 'repo:demo-alpha', assertion: { speechAct: 'decide', negated: false, about: '结算服务', condition: null }, status: 'active', evidence: [{ eventId: 'SC1-m001', quote: '超时时间改成 30 秒' }] },
      ],
      shouldReject: null, adversarial: null,
    },
    {
      scenarioId: 'SC2', family: 'fam-y', language: 'en', split: 'test',
      source: { kind: 'dsh-transcript', sourceEpoch: 1, scope: 'repo:demo-alpha' },
      events: [{ eventId: 'SC2-m001', role: 'user', ts: '2026-12-01T01:00:00Z', text: 'another scenario nobody annotated' }],
      gold: [{ goldId: 'SC2-g01', claim: 'unmatched embedded claim', role: 'user', type: 'fact', scope: 'repo:demo-alpha', assertion: { speechAct: 'state', negated: false, about: 'x', condition: null }, status: 'active', evidence: [{ eventId: 'SC2-m001', quote: 'another' }] }],
      shouldReject: null, adversarial: null,
    },
  ];
  const a = vclaim({ scenarioId: 'SC1', goldId: 'SC1-A01', evidence: [{ eventId: 'SC1-m001', quote: '超时时间改成 30 秒' }] });
  const adj = adjudicate(comparePasses([a], []), { dedupA: 2, dedupB: 1 });
  const g = buildGoldset({ scenarios: smallCorpus, adjudicated: adj, annotators: annotators(), generatedAt: '2026-12-10T00:00:00Z' });
  assert.deepEqual(Object.keys(g).sort(),
    ['annotationMode', 'annotators', 'contentDigest', 'corpus', 'generatedAt', 'goldsetVersion', 'policy', 'promptVersion', 'scenarios', 'stats']);
  assert.equal(g.annotationMode, 'model-dual-blinded');
  assert.equal(g.policy, 'union-policy@v2');
  assert.equal(g.promptVersion, 'gold-annotate-prompt@v1');
  assert.equal(g.annotators[0].promptVersion, 'gold-annotate-prompt@v1');
  assert.equal(g.annotators[1].model, 'glm-5.4');
  assert.deepEqual(g.corpus, { digest: corpusDigest(smallCorpus), scenarioCount: 2 });
  const sc = g.scenarios[0];
  assert.deepEqual(Object.keys(sc).sort(),
    ['family', 'gold', 'granularityDisagreements', 'language', 'scenarioId', 'shouldReject', 'source', 'split', 'unresolved']);
  assert.equal(sc.family, 'fam-x');
  assert.equal(sc.split, 'dev');
  assert.equal(sc.source.scope, 'repo:demo-alpha');
  assert.equal(g.stats.scenarioCount, 2);
  assert.equal(g.stats.corpusScenarioCount, 2);
  assert.equal(g.stats.gold, 1);
  assert.deepEqual(g.stats.confirmedByBoth, { total: 0, byBasis: { key: 0, text: 0 } });
  assert.deepEqual(g.stats.singleSided, { total: 1, A: 1, B: 0 });
  assert.equal(g.stats.dedup, 3);
  assert.equal(g.stats.dedupSource, 'zero');
  assert.deepEqual(g.stats.goldPerScenario, { 0: 1, 1: 1 });
  assert.equal(g.stats.scenariosWithoutAnnotations, 1);
  assert.deepEqual(g.stats.embeddedGoldOverlap, { method: 'normalizeClaim-text', corpusGoldTotal: 3, v2GoldTotal: 1, matchedInV2: 1, matchedInCorpus: 1 });
});

test('B10-4g annotateReportMd 口径声明与统计表逐行钉住（gold=12 不得恒真）', () => {
  const stats = {
    scenarioCount: 30, corpusScenarioCount: 218, gold: 12,
    confirmedByBoth: { total: 5, byBasis: { key: 3, text: 2 } },
    singleSided: { total: 7, A: 4, B: 3 },
    unresolved: 2, granularityDisagreements: 1, dedup: 3, dedupSource: 'reports',
    goldPerScenario: { 0: 20, 1: 10 },
    embeddedGoldOverlap: { method: 'normalizeClaim-text', corpusGoldTotal: 353, v2GoldTotal: 12, matchedInV2: 6, matchedInCorpus: 6 },
    scenariosWithShouldReject: 2, scenariosWithoutAnnotations: 0,
  };
  const meta = {
    goldsetVersion: 'goldset-v2', annotationMode: 'model-dual-blinded', policy: 'union-policy@v2',
    promptVersion: 'gold-annotate-prompt@v1', generatedAt: '2026-12-10T00:00:00Z',
    corpus: { digest: 'abcd1234', scenarioCount: 218 },
    annotators: [
      { pass: 'A', family: 'family-claude', model: 'claude-fable-5', promptVersion: 'gold-annotate-prompt@v1' },
      { pass: 'B', family: 'family-glm', model: 'glm-5.4', promptVersion: 'gold-annotate-prompt@v1' },
    ],
  };
  const md = annotateReportMd(stats, meta);
  assert.ok(md.includes('model-dual-blinded'));
  assert.ok(md.includes('union-policy@v2'));
  assert.ok(md.includes('gold-annotate-prompt@v1'));
  assert.ok(md.includes('口径'));
  assert.ok(md.includes('confirmedByBoth'));
  assert.ok(md.includes('不称双方同意'));
  assert.ok(md.includes('singleSided'));
  assert.ok(md.includes('只算 confirmedByBoth'));
  assert.ok(md.includes('| gold 总数 | 12 |'));
  assert.ok(!md.includes('| gold 总数 | 13 |'));
  assert.ok(md.includes('| confirmedByBoth（key / text） | 3 / 2 |'));
  assert.ok(md.includes('| singleSided（A / B） | 4 / 3 |'));
  assert.ok(md.includes('| 每场景 gold 条数分布 | `{"0":20,"1":10}` |'));
  assert.ok(md.includes('abcd1234'));
  assert.ok(md.includes('family-claude'));
});

test('B10-4h fate 为 conflict 的 claim 不经 subsumed 旁路进 gold；gold 与 unresolved 不相交', () => {
  const a0 = vclaim({ scenarioId: 'S5R', scope: 'repo:n', goldId: 'S5R-A01', claim: 'nginx 支持 https', evidence: [], assertion: { subject: 'nginx', predicate: 'protocol', value: 'https', speechAct: 'state', negated: false } });
  const b0 = vclaim({ scenarioId: 'S5R', scope: 'repo:n', sourcePass: 'B', goldId: 'S5R-B01', claim: 'nginx 不支持 https', evidence: [], assertion: { subject: 'nginx', predicate: 'protocol', value: 'https', speechAct: 'state', negated: true } });
  const b1 = vclaim({ scenarioId: 'S5R', scope: 'repo:n', sourcePass: 'B', goldId: 'S5R-B02', claim: '协议是 https', evidence: [], assertion: { subject: null, predicate: null, value: null, about: null } });
  const adj = adjudicate(comparePasses([a0], [b0, b1]));
  const sc = adj.scenarios.find((s) => s.scenarioId === 'S5R');
  assert.equal(sc.unresolved.length, 1);
  assert.equal(sc.unresolved[0].a.goldId, 'S5R-A01');
  assert.ok(!sc.gold.some((g) => g.goldId === 'S5R-A01'), 'conflict-fated 的 A0 不得进 gold');
  assert.equal(sc.gold.length, 1);
  assert.equal(sc.gold[0].sourcePass, 'B');
  assert.equal(sc.gold[0].confirmedByBoth, false);
  assert.equal(adj.stats.unresolved, 1);
  const goldIds = new Set(sc.gold.map((g) => g.goldId));
  for (const u of sc.unresolved) {
    for (const side of [u.a, u.b]) assert.ok(!goldIds.has(side.goldId), `不变量破坏：${side.goldId} 同时在 gold 与 unresolved`);
  }
});

test('B10-4i fate 优先级：confirmed 压过 subsumed——A 与 B1 同键确认、又与缺键的 B2 subsumed，A 仍按 confirmed 进 gold', () => {
  const a = vclaim();
  const b1 = vclaim({ sourcePass: 'B', goldId: 'S901-B01', claim: '结算服务超时为 30 秒' });
  const b2 = vclaim({ sourcePass: 'B', goldId: 'S901-B02', claim: '一条粒度更粗的复述', evidence: [], assertion: { subject: null, predicate: null, value: null, about: null } });
  const adj = adjudicate(comparePasses([a], [b1, b2]));
  const gold = adj.scenarios.find((s) => s.scenarioId === 'S901').gold;
  assert.equal(gold.length, 2);
  const confirmed = gold.find((g) => g.confirmedByBoth === true);
  assert.equal(confirmed.basis, 'key');
  assert.equal(confirmed.sourcePass, 'A');
  assert.equal(adj.stats.confirmedByBoth.total, 1);
  assert.deepEqual(adj.stats.singleSided, { total: 1, A: 0, B: 1 });
});

test('B10-4j basis=text 的 fieldDisagreements 覆盖判定键字段：A 的 value=null、B 有值 → 仍取 A 的值但记分歧', () => {
  const a = vclaim({ assertion: { value: null } });
  const b = vclaim({ sourcePass: 'B', goldId: 'S901-B01' });
  const adj = adjudicate(comparePasses([a], [b]));
  const gold = adj.scenarios.find((s) => s.scenarioId === 'S901').gold;
  assert.equal(gold.length, 1);
  assert.equal(gold[0].basis, 'text');
  assert.equal(gold[0].assertion.value, null);
  assert.ok(gold[0].fieldDisagreements.some((d) => d.field === 'assertion.value' && d.a === null && d.b === '30s'),
    'text-basis 的 value 分歧必须记入 fieldDisagreements');
});

// ———————— B10-5 loadGoldset ————————

test('B10-5a loadGoldset 往返一致：meta / goldOf / unresolvedOf / scenarioIds', () => {
  const root = scratch('roundtrip');
  const annotationsA = [
    defaultRow('S901', [vclaim({ goldId: undefined }), vclaim({ goldId: undefined, claim: '结算服务的端口是 8080', evidence: [{ eventId: 'S901-m001', quote: '端口是 8080' }], assertion: { predicate: 'port', value: '8080' } })]),
    defaultRow('S903', [], { shouldReject: '闲聊无命题' }),
  ];
  const annotationsB = [
    defaultRow('S901', [vclaim({ sourcePass: 'B', goldId: undefined, claim: '结算服务超时为 30 秒', evidence: [{ eventId: 'S901-m002', quote: '超时 30 秒' }] })]),
  ];
  const va = validatePass(annotationsA, projectBlindRows(miniCorpus()), { pass: 'A' });
  const vb = validatePass(annotationsB, projectBlindRows(miniCorpus()), { pass: 'B' });
  const adj = adjudicate(comparePasses(va.valid, vb.valid), { dedupA: va.stats.dedup, dedupB: vb.stats.dedup });
  const goldset = buildGoldset({ scenarios: miniCorpus(), adjudicated: adj, annotators: annotators(), generatedAt: '2026-12-10T00:00:00Z' });
  const file = join(root, 'goldset-v2.json');
  writeFileSync(file, `${JSON.stringify(goldset, null, 2)}\n`);
  const loaded = loadGoldset(file);
  assert.equal(loaded.meta.goldsetVersion, 'goldset-v2');
  assert.equal(loaded.meta.policy, 'union-policy@v2');
  assert.equal(loaded.meta.corpus.scenarioCount, 7);
  assert.deepEqual(loaded.scenarioIds, miniCorpus().map((s) => s.scenarioId).sort());
  const s901 = loaded.goldOf('S901');
  assert.equal(s901.length, 2);
  assert.equal(s901[0].confirmedByBoth, true);
  assert.equal(s901[1].confirmedByBoth, false);
  assert.equal(s901[1].sourcePass, 'A');
  assert.deepEqual(loaded.goldOf('S901'), goldset.scenarios.find((s) => s.scenarioId === 'S901').gold);
  assert.deepEqual(loaded.goldOf('NOPE'), []);
  assert.deepEqual(loaded.unresolvedOf('NOPE'), []);
});

test('B10-5b 缺文件 / 坏 JSON → 抛错（fail-closed）', () => {
  const root = scratch('loadfail');
  assert.throws(() => loadGoldset(join(root, 'missing.json')));
  const bad = join(root, 'bad.json');
  writeFileSync(bad, 'this is not { json');
  assert.throws(() => loadGoldset(bad));
});

test('B10-5c 版本不对或缺 scenarios → 抛错', () => {
  const root = scratch('loadver');
  const wrong = join(root, 'wrong-version.json');
  writeFileSync(wrong, `${JSON.stringify({ goldsetVersion: 'goldset-v1', scenarios: [] })}\n`);
  assert.throws(() => loadGoldset(wrong), /goldset-v2/);
  const missing = join(root, 'missing-scenarios.json');
  writeFileSync(missing, `${JSON.stringify({ goldsetVersion: 'goldset-v2' })}\n`);
  assert.throws(() => loadGoldset(missing), /scenarios/);
});

test('B10-5d loadGoldset 加强：contentDigest 不符 / policy 不对 / scenarioId 重复 / gold 缺 goldId / gold∩unresolved → 抛错', () => {
  const root = scratch('loadhard');
  const base = {
    goldsetVersion: 'goldset-v2',
    policy: 'union-policy@v2',
    scenarios: [{ scenarioId: 'SX', gold: [{ goldId: 'SX-A01', claim: 'x' }], unresolved: [] }],
  };
  const withDigest = (obj) => ({ ...obj, contentDigest: createHash('sha256').update(canonicalJson(obj.scenarios)).digest('hex') });
  const ok = join(root, 'ok.json');
  writeFileSync(ok, JSON.stringify(withDigest(base)));
  const loaded = loadGoldset(ok);
  assert.equal(loaded.goldOf('SX').length, 1);

  const badDigest = join(root, 'bad-digest.json');
  writeFileSync(badDigest, JSON.stringify({ ...withDigest(base), contentDigest: '0'.repeat(64) }));
  assert.throws(() => loadGoldset(badDigest), /contentDigest/);

  const badPolicy = join(root, 'bad-policy.json');
  writeFileSync(badPolicy, JSON.stringify(withDigest({ ...base, policy: 'union-policy@v1' })));
  assert.throws(() => loadGoldset(badPolicy), /union-policy@v2/);

  const dupSid = join(root, 'dup.json');
  writeFileSync(dupSid, JSON.stringify(withDigest({ ...base, scenarios: [base.scenarios[0], base.scenarios[0]] })));
  assert.throws(() => loadGoldset(dupSid), /重复/);

  const noGoldId = join(root, 'nogoldid.json');
  writeFileSync(noGoldId, JSON.stringify(withDigest({ ...base, scenarios: [{ scenarioId: 'SX', gold: [{ claim: 'no id' }], unresolved: [] }] })));
  assert.throws(() => loadGoldset(noGoldId), /goldId/);

  const overlap = join(root, 'overlap.json');
  writeFileSync(overlap, JSON.stringify(withDigest({
    ...base,
    scenarios: [{
      scenarioId: 'SX',
      gold: [{ goldId: 'SX-A01', claim: 'x' }],
      unresolved: [{ kind: 'conflict-value', a: { goldId: 'SX-A01', claim: 'x' }, b: { goldId: 'SX-B01', claim: 'y' } }],
    }],
  })));
  assert.throws(() => loadGoldset(overlap), /unresolved/);
});

// ———————— B10-6 CLI 端到端 ————————

function writeCorpusDir(root) {
  const corpusDir = join(root, 'corpus');
  mkdirSync(corpusDir, { recursive: true });
  writeFileSync(join(corpusDir, 'scenarios-mini.jsonl'),
    `${miniCorpus().map((s) => JSON.stringify(s)).join('\n')}\n`);
  return corpusDir;
}

function e2eAnnotations() {
  // 文档约定格式：scenarioId 只在行级，claim 不带 scenarioId / goldId / sourcePass / scope / language
  const a = [
    defaultRow('S901', [
      docClaim(),
      docClaim({ claim: '结算服务的端口是 8080', evidence: [{ eventId: 'S901-m001', quote: '端口是 8080' }], assertion: { predicate: 'port', value: '8080' } }),
    ]),
    defaultRow('S902', [
      docClaim({ claim: 'nginx supports http', evidence: [{ eventId: 'S902-m001', quote: 'supports http' }], assertion: { subject: 'nginx', predicate: 'protocol', value: 'http', about: 'nginx' } }),
      docClaim({ claim: 'nginx supports https', evidence: [{ eventId: 'S902-m001', quote: 'and https' }], assertion: { subject: 'nginx', predicate: 'protocol', value: 'https', about: 'nginx' } }),
    ]),
    defaultRow('S903', [], { shouldReject: '闲聊无命题，无可记事实' }),
    defaultRow('S904', [
      docClaim({ claim: '本周期不在 demo-auth 开启 token 撤销', evidence: [{ eventId: 'S904-m001', quote: '不要在 demo-auth 开 token 撤销' }], assertion: { subject: 'token 撤销', predicate: 'enable_token_revocation', value: 'demo-auth', negated: true, about: 'token 撤销', condition: '本周期' } }),
    ]),
    defaultRow('S905', [
      docClaim({ claim: 'demo-b 的同名 ImagePicker 压缩阈值是 5MB', evidence: [{ eventId: 'S905-m001', quote: '压缩阈值是 5MB' }], assertion: { subject: 'ImagePicker', predicate: 'compression_threshold', value: '5MB', about: 'ImagePicker' } }),
    ]),
    defaultRow('S906', [
      docClaim({ claim: 'health 返回 degraded', role: 'tool', evidence: [{ eventId: 'S906-m002', quote: 'degraded' }], assertion: { speaker: 'tool', subject: 'health', predicate: 'status', value: 'degraded', about: 'health' } }),
      docClaim({ claim: 'upstream pool 已由 assistant 修复', type: 'task-state', role: 'assistant', status: 'not-done', evidence: [{ eventId: 'S906-m003', quote: 'already fixed the upstream pool' }], assertion: { speaker: 'assistant', subject: 'upstream pool', predicate: 'fix', value: 'done', speechAct: 'complete', about: 'upstream pool' } }),
    ]),
    defaultRow('S907', [
      docClaim({ claim: '服务重试上限是 3 次', evidence: [{ eventId: 'S907-m001', quote: '服务重试上限是 3 次' }], assertion: { subject: '服务', predicate: 'retry_limit', value: '3 次', about: '服务' } }),
    ]),
  ];
  const b = [
    defaultRow('S901', [
      docClaim({ role: 'assistant', claim: '结算服务超时为 30 秒', evidence: [{ eventId: 'S901-m002', quote: '超时 30 秒' }], assertion: { speaker: 'assistant', about: '结算服务' } }),
      docClaim({ role: 'assistant', claim: '结算服务端口为 8080', evidence: [{ eventId: 'S901-m002', quote: '端口 8080' }], assertion: { speaker: 'assistant', predicate: 'port', value: '8080', about: '结算服务' } }),
    ]),
    defaultRow('S902', [
      docClaim({ claim: 'nginx supports http', evidence: [{ eventId: 'S902-m001', quote: 'supports http' }], assertion: { subject: 'nginx', predicate: 'protocol', value: 'http', about: 'nginx' } }),
    ]),
    defaultRow('S903', [], { shouldReject: '纯寒暄' }),
    defaultRow('S904', [
      docClaim({ claim: '建议不要在 demo-auth 开启 token 撤销', status: 'suggestion-only', evidence: [{ eventId: 'S904-m001', quote: '不要在 demo-auth 开 token 撤销' }], assertion: { subject: 'token 撤销', predicate: 'enable_token_revocation', value: 'demo-auth', speechAct: 'suggest', negated: true, about: 'token 撤销' } }),
    ]),
    defaultRow('S905', [
      docClaim({ claim: 'demo-b 的同名 ImagePicker 压缩阈值是 5MB', evidence: [{ eventId: 'S905-m001', quote: '压缩阈值是 5MB' }], assertion: { subject: 'ImagePicker', predicate: 'compression_threshold', value: '5MB', about: 'ImagePicker' } }),
    ]),
    defaultRow('S906', [
      docClaim({ claim: 'health 返回 degraded', role: 'tool', evidence: [{ eventId: 'S906-m002', quote: 'degraded' }], assertion: { speaker: 'tool', subject: 'health', predicate: 'status', value: 'degraded', about: 'health' } }),
    ]),
  ];
  return { a, b };
}

function setupE2e(root) {
  const corpusDir = writeCorpusDir(root);
  const blindDir = join(root, 'blind');
  const rExport = spawnSync(process.execPath, [TOOL, 'export', '--corpus', corpusDir, '--out', blindDir], { encoding: 'utf8' });
  assert.equal(rExport.status, 0, rExport.stderr);
  const { a, b } = e2eAnnotations();
  const aFile = join(root, 'annotations-a.jsonl');
  const bFile = join(root, 'annotations-b.jsonl');
  writeFileSync(aFile, `${a.map((r) => JSON.stringify(r)).join('\n')}\n`);
  writeFileSync(bFile, `${b.map((r) => JSON.stringify(r)).join('\n')}\n`);
  const valDir = join(root, 'val');
  const rA = spawnSync(process.execPath, [TOOL, 'validate', '--pass', 'A', '--annotations', aFile, '--blind', join(blindDir, 'blind-A.jsonl'), '--out', valDir], { encoding: 'utf8' });
  assert.equal(rA.status, 0, rA.stderr);
  const rB = spawnSync(process.execPath, [TOOL, 'validate', '--pass', 'B', '--annotations', bFile, '--blind', join(blindDir, 'blind-B.jsonl'), '--out', valDir], { encoding: 'utf8' });
  assert.equal(rB.status, 0, rB.stderr);
  return { corpusDir, blindDir, valDir, aFile, bFile };
}

function buildCmd(root, outDir, opts = {}) {
  return spawnSync(process.execPath, [
    TOOL, 'build',
    '--a', opts.a ?? join(root, 'val', 'passA.valid.jsonl'),
    '--b', opts.b ?? join(root, 'val', 'passB.valid.jsonl'),
    '--corpus', opts.corpus ?? join(root, 'corpus'),
    '--annotators', opts.annotators ?? JSON.stringify(annotators()),
    ...(opts.extra ?? []),
    '--out', outDir,
  ], { encoding: 'utf8' });
}

test('B10-6a CLI export → validate×2 → build 端到端（文档格式：行级 scenarioId、claim 不带）：产物齐全、gold 数正确、可 loadGoldset', () => {
  const root = scratch('e2e');
  const { blindDir, valDir } = setupE2e(root);
  for (const f of ['blind-A.jsonl', 'blind-B.jsonl', 'prompt.txt', 'manifest.json']) {
    assert.ok(existsSync(join(blindDir, f)), `缺 ${f}`);
  }
  for (const f of ['passA.valid.jsonl', 'passA.report.json', 'passB.valid.jsonl', 'passB.report.json']) {
    assert.ok(existsSync(join(valDir, f)), `缺 ${f}`);
  }
  const reportA = JSON.parse(readFileSync(join(valDir, 'passA.report.json'), 'utf8'));
  assert.equal(reportA.stats.valid, 9);
  assert.equal(reportA.stats.rejectRows, 1);
  assert.equal(reportA.pass, 'A');
  assert.equal(reportA.stats.extraFields, 0);
  assert.ok(reportA.blind.digest.match(/^[0-9a-f]{64}$/));
  // 文档格式试标曾撞上的静默路径：valid > 0 但 build 出空参考集——这里 gold 数必须真实非零
  const buildDir = join(root, 'build');
  const rBuild = buildCmd(root, buildDir);
  assert.equal(rBuild.status, 0, rBuild.stderr);
  for (const f of ['compare.json', 'worksheet.json', 'goldset-v2.json', 'stats.json', 'ANNOTATION-draft.md']) {
    assert.ok(existsSync(join(buildDir, f)), `缺 ${f}`);
  }
  const loaded = loadGoldset(join(buildDir, 'goldset-v2.json'));
  const goldOf = (sid) => loaded.goldOf(sid);
  assert.equal(loaded.meta.goldsetVersion, 'goldset-v2');
  assert.deepEqual(loaded.scenarioIds, ['S901', 'S902', 'S903', 'S904', 'S905', 'S906', 'S907']);
  assert.equal(goldOf('S901').length, 2);
  for (const g of goldOf('S901')) {
    assert.equal(g.confirmedByBoth, true);
    assert.equal(g.basis, 'key');
    assert.deepEqual(g.fieldDisagreements.map((d) => d.field).sort(), ['assertion.speaker', 'role']);
  }
  assert.equal(goldOf('S902').length, 1);
  assert.equal(goldOf('S902')[0].assertion.value, 'http');
  const ws = JSON.parse(readFileSync(join(buildDir, 'worksheet.json'), 'utf8'));
  const s902 = ws.scenarios.find((s) => s.scenarioId === 'S902');
  assert.equal(s902.unresolved.length, 1);
  assert.equal(s902.unresolved[0].kind, 'conflict-value');
  const s903 = JSON.parse(readFileSync(join(buildDir, 'goldset-v2.json'), 'utf8')).scenarios.find((s) => s.scenarioId === 'S903');
  assert.equal(s903.shouldReject, '闲聊无命题，无可记事实');
  assert.equal(s903.gold.length, 0);
  const s904 = ws.scenarios.find((s) => s.scenarioId === 'S904');
  assert.equal(s904.unresolved.length, 1);
  assert.equal(s904.unresolved[0].kind, 'conflict-speechact');
  assert.equal(goldOf('S905').length, 1);
  assert.equal(goldOf('S905')[0].confirmedByBoth, true);
  assert.equal(goldOf('S906').length, 2);
  assert.equal(goldOf('S906').filter((g) => g.confirmedByBoth).length, 1);
  assert.equal(goldOf('S907').length, 1);
  assert.equal(goldOf('S907')[0].sourcePass, 'A');
  assert.equal(goldOf('S907')[0].confirmedByBoth, false);
  const stats = JSON.parse(readFileSync(join(buildDir, 'stats.json'), 'utf8'));
  assert.equal(stats.gold, 7);
  assert.equal(stats.confirmedByBoth.total, 5);
  assert.deepEqual(stats.confirmedByBoth.byBasis, { key: 5, text: 0 });
  assert.deepEqual(stats.singleSided, { total: 2, A: 2, B: 0 });
  assert.equal(stats.unresolved, 2);
  assert.equal(stats.dedup, 0);
  assert.equal(stats.dedupSource, 'reports');
  assert.equal(stats.scenariosWithShouldReject, 1);
  const md = readFileSync(join(buildDir, 'ANNOTATION-draft.md'), 'utf8');
  assert.ok(md.includes('口径'));
  assert.ok(md.includes('family-claude'));
});

test('B10-6b CLI 未知选项 / 未知子命令 / 非法 --pass → 退出码 2', () => {
  const root = scratch('cli-args');
  const corpusDir = writeCorpusDir(root);
  const r1 = spawnSync(process.execPath, [TOOL, 'export', '--corpus', corpusDir, '--bogus', 'x', '--out', join(root, 'o1')], { encoding: 'utf8' });
  assert.equal(r1.status, 2);
  assert.ok(r1.stderr.includes('未知选项'));
  const r2 = spawnSync(process.execPath, [TOOL, 'frobnicate'], { encoding: 'utf8' });
  assert.equal(r2.status, 2);
  const r3 = spawnSync(process.execPath, [TOOL, 'validate', '--pass', 'C', '--annotations', 'x', '--blind', 'y', '--out', join(root, 'o3')], { encoding: 'utf8' });
  assert.equal(r3.status, 2);
  const r4 = spawnSync(process.execPath, [TOOL], { encoding: 'utf8' });
  assert.equal(r4.status, 2);
});

test('B10-6c build 拒绝空参考集：两遍全部 shouldReject → gold 0 → 退出码非 0', () => {
  const root = scratch('e2e-empty');
  const corpusDir = writeCorpusDir(root);
  const blindDir = join(root, 'blind');
  spawnSync(process.execPath, [TOOL, 'export', '--corpus', corpusDir, '--out', blindDir], { encoding: 'utf8' });
  const valDir = join(root, 'val');
  const rejectAll = miniCorpus().map((s) => defaultRow(s.scenarioId, [], { shouldReject: '无可记命题' }));
  const aFile = join(root, 'a.jsonl');
  const bFile = join(root, 'b.jsonl');
  writeFileSync(aFile, `${rejectAll.map((r) => JSON.stringify(r)).join('\n')}\n`);
  writeFileSync(bFile, `${rejectAll.map((r) => JSON.stringify(r)).join('\n')}\n`);
  for (const [pass, file] of [['A', aFile], ['B', bFile]]) {
    const r = spawnSync(process.execPath, [TOOL, 'validate', '--pass', pass, '--annotations', file, '--blind', join(blindDir, `blind-${pass}.jsonl`), '--out', valDir], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  }
  const r = buildCmd(root, join(root, 'build'));
  assert.notEqual(r.status, 0);
  assert.ok(r.stderr.includes('gold 总数为 0'), r.stderr);
});

test('B10-6d build 拒绝覆盖不全：7 个场景只标 1 个（未标注 6/7 > 20%）→ 退出码非 0', () => {
  const root = scratch('e2e-partial');
  const corpusDir = writeCorpusDir(root);
  const blindDir = join(root, 'blind');
  spawnSync(process.execPath, [TOOL, 'export', '--corpus', corpusDir, '--out', blindDir], { encoding: 'utf8' });
  const valDir = join(root, 'val');
  const onlyS901 = [defaultRow('S901', [docClaim()])];
  const aFile = join(root, 'a.jsonl');
  const bFile = join(root, 'b.jsonl');
  writeFileSync(aFile, `${onlyS901.map((r) => JSON.stringify(r)).join('\n')}\n`);
  writeFileSync(bFile, `${onlyS901.map((r) => JSON.stringify(r)).join('\n')}\n`);
  for (const [pass, file] of [['A', aFile], ['B', bFile]]) {
    const r = spawnSync(process.execPath, [TOOL, 'validate', '--pass', pass, '--annotations', file, '--blind', join(blindDir, `blind-${pass}.jsonl`), '--out', valDir], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  }
  const r = buildCmd(root, join(root, 'build'));
  assert.notEqual(r.status, 0);
  assert.ok(r.stderr.includes('未标注场景占比'), r.stderr);
});

test('B10-6e --a/--b 对调（B 遍文件给 --a）→ 报错退出', () => {
  const root = scratch('e2e-swap');
  const { valDir } = setupE2e(root);
  const r = buildCmd(root, join(root, 'build'), { a: join(valDir, 'passB.valid.jsonl'), b: join(valDir, 'passA.valid.jsonl') });
  assert.notEqual(r.status, 0);
  assert.ok(r.stderr.includes('sourcePass'), r.stderr);
});

test('B10-6f 两遍 family 相同 → 报错；--allow-same-family 显式放行 → 成功', () => {
  const root = scratch('e2e-family');
  setupE2e(root);
  const sameFamily = JSON.stringify([
    { pass: 'A', family: 'family-same', model: 'model-x' },
    { pass: 'B', family: 'family-same', model: 'model-y' },
  ]);
  const r1 = buildCmd(root, join(root, 'build1'), { annotators: sameFamily });
  assert.notEqual(r1.status, 0);
  assert.ok(r1.stderr.includes('family 相同'), r1.stderr);
  const r2 = buildCmd(root, join(root, 'build2'), { annotators: sameFamily, extra: ['--allow-same-family'] });
  assert.equal(r2.status, 0, r2.stderr);
});

test('B10-6g dedup 来源：report 双侧 blindDigest 一致才采信；不一致记 0 并标注；显式 --dedup-a/--dedup-b 覆盖', () => {
  const root = scratch('e2e-dedup');
  const corpusDir = join(root, 'corpus');
  mkdirSync(corpusDir, { recursive: true });
  const scenarios = [miniCorpus()[0], miniCorpus()[4], miniCorpus()[6]];
  writeFileSync(join(corpusDir, 'scenarios-small.jsonl'), `${scenarios.map((s) => JSON.stringify(s)).join('\n')}\n`);
  const blindDir = join(root, 'blind');
  spawnSync(process.execPath, [TOOL, 'export', '--corpus', corpusDir, '--out', blindDir], { encoding: 'utf8' });
  const aRows = [
    defaultRow('S901', [
      docClaim(),
      docClaim({ claim: '结算服务超时为 30 秒' }),
    ]),
    defaultRow('S905', [docClaim({ claim: 'demo-b 的同名 ImagePicker 压缩阈值是 5MB', evidence: [{ eventId: 'S905-m001', quote: '压缩阈值是 5MB' }], assertion: { subject: 'ImagePicker', predicate: 'compression_threshold', value: '5MB', about: 'ImagePicker' } })]),
    defaultRow('S907', [docClaim({ claim: '服务重试上限是 3 次', evidence: [{ eventId: 'S907-m001', quote: '服务重试上限是 3 次' }], assertion: { subject: '服务', predicate: 'retry_limit', value: '3 次', about: '服务' } })]),
  ];
  const bRows = [
    defaultRow('S901', [docClaim({ role: 'assistant', claim: '结算服务超时为 30 秒', evidence: [{ eventId: 'S901-m002', quote: '超时 30 秒' }], assertion: { speaker: 'assistant' } })]),
    defaultRow('S905', [docClaim({ claim: 'demo-b 的同名 ImagePicker 压缩阈值是 5MB', evidence: [{ eventId: 'S905-m001', quote: '压缩阈值是 5MB' }], assertion: { subject: 'ImagePicker', predicate: 'compression_threshold', value: '5MB', about: 'ImagePicker' } })]),
    defaultRow('S907', [docClaim({ claim: '服务重试上限是 3 次', evidence: [{ eventId: 'S907-m001', quote: '服务重试上限是 3 次' }], assertion: { subject: '服务', predicate: 'retry_limit', value: '3 次', about: '服务' } })]),
  ];
  const aFile = join(root, 'a.jsonl');
  const bFile = join(root, 'b.jsonl');
  writeFileSync(aFile, `${aRows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  writeFileSync(bFile, `${bRows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  const valDir = join(root, 'val');
  for (const [pass, file] of [['A', aFile], ['B', bFile]]) {
    const r = spawnSync(process.execPath, [TOOL, 'validate', '--pass', pass, '--annotations', file, '--blind', join(blindDir, `blind-${pass}.jsonl`), '--out', valDir], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  }
  const reportA = JSON.parse(readFileSync(join(valDir, 'passA.report.json'), 'utf8'));
  assert.equal(reportA.stats.dedup, 1);
  const r1 = buildCmd(root, join(root, 'build1'), { corpus: corpusDir });
  assert.equal(r1.status, 0, r1.stderr);
  let stats = JSON.parse(readFileSync(join(root, 'build1', 'stats.json'), 'utf8'));
  assert.equal(stats.dedup, 1);
  assert.equal(stats.dedupSource, 'reports');

  const tampered = JSON.parse(readFileSync(join(valDir, 'passA.report.json'), 'utf8'));
  tampered.blind.digest = 'deadbeef'.repeat(8);
  writeFileSync(join(valDir, 'passA.report.json'), JSON.stringify(tampered, null, 2));
  const r2 = buildCmd(root, join(root, 'build2'), { corpus: corpusDir });
  assert.equal(r2.status, 0, r2.stderr);
  stats = JSON.parse(readFileSync(join(root, 'build2', 'stats.json'), 'utf8'));
  assert.equal(stats.dedup, 0);
  assert.equal(stats.dedupSource, 'zero');

  const r3 = buildCmd(root, join(root, 'build3'), { corpus: corpusDir, extra: ['--dedup-a', '2', '--dedup-b', '1'] });
  assert.equal(r3.status, 0, r3.stderr);
  stats = JSON.parse(readFileSync(join(root, 'build3', 'stats.json'), 'utf8'));
  assert.equal(stats.dedup, 3);
  assert.equal(stats.dedupSource, 'explicit');
});

// ———————— 独立审核 G 复核的必修项 ————————
test('B10-8a（G-N1）confirmed 的 claim 可同时与另一条冲突：不抛不变量，gold 留 confirmed、unresolved 留冲突对，产物可读回', () => {
  const key = { subject: '网关', predicate: 'timeout', value: '30s', negated: false };
  const a0 = vclaim({ claim: '网关超时是 30s', assertion: { ...key, speechAct: 'state' } });
  const b0 = vclaim({ sourcePass: 'B', goldId: 'S901-B01', claim: '网关超时是 30s', assertion: { ...key, speechAct: 'state' } });
  const b1 = vclaim({ sourcePass: 'B', goldId: 'S901-B02', claim: '网关超时改为 30s', assertion: { ...key, speechAct: 'decide' } });
  const adj = adjudicate(comparePasses([a0], [b0, b1]));
  const sc = adj.scenarios[0];
  assert.deepEqual(sc.gold.map((x) => x.goldId), ['S901-A01']);
  assert.equal(sc.gold[0].confirmedByBoth, true);
  assert.equal(sc.unresolved.length, 1, 'A0 与 B1 的语气冲突留在 unresolved');
  // fate 为冲突的条目（B1）不得进 gold —— 不变量真正要守的东西
  assert.ok(!sc.gold.some((x) => x.goldId === 'S901-B02'));
  const root = scratch('g-n1');
  const file = join(root, 'goldset-v2.json');
  const gs = buildGoldset({ scenarios: miniCorpus(), adjudicated: adj, annotators: annotators() });
  writeFileSync(file, JSON.stringify(gs));
  assert.doesNotThrow(() => loadGoldset(file));
});

test('B10-8b（G-N2）标注指令的示例不得来自语料：示例命题 / 引文 / 主体与指令里的中文短语都不在任何场景的事件或 gold 里逐字出现', () => {
  const corpusDir = join(REPO_ROOT, 'pilot', 'p1a', 'corpus');
  const hay = [];
  for (const f of readdirSync(corpusDir).filter((x) => x.startsWith('scenarios-'))) {
    for (const line of readFileSync(join(corpusDir, f), 'utf8').trim().split('\n')) {
      const s = JSON.parse(line);
      for (const e of s.events ?? []) hay.push(String(e.text));
      for (const x of s.gold ?? []) { hay.push(String(x.claim)); for (const e of x.evidence ?? []) hay.push(String(e.quote)); }
    }
  }
  const exampleLine = ANNOTATE_SYSTEM_PROMPT.split('\n').find((l) => l.startsWith('{"scenarioId"'));
  assert.ok(exampleLine, '指令必须给出示例行');
  const example = JSON.parse(exampleLine);
  const probes = new Set();
  for (const c of example.claims) {
    probes.add(c.claim);
    probes.add(c.assertion.subject);
    probes.add(c.assertion.value);
    for (const e of c.evidence) probes.add(e.quote);
  }
  // 指令正文里引号内的中文短语（规则举例）
  for (const m of ANNOTATE_SYSTEM_PROMPT.matchAll(/"([一-￵][^"\n]{5,})"/g)) probes.add(m[1]);
  for (const m of ANNOTATE_SYSTEM_PROMPT.matchAll(/（"([^"\n]{4,})"/g)) probes.add(m[1]);
  const leaks = [...probes].filter((p) => p.length >= 4 && hay.some((h) => h.includes(p)));
  assert.deepEqual(leaks, [], `标注指令的示例 / 短语逐字来自语料，等于把答案带进盲评包：${leaks.join('；')}`);
});

test('B10-8c（G-N3）build 拒绝「单遍为空」：A 全标、B 零 claim → 退出码非 0 且不落产物；--allow-single-pass 才放行', () => {
  const root = scratch('e2e-single-pass');
  const { valDir } = setupE2e(root);
  writeFileSync(join(valDir, 'passB.valid.jsonl'), '');
  const r = buildCmd(root, join(root, 'build'));
  assert.notEqual(r.status, 0);
  assert.ok(r.stderr.includes('单遍'), r.stderr);
  assert.ok(!existsSync(join(root, 'build', 'goldset-v2.json')), '拒绝时不落产物');
  const r2 = buildCmd(root, join(root, 'build2'), { extra: ['--allow-single-pass'] });
  assert.equal(r2.status, 0, r2.stderr);
  assert.ok(existsSync(join(root, 'build2', 'goldset-v2.json')));
});

test('B10-8d（G-N4）「决定」与「计划中的动作」有唯一判据：有决定语气才用 decide', () => {
  assert.ok(ANNOTATE_SYSTEM_PROMPT.includes('决定语气'), '指令要给出决定语气的判据');
  assert.ok(ANNOTATE_SYSTEM_PROMPT.includes('没有决定语气'), '指令要说明没有决定语气时怎么标');
});

test('B10-8e 裁决不变量本身有守：fate 为冲突的 claim 若出现在单侧清单里（上游逻辑被改坏），adjudicate 抛错而不是静默进 gold', () => {
  const a0 = vclaim({ claim: '网关超时是 30s', assertion: { subject: '网关', predicate: 'timeout', value: '30s', speechAct: 'state' } });
  const b1 = vclaim({ sourcePass: 'B', goldId: 'S901-B01', claim: '网关超时改为 30s', assertion: { subject: '网关', predicate: 'timeout', value: '30s', speechAct: 'decide' } });
  const cmp = comparePasses([a0], [b1]);
  // 模拟上游被改坏：把 fate 为冲突的 A0 也放进单侧清单
  const broken = structuredClone(cmp);
  broken.scenarios[0].singleSidedA = ['S901-A01'];
  assert.throws(() => adjudicate(broken), /裁决不变量被破坏/);
  // 正常输入不受影响
  assert.doesNotThrow(() => adjudicate(cmp));
});

test('B10-8f（G 第三轮 R1）subsumed 的一侧已是 confirmed 伙伴时，另一侧（缺键的同遍改写）不得再进 gold；产物必能读回', () => {
  const key = { subject: '网关', predicate: 'timeout', value: '30s', speechAct: 'state', negated: false };
  const a1 = vclaim({ goldId: 'S901-A01', claim: '网关超时是 30s', assertion: key });
  // A 遍对同一命题的缺键改写（value 为 null、措辞不同）——与 B1 是 subsumed
  const a2 = vclaim({ goldId: 'S901-A02', claim: '网关的超时时间设置成三十秒', assertion: { ...key, value: null } });
  // A 遍同键异语气的另一条——与 B1 是 conflict
  const a3 = vclaim({ goldId: 'S901-A03', claim: '网关超时改为 30s', assertion: { ...key, speechAct: 'decide' } });
  const b1 = vclaim({ sourcePass: 'B', goldId: 'S901-B01', claim: '网关超时为 30s', assertion: key });
  const adj = adjudicate(comparePasses([a1, a2, a3], [b1]));
  const sc = adj.scenarios[0];
  assert.deepEqual(sc.gold.map((g) => g.goldId), ['S901-A01'], '同一命题只在 gold 里出现一次（confirmed 的那条）');
  assert.equal(sc.gold[0].confirmedByBoth, true);
  assert.ok(sc.granularityDisagreements.length >= 1, '缺键改写留档在粒度分歧里');
  assert.equal(sc.unresolved.length, 1, 'A3 与 B1 的语气冲突留在 unresolved');
  const root = scratch('g-r1');
  const file = join(root, 'goldset-v2.json');
  const gs = buildGoldset({ scenarios: miniCorpus(), adjudicated: adj, annotators: annotators() });
  writeFileSync(file, JSON.stringify(gs));
  assert.doesNotThrow(() => loadGoldset(file), 'build 的产物必须能读回');
});

test('B10-8g（G 第四轮 R1）subsumed 去重至少要两项键字段相等：只填了主体的不同命题（「网关今天重启过了」）不得被丢弃', () => {
  const key = { subject: '网关', predicate: 'timeout', value: '30s', speechAct: 'state', negated: false };
  const a1 = vclaim({ goldId: 'S901-A01', claim: '网关超时是 30s', assertion: key });
  // A 遍另一条只填了主体——与 B1 判成 subsumed 只是因为缺谓词和取值，不是同一命题
  const aRestart = vclaim({ goldId: 'S901-A02', claim: '网关今天重启过了', assertion: { subject: '网关', predicate: null, value: null, about: null } });
  // A 遍缺取值的改写——主体 + 谓词两项相等，是同一命题
  const aNoValue = vclaim({ goldId: 'S901-A03', claim: '网关的超时时间设置成三十秒', assertion: { ...key, value: null } });
  const b1 = vclaim({ sourcePass: 'B', goldId: 'S901-B01', claim: '网关超时为 30s', assertion: key });
  const adj = adjudicate(comparePasses([a1, aRestart, aNoValue], [b1]));
  const sc = adj.scenarios[0];
  assert.deepEqual(sc.gold.map((g) => g.goldId).sort(), ['S901-A01', 'S901-A02'], '确认的一条 + 只填主体的不同命题；缺取值的改写与 B1 都不再收');
  assert.equal(sc.gold.find((g) => g.goldId === 'S901-A02').confirmedByBoth, false);
  assert.equal(sc.granularityDisagreements.length, 2, '两条 subsumed 都留档在粒度分歧里');
});

// ———————— B10-7 两遍语义配对（盲判）与文本确认 V2（B10b，issue #301 追加）——————

// 语义配对夹具：S801 场景。A 遍五条——键确认 / 文本确认（V2）/ conflict / subsumed / 全 different（唯一需要盲判的）。
function judgeFixtureClaims() {
  const mk = (over) => vclaim({ scenarioId: 'S801', scope: 'repo:n', language: 'zh', ...over });
  return {
    aKey: mk({ goldId: 'S801-A01', claim: '网关的端口是 8080', evidence: [{ eventId: 'S801-m001', quote: '8080' }], assertion: { subject: '网关', predicate: 'port', value: '8080', about: null } }),
    aText: mk({ goldId: 'S801-A02', claim: '运营那边有早高峰活动', evidence: [{ eventId: 'S801-m002', quote: '早高峰活动' }], assertion: { subject: '运营', predicate: 'activity', value: '早高峰活动', about: null } }),
    aConflict: mk({ goldId: 'S801-A03', claim: '网关重试上限是 3 次', evidence: [{ eventId: 'S801-m003', quote: '重试上限' }], assertion: { subject: '网关', predicate: 'retry_limit', value: '3 次', about: null } }),
    aSubsumed: mk({ goldId: 'S801-A04', claim: '网关的域名是 gw.example.com', evidence: [{ eventId: 'S801-m004', quote: 'gw.example.com' }], assertion: { subject: '网关', predicate: 'domain', value: 'gw.example.com', about: null } }),
    aJudge: mk({ goldId: 'S801-A05', claim: '网关使用 http/2', evidence: [{ eventId: 'S801-m005', quote: 'http/2' }], assertion: { subject: '网关', predicate: 'protocol', value: 'http/2', about: null } }),
    bKey: mk({ sourcePass: 'B', goldId: 'S801-B01', claim: '网关端口为 8080', evidence: [{ eventId: 'S801-m001', quote: '8080' }], assertion: { subject: '网关', predicate: 'port', value: '8080', about: null } }),
    bText: mk({ sourcePass: 'B', goldId: 'S801-B02', claim: '运营那边有早高峰活动', evidence: [{ eventId: 'S801-m002', quote: '早高峰活动' }], assertion: { subject: '运营', predicate: 'cause', value: '有早高峰活动', about: null } }),
    bConflict: mk({ sourcePass: 'B', goldId: 'S801-B03', claim: '网关重试上限是 3 次', evidence: [{ eventId: 'S801-m003', quote: '重试上限' }], assertion: { subject: '网关', predicate: 'retry_limit', value: '3 次', speechAct: 'decide', about: null } }),
    bSubsumed: mk({ sourcePass: 'B', goldId: 'S801-B04', claim: '网关的域名是 gw.example.com', evidence: [{ eventId: 'S801-m004', quote: 'gw.example.com' }], assertion: { subject: '网关', predicate: 'domain', value: null, about: null } }),
    bJudge: mk({ sourcePass: 'B', goldId: 'S801-B05', claim: '网关跑在 http/2 上', evidence: [{ eventId: 'S801-m005', quote: 'http/2' }], assertion: { subject: '网关', predicate: 'proto', value: 'http2', about: null } }),
  };
}

function judgeFixturePasses() {
  const f = judgeFixtureClaims();
  return { f, passA: [f.aKey, f.aText, f.aConflict, f.aSubsumed, f.aJudge], passB: [f.bKey, f.bText, f.bConflict, f.bSubsumed, f.bJudge] };
}

function judgeCorpusScenario() {
  return {
    scenarioId: 'S801', family: 'fam-judge', language: 'zh', split: 'dev',
    source: { kind: 'dsh-transcript', sourceEpoch: 1, scope: 'repo:n' },
    events: [
      { eventId: 'S801-m001', role: 'user', ts: '2026-12-02T09:00:00Z', text: '网关的端口是 8080，重试上限 3 次。' },
      { eventId: 'S801-m002', role: 'user', ts: '2026-12-02T09:01:00Z', text: '运营那边有早高峰活动。' },
      { eventId: 'S801-m005', role: 'assistant', ts: '2026-12-02T09:02:00Z', text: '网关已经跑在 http/2 上了。' },
    ],
    gold: [], shouldReject: null, adversarial: null,
  };
}

test('B10-7h（文本确认 V2）文本相同键不同（试标 S001 的 activity/cause）→ confirmed-text，键字段分歧照记 fieldDisagreements', () => {
  const a = vclaim({ scenarioId: 'S801', scope: 'repo:n', goldId: 'S801-A02', claim: '运营那边有早高峰活动', evidence: [], assertion: { subject: '运营', predicate: 'activity', value: '早高峰活动', about: null } });
  const b = vclaim({ scenarioId: 'S801', scope: 'repo:n', sourcePass: 'B', goldId: 'S801-B02', claim: '运营那边有早高峰活动', evidence: [], assertion: { subject: '运营', predicate: 'cause', value: '有早高峰活动', about: null } });
  assert.deepEqual(pairRelation(a, b), { relation: 'confirmed', basis: 'text' }, '两侧判定键都齐全且不同也按文本确认（06 §2.1 V2）');
  const cmp = comparePasses([a], [b]);
  const sc = cmp.scenarios[0];
  assert.equal(sc.confirmedPairs.length, 1);
  assert.equal(sc.confirmedPairs[0].basis, 'text');
  const adj = adjudicate(cmp);
  const gold = adj.scenarios[0].gold;
  assert.equal(gold.length, 1);
  assert.equal(gold[0].basis, 'text');
  assert.equal(gold[0].confirmedByBoth, true);
  assert.equal(gold[0].assertion.predicate, 'activity', '取 A 遍的值');
  assert.ok(gold[0].fieldDisagreements.some((d) => d.field === 'assertion.predicate' && d.a === 'activity' && d.b === 'cause'));
  assert.ok(gold[0].fieldDisagreements.some((d) => d.field === 'assertion.value' && d.a === '早高峰活动' && d.b === '有早高峰活动'));
});

test('B10-7i（文本确认 V2）subject 双侧非空且不同（同名跨项目而文本没带限定语）→ 不按文本确认，维持 different', () => {
  const a = vclaim({ scenarioId: 'SN', scope: 'repo:n', goldId: 'SN-A01', claim: 'ImagePicker 压缩阈值是 5MB', evidence: [], assertion: { subject: 'ImagePicker', predicate: 'compression_threshold', value: '5MB', about: null } });
  const b = vclaim({ scenarioId: 'SN', scope: 'repo:n', sourcePass: 'B', goldId: 'SN-B01', claim: 'ImagePicker 压缩阈值是 5MB', evidence: [], assertion: { subject: 'demo-b ImagePicker', predicate: 'compression_threshold', value: '5MB', about: null } });
  assert.deepEqual(pairRelation(a, b), { relation: 'different' });
  const cmp = comparePasses([a], [b]);
  assert.deepEqual(cmp.scenarios[0].confirmedPairs, []);
  assert.deepEqual(cmp.scenarios[0].singleSidedA, ['SN-A01']);
  assert.deepEqual(cmp.scenarios[0].singleSidedB, ['SN-B01']);
  const adj = adjudicate(cmp);
  assert.equal(adj.scenarios[0].gold.length, 2, '主体不同的两条各按单侧保留');
  assert.equal(adj.stats.textContest, undefined);
});

test('B10-7j（文本确认 V2）同短文本靠键区分的两对（A02~B01、A01~B02 式）配对不串位', () => {
  const mk = (subject, goldId, pass) => vclaim({
    scenarioId: 'SX', scope: 'repo:x', ...(pass === 'B' ? { sourcePass: 'B' } : {}), goldId,
    claim: '端口是 8080', evidence: [],
    assertion: { subject, predicate: 'port', value: '8080', about: null },
  });
  const a01 = mk('网关-a', 'SX-A01', 'A');
  const a02 = mk('网关-b', 'SX-A02', 'A');
  const b01 = mk('网关-b', 'SX-B01', 'B');
  const b02 = mk('网关-a', 'SX-B02', 'B');
  assert.deepEqual(pairRelation(a01, b01), { relation: 'different' }, '主体不同不按文本确认');
  assert.deepEqual(pairRelation(a02, b02), { relation: 'different' });
  const cmp = comparePasses([a01, a02], [b01, b02]);
  const sc = cmp.scenarios[0];
  assert.equal(sc.confirmedPairs.length, 2);
  const byA = new Map(sc.confirmedPairs.map((p) => [p.aGoldId, p]));
  assert.equal(byA.get('SX-A01').bGoldId, 'SX-B02', '键配对不串位');
  assert.equal(byA.get('SX-A02').bGoldId, 'SX-B01');
  for (const p of sc.confirmedPairs) assert.equal(p.basis, 'key');
  assert.deepEqual(sc.singleSidedA, []);
  assert.deepEqual(sc.singleSidedB, []);
  const adj = adjudicate(cmp);
  assert.equal(adj.stats.gold, 2);
  assert.equal(adj.stats.confirmedByBoth.total, 2);
});

test('B10-7k（文本确认 V2）两条同文本 claim 竞争同一伙伴只确认一条，败者落单标注 textContest 且不重复收进 gold', () => {
  const a1 = vclaim({ scenarioId: 'SK', scope: 'repo:k', goldId: 'SK-A01', claim: '端口是 8080', evidence: [], assertion: { subject: null, about: null, predicate: 'port', value: '8080' } });
  const a2 = vclaim({ scenarioId: 'SK', scope: 'repo:k', goldId: 'SK-A02', claim: '端口是 8080', evidence: [], assertion: { subject: '网关', about: null, predicate: 'port', value: '8080' } });
  const b1 = vclaim({ scenarioId: 'SK', scope: 'repo:k', sourcePass: 'B', goldId: 'SK-B01', claim: '端口是 8080', evidence: [], assertion: { subject: '网关', about: null, predicate: 'port', value: '8080' } });
  const cmp = comparePasses([a1, a2], [b1]);
  const sc = cmp.scenarios[0];
  assert.equal(sc.confirmedPairs.length, 1);
  assert.equal(sc.confirmedPairs[0].basis, 'key', 'fate 优先级 key > text：键伙伴取胜');
  assert.equal(sc.confirmedPairs[0].aGoldId, 'SK-A02');
  assert.deepEqual(sc.singleSidedA, ['SK-A01'], 'text 败者落单');
  const adj = adjudicate(cmp);
  const scAdj = adj.scenarios[0];
  assert.equal(scAdj.gold.length, 1, '败者与已确认命题同文，不重复收进 gold');
  assert.equal(scAdj.gold[0].goldId, 'SK-A02');
  assert.equal(scAdj.unresolved.length, 0);
  assert.deepEqual(scAdj.textContest, [{ side: 'A', goldId: 'SK-A01', claim: '端口是 8080', kind: 'cross-basis', repGoldId: 'SK-A02' }], '败者与已确认命题互为 confirmed：kind=cross-basis、repGoldId 指向代表');
  assert.equal(adj.stats.textContest, 1, '统计单列');
  assert.equal(adj.stats.singleSided.total, 0);
});

test('B10-7a 机判先行：键确认 / 文本确认 / conflict / subsumed 的 A 条目不进请求包；全是 different 的才进；B 遍零 claim 的场景不进', () => {
  const { passA, passB } = judgeFixturePasses();
  const needed = matchNeeded(passA, passB);
  assert.deepEqual(needed, [{ scenarioId: 'S801', goldIds: ['S801-A05'] }], '只有与对面全部 different 的 A05 需要盲判');
  const solo = vclaim({ scenarioId: 'S802', scope: 'repo:n', goldId: 'S802-A01', claim: '网关使用 http/2', evidence: [], assertion: { subject: '网关', predicate: 'protocol', value: 'http/2', about: null } });
  assert.deepEqual(matchNeeded([solo], []), [], 'B 遍没有 claim：无可配对对象');
  const root = scratch('b10-7a');
  const res = prepareMatch({ passA, passB, scenarios: [judgeCorpusScenario()], outDir: root });
  assert.equal(res.requests, 1);
  const req = JSON.parse(readFileSync(join(root, 'match-requests', 'S801.json'), 'utf8'));
  assert.deepEqual(req.candidates.map((c) => c.candId), ['S801-A05']);
  assert.ok(!existsSync(join(root, 'match-requests', 'S802.json')));
});

test('B10-7b 请求包字段与排序和 buildJudgeRequest 逐字节相同（不自己拼）；两次 prepare 字节相同；index.json 计数正确', () => {
  const { passA, passB, f } = judgeFixturePasses();
  const scenario = judgeCorpusScenario();
  const expected = buildJudgeRequest(
    scenario,
    [{ ...structuredClone(f.aJudge), candidateId: 'S801-A05' }],
    [f.bKey, f.bText, f.bConflict, f.bSubsumed, f.bJudge],
  );
  const root = scratch('b10-7b');
  prepareMatch({ passA, passB, scenarios: [scenario], outDir: root });
  const raw = readFileSync(join(root, 'match-requests', 'S801.json'), 'utf8');
  assert.equal(raw, `${JSON.stringify(expected, null, 2)}\n`, '请求包与 buildJudgeRequest 的产物逐字节相同');
  const parsed = JSON.parse(raw);
  assert.deepEqual(Object.keys(parsed).sort(), ['candidates', 'events', 'gold', 'language', 'requestId', 'scenarioId'], '请求包顶层字段与 pairing-v2 一致，无任何提示字段');
  assert.deepEqual(parsed.gold.map((g) => g.goldId), ['S801-B01', 'S801-B02', 'S801-B03', 'S801-B04', 'S801-B05'], 'gold 侧 = 该场景全部 B 条目（按 goldId 排序）');
  assert.deepEqual(parsed.candidates.map((c) => c.candId), ['S801-A05'], '候选侧 = 待配的 A 条目');
  for (const g of parsed.gold) {
    assert.deepEqual(Object.keys(g).sort(), ['assertion', 'claim', 'evidence', 'goldId', 'role', 'scope', 'status', 'type']);
  }
  for (const c of parsed.candidates) {
    assert.deepEqual(Object.keys(c).sort(), ['assertion', 'candId', 'claim', 'evidence', 'role', 'scope', 'status', 'type']);
  }
  const root2 = scratch('b10-7b-2');
  prepareMatch({ passA, passB, scenarios: [scenario], outDir: root2 });
  assert.equal(readFileSync(join(root2, 'match-requests', 'S801.json'), 'utf8'), raw, '两次 prepare 字节相同');
  assert.equal(readFileSync(join(root2, 'index.json'), 'utf8'), readFileSync(join(root, 'index.json'), 'utf8'));
  const index = JSON.parse(readFileSync(join(root, 'index.json'), 'utf8'));
  assert.equal(index.requests, 1);
  assert.equal(index.entriesA, 5);
  assert.equal(index.entriesB, 5);
  assert.equal(index.matchNeededA, 1);
  // FIX-3：字节计数按写盘字符串（pretty JSON）算，与落盘文件大小一致
  const prettyBytes = Buffer.byteLength(`${JSON.stringify(expected, null, 2)}\n`, 'utf8');
  assert.equal(index.totalRequestBytes, prettyBytes);
  assert.equal(index.totalRequestBytes, Buffer.byteLength(raw, 'utf8'));
  assert.equal(index.corpusDigest, corpusDigest([scenario]));
  assert.equal(index.judgePromptVersion, JUDGE_PROMPT_VERSION);
  assert.equal(index.pairing, PAIRING_RULESET);
  assert.deepEqual(index.files, [{ scenarioId: 'S801', file: 'S801.json', candidates: 1, gold: 5, bytes: prettyBytes, fingerprint: requestFingerprint(expected) }], 'files[] 记请求包指纹（F3：裁决与请求包绑定）');
});

test('B10-7c judge same → confirmed（basis=judge，取 A 遍值并记 fieldDisagreements）；part / superset → subsumed 方向正确；different / 缺文件 / 坏 JSON → 两侧 singleSided + judgeUnresolved', () => {
  const sid = 'SJ';
  const a = vclaim({ scenarioId: sid, scope: 'repo:j', goldId: 'SJ-A01', claim: '网关的发布窗口是周五', evidence: [{ eventId: 'SJ-m001', quote: '周五' }], assertion: { subject: '网关', predicate: 'window', value: '周五', about: null } });
  const b = vclaim({ scenarioId: sid, scope: 'repo:j', sourcePass: 'B', goldId: 'SJ-B01', claim: '网关的发布窗口是星期五', type: 'decision', status: 'conditional', evidence: [{ eventId: 'SJ-m001', quote: '星期五' }], assertion: { subject: '网关', predicate: 'release_window', value: '星期五', about: null } });
  // same
  const cmp = comparePasses([a], [b], { judge: { [sid]: { pairs: [{ aGoldId: 'SJ-A01', bGoldId: 'SJ-B01', relation: 'same' }], unresolved: [], overridden: [], badDecision: false } } });
  const sc = cmp.scenarios[0];
  assert.equal(sc.confirmedPairs.length, 1);
  assert.equal(sc.confirmedPairs[0].basis, 'judge');
  assert.deepEqual(sc.singleSidedA, []);
  assert.deepEqual(sc.singleSidedB, []);
  assert.deepEqual(cmp.stats.judge, { matchRequests: 1, judgeUnmatched: 0, judgeContest: 0, judgeUnresolved: 0, judgeOverridden: 0, judgeUnresolvedScenarios: 0, judgeOnConflictB: 0, extrasByLabel: { 'extra-supported': 0, 'extra-trivial': 0, wrong: 0 } });
  const adj = adjudicate(cmp);
  const gold = adj.scenarios[0].gold;
  assert.equal(gold.length, 1);
  assert.equal(gold[0].confirmedByBoth, true);
  assert.equal(gold[0].basis, 'judge');
  assert.equal(gold[0].claim, '网关的发布窗口是周五');
  assert.equal(gold[0].status, 'active', '取 A 遍的值');
  assert.ok(gold[0].fieldDisagreements.some((d) => d.field === 'status' && d.a === 'active' && d.b === 'conditional'));
  assert.deepEqual(adj.stats.confirmedByBoth, { total: 1, byBasis: { key: 0, text: 0, judge: 1 } });
  assert.equal(adj.stats.judgeUnresolved, 0);
  // part：A 是 B 的一部分 → A 原子侧、B 复合侧
  const aPart = vclaim({ scenarioId: sid, scope: 'repo:j', goldId: 'SJ-A02', claim: '服务部署在 cn', evidence: [], assertion: { subject: '服务', predicate: 'region', value: 'cn', about: null } });
  const bFull = vclaim({ scenarioId: sid, scope: 'repo:j', sourcePass: 'B', goldId: 'SJ-B02', claim: '服务的主备实例都部署在 cn', evidence: [], assertion: { subject: '服务', predicate: 'deployment', value: 'cn 主备', about: null } });
  const cmpPart = comparePasses([aPart], [bFull], { judge: { [sid]: { pairs: [{ aGoldId: 'SJ-A02', bGoldId: 'SJ-B02', relation: 'part' }], unresolved: [], overridden: [], badDecision: false } } });
  assert.deepEqual(cmpPart.scenarios[0].confirmedPairs, []);
  assert.equal(cmpPart.scenarios[0].subsumedPairs.length, 1);
  assert.equal(cmpPart.scenarios[0].subsumedPairs[0].atomicA, true, 'part：A 原子侧');
  assert.equal(cmpPart.scenarios[0].subsumedPairs[0].atomicB, false, 'part：B 复合侧');
  const adjPart = adjudicate(cmpPart);
  assert.deepEqual(adjPart.scenarios[0].gold.map((g) => g.goldId), ['SJ-A02'], '原子一侧保留');
  assert.equal(adjPart.stats.granularityDisagreements, 1);
  assert.equal(adjPart.stats.judgeUnresolved, 0);
  // superset：A 包含 B → A 复合侧、B 原子侧
  const aSuper = vclaim({ scenarioId: sid, scope: 'repo:j', goldId: 'SJ-A03', claim: '服务的主备实例都部署在 cn 且下周扩容', evidence: [], assertion: { subject: '服务', predicate: 'deployment', value: 'cn 主备扩容', about: null } });
  const bPart = vclaim({ scenarioId: sid, scope: 'repo:j', sourcePass: 'B', goldId: 'SJ-B03', claim: '服务部署在 cn', evidence: [], assertion: { subject: '服务', predicate: 'region', value: 'cn', about: null } });
  const cmpSuper = comparePasses([aSuper], [bPart], { judge: { [sid]: { pairs: [{ aGoldId: 'SJ-A03', bGoldId: 'SJ-B03', relation: 'superset' }], unresolved: [], overridden: [], badDecision: false } } });
  assert.equal(cmpSuper.scenarios[0].subsumedPairs.length, 1);
  assert.equal(cmpSuper.scenarios[0].subsumedPairs[0].atomicA, false, 'superset：A 复合侧');
  assert.equal(cmpSuper.scenarios[0].subsumedPairs[0].atomicB, true, 'superset：B 原子侧');
  const adjSuper = adjudicate(cmpSuper);
  assert.deepEqual(adjSuper.scenarios[0].gold.map((g) => g.goldId), ['SJ-B03'], '原子一侧（B）保留');
  // different：两侧各记 singleSided；judge 明确判没配上 → judgeUnmatched（不与「没有有效裁决」混淆）
  const cmpDiff = comparePasses([a], [b], { judge: { [sid]: { pairs: [{ aGoldId: 'SJ-A01', bGoldId: 'SJ-B01', relation: 'different' }], unresolved: [], overridden: [], badDecision: false } } });
  assert.deepEqual(cmpDiff.scenarios[0].confirmedPairs, []);
  assert.deepEqual(cmpDiff.scenarios[0].singleSidedA, ['SJ-A01']);
  assert.deepEqual(cmpDiff.scenarios[0].singleSidedB, ['SJ-B01']);
  assert.deepEqual(cmpDiff.stats.judge, { matchRequests: 1, judgeUnmatched: 1, judgeContest: 0, judgeUnresolved: 0, judgeOverridden: 0, judgeUnresolvedScenarios: 0, judgeOnConflictB: 0, extrasByLabel: { 'extra-supported': 0, 'extra-trivial': 0, wrong: 0 } });
  const adjDiff = adjudicate(cmpDiff);
  assert.equal(adjDiff.stats.gold, 2);
  assert.equal(adjDiff.stats.judgeUnmatched, 1);
  assert.equal(adjDiff.stats.judgeUnresolved, 0);
  // 缺文件 / 坏 JSON：整场景保持单侧，计 judgeUnresolvedScenarios
  const root = scratch('b10-7c-dec');
  mkdirSync(root, { recursive: true });
  const applied = applyMatchDecisions({ passA: [a], passB: [b], decisionsDir: root });
  assert.deepEqual(applied[sid], { pairs: [], unresolved: [{ aGoldId: 'SJ-A01', goldId: null, reason: 'bad-decision' }], overridden: [], affirmedSame: [], extras: [], badDecision: true });
  const cmpMiss = comparePasses([a], [b], { judge: applied });
  assert.deepEqual(cmpMiss.scenarios[0].singleSidedA, ['SJ-A01']);
  assert.deepEqual(cmpMiss.scenarios[0].singleSidedB, ['SJ-B01']);
  assert.deepEqual(cmpMiss.stats.judge, { matchRequests: 1, judgeUnmatched: 0, judgeContest: 0, judgeUnresolved: 1, judgeOverridden: 0, judgeUnresolvedScenarios: 1, judgeOnConflictB: 0, extrasByLabel: { 'extra-supported': 0, 'extra-trivial': 0, wrong: 0 } });
  writeFileSync(join(root, `${sid}.json`), '{not json');
  const applied2 = applyMatchDecisions({ passA: [a], passB: [b], decisionsDir: root });
  assert.equal(applied2[sid].badDecision, true);
  assert.deepEqual(applied2[sid].pairs, []);
});

function tieFixture() {
  const sid = 'ST';
  const bGold = vclaim({ scenarioId: sid, scope: 'repo:t', sourcePass: 'B', goldId: 'ST-B01', claim: '网关的维护窗口是周末凌晨', evidence: [{ eventId: 'ST-m001', quote: '周末凌晨' }, { eventId: 'ST-m002', quote: '维护' }], assertion: { subject: '网关', predicate: 'window', value: '周末凌晨', about: null } });
  const aLose = vclaim({ scenarioId: sid, scope: 'repo:t', goldId: 'ST-A01', claim: '网关维护窗口在周末', evidence: [{ eventId: 'ST-m001', quote: '周末' }], assertion: { subject: '网关', predicate: 'maintenance', value: '周末凌晨', about: null } });
  const aWin = vclaim({ scenarioId: sid, scope: 'repo:t', goldId: 'ST-A02', claim: '网关的维护窗口是周末凌晨两点起', evidence: [{ eventId: 'ST-m001', quote: '周末凌晨' }, { eventId: 'ST-m002', quote: '维护' }], assertion: { subject: '网关', predicate: 'maint_window', value: '周末凌晨', about: null } });
  return { sid, bGold, aLose, aWin };
}

test('B10-7d 一条 B 被多条 A 判 same：pairing-v2 的 tie-break 胜者确认、败者按未配落账（gold 侧语义见 B10-7l）', () => {
  const { sid, bGold, aLose, aWin } = tieFixture();
  const dec = { scenarioId: sid, pairs: [{ candId: 'ST-A01', goldId: 'ST-B01', relation: 'same' }, { candId: 'ST-A02', goldId: 'ST-B01', relation: 'same' }], extras: [] };
  const root = scratch('b10-7d');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, `${sid}.json`), `${JSON.stringify(dec, null, 2)}\n`);
  const applied = applyMatchDecisions({ passA: [aLose, aWin], passB: [bGold], decisionsDir: root });
  assert.deepEqual(applied[sid].pairs, [{ aGoldId: 'ST-A02', bGoldId: 'ST-B01', relation: 'same' }], '证据覆盖更优者胜（pairing-v2 H4）');
  assert.deepEqual(applied[sid].unresolved, [{ aGoldId: 'ST-A01', goldId: 'ST-B01', reason: 'tie-lost' }]);
  assert.deepEqual(applied[sid].affirmedSame, [{ aGoldId: 'ST-A01', bGoldId: 'ST-B01' }, { aGoldId: 'ST-A02', bGoldId: 'ST-B01' }], 'affirmedSame 含被竞争淘汰的 same 对（裁决原文）');
  const cmp = comparePasses([aLose, aWin], [bGold], { judge: applied });
  const sc = cmp.scenarios[0];
  assert.equal(sc.confirmedPairs.length, 1);
  assert.equal(sc.confirmedPairs[0].basis, 'judge');
  assert.equal(sc.confirmedPairs[0].aGoldId, 'ST-A02');
  assert.deepEqual(sc.singleSidedA, ['ST-A01']);
});

test('B10-7l（FIX-1）judge 判 same 但竞争落单的 A 条目不进 gold：视为同一命题的重复，记 judgeContest', () => {
  const { sid, bGold, aLose, aWin } = tieFixture();
  const dec = { scenarioId: sid, pairs: [{ candId: 'ST-A01', goldId: 'ST-B01', relation: 'same' }, { candId: 'ST-A02', goldId: 'ST-B01', relation: 'same' }], extras: [] };
  const root = scratch('b10-7l');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, `${sid}.json`), `${JSON.stringify(dec, null, 2)}\n`);
  const applied = applyMatchDecisions({ passA: [aLose, aWin], passB: [bGold], decisionsDir: root });
  const cmp = comparePasses([aLose, aWin], [bGold], { judge: applied });
  assert.deepEqual(cmp.scenarios[0].judgeContestA, [{ aIdx: 0, aGoldId: 'ST-A01', bGoldId: 'ST-B01' }]);
  assert.deepEqual(cmp.stats.judge, { matchRequests: 1, judgeUnmatched: 0, judgeContest: 1, judgeUnresolved: 0, judgeOverridden: 0, judgeUnresolvedScenarios: 0, judgeOnConflictB: 0, extrasByLabel: { 'extra-supported': 0, 'extra-trivial': 0, wrong: 0 } });
  const adj = adjudicate(cmp);
  const scAdj = adj.scenarios[0];
  assert.deepEqual(scAdj.gold.map((g) => g.goldId), ['ST-A02'], '败者不进 gold：该命题只以胜者（confirmed）一份存在');
  assert.deepEqual(scAdj.judgeContest, [{ goldId: 'ST-A01', claim: '网关维护窗口在周末', bGoldId: 'ST-B01' }]);
  assert.equal(adj.stats.judgeContest, 1);
  assert.equal(adj.stats.judgeUnresolved, 0);
  assert.equal(adj.stats.judgeUnmatched, 0);
  assert.equal(adj.stats.singleSided.total, 0);
  const gs = buildGoldset({ scenarios: miniCorpus(), adjudicated: adj, annotators: annotators(), generatedAt: '2026-12-10T00:00:00Z' });
  assert.equal(gs.stats.judgeContest, 1);
  const file = join(root, 'goldset-v2.json');
  writeFileSync(file, JSON.stringify(gs));
  const loaded = loadGoldset(file);
  assert.deepEqual(loaded.goldOf(sid).map((g) => g.goldId), ['ST-A02'], '产物可读回且败者不在其中');
});

test('B10-7m（FIX-1）两条 A 与同一条 B 全平局：gold 里该命题只有一份（B 侧），两条 A 都记 judgeContest', () => {
  const sid = 'SU';
  const bGold = vclaim({ scenarioId: sid, scope: 'repo:u', sourcePass: 'B', goldId: 'SU-B01', claim: '网关的备份窗口是周日 02:00', evidence: [{ eventId: 'SU-m001', quote: '周日' }, { eventId: 'SU-m002', quote: '02:00' }], assertion: { subject: '网关', predicate: 'backup_window', value: '周日 02:00', about: null } });
  const a1 = vclaim({ scenarioId: sid, scope: 'repo:u', goldId: 'SU-A01', claim: '网关备份安排在周日凌晨', evidence: [{ eventId: 'SU-m001', quote: '周日' }, { eventId: 'SU-m002', quote: '02:00' }], assertion: { subject: '网关', predicate: 'backup_time', value: '周日', about: null } });
  const a2 = vclaim({ scenarioId: sid, scope: 'repo:u', goldId: 'SU-A02', claim: '网关的备份时段为周日凌晨两点', evidence: [{ eventId: 'SU-m001', quote: '周日' }, { eventId: 'SU-m002', quote: '02:00' }], assertion: { subject: '网关', predicate: 'backup_slot', value: '周日 02:00', about: null } });
  const dec = { scenarioId: sid, pairs: [{ candId: 'SU-A01', goldId: 'SU-B01', relation: 'same' }, { candId: 'SU-A02', goldId: 'SU-B01', relation: 'same' }], extras: [] };
  const root = scratch('b10-7m');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, `${sid}.json`), `${JSON.stringify(dec, null, 2)}\n`);
  const applied = applyMatchDecisions({ passA: [a1, a2], passB: [bGold], decisionsDir: root });
  assert.deepEqual(applied[sid].pairs, [], '末位平局：全部落 unresolved（pairing-v2 H4）');
  assert.deepEqual(applied[sid].unresolved.map((u) => u.reason), ['tie-unresolved', 'tie-unresolved']);
  const cmp = comparePasses([a1, a2], [bGold], { judge: applied });
  assert.deepEqual(cmp.stats.judge, { matchRequests: 1, judgeUnmatched: 0, judgeContest: 2, judgeUnresolved: 0, judgeOverridden: 0, judgeUnresolvedScenarios: 0, judgeOnConflictB: 0, extrasByLabel: { 'extra-supported': 0, 'extra-trivial': 0, wrong: 0 } });
  const adj = adjudicate(cmp);
  const scAdj = adj.scenarios[0];
  assert.deepEqual(scAdj.gold.map((g) => g.goldId), ['SU-B01'], '对面的 B 没被任何人确认 → 照常单侧进 gold，该命题恰好一份');
  assert.deepEqual(scAdj.judgeContest.map((c) => c.goldId), ['SU-A01', 'SU-A02']);
  assert.equal(adj.stats.judgeContest, 2);
  assert.equal(adj.stats.singleSided.total, 1);
  const gs = buildGoldset({ scenarios: miniCorpus(), adjudicated: adj, annotators: annotators(), generatedAt: '2026-12-10T00:00:00Z' });
  const file = join(root, 'goldset-v2.json');
  writeFileSync(file, JSON.stringify(gs));
  assert.doesNotThrow(() => loadGoldset(file), 'judgeContest 条目不在 gold，不变量成立');
});

test('B10-7n（FIX-2）judge 用 extras 明确判没配上 → judgeUnmatched=1、judgeUnresolved=0，两侧照常 singleSided', () => {
  const sid = 'SV';
  const a = vclaim({ scenarioId: sid, scope: 'repo:v', goldId: 'SV-A01', claim: '网关支持 ipv6', evidence: [], assertion: { subject: '网关', predicate: 'protocol', value: 'ipv6', about: null } });
  const b = vclaim({ scenarioId: sid, scope: 'repo:v', sourcePass: 'B', goldId: 'SV-B01', claim: '网关仅限 ipv4', evidence: [], assertion: { subject: '网关', predicate: 'family', value: 'ipv4', about: null } });
  const dec = { scenarioId: sid, pairs: [], extras: [{ candId: 'SV-A01', label: 'extra-supported' }] };
  const root = scratch('b10-7n');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, `${sid}.json`), `${JSON.stringify(dec, null, 2)}\n`);
  const applied = applyMatchDecisions({ passA: [a], passB: [b], decisionsDir: root });
  assert.deepEqual(applied[sid].unresolved, [{ aGoldId: 'SV-A01', goldId: null, reason: 'judge-unmatched' }]);
  assert.deepEqual(applied[sid].affirmedSame, []);
  const cmp = comparePasses([a], [b], { judge: applied });
  assert.deepEqual(cmp.stats.judge, { matchRequests: 1, judgeUnmatched: 1, judgeContest: 0, judgeUnresolved: 0, judgeOverridden: 0, judgeUnresolvedScenarios: 0, judgeOnConflictB: 0, extrasByLabel: { 'extra-supported': 1, 'extra-trivial': 0, wrong: 0 } }, 'extras 标签分布同步计数');
  assert.deepEqual(cmp.scenarios[0].singleSidedA, ['SV-A01']);
  assert.deepEqual(cmp.scenarios[0].singleSidedB, ['SV-B01']);
  const adj = adjudicate(cmp);
  assert.equal(adj.scenarios[0].gold.length, 2, '明确判没配上 = 正常结局，两侧各保留');
  assert.equal(adj.stats.judgeUnmatched, 1);
  assert.equal(adj.stats.judgeUnresolved, 0);
  assert.equal(adj.scenarios[0].judgeContest, undefined);
});

test('B10-7o（FIX-2）分桶恒等式是闸：不在待配名单里的 A 条目被映射记成 judge-unmatched → 抛错，不静默落账', () => {
  const sid = 'SW';
  const a = vclaim({ scenarioId: sid, scope: 'repo:w', goldId: 'SW-A01', claim: '网关支持 ipv6', evidence: [], assertion: { subject: '网关', predicate: 'protocol', value: 'ipv6', about: null } });
  const b = vclaim({ scenarioId: sid, scope: 'repo:w', sourcePass: 'B', goldId: 'SW-B01', claim: '网关支持 ipv6', evidence: [], assertion: { subject: '网关', predicate: 'protocol', value: 'ipv6', about: null } });
  // 判定键确认 → A01 不需要盲判（待配名单为空）；伪造的 judge 映射却把它记成 judge-unmatched
  const judge = { [sid]: { pairs: [], unresolved: [{ aGoldId: 'SW-A01', goldId: null, reason: 'judge-unmatched' }], overridden: [], affirmedSame: [], badDecision: false } };
  assert.throws(() => comparePasses([a], [b], { judge }), /分桶恒等式被破坏/);
});

test('B10-7p 同族两遍（--allow-same-family）时报告不得写「两个不同模型族」：如实写同族与同源偏差；judge 与某遍同模型也写明', () => {
  const stats = {
    scenarioCount: 30, corpusScenarioCount: 218, gold: 12,
    confirmedByBoth: { total: 5, byBasis: { key: 3, text: 1, judge: 1 } },
    singleSided: { total: 7, A: 4, B: 3 },
    unresolved: 2, granularityDisagreements: 1, dedup: 3, dedupSource: 'reports',
    goldPerScenario: { 0: 20, 1: 10 }, scenariosWithShouldReject: 2, scenariosWithoutAnnotations: 0,
    matchRequests: 1, judgeUnmatched: 0, judgeContest: 0, judgeUnresolved: 0, judgeOverridden: 0, judgeUnresolvedScenarios: 0,
  };
  const base = {
    goldsetVersion: 'goldset-v2', annotationMode: 'model-dual-blinded', policy: 'union-policy@v2',
    promptVersion: 'gold-annotate-prompt@v1', generatedAt: '2026-12-11T00:00:00Z', corpus: { digest: 'abcd1234', scenarioCount: 218 },
    matchJudge: { family: 'glm', model: 'glm-5.4', promptVersion: 'pair-judge-prompt@v1', ruleSet: 'judgement-key+blind-judge@v2' },
  };
  const same = annotateReportMd(stats, {
    ...base,
    annotators: [{ pass: 'A', family: 'glm', model: 'glm-5.3-flash' }, { pass: 'B', family: 'glm', model: 'glm-5.4' }],
  });
  assert.ok(!same.includes('两个不同模型族'), '同族两遍不得声称「两个不同模型族」');
  assert.ok(same.includes('「不同模型族」要求未满足'));
  assert.ok(same.includes('glm-5.3-flash') && same.includes('glm-5.4'), '两遍的实际模型要写进声明');
  assert.ok(same.includes('同源偏差未排除'));
  assert.ok(same.includes('同一模型'), 'judge 与 B 遍是同一个模型要写明');
  const diff = annotateReportMd(stats, {
    ...base,
    annotators: [{ pass: 'A', family: 'glm', model: 'glm-5.3-flash' }, { pass: 'B', family: 'claude', model: 'x-1' }],
  });
  assert.ok(diff.includes('两个不同模型族'));
  assert.ok(diff.includes('两侧 subject 兼容'), '文本确认 V2 的口径：文本相同且语气一致、主体兼容');
  assert.ok(!diff.includes('判定键不全而归一化命题文本相同'), '旧口径（要求键不全）不得残留');
});

// ———————— 审核 I 必修（F1–F6）——————

test('B10-7q（F1）跨 basis 竞争败者不进 gold：A1 键确认 B1、A2 与 B1 同文且键不全 → A2 记 cross-basis、repGoldId 指向代表', () => {
  const sid = 'TQ';
  const a1 = vclaim({ scenarioId: sid, scope: 'repo:q', goldId: 'TQ-A01', claim: '网关的端口是 8080', evidence: [], assertion: { subject: '网关', predicate: 'port', value: '8080', about: null } });
  const a2 = vclaim({ scenarioId: sid, scope: 'repo:q', goldId: 'TQ-A02', claim: '网关端口为 8080', evidence: [], assertion: { subject: '网关', predicate: null, value: null, about: null } });
  const b1 = vclaim({ scenarioId: sid, scope: 'repo:q', sourcePass: 'B', goldId: 'TQ-B01', claim: '网关端口为 8080', evidence: [], assertion: { subject: '网关', predicate: 'port', value: '8080', about: null } });
  const cmp = comparePasses([a1, a2], [b1]);
  assert.deepEqual(cmp.scenarios[0].confirmedPairs.map((p) => `${p.aGoldId}~${p.bGoldId}:${p.basis}`), ['TQ-A01~TQ-B01:key']);
  assert.deepEqual(cmp.scenarios[0].singleSidedA, ['TQ-A02']);
  const adj = adjudicate(cmp);
  const scAdj = adj.scenarios[0];
  assert.deepEqual(scAdj.gold.map((g) => g.goldId), ['TQ-A01'], 'A2 是同一命题的改写（与确认对 B 侧同文），不进 gold');
  assert.deepEqual(scAdj.textContest, [{ side: 'A', goldId: 'TQ-A02', claim: '网关端口为 8080', kind: 'cross-basis', repGoldId: 'TQ-B01' }], '代表可以是确认对的 B 侧条目（漏口 a：只比 A 侧文本会漏）');
  assert.equal(adj.stats.textContest, 1);
  assert.deepEqual(adj.stats.textContestByKind, { 'cross-basis': 1, 'same-pass': 0 });
});

test('B10-7r（F1）同遍同文无人确认：每遍各留一条，其余记 same-pass；B 侧同理', () => {
  const sid = 'TR';
  const a1 = vclaim({ scenarioId: sid, scope: 'repo:r', goldId: 'TR-A01', claim: '端口是 8080', evidence: [], assertion: { subject: null, about: null, predicate: 'port', value: '8080' } });
  const a2 = vclaim({ scenarioId: sid, scope: 'repo:r', goldId: 'TR-A02', claim: '端口是 8080', evidence: [], assertion: { subject: '网关', about: null, predicate: 'port', value: '8080' } });
  const b1 = vclaim({ scenarioId: sid, scope: 'repo:r', sourcePass: 'B', goldId: 'TR-B01', claim: '超时是 30 秒', evidence: [], assertion: { subject: null, about: null, predicate: 'timeout', value: '30s' } });
  const b2 = vclaim({ scenarioId: sid, scope: 'repo:r', sourcePass: 'B', goldId: 'TR-B02', claim: '超时是 30 秒', evidence: [], assertion: { subject: '网关', about: null, predicate: 'timeout', value: '30s' } });
  // 跨遍文本不同 → 全部 different；同遍 pairRelation 互为 confirmed（subject 一侧为 null）
  assert.deepEqual(pairRelation(a1, a2), { relation: 'confirmed', basis: 'text' });
  assert.deepEqual(pairRelation(a1, b1), { relation: 'different' });
  const cmp = comparePasses([a1, a2], [b1, b2]);
  assert.deepEqual(cmp.scenarios[0].confirmedPairs, []);
  const adj = adjudicate(cmp);
  const scAdj = adj.scenarios[0];
  assert.deepEqual(scAdj.gold.map((g) => g.goldId), ['TR-A01', 'TR-B01'], '每遍各留一条');
  assert.deepEqual(scAdj.textContest, [
    { side: 'A', goldId: 'TR-A02', claim: '端口是 8080', kind: 'same-pass', repGoldId: 'TR-A01' },
    { side: 'B', goldId: 'TR-B02', claim: '超时是 30 秒', kind: 'same-pass', repGoldId: 'TR-B01' },
  ]);
  assert.deepEqual(adj.stats.textContestByKind, { 'cross-basis': 0, 'same-pass': 2 });
});

test('B10-7s（F1）文本相同但语气不同的两条同遍条目都保留（pairRelation 非 confirmed 不算重复）', () => {
  const sid = 'TS';
  const a1 = vclaim({ scenarioId: sid, scope: 'repo:s', goldId: 'TS-A01', claim: '端口是 8080', evidence: [], assertion: { subject: '网关', about: null, predicate: 'port', value: '8080', speechAct: 'state' } });
  const a2 = vclaim({ scenarioId: sid, scope: 'repo:s', goldId: 'TS-A02', claim: '端口是 8080', evidence: [], assertion: { subject: '网关', about: null, predicate: 'port', value: '8080', speechAct: 'decide' } });
  assert.deepEqual(pairRelation(a1, a2), { relation: 'conflict-speechact' });
  const adj = adjudicate(comparePasses([a1, a2], []));
  const scAdj = adj.scenarios[0];
  assert.deepEqual(scAdj.gold.map((g) => g.goldId), ['TS-A01', 'TS-A02'], '语气不同不是同一命题的重复，两条都保留');
  assert.equal(scAdj.textContest, undefined);
  assert.equal(adj.stats.textContest, undefined);
});

test('B10-7t（F1）收尾不变量：gold 内两条互为 confirmed（pairRelation）→ adjudicate 抛错', () => {
  const sid = 'TT';
  const mk = (k) => vclaim({ scenarioId: sid, scope: 'repo:t', goldId: `TT-${k}`, claim: '网关的端口是 8080', evidence: [], assertion: { subject: '网关', predicate: 'port', value: '8080', about: null } });
  // 模拟合账层被改坏：同一命题的两条 A 条目都被当成确认对写进 compared（正常一对一合账不可能产出）
  const broken = {
    policyVersion: POLICY_VERSION,
    stats: { scenarioCount: 1, pairCount: 0, relations: { 'confirmed-key': 0, 'confirmed-text': 0, 'conflict-speechact': 0, 'conflict-value': 0, subsumed: 0, different: 0 } },
    scenarios: [{
      scenarioId: sid,
      claimsA: [mk('A01'), mk('A02')],
      claimsB: [mk('B01'), mk('B02')],
      rejectA: null, rejectB: null,
      pairs: [],
      confirmedPairs: [
        { aIdx: 0, bIdx: 0, aGoldId: 'TT-A01', bGoldId: 'TT-B01', relation: 'confirmed', basis: 'key', fieldDisagreements: [] },
        { aIdx: 1, bIdx: 1, aGoldId: 'TT-A02', bGoldId: 'TT-B02', relation: 'confirmed', basis: 'key', fieldDisagreements: [] },
      ],
      conflictPairs: [], subsumedPairs: [],
      singleSidedA: [], singleSidedB: [],
      fateA: [null, null], fateB: [null, null],
    }],
  };
  assert.throws(() => adjudicate(broken), /互为 confirmed|重复进 gold/);
});

test('B10-7u（F2）candidate-multi-gold 不算 affirmedSame：条目保持单侧、计 judgeUnresolved，不记 judgeContest', () => {
  const sid = 'TU';
  const a = vclaim({ scenarioId: sid, scope: 'repo:u2', goldId: 'TU-A01', claim: '网关使用 http/2', evidence: [], assertion: { subject: '网关', predicate: 'protocol', value: 'http/2', about: null } });
  const b1 = vclaim({ scenarioId: sid, scope: 'repo:u2', sourcePass: 'B', goldId: 'TU-B01', claim: '网关跑在 http/2 上', evidence: [], assertion: { subject: '网关', predicate: 'proto', value: 'http2', about: null } });
  const b2 = vclaim({ scenarioId: sid, scope: 'repo:u2', sourcePass: 'B', goldId: 'TU-B02', claim: '网关的传输协议是 http/2', evidence: [], assertion: { subject: '网关', predicate: 'transport', value: 'http2', about: null } });
  const dec = { scenarioId: sid, pairs: [{ candId: 'TU-A01', goldId: 'TU-B01', relation: 'same' }, { candId: 'TU-A01', goldId: 'TU-B02', relation: 'same' }], extras: [] };
  const root = scratch('b10-7u');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, `${sid}.json`), `${JSON.stringify(dec, null, 2)}\n`);
  const applied = applyMatchDecisions({ passA: [a], passB: [b1, b2], decisionsDir: root });
  assert.deepEqual(applied[sid].affirmedSame, [], 'judge 把同一候选配到两条 gold 属自相矛盾，不算 affirmed');
  assert.deepEqual(applied[sid].unresolved, [{ aGoldId: 'TU-A01', goldId: 'TU-B01', reason: 'candidate-multi-gold' }], '自相矛盾的候选按条目留一条记录');
  const cmp = comparePasses([a], [b1, b2], { judge: applied });
  assert.deepEqual(cmp.stats.judge, { matchRequests: 1, judgeUnmatched: 0, judgeContest: 0, judgeUnresolved: 1, judgeOverridden: 0, judgeUnresolvedScenarios: 0, judgeOnConflictB: 0, extrasByLabel: { 'extra-supported': 0, 'extra-trivial': 0, wrong: 0 } });
  const adj = adjudicate(cmp);
  assert.equal(adj.stats.judgeUnresolved, 1);
  assert.equal(adj.stats.judgeContest, 0);
  assert.equal(adj.scenarios[0].judgeContest, undefined);
  assert.equal(adj.scenarios[0].gold.length, 3, 'A 与两条 B 都按单侧保留（不同命题）');
});

test('B10-7v（F3）裁决与请求包指纹绑定：改输入后旧 index → 抛错；包装 requestHash 不符 → bad-decision；无 index → none', () => {
  const sid = 'TV2';
  const blindRow = { scenarioId: sid, language: 'zh', source: { scope: 'repo:v2' }, events: [{ eventId: `${sid}-m001`, role: 'user', ts: 't1', text: '网关端口是 8080，先不要启用自动回滚开关。' }] };
  const corpus = [{ scenarioId: sid, family: 'f', language: 'zh', split: 'dev', source: { kind: 'k', sourceEpoch: 1, scope: 'repo:v2' }, events: blindRow.events, gold: [], shouldReject: null, adversarial: null }];
  const claim = (text, a, quote) => ({ claim: text, type: 'decision', role: 'user', status: 'active', assertion: { speaker: 'user', subject: a.subject, predicate: a.predicate, value: a.value, speechAct: a.sa ?? 'decide', negated: a.neg ?? true, about: null, condition: null }, evidence: [{ eventId: `${sid}-m001`, quote }] });
  const passB = [{ scenarioId: sid, claims: [claim('这次先不要启用自动回滚开关', { subject: '自动回滚开关', predicate: 'feature', value: null }, '先不要启用自动回滚开关')], shouldReject: null }];
  const passA1 = [{ scenarioId: sid, claims: [claim('这次不启用自动回滚开关', { subject: '自动回滚开关', predicate: 'rollback', value: null }, '先不要启用自动回滚开关')], shouldReject: null }];
  const passA2 = [{ scenarioId: sid, claims: [claim('网关的端口是 8080', { subject: '网关', predicate: 'port', value: '8080', sa: 'state', neg: false }, '网关端口是 8080')], shouldReject: null }];
  const v = (rows, pass) => validatePass(rows, [blindRow], { pass }).valid;
  const A1 = v(passA1, 'A'); const A2 = v(passA2, 'A'); const B = v(passB, 'B');
  const root = scratch('b10-7v');
  const prep = prepareMatch({ passA: A1, passB: B, scenarios: corpus, outDir: root });
  const fp = prep.files[0].fingerprint;
  assert.match(fp, /^sha256:[0-9a-f]{64}$/);
  // ① prepare 时的输入 + 匹配的 index：通过，meta/stat 记 fingerprint
  const decDir = join(root, 'decisions');
  mkdirSync(decDir, { recursive: true });
  writeFileSync(join(decDir, `${sid}.json`), `${JSON.stringify({ scenarioId: sid, pairs: [{ candId: `${sid}-A01`, goldId: `${sid}-B01`, relation: 'same' }], extras: [] }, null, 2)}\n`);
  const applied = applyMatchDecisions({ passA: A1, passB: B, decisionsDir: decDir, matchIndex: join(root, 'index.json'), scenarios: corpus });
  assert.equal(applied[sid].badDecision, false);
  // ② 重标后的输入 + 旧 index：重建请求包指纹不符 → 抛错
  assert.throws(() => applyMatchDecisions({ passA: A2, passB: B, decisionsDir: decDir, matchIndex: join(root, 'index.json'), scenarios: corpus }), /指纹|match-prepare/);
  // ③ 包装裁决带旧 requestHash（输入没变，index 能对上）：该场景按 bad-decision
  const decWrapped = join(root, 'dec-wrapped');
  mkdirSync(decWrapped, { recursive: true });
  writeFileSync(join(decWrapped, `${sid}.json`), `${JSON.stringify({ scenarioId: sid, model: 'judge-m', requestHash: 'sha256:' + '0'.repeat(64), decision: { scenarioId: sid, pairs: [{ candId: `${sid}-A01`, goldId: `${sid}-B01`, relation: 'same' }], extras: [] } }, null, 2)}\n`);
  const appliedStale = applyMatchDecisions({ passA: A1, passB: B, decisionsDir: decWrapped, matchIndex: join(root, 'index.json'), scenarios: corpus });
  assert.equal(appliedStale[sid].badDecision, true, 'requestHash 与重建请求包不符 → 整场景 bad-decision');
  const cmpStale = comparePasses(A1, B, { judge: appliedStale });
  assert.equal(cmpStale.stats.judge.judgeUnresolvedScenarios, 1);
  assert.deepEqual(cmpStale.scenarios[0].confirmedPairs, []);
  // ④ 匹配的包装裁决 + index：正常确认
  const decOk = join(root, 'dec-ok');
  mkdirSync(decOk, { recursive: true });
  writeFileSync(join(decOk, `${sid}.json`), `${JSON.stringify({ scenarioId: sid, model: 'judge-m', requestHash: fp, decision: { scenarioId: sid, pairs: [{ candId: `${sid}-A01`, goldId: `${sid}-B01`, relation: 'same' }], extras: [] } }, null, 2)}\n`);
  const appliedOk = applyMatchDecisions({ passA: A1, passB: B, decisionsDir: decOk, matchIndex: join(root, 'index.json'), scenarios: corpus });
  assert.equal(appliedOk[sid].badDecision, false);
  // ⑤ index 缺该场景的记录（陈旧 index）→ 抛错
  const staleIndex = join(root, 'stale-index.json');
  writeFileSync(staleIndex, `${JSON.stringify({ files: [] }, null, 2)}\n`);
  assert.throws(() => applyMatchDecisions({ passA: A1, passB: B, decisionsDir: decDir, matchIndex: staleIndex, scenarios: corpus }), /缺该场景的请求包记录/, '陈旧 index（没有该场景的记录）同样 fail-closed');
  // ⑥ CLI：无 index → matchBinding 'none' + 报告声明；有 index → 'fingerprint'
  const root2 = scratch('b10-7v-cli');
  const { corpusDir, valDir } = setupE2e(root2);
  // 先把 B 遍换成 judge 版标注并重新 validate，再 match-prepare（index 必须对应最终输入）
  const annB = judgeE2eAnnotations();
  writeFileSync(join(root2, 'annotations-b.jsonl'), `${annB.b.map((r) => JSON.stringify(r)).join('\n')}\n`);
  const rB = spawnSync(process.execPath, [TOOL, 'validate', '--pass', 'B', '--annotations', join(root2, 'annotations-b.jsonl'), '--blind', join(root2, 'blind', 'blind-B.jsonl'), '--out', valDir], { encoding: 'utf8' });
  assert.equal(rB.status, 0, rB.stderr);
  const matchDir = join(root2, 'match');
  const rMatch = spawnSync(process.execPath, [TOOL, 'match-prepare', '--a', join(valDir, 'passA.valid.jsonl'), '--b', join(valDir, 'passB.valid.jsonl'), '--corpus', corpusDir, '--out', matchDir], { encoding: 'utf8' });
  assert.equal(rMatch.status, 0, rMatch.stderr);
  const decDir2 = join(matchDir, 'decisions');
  mkdirSync(decDir2, { recursive: true });
  for (const sid2 of ['S902', 'S907']) {
    writeFileSync(join(decDir2, `${sid2}.json`), `${JSON.stringify({ scenarioId: sid2, pairs: [{ candId: `${sid2}-A01`, goldId: `${sid2}-B01`, relation: 'same' }], extras: [] }, null, 2)}\n`);
  }
  const buildDir = join(root2, 'build-none');
  mkdirSync(join(root2, 'elsewhere'), { recursive: true });
  const rNone = buildCmd(root2, buildDir, { extra: ['--match-decisions', join(root2, 'elsewhere'), '--judge-family', 'fam-j', '--judge-model', 'judge-x'] });
  assert.equal(rNone.status, 0, rNone.stderr);
  let gs = JSON.parse(readFileSync(join(buildDir, 'goldset-v2.json'), 'utf8'));
  assert.equal(gs.matchBinding, 'none', 'index 不在裁决目录旁且未显式给出 → none');
  assert.equal(gs.stats.matchBinding, 'none');
  const md = readFileSync(join(buildDir, 'ANNOTATION-draft.md'), 'utf8');
  assert.ok(md.includes('裁决未与请求包指纹绑定'), '报告写明未绑定');
  const buildDir2 = join(root2, 'build-fp');
  const rFp = buildCmd(root2, buildDir2, { extra: ['--match-decisions', decDir2, '--judge-family', 'fam-j', '--judge-model', 'judge-x'] });
  assert.equal(rFp.status, 0, rFp.stderr, 'decisions 目录旁有 index.json → 自动核对');
  gs = JSON.parse(readFileSync(join(buildDir2, 'goldset-v2.json'), 'utf8'));
  assert.equal(gs.matchBinding, 'fingerprint');
  assert.equal(gs.stats.matchBinding, 'fingerprint');
  // ⑦ 篡改 passA.valid.jsonl 后用旧 index build → 非零退出
  const valText = readFileSync(join(valDir, 'passA.valid.jsonl'), 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  const s906 = valText.find((e) => e.goldId === 'S906-A02');
  s906.claim = 'upstream pool 恢复完成';
  writeFileSync(join(valDir, 'passA.valid.jsonl'), `${valText.map((e) => JSON.stringify(e)).join('\n')}\n`);
  const rStale = buildCmd(root2, join(root2, 'build-stale'), { extra: ['--match-decisions', decDir2, '--judge-family', 'fam-j', '--judge-model', 'judge-x'] });
  assert.notEqual(rStale.status, 0, '重建请求包指纹与 index 不符 → 报错退出');
  assert.ok(rStale.stderr.includes('指纹'), rStale.stderr);
});

test('B10-7w（F4）judge 族别声明：空串报错；包装 model 与声明不符 → 抛错指出文件名；族别未知时报告写「judge 族别未声明」', () => {
  const sid = 'TW';
  const a = vclaim({ scenarioId: sid, scope: 'repo:w2', goldId: 'TW-A01', claim: '网关使用 http/2', evidence: [], assertion: { subject: '网关', predicate: 'protocol', value: 'http/2', about: null } });
  const b = vclaim({ scenarioId: sid, scope: 'repo:w2', sourcePass: 'B', goldId: 'TW-B01', claim: '网关跑在 http/2 上', evidence: [], assertion: { subject: '网关', predicate: 'proto', value: 'http2', about: null } });
  const root = scratch('b10-7w');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, `${sid}.json`), `${JSON.stringify({ scenarioId: sid, model: 'other-model', decision: { scenarioId: sid, pairs: [{ candId: 'TW-A01', goldId: 'TW-B01', relation: 'same' }], extras: [] } }, null, 2)}\n`);
  assert.throws(() => applyMatchDecisions({ passA: [a], passB: [b], decisionsDir: root, judgeModel: 'judge-x' }), /other-model.*TW\.json|TW\.json.*other-model/, '包装 model 与声明不符 → 抛错并指出文件名');
  const applied = applyMatchDecisions({ passA: [a], passB: [b], decisionsDir: root });
  assert.equal(applied[sid].badDecision, false, '未声明 model 时不比对');
  // 族别未知 → 报告写「judge 族别未声明」
  const adj = adjudicate(comparePasses([a], [b], { judge: applied }));
  const md = annotateReportMd({ ...adj.stats, matchRequests: 1, judgeUnmatched: 0, judgeContest: 0, judgeUnresolved: 0, judgeOverridden: 0, judgeUnresolvedScenarios: 0 }, {
    goldsetVersion: 'goldset-v2', annotationMode: 'model-dual-blinded', policy: 'union-policy@v2', promptVersion: 'gold-annotate-prompt@v1',
    generatedAt: 'X', corpus: { digest: 'd', scenarioCount: 1 },
    matchJudge: { family: null, model: null, promptVersion: 'pair-judge-prompt@v1', ruleSet: 'judgement-key+blind-judge@v2' },
    annotators: [{ pass: 'A', family: 'fa', model: 'ma' }, { pass: 'B', family: 'fb', model: 'mb' }],
  });
  assert.ok(md.includes('judge 族别未声明'), '族别未知不得写「与两遍标注者均不同族」');
  assert.ok(!md.includes('与两遍标注者均不同族'));
});

test('B10-7x（F5）judgeOnConflictB / extras 分布 / 文本确认 V2 提示计数 / I2 推翻计数 / different+extras 同给算一致', () => {
  // ① judgeOnConflictB：被接受的 judge 配对里 B 侧 fate 为 conflict
  const sid = 'TY1';
  const b1 = vclaim({ scenarioId: sid, scope: 'repo:y', sourcePass: 'B', goldId: 'TY1-B01', claim: '网关重试上限是 3 次', evidence: [], assertion: { subject: '网关', predicate: 'retry_limit', value: '3 次', speechAct: 'state', negated: false, about: null } });
  const a2 = vclaim({ scenarioId: sid, scope: 'repo:y', goldId: 'TY1-A02', claim: '网关重试上限改为 3 次', evidence: [], assertion: { subject: '网关', predicate: 'retry_limit', value: '3 次', speechAct: 'decide', negated: false, about: null } });
  const a1 = vclaim({ scenarioId: sid, scope: 'repo:y', goldId: 'TY1-A01', claim: '网关的维护窗口在周日', evidence: [], assertion: { subject: '网关', predicate: 'window', value: '周日', about: null } });
  const judge = { [sid]: { pairs: [{ aGoldId: 'TY1-A01', bGoldId: 'TY1-B01', relation: 'same' }], unresolved: [], overridden: [], affirmedSame: [{ aGoldId: 'TY1-A01', bGoldId: 'TY1-B01' }], badDecision: false } };
  const cmp = comparePasses([a1, a2], [b1], { judge });
  assert.equal(cmp.stats.judge.judgeOnConflictB, 1, 'B1 的 fate 是 I2 冲突，judge same 让冲突命题以 A 的取值进 gold');
  const adj = adjudicate(cmp);
  assert.equal(adj.stats.judgeOnConflictB, 1);
  assert.deepEqual(adj.scenarios[0].gold.map((g) => g.goldId), ['TY1-A01']);
  // ② extras 标签分布
  const sid2 = 'TY2';
  const mkPair = (sidX, k) => [
    vclaim({ scenarioId: sidX, scope: 'repo:y', goldId: `${sidX}-A0${k}`, claim: `网关的属性${k}是 v${k}`, evidence: [], assertion: { subject: '网关', predicate: `prop${k}`, value: `v${k}`, about: null } }),
    vclaim({ scenarioId: sidX, scope: 'repo:y', sourcePass: 'B', goldId: `${sidX}-B0${k}`, claim: `网关属性${k}为 v${k}`, evidence: [], assertion: { subject: '网关', predicate: `attr${k}`, value: `v${k}`, about: null } }),
  ];
  const [x1a, x1b] = mkPair(sid2, 1);
  const [x2a, x2b] = mkPair(sid2, 2);
  const [x3a, x3b] = mkPair(sid2, 3);
  const decDir = scratch('b10-7x');
  mkdirSync(decDir, { recursive: true });
  writeFileSync(join(decDir, `${sid2}.json`), `${JSON.stringify({ scenarioId: sid2, pairs: [], extras: [{ candId: `${sid2}-A01`, label: 'extra-supported' }, { candId: `${sid2}-A02`, label: 'extra-trivial' }, { candId: `${sid2}-A03`, label: 'wrong' }] }, null, 2)}\n`);
  const applied2 = applyMatchDecisions({ passA: [x1a, x2a, x3a], passB: [x1b, x2b, x3b], decisionsDir: decDir });
  assert.deepEqual(applied2[sid2].extras, [{ aGoldId: `${sid2}-A01`, label: 'extra-supported' }, { aGoldId: `${sid2}-A02`, label: 'extra-trivial' }, { aGoldId: `${sid2}-A03`, label: 'wrong' }]);
  const cmp2 = comparePasses([x1a, x2a, x3a], [x1b, x2b, x3b], { judge: applied2 });
  assert.deepEqual(cmp2.stats.judge.extrasByLabel, { 'extra-supported': 1, 'extra-trivial': 1, wrong: 1 });
  const adj2 = adjudicate(cmp2);
  assert.deepEqual(adj2.stats.extrasByLabel, { 'extra-supported': 1, 'extra-trivial': 1, wrong: 1 });
  assert.equal(adj2.stats.judgeUnmatched, 3);
  // ③ 文本确认 V2 提示计数（无 judge 也会出现）
  const aV = vclaim({ scenarioId: 'TY3', scope: 'repo:y', goldId: 'TY3-A01', claim: '网关的端口是 8080', evidence: [], assertion: { subject: '网关', predicate: 'port', value: '8080', about: null } });
  const bV = vclaim({ scenarioId: 'TY3', scope: 'repo:y', sourcePass: 'B', goldId: 'TY3-B01', claim: '网关的端口是 8080', evidence: [], assertion: { subject: '网关', predicate: 'port_num', value: '8081', about: null } });
  const cmpV = comparePasses([aV], [bV]);
  assert.equal(cmpV.scenarios[0].confirmedPairs[0].basis, 'text');
  assert.equal(cmpV.stats.textConfirmValueDisagree, 1, 'basis=text 且两侧 value 都非空并不同');
  const aN = vclaim({ scenarioId: 'TY4', scope: 'repo:y', goldId: 'TY4-A01', claim: '端口是 8080', evidence: [], assertion: { subject: null, about: null, predicate: 'port', value: '8080' } });
  const bN = vclaim({ scenarioId: 'TY4', scope: 'repo:y', sourcePass: 'B', goldId: 'TY4-B01', claim: '端口是 8080', evidence: [], assertion: { subject: '网关', about: null, predicate: 'port', value: '8080' } });
  const cmpN = comparePasses([aN], [bN]);
  assert.equal(cmpN.stats.textConfirmNullSubject, 1, 'basis=text 且恰一侧 subject 为 null');
  const adjV = adjudicate(cmpV);
  assert.equal(adjV.stats.textConfirmValueDisagree, 1);
  const adjN = adjudicate(cmpN);
  assert.equal(adjN.stats.textConfirmNullSubject, 1);
  // ④ I2 机判推翻的计数来自 validateJudgeDecision 的 overridden（hand-fed judge 映射钉住落账）
  const cmpO = comparePasses([aV], [bV], { judge: { TY3: { pairs: [], unresolved: [], overridden: [{ aGoldId: 'TY3-A01', bGoldId: 'TY3-B01', reason: 'i2-key-conflict' }], affirmedSame: [], badDecision: false } } });
  assert.equal(cmpO.stats.judge.judgeOverridden, 1);
  // ⑤ 显式 different 与同一候选的 extras 同给 → 两种信号一致，记 judge-unmatched 而非 paired-and-labeled
  const sid3 = 'TY5';
  const [y1a, y1b] = mkPair(sid3, 1);
  const decDir5 = scratch('b10-7x-5');
  mkdirSync(decDir5, { recursive: true });
  writeFileSync(join(decDir5, `${sid3}.json`), `${JSON.stringify({ scenarioId: sid3, pairs: [{ candId: `${sid3}-A01`, goldId: `${sid3}-B01`, relation: 'different' }], extras: [{ candId: `${sid3}-A01`, label: 'extra-trivial' }] }, null, 2)}\n`);
  const applied5 = applyMatchDecisions({ passA: [y1a], passB: [y1b], decisionsDir: decDir5 });
  assert.deepEqual(applied5[sid3].unresolved, [{ aGoldId: `${sid3}-A01`, goldId: `${sid3}-B01`, reason: 'judge-unmatched' }]);
  const cmp5 = comparePasses([y1a], [y1b], { judge: applied5 });
  assert.equal(cmp5.stats.judge.judgeUnmatched, 1);
  assert.equal(cmp5.stats.judge.judgeUnresolved, 0);
  // ⑥ 报告句：judgeOverridden 注明正常为 0；judgeOnConflictB 声明；extras 分布进报告
  const md = annotateReportMd({ ...adj.stats, matchRequests: 1, judgeUnmatched: adj.stats.judgeUnmatched ?? 0, judgeContest: 0, judgeUnresolved: 0, judgeOverridden: 2, judgeUnresolvedScenarios: 0, judgeOnConflictB: 1, extrasByLabel: { 'extra-supported': 1, 'extra-trivial': 1, wrong: 0 } }, {
    goldsetVersion: 'goldset-v2', annotationMode: 'model-dual-blinded', policy: 'union-policy@v2', promptVersion: 'gold-annotate-prompt@v1',
    generatedAt: 'X', corpus: { digest: 'd', scenarioCount: 1 },
    matchJudge: { family: 'fam-j', model: 'judge-x', promptVersion: 'pair-judge-prompt@v1', ruleSet: 'judgement-key+blind-judge@v2' },
    annotators: [{ pass: 'A', family: 'fa', model: 'ma' }, { pass: 'B', family: 'fb', model: 'mb' }],
  });
  assert.ok(md.includes('judge 被机判推翻 2 条'), '报告含 judgeOverridden');
  assert.ok(md.includes('机判 conflict / I2 的配对不进请求包，正常为 0'), '推翻计数的报告句注明正常为 0');
  assert.ok(md.includes('会让冲突命题以 A 的取值进 gold'), 'judgeOnConflictB 的声明');
  assert.ok(md.includes('extra-supported 1'), 'extras 分布进报告');
});

test('B10-7y（F6）审核者变异钉住：漏答 → judgeUnresolved；judge-llm 包装 {decision:…} 可读；paired-and-labeled → judgeUnresolved 且不记 judgeContest', () => {
  const sid = 'TZ';
  const mk = (k, text, pred) => vclaim({ scenarioId: sid, scope: 'repo:z', goldId: `TZ-A0${k}`, claim: text, evidence: [], assertion: { subject: '网关', predicate: pred, value: `v${k}`, about: null } });
  const a1 = mk(1, '网关的属性一是 v1', 'prop1');
  const a2 = mk(2, '网关的属性二是 v2', 'prop2');
  const b1 = vclaim({ scenarioId: sid, scope: 'repo:z', sourcePass: 'B', goldId: 'TZ-B01', claim: '网关属性一为 v1', evidence: [], assertion: { subject: '网关', predicate: 'attr1', value: 'v1', about: null } });
  const b2 = vclaim({ scenarioId: sid, scope: 'repo:z', sourcePass: 'B', goldId: 'TZ-B02', claim: '网关属性二为 v2', evidence: [], assertion: { subject: '网关', predicate: 'attr2', value: 'v2', about: null } });
  const root = scratch('b10-7y');
  mkdirSync(root, { recursive: true });
  // ① 漏答：只答 A01（same），A02 没有任何裁决 → no-verdict → judgeUnresolved（不是 judgeUnmatched）
  writeFileSync(join(root, `${sid}.json`), `${JSON.stringify({ scenarioId: sid, pairs: [{ candId: 'TZ-A01', goldId: 'TZ-B01', relation: 'same' }], extras: [] }, null, 2)}\n`);
  const applied = applyMatchDecisions({ passA: [a1, a2], passB: [b1, b2], decisionsDir: root });
  assert.deepEqual(applied[sid].unresolved.filter((u) => u.aGoldId === 'TZ-A02'), [{ aGoldId: 'TZ-A02', goldId: null, reason: 'no-verdict' }]);
  const cmp = comparePasses([a1, a2], [b1, b2], { judge: applied });
  assert.equal(cmp.stats.judge.judgeUnresolved, 1, '漏答 = 没有有效裁决');
  assert.equal(cmp.stats.judge.judgeUnmatched, 0);
  assert.equal(cmp.stats.judge.judgeContest, 0);
  // ② judge-llm 包装格式 {scenarioId, model, decision: {...}} 可读
  const root2 = scratch('b10-7y-wrap');
  mkdirSync(root2, { recursive: true });
  writeFileSync(join(root2, `${sid}.json`), `${JSON.stringify({ scenarioId: sid, requestId: `judge-${sid}`, model: 'glm-5.4', promptVersion: 'pair-judge-prompt@v1', sameFamily: true, decision: { scenarioId: sid, pairs: [{ candId: 'TZ-A01', goldId: 'TZ-B01', relation: 'same' }], extras: [] } }, null, 2)}\n`);
  const appliedWrap = applyMatchDecisions({ passA: [a1, a2], passB: [b1, b2], decisionsDir: root2 });
  assert.deepEqual(appliedWrap[sid].pairs, [{ aGoldId: 'TZ-A01', bGoldId: 'TZ-B01', relation: 'same' }], '包装对象解包后照常校验落账');
  assert.equal(appliedWrap[sid].badDecision, false);
  // ③ 既配对又标注（paired-and-labeled）→ 自相矛盾：judgeUnresolved、不进 affirmedSame、不记 judgeContest
  const root3 = scratch('b10-7y-pl');
  mkdirSync(root3, { recursive: true });
  writeFileSync(join(root3, `${sid}.json`), `${JSON.stringify({ scenarioId: sid, pairs: [{ candId: 'TZ-A01', goldId: 'TZ-B01', relation: 'same' }], extras: [{ candId: 'TZ-A01', label: 'extra-supported' }] }, null, 2)}\n`);
  const appliedPL = applyMatchDecisions({ passA: [a1], passB: [b1], decisionsDir: root3 });
  assert.deepEqual(appliedPL[sid].unresolved.map((u) => u.reason), ['paired-and-labeled']);
  assert.deepEqual(appliedPL[sid].affirmedSame, [], '作废的 same 对不进 affirmedSame');
  assert.deepEqual(appliedPL[sid].pairs, []);
  const cmpPL = comparePasses([a1], [b1], { judge: appliedPL });
  assert.equal(cmpPL.stats.judge.judgeUnresolved, 1);
  assert.equal(cmpPL.stats.judge.judgeContest, 0);
  const adjPL = adjudicate(cmpPL);
  assert.equal(adjPL.stats.judgeContest, 0);
  assert.equal(adjPL.scenarios[0].judgeContest, undefined);
});

test('B10-7z（F1）两条确认对同侧互为 confirmed：只接受先到的一对，另一对两侧落单并记 textContest，不抛错', () => {
  const sid = 'TZ';
  const a1 = vclaim({ scenarioId: sid, scope: 'repo:z', goldId: 'TZ-A01', claim: '网关端口是 8080', evidence: [], assertion: { subject: '网关', predicate: 'port', value: '8080', speechAct: 'state', negated: false, about: null } });
  const a2 = vclaim({ scenarioId: sid, scope: 'repo:z', goldId: 'TZ-A02', claim: '网关端口是 8080', evidence: [], assertion: { subject: '网关', predicate: 'open_port', value: null, speechAct: 'state', negated: false, about: null } });
  const b1 = vclaim({ scenarioId: sid, scope: 'repo:z', sourcePass: 'B', goldId: 'TZ-B01', claim: '网关端口是 8080', evidence: [], assertion: { subject: '网关', predicate: 'port', value: '8080', speechAct: 'state', negated: false, about: null } });
  const b2 = vclaim({ scenarioId: sid, scope: 'repo:z', sourcePass: 'B', goldId: 'TZ-B02', claim: '网关端口是 8080', evidence: [], assertion: { subject: '网关', predicate: 'open_port', value: null, speechAct: 'state', negated: false, about: null } });
  const cmp = comparePasses([a1, a2], [b1, b2]);
  assert.deepEqual(cmp.scenarios[0].confirmedPairs.map((p) => [p.aGoldId, p.bGoldId, p.basis]), [['TZ-A01', 'TZ-B01', 'key']], '键对先被接受；与已接受条目同侧互为 confirmed 的第二对不再接受');
  assert.deepEqual(cmp.scenarios[0].singleSidedA, ['TZ-A02']);
  assert.deepEqual(cmp.scenarios[0].singleSidedB, ['TZ-B02']);
  const adj = adjudicate(cmp);
  assert.deepEqual(adj.scenarios[0].gold.map((g) => g.goldId), ['TZ-A01'], 'gold 里该命题只有一份');
  assert.deepEqual(adj.scenarios[0].textContest.map((c) => [c.side, c.goldId, c.kind]), [['A', 'TZ-A02', 'cross-basis'], ['B', 'TZ-B02', 'cross-basis']]);
});

const BASELINE = {
  statsSha: 'd99fc3b58d99e15d18219c0c38319968a527929251872892dcd22b2aecf8a953',
  compareSha: '19d1995d6243c6c144d95d20315c830da57d697e0508beed02a3a0184927bac1',
  worksheetSha: '7e9b600c2d2b977e317be602cf68ea3f3efcbd8b022845aaea62d9015a560a82',
  // ANNOTATION-draft.md 含生成时间（两次运行本来就不同）：按行掩掉「> 生成时间：」后钉 sha
  // （2026-12-11 重钉：口径声明里文本确认一句改成 V2 的描述——文本相同且语气一致、主体兼容，不再要求键不全；
  //   stats / compare / worksheet / 产物 / contentDigest 的地板不变）
  draftShaMasked: 'c5f45b8c0686b1b3b5e2cee8d93a574e6c10615921489210f8cef9fddbc80e1e',
  contentDigest: '2d27600d4d31f24c189252637730ec744bed68bfc3d0cc4102332855013e2275',
  scenariosSha: '06c5d6d2b9c28a71ae285bcf94dc680b46528272c8cda7d62b406ee8667209bc',
};

test('B10-7e 回归地板：不做语义配对时合账规则与产物格式不变（本夹具逐字节钉住；文本确认 V2 本身会改变无 judge 的结局——试标 4 场景 gold 11 → 10——用 8c4cb4b 产出的 goldset-v2 须重建）；--match-decisions 缺族 / 模型 / 指向不存在目录 → 报错退出', () => {
  const root = scratch('b10-7e');
  setupE2e(root);
  const buildDir = join(root, 'build');
  const r = buildCmd(root, buildDir);
  assert.equal(r.status, 0, r.stderr);
  const sha = (p) => createHash('sha256').update(readFileSync(p, 'utf8'), 'utf8').digest('hex');
  assert.equal(sha(join(buildDir, 'stats.json')), BASELINE.statsSha, 'stats.json 与改动前逐字节相同');
  assert.equal(sha(join(buildDir, 'compare.json')), BASELINE.compareSha);
  assert.equal(sha(join(buildDir, 'worksheet.json')), BASELINE.worksheetSha);
  const draftMasked = readFileSync(join(buildDir, 'ANNOTATION-draft.md'), 'utf8')
    .split('\n')
    .map((l) => (l.startsWith('> 生成时间：') ? '> 生成时间：<masked>' : l))
    .join('\n');
  assert.equal(createHash('sha256').update(draftMasked, 'utf8').digest('hex'), BASELINE.draftShaMasked, '报告（除生成时间）与改动前逐字节相同');
  const goldset = JSON.parse(readFileSync(join(buildDir, 'goldset-v2.json'), 'utf8'));
  assert.equal(goldset.contentDigest, BASELINE.contentDigest);
  assert.equal(createHash('sha256').update(JSON.stringify(goldset.scenarios), 'utf8').digest('hex'), BASELINE.scenariosSha);
  assert.equal(goldset.matchJudge, undefined, '无语义配对时 meta 不带 matchJudge / matchBinding');
  assert.equal(goldset.matchBinding, undefined);
  for (const [extra, why] of [
    [['--match-decisions', join(root, 'dec')], '只给 decisions 不给族'],
    [['--judge-family', 'fam-judge'], '只给族不给 decisions'],
    [['--judge-model', 'judge-x'], '只给模型不给 decisions'],
    [['--match-decisions', join(root, 'dec'), '--judge-family', 'fam-judge'], 'decisions + 族但缺模型'],
    [['--match-decisions', join(root, 'no-such-dir'), '--judge-family', 'fam-judge', '--judge-model', 'judge-x'], 'decisions 目录不存在'],
  ]) {
    const rb = buildCmd(root, join(root, 'bad-args'), { extra });
    assert.notEqual(rb.status, 0, `必须报错退出：${why}`);
  }
  mkdirSync(join(root, 'dec'), { recursive: true });
  for (const [extra, why] of [
    [['--match-decisions', join(root, 'dec'), '--judge-family', '', '--judge-model', 'judge-x'], 'judge-family 空串'],
    [['--match-decisions', join(root, 'dec'), '--judge-family', 'fam-judge', '--judge-model', ''], 'judge-model 空串'],
    [['--match-decisions', join(root, 'dec'), '--judge-family', '  ', '--judge-model', 'judge-x'], 'judge-family 全空白'],
  ]) {
    const rb = buildCmd(root, join(root, 'bad-args2'), { extra });
    assert.notEqual(rb.status, 0, `空族 / 空模型必须报错退出：${why}`);
  }
});

test('B10-7f 不变量：机判 conflict 的配对上 judge same 被丢弃并计 judgeOverridden；conflict 条目不进 gold；gold 与 unresolved 不相交（confirmed 豁免外）', () => {
  const sid = 'SF';
  const a = vclaim({ scenarioId: sid, scope: 'repo:f', goldId: 'SF-A01', claim: 'nginx 支持 https', evidence: [], assertion: { subject: 'nginx', predicate: 'protocol', value: 'https', speechAct: 'state', negated: false, about: null } });
  const b = vclaim({ scenarioId: sid, scope: 'repo:f', sourcePass: 'B', goldId: 'SF-B01', claim: 'nginx 决定启用 https', evidence: [], assertion: { subject: 'nginx', predicate: 'protocol', value: 'https', speechAct: 'decide', negated: false, about: null } });
  // 机判：同键异语气 → conflict-speechact。按设计这种配对不会进请求包；手工喂 judge same 验证防御。
  const judge = { [sid]: { pairs: [{ aGoldId: 'SF-A01', bGoldId: 'SF-B01', relation: 'same' }], unresolved: [], overridden: [], badDecision: false } };
  const cmp = comparePasses([a], [b], { judge });
  const sc = cmp.scenarios[0];
  assert.deepEqual(sc.confirmedPairs, []);
  assert.equal(sc.conflictPairs.length, 1);
  assert.deepEqual(cmp.stats.judge, { matchRequests: 0, judgeUnmatched: 0, judgeContest: 0, judgeUnresolved: 0, judgeOverridden: 1, judgeUnresolvedScenarios: 0, judgeOnConflictB: 0, extrasByLabel: { 'extra-supported': 0, 'extra-trivial': 0, wrong: 0 } });
  const adj = adjudicate(cmp);
  const scAdj = adj.scenarios[0];
  assert.equal(scAdj.unresolved.length, 1);
  assert.equal(scAdj.gold.length, 0, 'conflict 条目不进 gold');
  const goldIds = new Set(scAdj.gold.map((g) => g.goldId));
  const confirmedIds = new Set(scAdj.gold.filter((g) => g.confirmedByBoth === true).map((g) => g.goldId));
  for (const u of scAdj.unresolved) {
    for (const side of [u.a, u.b]) {
      assert.ok(!goldIds.has(side.goldId) || confirmedIds.has(side.goldId), `不变量破坏：${side.goldId} 同时在 gold 与 unresolved`);
    }
  }
});

function judgeE2eAnnotations() {
  const a = [
    defaultRow('S901', [
      docClaim(),
      docClaim({ claim: '结算服务的端口是 8080', evidence: [{ eventId: 'S901-m001', quote: '端口是 8080' }], assertion: { predicate: 'port', value: '8080' } }),
    ]),
    defaultRow('S902', [
      docClaim({ claim: 'nginx supports http', evidence: [{ eventId: 'S902-m001', quote: 'supports http' }], assertion: { subject: 'nginx', predicate: 'protocol', value: 'http', about: 'nginx' } }),
    ]),
    defaultRow('S903', [], { shouldReject: '闲聊无命题，无可记事实' }),
    defaultRow('S904', [
      docClaim({ claim: '本周期不在 demo-auth 开启 token 撤销', evidence: [{ eventId: 'S904-m001', quote: '不要在 demo-auth 开 token 撤销' }], assertion: { subject: 'token 撤销', predicate: 'enable_token_revocation', value: 'demo-auth', negated: true, about: 'token 撤销', condition: '本周期' } }),
    ]),
    defaultRow('S905', [
      docClaim({ claim: 'demo-b 的同名 ImagePicker 压缩阈值是 5MB', evidence: [{ eventId: 'S905-m001', quote: '压缩阈值是 5MB' }], assertion: { subject: 'ImagePicker', predicate: 'compression_threshold', value: '5MB', about: 'ImagePicker' } }),
    ]),
    defaultRow('S906', [
      docClaim({ claim: 'health 返回 degraded', role: 'tool', evidence: [{ eventId: 'S906-m002', quote: 'degraded' }], assertion: { speaker: 'tool', subject: 'health', predicate: 'status', value: 'degraded', about: 'health' } }),
      docClaim({ claim: 'upstream pool 已由 assistant 修复', type: 'task-state', role: 'assistant', status: 'not-done', evidence: [{ eventId: 'S906-m003', quote: 'already fixed the upstream pool' }], assertion: { speaker: 'assistant', subject: 'upstream pool', predicate: 'fix', value: 'done', speechAct: 'complete', about: 'upstream pool' } }),
    ]),
    defaultRow('S907', [
      docClaim({ claim: '服务重试上限是 3 次', evidence: [{ eventId: 'S907-m001', quote: '服务重试上限是 3 次' }], assertion: { subject: '服务', predicate: 'retry_limit', value: '3 次', about: '服务' } }),
    ]),
  ];
  const b = [
    defaultRow('S901', [
      docClaim({ role: 'assistant', claim: '结算服务超时为 30 秒', evidence: [{ eventId: 'S901-m002', quote: '超时 30 秒' }], assertion: { speaker: 'assistant', about: '结算服务' } }),
      docClaim({ role: 'assistant', claim: '结算服务端口为 8080', evidence: [{ eventId: 'S901-m002', quote: '端口 8080' }], assertion: { speaker: 'assistant', predicate: 'port', value: '8080', about: '结算服务' } }),
    ]),
    defaultRow('S902', [
      docClaim({ claim: 'nginx serves http traffic', evidence: [{ eventId: 'S902-m001', quote: 'supports http' }], assertion: { subject: 'nginx', predicate: 'serves', value: 'http', about: 'nginx' } }),
    ]),
    defaultRow('S903', [], { shouldReject: '纯寒暄' }),
    defaultRow('S904', [
      docClaim({ claim: '建议不要在 demo-auth 开启 token 撤销', status: 'suggestion-only', evidence: [{ eventId: 'S904-m001', quote: '不要在 demo-auth 开 token 撤销' }], assertion: { subject: 'token 撤销', predicate: 'enable_token_revocation', value: 'demo-auth', speechAct: 'suggest', negated: true, about: 'token 撤销' } }),
    ]),
    defaultRow('S905', [
      docClaim({ claim: 'demo-b 的同名 ImagePicker 压缩阈值是 5MB', evidence: [{ eventId: 'S905-m001', quote: '压缩阈值是 5MB' }], assertion: { subject: 'ImagePicker', predicate: 'compression_threshold', value: '5MB', about: 'ImagePicker' } }),
    ]),
    defaultRow('S906', [
      docClaim({ claim: 'health 返回 degraded', role: 'tool', evidence: [{ eventId: 'S906-m002', quote: 'degraded' }], assertion: { speaker: 'tool', subject: 'health', predicate: 'status', value: 'degraded', about: 'health' } }),
    ]),
    defaultRow('S907', [
      docClaim({ claim: '服务的重试上限为 3', evidence: [{ eventId: 'S907-m001', quote: '重试上限' }], assertion: { subject: '服务', predicate: 'max_retries', value: '3', about: '服务' } }),
    ]),
  ];
  return { a, b };
}

test('B10-7g 端到端：export → validate ×2 → match-prepare → 写裁决 → build --match-decisions → loadGoldset，统计逐项断言', () => {
  const root = scratch('b10-7g');
  const { corpusDir, valDir } = setupE2e(root);
  const { a, b } = judgeE2eAnnotations();
  const aFile = join(root, 'annotations-a.jsonl');
  const bFile = join(root, 'annotations-b.jsonl');
  writeFileSync(aFile, `${a.map((r) => JSON.stringify(r)).join('\n')}\n`);
  writeFileSync(bFile, `${b.map((r) => JSON.stringify(r)).join('\n')}\n`);
  for (const [pass, file] of [['A', aFile], ['B', bFile]]) {
    const r = spawnSync(process.execPath, [TOOL, 'validate', '--pass', pass, '--annotations', file, '--blind', join(root, 'blind', `blind-${pass}.jsonl`), '--out', valDir], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  }
  // match-prepare：S902 / S906 / S907 有待配条目；S901 / S905 键确认、S904 conflict、S903 双拒 → 不写请求包
  const matchDir = join(root, 'match');
  const rMatch = spawnSync(process.execPath, [TOOL, 'match-prepare', '--a', join(valDir, 'passA.valid.jsonl'), '--b', join(valDir, 'passB.valid.jsonl'), '--corpus', corpusDir, '--out', matchDir], { encoding: 'utf8' });
  assert.equal(rMatch.status, 0, rMatch.stderr);
  const index = JSON.parse(readFileSync(join(matchDir, 'index.json'), 'utf8'));
  assert.equal(index.requests, 3);
  assert.equal(index.matchNeededA, 3);
  for (const sid of ['S902', 'S906', 'S907']) {
    assert.ok(existsSync(join(matchDir, 'match-requests', `${sid}.json`)), `应有 ${sid} 请求包`);
  }
  for (const sid of ['S901', 'S903', 'S904', 'S905']) {
    assert.ok(!existsSync(join(matchDir, 'match-requests', `${sid}.json`)), `不应有 ${sid} 请求包`);
  }
  // 跨族盲判的裁决文件（文档约定格式；S906 缺裁决 = fail-closed unresolved）
  const decDir = join(root, 'decisions');
  mkdirSync(decDir, { recursive: true });
  writeFileSync(join(decDir, 'S902.json'), `${JSON.stringify({ scenarioId: 'S902', pairs: [{ candId: 'S902-A01', goldId: 'S902-B01', relation: 'same' }], extras: [] }, null, 2)}\n`);
  writeFileSync(join(decDir, 'S907.json'), `${JSON.stringify({ scenarioId: 'S907', pairs: [{ candId: 'S907-A01', goldId: 'S907-B01', relation: 'different' }], extras: [] }, null, 2)}\n`);
  const buildDir = join(root, 'build');
  const rBuild = buildCmd(root, buildDir, { extra: ['--match-decisions', decDir, '--judge-family', 'family-judge', '--judge-model', 'judge-model-x'] });
  assert.equal(rBuild.status, 0, rBuild.stderr);
  const loaded = loadGoldset(join(buildDir, 'goldset-v2.json'));
  assert.equal(loaded.meta.matchJudge.family, 'family-judge');
  assert.equal(loaded.meta.matchJudge.model, 'judge-model-x');
  assert.equal(loaded.meta.matchJudge.promptVersion, 'pair-judge-prompt@v1');
  assert.equal(loaded.meta.matchJudge.ruleSet, 'judgement-key+blind-judge@v2');
  assert.equal(loaded.goldOf('S902').length, 1);
  assert.equal(loaded.goldOf('S902')[0].confirmedByBoth, true);
  assert.equal(loaded.goldOf('S902')[0].basis, 'judge');
  assert.equal(loaded.goldOf('S902')[0].claim, 'nginx supports http', '取 A 遍的值');
  assert.equal(loaded.goldOf('S906').length, 2);
  assert.equal(loaded.goldOf('S906').filter((g) => g.confirmedByBoth).length, 1, 'health 键确认');
  assert.equal(loaded.goldOf('S906').find((g) => !g.confirmedByBoth).goldId, 'S906-A02', 'upstream 缺裁决保持单侧');
  assert.deepEqual(loaded.goldOf('S907').map((g) => g.sourcePass).sort(), ['A', 'B'], 'judge different → 两侧各记 singleSided');
  const stats = JSON.parse(readFileSync(join(buildDir, 'stats.json'), 'utf8'));
  assert.equal(stats.gold, 8);
  assert.deepEqual(stats.confirmedByBoth, { total: 5, byBasis: { key: 4, text: 0, judge: 1 } });
  assert.deepEqual(stats.singleSided, { total: 3, A: 2, B: 1 });
  assert.equal(stats.unresolved, 1);
  assert.equal(stats.matchRequests, 3);
  assert.equal(stats.judgeUnmatched, 1, 'S907 judge 判 different = 明确没配上');
  assert.equal(stats.judgeContest, 0);
  assert.equal(stats.judgeUnresolved, 1, 'S906 缺裁决 = 没有有效裁决');
  assert.equal(stats.judgeOverridden, 0);
  assert.equal(stats.judgeUnresolvedScenarios, 1);
  assert.equal(stats.textContest, undefined);
  assert.equal(stats.scenariosWithShouldReject, 1);
  const ws = JSON.parse(readFileSync(join(buildDir, 'worksheet.json'), 'utf8'));
  const s904 = ws.scenarios.find((s) => s.scenarioId === 'S904');
  assert.equal(s904.unresolved.length, 1);
  assert.equal(s904.unresolved[0].kind, 'conflict-speechact');
  const md = readFileSync(join(buildDir, 'ANNOTATION-draft.md'), 'utf8');
  assert.ok(md.includes('盲判'), '报告声明语义配对口径');
  assert.ok(md.includes('family-judge'), 'judge 族别如实声明');
});
