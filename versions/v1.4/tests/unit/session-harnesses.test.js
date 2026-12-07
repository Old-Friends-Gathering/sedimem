// tests/unit/session-harnesses.test.js — 宿主 CLI 注册表（v1.4.4）
// HARNESSES 收拢「哪些宿主的会话转录可以进任务账本」；detectHarnessEnv 从环境判断当前宿主。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AMBIGUOUS_HARNESS, HARNESSES, SOURCE_KINDS, detectHarnessEnv, harnessByKind, hostAncestry, harnessMatchesProcess } from '../../src/session/harnesses.js';

test('AMBIGUOUS_HARNESS：导出常量ambiguous-harness（歧义时 detectHarnessEnv 的 kind 值）', () => {
  assert.equal(AMBIGUOUS_HARNESS, 'ambiguous-harness');
});

/** 中性祖先链（server 子进程的真实形态：run.sh + server，不含任何宿主名）——二义用例注入它保证与运行环境无关。 */
const NEUTRAL_ANCESTRY = ['/bin/sh scripts/sedimem-run.sh mcp', 'node versions/v1.4/src/mcp/server.js'];

test('SOURCE_KINDS：含 dsh/codex/claude/agy 共 4 项且无重复；HARNESSES 冻结', () => {
  assert.deepEqual([...SOURCE_KINDS], ['dsh', 'codex', 'claude', 'agy']);
  assert.equal(new Set(SOURCE_KINDS).size, SOURCE_KINDS.length, 'kind 不得重复');
  assert.equal(Object.isFrozen(HARNESSES), true);
  assert.equal(Object.isFrozen(SOURCE_KINDS), true);
  // 每个注册项都有 kind/label/sessionEnv/root（root 是取转录根的函数）
  for (const h of HARNESSES) {
    assert.equal(typeof h.kind, 'string');
    assert.equal(typeof h.label, 'string');
    assert.ok(Array.isArray(h.sessionEnv));
    assert.equal(typeof h.root, 'function');
  }
});

test('detectHarnessEnv：DSH_SESSION_ID → dsh；CLAUDE_CODE_SESSION_ID → claude+sessionId', () => {
  assert.deepEqual(detectHarnessEnv({ DSH_SESSION_ID: 'sess-d1' }), { kind: 'dsh', sessionId: 'sess-d1' });
  assert.deepEqual(
    detectHarnessEnv({ CLAUDE_CODE_SESSION_ID: '11111111-1111-4111-8111-111111111111' }),
    { kind: 'claude', sessionId: '11111111-1111-4111-8111-111111111111' },
  );
  // 两个 sessionEnv 并存、无 envMark（外层宿主 id 经 shell 继承）→ 二义走祖先消歧（B10）；
  // 中性祖先链消不了歧 → ambiguous-harness，不静默取注册表第一个
  assert.deepEqual(
    detectHarnessEnv({ DSH_SESSION_ID: 'sess-d', CLAUDE_CODE_SESSION_ID: 'sess-c' }, { ancestry: NEUTRAL_ANCESTRY }),
    { kind: AMBIGUOUS_HARNESS, sessionId: null },
  );
});

test('detectHarnessEnv：仅 CLAUDECODE 标记 → claude+sessionId=null；都没有 → null', () => {
  assert.deepEqual(detectHarnessEnv({ CLAUDECODE: '1' }), { kind: 'claude', sessionId: null });
  // sessionEnv 命中优先于 envMark
  assert.deepEqual(
    detectHarnessEnv({ CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'sess-c' }),
    { kind: 'claude', sessionId: 'sess-c' },
  );
  // 空串不算命中
  assert.deepEqual(detectHarnessEnv({ DSH_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '', CLAUDECODE: '' }), null);
  assert.equal(detectHarnessEnv({}), null);
});

test('detectHarnessEnv：ANTIGRAVITY_CONVERSATION_ID → agy+sessionId；跨宿主 sessionEnv 并存 → ambiguous', () => {
  assert.deepEqual(
    detectHarnessEnv({ ANTIGRAVITY_CONVERSATION_ID: '22222222-2222-4222-8222-222222222222' }),
    { kind: 'agy', sessionId: '22222222-2222-4222-8222-222222222222' },
  );
  // 无 envMark 时两个 sessionEnv 并存 → 二义走祖先消歧（B10）；中性祖先链消不了 → ambiguous
  //（B7：不再按注册表顺序静默取第一个）
  assert.deepEqual(
    detectHarnessEnv({ DSH_SESSION_ID: 'sess-d', ANTIGRAVITY_CONVERSATION_ID: 'conv-a' }, { ancestry: NEUTRAL_ANCESTRY }),
    { kind: AMBIGUOUS_HARNESS, sessionId: null },
  );
  assert.deepEqual(
    detectHarnessEnv({ CLAUDE_CODE_SESSION_ID: 'sess-c', ANTIGRAVITY_CONVERSATION_ID: 'conv-a' }, { ancestry: NEUTRAL_ANCESTRY }),
    { kind: AMBIGUOUS_HARNESS, sessionId: null },
  );
});

// ── B7：最内层宿主优先（B10 起收敛为：env 二义 → 祖先链消歧，消不了 fail-closed）──
test('detectHarnessEnv：envMark 命中且无其它宿主 env → 照常返回（回归保护）', () => {
  assert.deepEqual(
    detectHarnessEnv({ CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'cc-1' }),
    { kind: 'claude', sessionId: 'cc-1' },
  );
});

test('B10：env 二义（envMark + 别家 sessionEnv 并存）→ 注入祖先链消歧，正反两个嵌套方向各一例', () => {
  // 正向嵌套（外层 DSH → 内层 Claude）与反向嵌套（外层 Claude 的 Bash 里跑内层 DSH）的 env
  // 签名完全相同：{CLAUDECODE, CLAUDE_CODE_SESSION_ID, DSH_SESSION_ID}——B7 的「envMark 宿主
  // 视为最内层」在反向嵌套下判反，只有祖先链能区分方向。
  const env = { DSH_SESSION_ID: 'dsh-outer', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'cc-1' };
  // 正向：祖先链最近的宿主命令行含 claude → claude（sessionId 取它的 sessionEnv）
  assert.deepEqual(
    detectHarnessEnv(env, { ancestry: ['/bin/sh scripts/sedimem-run.sh mcp', 'node /usr/local/bin/claude --workspace /tmp/w'] }),
    { kind: 'claude', sessionId: 'cc-1' },
  );
  // 反向：祖先链最近的宿主命令行含 dsh → dsh
  assert.deepEqual(
    detectHarnessEnv(env, { ancestry: ['/bin/sh scripts/sedimem-run.sh mcp', 'dsh mcp serve'] }),
    { kind: 'dsh', sessionId: 'dsh-outer' },
  );
  // 祖先链更深处的宿主不算（最近者胜）：链里先出现 dsh，即便更远处还有 claude
  assert.deepEqual(
    detectHarnessEnv(env, { ancestry: ['sh -c dsh mcp', 'node /usr/local/bin/claude'] }),
    { kind: 'dsh', sessionId: 'dsh-outer' },
  );
});

test('B10：env 二义 + 祖先链找不到任何命中宿主（或 ancestry=[]，ps 失败形态）→ ambiguous-harness fail-closed', () => {
  const env = { DSH_SESSION_ID: 'dsh-outer', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'cc-1' };
  // run.sh 与 server 的命令行不含宿主名（真实 server 子进程的祖先链就是这种形态）→ 消不了歧
  assert.deepEqual(
    detectHarnessEnv(env, { ancestry: ['/bin/sh scripts/sedimem-run.sh mcp', 'node versions/v1.4/src/mcp/server.js'] }),
    { kind: AMBIGUOUS_HARNESS, sessionId: null },
  );
  assert.deepEqual(detectHarnessEnv(env, { ancestry: [] }), { kind: AMBIGUOUS_HARNESS, sessionId: null });
  // 跨宿主 sessionEnv 并存（无 envMark）同样走祖先消歧
  assert.deepEqual(
    detectHarnessEnv({ DSH_SESSION_ID: 'd1', ANTIGRAVITY_CONVERSATION_ID: 'a1' }, { ancestry: ['antigravity chat'] }),
    { kind: 'agy', sessionId: 'a1' },
  );
  assert.deepEqual(
    detectHarnessEnv({ DSH_SESSION_ID: 'd1', ANTIGRAVITY_CONVERSATION_ID: 'a1' }, { ancestry: [] }),
    { kind: AMBIGUOUS_HARNESS, sessionId: null },
  );
});

test('B10：hostAncestry 返回从近到远的命令行字符串数组；自己的启动命令行不含宿主 token（防正则过宽）', () => {
  const chain = hostAncestry();
  assert.equal(Array.isArray(chain), true, 'hostAncestry 返回数组');
  for (const line of chain) {
    assert.equal(typeof line, 'string', '每项是命令行字符串');
  }
  // 本项目的启动命令行（测试进程 argv 与 launcher 脚本）不含 dsh/claude/codex/agy token——
  // 自己的祖先链因此不会把 env 二义判给任何一个宿主。注意：从某个宿主内部跑测试时，真实祖先链
  // 合法地含该宿主名，所以这里只断言「我们自己写出的命令行」，不断言整条活链。
  const ourArgv = process.argv.join(' ');
  for (const k of SOURCE_KINDS) {
    assert.equal(harnessMatchesProcess(harnessByKind(k), ourArgv), false, `argv 不得命中 ${k}：${ourArgv}`);
  }
  const runSh = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../scripts/sedimem-run.sh'), 'utf8');
  for (const k of SOURCE_KINDS) {
    assert.equal(harnessMatchesProcess(harnessByKind(k), runSh), false, `sedimem-run.sh 不得命中 ${k}`);
  }
});

test('B10：harnessMatchesProcess 命中各宿主的真实命令行形态，不命中普通命令行', () => {
  const re = (k) => (line) => harnessMatchesProcess(harnessByKind(k), line);
  for (const k of SOURCE_KINDS) assert.ok(Array.isArray(harnessByKind(k).exeNames) && harnessByKind(k).exeNames.length > 0, `${k} 注册项带 exeNames`);
  // dsh：独立的 dsh token 或 DeepSeek Harness
  for (const line of ['dsh mcp serve', '/usr/local/bin/dsh serve', 'sh -c dsh mcp', 'DeepSeek Harness daemon']) {
    assert.equal(re('dsh')(line), true, `dsh 应命中：${line}`);
  }
  assert.equal(re('dsh')('/bin/sh scripts/sedimem-run.sh mcp'), false, 'launcher 不得算 dsh');
  assert.equal(re('dsh')('node versions/v1.4/src/mcp/server.js'), false);
  // claude / codex / agy(antigravity)
  for (const line of ['claude', 'node /usr/local/bin/claude', 'claude --version']) {
    assert.equal(re('claude')(line), true, `claude 应命中：${line}`);
  }
  assert.equal(re('claude')('node --test tests/unit/session-harnesses.test.js'), false);
  for (const line of ['codex exec --sandbox', '/opt/codex/bin/codex']) assert.equal(re('codex')(line), true, `codex 应命中：${line}`);
  for (const line of ['agy chat', 'antigravity', '/opt/antigravity-cli/agy serve']) assert.equal(re('agy')(line), true, `agy 应命中：${line}`);
  assert.equal(re('agy')('node versions/v1.4/src/mcp/server.js'), false);
});

test('detectHarnessEnv：只有 envMark 没有会话 id → {kind, sessionId: null}', () => {
  assert.deepEqual(detectHarnessEnv({ CLAUDECODE: '1' }), { kind: 'claude', sessionId: null });
});

test('detectHarnessEnv：两个宿主的 sessionEnv 并存、无 envMark → 中性祖先链下 ambiguous-harness', () => {
  assert.deepEqual(
    detectHarnessEnv({ DSH_SESSION_ID: 'dsh-1', ANTIGRAVITY_CONVERSATION_ID: 'agy-1' }, { ancestry: NEUTRAL_ANCESTRY }),
    { kind: AMBIGUOUS_HARNESS, sessionId: null },
  );
});

test('detectHarnessEnv：单一 sessionEnv 正常返回（回归保护）', () => {
  assert.deepEqual(detectHarnessEnv({ DSH_SESSION_ID: 'dsh-1' }), { kind: 'dsh', sessionId: 'dsh-1' });
});

test('detectHarnessEnv：空串 sessionEnv 不算命中 → null', () => {
  assert.equal(detectHarnessEnv({ CLAUDE_CODE_SESSION_ID: '' }), null);
});

test('harnessByKind：claude 命中注册项（root 指向 ~/.claude/projects）；未知 kind → null', () => {
  const h = harnessByKind('claude');
  assert.equal(h.kind, 'claude');
  assert.equal(h.label, 'Claude Code');
  assert.deepEqual(h.sessionEnv, ['CLAUDE_CODE_SESSION_ID']);
  assert.equal(h.envMark, 'CLAUDECODE');
  assert.ok(String(h.root()).endsWith(path.join('.claude', 'projects')), `root 应指向 ~/.claude/projects：${h.root()}`);
  assert.equal(harnessByKind('nope'), null);
  assert.equal(harnessByKind(undefined), null);
});

test('harnessByKind：agy 命中注册项（root 指向 antigravity-cli/conversations，format 固定）', () => {
  const h = harnessByKind('agy');
  assert.equal(h.kind, 'agy');
  assert.equal(h.label, 'Antigravity CLI');
  assert.deepEqual(h.sessionEnv, ['ANTIGRAVITY_CONVERSATION_ID']);
  assert.equal(h.format, 'agy-steps-sqlite+protobuf@1.5');
  assert.ok(
    String(h.root()).endsWith(path.join('.gemini', 'antigravity-cli', 'conversations')),
    `root 应指向 antigravity-cli/conversations：${h.root()}`,
  );
});

// —— 主控收紧（B10 验收）：祖先进程只按可执行名匹配；空白串 / 0 的 env 值视为未设置 ——

test('lead 祖先消歧只看可执行名：命令行里的路径片段（.claude/shell-snapshots）不算宿主', () => {
  const env = { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'cc-outer', DSH_SESSION_ID: 'dsh-inner' };
  // 包装 shell 的命令行里带 .claude 快照路径——不是宿主进程，不得把二义判给 Claude
  const wrap = '/bin/zsh -c source "$HOME/.claude/shell-snapshots/snapshot-zsh-123.sh" && eval x';
  assert.equal(detectHarnessEnv(env, { ancestry: [wrap] }).kind, 'ambiguous-harness');
  // 可执行名是宿主：命中
  assert.equal(detectHarnessEnv(env, { ancestry: ['claude --resume'] }).kind, 'claude');
  assert.equal(detectHarnessEnv(env, { ancestry: ['/usr/local/bin/claude'] }).kind, 'claude');
  assert.equal(detectHarnessEnv(env, { ancestry: ['node /usr/local/bin/claude'] }).kind, 'claude');
  assert.equal(detectHarnessEnv(env, { ancestry: ['/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'] }).kind, 'dsh');
  assert.equal(detectHarnessEnv(env, { ancestry: ['dsh'] }).kind, 'dsh');
  // 名字只是前缀 / 后缀的别的程序不算
  assert.equal(detectHarnessEnv(env, { ancestry: ['claudecode-helper', 'my-dsh-wrapper'] }).kind, 'ambiguous-harness');
});

test('lead env 值为空白串或 0 / false 时视为未设置', () => {
  assert.equal(detectHarnessEnv({ DSH_SESSION_ID: '   ' }), null);
  assert.equal(detectHarnessEnv({ CLAUDE_CODE_SESSION_ID: ' ' }), null);
  assert.equal(detectHarnessEnv({ CLAUDECODE: '0', DSH_SESSION_ID: 'dsh-1' }).kind, 'dsh');
  assert.equal(detectHarnessEnv({ CLAUDECODE: 'false' }), null);
  assert.equal(detectHarnessEnv({ DSH_SESSION_ID: '  dsh-1  ' }).sessionId, 'dsh-1');
});
