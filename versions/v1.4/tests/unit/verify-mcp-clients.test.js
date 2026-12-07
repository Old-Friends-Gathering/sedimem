// tests/unit/verify-mcp-clients.test.js — 接入自检脚本与注册脚本的带桩实跑（v1.4.4 B6）
//
// 在临时目录搭一个隔离的小仓库（wrapper/repo/configs + wrapper/scripts/sedimem-run.sh +
// versions/CURRENT + 最小 server.js 桩），clients.json 由测试生成；用 spawnSync('/bin/bash', …)
// 以隔离的 HOME / TMPDIR / PATH 跑：
//   - versions/v1.4/configs/verify-mcp-clients.sh（9 个场景，见 docs/plans/v1.4.4-cli-compat.md 验收节）
//   - versions/v1.4/configs/claude-mcp.sh 与 agy-mcp.sh（claude / agy 是记录参数的桩）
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

test('dsh 探测：无 ~/.dsh 且无 App → 未安装；~/.dsh/cordis.patch.yml 含 memo → 已安装且已配置', () => {
  // macApp 用沙箱内不存在的路径：探测逻辑不该依赖本机真实的 /Applications 状态
  const dshClientFor = (fx) => ({
    id: 'dsh', label: 'DSH', binary: ['dsh'], capture: true, configFile: 'dsh-cordis.patch.yml',
    configPath: 'stub://dsh', verifiedLevel: 'registered', listCommand: null,
    detect: { dirs: ['~/.dsh'], macApp: path.join(fx.fakeHome, 'Applications', 'Sandbox Harness.app') },
    configGlobs: ['~/.dsh/cordis.patch.yml', '~/.dsh/profiles/*/cordis.patch.yml'],
    configNeedle: 'memo',
  });
  // 情形 A：隔离 HOME 下没有 ~/.dsh、也没有那个 App → 未安装
  const fxA = makeFixture({ clients: [] });
  try {
    fs.writeFileSync(path.join(fxA.vDir, 'configs', 'clients.json'), JSON.stringify({
      version: 2, _comment: [], server: {}, clients: [dshClientFor(fxA)],
    }));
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
    fs.writeFileSync(path.join(fxB.vDir, 'configs', 'clients.json'), JSON.stringify({
      version: 2, _comment: [], server: {}, clients: [dshClientFor(fxB)],
    }));
    const r = runVerify(fxB);
    assert.equal(r.status, 0, `exit=${r.status} stdout=${r.stdout}`);
    assert.match(r.stdout, /✅ 已配置/);
    assert.match(r.stdout, /\[registered\]/);
    assert.doesNotMatch(r.stdout, /– 未安装/);
  } finally {
    cleanupFixture(fxB);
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
