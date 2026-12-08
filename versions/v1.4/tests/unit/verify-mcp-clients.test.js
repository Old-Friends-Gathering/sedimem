// tests/unit/verify-mcp-clients.test.js — 接入自检脚本与注册脚本的带桩实跑（v1.4.4 B6/B11）
//
// 在临时目录搭一个隔离的小仓库（wrapper/repo/configs + wrapper/scripts/sedimem-run.sh +
// versions/CURRENT + 最小 server.js 桩），clients.json 由测试生成；用 spawnSync('/bin/bash', …)
// 以隔离的 HOME / TMPDIR / PATH 跑：
//   - versions/v1.4/configs/verify-mcp-clients.sh（协议自检（含缺核心工具 FAIL）、--strict 语义、
//     clients.json 损坏、stderr 临时文件失败、临时 MEMO_HOME 清理、HOME 未设置、dsh 探测
//     （dirs/macApp）、configGlobs 独立名字与行尾注释判定等场景）
//   - versions/v1.4/configs/claude-mcp.sh 与 agy-mcp.sh（claude / agy 是记录参数的桩；
//     含未知参数与多余参数 fail-closed、--remove 不依赖 node、bash 3.2 UTF-8 全角标点）
// 不读写真实的 ~/.memo，不调用真实的 claude / agy / codex。

import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..', '..', '..');

/** /bin/bash 是否 macOS 自带的 3.2（全角标点坑只发生在 3.2；不是 3.2 就显式跳过并写明原因）。 */
const bash32Probe = spawnSync('/bin/bash', ['--version'], { encoding: 'utf8' });
const skipBash32Reason = /version 3\.2\./.test(bash32Probe.stdout ?? '')
  ? false
  : `本机 /bin/bash 不是 3.2（${String(bash32Probe.stdout ?? bash32Probe.error ?? '').split('\n')[0] || '无法探测'}），bash 3.2 全角标点坑复现不了，用例跳过`;

/** 最小 MCP server 桩：initialize 与 tools/list 各回一行固定 JSON（tools/list 含四个核心工具）。 */
const SERVER_STUB = `#!/usr/bin/env node
const readline = require('node:readline');
const tools = ['memory_write', 'memory_search', 'memory_brief', 'memory_session_checkpoint',
  'memory_session_start', 'memory_session_checkpoint', 'memory_session_status', 'memory_session_close',
  'memory_session_brief', 'memory_segments'];
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'stub', version: '0' } } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: tools.map((name) => ({ name })) } }) + '\\n');
  }
});
`;

/** claude / agy 桩：把收到的参数逐行写进 $STUB_LOG，exit 0。 */
const REGISTRAR_STUB = `#!/bin/sh
printf '%s\\n' "$@" >> "$STUB_LOG"
exit 0
`;

/** 缺核心工具的 server 桩（B13）：tools/list 里少了 memory_brief——协议自检必须 FAIL。 */
const SERVER_STUB_MISSING_TOOL = SERVER_STUB.replace(
  "const tools = ['memory_write', 'memory_search', 'memory_brief', 'memory_session_checkpoint',",
  "const tools = ['memory_write', 'memory_search', 'memory_session_checkpoint',",
);

function writeExecutable(file, body) {
  fs.writeFileSync(file, body, { mode: 0o755 });
}

/**
 * 搭隔离小仓库，完整镜像真实仓库层级（sandbox S 即「仓库根」）：
 *   S/scripts/sedimem-run.sh、S/versions/CURRENT、S/versions/v1.4/configs/*.sh、
 *   S/versions/v1.4/src/mcp/server.js（桩）、S/versions/v1.4/configs/clients.json（测试生成）。
 * 这样 configs 脚本里的 $ROOT/../../scripts 与 SERVER 相对路径在沙箱内自洽。
 * 同时建 fakeHome / fakeTmp / stubDir（桩二进制目录）。
 */
function makeFixture({ clients }) {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-cli-fx-XXXXXX'));
  const vDir = path.join(top, 'versions', 'v1.4');
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-cli-home-XXXXXX'));
  const fakeTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-cli-tmp-XXXXXX'));
  const stubDir = path.join(top, 'stubs');
  fs.mkdirSync(stubDir, { recursive: true });
  fs.mkdirSync(path.join(top, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(vDir, 'configs'), { recursive: true });
  fs.mkdirSync(path.join(vDir, 'src', 'mcp'), { recursive: true });
  fs.copyFileSync(path.join(repoRoot, 'scripts', 'sedimem-run.sh'), path.join(top, 'scripts', 'sedimem-run.sh'));
  fs.copyFileSync(path.join(repoRoot, 'versions', 'CURRENT'), path.join(top, 'versions', 'CURRENT'));
  for (const f of ['verify-mcp-clients.sh', 'claude-mcp.sh', 'agy-mcp.sh']) {
    fs.copyFileSync(path.join(repoRoot, 'versions', 'v1.4', 'configs', f), path.join(vDir, 'configs', f));
  }
  fs.writeFileSync(path.join(vDir, 'src', 'mcp', 'server.js'), SERVER_STUB);
  fs.writeFileSync(
    path.join(vDir, 'configs', 'clients.json'),
    JSON.stringify({ version: 2, _comment: ['test fixture'], server: {}, clients }),
  );
  const stubLog = path.join(top, 'stub.log');
  writeExecutable(path.join(stubDir, 'claude'), REGISTRAR_STUB);
  writeExecutable(path.join(stubDir, 'agy'), REGISTRAR_STUB);
  return { top, vDir, fakeHome, fakeTmp, stubDir, stubLog };
}

function cleanupFixture(fx) {
  for (const dir of [fx.top, fx.fakeHome, fx.fakeTmp]) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function baseEnv(fx, extra = {}) {
  return {
    PATH: `${fx.stubDir}:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: fx.fakeHome,
    TMPDIR: fx.fakeTmp,
    NODE: process.execPath,
    MEMO_NODE: process.execPath,
    STUB_LOG: fx.stubLog,
    ...extra,
  };
}

function runVerify(fx, args = [], extraEnv = {}) {
  return spawnSync('/bin/bash', [path.join(fx.vDir, 'configs', 'verify-mcp-clients.sh'), ...args], {
    encoding: 'utf8',
    timeout: 60_000,
    env: baseEnv(fx, extraEnv),
  });
}

function runRegistrar(fx, script, args = []) {
  return spawnSync('/bin/bash', [path.join(fx.vDir, 'configs', script), ...args], {
    encoding: 'utf8',
    timeout: 60_000,
    env: baseEnv(fx),
  });
}

function readStubLog(fx) {
  const raw = fs.readFileSync(fx.stubLog, 'utf8');
  return raw.split('\n').filter((line) => line !== '');
}

// ── verify-mcp-clients.sh ───────────────────────────────────────────

test('正常路径：协议自检 PASS，桩列表命令显示已配置，退出 0，隔离 HOME 无 .memo', () => {
  const fx = makeFixture({
    clients: [{
      id: 'stubok', label: 'Stub OK', binary: ['stubok'], capture: false,
      configPath: 'stub://config', verifiedLevel: 'registered',
      listCommand: null, // 下面用真实桩脚本路径填充
    }],
  });
  try {
    const listScript = path.join(fx.stubDir, 'stubok-list');
    writeExecutable(listScript, '#!/bin/sh\necho "memo: … ✓ Connected"\n');
    // 重写 clients.json，listCommand 指向桩脚本
    fs.writeFileSync(path.join(fx.vDir, 'configs', 'clients.json'), JSON.stringify({
      version: 2, _comment: [], server: {},
      clients: [{
        id: 'stubok', label: 'Stub OK', binary: ['stubok'], capture: false,
        configPath: 'stub://config', verifiedLevel: 'registered',
        listCommand: [listScript],
      }],
    }));
    writeExecutable(path.join(fx.stubDir, 'stubok'), '#!/bin/sh\nexit 0\n');
    const r = runVerify(fx);
    assert.equal(r.status, 0, `exit=${r.status} stdout=${r.stdout} stderr=${r.stderr}`);
    assert.match(r.stdout, /\[PASS\] memory_write/);
    assert.match(r.stdout, /✅ 已配置/);
    assert.match(r.stdout, /\[registered\]/);
    assert.match(r.stdout, /^PASS$/m);
    assert.equal(fs.existsSync(path.join(fx.fakeHome, '.memo')), false, '隔离 HOME 下不得新建 .memo');
  } finally {
    cleanupFixture(fx);
  }
});

test('协议自检：server 桩缺一个核心工具 → FAIL、退出 1（B13 补变异缺口）', () => {
  const fx = makeFixture({
    // 至少一个客户端条目：clients 为空会在协议自检之前硬失败，走不到要测的分支
    clients: [{
      id: 'absent', label: 'Absent', binary: ['absentbin'], capture: false,
      configPath: 'stub://config', verifiedLevel: 'docs', listCommand: null,
    }],
  });
  try {
    // 覆盖掉 fixture 的最小 server 桩：tools/list 少 memory_brief
    fs.writeFileSync(path.join(fx.vDir, 'src', 'mcp', 'server.js'), SERVER_STUB_MISSING_TOOL);
    const r = runVerify(fx);
    assert.equal(r.status, 1, `exit=${r.status} stdout=${r.stdout} stderr=${r.stderr}`);
    assert.match(r.stdout, /\[FAIL\] tools\/list 响应缺少/);
    assert.match(r.stdout, /memory_brief/);
    assert.doesNotMatch(r.stdout, /^PASS$/m);
  } finally {
    cleanupFixture(fx);
  }
});

test('--strict + 已安装但未配置 → 退出 1', () => {
  const fx = makeFixture({ clients: [] });
  try {
    const listScript = path.join(fx.stubDir, 'none-list');
    writeExecutable(listScript, '#!/bin/sh\necho "nothing to see"\n');
    fs.writeFileSync(path.join(fx.vDir, 'configs', 'clients.json'), JSON.stringify({
      version: 2, _comment: [], server: {},
      clients: [{
        id: 'unconf', label: 'Unconfigured', binary: ['unconfbin'], capture: false,
        configPath: 'stub://config', verifiedLevel: 'docs', listCommand: [listScript],
      }],
    }));
    writeExecutable(path.join(fx.stubDir, 'unconfbin'), '#!/bin/sh\nexit 0\n');
    const r = runVerify(fx, ['--strict']);
    assert.equal(r.status, 1, `exit=${r.status} stdout=${r.stdout}`);
    assert.match(r.stdout, /已安装但未配置/);
    assert.match(r.stdout, /^FAIL$/m);
  } finally {
    cleanupFixture(fx);
  }
});

test('--strict + 已安装但无 listCommand → 退出 1', () => {
  const fx = makeFixture({
    clients: [{
      id: 'nostub', label: 'No List', binary: ['nostubbin'], capture: false,
      configPath: 'stub://config', verifiedLevel: 'docs', listCommand: null,
    }],
  });
  try {
    writeExecutable(path.join(fx.stubDir, 'nostubbin'), '#!/bin/sh\nexit 0\n');
    const r = runVerify(fx, ['--strict']);
    assert.equal(r.status, 1, `exit=${r.status} stdout=${r.stdout}`);
    assert.match(r.stdout, /无法自动确认配置/);
    assert.match(r.stdout, /^FAIL$/m);
  } finally {
    cleanupFixture(fx);
  }
});

test('listCommand 非零退出 → 输出「列表命令出错」并透出 stderr；--strict 退出 1', () => {
  const fx = makeFixture({ clients: [] });
  try {
    const listScript = path.join(fx.stubDir, 'boom-list');
    writeExecutable(listScript, '#!/bin/sh\necho "boom: registry unreachable" >&2\nexit 3\n');
    fs.writeFileSync(path.join(fx.vDir, 'configs', 'clients.json'), JSON.stringify({
      version: 2, _comment: [], server: {},
      clients: [{
        id: 'boom', label: 'Boom', binary: ['boombin'], capture: false,
        configPath: 'stub://config', verifiedLevel: 'docs', listCommand: [listScript],
      }],
    }));
    writeExecutable(path.join(fx.stubDir, 'boombin'), '#!/bin/sh\nexit 0\n');
    const r = runVerify(fx, ['--strict']);
    assert.equal(r.status, 1, `exit=${r.status} stdout=${r.stdout}`);
    assert.match(r.stdout, /列表命令出错（exit 3）/);
    assert.match(r.stdout, /boom: registry unreachable/);
  } finally {
    cleanupFixture(fx);
  }
});

test('输出只有 memories / /srv/memoized/ → 不算已配置', () => {
  const fx = makeFixture({ clients: [] });
  try {
    const listScript = path.join(fx.stubDir, 'near-list');
    writeExecutable(listScript, '#!/bin/sh\necho "memories: 2 items"; echo "/srv/memoized/old.jsonl"\n');
    fs.writeFileSync(path.join(fx.vDir, 'configs', 'clients.json'), JSON.stringify({
      version: 2, _comment: [], server: {},
      clients: [{
        id: 'near', label: 'Near Miss', binary: ['nearbin'], capture: false,
        configPath: 'stub://config', verifiedLevel: 'docs', listCommand: [listScript],
      }],
    }));
    writeExecutable(path.join(fx.stubDir, 'nearbin'), '#!/bin/sh\nexit 0\n');
    const r = runVerify(fx);
    assert.equal(r.status, 0, `exit=${r.status} stdout=${r.stdout}`);
    assert.match(r.stdout, /已安装但未配置/);
    assert.doesNotMatch(r.stdout, /✅ 已配置/);
  } finally {
    cleanupFixture(fx);
  }
});

test('clients.json 损坏 → FAIL、退出 1，不打印 PASS', () => {
  const fx = makeFixture({ clients: [] });
  try {
    fs.writeFileSync(path.join(fx.vDir, 'configs', 'clients.json'), 'not-json{{{');
    const r = runVerify(fx);
    assert.equal(r.status, 1, `exit=${r.status} stdout=${r.stdout} stderr=${r.stderr}`);
    assert.match(r.stdout, /FAIL/);
    assert.match(r.stdout, /解析失败/);
    assert.doesNotMatch(r.stdout, /^PASS$/m);
  } finally {
    cleanupFixture(fx);
  }
});

test('TMPDIR 指向不存在的目录 → 退出 1、输出「拒绝继续」、隔离 HOME 无 .memo', () => {
  const fx = makeFixture({
    clients: [{
      id: 'stubok', label: 'Stub OK', binary: ['stubok'], capture: false,
      configPath: 'stub://config', verifiedLevel: 'docs', listCommand: null,
    }],
  });
  try {
    writeExecutable(path.join(fx.stubDir, 'stubok'), '#!/bin/sh\nexit 0\n');
    const r = runVerify(fx, [], { TMPDIR: path.join(fx.fakeHome, 'no-such-tmp') });
    assert.equal(r.status, 1, `exit=${r.status} stdout=${r.stdout} stderr=${r.stderr}`);
    assert.match(r.stderr, /拒绝继续/);
    assert.equal(fs.existsSync(path.join(fx.fakeHome, '.memo')), false, '隔离 HOME 下不得新建 .memo');
  } finally {
    cleanupFixture(fx);
  }
});

test('HOME 未设置 → 明确报错退出 1，不打印 PASS（B13：不再 unbound variable 后照常 PASS）', () => {
  const fx = makeFixture({ clients: [] });
  try {
    writeClientsJson(fx, [{
      id: 'stubok', label: 'Stub OK', binary: ['stubok'], capture: false,
      configPath: 'stub://config', verifiedLevel: 'docs', listCommand: null,
    }]);
    const env = baseEnv(fx);
    delete env.HOME;
    const r = spawnSync('/bin/bash', [path.join(fx.vDir, 'configs', 'verify-mcp-clients.sh')], {
      encoding: 'utf8', timeout: 60_000, env,
    });
    assert.equal(r.status, 1, `exit=${r.status} stdout=${r.stdout} stderr=${r.stderr}`);
    assert.match(r.stderr, /HOME 未设置/);
    assert.doesNotMatch(r.stdout + r.stderr, /unbound variable/);
    assert.doesNotMatch(r.stdout, /^PASS$/m);
  } finally {
    cleanupFixture(fx);
  }
});

test('未知参数 --strick → 退出 2', () => {
  const fx = makeFixture({ clients: [] });
  try {
    const r = runVerify(fx, ['--strick']);
    assert.equal(r.status, 2, `exit=${r.status} stdout=${r.stdout} stderr=${r.stderr}`);
    assert.match(r.stderr, /未知参数/);
  } finally {
    cleanupFixture(fx);
  }
});

/** dsh 客户端条目（detect/configGlobs 形态）：macApp 指沙箱内路径，探测不依赖本机真实 /Applications。 */
function dshClientFor(fx) {
  return {
    id: 'dsh', label: 'DSH', binary: ['dsh'], capture: true, configFile: 'dsh-cordis.patch.yml',
    configPath: 'stub://dsh', verifiedLevel: 'registered', listCommand: null,
    detect: { dirs: ['~/.dsh'], macApp: path.join(fx.fakeHome, 'Applications', 'Sandbox Harness.app') },
    configGlobs: ['~/.dsh/cordis.patch.yml', '~/.dsh/profiles/*/cordis.patch.yml'],
    configNeedle: 'memo',
  };
}

function writeClientsJson(fx, clients) {
  fs.writeFileSync(path.join(fx.vDir, 'configs', 'clients.json'), JSON.stringify({
    version: 2, _comment: [], server: {}, clients,
  }));
}

test('dsh 探测：无 ~/.dsh 且无 App → 未安装；~/.dsh/cordis.patch.yml 含 memo → 已安装且已配置', () => {
  // 情形 A：隔离 HOME 下没有 ~/.dsh、也没有那个 App → 未安装
  const fxA = makeFixture({ clients: [] });
  try {
    writeClientsJson(fxA, [dshClientFor(fxA)]);
    const r = runVerify(fxA);
    assert.equal(r.status, 0, `exit=${r.status} stdout=${r.stdout}`);
    assert.match(r.stdout, /– 未安装/);
  } finally {
    cleanupFixture(fxA);
  }
  // 情形 B：造一个含 memo 的 ~/.dsh/cordis.patch.yml → 已安装且已配置
  const fxB = makeFixture({ clients: [] });
  try {
    fs.mkdirSync(path.join(fxB.fakeHome, '.dsh'), { recursive: true });
    fs.writeFileSync(path.join(fxB.fakeHome, '.dsh', 'cordis.patch.yml'), '- insert:\n    - serverName: memo\n');
    writeClientsJson(fxB, [dshClientFor(fxB)]);
    const r = runVerify(fxB);
    assert.equal(r.status, 0, `exit=${r.status} stdout=${r.stdout}`);
    assert.match(r.stdout, /✅ 已配置/);
    assert.match(r.stdout, /\[registered\]/);
    assert.doesNotMatch(r.stdout, /– 未安装/);
  } finally {
    cleanupFixture(fxB);
  }
});

test('dsh 探测：detect.macApp 存在（沙箱内假 App 目录）→ 视为已安装（B11 补 macApp 分支用例）', () => {
  const fx = makeFixture({ clients: [] });
  try {
    // 只造 App 目录、不造 ~/.dsh：只有 macApp 探测能认定「已安装」
    const appDir = path.join(fx.fakeHome, 'Applications', 'Sandbox Harness.app');
    fs.mkdirSync(appDir, { recursive: true });
    writeClientsJson(fx, [dshClientFor(fx)]);
    const r = runVerify(fx);
    assert.equal(r.status, 0, `exit=${r.status} stdout=${r.stdout}`);
    assert.doesNotMatch(r.stdout, /– 未安装/, 'macApp 存在时不得报「未安装」');
    assert.match(r.stdout, /已安装但未确认配置/, 'App 在而配置文件不在 → 已安装但未确认配置');
  } finally {
    cleanupFixture(fx);
  }
});

test('configGlobs 否定分支：配置文件只有 memories / memo 只在注释里 → 不算已配置（B11 独立名字口径）', () => {
  // 三种「看起来有 memo」但都不能算已配置的文件：memories、纯注释行、memo-mcp / mcp__memo__
  const bodies = [
    'serverName: memories\n',
    '# 参考：memo server 的配置见 docs/06；工具名是 mcp__memo__memory_write\n',
    'command: /srv/memo-mcp/run.sh\n',
  ];
  for (const [i, body] of bodies.entries()) {
    const fx = makeFixture({ clients: [] });
    try {
      fs.mkdirSync(path.join(fx.fakeHome, '.dsh'), { recursive: true });
      fs.writeFileSync(path.join(fx.fakeHome, '.dsh', 'cordis.patch.yml'), body);
      writeClientsJson(fx, [dshClientFor(fx)]);
      const r = runVerify(fx);
      assert.equal(r.status, 0, `case ${i}: exit=${r.status} stdout=${r.stdout}`);
      assert.match(r.stdout, /已安装但未确认配置/, `case ${i} 应判「未确认配置」`);
      assert.doesNotMatch(r.stdout, /✅ 已配置/, `case ${i} 不得判「已配置」`);
    } finally {
      cleanupFixture(fx);
    }
  }
  // 正向对照：非注释行出现独立名字 memo（serverName: memo）→ 已配置
  const fx = makeFixture({ clients: [] });
  try {
    fs.mkdirSync(path.join(fx.fakeHome, '.dsh'), { recursive: true });
    fs.writeFileSync(path.join(fx.fakeHome, '.dsh', 'cordis.patch.yml'), '# 注释里的 memo 不算\nserverName: memo\n');
    writeClientsJson(fx, [dshClientFor(fx)]);
    const r = runVerify(fx);
    assert.match(r.stdout, /✅ 已配置/, `stdout=${r.stdout}`);
  } finally {
    cleanupFixture(fx);
  }
});

test('configGlobs 行尾注释：`x: y # memo` 不算已配置（B13 行尾注释口径）', () => {
  const fx = makeFixture({ clients: [] });
  try {
    fs.mkdirSync(path.join(fx.fakeHome, '.dsh'), { recursive: true });
    // 行尾注释里的 memo 之前会被判「已配置」——现在 # 起的余文先去掉再匹配
    fs.writeFileSync(
      path.join(fx.fakeHome, '.dsh', 'cordis.patch.yml'),
      'serverName: dsh # 参考 memo server 的接入写法见 configs/claude-mcp.sh\n',
    );
    writeClientsJson(fx, [dshClientFor(fx)]);
    const r = runVerify(fx);
    assert.equal(r.status, 0, `exit=${r.status} stdout=${r.stdout}`);
    assert.match(r.stdout, /已安装但未确认配置/, '行尾注释里的 memo 不得判「已配置」');
    assert.doesNotMatch(r.stdout, /✅ 已配置/);
  } finally {
    cleanupFixture(fx);
  }
  // 正向对照：同一行去掉行尾注释后（serverName: memo # 说明）→ 已配置
  const fx2 = makeFixture({ clients: [] });
  try {
    fs.mkdirSync(path.join(fx2.fakeHome, '.dsh'), { recursive: true });
    fs.writeFileSync(path.join(fx2.fakeHome, '.dsh', 'cordis.patch.yml'), 'serverName: memo # memo 接入\n');
    writeClientsJson(fx2, [dshClientFor(fx2)]);
    const r = runVerify(fx2);
    assert.match(r.stdout, /✅ 已配置/, `stdout=${r.stdout}`);
  } finally {
    cleanupFixture(fx2);
  }
});

test('clients.json 为空文件 / 缺 clients / clients 不是数组 / 空数组 → FAIL、退出 1（B11 补分支用例）', () => {
  const payloads = [
    ['', '空文件（JSON 解析失败）'],
    ['{}', '缺 clients 键'],
    ['{"clients": "nope"}', 'clients 不是数组'],
    ['{"clients": []}', 'clients 是空数组'],
  ];
  for (const [payload, desc] of payloads) {
    const fx = makeFixture({ clients: [] });
    try {
      fs.writeFileSync(path.join(fx.vDir, 'configs', 'clients.json'), payload);
      const r = runVerify(fx);
      assert.equal(r.status, 1, `${desc}: exit=${r.status} stdout=${r.stdout} stderr=${r.stderr}`);
      assert.match(r.stdout, /FAIL/, `${desc} 应打印 FAIL`);
      assert.doesNotMatch(r.stdout, /^PASS$/m, `${desc} 不得打印 PASS`);
    } finally {
      cleanupFixture(fx);
    }
  }
});

test('ERRF 创建失败（预设 MEMO_HOME + TMPDIR 坏）→ 退出 1，不打印 PASS（B11 硬失败）', () => {
  const fx = makeFixture({ clients: [] });
  try {
    writeClientsJson(fx, [{
      id: 'stubok', label: 'Stub OK', binary: ['stubok'], capture: false,
      configPath: 'stub://config', verifiedLevel: 'docs', listCommand: null,
    }]);
    writeExecutable(path.join(fx.stubDir, 'stubok'), '#!/bin/sh\nexit 0\n');
    // MEMO_HOME 预设为已存在目录（跳过第一个 mktemp），TMPDIR 指向不存在的目录 → ERRF 的 mktemp 失败
    const r = runVerify(fx, [], { MEMO_HOME: fx.fakeTmp, TMPDIR: path.join(fx.fakeHome, 'no-such-tmp') });
    assert.equal(r.status, 1, `exit=${r.status} stdout=${r.stdout} stderr=${r.stderr}`);
    assert.match(r.stderr, /无法创建临时 stderr 文件/);
    assert.doesNotMatch(r.stdout, /^PASS$/m);
  } finally {
    cleanupFixture(fx);
  }
});

test('临时 MEMO_HOME 与 stderr 临时文件在成功与失败路径都被清理（B13）', () => {
  // 成功路径：TMPDIR 指向沙箱目录，跑完后 memo-verify-* 临时文件一个不剩
  const fx = makeFixture({ clients: [] });
  try {
    writeClientsJson(fx, [{
      id: 'absent', label: 'Absent', binary: ['absentbin'], capture: false,
      configPath: 'stub://config', verifiedLevel: 'docs', listCommand: null,
    }]);
    const r = runVerify(fx, [], { TMPDIR: fx.fakeTmp });
    assert.equal(r.status, 0, `exit=${r.status} stdout=${r.stdout} stderr=${r.stderr}`);
    const left = fs.readdirSync(fx.fakeTmp).filter((n) => n.startsWith('memo-verify-'));
    assert.deepEqual(left, [], `成功路径临时文件应清理干净，残留：${left.join(', ')}`);
  } finally {
    cleanupFixture(fx);
  }
  // 失败路径（clients.json 损坏 → exit 1）：trap cleanup 同样要清干净
  const fxBad = makeFixture({ clients: [] });
  try {
    fs.writeFileSync(path.join(fxBad.vDir, 'configs', 'clients.json'), 'not-json{{{');
    const r = runVerify(fxBad, [], { TMPDIR: fxBad.fakeTmp });
    assert.equal(r.status, 1, `exit=${r.status} stdout=${r.stdout} stderr=${r.stderr}`);
    const left = fs.readdirSync(fxBad.fakeTmp).filter((n) => n.startsWith('memo-verify-'));
    assert.deepEqual(left, [], `失败路径临时文件应清理干净，残留：${left.join(', ')}`);
  } finally {
    cleanupFixture(fxBad);
  }
});

// ── 注册脚本 fail-closed / --remove 不依赖 node（B11） ───────────────

test('claude-mcp.sh / agy-mcp.sh 未知参数 → 打印用法、退出 2，桩零调用（不注册）', () => {
  for (const script of ['claude-mcp.sh', 'agy-mcp.sh']) {
    const fx = makeFixture({ clients: [] });
    try {
      fs.rmSync(fx.stubLog, { force: true });
      const r = runRegistrar(fx, script, ['--bogus']);
      assert.equal(r.status, 2, `${script}: exit=${r.status} stdout=${r.stdout} stderr=${r.stderr}`);
      assert.match(r.stdout + r.stderr, /用法/);
      assert.equal(fs.existsSync(fx.stubLog), false, `${script}: 未知参数不得调用 claude/agy 桩`);
    } finally {
      cleanupFixture(fx);
    }
  }
});

test('claude-mcp.sh / agy-mcp.sh 多余参数（个数 > 1）→ 打印用法、退出 2，桩零调用（B13 fail-closed）', () => {
  // 终审 R3-B2 指出的六种形态：此前只校验第一个参数，`--local --remove`、`'' --remove` 等
  // 会落到默认分支真的去注册 / 移除——现在参数个数 > 1 一律 exit 2。
  const cases = [
    ['claude-mcp.sh', ['--local', '--remove']],
    ['claude-mcp.sh', ['--local', '--bogus']],
    ['claude-mcp.sh', ['', '--remove']],
    ['claude-mcp.sh', ['', 'extra']],
    ['claude-mcp.sh', ['--remove', 'extra']],
    ['agy-mcp.sh', ['', '--remove']],
  ];
  for (const [script, args] of cases) {
    const fx = makeFixture({ clients: [] });
    try {
      fs.rmSync(fx.stubLog, { force: true });
      const r = runRegistrar(fx, script, args);
      assert.equal(r.status, 2, `${script} ${JSON.stringify(args)}: exit=${r.status} stdout=${r.stdout} stderr=${r.stderr}`);
      assert.match(r.stdout + r.stderr, /用法/, `${script} ${JSON.stringify(args)} 应打印用法`);
      assert.equal(fs.existsSync(fx.stubLog), false, `${script} ${JSON.stringify(args)} 不得调用 claude/agy 桩`);
    } finally {
      cleanupFixture(fx);
    }
  }
});

test('claude-mcp.sh --help / agy-mcp.sh --help → 打印用法、退出 0，桩零调用', () => {
  for (const script of ['claude-mcp.sh', 'agy-mcp.sh']) {
    const fx = makeFixture({ clients: [] });
    try {
      fs.rmSync(fx.stubLog, { force: true });
      const r = runRegistrar(fx, script, ['--help']);
      assert.equal(r.status, 0, `${script}: exit=${r.status} stdout=${r.stdout} stderr=${r.stderr}`);
      assert.match(r.stdout, /用法/);
      assert.equal(fs.existsSync(fx.stubLog), false);
    } finally {
      cleanupFixture(fx);
    }
  }
});

test('--remove 在无 node、无入口脚本的环境也能执行（只调 claude/agy mcp remove memo）', () => {
  for (const script of ['claude-mcp.sh', 'agy-mcp.sh']) {
    const fx = makeFixture({ clients: [] });
    try {
      // 拆掉入口脚本：--remove 不得因缺 node / 缺 runner 而失败
      fs.rmSync(path.join(fx.top, 'scripts', 'sedimem-run.sh'), { force: true });
      fs.rmSync(fx.stubLog, { force: true });
      const env = baseEnv(fx);
      delete env.MEMO_NODE; // PATH 里也没有 node（stubDir:/usr/bin:/bin 均无）
      const r = spawnSync('/bin/bash', [path.join(fx.vDir, 'configs', script), '--remove'], {
        encoding: 'utf8', timeout: 60_000, env,
      });
      assert.equal(r.status, 0, `${script}: exit=${r.status} stdout=${r.stdout} stderr=${r.stderr}`);
      assert.deepEqual(readStubLog(fx), ['mcp', 'remove', 'memo']);
    } finally {
      cleanupFixture(fx);
    }
  }
});

test('bash 3.2 + UTF-8 locale：注册脚本与 --bogus 全程不报 unbound variable（全角标点坑）', { skip: skipBash32Reason }, (t) => {
  // macOS 自带 /bin/bash 3.2 在 UTF-8 locale 下，「$var（」会把全角字符并进变量名报
  // unbound variable——脚本里所有「变量后紧跟全角标点」的位置必须用 ${VAR} 写法。
  // 实跑覆盖注册路径（echo 文案里的全角标点最多）；非 3.2 的 /bin/bash 显式跳过。
  const utf8 = { LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' };
  for (const script of ['claude-mcp.sh', 'agy-mcp.sh']) {
    const fx = makeFixture({ clients: [] });
    try {
      // 注册路径（默认模式，走完 node/runner 校验与 echo 文案）
      fs.rmSync(fx.stubLog, { force: true });
      let r = spawnSync('/bin/bash', [path.join(fx.vDir, 'configs', script)], {
        encoding: 'utf8', timeout: 60_000, env: baseEnv(fx, utf8),
      });
      assert.equal(r.status, 0, `${script}: exit=${r.status} stdout=${r.stdout} stderr=${r.stderr}`);
      assert.doesNotMatch(r.stdout + r.stderr, /unbound variable/, `${script} 在 bash 3.2 + UTF-8 下不得报 unbound variable`);
      // fail-closed 路径（--bogus）
      fs.rmSync(fx.stubLog, { force: true });
      r = spawnSync('/bin/bash', [path.join(fx.vDir, 'configs', script), '--bogus'], {
        encoding: 'utf8', timeout: 60_000, env: baseEnv(fx, utf8),
      });
      assert.equal(r.status, 2);
      assert.doesNotMatch(r.stdout + r.stderr, /unbound variable/);
      assert.equal(fs.existsSync(fx.stubLog), false);
    } finally {
      cleanupFixture(fx);
    }
  }
  // verify-mcp-clients.sh 的用法路径同样过一遍（它的输出文案里全角标点最密集）
  const fx = makeFixture({ clients: [] });
  try {
    const r = spawnSync('/bin/bash', [path.join(fx.vDir, 'configs', 'verify-mcp-clients.sh'), '--bogus'], {
      encoding: 'utf8', timeout: 60_000, env: baseEnv(fx, utf8),
    });
    assert.equal(r.status, 2, `exit=${r.status} stdout=${r.stdout} stderr=${r.stderr}`);
    assert.doesNotMatch(r.stdout + r.stderr, /unbound variable/);
  } finally {
    cleanupFixture(fx);
  }
});

test('静态断言：configs 脚本里没有「$变量 后紧跟非 ASCII 字符」的写法（bash 3.2 全角坑）', () => {
  for (const f of ['claude-mcp.sh', 'agy-mcp.sh', 'verify-mcp-clients.sh', 'verify-three-clients.sh']) {
    const text = fs.readFileSync(path.join(repoRoot, 'versions', 'v1.4', 'configs', f), 'utf8');
    for (const m of text.matchAll(/\$[A-Za-z_][A-Za-z0-9_]*/g)) {
      const next = text[m.index + m[0].length];
      if (next !== undefined && next.charCodeAt(0) > 127) {
        assert.fail(`${f}: 「${m[0]}」后紧跟非 ASCII 字符「${next}」——bash 3.2 UTF-8 下会把全角字符并进变量名（改用 \${${m[0].slice(1)}}）`);
      }
    }
  }
});

// ── claude-mcp.sh / agy-mcp.sh 带桩实跑（§6.2） ─────────────────────

test('claude-mcp.sh 三种模式：桩收到预期参数（含 MEMO_HOME / MEMO_NODE / 入口脚本与 mcp）', () => {
  const fx = makeFixture({ clients: [] });
  try {
    const runner = path.join(fx.top, 'scripts', 'sedimem-run.sh');
    const home = path.join(fx.fakeHome, '.memo');

    // 默认（user 域）
    fs.rmSync(fx.stubLog, { force: true });
    let r = runRegistrar(fx, 'claude-mcp.sh');
    assert.equal(r.status, 0, `exit=${r.status} stdout=${r.stdout} stderr=${r.stderr}`);
    assert.deepEqual(readStubLog(fx), [
      'mcp', 'add', '--scope', 'user', 'memo',
      '--env', `MEMO_HOME=${home}`, '--env', `MEMO_NODE=${process.execPath}`,
      '--', '/bin/sh', runner, 'mcp',
    ]);

    // --local
    fs.rmSync(fx.stubLog, { force: true });
    r = runRegistrar(fx, 'claude-mcp.sh', ['--local']);
    assert.equal(r.status, 0);
    assert.deepEqual(readStubLog(fx), [
      'mcp', 'add', '--scope', 'local', 'memo',
      '--env', `MEMO_HOME=${home}`, '--env', `MEMO_NODE=${process.execPath}`,
      '--', '/bin/sh', runner, 'mcp',
    ]);

    // --remove
    fs.rmSync(fx.stubLog, { force: true });
    r = runRegistrar(fx, 'claude-mcp.sh', ['--remove']);
    assert.equal(r.status, 0);
    assert.deepEqual(readStubLog(fx), ['mcp', 'remove', 'memo']);
  } finally {
    cleanupFixture(fx);
  }
});

test('agy-mcp.sh 两种模式：选项在 <name> 之前，-- 之后是命令；--remove 直达', () => {
  const fx = makeFixture({ clients: [] });
  try {
    const runner = path.join(fx.top, 'scripts', 'sedimem-run.sh');
    const home = path.join(fx.fakeHome, '.memo');

    // 默认（注册）：--env 选项在 memo 之前，-- 后是 /bin/sh 入口脚本 mcp
    fs.rmSync(fx.stubLog, { force: true });
    let r = runRegistrar(fx, 'agy-mcp.sh');
    assert.equal(r.status, 0, `exit=${r.status} stdout=${r.stdout} stderr=${r.stderr}`);
    assert.deepEqual(readStubLog(fx), [
      'mcp', 'add', '--env', `MEMO_HOME=${home}`, '--env', `MEMO_NODE=${process.execPath}`,
      'memo', '--', '/bin/sh', runner, 'mcp',
    ]);

    // --remove
    fs.rmSync(fx.stubLog, { force: true });
    r = runRegistrar(fx, 'agy-mcp.sh', ['--remove']);
    assert.equal(r.status, 0);
    assert.deepEqual(readStubLog(fx), ['mcp', 'remove', 'memo']);
  } finally {
    cleanupFixture(fx);
  }
});
