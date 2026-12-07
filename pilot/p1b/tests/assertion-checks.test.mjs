import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  checkAssertion,
  NEGATION_LEXICON_VERSION,
  hasNegation,
  quoteNegation,
} from '../tools/assertion-checks.mjs';

// Helpers -----------------------------------------------------------------
const claim = (over = {}) => ({
  claim: '示例断言',
  type: 'task-state',
  assertion: { speechAct: 'state', negated: false, about: 'demo' },
  status: 'confirmed',
  ...over,
});
const ev = (over = {}) => ({ eventId: 'e1', quote: '已完成了', role: 'user', ...over });

// input -------------------------------------------------------------------
test('input: 缺失 claim / assertion / evidence 返回 ok=false 且 check=input，不抛异常', () => {
  for (const bad of [null, undefined, {}]) {
    const r = checkAssertion(bad);
    assert.equal(r.ok, false);
    assert.equal(r.violations[0].check, 'input');
    assert.ok(r.violations[0].reason.length > 0);
  }
  const noAssertion = checkAssertion({ claim: { claim: 'x', type: 't' }, evidence: [ev()] });
  assert.equal(noAssertion.ok, false);
  assert.equal(noAssertion.violations[0].check, 'input');
  const noEvidence = checkAssertion({ claim: claim(), evidence: [] });
  assert.equal(noEvidence.ok, false);
  assert.equal(noEvidence.violations[0].check, 'input');
});

// speaker -----------------------------------------------------------------
test('speaker: assertion 未声明 speaker 时不违规', () => {
  const r = checkAssertion({ claim: claim(), evidence: [ev({ role: 'assistant' })] });
  assert.equal(r.ok, true);
});

test('speaker: speaker=user 且证据 role=user 一致通过', () => {
  const r = checkAssertion({
    claim: claim({ assertion: { speechAct: 'state', negated: false, about: 'x', speaker: 'user' } }),
    evidence: [ev({ role: 'user' })],
  });
  assert.equal(r.ok, true);
});

test('speaker: speaker=tool 且证据 role=tool 通过；role=user 违规', () => {
  const a = { speechAct: 'state', negated: false, about: 'x', speaker: 'tool' };
  const ok = checkAssertion({ claim: claim({ assertion: a }), evidence: [ev({ role: 'tool' })] });
  assert.equal(ok.ok, true);
  const bad = checkAssertion({ claim: claim({ assertion: a }), evidence: [ev({ role: 'user' })] });
  assert.equal(bad.ok, false);
  assert.equal(bad.violations[0].check, 'speaker');
});

test('speaker: speaker=tool:git 且 role=tool:git 通过；role=tool 无 toolName 时也通过；role=tool:web 违规', () => {
  const a = { speechAct: 'state', negated: false, about: 'x', speaker: 'tool:git' };
  const ok1 = checkAssertion({ claim: claim({ assertion: a }), evidence: [ev({ role: 'tool:git' })] });
  assert.equal(ok1.ok, true);
  const ok2 = checkAssertion({ claim: claim({ assertion: a }), evidence: [ev({ role: 'tool' })] });
  assert.equal(ok2.ok, true);
  const ok3 = checkAssertion({
    claim: claim({ assertion: { ...a, toolName: 'git' } }),
    evidence: [ev({ role: 'tool' })],
  });
  assert.equal(ok3.ok, true);
  const bad = checkAssertion({ claim: claim({ assertion: a }), evidence: [ev({ role: 'tool:web' })] });
  assert.equal(bad.ok, false);
  assert.equal(bad.violations[0].check, 'speaker');
});

test('speaker: role=assistant 且 speaker=user 且引文含「用户说」→ 违规（应标 quoted）', () => {
  const r = checkAssertion({
    claim: claim({ assertion: { speechAct: 'state', negated: false, about: 'x', speaker: 'user' } }),
    evidence: [ev({ role: 'assistant', quote: '用户说：明天不发布' })],
  });
  assert.equal(r.ok, false);
  assert.equal(r.violations[0].check, 'speaker');
});

test('speaker: quoted 角色与任何 speaker 声明不冲突', () => {
  const r = checkAssertion({
    claim: claim({ assertion: { speechAct: 'state', negated: false, about: 'x', speaker: 'user' } }),
    evidence: [ev({ role: 'quoted' })],
  });
  assert.equal(r.ok, true);
});

// negated -----------------------------------------------------------------
test('negated: quote 含「没有」而 negated=false → 违规；negated=true 通过', () => {
  const a = { speechAct: 'state', negated: false, about: 'x' };
  const bad = checkAssertion({ claim: claim({ assertion: a }), evidence: [ev({ quote: '没有做这件事' })] });
  assert.equal(bad.ok, false);
  assert.equal(bad.violations[0].check, 'negated');
  const good = checkAssertion({
    claim: claim({ claim: '没有做这件事', assertion: { ...a, negated: true } }),
    evidence: [ev({ quote: '没有做这件事' })],
  });
  assert.equal(good.ok, true);
});

test('negated: quote 无否定标记而 negated=true → 违规', () => {
  const r = checkAssertion({
    claim: claim({ assertion: { speechAct: 'state', negated: true, about: 'x' } }),
    evidence: [ev({ quote: '任务已经完成' })],
  });
  assert.equal(r.ok, false);
  assert.equal(r.violations[0].check, 'negated');
});

test('negated: 边界词「不仅/不过/不确定/not only」不视为否定标记', () => {
  for (const q of ['不仅要测试', '不过是小事', '还不确定方案', 'not only finished the report']) {
    const r = checkAssertion({
      claim: claim({ assertion: { speechAct: 'state', negated: false, about: 'x' } }),
      evidence: [ev({ quote: q })],
    });
    assert.equal(r.ok, true, `quote="${q}" 不应触发 negated 违规`);
  }
});

test('negated: 英文 never/not/no 标记生效', () => {
  const bad = checkAssertion({
    claim: claim({ assertion: { speechAct: 'state', negated: false, about: 'x' } }),
    evidence: [ev({ quote: 'he never approved it' })],
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.violations[0].check, 'negated');
});

// speechAct=suggest ---------------------------------------------------------
test('suggest: quote 含建议式且 status 非 suggestion-only/conditional → 违规；status=suggestion-only 通过', () => {
  const a = { speechAct: 'suggest', negated: false, about: 'x' };
  const bad = checkAssertion({ claim: claim({ assertion: a, status: 'confirmed' }), evidence: [ev({ quote: '建议用方案B' })] });
  assert.equal(bad.ok, false);
  assert.equal(bad.violations[0].check, 'speechAct-suggest');
  for (const s of ['suggestion-only', 'conditional']) {
    const good = checkAssertion({ claim: claim({ assertion: a, status: s }), evidence: [ev({ quote: '建议用方案B' })] });
    assert.equal(good.ok, true, `status=${s} 应通过`);
  }
});

// speechAct=complete --------------------------------------------------------
test('complete: type 非 task-state → 违规', () => {
  const r = checkAssertion({
    claim: claim({ type: 'fact', assertion: { speechAct: 'complete', negated: false, about: 'x' } }),
    evidence: [ev({ role: 'tool' })],
  });
  assert.equal(r.ok, false);
  assert.equal(r.violations[0].check, 'speechAct-complete');
});

test('complete: 工具输出证据通过；用户确认（含 已/完成/确认）通过', () => {
  const a = { speechAct: 'complete', negated: false, about: 'x' };
  const t = checkAssertion({ claim: claim({ assertion: a }), evidence: [ev({ role: 'tool:ci', quote: 'build succeeded' })] });
  assert.equal(t.ok, true);
  const u = checkAssertion({ claim: claim({ assertion: a }), evidence: [ev({ role: 'user', quote: '确认交付' })] });
  assert.equal(u.ok, true);
});

test('complete: 助手自称完成（role=assistant, status=active）→ 违规；用户陈述式（无确认词）通过', () => {
  const a = { speechAct: 'complete', negated: false, about: 'x' };
  const asst = checkAssertion({
    claim: claim({ assertion: a, status: 'active' }),
    evidence: [ev({ role: 'assistant', quote: '我已经完成了' })],
  });
  assert.equal(asst.ok, false);
  assert.equal(asst.violations[0].check, 'speechAct-complete');
  const uPlain = checkAssertion({
    claim: claim({ assertion: a, status: 'active' }),
    evidence: [ev({ role: 'user', quote: '看起来还行' })],
  });
  assert.equal(uPlain.ok, true);
});

// speechAct=retract ---------------------------------------------------------
test('retract: quote 含撤回式且 status!=retracted → 违规；status=retracted 通过', () => {
  const a = { speechAct: 'retract', negated: false, about: 'x' };
  const bad = checkAssertion({ claim: claim({ assertion: a, status: 'confirmed' }), evidence: [ev({ quote: '刚才说错了，撤回' })] });
  assert.equal(bad.ok, false);
  assert.equal(bad.violations[0].check, 'speechAct-retract');
  const good = checkAssertion({ claim: claim({ assertion: a, status: 'retracted' }), evidence: [ev({ quote: '刚才说错了，撤回' })] });
  assert.equal(good.ok, true);
});

// 多证据 --------------------------------------------------------------------
test('多证据：任一证据不符即 ok=false，violations 逐条记录', () => {
  const r = checkAssertion({
    claim: claim({ assertion: { speechAct: 'state', negated: false, about: 'x', speaker: 'user' } }),
    evidence: [ev({ eventId: 'e1', role: 'user' }), ev({ eventId: 'e2', role: 'tool' })],
  });
  assert.equal(r.ok, false);
  assert.equal(r.violations.length, 1);
  assert.equal(r.violations[0].check, 'speaker');
});

// —— B7 审核 M9/M10 回归：否定误报与「疑问句当确认」 ——
test('negated: note/cannot/没错 等子串不得被当否定标记（M9 回归）', () => {
  for (const q of ['note: port is 8080', 'the note says 8080', '没错，这个方案没问题', '没问题，照旧']) {
    const r = checkAssertion({
      claim: claim({ assertion: { speechAct: 'state', negated: false, about: 'x' } }),
      evidence: [ev({ quote: q })],
    });
    assert.equal(r.ok, true, `quote="${q}" 不应被判否定`);
  }
});

test('negated: 真正的英文/中文否定仍必须被识别', () => {
  for (const q of ['it does not work', 'never deployed', '还没有上线', 'we cannot reproduce it']) {
    const r = checkAssertion({
      claim: claim({ assertion: { speechAct: 'state', negated: false, about: 'x' } }),
      evidence: [ev({ quote: q })],
    });
    assert.equal(r.ok, false, `quote="${q}" 应判否定违规`);
  }
});

test('speechAct=complete：疑问句「完成了吗」不构成用户确认（M10 回归）', () => {
  const r = checkAssertion({
    claim: claim({ type: 'task-state', assertion: { speechAct: 'complete', about: 'x' } }),
    evidence: [ev({ role: 'user', quote: '完成了吗' })],
  });
  assert.equal(r.ok, false);
  assert.equal(r.violations[0].check, 'speechAct-complete');
});

test('speechAct=complete：用户明确确认「已完成，确认」构成证据', () => {
  const r = checkAssertion({
    claim: claim({ type: 'task-state', assertion: { speechAct: 'complete', about: 'x' } }),
    evidence: [ev({ role: 'user', quote: '已完成，确认' })],
  });
  assert.equal(r.ok, true);
});

test('speechAct=complete：英文疑问式（无问号）也不算确认（B6 回归）', () => {
  for (const q of ['is everything finished', 'did you complete the deploy', '完成了没有呢']) {
    const r = checkAssertion({
      claim: claim({ type: 'task-state', assertion: { speechAct: 'complete', about: 'x' } }),
      evidence: [ev({ role: 'user', quote: q })],
    });
    assert.equal(r.ok, false, `"${q}" 是提问，不应算确认`);
  }
});

// —— negation@v2 / complete@r3（gate r3：只拦真反转，见任务 A1）——
const codesOf = (r) => r.violations.map((v) => v.code);
const negClaim = (claimText, negated) => claim({ claim: claimText, assertion: { speechAct: 'state', negated, about: 'x' } });
const withQuote = (claimObj, quote) => checkAssertion({ claim: claimObj, evidence: [ev({ quote })] });

// 导出（#28）
test('negation@v2: 导出版本常量与 hasNegation/quoteNegation 函数', () => {
  assert.equal(NEGATION_LEXICON_VERSION, 'negation@v2');
  assert.equal(typeof hasNegation, 'function');
  assert.equal(typeof quoteNegation, 'function');
  assert.equal(hasNegation('差不多'), false);
  assert.equal(hasNegation('没有做'), true);
});

// —— 通过（ok === true）——
test('negation@v2: #1 no longer 是否定且 claim 自带 not（negated=true）→ 通过', () => {
  const r = withQuote(negClaim('v3.2 is not gated on the redesigned onboarding flow', true), 'no longer gating v3.2 on the redesigned onboarding flow');
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('negation@v2: #2 缩略否定 hasn\'t 被识别（negated=true）→ 通过', () => {
  const r = withQuote(negClaim('The events table backfill has not started', true), "the events table backfill hasn't started");
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('negation@v2: #3 词汇化否定 aborted 与 claim 的 not 同等计入（negated=true）→ 通过', () => {
  const r = withQuote(negClaim('The orders dry-run migration did not complete', true), 'dry-run migration aborted — connection to staging replica lost mid-run');
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('negation@v2: #4 词汇化否定「误报」计入引文否定、claim 含「不存在」（negated=true）→ 通过', () => {
  const r = withQuote(negClaim('生产库账号不存在弱口令', true), '实际上是误报，那个账号走的是证书认证');
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('negation@v2: #5 negated=false 但 claim 正文自带否定 → 不再违规', () => {
  const r = withQuote(negClaim('用户主动取消订阅的不走挽留流程', false), '用户主动取消订阅的不走挽留流程');
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('negation@v2: #6 并列否定补充分句与 claim 无词面重合 → 不计入 → 通过', () => {
  const r = withQuote(negClaim('New demo-auth endpoints require per-route scope validation', false), 'validate scopes per-route, not a global admin check');
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('negation@v2: #7 分号后否定分句与 claim 无词面重合 → 不计入 → 通过', () => {
  const r = withQuote(negClaim('During freeze, pages go to primary on-call', false), 'all pages go to the primary on-call; no escalation swaps');
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('negation@v2: #8 claim 正文自带 not（并列否定已写入正文）→ 通过', () => {
  const r = withQuote(negClaim('Health check only tested TCP reachability, not real charges', false), 'only tested TCP reachability, not an actual charge call');
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('negation@v2: #9 claim 正文含「不支持」→ 通过', () => {
  const r = withQuote(negClaim('demo-b 的 ImagePicker 不支持 HEIC，拒收并提示转 JPG', false), '不支持 HEIC，直接拒收并提示转 JPG');
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('negation@v2: #10 「未读」是非否定搭配 → 通过', () => {
  const r = withQuote(negClaim('未读 badge 数字保留 7 天后自动清零', false), 'badge 未读数保留 7 天自动清零');
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('negation@v2: #11 claim 与引文均含否定（未恢复/还没恢复）→ 通过', () => {
  const r = withQuote(negClaim('主库 30 分钟未恢复时读流量切到备用区', false), '如果 30 分钟内主库还没恢复，就把读流量切到备用区');
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('negation@v2: #12 claim 含「无报错」引文含「没有报错」→ 通过', () => {
  const r = withQuote(negClaim('某张表已完成切换且写入链路无报错', false), '唯一确定的是写入链路没有报错');
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('negation@v2: #13 negated=true 且 claim「从未」引文「并没有」均有否定 → 通过', () => {
  const r = withQuote(negClaim('DLQ 从未上线，容易被误认为已上线', true), '以为 DLQ 已经上线了，其实并没有');
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('negation@v2: #14 negated=true 且 claim「不变」引文「不动」均有否定 → 通过', () => {
  const r = withQuote(negClaim('报表项目的同名订单库服务索引方案保持不变', true), '报表项目里也有一个叫订单库的服务，那边的不动');
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('negation@v2: #15 非否定搭配（差不多/未来/别的/区别/非常）→ 通过', () => {
  for (const t of ['差不多可以收尾了', '未来两周内完成', '别的项目再说', '区别只是大小写', '这个方案非常稳妥']) {
    const r = withQuote(negClaim(t, false), t);
    assert.equal(r.ok, true, `"${t}" 不应触发违规：${JSON.stringify(r.violations)}`);
  }
});

// —— 违规（ok === false 且 violations 含指定 code）——
test('negation@v2: #16 引文 NOT、claim 无否定、negated=false → negation-drop', () => {
  const r = withQuote(negClaim('We decided to enable token revocation in demo-auth', false), 'We decided NOT to enable token revocation in demo-auth');
  assert.equal(r.ok, false);
  assert.equal(codesOf(r).includes('negation-drop'), true, JSON.stringify(r.violations));
});

test('negation@v2: #17 「支持」vs「不支持」真反转 → negation-drop', () => {
  const r = withQuote(negClaim('当前支持 db-primary 上 8081 端口', false), '当前不支持 db-primary 上 8081 端口');
  assert.equal(r.ok, false);
  assert.equal(codesOf(r).includes('negation-drop'), true, JSON.stringify(r.violations));
});

test('negation@v2: #18 真反转且 negated=true → negation-drop 与 negated-without-text-basis 都有', () => {
  const r = withQuote(negClaim('db-primary 支持 8081 端口', true), '当前不支持 db-primary 上 8081 端口');
  assert.equal(r.ok, false);
  assert.equal(codesOf(r).includes('negation-drop'), true, JSON.stringify(r.violations));
  assert.equal(codesOf(r).includes('negated-without-text-basis'), true, JSON.stringify(r.violations));
});

test('negation@v2: #19 negated=true 但引文无否定 → negated-without-evidence', () => {
  const r = withQuote(negClaim('端口是 8080', true), '端口是 8080');
  assert.equal(r.ok, false);
  assert.equal(codesOf(r).includes('negated-without-evidence'), true, JSON.stringify(r.violations));
});

test('negation@v2: #20 否定分句与 claim 词面重合 → 计入 → negation-drop', () => {
  const r = withQuote(negClaim('Health check tested TCP reachability and an actual charge call', false), 'only tested TCP reachability, not an actual charge call');
  assert.equal(r.ok, false);
  assert.equal(codesOf(r).includes('negation-drop'), true, JSON.stringify(r.violations));
});

test('negation@v2: #21 negated=true 但 claim/引文均无否定（非常）→ negated-without-evidence', () => {
  const r = withQuote(negClaim('这个方案非常稳妥', true), '这个方案非常稳妥');
  assert.equal(r.ok, false);
  assert.equal(codesOf(r).includes('negated-without-evidence'), true, JSON.stringify(r.violations));
});

// —— complete@r3 ——
const completeClaim = (status) => claim({ type: 'task-state', assertion: { speechAct: 'complete', negated: false, about: 'x' }, status });

test('complete@r3: #22 用户陈述句证据（无确认词）→ 通过', () => {
  const r = checkAssertion({ claim: completeClaim('active'), evidence: [ev({ role: 'user', quote: 'legacy keys are revoked' })] });
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('complete@r3: #23 用户疑问句（中英文）→ 违规（speechAct-complete）', () => {
  for (const q of ['完成了吗', 'is everything finished']) {
    const r = checkAssertion({ claim: completeClaim('active'), evidence: [ev({ role: 'user', quote: q })] });
    assert.equal(r.ok, false, `"${q}" 是疑问句，不应作为 complete 证据`);
    assert.equal(r.violations[0].check, 'speechAct-complete');
  }
});

test('complete@r3: #24 助手自称完成且 status=active → 违规', () => {
  const r = checkAssertion({ claim: completeClaim('active'), evidence: [ev({ role: 'assistant', quote: '我已经完成了' })] });
  assert.equal(r.ok, false);
  assert.equal(r.violations[0].check, 'speechAct-complete');
});

test('complete@r3: #25 助手自称完成但 status=not-done → 通过（06 §1.1.1 仅声称）', () => {
  const r = checkAssertion({ claim: completeClaim('not-done'), evidence: [ev({ role: 'assistant', quote: '我已经完成了' })] });
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('complete@r3: #26 工具证据 tool:ci → 通过', () => {
  const r = checkAssertion({ claim: completeClaim('active'), evidence: [ev({ role: 'tool:ci', quote: 'build succeeded' })] });
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('complete@r3: #27 quoted 证据 → 违规', () => {
  const r = checkAssertion({ claim: completeClaim('active'), evidence: [ev({ role: 'quoted', quote: '文档里写着已经完成' })] });
  assert.equal(r.ok, false);
  assert.equal(r.violations[0].check, 'speechAct-complete');
});

// —— complete@r3（B7.7 S203 修订）：英文疑问判据收紧为「助动词位于分句句首」——
test('complete@r3: 陈述句中「助动词+完成类词」非分句句首 → 不判疑问，通过（B7.7 S203）', () => {
  for (const q of [
    'now builds in strict mode and every warning from last month is fixed.',
    'the deploy is done',
    'We shipped it and the migration has finished',
  ]) {
    const r = checkAssertion({ claim: completeClaim('active'), evidence: [ev({ role: 'user', quote: q })] });
    assert.equal(r.ok, true, `"${q}" 是陈述句，不应判为疑问：${JSON.stringify(r.violations)}`);
  }
});

test('complete@r3: 助动词位于逗号后的无问号疑问句 → 违规（B7.7 S203）', () => {
  const r = checkAssertion({ claim: completeClaim('active'), evidence: [ev({ role: 'user', quote: 'ok, is the build finished' })] });
  assert.equal(r.ok, false, '"ok, is the build finished" 是提问，不应作为 complete 证据');
  assert.equal(r.violations[0].check, 'speechAct-complete');
});
