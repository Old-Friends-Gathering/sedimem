/**
 * memo CLI 的纯参数 / 输出助手（叶子模块：只依赖 node:process，不碰 policy 与 service）。commands/shared.js
 * 再导出它们，既有 importer 的路径不变；compact.js / nightly.js 这类直跑壳直接从这里 import——shared.js
 * 顶层 import core/record.js → config/policy.js，模块加载期就会读策略，直跑壳要等到参数校验之后才碰它。
 */
import process from 'node:process';

export class UsageError extends Error {
  constructor(msg) {
    super(msg);
    this.code = 'E_USAGE';
  }
}

/**
 * 解析 `--flag value` / `--flag` / 位置参数。重复 flag 取最后一个布尔语义的简单实现。
 * flagsOnly（compact/nightly 直跑壳共用）：出现位置参数立即抛用法错误（消息含调用方 usage），
 * `--` 不作分隔符而按空 key 的 flag 处理——这两点与默认模式不同，勿混用。
 */
export function parseArgs(argv, { flagsOnly } = {}) {
  const positional = [];
  const opts = Object.create(null);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--' && !flagsOnly) {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        opts[key] = next;
        i++;
      } else {
        opts[key] = true;
      }
    } else if (flagsOnly) {
      // 原两份本地实现就地抛错（compact 直接 new UsageError，nightly failLoud('E_USAGE')——同码同文）
      throw new UsageError(`无法识别的参数: ${a}\n${flagsOnly}`);
    } else {
      positional.push(a);
    }
  }
  return { positional, opts };
}

export function requireOpt(opts, name, usage) {
  const v = opts[name];
  if (v === undefined || v === true || v === '') throw new UsageError(`缺少 --${name}\n${usage}`);
  return String(v);
}

/** 文本截断（人读表格用；不截 JSON 输出）。上限由调用方传：capture/conflicts 48、quarantine 80。 */
export function clip(text, max) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** JSON.parse，失败抛 wrap(cause)——各调用方读 JSON 的错误码/文案不同，差异由 wrap 表达。 */
export function parseJsonOr(text, wrap) {
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw wrap(cause);
  }
}

export function printJson(value) {
  process.stdout.write(JSON.stringify(value) + '\n');
}
