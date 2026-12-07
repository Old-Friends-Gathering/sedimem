import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** 当前模块是否作为 CLI 入口被直接执行。对符号链接路径也成立：两边都取真实路径再比。 */
export function isMain(metaUrl) {
  const entry = process.argv[1];
  if (typeof entry !== 'string' || entry === '') return false;
  try {
    return realpathSync(entry) === fileURLToPath(metaUrl);
  } catch {
    return false;
  }
}
