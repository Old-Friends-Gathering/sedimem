// I42 无 provider 时 no-provider 且写入路径完全不受影响（fail-open）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createMemoryService } from '../../src/api/service.js';

test('I42 未配置 provider：写入成功、派生降级 no-provider、不抛', async () => {
  const memoHome = await fs.mkdtemp(path.join(os.tmpdir(), 'i42-'));
  // 密闭性：本用例验证「未配置 provider」。环境里若带 MEMO_LLM_*、或默认 policy 配了真实 provider
  // 且本机存在 ~/.config/sedimem/llm-key，就会发起真实 LLM 调用（花钱且结果随网络抖动）。
  // node --test 每个文件独立进程，这里改 HOME 不影响其它用例。
  process.env.HOME = memoHome;
  for (const k of Object.keys(process.env)) if (k.startsWith('MEMO_LLM_')) delete process.env[k];
  const svc = await createMemoryService({ memoHome, scope: 'repo:i42' });
  const outcome = await svc.write({ text: '默认配置下写记忆不应依赖任何 LLM', kind: 'fact', source: { agent: 'test' } });
  assert.equal(outcome.action, 'created');

  const drained = await svc.drainDerive({ limit: 5 });
  assert.equal(drained.claimed, 1);
  assert.equal(drained.ok, 0, 'no-provider 不算成功');

  const derived = await svc.derivedFor(outcome.record.id, outcome.record.validFrom);
  assert.equal(derived.deriveStatus, 'no-provider');
  assert.ok(typeof derived.title === 'string' && derived.title.length > 0, '兜底 title 必须存在');
  assert.equal(outcome.record.kind, 'fact', '派生不得改真相字段');
  // 契约 87（docs/02）：仓库默认 provider=none、egress=local-only——默认不出站。
  // #239 曾把这两项默认值改成 openai-compatible / allowed 而文档未同步；在此钉住，防止再被悄悄翻掉。
  const { defaultPolicy } = await import('../../src/config/policy.js');
  assert.equal(defaultPolicy.llm.provider, 'none', '仓库默认 policy.llm.provider 必须是 none');
  assert.equal(defaultPolicy.llm.egress, 'local-only', '仓库默认 policy.llm.egress 必须是 local-only');
  await svc.close();
});
