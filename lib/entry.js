import { realpathSync } from 'node:fs';

// Node 24.0 等版本尚无 import.meta.main。npm bin 可能是符号链接，
// 此时 argv[1] 是链接路径，模块路径则已解析到包内文件。
export function isMain(meta, entry = process.argv[1]) {
  if (meta.main !== undefined) return meta.main;
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(meta.filename);
  } catch {
    return false;
  }
}
