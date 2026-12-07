// tests/unit/session-harnesses.test.js — 宿主 CLI 注册表（v1.4.4）
// HARNESSES 收拢「哪些宿主的会话转录可以进任务账本」；detectHarnessEnv 从环境判断当前宿主。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { HARNESSES, SOURCE_KINDS, detectHarnessEnv, harnessByKind } from '../../src/session/harnesses.js';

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
  // HARNESSES 顺序：DSH_SESSION_ID 优先于 CLAUDE_CODE_SESSION_ID
  assert.deepEqual(
    detectHarnessEnv({ DSH_SESSION_ID: 'sess-d', CLAUDE_CODE_SESSION_ID: 'sess-c' }),
    { kind: 'dsh', sessionId: 'sess-d' },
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

test('detectHarnessEnv：ANTIGRAVITY_CONVERSATION_ID → agy+sessionId；DSH 仍优先于 agy', () => {
  assert.deepEqual(
    detectHarnessEnv({ ANTIGRAVITY_CONVERSATION_ID: '22222222-2222-4222-8222-222222222222' }),
    { kind: 'agy', sessionId: '22222222-2222-4222-8222-222222222222' },
  );
  // 注册表顺序：DSH → Codex（无 sessionEnv）→ Claude → Antigravity
  assert.deepEqual(
    detectHarnessEnv({ DSH_SESSION_ID: 'sess-d', ANTIGRAVITY_CONVERSATION_ID: 'conv-a' }),
    { kind: 'dsh', sessionId: 'sess-d' },
  );
  assert.deepEqual(
    detectHarnessEnv({ CLAUDE_CODE_SESSION_ID: 'sess-c', ANTIGRAVITY_CONVERSATION_ID: 'conv-a' }),
    { kind: 'claude', sessionId: 'sess-c' },
  );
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
