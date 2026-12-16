import { randomUUID } from 'node:crypto';
import { readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';

/**
 * 本地 JSON 持久化的容错基础件（零依赖）：
 * - 仅 ENOENT 视为文件不存在；EPERM / EBUSY / EACCES 做有限退避重试，仍失败则抛错，避免把读取失败误判为空数据；
 * - JSON 解析失败时先把损坏文件归档为 `<name>.orphan.<timestamp>.json` 再返回 fallback，避免下一次写入覆盖原始证据；
 * - 原子写入使用临时文件 + rename，并对 Windows 上偶发的文件占用错误做重试。
 */

export const RETRYABLE_FS_CODES = Object.freeze(['EPERM', 'EBUSY', 'EACCES']);

export async function waitForFsRetry(err, attempt, { maxRetries = 5, baseDelayMs = 20 } = {}) {
  if (attempt >= maxRetries || !RETRYABLE_FS_CODES.includes(err?.code)) return false;
  await new Promise((resolve) => { setTimeout(resolve, baseDelayMs * (attempt + 1)); });
  return true;
}

/** 读取文本文件：仅 ENOENT 返回 null；可重试错误按指数退避重试，其它错误直接抛出。 */
export async function readTextFile(filePath, { readFileImpl = readFile, maxRetries = 5 } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await readFileImpl(filePath, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') return null;
      if (!(await waitForFsRetry(err, attempt, { maxRetries }))) throw err;
    }
  }
}

/** 读取目录项：仅 ENOENT 视为空目录，其它错误按可重试规则处理后抛出。 */
export async function readDirNames(dirPath, { readdirImpl = readdir, maxRetries = 5 } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await readdirImpl(dirPath);
    } catch (err) {
      if (err?.code === 'ENOENT') return [];
      if (!(await waitForFsRetry(err, attempt, { maxRetries }))) throw err;
    }
  }
}

/** 原子写入 JSON：先写临时文件再 rename，失败时清理临时文件；Windows 文件占用错误自动重试。 */
export async function atomicWriteJson(filePath, data, {
  writeFileImpl = writeFile,
  renameImpl = rename,
  unlinkImpl = unlink,
  maxRetries = 5,
} = {}) {
  const tmp = `${filePath}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFileImpl(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  for (let attempt = 0; ; attempt += 1) {
    try {
      await renameImpl(tmp, filePath);
      return;
    } catch (err) {
      if (!(await waitForFsRetry(err, attempt, { maxRetries }))) {
        await unlinkImpl(tmp).catch(() => {});
        throw err;
      }
    }
  }
}

/** 删除文件：仅忽略 ENOENT，可重试错误重试后仍失败则抛出。 */
export async function unlinkWithRetry(filePath, { unlinkImpl = unlink, maxRetries = 5 } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await unlinkImpl(filePath);
      return;
    } catch (err) {
      if (err?.code === 'ENOENT') return;
      if (!(await waitForFsRetry(err, attempt, { maxRetries }))) throw err;
    }
  }
}

/** 把损坏文件重命名为同名 orphan 备份；Windows 下目标已存在时先删旧备份再重试。 */
async function renameToOrphan(filePath, orphanPath, { renameImpl = rename, unlinkImpl = unlink, maxRetries = 5 } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await renameImpl(filePath, orphanPath);
      return;
    } catch (err) {
      if (err?.code === 'ENOENT') return;
      if (!(await waitForFsRetry(err, attempt, { maxRetries }))) throw err;
    }
  }
}

/** 损坏 JSON 的归档路径：`foo.json` -> `foo.orphan.<timestamp>.json`。 */
export function orphanPathFor(filePath, timestamp = Date.now()) {
  const dir = dirname(filePath);
  const base = basename(filePath);
  const ext = extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  return join(dir, `${stem}.orphan.${timestamp}${ext || '.json'}`);
}

/** 把损坏的 JSON 文件归档并返回归档路径（已不存在则返回 null）。 */
export async function archiveCorruptJson(filePath, {
  now = () => Date.now(),
  renameImpl = rename,
  unlinkImpl = unlink,
  maxRetries = 5,
} = {}) {
  const orphanPath = orphanPathFor(filePath, now());
  await renameToOrphan(filePath, orphanPath, { renameImpl, unlinkImpl, maxRetries });
  return orphanPath;
}

/**
 * 读取 JSON 并容忍损坏：仅当文件不存在（ENOENT）或内容无法解析时返回 fallback。
 * - 可重试/不可重试的读取错误都会向上抛出，由调用方感知并中止后续写入；
 * - 解析失败会把原文件归档到 `<name>.orphan.<timestamp>.json` 并输出告警，避免下一次写入静默覆盖证据。
 */
export async function readJsonWithRecovery(filePath, fallback, {
  label = '',
  readFileImpl = readFile,
  renameImpl = rename,
  unlinkImpl = unlink,
  now = () => Date.now(),
  warn = console.warn,
  maxRetries = 5,
} = {}) {
  const raw = await readTextFile(filePath, { readFileImpl, maxRetries });
  if (raw === null) return fallback;
  try {
    return JSON.parse(raw);
  } catch (err) {
    const orphanPath = orphanPathFor(filePath, now());
    await renameToOrphan(filePath, orphanPath, { renameImpl, unlinkImpl, maxRetries });
    warn(`[${label || basename(filePath)}] JSON 文件损坏，已归档至 ${orphanPath}: ${err?.message || err}`);
    return fallback;
  }
}

/**
 * 区分「文件不存在」「文件损坏」与读取错误：
 * 返回 { exists, value }；文件存在但 JSON 损坏时 value 为 null；非 ENOENT 的读取错误直接抛出。
 */
export async function readJsonFile(filePath, { readFileImpl = readFile, maxRetries = 5 } = {}) {
  const raw = await readTextFile(filePath, { readFileImpl, maxRetries });
  if (raw === null) return { exists: false, value: null };
  try {
    return { exists: true, value: JSON.parse(raw) };
  } catch {
    return { exists: true, value: null };
  }
}