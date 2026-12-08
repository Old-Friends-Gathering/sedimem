// tests/unit/session-harnesses.test.js — 宿主 CLI 注册表（v1.4.4）
// HARNESSES 收拢「哪些宿主的会话转录可以进任务账本」；detectHarnessEnv 从环境判断当前宿主。
// B12（终审 R3-B1）：宿主由「最近的非包装祖先进程」决定——真实的 DSH 宿主不把 DSH_* 传给
// MCP server（dsh 的 MCP client 会清掉），所以内层 server 的 env 可能只带外层宿主的标记；
// 单命中不再直接采信 env，先看祖先链。env 只在两种情况下被采信：祖先链里完全没有宿主信息
// （envOnly），或用来给「祖先链认出的那个宿主」补会话 id。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  AMBIGUOUS_HARNESS, HARNESSES, SOURCE_KINDS, detectHarnessEnv, harnessByKind, hostAncestry,
  harnessMatchesProcess, classifyAncestorLine, sessionIdFromCallMeta,
} from '../../src/session/harnesses.js';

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

// ── B14：宿主随 tools/call 的 _meta 下发会话 id（agy 1.5.25 端到端实测）──────────────
test('B14 sessionIdFromCallMeta：按注册表 callMetaKeys 取宿主随 tools/call 下发的会话 id；只有 agy 登记；非对象 / 无键 / 空白 / 非字符串 → null', () => {
  const SID = '22222222-2222-4222-8222-222222222222';
  const KEY = 'antigravity.google/conversation_id';
  const ROOT_KEY = 'antigravity.google/root_conversation_id';
  assert.deepEqual(HARNESSES.filter((h) => Array.isArray(h.callMetaKeys)).map((h) => h.kind), ['agy'], '只有 agy 登记 _meta 键');
  assert.deepEqual(sessionIdFromCallMeta({ [KEY]: SID, progressToken: 'p' }), { kind: 'agy', sessionId: SID });
  assert.deepEqual(sessionIdFromCallMeta({ [ROOT_KEY]: SID }), { kind: 'agy', sessionId: SID }, '只有 root_conversation_id 时退而取它');
  assert.deepEqual(
    sessionIdFromCallMeta({ [ROOT_KEY]: '11111111-1111-4111-8111-111111111111', [KEY]: SID }),
    { kind: 'agy', sessionId: SID },
    '两个都有 → conversation_id 优先',
  );
  assert.equal(sessionIdFromCallMeta({ progressToken: 'p' }), null, '没有登记的键');
  assert.equal(sessionIdFromCallMeta({ [KEY]: '   ' }), null, '空白串不算');
  assert.equal(sessionIdFromCallMeta({ [KEY]: 42 }), null, '非字符串不算');
  assert.equal(sessionIdFromCallMeta({ [KEY]: '' }), null, '空串不算');
  for (const bad of [null, undefined, 'x', 42, []]) assert.equal(sessionIdFromCallMeta(bad), null);
});

// ── B12 第一节：14 行预期表（逐行注入 ancestry；链从近到远、不含自己）──────────
const CLAUDE_ENV = { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'cc-id' };
const CLAUDE_LINE = 'claude --workdir /tmp/demo-w';
const B12_TABLE = [
  ['1 单独的 Claude Code', [CLAUDE_LINE], CLAUDE_ENV, { kind: 'claude', sessionId: 'cc-id' }],
  ['2 launchd 直启 / 测试（空链 → envOnly）', [], CLAUDE_ENV, { kind: 'claude', sessionId: 'cc-id' }],
  ['3 Claude 的 Bash 里起 DSH（env 只有外层 Claude 标记；DSH client 不传 DSH_*）', ['dsh mcp serve', CLAUDE_LINE], CLAUDE_ENV, { kind: 'dsh', sessionId: null }],
  ['4 Claude 的 Bash 里起 Codex', ['codex exec --sandbox', CLAUDE_LINE], CLAUDE_ENV, { kind: 'codex', sessionId: null }],
  ['5 内层 codex / 外层 dsh', ['codex exec --sandbox', 'dsh mcp serve'], { DSH_SESSION_ID: 'dsh-outer' }, { kind: 'codex', sessionId: null }],
  ['6 内层 codex / 外层 claude+dsh（三个标记齐全）', ['codex exec --sandbox', CLAUDE_LINE, 'dsh mcp serve'], { ...CLAUDE_ENV, DSH_SESSION_ID: 'dsh-outer' }, { kind: 'codex', sessionId: null }],
  ['7 DSH 里起 Claude Code（正向嵌套，三个标记齐全）', [CLAUDE_LINE, 'dsh mcp serve'], { ...CLAUDE_ENV, DSH_SESSION_ID: 'dsh-outer' }, { kind: 'claude', sessionId: 'cc-id' }],
  ['8 内层 dsh 带 id', ['dsh mcp serve', CLAUDE_LINE], { ...CLAUDE_ENV, DSH_SESSION_ID: 'dsh-inner' }, { kind: 'dsh', sessionId: 'dsh-inner' }],
  ['9 包装 shell 的命令串里出现裸 claude——shell 是包装，不判给 claude', ['/bin/sh -c claude --version >/dev/null 2>&1; exec "$0" "$@"', 'dsh mcp serve', CLAUDE_LINE], { ...CLAUDE_ENV, DSH_SESSION_ID: 'dsh-inner' }, { kind: 'dsh', sessionId: 'dsh-inner' }],
  ['10 启动器 shell 没用 exec 的旧形态（run.sh 是 wrapper，跳过后 claude 是最近宿主）', ['/bin/sh /x/scripts/sedimem-run.sh mcp', CLAUDE_LINE], CLAUDE_ENV, { kind: 'claude', sessionId: 'cc-id' }],
  ['11 未知启动器上面还有宿主 → ambiguous', ['/usr/local/bin/my-harness serve', 'bash -lc x', CLAUDE_LINE], { ...CLAUDE_ENV, DSH_SESSION_ID: 'dsh-outer' }, { kind: AMBIGUOUS_HARNESS, sessionId: null }],
  ['12 经代理 / 聚合器启动且 env 带宿主标记 → ambiguous（声明为局限）', ['node /x/mcp-proxy', CLAUDE_LINE], CLAUDE_ENV, { kind: AMBIGUOUS_HARNESS, sessionId: null }],
  ['13 DSH 桌面版链 + env 无命中 → null（走 cwd 兜底）', ['DeepSeek Harness Helper', '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness', '/sbin/launchd'], {}, null],
  ['14 链上没有已知宿主（agy 的另一个进程名 antigravity-cli-helper 未实测）→ envOnly', ['antigravity-cli-helper chat'], { ANTIGRAVITY_CONVERSATION_ID: 'conv-1' }, { kind: 'agy', sessionId: 'conv-1' }],
];

for (const [name, chain, env, want] of B12_TABLE) {
  test(`B12 判定表 ${name}`, () => {
    assert.deepEqual(detectHarnessEnv(env, { ancestry: chain }), want);
  });
}

test('B12 判定表 9 的变体：shell 包装 + 链上宿主与 env 命中无交集 → H ∉ hits 时 sessionId=null（外层泄漏的会话 id 不得使用）', () => {
  // 最近宿主是 codex（不在 env 命中集合里）：认得出内层宿主，但它没给 env 标记
  assert.deepEqual(
    detectHarnessEnv(CLAUDE_ENV, { ancestry: ['codex exec --sandbox', CLAUDE_LINE] }),
    { kind: 'codex', sessionId: null },
  );
});

// ── 既有用例按 B12 规则调整（原 B10 / 主控收紧用例）─────────────────────────

test('detectHarnessEnv：DSH_SESSION_ID → dsh；CLAUDE_CODE_SESSION_ID → claude+sessionId', () => {
  // B12：单命中也先看祖先链——注入中性链（无宿主）→ envOnly，结果与旧单命中快路径一致
  assert.deepEqual(
    detectHarnessEnv({ DSH_SESSION_ID: 'sess-d1' }, { ancestry: NEUTRAL_ANCESTRY }),
    { kind: 'dsh', sessionId: 'sess-d1' },
  );
  assert.deepEqual(
    detectHarnessEnv({ CLAUDE_CODE_SESSION_ID: '11111111-1111-4111-8111-111111111111' }, { ancestry: NEUTRAL_ANCESTRY }),
    { kind: 'claude', sessionId: '11111111-1111-4111-8111-111111111111' },
  );
  // 两个 sessionEnv 并存、无 envMark（外层宿主 id 经 shell 继承）→ envOnly 多命中 → ambiguous-harness，
  // 不静默取注册表第一个（B7）；B12 起中性链走的是「链上无宿主 → envOnly」分支，结论不变
  assert.deepEqual(
    detectHarnessEnv({ DSH_SESSION_ID: 'sess-d', CLAUDE_CODE_SESSION_ID: 'sess-c' }, { ancestry: NEUTRAL_ANCESTRY }),
    { kind: AMBIGUOUS_HARNESS, sessionId: null },
  );
});

test('detectHarnessEnv：仅 CLAUDECODE 标记 → claude+sessionId=null；都没有 → null', () => {
  assert.deepEqual(detectHarnessEnv({ CLAUDECODE: '1' }, { ancestry: NEUTRAL_ANCESTRY }), { kind: 'claude', sessionId: null });
  // sessionEnv 命中优先于 envMark
  assert.deepEqual(
    detectHarnessEnv({ CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'sess-c' }, { ancestry: NEUTRAL_ANCESTRY }),
    { kind: 'claude', sessionId: 'sess-c' },
  );
  // 空串不算命中
  assert.deepEqual(detectHarnessEnv({ DSH_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '', CLAUDECODE: '' }), null);
  assert.equal(detectHarnessEnv({}), null);
});

test('detectHarnessEnv：ANTIGRAVITY_CONVERSATION_ID → agy+sessionId；跨宿主 sessionEnv 并存 → ambiguous', () => {
  assert.deepEqual(
    detectHarnessEnv({ ANTIGRAVITY_CONVERSATION_ID: '22222222-2222-4222-8222-222222222222' }, { ancestry: NEUTRAL_ANCESTRY }),
    { kind: 'agy', sessionId: '22222222-2222-4222-8222-222222222222' },
  );
  // 无 envMark 时两个 sessionEnv 并存 → envOnly 多命中 → ambiguous（B7：不再按注册表顺序静默取第一个）
  assert.deepEqual(
    detectHarnessEnv({ DSH_SESSION_ID: 'sess-d', ANTIGRAVITY_CONVERSATION_ID: 'conv-a' }, { ancestry: NEUTRAL_ANCESTRY }),
    { kind: AMBIGUOUS_HARNESS, sessionId: null },
  );
  assert.deepEqual(
    detectHarnessEnv({ CLAUDE_CODE_SESSION_ID: 'sess-c', ANTIGRAVITY_CONVERSATION_ID: 'conv-a' }, { ancestry: NEUTRAL_ANCESTRY }),
    { kind: AMBIGUOUS_HARNESS, sessionId: null },
  );
});

// ── B7：最内层宿主优先（B12 起收敛为：由最近的非包装祖先宿主决定，env 只补会话 id）──
test('detectHarnessEnv：envMark 命中且祖先链最近宿主就是它 → 照常返回（回归保护）', () => {
  assert.deepEqual(
    detectHarnessEnv({ CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'cc-1' }, { ancestry: [CLAUDE_LINE] }),
    { kind: 'claude', sessionId: 'cc-1' },
  );
});

test('B10→B12：env 二义（envMark + 别家 sessionEnv 并存）→ 注入祖先链消歧，正反两个嵌套方向各一例', () => {
  // 正向嵌套（外层 DSH → 内层 Claude）与反向嵌套（外层 Claude 的 Bash 里跑内层 DSH）的 env
  // 签名完全相同：{CLAUDECODE, CLAUDE_CODE_SESSION_ID, DSH_SESSION_ID}——只有祖先链能区分方向。
  const env = { DSH_SESSION_ID: 'dsh-outer', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'cc-1' };
  // 正向：链（近→远）= run.sh（wrapper，B12 起跳过）→ claude → claude
  assert.deepEqual(
    detectHarnessEnv(env, { ancestry: ['/bin/sh scripts/sedimem-run.sh mcp', 'node /usr/local/bin/claude --workspace /tmp/w'] }),
    { kind: 'claude', sessionId: 'cc-1' },
  );
  // 反向：链上最近的宿主是 dsh → dsh
  assert.deepEqual(
    detectHarnessEnv(env, { ancestry: ['/bin/sh scripts/sedimem-run.sh mcp', 'dsh mcp serve'] }),
    { kind: 'dsh', sessionId: 'dsh-outer' },
  );
  // B12 调整：旧用例 ancestry: ['sh -c dsh mcp', 'node /usr/local/bin/claude'] 期望判给 dsh——
  // 终审指出「前 6 个 token 里的裸宿主名」规则会把包装 shell 判成宿主；该规则已删除，
  // 'sh -c dsh mcp' 现在是 wrapper（跳过），链上真正的宿主是更远一层的 claude。
  assert.deepEqual(
    detectHarnessEnv(env, { ancestry: ['sh -c dsh mcp', 'node /usr/local/bin/claude'] }),
    { kind: 'claude', sessionId: 'cc-1' },
  );
});

test('B10→B12：祖先链找不到任何命中宿主（或 ancestry=[]，ps 失败形态）→ envOnly / fail-closed', () => {
  const env = { DSH_SESSION_ID: 'dsh-outer', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'cc-1' };
  // 中性链：run.sh 是 wrapper、server.js 是 other——链上没有任何宿主 → envOnly 多命中 → fail-closed
  assert.deepEqual(
    detectHarnessEnv(env, { ancestry: ['/bin/sh scripts/sedimem-run.sh mcp', 'node versions/v1.4/src/mcp/server.js'] }),
    { kind: AMBIGUOUS_HARNESS, sessionId: null },
  );
  assert.deepEqual(detectHarnessEnv(env, { ancestry: [] }), { kind: AMBIGUOUS_HARNESS, sessionId: null });
  // 跨宿主 sessionEnv 并存（无 envMark）：链上有宿主时由最近宿主决定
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

// ── B12 1.1：hostAncestry() 真实路径（终审 R3-3）：真实子进程链 + MEMO_HOST_ANCESTRY 覆盖 ──

/** 在临时目录写一个子脚本并 spawn（env 逐项给定，MEMO_HOST_ANCESTRY 按需删除）。
 *  viaSh=true 时经 `/bin/sh -c` 启动，让子进程的最近祖先是包装 shell（真实链形状）。 */
async function runNodeChild(code, { env = {}, args = [], viaSh = false } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'sedimem-b12-ancestry-'));
  const script = path.join(dir, 'child.mjs');
  const harnessPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/session/harnesses.js');
  writeFileSync(script, code.replaceAll('__HARNESS_PATH__', JSON.stringify(pathToFileURL(harnessPath).href)));
  const childEnv = { ...process.env };
  delete childEnv.MEMO_HOST_ANCESTRY; // 默认不给覆盖：真实路径用例要真的走 ps
  Object.assign(childEnv, env);
  const spawnCmd = viaSh ? '/bin/sh' : process.execPath;
  // 注意：macOS 的 sh 对「单条简单命令」会 exec 掉自己（进程树上不留 sh），
  // 所以用复合命令强制 fork，让包装 shell 真的留在祖先链上。
  const spawnRest = viaSh
    ? ['-c', 'pwd >/dev/null && "$0" "$@"', process.execPath, script, ...args]
    : [script, ...args];
  const out = await new Promise((resolve, reject) => {
    const child = spawn(spawnCmd, spawnRest, { env: childEnv, cwd: dir });
    let buf = '';
    child.stdout.on('data', (d) => { buf += d; });
    child.stderr.on('data', (d) => { buf += d; });
    child.on('error', reject);
    child.on('close', (code2) => resolve({ code: code2, out: buf }));
  });
  rmSync(dir, { recursive: true, force: true });
  return out;
}

const exeOf = (line) => {
  const t = String(line ?? '').trim().split(/\s+/);
  const base = (x) => (x.includes('/') ? x.slice(x.lastIndexOf('/') + 1) : x);
  return base(t[0] ?? '');
};

test('B12 hostAncestry 真实路径：sh -c "node child" 的链第一项是 sh、第二项是 node、到 ppid<=1 停且 <=12 层', async () => {
  const r = await runNodeChild(`
    import { spawnSync } from 'node:child_process';
    const { hostAncestry } = await import(__HARNESS_PATH__);
    const chain = hostAncestry();
    // 独立实现一遍 ppid 步进（只用 ps 的 pid/ppid 两列），拿「理论上应有的祖先数」做交叉核对
    const res = spawnSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8' });
    const byPid = new Map();
    for (const line of (res.stdout ?? '').split('\\n')) {
      const m = /^\\s*(\\d+)\\s+(\\d+)\\s*$/.exec(line);
      if (m) byPid.set(Number(m[1]), Number(m[2]));
    }
    let expected = 0;
    let pid = process.ppid;
    const seen = new Set();
    while (Number.isInteger(pid) && pid > 1 && byPid.has(pid) && !seen.has(pid) && expected < 12) {
      seen.add(pid); expected += 1; pid = byPid.get(pid);
    }
    const exe = (line) => String(line ?? '').trim().split(/\\s+/)[0].split('/').pop();
    process.stdout.write(JSON.stringify({ len: chain.length, expected, first: exe(chain[0]), second: exe(chain[1]) }) + '\\n');
  `, { viaSh: true });
  assert.equal(r.code, 0, `子进程应正常退出：${r.out}`);
  const got = JSON.parse(r.out.split('\n').find((l) => l.startsWith('{')));
  assert.equal(got.first, 'sh', `链第一项（最近祖先）应是包装 shell sh：${JSON.stringify(got)}`);
  assert.equal(got.second, 'node', '链第二项应是跑测试的 node');
  assert.equal(got.len, got.expected, '链长与独立 ppid 步进一致（不含自己、到 ppid<=1 停）');
  assert.ok(got.len >= 2, '至少 sh + node 两层');
  assert.ok(got.len <= 12, '最多 12 层');
});

test('B12 hostAncestry：MEMO_HOST_ANCESTRY 合法 JSON → 原样返回且不调用 ps（PATH 里只有会失败的假 ps）', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sedimem-b12-fakeps-'));
  // 假 ps：被调用就写标记文件并 exit 1——若实现真调了 ps，标记文件会出现且结果不是覆盖值
  const fakeBin = path.join(dir, 'bin');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(fakeBin, { recursive: true });
  const marker = path.join(dir, 'ps-was-called');
  writeFileSync(path.join(fakeBin, 'ps'), `#!/bin/sh\ntouch "${marker}"\nexit 1\n`, { mode: 0o755 });
  try {
    const r = await runNodeChild(`
      const { hostAncestry } = await import(__HARNESS_PATH__);
      process.stdout.write(JSON.stringify({ chain: hostAncestry() }) + '\\n');
    `, {
      env: {
        MEMO_HOST_ANCESTRY: '["dsh","claude"]',
        PATH: fakeBin, // 只有假 ps：真调 ps 必然留下标记且拿不到真实链
      },
    });
    assert.equal(r.code, 0, r.out);
    const got = JSON.parse(r.out.split('\n').find((l) => l.startsWith('{')));
    assert.deepEqual(got.chain, ['dsh', 'claude'], '按覆盖值原样返回');
    assert.equal(await import('node:fs').then((fs) => fs.existsSync(marker)), false, '不得调用 ps');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('B12 hostAncestry：MEMO_HOST_ANCESTRY 不是合法 JSON → []（且不写缓存、不抛错）', async () => {
  const r = await runNodeChild(`
    const { hostAncestry } = await import(__HARNESS_PATH__);
    const a1 = hostAncestry();
    const a2 = hostAncestry();
    process.stdout.write(JSON.stringify({ a1, a2 }) + '\\n');
  `, { env: { MEMO_HOST_ANCESTRY: 'not-json{' } });
  assert.equal(r.code, 0, r.out);
  const got = JSON.parse(r.out.split('\n').find((l) => l.startsWith('{')));
  assert.deepEqual(got.a1, []);
  assert.deepEqual(got.a2, []);
});

test('B12 hostAncestry：ps 失败不写缓存（换回真 PATH 再调要用 ps 重试并拿到链）', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sedimem-b12-retry-'));
  const { mkdirSync } = await import('node:fs');
  const fakeBin = path.join(dir, 'bin');
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(path.join(fakeBin, 'ps'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  try {
    const r = await runNodeChild(`
      const { hostAncestry } = await import(__HARNESS_PATH__);
      const a1 = hostAncestry(); // PATH=假 ps → 失败 → []，且不得缓存这次失败
      process.env.PATH = __REAL_PATH__;
      const a2 = hostAncestry(); // 恢复真 PATH → 必须重新走 ps 并拿到祖先链
      const exe = (line) => String(line ?? '').trim().split(/\\s+/)[0].split('/').pop();
      process.stdout.write(JSON.stringify({ a1len: a1.length, a2len: a2.length, a2first: exe(a2[0]) }) + '\\n');
    `.replaceAll('__REAL_PATH__', JSON.stringify(process.env.PATH ?? '')), { env: { PATH: fakeBin }, viaSh: true });
    assert.equal(r.code, 0, r.out);
    const got = JSON.parse(r.out.split('\n').find((l) => l.startsWith('{')));
    assert.equal(got.a1len, 0, '假 ps 下拿不到链');
    assert.ok(got.a2len >= 1, `失败不得写缓存（重试应拿到链）：${JSON.stringify(got)}`);
    assert.equal(got.a2first, 'sh', `重试后的链第一项是 sh（mutation「失败也写缓存」在此变红）：${JSON.stringify(got)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── B12 1.2：祖先链三分类 ──────────────────────────────────────────

test('B12 classifyAncestorLine：shell/包装进程一律是 wrapper——即使命令串里出现宿主名', () => {
  for (const line of [
    'sh -c x', 'bash -lc y', 'zsh -c z', 'dash -c w', '/bin/sh scripts/sedimem-run.sh mcp',
    'env NODE_ENV=1 claude', 'exec claude --resume', 'command claude', 'sudo dsh serve',
    'nohup codex exec', 'open -a DeepSeek',
    // shell 即使命令串含宿主名也是 wrapper（终审：它是将要启动宿主的 shell，不是宿主本身）
    'sh -c "claude --version >/dev/null 2>&1; exec $0 $@"',
    'sh -c dsh mcp',
  ]) {
    assert.equal(classifyAncestorLine(line), 'wrapper', line);
  }
});

test('B12 classifyAncestorLine：宿主按可执行名认定（首 token basename；node 取第二个 token）+ DSH 桌面 App 路径', () => {
  for (const line of [
    'claude', 'claude --resume', '/usr/local/bin/claude', 'node /usr/local/bin/claude --workdir /x',
    'dsh mcp serve', '/opt/dsh/bin/dsh', 'codex exec', 'agy chat', 'antigravity',
    '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
    'DeepSeek Harness Helper (helper)',
  ]) {
    assert.equal(classifyAncestorLine(line), 'host', line);
  }
});

test('B12 classifyAncestorLine：其余是 other（node --test / mcp-proxy / 名字带前后缀的程序等）', () => {
  for (const line of [
    'node --test tests/unit/x.test.js', 'node /x/mcp-proxy', 'node versions/v1.4/src/mcp/server.js',
    '/usr/local/bin/my-harness serve', 'claudecode-helper', 'my-dsh-wrapper', 'launchd', '/sbin/launchd',
    'antigravity-cli-helper chat',
  ]) {
    assert.equal(classifyAncestorLine(line), 'other', line);
  }
  assert.equal(classifyAncestorLine(''), 'other');
  assert.equal(classifyAncestorLine(null), 'other');
});

test('B12 harnessMatchesProcess：对 shell 行返回 false（wrapper 不再按裸宿主名判成宿主）', () => {
  const re = (k) => (line) => harnessMatchesProcess(harnessByKind(k), line);
  // 终审指出「前 6 个 token 里的裸宿主名」规则会把包装 shell 判成宿主——已删除：
  assert.equal(re('dsh')('sh -c dsh mcp'), false, 'sh -c dsh mcp 是将要启动 dsh 的 shell，不是宿主');
  assert.equal(re('claude')('/bin/sh -c claude --version; exec "$0" "$@"'), false);
  assert.equal(re('claude')('/bin/bash -c "cd /x && claude --resume"'), false);
  // 非 shell 行为保持
  for (const line of ['dsh mcp serve', '/usr/local/bin/dsh serve', 'DeepSeek Harness daemon']) {
    assert.equal(re('dsh')(line), true, `dsh 应命中：${line}`);
  }
  assert.equal(re('dsh')('/bin/sh scripts/sedimem-run.sh mcp'), false, 'launcher 不得算 dsh');
  assert.equal(re('dsh')('node versions/v1.4/src/mcp/server.js'), false);
  for (const line of ['claude', 'node /usr/local/bin/claude', 'claude --version']) {
    assert.equal(re('claude')(line), true, `claude 应命中：${line}`);
  }
  assert.equal(re('claude')('node --test tests/unit/session-harnesses.test.js'), false);
  for (const line of ['codex exec --sandbox', '/opt/codex/bin/codex']) assert.equal(re('codex')(line), true, `codex 应命中：${line}`);
  for (const line of ['agy chat', 'antigravity', '/opt/antigravity-cli/agy serve']) assert.equal(re('agy')(line), true, `agy 应命中：${line}`);
  assert.equal(re('agy')('node versions/v1.4/src/mcp/server.js'), false);
});

test('detectHarnessEnv：只有 envMark 没有会话 id → {kind, sessionId: null}', () => {
  assert.deepEqual(detectHarnessEnv({ CLAUDECODE: '1' }, { ancestry: NEUTRAL_ANCESTRY }), { kind: 'claude', sessionId: null });
});

test('detectHarnessEnv：两个宿主的 sessionEnv 并存、无 envMark → 中性祖先链下 ambiguous-harness', () => {
  assert.deepEqual(
    detectHarnessEnv({ DSH_SESSION_ID: 'dsh-1', ANTIGRAVITY_CONVERSATION_ID: 'agy-1' }, { ancestry: NEUTRAL_ANCESTRY }),
    { kind: AMBIGUOUS_HARNESS, sessionId: null },
  );
});

test('detectHarnessEnv：单一 sessionEnv 正常返回（回归保护）', () => {
  assert.deepEqual(detectHarnessEnv({ DSH_SESSION_ID: 'dsh-1' }, { ancestry: NEUTRAL_ANCESTRY }), { kind: 'dsh', sessionId: 'dsh-1' });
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
  // 名字只是前缀 / 后缀的别的程序不算（链上无宿主 → envOnly 多命中 → ambiguous）
  assert.equal(detectHarnessEnv(env, { ancestry: ['claudecode-helper', 'my-dsh-wrapper'] }).kind, 'ambiguous-harness');
});

test('lead env 值为空白串或 0 / false 时视为未设置', () => {
  assert.equal(detectHarnessEnv({ DSH_SESSION_ID: '   ' }), null);
  assert.equal(detectHarnessEnv({ CLAUDE_CODE_SESSION_ID: ' ' }), null);
  assert.equal(detectHarnessEnv({ CLAUDECODE: '0', DSH_SESSION_ID: 'dsh-1' }, { ancestry: NEUTRAL_ANCESTRY }).kind, 'dsh');
  assert.equal(detectHarnessEnv({ CLAUDECODE: 'false' }), null);
  assert.equal(detectHarnessEnv({ DSH_SESSION_ID: '  dsh-1  ' }, { ancestry: NEUTRAL_ANCESTRY }).sessionId, 'dsh-1');
});
