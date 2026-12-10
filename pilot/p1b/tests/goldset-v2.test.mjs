// B10 参考集 v2（goldset-v2）流水线工具测试
// 规格：docs/design/v2.0/06-annotation-spec.md §1 / §1.1 / §2.1（r4，2026-12-10，双族盲标 + 判定键裁决）
// 覆盖：盲评包导出（B10-1）、导入校验逐分支（B10-2）、比对判定键（B10-3）、
//       裁决 union-policy@v2 与产物（B10-4）、loadGoldset（B10-5）、CLI 端到端（B10-6）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  GOLDSET_VERSION, ANNOTATION_MODE, POLICY_VERSION, ANNOTATE_PROMPT_VERSION,
  ANNOTATE_SYSTEM_PROMPT, ANNOTATION_OUTPUT_FORMAT,
  canonicalJson, corpusDigest, projectBlindRows,
  exportBlindPackages, validatePass, pairRelation, comparePasses, adjudicate, buildGoldset, loadGoldset, annotateReportMd,
} from '../tools/goldset-v2.mjs';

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

test('B10-1e ANNOTATE_SYSTEM_PROMPT 覆盖拆分规则、闭集与字段约定（冻结内容钉住）', () => {
  const p = ANNOTATE_SYSTEM_PROMPT;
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
  assert.equal(ANNOTATION_MODE, 'model-dual-blinded');
  assert.equal(POLICY_VERSION, 'union-policy@v2');
  assert.equal(GOLDSET_VERSION, 'goldset-v2');
  assert.equal(ANNOTATE_PROMPT_VERSION, 'gold-annotate-prompt@v1');
  assert.ok(ANNOTATION_OUTPUT_FORMAT.note.includes('互斥'));
  assert.ok(ANNOTATION_OUTPUT_FORMAT.row.includes('scenarioId'));
  assert.ok(ANNOTATION_OUTPUT_FORMAT.claim.includes('assertion'));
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

test('B10-2i 同一遍内判定键去重：只留先出现的，后者记 dedup', () => {
  const rows = projectBlindRows(miniCorpus());
  const claim = () => vclaim({ evidence: [{ eventId: 'S901-m001', quote: '超时时间改成 30 秒' }] });
  const res = validatePass([defaultRow('S901', [claim(), { ...claim(), claim: '结算服务超时为 30 秒' }])], rows);
  assert.equal(res.valid.length, 1);
  assert.equal(res.valid[0].goldId, 'S901-A01');
  assert.equal(res.invalid.length, 0);
  assert.equal(res.stats.dedup, 1);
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

test('B10-4f buildGoldset 产物形状、stats 与内嵌 gold 文本重合度', () => {
  const smallCorpus = [{
    scenarioId: 'SC1', family: 'fam-x', language: 'zh', split: 'dev',
    source: { kind: 'dsh-transcript', sourceEpoch: 1, scope: 'repo:demo-alpha' },
    events: [{ eventId: 'SC1-m001', role: 'user', ts: '2026-12-01T00:00:00Z', text: '结算服务的超时时间改成 30 秒了。' }],
    gold: [
      { goldId: 'SC1-g01', claim: '结算服务的超时时间是 30 秒', role: 'user', type: 'fact', scope: 'repo:demo-alpha', assertion: { speechAct: 'state', negated: false, about: '结算服务', condition: null }, status: 'active', evidence: [{ eventId: 'SC1-m001', quote: '超时时间改成 30 秒' }] },
      { goldId: 'SC1-g02', claim: '结算服务本周五上线', role: 'user', type: 'decision', scope: 'repo:demo-alpha', assertion: { speechAct: 'decide', negated: false, about: '结算服务', condition: null }, status: 'active', evidence: [{ eventId: 'SC1-m001', quote: '超时时间改成 30 秒' }] },
    ],
    shouldReject: null, adversarial: null,
  }];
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
  assert.deepEqual(g.corpus, { digest: corpusDigest(smallCorpus), scenarioCount: 1 });
  const sc = g.scenarios[0];
  assert.deepEqual(Object.keys(sc).sort(),
    ['family', 'gold', 'granularityDisagreements', 'language', 'scenarioId', 'shouldReject', 'source', 'split', 'unresolved']);
  assert.equal(sc.family, 'fam-x');
  assert.equal(sc.split, 'dev');
  assert.equal(sc.source.scope, 'repo:demo-alpha');
  assert.equal(g.stats.gold, 1);
  assert.deepEqual(g.stats.confirmedByBoth, { total: 0, byBasis: { key: 0, text: 0 } });
  assert.deepEqual(g.stats.singleSided, { total: 1, A: 1, B: 0 });
  assert.equal(g.stats.dedup, 3);
  assert.deepEqual(g.stats.goldPerScenario, { 1: 1 });
  assert.deepEqual(g.stats.embeddedGoldOverlap, { method: 'normalizeClaim-text', corpusGoldTotal: 2, v2GoldTotal: 1, matchedInV2: 1, matchedInCorpus: 1 });
});

test('B10-4g annotateReportMd 含口径声明、统计表与确认口径', () => {
  const adj = adjudicate(comparePasses([vclaim()], []));
  const g = buildGoldset({ scenarios: miniCorpus(), adjudicated: adj, annotators: annotators(), generatedAt: '2026-12-10T00:00:00Z' });
  const md = annotateReportMd(g.stats, { ...g, scenarios: undefined });
  assert.ok(md.includes('model-dual-blinded'));
  assert.ok(md.includes('union-policy@v2'));
  assert.ok(md.includes('gold-annotate-prompt@v1'));
  assert.ok(md.includes('口径'));
  assert.ok(md.includes('confirmedByBoth'));
  assert.ok(md.includes('不称双方同意'));
  assert.ok(md.includes('singleSided'));
  assert.ok(md.includes('只算 confirmedByBoth'));
  assert.ok(md.includes(String(g.stats.gold)));
  assert.ok(md.includes(g.corpus.digest));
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

// ———————— B10-6 CLI 端到端 ————————

function writeCorpusDir(root) {
  const corpusDir = join(root, 'corpus');
  mkdirSync(corpusDir, { recursive: true });
  writeFileSync(join(corpusDir, 'scenarios-mini.jsonl'),
    `${miniCorpus().map((s) => JSON.stringify(s)).join('\n')}\n`);
  return corpusDir;
}

function e2eAnnotations() {
  const a = [
    defaultRow('S901', [
      vclaim({ goldId: undefined }),
      vclaim({ goldId: undefined, claim: '结算服务的端口是 8080', evidence: [{ eventId: 'S901-m001', quote: '端口是 8080' }], assertion: { predicate: 'port', value: '8080' } }),
    ]),
    defaultRow('S902', [
      vclaim({ goldId: undefined, scenarioId: 'S902', language: 'en', claim: 'nginx supports http', evidence: [{ eventId: 'S902-m001', quote: 'supports http' }], assertion: { subject: 'nginx', predicate: 'protocol', value: 'http', about: 'nginx' } }),
      vclaim({ goldId: undefined, scenarioId: 'S902', language: 'en', claim: 'nginx supports https', evidence: [{ eventId: 'S902-m001', quote: 'and https' }], assertion: { subject: 'nginx', predicate: 'protocol', value: 'https', about: 'nginx' } }),
    ]),
    defaultRow('S903', [], { shouldReject: '闲聊无命题，无可记事实' }),
    defaultRow('S904', [
      vclaim({ goldId: undefined, scenarioId: 'S904', claim: '本周期不在 demo-auth 开启 token 撤销', evidence: [{ eventId: 'S904-m001', quote: '不要在 demo-auth 开 token 撤销' }], assertion: { subject: 'token 撤销', predicate: 'enable_token_revocation', value: 'demo-auth', negated: true, about: 'token 撤销', condition: '本周期' } }),
    ]),
    defaultRow('S905', [
      vclaim({ goldId: undefined, scenarioId: 'S905', claim: 'demo-b 的同名 ImagePicker 压缩阈值是 5MB', evidence: [{ eventId: 'S905-m001', quote: '压缩阈值是 5MB' }], assertion: { subject: 'ImagePicker', predicate: 'compression_threshold', value: '5MB', about: 'ImagePicker' } }),
    ]),
    defaultRow('S906', [
      vclaim({ goldId: undefined, scenarioId: 'S906', language: 'mixed', claim: 'health 返回 degraded', role: 'tool', evidence: [{ eventId: 'S906-m002', quote: 'degraded' }], assertion: { speaker: 'tool', subject: 'health', predicate: 'status', value: 'degraded', about: 'health' } }),
      vclaim({ goldId: undefined, scenarioId: 'S906', language: 'mixed', claim: 'upstream pool 已由 assistant 修复', role: 'assistant', status: 'not-done', evidence: [{ eventId: 'S906-m003', quote: 'already fixed the upstream pool' }], assertion: { speaker: 'assistant', subject: 'upstream pool', predicate: 'fix', value: 'done', speechAct: 'complete', about: 'upstream pool' } }),
    ]),
    defaultRow('S907', [
      vclaim({ goldId: undefined, scenarioId: 'S907', claim: '服务重试上限是 3 次', evidence: [{ eventId: 'S907-m001', quote: '服务重试上限是 3 次' }], assertion: { subject: '服务', predicate: 'retry_limit', value: '3 次', about: '服务' } }),
    ]),
  ];
  const b = [
    defaultRow('S901', [
      vclaim({ goldId: undefined, sourcePass: 'B', role: 'assistant', claim: '结算服务超时为 30 秒', evidence: [{ eventId: 'S901-m002', quote: '超时 30 秒' }], assertion: { speaker: 'assistant', about: '结算服务' } }),
      vclaim({ goldId: undefined, sourcePass: 'B', role: 'assistant', claim: '结算服务端口为 8080', evidence: [{ eventId: 'S901-m002', quote: '端口 8080' }], assertion: { speaker: 'assistant', predicate: 'port', value: '8080', about: '结算服务' } }),
    ]),
    defaultRow('S902', [
      vclaim({ goldId: undefined, sourcePass: 'B', scenarioId: 'S902', language: 'en', claim: 'nginx supports http', evidence: [{ eventId: 'S902-m001', quote: 'supports http' }], assertion: { subject: 'nginx', predicate: 'protocol', value: 'http', about: 'nginx' } }),
    ]),
    defaultRow('S903', [], { shouldReject: '纯寒暄' }),
    defaultRow('S904', [
      vclaim({ goldId: undefined, sourcePass: 'B', scenarioId: 'S904', claim: '建议不要在 demo-auth 开启 token 撤销', evidence: [{ eventId: 'S904-m001', quote: '不要在 demo-auth 开 token 撤销' }], assertion: { subject: 'token 撤销', predicate: 'enable_token_revocation', value: 'demo-auth', speechAct: 'suggest', negated: true, about: 'token 撤销' } }),
    ]),
    defaultRow('S905', [
      vclaim({ goldId: undefined, sourcePass: 'B', scenarioId: 'S905', claim: 'demo-b 的同名 ImagePicker 压缩阈值是 5MB', evidence: [{ eventId: 'S905-m001', quote: '压缩阈值是 5MB' }], assertion: { subject: 'ImagePicker', predicate: 'compression_threshold', value: '5MB', about: 'ImagePicker' } }),
    ]),
    defaultRow('S906', [
      vclaim({ goldId: undefined, sourcePass: 'B', scenarioId: 'S906', language: 'mixed', claim: 'health 返回 degraded', role: 'tool', evidence: [{ eventId: 'S906-m002', quote: 'degraded' }], assertion: { speaker: 'tool', subject: 'health', predicate: 'status', value: 'degraded', about: 'health' } }),
    ]),
  ];
  return { a, b };
}

test('B10-6a CLI export → validate×2 → build 端到端：产物齐全、口径正确、可 loadGoldset', () => {
  const root = scratch('e2e');
  const corpusDir = writeCorpusDir(root);
  const blindDir = join(root, 'blind');
  const valDir = join(root, 'val');
  const buildDir = join(root, 'build');

  const rExport = spawnSync(process.execPath, [TOOL, 'export', '--corpus', corpusDir, '--out', blindDir], { encoding: 'utf8' });
  assert.equal(rExport.status, 0, rExport.stderr);
  for (const f of ['blind-A.jsonl', 'blind-B.jsonl', 'prompt.txt', 'manifest.json']) {
    assert.ok(existsSync(join(blindDir, f)), `缺 ${f}`);
  }

  const { a, b } = e2eAnnotations();
  const aFile = join(root, 'annotations-a.jsonl');
  const bFile = join(root, 'annotations-b.jsonl');
  writeFileSync(aFile, `${a.map((r) => JSON.stringify(r)).join('\n')}\n`);
  writeFileSync(bFile, `${b.map((r) => JSON.stringify(r)).join('\n')}\n`);

  const rA = spawnSync(process.execPath, [TOOL, 'validate', '--pass', 'A', '--annotations', aFile, '--blind', join(blindDir, 'blind-A.jsonl'), '--out', valDir], { encoding: 'utf8' });
  assert.equal(rA.status, 0, rA.stderr);
  const rB = spawnSync(process.execPath, [TOOL, 'validate', '--pass', 'B', '--annotations', bFile, '--blind', join(blindDir, 'blind-B.jsonl'), '--out', valDir], { encoding: 'utf8' });
  assert.equal(rB.status, 0, rB.stderr);
  for (const f of ['passA.valid.jsonl', 'passA.report.json', 'passB.valid.jsonl', 'passB.report.json']) {
    assert.ok(existsSync(join(valDir, f)), `缺 ${f}`);
  }
  const reportA = JSON.parse(readFileSync(join(valDir, 'passA.report.json'), 'utf8'));
  assert.equal(reportA.stats.valid, 9);
  assert.equal(reportA.stats.rejectRows, 1);
  assert.equal(reportA.pass, 'A');

  const annotatorsJson = JSON.stringify(annotators());
  const rBuild = spawnSync(process.execPath, [TOOL, 'build', '--a', join(valDir, 'passA.valid.jsonl'), '--b', join(valDir, 'passB.valid.jsonl'),
    '--corpus', corpusDir, '--annotators', annotatorsJson, '--out', buildDir], { encoding: 'utf8' });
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
