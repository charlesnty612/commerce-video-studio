import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { once } from 'node:events';
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';

import { atomicWriteJson, readJsonWithRecovery } from './fs-safe.mjs';
import { resolveSafeOutboundTarget } from './webhook.mjs';

const MIME_BY_EXT = {
  '.aac': 'audio/aac',
  '.gif': 'image/gif',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.m4a': 'audio/mp4',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.png': 'image/png',
  '.wav': 'audio/wav',
  '.webm': 'video/webm',
  '.webp': 'image/webp',
};

const EXT_BY_KIND = {
  image: '.png',
  video: '.mp4',
  audio: '.mp3',
};

const TEMP_FILE_PREFIXES = ['mux_', 'multi_', 'thumb_', 'cover_', 'realcut_', 'ab_', 'ratio_', 'loc_', 'post_', 'understand_', 'preview_', 'carousel_'];

function isTempMediaFile(filename) {
  const name = String(filename || '');
  if (!name || name.endsWith('.tmp') || name.endsWith('.ass')) return true;
  return TEMP_FILE_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function parseByteRange(header, total) {
  if (!header || !String(header).startsWith('bytes=')) return null;
  const spec = String(header).slice(6).split(',')[0].trim();
  const [rawStart, rawEnd] = spec.split('-');
  if (rawStart === '' && rawEnd === '') return 'unsatisfiable';
  let start;
  let end;
  if (rawStart === '') {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return 'unsatisfiable';
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === '' ? total - 1 : Number(rawEnd);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= total) {
    return 'unsatisfiable';
  }
  return { start, end: Math.min(end, total - 1) };
}

function safeExt(filename, kind) {
  const ext = extname(String(filename ?? '')).toLowerCase();
  if (MIME_BY_EXT[ext]) return ext;
  return EXT_BY_KIND[kind] ?? '.bin';
}

function mimeFromExt(ext, contentType = '') {
  if (MIME_BY_EXT[ext]) return MIME_BY_EXT[ext];
  if (contentType) return contentType.split(';')[0].trim();
  return 'application/octet-stream';
}

/**
 * Isolated local media asset store strictly inside `context.dataDir/media`.
 */
export function createMediaStore(dataDir) {
  const mediaDir = resolve(join(dataDir, 'media'));
  const mediaDirPrefix = mediaDir.endsWith(sep) ? mediaDir : `${mediaDir}${sep}`;
  const indexPath = join(dataDir, 'media-index.json');
  let indexCache = null;
  let indexLock = Promise.resolve();
  const inFlightStoredNames = new Set();

  function serializedIndex(fn) {
    const next = indexLock.then(fn, fn);
    indexLock = next.then(() => {}, () => {});
    return next;
  }

  async function ensureDir() {
    await mkdir(mediaDir, { recursive: true });
  }

  /** ENOENT 返回空索引；瞬时锁错误重试后仍失败会抛错，损坏索引先归档为 media-index.orphan.<ts>.json 再返回空索引。 */
  async function loadIndex() {
    if (indexCache) return indexCache;
    const parsed = await readJsonWithRecovery(indexPath, null, { label: 'media-store' });
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      indexCache = {};
    } else {
      indexCache = parsed;
    }
    return indexCache;
  }

  async function mutateIndex(mutator) {
    return serializedIndex(async () => {
      await ensureDir();
      const idx = await loadIndex();
      const result = mutator(idx);
      indexCache = idx;
      await atomicWriteJson(indexPath, idx);
      return result;
    });
  }

  async function saveBuffer(buffer, { filename = '', kind = 'image', projectId = '', mimeType = '' } = {}) {
    await ensureDir();
    const ext = safeExt(filename, kind);
    const id = `m_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    const storedName = `${id}${ext}`;
    const filePath = join(mediaDir, storedName);
    inFlightStoredNames.add(storedName);
    try {
      await writeFile(filePath, buffer);
      const resolvedMime = mimeType || mimeFromExt(ext);
      const meta = {
        id,
        kind,
        projectId,
        filename: filename || storedName,
        storedName,
        mimeType: resolvedMime,
        bytes: buffer.length,
        url: `/api/media/${id}`,
        createdAt: new Date().toISOString(),
      };
      await mutateIndex((idx) => {
        idx[id] = meta;
      });
      return { ...meta, filePath };
    } finally {
      inFlightStoredNames.delete(storedName);
    }
  }

  async function saveFromLocalPath(localPath, { filename = '', kind = 'video', projectId = '' } = {}) {
    const data = await readFile(localPath);
    return saveBuffer(data, { filename: filename || localPath, kind, projectId });
  }

  const DEFAULT_MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024;
  const MB = 1024 * 1024;

  function isAllowedMediaContentType(rawContentType) {
    const mime = String(rawContentType || '').split(';')[0].trim().toLowerCase();
    if (!mime) return true;
    if (mime.startsWith('image/') || mime.startsWith('video/') || mime.startsWith('audio/')) return true;
    return mime === 'application/octet-stream' || mime === 'binary/octet-stream';
  }

  function normalizeByteLimit(raw) {
    const num = Number(raw);
    return Number.isFinite(num) && num > 0 ? num : DEFAULT_MAX_DOWNLOAD_BYTES;
  }

  /** 把可读流写入新的媒体文件并登记索引；超限/空内容/读取中断都会销毁写流并清理半成品。 */
  async function writeStreamAsMedia(readable, {
    filename = '',
    kind = 'video',
    projectId = '',
    mimeType = '',
    maxBytes = DEFAULT_MAX_DOWNLOAD_BYTES,
    overflowMessage = '',
    emptyMessage = '下载媒体文件失败：内容为空（0 字节）',
    emptyCode = '',
    emptyStatus = 0,
  } = {}) {
    const limit = normalizeByteLimit(maxBytes);
    await ensureDir();
    const ext = safeExt(filename, kind);
    const id = `m_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    const storedName = `${id}${ext}`;
    const filePath = join(mediaDir, storedName);
    inFlightStoredNames.add(storedName);
    let writeStream = null;
    let writtenBytes = 0;
    try {
      writeStream = createWriteStream(filePath);
      const streamError = new Promise((_, reject) => {
        writeStream.once('error', reject);
      });
      streamError.catch(() => {});
      for await (const chunk of readable) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        writtenBytes += buf.length;
        if (writtenBytes > limit) {
          throw Object.assign(new Error(overflowMessage || `媒体文件超过大小限制（上限 ${limit} 字节）`), {
            code: 'PAYLOAD_TOO_LARGE',
            status: 413,
          });
        }
        if (!writeStream.write(buf)) {
          await Promise.race([once(writeStream, 'drain'), streamError]);
        }
      }
      writeStream.end();
      await Promise.race([once(writeStream, 'finish'), streamError]);
      if (writtenBytes <= 0) {
        const emptyErr = new Error(emptyMessage);
        if (emptyCode) emptyErr.code = emptyCode;
        if (emptyStatus) emptyErr.status = emptyStatus;
        throw emptyErr;
      }
      const info = await stat(filePath);
      const meta = {
        id,
        kind,
        projectId,
        filename: filename || storedName,
        storedName,
        mimeType: mimeType || mimeFromExt(ext),
        bytes: info.size,
        url: `/api/media/${id}`,
        createdAt: new Date().toISOString(),
      };
      await mutateIndex((idx) => {
        idx[id] = meta;
      });
      return { ...meta, filePath };
    } catch (err) {
      if (writeStream) {
        if (!writeStream.destroyed) writeStream.destroy();
        if (!writeStream.closed) await once(writeStream, 'close').catch(() => {});
      }
      await unlink(filePath).catch(() => {});
      throw err;
    } finally {
      inFlightStoredNames.delete(storedName);
    }
  }

  /** 流式保存本地上传请求体（如 /api/media/upload），避免整包读入内存。 */
  async function saveFromStream(readable, {
    filename = '',
    kind = 'video',
    projectId = '',
    mimeType = '',
    maxBytes = DEFAULT_MAX_DOWNLOAD_BYTES,
  } = {}) {
    const limit = normalizeByteLimit(maxBytes);
    const limitLabel = limit % MB === 0 ? `${limit / MB}MB` : `${limit} 字节`;
    return writeStreamAsMedia(readable, {
      filename: filename || 'upload.bin',
      kind,
      projectId,
      mimeType,
      maxBytes: limit,
      overflowMessage: `上传文件超过 ${limitLabel} 限制`,
      emptyMessage: '上传文件为空',
      emptyCode: 'INVALID_ARGUMENTS',
      emptyStatus: 400,
    });
  }

  async function saveFromUrl(remoteUrl, {
    kind = 'video',
    projectId = '',
    maxBytes = DEFAULT_MAX_DOWNLOAD_BYTES,
    allowPrivateHosts = false,
    lookupImpl,
    resolveRealAddressesImpl,
    fetchImpl,
  } = {}) {
    const limit = normalizeByteLimit(maxBytes);
    // 与 webhook 共用 SSRF 防护：拒绝回环/私网/云元数据/保留网段及解析后命中受限地址的域名。
    let target;
    try {
      target = await resolveSafeOutboundTarget(remoteUrl, {
        allowPrivateHosts,
        lookupImpl,
        resolveRealAddressesImpl,
      });
    } catch (err) {
      throw Object.assign(new Error(`媒体下载地址被拒绝：${err?.message || '目标地址不安全'}`), {
        code: 'MEDIA_URL_BLOCKED',
        status: 400,
        cause: err,
      });
    }
    const fetcher = typeof fetchImpl === 'function' ? fetchImpl : fetch;
    const res = await fetcher(target.url, {
      signal: AbortSignal.timeout(120_000),
      redirect: 'manual',
    });
    if (res.status >= 300 && res.status < 400) {
      res.body?.cancel?.().catch?.(() => {});
      throw Object.assign(new Error('媒体下载地址返回重定向，已拒绝'), {
        code: 'MEDIA_REDIRECT_BLOCKED',
        status: 400,
      });
    }
    if (!res.ok) {
      throw new Error(`下载媒体文件失败：HTTP ${res.status}`);
    }
    const contentType = res.headers.get('content-type') || '';
    const normalizedMime = contentType ? contentType.split(';')[0].trim().toLowerCase() : '';
    if (!isAllowedMediaContentType(normalizedMime)) {
      throw Object.assign(new Error(`不支持的远端媒体类型：${normalizedMime}`), {
        code: 'INVALID_MEDIA_TYPE',
        status: 415,
      });
    }
    const rawLen = res.headers.get('content-length');
    if (rawLen !== null && rawLen !== '') {
      const declaredBytes = Number(rawLen);
      if (Number.isFinite(declaredBytes) && declaredBytes > limit) {
        res.body?.cancel?.().catch?.(() => {});
        throw Object.assign(new Error(`远端媒体文件过大（${declaredBytes} 字节，上限 ${limit} 字节）`), {
          code: 'PAYLOAD_TOO_LARGE',
          status: 413,
        });
      }
    }
    if (!res.body) {
      throw new Error('下载媒体文件失败：响应体为空');
    }
    const urlPath = new URL(target.url, 'http://localhost').pathname;
    return writeStreamAsMedia(res.body, {
      filename: urlPath,
      kind,
      projectId,
      mimeType: normalizedMime,
      maxBytes: limit,
      overflowMessage: `远端媒体文件超过大小限制（上限 ${limit} 字节）`,
      emptyMessage: '下载媒体文件失败：内容为空（0 字节）',
    });
  }

  async function getMeta(id) {
    if (!/^[A-Za-z0-9_-]+$/.test(String(id ?? ''))) return null;
    const idx = await loadIndex();
    const entry = idx[id];
    if (!entry) return null;
    const filePath = resolve(join(mediaDir, entry.storedName));
    if (!filePath.startsWith(mediaDirPrefix)) return null;
    return { ...entry, filePath };
  }

  async function statAsset(id) {
    const meta = await getMeta(id);
    if (!meta) return null;
    try {
      const info = await stat(meta.filePath);
      if (!info.isFile()) return null;
      return { ...meta, size: info.size };
    } catch {
      return null;
    }
  }

  function createAssetStream(filePath, range = null) {
    return range
      ? createReadStream(filePath, { start: range.start, end: range.end })
      : createReadStream(filePath);
  }

  async function readAsset(id) {
    const meta = await statAsset(id);
    if (!meta) return null;
    try {
      const data = await readFile(meta.filePath);
      return { ...meta, data };
    } catch {
      return null;
    }
  }

  async function cloneMedia(id, { projectId = '' } = {}) {
    const meta = await getMeta(id);
    if (!meta) return null;
    try {
      const buf = await readFile(meta.filePath);
      const saved = await saveBuffer(buf, {
        filename: meta.filename,
        kind: meta.kind,
        projectId,
        mimeType: meta.mimeType,
      });
      return {
        id: saved.id,
        kind: saved.kind,
        filename: saved.filename,
        mimeType: saved.mimeType,
        bytes: saved.bytes,
        url: saved.url,
      };
    } catch {
      return null;
    }
  }

  async function deleteByProject(projectId, protectedIds = null) {
    const target = String(projectId ?? '').trim();
    if (!target) return 0;
    const protectedSet = protectedIds ? new Set(protectedIds) : null;
    const removedPaths = await mutateIndex((idx) => {
      const paths = [];
      for (const [id, entry] of Object.entries(idx)) {
        if (entry?.projectId !== target) continue;
        if (protectedSet && protectedSet.has(id)) continue;
        const filePath = resolve(join(mediaDir, entry.storedName));
        if (filePath.startsWith(mediaDirPrefix)) paths.push(filePath);
        delete idx[id];
      }
      return paths;
    });
    for (const filePath of removedPaths) {
      await unlink(filePath).catch(() => {});
    }
    return removedPaths.length;
  }

  async function scanDiskFiles() {
    const map = new Map();
    let names = [];
    try {
      names = await readdir(mediaDir);
    } catch {
      return map;
    }
    for (const name of names) {
      if (isTempMediaFile(name) || inFlightStoredNames.has(name)) continue;
      const filePath = resolve(join(mediaDir, name));
      if (!filePath.startsWith(mediaDirPrefix)) continue;
      try {
        const info = await stat(filePath);
        if (info.isFile()) map.set(name, { filePath, size: info.size, mtimeMs: info.mtimeMs });
      } catch {
        // Ignore vanished file
      }
    }
    return map;
  }

  function isWithinGracePeriod(entry, disk, cutoffMs) {
    if (!cutoffMs) return false;
    const createdMs = entry?.createdAt ? Date.parse(entry.createdAt) : NaN;
    if (Number.isFinite(createdMs) && createdMs > cutoffMs) return true;
    if (disk?.mtimeMs && disk.mtimeMs > cutoffMs) return true;
    return false;
  }

  async function getStorageStats(protectedIds = null, { minAgeMs = 0 } = {}) {
    const protectedSet = protectedIds ? new Set(protectedIds) : new Set();
    const ageMs = Math.max(0, Number(minAgeMs) || 0);
    return serializedIndex(async () => {
      const cutoffMs = ageMs > 0 ? (Date.now() - ageMs) : 0;
      const idx = await loadIndex();
      const diskFiles = await scanDiskFiles();
      const indexedNames = new Set();

      let totalFiles = 0;
      let totalBytes = 0;
      let protectedFiles = 0;
      let protectedBytes = 0;
      let orphanFiles = 0;
      let orphanBytes = 0;

      for (const [id, entry] of Object.entries(idx)) {
        const storedName = String(entry?.storedName || '');
        if (storedName) indexedNames.add(storedName);
        const disk = storedName ? diskFiles.get(storedName) : null;
        const bytes = disk ? disk.size : Math.max(0, Number(entry?.bytes) || 0);
        totalFiles += 1;
        totalBytes += bytes;
        if (protectedSet.has(id) || isWithinGracePeriod(entry, disk, cutoffMs)) {
          protectedFiles += 1;
          protectedBytes += bytes;
        } else {
          orphanFiles += 1;
          orphanBytes += bytes;
        }
      }

      for (const [name, info] of diskFiles.entries()) {
        if (indexedNames.has(name)) continue;
        totalFiles += 1;
        totalBytes += info.size;
        if (cutoffMs && info.mtimeMs > cutoffMs) {
          protectedFiles += 1;
          protectedBytes += info.size;
        } else {
          orphanFiles += 1;
          orphanBytes += info.size;
        }
      }

      return {
        totalFiles,
        totalBytes,
        protectedFiles,
        protectedBytes,
        orphanFiles,
        orphanBytes,
      };
    });
  }

  async function pruneOrphanMedia(protectedIds = null, { minAgeMs = 0 } = {}) {
    const protectedSet = protectedIds ? new Set(protectedIds) : new Set();
    const ageMs = Math.max(0, Number(minAgeMs) || 0);
    const toRemove = await serializedIndex(async () => {
      await ensureDir();
      const cutoffMs = ageMs > 0 ? (Date.now() - ageMs) : 0;
      const idx = await loadIndex();
      const diskFiles = await scanDiskFiles();
      const indexedNames = new Set();
      const targets = [];
      let indexChanged = false;

      for (const [id, entry] of Object.entries(idx)) {
        const storedName = String(entry?.storedName || '');
        if (storedName) indexedNames.add(storedName);
        const disk = storedName ? diskFiles.get(storedName) : null;
        if (protectedSet.has(id) || isWithinGracePeriod(entry, disk, cutoffMs)) continue;
        const filePath = storedName ? resolve(join(mediaDir, storedName)) : '';
        const bytes = disk ? disk.size : Math.max(0, Number(entry?.bytes) || 0);
        targets.push({
          filePath: filePath && filePath.startsWith(mediaDirPrefix) ? filePath : '',
          bytes,
        });
        delete idx[id];
        indexChanged = true;
      }

      for (const [name, info] of diskFiles.entries()) {
        if (indexedNames.has(name)) continue;
        if (cutoffMs && info.mtimeMs > cutoffMs) continue;
        targets.push({ filePath: info.filePath, bytes: info.size });
      }

      if (indexChanged) {
        indexCache = idx;
        await atomicWriteJson(indexPath, idx);
      }
      return targets;
    });

    let removedFiles = 0;
    let freedBytes = 0;
    for (const item of toRemove) {
      let removed = true;
      if (item.filePath) {
        try {
          await unlink(item.filePath);
        } catch (err) {
          if (err?.code !== 'ENOENT') removed = false;
        }
      }
      if (removed) {
        removedFiles += 1;
        freedBytes += item.bytes;
      }
    }

    const after = await getStorageStats(protectedSet, { minAgeMs: ageMs });
    return {
      removedFiles,
      freedBytes,
      remainingFiles: after.totalFiles,
      remainingBytes: after.totalBytes,
    };
  }

  function mediaDirPath() {
    return mediaDir;
  }

  return {
    mediaDirPath,
    saveBuffer,
    saveFromStream,
    saveFromLocalPath,
    saveFromUrl,
    cloneMedia,
    getMeta,
    statAsset,
    createAssetStream,
    readAsset,
    deleteByProject,
    getStorageStats,
    pruneOrphanMedia,
  };
}
