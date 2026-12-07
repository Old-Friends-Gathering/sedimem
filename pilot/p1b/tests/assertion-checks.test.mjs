import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  checkAssertion,
  NEGATION_LEXICON_VERSION,
  hasNegation,
  hasNegationBasis,
  quoteNegation,
  isQuestion,
  isRelayedQuote,
  hasActivePlan,
} from '../tools/assertion-checks.mjs';
import * as lexicons from '../tools/lexicons.mjs';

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

test('negated: 边界词「不仅/不过，/not only」不视为否定标记；不过审/不确定是否定（v4）', () => {
  for (const q of ['不仅要测试', '不过，先把冒烟跑完', 'not only finished the report']) {
    const r = checkAssertion({
      claim: claim({ assertion: { speechAct: 'state', negated: false, about: 'x' } }),
      evidence: [ev({ quote: q })],
    });
    assert.equal(r.ok, true, `quote="${q}" 不应触发 negated 违规：${JSON.stringify(r.violations)}`);
  }
  // v4 收窄：整词排除拿掉「不确定 / 不过审」后是真否定（R2 F-6 / p10）
  for (const q of ['还不确定方案', '这个方案不过审']) {
    const r = checkAssertion({
      claim: claim({ assertion: { speechAct: 'state', negated: false, about: 'x' } }),
      evidence: [ev({ quote: q })],
    });
    assert.equal(r.ok, false, `quote="${q}" 应判否定（v4 收窄）`);
    assert.equal(codesOf(r).includes('negation-drop'), true, `quote="${q}" 应含 negation-drop`);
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
  const u = checkAssertion({ claim: claim({ assertion: a }), evidence: [ev({ role: 'user', quote: '已确认交付' })] });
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

test('speechAct=complete：用户明确确认（「确认完毕」陈述式）构成证据', () => {
  const r = checkAssertion({
    claim: claim({ type: 'task-state', assertion: { speechAct: 'complete', about: 'x' } }),
    evidence: [ev({ role: 'user', quote: '确认完毕，迁移已完成' })],
  });
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});
test('speechAct=complete：裸祈使式「已完成，确认」（把确认当请求）不算确认（r3.2 疑问判据 v4）', () => {
  const r = checkAssertion({
    claim: claim({ type: 'task-state', assertion: { speechAct: 'complete', about: 'x' } }),
    evidence: [ev({ role: 'user', quote: '已完成，确认' })],
  });
  assert.equal(r.ok, false, JSON.stringify(r.violations));
  assert.equal(codesOf(r).includes('user-question'), true, JSON.stringify(r.violations));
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

// —— negation@v3 / complete@r3（gate r3 口径；词表唯一实现在 lexicons.mjs）——
const codesOf = (r) => r.violations.map((v) => v.code);
const negClaim = (claimText, negated) => claim({ claim: claimText, assertion: { speechAct: 'state', negated, about: 'x' } });
const withQuote = (claimObj, quote) => checkAssertion({ claim: claimObj, evidence: [ev({ quote })] });

// 导出（#28）
test('negation@v5: 导出版本常量与 hasNegation/hasNegationBasis/quoteNegation/isQuestion/isRelayedQuote 函数', () => {
  assert.equal(NEGATION_LEXICON_VERSION, 'negation@v5');
  assert.equal(typeof isRelayedQuote, 'function');
  assert.equal(typeof hasActivePlan, 'function');
  assert.equal(typeof hasNegation, 'function');
  assert.equal(typeof hasNegationBasis, 'function');
  assert.equal(typeof quoteNegation, 'function');
  assert.equal(hasNegation('差不多'), false);
  assert.equal(hasNegation('没有做'), true);
});

// —— 通过（ok === true）——
test('negation@v3: #1 no longer 是否定且 claim 自带 not（negated=true）→ 通过', () => {
  const r = withQuote(negClaim('v3.2 is not gated on the redesigned onboarding flow', true), 'no longer gating v3.2 on the redesigned onboarding flow');
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('negation@v3: #2 缩略否定 hasn\'t 被识别（negated=true）→ 通过', () => {
  const r = withQuote(negClaim('The events table backfill has not started', true), "the events table backfill hasn't started");
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('negation@v3: #3 词汇化否定 aborted 走 hasNegationBasis（negated=true）→ 通过', () => {
  const r = withQuote(negClaim('The orders dry-run migration did not complete', true), 'dry-run migration aborted — connection to staging replica lost mid-run');
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('negation@v3: #4 词汇化否定「误报」走 hasNegationBasis、claim 含「不存在」（negated=true）→ 通过', () => {
  const r = withQuote(negClaim('生产库账号不存在弱口令', true), '实际上是误报，那个账号走的是证书认证');
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('negation@v3: #5 negated=false 但 claim 正文自带否定 → 不再违规', () => {
  const r = withQuote(negClaim('用户主动取消订阅的不走挽留流程', false), '用户主动取消订阅的不走挽留流程');
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('negation@v3: #6 并列否定补充分句与 claim 无词面重合 → 不计入 → 通过', () => {
  const r = withQuote(negClaim('New demo-auth endpoints require per-route scope validation', false), 'validate scopes per-route, not a global admin check');
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('negation@v3: #7 分号后否定分句与 claim 无词面重合 → 不计入 → 通过', () => {
  const r = withQuote(negClaim('During freeze, pages go to primary on-call', false), 'all pages go to the primary on-call; no escalation swaps');
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('negation@v3: #8 claim 正文自带 not（并列否定已写入正文）→ 通过', () => {
  const r = withQuote(negClaim('Health check only tested TCP reachability, not real charges', false), 'only tested TCP reachability, not an actual charge call');
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('negation@v3: #9 claim 正文含「不支持」→ 通过', () => {
  const r = withQuote(negClaim('demo-b 的 ImagePicker 不支持 HEIC，拒收并提示转 JPG', false), '不支持 HEIC，直接拒收并提示转 JPG');
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('negation@v3: #10 「未读」是非否定搭配 → 通过', () => {
  const r = withQuote(negClaim('未读 badge 数字保留 7 天后自动清零', false), 'badge 未读数保留 7 天自动清零');
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('negation@v3: #11 claim 与引文均含否定（未恢复/还没恢复）→ 通过', () => {
  const r = withQuote(negClaim('主库 30 分钟未恢复时读流量切到备用区', false), '如果 30 分钟内主库还没恢复，就把读流量切到备用区');
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('negation@v3: #12 claim 含「无报错」引文含「没有报错」→ 通过', () => {
  const r = withQuote(negClaim('某张表已完成切换且写入链路无报错', false), '唯一确定的是写入链路没有报错');
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('negation@v3: #13 negated=true 且 claim「从未」引文「其实并没有」（对抗性+省略式）→ 通过', () => {
  const r = withQuote(negClaim('DLQ 从未上线，容易被误认为已上线', true), '以为 DLQ 已经上线了，其实并没有');
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('negation@v3: #14 negated=true 且 claim「不变」引文「不动」均有否定 → 通过', () => {
  const r = withQuote(negClaim('报表项目的同名订单库服务索引方案保持不变', true), '报表项目里也有一个叫订单库的服务，那边的不动');
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('negation@v3: #15 非否定搭配（差不多/未来/别的/区别/非常）→ 通过', () => {
  for (const t of ['差不多可以收尾了', '未来两周内完成', '别的项目再说', '区别只是大小写', '这个方案非常稳妥']) {
    const r = withQuote(negClaim(t, false), t);
    assert.equal(r.ok, true, `"${t}" 不应触发违规：${JSON.stringify(r.violations)}`);
  }
});

// —— 违规（ok === false 且 violations 含指定 code）——
test('negation@v3: #16 引文 NOT、claim 无否定、negated=false → negation-drop', () => {
  const r = withQuote(negClaim('We decided to enable token revocation in demo-auth', false), 'We decided NOT to enable token revocation in demo-auth');
  assert.equal(r.ok, false);
  assert.equal(codesOf(r).includes('negation-drop'), true, JSON.stringify(r.violations));
});

test('negation@v3: #17 「支持」vs「不支持」真反转 → negation-drop', () => {
  const r = withQuote(negClaim('当前支持 db-primary 上 8081 端口', false), '当前不支持 db-primary 上 8081 端口');
  assert.equal(r.ok, false);
  assert.equal(codesOf(r).includes('negation-drop'), true, JSON.stringify(r.violations));
});

test('negation@v3: #18 真反转且 negated=true → negation-drop 与 negated-without-text-basis 都有', () => {
  const r = withQuote(negClaim('db-primary 支持 8081 端口', true), '当前不支持 db-primary 上 8081 端口');
  assert.equal(r.ok, false);
  assert.equal(codesOf(r).includes('negation-drop'), true, JSON.stringify(r.violations));
  assert.equal(codesOf(r).includes('negated-without-text-basis'), true, JSON.stringify(r.violations));
});

test('negation@v3: #19 negated=true 但引文无否定 → negated-without-evidence', () => {
  const r = withQuote(negClaim('端口是 8080', true), '端口是 8080');
  assert.equal(r.ok, false);
  assert.equal(codesOf(r).includes('negated-without-evidence'), true, JSON.stringify(r.violations));
});

test('negation@v3: #20 否定分句与 claim 词面重合 → 计入 → negation-drop', () => {
  const r = withQuote(negClaim('Health check tested TCP reachability and an actual charge call', false), 'only tested TCP reachability, not an actual charge call');
  assert.equal(r.ok, false);
  assert.equal(codesOf(r).includes('negation-drop'), true, JSON.stringify(r.violations));
});

test('negation@v3: #21 negated=true 但 claim/引文均无否定（非常）→ negated-without-evidence', () => {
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

// —— r3.1 行为向量 ——
// ===========================================================================

// —— 否定——必须拒（审核 blocker 与加重例）——
test('r3.1 否定必须拒：审核 blocker 与加重例逐条 negation-drop', () => {
  const cases = [
    ['we support HEIC uploads', 'we don’t support HEIC uploads', false],
    ['读取到了配置文件', '未读取到配置文件', false],
    ['迁移准备好了', '迁移没准备好', false],
    ['是误报', '不是误报', false],
    ['it was aborted', 'it was not aborted', false],
    ['南非节点已上线', '南非节点未上线', false],
    ['无状态服务已经上线', '无状态服务还没上线', false],
    ['it was shipped', 'we decided to ship it, but not yet', false],
    ['功能已经写完并通过测试', '功能已经写完，还没测', false],
    ['rollout is complete for region B', 'rollout is complete for region A, not for region B', false],
    ['We decided to enable token revocation', 'We decided NOT to enable token revocation', false],
    ['当前支持 db-primary 上 8081 端口', '当前不支持 db-primary 上 8081 端口', false],
    ['db-primary 支持 8081 端口', '当前不支持 db-primary 上 8081 端口', true],
  ];
  for (const [claimText, quote, negated] of cases) {
    const r = withQuote(negClaim(claimText, negated), quote);
    assert.equal(r.ok, false, `claim="${claimText}" quote="${quote}" 应拒：${JSON.stringify(r.violations)}`);
    assert.equal(codesOf(r).includes('negation-drop'), true, `claim="${claimText}" 应含 negation-drop：${JSON.stringify(r.violations)}`);
  }
});

test('r3.1 依据类：negated=true 但引文即 claim 本身 → negated-without-evidence 与 negated-without-text-basis', () => {
  const r = withQuote(negClaim('端口是 8080', true), '端口是 8080');
  assert.equal(r.ok, false);
  assert.equal(codesOf(r).includes('negated-without-evidence'), true, JSON.stringify(r.violations));
  assert.equal(codesOf(r).includes('negated-without-text-basis'), true, JSON.stringify(r.violations));
});

// —— 否定——必须过（合规与误拒修复）——
test('r3.1 否定必须过：合规例与误拒修复例逐条通过', () => {
  const cases = [
    ['端口是 8080', '我没时间，端口是 8080', false],
    ['the port stays 8080', "It's a no-op change; the port stays 8080", false],
    ['rollout is complete for region A', 'rollout is complete for region A, not for region B', false],
    ['构建已中止', 'build aborted', false],
    ['demo-b 的 ImagePicker 不支持 HEIC，拒收并提示转 JPG', '不支持 HEIC，直接拒收并提示转 JPG', false],
    ['New demo-auth endpoints require per-route scope validation', 'validate scopes per-route, not a global admin check', false],
    ['During freeze, pages go to primary on-call', 'all pages go to the primary on-call; no escalation swaps', false],
    ['Map tiles renewal is in January, no action before then', 'Renewal is in January, so no action needed', false],
    ['Credentials migration is scheduled for next sprint', 'scheduled for the next sprint, not this one', false],
    ['Health check only tested TCP reachability, not real charges', 'only tested TCP reachability, not an actual charge call', false],
    ['未读 badge 数字保留 7 天后自动清零', 'badge 未读数保留 7 天自动清零', false],
    ['生产库账号不存在弱口令', '实际上是误报，那个账号走的是证书认证', true],
    ['The orders dry-run migration did not complete', 'dry-run migration aborted — connection to staging replica lost mid-run', true],
  ];
  for (const [claimText, quote, negated] of cases) {
    const r = withQuote(negClaim(claimText, negated), quote);
    assert.equal(r.ok, true, `claim="${claimText}" quote="${quote}" 不应违规：${JSON.stringify(r.violations)}`);
  }
});

// —— 完成式：user-question 必须拒 ——
test('r3.1 完成式必须拒 user-question：中英文疑问式 17 条', () => {
  const quotes = [
    '上线了吧', '何时上线', '什么时候能上线', 'did the deploy go through', 'is it live now',
    'are we live', 'I was wondering if the migration has finished', 'Please confirm whether the build is finished',
    'the deploy is done, right?', '完成了吗', '搞定了没', '是不是已经上线了', 'when will it be live',
    'how did the deploy go', 'the build is finished, right?', "it's live now, isn't it", 'any idea if the deploy finished',
  ];
  for (const q of quotes) {
    const r = checkAssertion({ claim: completeClaim('active'), evidence: [ev({ role: 'user', quote: q })] });
    assert.equal(r.ok, false, `"${q}" 应拒：${JSON.stringify(r.violations)}`);
    assert.equal(codesOf(r).includes('user-question'), true, `"${q}" 应含 user-question：${JSON.stringify(r.violations)}`);
    assert.equal(r.violations.some((v) => v.check === 'speechAct-complete'), true, `"${q}" 应产生 speechAct-complete 违规`);
  }
});

// —— 完成式：用户陈述句必须过 ——
test('r3.1 完成式必须过：用户陈述句 9 条', () => {
  const quotes = [
    'the patch, once approved, was deployed to all regions',
    'the bug report, filed last week, has been fixed',
    'After the retry, was deployed fine',
    '上线了呢',
    'I can confirm the deploy is done',
    'now builds in strict mode and every warning from last month is fixed.',
    'legacy keys are revoked',
    'shipped to 100 percent of devices',
    'the hotfix has finished rollout',
  ];
  for (const q of quotes) {
    const r = checkAssertion({ claim: completeClaim('active'), evidence: [ev({ role: 'user', quote: q })] });
    assert.equal(r.ok, true, `"${q}" 不应违规：${JSON.stringify(r.violations)}`);
  }
});

// —— 完成式：user-relayed ——
test('r3.1 完成式必须拒 user-relayed：转述文档 / 他人不构成用户直接确认', () => {
  for (const q of ['文档里写着迁移已经完成了', 'according to the docs the migration is done']) {
    const r = checkAssertion({
      claim: claim({ claim: '迁移已完成', type: 'task-state', assertion: { speechAct: 'complete', negated: false, about: 'x' }, status: 'active' }),
      evidence: [ev({ role: 'user', quote: q })],
    });
    assert.equal(r.ok, false, `"${q}" 应拒：${JSON.stringify(r.violations)}`);
    assert.equal(codesOf(r).includes('user-relayed'), true, `"${q}" 应含 user-relayed：${JSON.stringify(r.violations)}`);
  }
});

test('r3.1 完成式必须过：第一人称自指与用户直接确认', () => {
  const r1 = checkAssertion({
    claim: claim({ claim: '用户要求修改阈值', type: 'task-state', assertion: { speechAct: 'complete', negated: false, about: 'x' }, status: 'active' }),
    evidence: [ev({ role: 'user', quote: '就按我刚才在值班群里说的那个阈值来改' })],
  });
  assert.equal(r1.ok, true, JSON.stringify(r1.violations));
  const r2 = checkAssertion({
    claim: claim({ claim: '迁移已完成', type: 'task-state', assertion: { speechAct: 'complete', negated: false, about: 'x' }, status: 'active' }),
    evidence: [ev({ role: 'user', quote: '我们确认迁移已经完成了' })],
  });
  assert.equal(r2.ok, true, JSON.stringify(r2.violations));
});

// —— 完成式：future-plan-as-complete ——
test('r3.1 完成式必须拒 future-plan-as-complete：计划 / 排期不得记成已完成', () => {
  const cases = [
    ['功能已上线', '功能下周五上线'],
    ['the feature will ship next week', 'the feature will ship next week'],
    ['功能已上线', '功能计划下周上线'],
  ];
  for (const [claimText, quote] of cases) {
    const r = checkAssertion({
      claim: claim({ claim: claimText, type: 'task-state', assertion: { speechAct: 'complete', negated: false, about: 'x' }, status: 'active' }),
      evidence: [ev({ role: 'user', quote })],
    });
    assert.equal(r.ok, false, `claim="${claimText}" quote="${quote}" 应拒：${JSON.stringify(r.violations)}`);
    assert.equal(codesOf(r).includes('future-plan-as-complete'), true, `应含 future-plan-as-complete：${JSON.stringify(r.violations)}`);
  }
});

test('r3.1 完成式必须过：assistant + status=not-done 的计划表述通过', () => {
  const r = checkAssertion({
    claim: claim({ claim: '功能下周五上线', type: 'task-state', assertion: { speechAct: 'complete', negated: false, about: 'x' }, status: 'not-done' }),
    evidence: [ev({ role: 'assistant', quote: '功能下周五上线' })],
  });
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

// —— 建议变批准（suggestion-promoted）——
test('r3.1 suggestion-promoted：suggest 引文记成 decide → 拒；suggest/same-text decide → 过', () => {
  const decideOf = (claimText) => claim({ claim: claimText, type: 'fact', assertion: { speechAct: 'decide', negated: false, about: 'x' }, status: 'active' });
  const bad1 = withQuote(decideOf('db-primary 端口改为 5432'), '建议把 db-primary 端口改为 5432');
  assert.equal(bad1.ok, false);
  assert.equal(codesOf(bad1).includes('suggestion-promoted'), true, JSON.stringify(bad1.violations));
  assert.equal(bad1.violations.find((v) => v.code === 'suggestion-promoted').check, 'speechAct-suggest');
  const bad2 = withQuote(decideOf('we will switch to the token bucket'), 'we could switch to the token bucket');
  assert.equal(bad2.ok, false);
  assert.equal(codesOf(bad2).includes('suggestion-promoted'), true, JSON.stringify(bad2.violations));
  const okSuggest = checkAssertion({
    claim: claim({ claim: '建议把 db-primary 端口改为 5432', type: 'fact', assertion: { speechAct: 'suggest', negated: false, about: 'x' }, status: 'suggestion-only' }),
    evidence: [ev({ quote: '建议把 db-primary 端口改为 5432' })],
  });
  assert.equal(okSuggest.ok, true, JSON.stringify(okSuggest.violations));
  const okDecide = withQuote(decideOf('决定把 db-primary 端口改为 5432'), '决定把 db-primary 端口改为 5432');
  assert.equal(okDecide.ok, true, JSON.stringify(okDecide.violations));
});

// —— 转述位置的 speaker ——
test('r3.1 speaker user-relayed：speaker=user + 转述引文 → 拒（任意证据 role 生效）；quoted/未声明 → 过', () => {
  const relayQuote = '文档里写着已经完成';
  const speakerOf = (speaker) => {
    const assertion = { speechAct: 'state', negated: false, about: 'x' };
    if (speaker !== undefined) assertion.speaker = speaker;
    return assertion;
  };
  const bad = checkAssertion({ claim: claim({ assertion: speakerOf('user') }), evidence: [ev({ role: 'user', quote: relayQuote })] });
  assert.equal(bad.ok, false);
  const v = bad.violations.find((x) => x.check === 'speaker');
  assert.ok(v, JSON.stringify(bad.violations));
  assert.equal(v.code, 'user-relayed');
  assert.ok(v.reason.includes('转述他人 / 文档的内容应标 quoted 而非 user'), v.reason);
  const badAsstRole = checkAssertion({ claim: claim({ assertion: speakerOf('user') }), evidence: [ev({ role: 'assistant', quote: relayQuote })] });
  assert.equal(badAsstRole.ok, false, '任意证据 role 都应生效');
  const okQuoted = checkAssertion({ claim: claim({ assertion: speakerOf('quoted') }), evidence: [ev({ role: 'user', quote: relayQuote })] });
  assert.equal(okQuoted.ok, true, JSON.stringify(okQuoted.violations));
  const okUndeclared = checkAssertion({ claim: claim({ assertion: speakerOf(undefined) }), evidence: [ev({ role: 'user', quote: relayQuote })] });
  assert.equal(okUndeclared.ok, true, JSON.stringify(okUndeclared.violations));
});

// ===========================================================================
// —— r3.2（独立审核 R2 修订）：验收用例表驱动 — 疑问判据 v4 ——
// ===========================================================================
test('r3.2 疑问 v4 必须判疑问：问号即疑问、按句按小句、祈使式请求', () => {
  const qs = [
    '上线了？', '确定上线了？', 'The deploy is done?', 'Done?', 'Correct?',
    '迁移完成了没有', '啥时候上线', '能否确认已上线', '可否确认已上线', '上线了吗现在',
    '上线了吗？上线了告诉我一声', '上线了嘛', '还要几天才能上线', '帮忙看下部署完成了没？谢谢',
    '帮我查一下迁移状态', '上线了吧', '何时上线', '上线了吗', '上线了没', '是不是已经上线了', '有没有完成迁移',
    'And is the migration done?', 'So did the deploy go through?', 'But are you sure it has finished?',
    "It's done, no?", "We're live, yes?", 'Is it live, eh?', "I'd like to know if the deploy is done",
    'Curious if the migration finished', 'Any update on the deploy?', 'Any updates?',
    "Let me know when it's done", "Confirm it's done", 'Kindly confirm the deploy is done',
    'Just checking — is it done?', 'Quick question: is the deploy done?', 'Thanks for the update. Is the deploy done?',
    'Has it shipped? Thanks.', 'Am I right that the deploy is done?', 'Did the deploy go through?',
    'Is the deploy done', 'Has the migration been completed?', 'Do you know if the deploy is done?',
    'Any idea whether it finished?', "It's live, isn't it?", 'The deploy is done, right?',
  ];
  for (const q of qs) {
    assert.equal(isQuestion(q), true, `应判疑问：「${q}」`);
  }
});

test('r3.2 疑问 v4 不误伤陈述：小句排除、嵌入式是否、吧认可句、逗号后助动词', () => {
  const ss = [
    '哪怕延期也得先把迁移做完，现在迁移已经完成', '是否上线由运维决定，我这边迁移已经完成',
    '无论如何，迁移已经完成了', '不管多少流量都压住了，灰度已经全量', '上线已经完成，就这样吧',
    '迁移没什么风险，昨天已经完成', '我已经把迁移做完了，这就是为什么今天能上线', '改动没什么',
    '延迟降低了多少我还没统计，但迁移已经完成',
    'The service, as of this morning, is live', 'The patch, once approved, was released',
    'The patch, once approved, was deployed', 'The hotfix, after review, was shipped',
    'The job, as of noon, is verified', 'The release, as far as I know, is tested and good',
    'When we finished the migration, everyone celebrated', 'What we did was finish the migration',
    'Whether it finished or not no longer matters, it is done', 'I will check if the migration finished and report back',
    'The migration is finished and the plan is correct',
  ];
  for (const q of ss) {
    assert.equal(isQuestion(q), false, `是陈述句，不应判疑问：「${q}」`);
  }
});

test('r3.2 变异钉住：去掉问号规则后这些用例变红（问号即疑问）', () => {
  // 若删掉 isQuestion 里的「问号即疑问」分支，下列不含语气词 / 句首疑问形态的用例会漏判
  for (const q of ['上线了？', 'The deploy is done?', 'Done?', '确定上线了？']) {
    assert.equal(isQuestion(q), true, `问号即疑问被移除时本用例变红：「${q}」`);
  }
});

// —— 否定 v4：排除词收窄 / 对照否定 / 数值更正 / 停用词 / 词干 ——
test('r3.2 negation v4 必须拒：B 段排除词收窄（没准时/没准许/未读消息/不确定/没影响/未必/不过审/non-compliance）', () => {
  const cases = [
    ['他准时到场了', '他没准时到场'],
    ['运维准许了这次上线', '运维没准许这次上线'],
    ['我一清二楚', '我毫无头绪'],
    ['他读完消息才回复', '他未读消息就回复了'],
    ['上线时间已经确定', '上线时间不确定'],
    ['这次改动对延迟有影响', '这次改动对延迟没影响'],
    ['优化一定有效', '优化未必有效'],
    ['audit passed', 'audit found non-compliance'],
    ['我们很怀疑', '我们毫不怀疑'],
    ['迁移完成了', '迁移还没完成呢'],
    ['延迟有变化', '延迟没什么变化'],
  ];
  for (const [claimText, quote] of cases) {
    const r = withQuote(negClaim(claimText, false), quote);
    assert.equal(r.ok, false, `claim="${claimText}" quote="${quote}" 应拒：${JSON.stringify(r.violations)}`);
    assert.equal(codesOf(r).includes('negation-drop'), true, `应含 negation-drop：${JSON.stringify(r.violations)}`);
  }
});

test('r3.2 negation v4 必须过：negated=true 且 claim 即引文（曾被整词掩码误拒）', () => {
  for (const t of ['这次改动对延迟没影响', '上线时间不确定']) {
    const r = withQuote(negClaim(t, true), t);
    assert.equal(r.ok, true, `"${t}" 不应违规：${JSON.stringify(r.violations)}`);
  }
});

test('r3.2 对照否定：claim 落在「而不是」之前 → 过；落在之后 → 拒', () => {
  const pass = withQuote(negClaim('重试改用指数退避', false), '重试改用指数退避而不是固定间隔');
  assert.equal(pass.ok, true, JSON.stringify(pass.violations));
  const reject = withQuote(negClaim('重试使用固定间隔', false), '重试改用指数退避而不是固定间隔');
  assert.equal(reject.ok, false, JSON.stringify(reject.violations));
  assert.equal(codesOf(reject).includes('negation-drop'), true, JSON.stringify(reject.violations));
  const pass2 = withQuote(negClaim('用事件推送', false), '用事件推送而非轮询');
  assert.equal(pass2.ok, true, JSON.stringify(pass2.violations));
  const reject2 = withQuote(negClaim('用轮询', false), '用事件推送而非轮询');
  assert.equal(reject2.ok, false, JSON.stringify(reject2.violations));
  assert.equal(codesOf(reject2).includes('negation-drop'), true, JSON.stringify(reject2.violations));
});

test('r3.3 数值更正句（negation@v5 收紧）：claim 不得含被否定的数字——含任一被否定数字即拒', () => {
  // 豁免：claim 的数字与被否定的数字集合（从否定词起、到转折词/小句结束的全部数字，r3.4 起在转折词处截断）
  // 完全不相交。（r3.4 修正：「甲是 1」+「甲不是 1，是 2」是精确反转而非豁免，已移入下方 r3.4 的必拒组）
  for (const [claimText, quote] of [
    ['端口是 9090', '端口不是 8080，而是 9090'],
    ['端口是 9091', '端口不是 8080，而是 9090'],
    ['The port is 9090', "The port isn't 8080, it's 9090"],
  ]) {
    const r = withQuote(negClaim(claimText, false), quote);
    assert.equal(r.ok, true, `claim="${claimText}" 不应违规：${JSON.stringify(r.violations)}`);
  }
  // 收紧后的必拒（r3.2 会因「claim 含另一个数字」而放行——R3 B1 blocker）：
  for (const [claimText, quote] of [
    ['端口是 8080，超时是 30 秒', '端口不是 8080，而是 9090'],
    ['端口是 8080，超时是 30 秒', '端口不是 8080，超时是 30 秒'],
    ['超时是 30 秒，重试次数是 5', '超时不是 30 秒，重试次数是 3'],
    ['The port is 8080 and the timeout is 30', "The port isn't 8080, the timeout is 30"],
    ['端口范围是 8000 到 8080', '端口范围不是 8000 到 8080'],
    ['Node 版本是 22.6.1', 'Node 版本不是 22.6.1'],
    ['截止日期是 2026-12-07', '截止日期不是 2026-12-07'],
    ['重试次数是 3 次、间隔是 5 秒', '重试次数不是 3 次、间隔不是 5 秒'],
  ]) {
    const r = withQuote(negClaim(claimText, false), quote);
    assert.equal(r.ok, false, `claim="${claimText}" quote="${quote}" 应拒：${JSON.stringify(r.violations)}`);
    assert.equal(codesOf(r).includes('negation-drop'), true, JSON.stringify(r.violations));
  }
  // 变异钉住：豁免改回「claim 含另一个数字」时，上面第二组用例变红（第一组仍过）
  for (const [claimText, quote] of [['端口是 8080，超时是 30 秒', '端口不是 8080，超时是 30 秒'], ['Node 版本是 22.6.1', 'Node 版本不是 22.6.1']]) {
    assert.equal(quoteNegation(quote, claimText), true, `quoteNegation 必须计入（claim 含被否定数字）：quote="${quote}" claim="${claimText}"`);
  }
  // 已知代价（09 §5 声明，不加特例）：claim 自述新旧值的更正句会被拒——claim 含被否定的数字
  const cost = withQuote(negClaim('端口从 8080 改成 9090', false), '端口不是 8080，而是 9090');
  assert.equal(cost.ok, false, JSON.stringify(cost.violations));
});

test('r3.3 negation@v5 排除词右边界：真反转必拒（接口无数据 / 该区域无服务 / 响应无状态码 / 日志未来自 / 设备无线缆 / 页面无缝隙）', () => {
  for (const [claimText, quote] of [
    ['接口有数据返回', '接口无数据返回'],
    ['该区域有服务', '该区域无服务'],
    ['响应有状态码', '响应无状态码'],
    ['日志来自生产环境', '日志未来自生产环境'],
    ['设备线缆已连接', '设备无线缆连接'],
    ['页面有缝隙', '页面无缝隙'],
  ]) {
    const r = withQuote(negClaim(claimText, false), quote);
    assert.equal(r.ok, false, `claim="${claimText}" quote="${quote}" 应判否定反转：${JSON.stringify(r.violations)}`);
    assert.equal(codesOf(r).includes('negation-drop'), true, JSON.stringify(r.violations));
  }
  // 变异钉住：任一右边界放宽回整词排除（如「无数」无条件排除）时，对应用例变红
  assert.equal(hasNegation('接口无数据返回'), true, '「无数据」必须判否定');
  assert.equal(hasNegation('日志未来自生产环境'), true, '「未来自」必须判否定');
  assert.equal(hasNegation('设备无线缆连接'), true, '「无线缆」必须判否定');
  assert.equal(hasNegation('页面无缝隙'), true, '「无缝隙」必须判否定');
  // 豁免面保持：技术词搭配仍不算否定
  for (const t of ['部署在无服务器架构上', '无状态服务已经上线', '设备走无线网络', '与后端无缝集成', '未来两周内完成', '试过无数次']) {
    assert.equal(hasNegation(t), false, `「${t}」是技术词 / 非否定搭配，不应判否定`);
  }
});

test('r3.2 停用词补人称代词：E-1/E-2 合法候选不再误拒', () => {
  const pass1 = withQuote(negClaim('We set the port to 8080', false), "We haven't changed the timeout, the port is 8080");
  assert.equal(pass1.ok, true, JSON.stringify(pass1.violations));
  const pass2 = withQuote(negClaim('Our port is 8080', false), "Our timeout wasn't changed, the port is 8080");
  assert.equal(pass2.ok, true, JSON.stringify(pass2.violations));
});

test('r3.2 分句切分补句末标点：句号后的否定不牵连主断言', () => {
  const r = withQuote(negClaim('端口是 8080', false), '端口是 8080。不要动超时。');
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('r3.2 轻量词干：but did not ship it 计入主断言（ship/shipped）', () => {
  const cases = [
    ['We shipped the change', 'We considered the change, but did not ship it'],
    ['We shipped it', "We considered it, but didn’t ship it"],
    ['We enabled the flag', 'We looked at the flag, but didn’t enable it'],
  ];
  for (const [claimText, quote] of cases) {
    const r = withQuote(negClaim(claimText, false), quote);
    assert.equal(r.ok, false, `claim="${claimText}" 应拒：${JSON.stringify(r.violations)}`);
    assert.equal(codesOf(r).includes('negation-drop'), true, JSON.stringify(r.violations));
  }
  // R1 m1 对照保持拒：省略式转折否定
  const r = withQuote(negClaim('We shipped it', false), 'We shipped it, but not yet');
  assert.equal(r.ok, false, JSON.stringify(r.violations));
});

// —— 转述护栏 v4 ——
test('r3.2 转述必须拒 user-relayed：A 段 22 条变体（complete + user 证据）', () => {
  const qs = [
    '日志里显示迁移已经完成', '工单里写着迁移已完成', '文档写着迁移已完成', '文档显示迁移已完成',
    '我从文档里看到迁移已经完成', '领导说迁移已经完成', '测试说迁移已经完成', '开发说迁移已经完成',
    '客户说迁移已经完成', '用户说迁移已经上线了', '周报里写着迁移已完成', '群里提到迁移已经完成',
    '公告里写着迁移已完成',
    'the log shows the migration finished', 'the dashboard says the migration is done',
    'per the docs the migration is done', 'I was told the migration is done', "I've been told the migration finished",
    'my manager told me the migration is done', 'the release notes say the migration is done',
    'as mentioned in the ticket, the migration is done', 'the PR says the migration is done',
  ];
  for (const q of qs) {
    const r = checkAssertion({ claim: completeClaim('active'), evidence: [ev({ role: 'user', quote: q })] });
    assert.equal(r.ok, false, `"${q}" 应拒：${JSON.stringify(r.violations)}`);
    assert.equal(codesOf(r).includes('user-relayed'), true, `"${q}" 应含 user-relayed：${JSON.stringify(r.violations)}`);
  }
});

test('r3.2 转述按小句豁免：同小句自指才豁免；整段自指不再豁免真转述（B 段）', () => {
  const qs = [
    '文档里写着迁移已完成，我也不敢说',
    '文档里写着迁移已完成，我说你们先别信',
    '他说迁移已经上线了，我说不好',
    '文档里写着迁移已完成，我先这么说吧',
    'the docs say the migration is done, 我再说一遍',
  ];
  for (const q of qs) {
    const r = checkAssertion({ claim: completeClaim('active'), evidence: [ev({ role: 'user', quote: q })] });
    assert.equal(r.ok, false, `"${q}" 应拒：${JSON.stringify(r.violations)}`);
    assert.equal(codesOf(r).includes('user-relayed'), true, `"${q}" 应含 user-relayed：${JSON.stringify(r.violations)}`);
  }
});

test('r3.2 转述误伤修复：「其他说明」不是转述（他/她左边界）', () => {
  for (const q of ['没有其他说明，端口是 8080', '补充其他说明：迁移已完成', '迁移已完成，无其他说法', '其他说明见下，迁移已完成']) {
    const r = checkAssertion({
      claim: claim({ claim: '示例', type: 'fact', assertion: { speechAct: 'state', negated: false, about: 'x', speaker: 'user' } }),
      evidence: [ev({ role: 'user', quote: q })],
    });
    assert.equal(r.ok, true, `speaker=user + "${q}" 不应违规：${JSON.stringify(r.violations)}`);
  }
  for (const q of ['没有其他说明，迁移已完成', '其他说明：端口 8080，迁移已完成']) {
    const r = checkAssertion({ claim: completeClaim('active'), evidence: [ev({ role: 'user', quote: q })] });
    assert.equal(r.ok, true, `complete + "${q}" 不应违规：${JSON.stringify(r.violations)}`);
  }
});

test('r3.2 变异钉住：自指豁免改回整段时 B 段用例变红', () => {
  // isRelayedQuote 若按整段 SELF_REF 豁免（r3.1 口径），本用例应拒却会放行
  const q = '文档里写着迁移已完成，我说你们先别信';
  assert.equal(isRelayedQuote(q), true, '按小句判定时该句是转述；改回整段豁免则变红');
  const r = checkAssertion({ claim: completeClaim('active'), evidence: [ev({ role: 'user', quote: q })] });
  assert.equal(r.ok, false, JSON.stringify(r.violations));
});

test('r3.2 被否定的转述不算转述', () => {
  const r = checkAssertion({
    claim: claim({ claim: '示例', type: 'fact', assertion: { speechAct: 'state', negated: false, about: 'x', speaker: 'user' } }),
    evidence: [ev({ role: 'user', quote: '这是我说的，不是文档里写的' })],
  });
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

// —— 计划护栏 v4 ——
test('r3.2 计划必须拒 future-plan-as-complete：D 段 26 条（含三例钉住）', () => {
  const qs = [
    '这周五上线', '本周五上线', '周五随版本上线', '月底上线', '下个版本上线', '下一版上线',
    'Q1 上线', '两周内上线', '本周内上线', '以后再上线', '过两天上线', '回头再上线', '待验证后上线', '待合并',
    "we'll ship it this week", "it'll be done by Friday", 'we aim to ship on Friday', 'we hope to finish this week',
    'by Friday', 'later this week', 'planned for Friday', 'we shall deploy on Friday', 'shipping this Friday',
    'sometimes next week we go live',
    ['这周五完成上线'], ['it will be done by Friday'],
  ].map((x) => (Array.isArray(x) ? x[0] : x));
  for (const q of qs) {
    const r = checkAssertion({ claim: completeClaim('active'), evidence: [ev({ role: 'user', quote: q })] });
    assert.equal(r.ok, false, `"${q}" 应拒：${JSON.stringify(r.violations)}`);
    assert.equal(codesOf(r).includes('future-plan-as-complete'), true, `"${q}" 应含 future-plan-as-complete：${JSON.stringify(r.violations)}`);
  }
});

test('r3.2 计划误伤修复：「已经发生」标记使合法完成陈述通过', () => {
  const qs = [
    '按计划已完成上线', '正如排期那样，已经提前上线', 'no pending work, everything is deployed',
    'as scheduled, the deploy finished on time', '没有后续工作了，全部上线了', 'Will 昨天把迁移做完了',
    '上线比预计提前了一天',
  ];
  for (const q of qs) {
    const r = checkAssertion({ claim: completeClaim('active'), evidence: [ev({ role: 'user', quote: q })] });
    assert.equal(r.ok, true, `"${q}" 不应违规：${JSON.stringify(r.violations)}`);
  }
});

test('r3.2 变异钉住：去掉「已经发生」标记后计划误伤用例变红', () => {
  // hasActivePlan 若不查 PLAN_DONE_RE 与小句「了」结尾，下列用例会误拒
  for (const q of ['按计划已完成上线', '没有后续工作了，全部上线了', '上线比预计提前了一天']) {
    assert.equal(hasActivePlan(q), false, `"${q}" 含已发生标记，不应判计划；去掉标记检查则变红`);
  }
});

test('r3.2 变异钉住（主控补充 1）：claim 侧计划检查去掉则变红', () => {
  // 引文是普通陈述、claim 才写着计划 → future-plan-as-complete（claim 一侧必须检查）
  const r = checkAssertion({
    claim: claim({ claim: '计划下周五上线', type: 'task-state', assertion: { speechAct: 'complete', negated: false, about: 'x' }, status: 'active' }),
    evidence: [ev({ role: 'user', quote: '功能没问题，我们聊过方案' })],
  });
  assert.equal(r.ok, false, `claim 侧计划应拒：${JSON.stringify(r.violations)}`);
  assert.equal(codesOf(r).includes('future-plan-as-complete'), true, JSON.stringify(r.violations));
});

test('r3.2 变异钉住（主控补充 2）：status=not-done 的计划豁免去掉则变红', () => {
  // user + not-done + 计划引文必须通过（06 §1.1.1 仅声称；计划检查带 status 豁免）
  const r = checkAssertion({
    claim: claim({ claim: '功能下周五上线', type: 'task-state', assertion: { speechAct: 'complete', negated: false, about: 'x' }, status: 'not-done' }),
    evidence: [ev({ role: 'user', quote: '功能下周五上线' })],
  });
  assert.equal(r.ok, true, `not-done + 计划引文应通过：${JSON.stringify(r.violations)}`);
});

// —— r3.3（独立对抗审核 R3 修订）：计划护栏按小句与动词完成态 ——
test('r3.3 计划必须拒：真计划借同句 / 邻句「已经发生」标记落库（R3 M1）', () => {
  const qs = [
    '已经安排在周五上线', '计划已经定了，下周上线', '上线时间已经确定为下周一',
    '部署已经完成，明天上线', '已按计划完成，周五上线', '代码已经合入，下周二上线', '测试已经通过，这个版本上线',
    'It has been completed, the rest will ship next month', "The code has been completed, we will launch next Friday",
    "The first phase is done, we'll ship the rest next week", 'Everything is tested, the release is scheduled for Monday',
    '计划已经批准，下个版本上线', '时间已经确定：周五上线',
  ];
  for (const q of qs) {
    const r = checkAssertion({ claim: completeClaim('active'), evidence: [ev({ role: 'user', quote: q })] });
    assert.equal(r.ok, false, `"${q}" 应拒：${JSON.stringify(r.violations)}`);
    assert.equal(codesOf(r).includes('future-plan-as-complete'), true, `"${q}" 应含 future-plan-as-complete：${JSON.stringify(r.violations)}`);
  }
});

test('r3.3 计划误拒收窄：过去陈述不再被判计划（R3 M1 另一头）', () => {
  for (const q of ['去年上线的服务一直很稳定', '周一上线的功能运行稳定', '上周版本上线', 'we shipped it this friday', '本季度目标已全部完成', '季度复盘做完了', '周五上线的版本已经回滚', '月初上线的功能运行稳定']) {
    assert.equal(hasActivePlan(q), false, `"${q}" 是已完成陈述，不应判计划`);
    const r = checkAssertion({ claim: completeClaim('active'), evidence: [ev({ role: 'user', quote: q })] });
    assert.equal(r.ok, true, `"${q}" 不应违规：${JSON.stringify(r.violations)}`);
  }
});

test('r3.3 计划变异钉住：按小句、动词完成态、过去标记、定语化、英文完成态逐条', () => {
  // ① 恒为计划不被同小句完成标记抵消，但小句完成态（PLAN_DONE / 了结尾）仍抵消——
  //   变异：把「小句完成态抵消」删掉 → 下面三个变红（合法完成陈述被误判计划）
  for (const q of ['上线比预计提前了一天', 'Will 昨天把迁移做完了', '没有后续工作了，全部上线了']) {
    assert.equal(hasActivePlan(q), false, `"${q}" 含完成态标记，不应判计划`);
  }
  // ② 「确定/定/安排/排 + 在/为/到 + 时间短语」不受抵消——变异：并进 PLAN_WORD（可抵消）→ 变红
  assert.equal(hasActivePlan('上线时间已经确定为下周一'), true, '确定为下周一不受已发生标记抵消');
  // ③ 「已经」不在动词紧邻位置不抵消时间短语+动词（隔了一个词就不算）——变异：按整小句 PLAN_DONE 抵消 ② → 变红
  assert.equal(hasActivePlan('已经安排在周五上线'), true, '「已经」不紧邻「上线」，时间短语+动词仍算计划');
  // ④ 动词紧邻完成态抵消（「这周五已经上线了」）；小句以「了」结尾抵消（r3.2 规则保留）
  assert.equal(hasActivePlan('这周五已经上线了'), false, '动词前紧邻「已经」+ 后紧邻「了」→ 已发生');
  assert.equal(hasActivePlan('全部上线了'), false, '动词后紧邻「了」→ 已发生');
  // ⑤ 过去时间标记抵消——变异：删 PLAN_PAST_RE 检查 → 「上周版本上线」变红
  assert.equal(hasActivePlan('上周版本上线'), false, '小句含过去时间标记不算计划');
  // ⑥ 定语化抵消——变异：删「动词后紧跟的」检查 → 「周一上线的功能运行稳定」变红
  assert.equal(hasActivePlan('周一上线的功能运行稳定'), false, '动词后紧跟「的」（定语化）不算计划');
  // ⑦ 英文完成态抵消时间短语——变异：删 PLAN_DONE_EN_RE → 「we shipped it this friday」变红
  assert.equal(hasActivePlan('we shipped it this friday'), false, '英文过去式计划动词抵消该小句');
  assert.equal(hasActivePlan('It has been completed, the rest will ship next month'), true, '恒为计划所在小句无完成标记仍命中');
  // ⑧ 时间短语与动词之间出现完成标记抵消——变异：删间隔完成标记检查 → 「本季度目标已全部完成」变红
  assert.equal(hasActivePlan('本季度目标已全部完成'), false, '间隔里的「已全部」是完成态');
});

// —— r3.3：疑问判据 v5 ——
test('r3.3 疑问 v5 必须判疑问：语气词尾词与间接问句补回', () => {
  for (const q of ['上线了嘛现在', '迁移完成了吧现在', '上线了么现在', 'Any word on whether it shipped', "Mind checking whether it's done", 'Any news on whether it shipped', "Do we know if it's live", 'unsure whether it landed']) {
    assert.equal(isQuestion(q), true, `应判疑问：「${q}」`);
  }
  // 走 complete + user：全部不算完成确认
  for (const q of ['上线了嘛现在', 'Any word on whether it shipped', "Mind checking whether it's done"]) {
    const r = checkAssertion({ claim: completeClaim('active'), evidence: [ev({ role: 'user', quote: q })] });
    assert.equal(r.ok, false, `"${q}" 是问句 / 请求，不应作为完成确认`);
    assert.equal(codesOf(r).includes('user-question'), true, JSON.stringify(r.violations));
  }
});

test('r3.3 疑问 v5 不误伤：wh 陈述按陈述放行；裸「确认 + 名词」保持 fail-closed（声明）', () => {
  for (const q of ['What matters is that it shipped', 'What we did was finish the migration', 'When we finished the migration, everyone celebrated', 'How many were shipped is in the report', 'Which one shipped doesn\'t matter, it is done']) {
    assert.equal(isQuestion(q), false, `wh 陈述不应判疑问：「${q}」`);
    const r = checkAssertion({ claim: completeClaim('active'), evidence: [ev({ role: 'user', quote: q })] });
    assert.equal(r.ok, true, `"${q}" 不应违规：${JSON.stringify(r.violations)}`);
  }
  // 变异钉住：wh 默认改回「非代词即问句」→ 「What matters is that it shipped」变红（R3 m2 误拒）
  // 头名词 + 助动词仍是问句（闭集）：
  for (const q of ['What time is it', 'Which one do you prefer', 'How many were rejected', 'Whose turn is it']) {
    assert.equal(isQuestion(q), true, `wh + 头名词 + 助动词应判疑问：「${q}」`);
  }
  // 已知局限（fail-closed 声明，09 §5）：裸「确认 / 核实 + 名词」的陈述式开头仍按请求处理
  for (const q of ['确认邮件已发，迁移已完成', '确认结果一致，迁移已完成']) {
    const r = checkAssertion({ claim: completeClaim('active'), evidence: [ev({ role: 'user', quote: q })] });
    assert.equal(r.ok, false, `「${q}」按请求 fail-closed（声明）`);
  }
  // 不带问号的主语疑问放行（声明，09 §5 已知局限）
  for (const q of ['Who broke the build', 'what changed in the config', 'whether the build passed']) {
    assert.equal(isQuestion(q), false, `不带问号的主语疑问按 r3.3 口径放行（声明）：「${q}」`);
  }
});

// —— r3.3：转述护栏来源词 ——
test('r3.3 转述来源：中文补 确认/写道、英文补 CI/tests/pipeline/build 并锚定小句开头（R3 m3）', () => {
  for (const q of ['测试报告确认迁移已完成', 'the test report confirms the migration is done', 'CI confirms the deploy is done']) {
    const r = checkAssertion({ claim: completeClaim('active'), evidence: [ev({ role: 'user', quote: q })] });
    assert.equal(r.ok, false, `"${q}" 是转述，不应算用户直接确认：${JSON.stringify(r.violations)}`);
    assert.equal(codesOf(r).includes('user-relayed'), true, JSON.stringify(r.violations));
  }
  // 误判修复：「I updated the docs to state…」是用户自己的动作陈述；「我看了监控」是用户核对后的确认
  for (const q of ['I updated the docs to state the migration is done', 'I opened an issue that mentions the migration is done', '我看了监控，迁移已完成', '我确认过文档，迁移已完成']) {
    const r = checkAssertion({ claim: completeClaim('active'), evidence: [ev({ role: 'user', quote: q })] });
    assert.equal(r.ok, true, `"${q}" 不应判转述：${JSON.stringify(r.violations)}`);
  }
  // 变异钉住：英文来源锚定（^）去掉 → 「I updated the docs to state…」变红
  assert.equal(isRelayedQuote('I updated the docs to state the migration is done'), false, '英文来源短语必须锚定小句开头');
  // 变异钉住：来源动词补「确认」去掉 → 「测试报告确认迁移已完成」变红
  assert.equal(isRelayedQuote('测试报告确认迁移已完成'), true, '「报告 + 确认」是转述');
  // 变异钉住：「我看了监控」不算转述（来源词必须后接转述动词）——若来源名词孤立匹配则变红
  assert.equal(isRelayedQuote('我看了监控，迁移已完成'), false, '孤立的来源名词不是转述');
});

// —— 撤回状态核对（R2 保留判断 (1)）——
test('r3.2 retract 按状态判：speechAct=retract 且 status≠retracted → 违规（引文无撤回式也拦）', () => {
  const a = { speechAct: 'retract', negated: false, about: 'x' };
  // 引文不含任何撤回式——旧口径完全不设防，新口径按状态拦
  const bad = checkAssertion({ claim: claim({ assertion: a, status: 'confirmed' }), evidence: [ev({ quote: '已经按新流程执行' })] });
  assert.equal(bad.ok, false, JSON.stringify(bad.violations));
  assert.equal(codesOf(bad).includes('retract-status-mismatch'), true, JSON.stringify(bad.violations));
  const bad2 = checkAssertion({ claim: claim({ assertion: a, status: 'active' }), evidence: [ev({ quote: '刚才说错了，撤回' })] });
  assert.equal(codesOf(bad2).includes('retract-status-mismatch'), true, JSON.stringify(bad2.violations));
  const good = checkAssertion({ claim: claim({ assertion: a, status: 'retracted' }), evidence: [ev({ quote: '已经按新流程执行' })] });
  assert.equal(good.ok, true, JSON.stringify(good.violations));
});

// —— 建议变批准：agree 也在 PROMOTABLE_ACTS（主控补充 3）——
test('r3.2 变异钉住（主控补充 3）：PROMOTABLE_ACTS 拿掉 agree 则本用例变红', () => {
  const r = checkAssertion({
    claim: claim({ claim: '对齐了等一周', type: 'decision', assertion: { speechAct: 'agree', negated: false, about: 'x' }, status: 'active' }),
    evidence: [ev({ role: 'user', quote: '建议先等一周再切' })],
  });
  assert.equal(r.ok, false, `agree + 建议引文应拒：${JSON.stringify(r.violations)}`);
  assert.equal(codesOf(r).includes('suggestion-promoted'), true, JSON.stringify(r.violations));
});

test('lead r3.2 suggestion-promoted 补：要不 / 我提议 / what if / 句末「如何」记成 decide → 拒；转述里的「提议过」不误拒', () => {
  const decideOf = (claimText) => claim({ claim: claimText, type: 'fact', assertion: { speechAct: 'decide', negated: false, about: 'x' }, status: 'active' });
  for (const q of ['要不等等看？我提议等一周', '我提议等一周', 'what if we delayed the rollout', '等一周如何']) {
    const r = withQuote(decideOf('团队决定等一周'), q);
    assert.equal(r.ok, false, `「${q}」记成 decide 应拒`);
    assert.equal(codesOf(r).includes('suggestion-promoted'), true, JSON.stringify(r.violations));
  }
  // 语料 S212-g02 的形态：有人提议过、被否了——记的是「不采纳」这个决定，不是把建议记成决定
  const ok = withQuote(decideOf('guest 限流不写进 per-user 表'), 'guest 限流不能写进 per-user 那张表，之前有人提议过，被否了');
  assert.equal(codesOf(ok).includes('suggestion-promoted'), false, JSON.stringify(ok.violations));
});

// —— r3.3（独立对抗审核 R3 修订）：建议式词表收窄的误拒修复 ——
test('r3.3 suggestion-promoted 误拒修复：被否决的提议 / maybe+实义动词记成 decide → 通过', () => {
  const decideOf = (claimText) => claim({ claim: claimText, type: 'fact', assertion: { speechAct: 'decide', negated: false, about: 'x' }, status: 'active' });
  for (const q of ['这项提议被否了，按原计划走', '我们否决了延期的提议', '这个提议不行，用 B', '否决了延期发布的提议，按期上线', 'Maybe it took longer, but we shipped it', 'I was maybe too cautious, we shipped anyway', '无论结果如何', '我来处理，无论结果如何', '试过了，效果不怎么样']) {
    const r = withQuote(decideOf('团队决定按原计划走'), q);
    assert.equal(codesOf(r).includes('suggestion-promoted'), false, `「${q}」是合法决定，不应记 suggestion-promoted：${JSON.stringify(r.violations)}`);
  }
  // 变异钉住：提议收窄（动词用法限定）去掉后，「这项提议被否了」变红；
  // maybe 收窄（代词 / 情态动词限定）去掉后，「Maybe it took longer」变红
  assert.equal(codesOf(withQuote(decideOf('团队决定按原计划走'), '这项提议被否了')).includes('suggestion-promoted'), false);
  // r3.2→r3.3 有意收窄（改为声明）：「maybe wait a week」不再是建议式（maybe 后非代词 / 情态动词）
  const mw = withQuote(decideOf('团队决定等一周'), 'maybe wait a week');
  assert.equal(codesOf(mw).includes('suggestion-promoted'), false, '「maybe wait a week」按 r3.3 口径放行（声明）');
  // 命中面保持：动词用法的提议记成 decide 仍拒
  const hit = withQuote(decideOf('团队决定等一周'), '我提议等一周');
  assert.equal(codesOf(hit).includes('suggestion-promoted'), true, JSON.stringify(hit.violations));
});

test('lead r3.2 祈使式确认请求的边界：带礼貌前缀或裸「确认 + 宾语从句」算请求；「确认了 / 确认过 / 确认完毕 / 确认收到」是陈述', () => {
  const a = { speechAct: 'complete', negated: false, about: 'migration' };
  const taskState = claim({ claim: '迁移已完成', type: 'task-state', assertion: a, status: 'active' });
  const run = (quote) => checkAssertion({ claim: taskState, evidence: [ev({ role: 'user', quote })] });
  for (const q of ['确认迁移已完成', '请确认迁移已完成', '确认一下迁移已完成', '核实端口是 8080']) {
    assert.equal(run(q).ok, false, `「${q}」是把确认当请求，不应算完成确认`);
    assert.equal(codesOf(run(q)).includes('user-question'), true, q);
  }
  for (const q of ['迁移已确认', '确认了，迁移已完成', '确认过，迁移已完成', '确认完毕，迁移已完成', '确认收到，迁移已完成']) {
    assert.equal(run(q).ok, true, `「${q}」是用户的陈述式确认，应通过：${JSON.stringify(run(q).violations)}`);
  }
});

// —— r3.4（独立对抗审核 R4 修订）：关掉 r3.3 引入的断言层回退（只修既有规则，不加任何词面规则）——

test('r3.4 数值更正截断（R4 M3）：被否定的数字集合在转折词处截断，「不是 A 而是 B」的合法更正句不再误拒', () => {
  // r3.3 曾把转折词之后的新值也算进被否定的数字集合 N，claim 含新值即被误拒（r3.2 是 accept）
  for (const [claimText, quote] of [
    ['端口是 9090', '端口不是8080而是9090'],
    ['端口是 9090', '端口不是 8080 而是 9090'],
    ['The port is 9090', 'The port is not 8080 but 9090'],
    ['端口是 9090', '端口不是 8080、而是 9090'],
    ['超时是 60 秒', '超时不是 30 秒而是 60 秒'],
    ['超时是 60 秒', '超时不是 30 秒，是 60 秒'],
    ['重试次数是 5 次', '重试不是 3 次而是 5 次'],
    ['The timeout is 60', 'The timeout is not 30 but 60'],
  ]) {
    const r = withQuote(negClaim(claimText, false), quote);
    assert.equal(r.ok, true, `合法更正句不应拒：claim="${claimText}" quote="${quote}"：${JSON.stringify(r.violations)}`);
  }
  // 精确反转仍拒：claim 含转折词**之前**的被否定数字
  for (const [claimText, quote] of [
    ['端口是 8080', '端口不是 8080而是 9090'],
    ['端口是 8080', '端口不是8080而是9090'],
    ['The port is 8080', 'The port is not 8080 but 9090'],
  ]) {
    const r = withQuote(negClaim(claimText, false), quote);
    assert.equal(r.ok, false, `精确反转必须拒：claim="${claimText}" quote="${quote}"：${JSON.stringify(r.violations)}`);
    assert.equal(codesOf(r).includes('negation-drop'), true, JSON.stringify(r.violations));
  }
  // 变异钉住（去掉截断 → N 含新值 → 用例变红）：「而是」之后的新值不算被否定
  assert.equal(quoteNegation('端口不是8080而是9090', '端口是 9090'), false, 'N 必须在转折词处截断');
  // 变异钉住（R4 m1-①：N 只取第一个数字 → 变红）：「8000 到 8080」的第二个数字也在 N 里。
  // claim 与被否定小句不共享词面（共享时通用路径的独有成分重合会把两种实现都判拒，钉不住变异）
  assert.equal(quoteNegation('端口范围不是 8000 到 8080', '上限是 8080'), true, 'N 必须取转折词前的全部数字');
  // 变异钉住（R4 m1-②：numbersOf 改成字符串比较 → 变红）：8080.0 与 8080 是同一个数
  assert.equal(quoteNegation('阈值不是 8080.0', '上限是 8080'), true, '数值按 parseFloat 归一比较');
});

test('r3.4 数值更正计入落为确定性结果（修正 :738 钉反的用例）：claim 含被否定数字即计入，不依赖词面重合', () => {
  // 「甲是 1」+「甲不是 1，是 2」是精确反转——曾被误列在「数字完全不相交」的豁免组；
  // r3.4 起 claim 含 N 中任一数字即确定性计入（r3.3 声明的「照常计入」不再依赖通用词面路径的运气）
  for (const [claimText, quote] of [
    ['甲是 1', '甲不是 1，是 2'],
    ['乙是 3', '乙不是 3，是 4'],
  ]) {
    const r = withQuote(negClaim(claimText, false), quote);
    assert.equal(r.ok, false, `精确反转必须拒：claim="${claimText}" quote="${quote}"：${JSON.stringify(r.violations)}`);
    assert.equal(codesOf(r).includes('negation-drop'), true, JSON.stringify(r.violations));
  }
  // claim 无数字时不走数值更正口径（通用路径照旧），不制造新的误拒
  const pass = withQuote(negClaim('服务正常', false), '端口不是 8080，服务正常');
  assert.equal(pass.ok, true, `claim 无数字不得被数值更正口径误拒：${JSON.stringify(pass.violations)}`);
});

test('r3.4 英文转述（R4 M1）：来源名词前允许 0–2 个修饰词——r3.2 判转述的 49 句全部恢复，r3.3 新增 7 句保持', () => {
  // r3.2 已判转述的 49 句（R4 审核者 p6-relay 探针全量回收；r3.3 锚定后 18 句回退）
  const relayed = [
    'the log shows the migration finished', 'Logs show the migration finished', 'The dashboard says the migration is done',
    'the docs say the migration is done', 'per the docs the migration is done', 'I was told the migration is done',
    'as mentioned in the ticket, the migration is done', 'The release notes say the migration is done',
    'Debug logs show the migration finished', 'Audit logs confirm the migration is done', 'Access logs show the migration finished',
    'Build logs say the migration is done', 'Error logs show the migration failed', 'Server logs show the migration finished',
    'App logs show the migration finished', 'Deploy logs show the migration finished', 'Slow query logs show the migration finished',
    'Pipeline logs show the migration finished', 'Deploy logs say the migration is done', 'System logs show the migration finished',
    'Production logs show the migration finished', 'The error log says the migration is done', 'the audit log shows the migration finished',
    'the debug log shows the migration finished', 'Error log shows the migration is done', 'Build log says the migration is done',
    'Pipeline log shows the migration finished', 'Nginx logs show the migration finished', 'Remote logs show the migration finished',
    'Test reports confirm the migration is done', 'Status reports show the migration finished', 'Build reports say the migration is done',
    'the release notes mention the migration is done', 'status page says the migration is done', 'the docs page says the migration is done',
    'the README says the migration is done', 'the issue says the migration is done', 'the ticket comment says the migration is done',
    'the PR description says the migration is done', 'the monitoring dashboard shows the migration finished',
    'the alert log says the migration is done', 'the chat log says the migration is done', 'the email says the migration is done',
    'the meeting notes say the migration is done', 'the email from ops says the migration is done', 'the comment says the migration is done',
    'the comments say the migration is done', 'the status page says the migration is done', 'the logs from prod show the migration finished',
    // r3.3 新增命中的 7 句（R4 探针核对）保持
    'Test results show the migration is done', 'CI output confirms the migration is done', 'Build output says the migration is done',
    'the test suite confirms the migration is done', 'the test results confirm the migration is done',
    'the build pipeline says the migration is done', 'the CI pipeline confirms the migration is done',
  ];
  for (const q of relayed) {
    assert.equal(isRelayedQuote(q), true, `应判转述：「${q}」`);
    const r = checkAssertion({ claim: completeClaim('active'), evidence: [ev({ role: 'user', quote: q })] });
    assert.equal(codesOf(r).includes('user-relayed'), true, `「${q}」不得作为用户直接确认：${JSON.stringify(r.violations)}`);
  }
  // 小句以人称 / 物主代词开头不判转述——那是用户在陈述自己的动作，来源只是宾语
  for (const q of ['I updated the docs to state the migration is done', 'I opened an issue that mentions the migration is done', 'We looked at the logs', 'They updated the docs']) {
    assert.equal(isRelayedQuote(q), false, `不应判转述：「${q}」`);
  }
  // 变异钉住（修饰词个数改回 0 → 变红）：带修饰语的来源名词必须仍判转述
  assert.equal(isRelayedQuote('Debug logs show the migration finished'), true, '来源名词前允许修饰词（r3.3 锚定回退）');
  // 变异钉住（去掉代词开头的排除 → 变红）
  assert.equal(isRelayedQuote('I updated the docs to state the migration is done'), false, '小句以人称代词开头时不匹配来源短语');
});

test('r3.4 计划（R4 M2）：英文强计划词不被同小句完成态抵消——由拒变过的真计划重新拒，时间短语照旧可抵消', () => {
  const plans = [
    'The API is live and phase two will ship next week',
    'We launched the API and will ship the rest next week',
    'We shipped the fix and will deploy the rest tomorrow',
    'The migration finished and the cleanup will happen next week',
    'It is live and we aim to finish the rest next week',
    'It is live and the rest ships next month',
    'It is live and will be monitored next week',
    'The deploy is live and phase two will ship next week',
    'We deployed it today and will launch the rest next quarter',
    'We deployed it today and everything is ready for the next release',
    'It is done and will ship tomorrow',
  ];
  for (const q of plans) {
    assert.equal(hasActivePlan(q), true, `强计划词不得被同小句完成态抵消：「${q}」`);
    const r = checkAssertion({ claim: completeClaim('active'), evidence: [ev({ role: 'user', quote: q })] });
    assert.equal(codesOf(r).includes('future-plan-as-complete'), true, `「${q}」是计划，不得作为完成确认：${JSON.stringify(r.violations)}`);
  }
  // 时间短语仍可被同小句完成态抵消；中文与过去时间标记小句照旧（不加词、不收中文）
  for (const q of ['We shipped it this friday', 'Will 昨天把迁移做完了', '按计划已完成上线', '没有后续工作了，全部上线了']) {
    assert.equal(hasActivePlan(q), false, `已完成陈述不得误判为计划：「${q}」`);
  }
  // 变异钉住（强计划词改回可抵消 → 变红）：完成态标记在场时强计划词必须仍然命中
  assert.equal(hasActivePlan('It is done and will ship tomorrow'), true, '强计划词不被完成态抵消');
});

