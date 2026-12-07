// is-main 单元测试（TDD——先于实现编写）
// 背景：入口判断 `import.meta.url === \`file://${process.argv[1]}\`` 对符号链接路径失效——
// 本机 /tmp → /private/tmp，经符号链接路径调用时 main() 不执行且退出码 0（校验工具「静默通过」）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../tools/is-main.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const TOOLS = join(HERE, '../tools');
const CORPUS = join(HERE, '../corpus');
const MANIFEST = join(HERE, '../config/eval-manifest.json');
const EDITS = join(HERE, '../config/corpus-r3-edits.json');

// 临时目录下的符号链接再套一层目录符号链接（tmp/link -> tmp/real，从 tmp/link/... 调用），
// 确保 argv[1] 与真实路径必然不等（模拟 /tmp → /private/tmp 一类的符号链接路径调用）。
function makeLinkedEntry(toolFile, linkName) {
  const real = mkdtempSync(join(tmpdir(), 'is-main-'));
  const link = `${real}-linkdir`;
  symlinkSync(real, link, 'dir');
  symlinkSync(toolFile, join(real, linkName), 'file');
  const cleanup = () => {
    rmSync(join(real, linkName), { force: true });
    rmSync(link, { force: true });
    rmSync(real, { recursive: true, force: true });
  };
  return { entry: join(link, linkName), cleanup };
}

test('isMain：node --test 子进程里本测试文件就是 CLI 入口（true）；非入口模块为 false', () => {
  // node --test 默认按进程隔离：argv[1] = 本测试文件 → 它是该进程的 CLI 入口，isMain 为 true
  //（任务书预写「false」与 Node 22 实际行为不符，实测见报告；false 分支用非入口模块验证）
  assert.equal(isMain(import.meta.url), true);
  assert.equal(isMain(new URL('../tools/is-main.mjs', import.meta.url).href), false);
});

test('corpus-validate.mjs 经符号链接路径调用也会真正执行（exit 0 且输出 scenarios）', (t) => {
  if (process.platform === 'win32') return t.skip('Windows 建符号链接需要特权');
  const { entry, cleanup } = makeLinkedEntry(join(TOOLS, 'corpus-validate.mjs'), 'corpus-validate-link.mjs');
  t.after(cleanup);
  const r = spawnSync(process.execPath, [entry, CORPUS, MANIFEST], { encoding: 'utf8' });
  assert.equal(r.status, 0, `stderr=${r.stderr}`);
  assert.ok(r.stdout.includes('scenarios'), `stdout=${r.stdout}`);
});

test('corpus-rev-r3.mjs 经符号链接路径调用执行预演（输出 scenariosScoped）', (t) => {
  if (process.platform === 'win32') return t.skip('Windows 建符号链接需要特权');
  const { entry, cleanup } = makeLinkedEntry(join(TOOLS, 'corpus-rev-r3.mjs'), 'corpus-rev-link.mjs');
  t.after(cleanup);
  const r = spawnSync(process.execPath, [entry, CORPUS, EDITS], { encoding: 'utf8' });
  assert.equal(r.status, 0, `stderr=${r.stderr}`);
  assert.ok(r.stdout.includes('scenariosScoped'), `stdout=${r.stdout}`);
});
