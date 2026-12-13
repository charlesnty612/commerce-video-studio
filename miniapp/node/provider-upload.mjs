import { readFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';

import { decodeHostConnectorValue } from './host-connector-value.mjs';

const INVENTORY_TTL_MS = 60_000;
const UPLOAD_TIMEOUT_MS = 120_000;

const MIME_BY_EXT = {
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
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

function mimeTypeFor(filePath) {
  return MIME_BY_EXT[extname(String(filePath ?? '')).toLowerCase()] ?? 'application/octet-stream';
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Build a combined AbortSignal compatible with both Node 18 and Node 20+.
 */
export function createUploadSignal(parentSignal, timeoutMs) {
  if (!parentSignal) {
    return { signal: AbortSignal.timeout(timeoutMs), cleanup: () => {} };
  }
  if (typeof AbortSignal.any === 'function') {
    return {
      signal: AbortSignal.any([parentSignal, AbortSignal.timeout(timeoutMs)]),
      cleanup: () => {},
    };
  }
  const controller = new AbortController();
  const onParentAbort = () => {
    controller.abort(parentSignal.reason ?? Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
  };
  if (parentSignal.aborted) {
    onParentAbort();
    return { signal: controller.signal, cleanup: () => {} };
  }
  parentSignal.addEventListener('abort', onParentAbort, { once: true });
  const timer = setTimeout(() => {
    controller.abort(Object.assign(new Error('The operation timed out'), { name: 'TimeoutError' }));
  }, timeoutMs);
  timer.unref?.();
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal.removeEventListener('abort', onParentAbort);
    },
  };
}

function parseSignedUpload(value) {
  let raw = value;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      raw = null;
    }
  }
  if (isRecord(raw) && typeof raw.result_json === 'string') {
    try {
      const inner = JSON.parse(raw.result_json);
      if (isRecord(inner)) raw = inner;
    } catch {
      // Keep outer object.
    }
  }
  if (!isRecord(raw)) throw new Error('provider 没有返回可用的上传表单');
  if (raw.code !== undefined && Number(raw.code) !== 0) {
    throw new Error(raw.message ? `上传凭证申请被拒绝：${raw.message}` : '上传凭证申请被拒绝');
  }
  const uploadHost = typeof raw.upload_host === 'string' ? raw.upload_host.trim() : '';
  const tempUrl = typeof raw.temp_url === 'string' ? raw.temp_url.trim() : '';
  if (!uploadHost || !tempUrl) throw new Error('provider 返回的上传表单不完整');

  const loopback = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/i.test(uploadHost);
  if (!uploadHost.startsWith('https://') && !loopback) {
    throw new Error('provider 返回的上传地址不是安全的 https');
  }
  const fields = isRecord(raw.fields) ? raw.fields : {};
  const normalized = {};
  for (const [key, item] of Object.entries(fields)) {
    if (typeof item === 'string') normalized[key] = item;
  }
  return {
    uploadHost,
    tempUrl,
    fields: normalized,
    fileFieldName: typeof raw.file_field_name === 'string' && raw.file_field_name ? raw.file_field_name : 'file',
    maxBytes: Number.isFinite(Number(raw.max_bytes)) ? Number(raw.max_bytes) : null,
  };
}

/**
 * Upload local media files to temporary provider-accessible URLs via matrix `upload_temp_url`.
 */
export function createProviderUploader(context, options = {}) {
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : UPLOAD_TIMEOUT_MS;
  let inventory = null;
  let inventoryAt = 0;

  function connector() {
    return context.connector ?? context.hostConnector ?? null;
  }

  async function listTools(force = false) {
    const api = connector();
    if (!api) return [];
    const now = Date.now();
    if (!force && inventory && now - inventoryAt < INVENTORY_TTL_MS) return inventory;
    try {
      const result = await api.list();
      inventory = Array.isArray(result?.tools) ? result.tools : [];
      inventoryAt = now;
    } catch {
      inventory = [];
      inventoryAt = 0;
    }
    return inventory;
  }

  async function findTool(suffix, force = false) {
    const tools = await listTools(force);
    return (
      tools.find((item) => item?.name === suffix)
      ?? tools.find((item) => new RegExp(`(^|_)${suffix}$`).test(item?.name ?? ''))
      ?? null
    );
  }

  async function available() {
    return Boolean(await findTool('upload_temp_url'));
  }

  async function upload(localPath) {
    const api = connector();
    if (!api) return null;
    const tool = await findTool('upload_temp_url');
    if (!tool) return null;
    const filename = basename(String(localPath ?? '')) || 'file';
    const mimeType = mimeTypeFor(localPath);

    let result;
    try {
      result = await api.call(
        tool.toolRef,
        { filename, mime_type: mimeType },
        { signal: context.signal },
      );
    } catch (error) {
      throw Object.assign(
        new Error(`上传素材到云端临时空间失败：${error?.message ?? error}`),
        { code: 'PROVIDER_UPLOAD_FAILED' },
      );
    }

    const signed = parseSignedUpload(decodeHostConnectorValue(result?.value));
    const bytes = await readFile(localPath);
    if (signed.maxBytes !== null && bytes.length > signed.maxBytes) {
      throw Object.assign(
        new Error(`文件超过云端单文件上传上限（${Math.round(signed.maxBytes / 1024 / 1024)}MB）`),
        { code: 'PROVIDER_UPLOAD_FAILED' },
      );
    }

    const form = new FormData();
    for (const [key, item] of Object.entries(signed.fields)) form.append(key, item);
    form.append(signed.fileFieldName, new Blob([bytes], { type: mimeType }), filename);

    const { signal, cleanup } = createUploadSignal(context.signal, timeoutMs);

    let response;
    try {
      response = await fetch(signed.uploadHost, {
        method: 'POST',
        body: form,
        signal,
      });
    } catch (error) {
      const stalled = error?.name === 'TimeoutError';
      throw Object.assign(
        new Error(`上传素材失败：${stalled ? '上传超时，请重试' : (error?.message ?? error)}`),
        { code: 'PROVIDER_UPLOAD_FAILED' },
      );
    } finally {
      cleanup();
    }

    if (!response.ok) {
      throw Object.assign(
        new Error(`上传素材失败：HTTP ${response.status}`),
        { code: 'PROVIDER_UPLOAD_FAILED' },
      );
    }
    return { url: signed.tempUrl, tool: tool.name };
  }

  return { available, upload };
}
