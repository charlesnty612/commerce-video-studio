import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { join } from 'node:path';

import { COMPLIANCE_PLATFORMS } from './compliance.mjs';
import { IP_AVATAR_POSES, IP_AVATAR_STYLES } from './ip-avatar.mjs';
import { SUPPORTED_LOCALES } from './localization.mjs';
import { createFfmpeg } from './ffmpeg.mjs';
import { DEFAULT_POST_PRODUCTION, SAFE_ZONE_PRESETS, SUBTITLE_FONTS, SUBTITLE_STYLES, TRANSITION_TYPES } from './post-production.mjs';
import { SFX_PRESETS } from './audio-fx.mjs';
import { createMatrixClient, VIDEO_TIERS } from './matrix-client.mjs';
import { createMediaStore, parseByteRange } from './media-store.mjs';
import { handleMcpRequest, MCP_PATH } from './mcp.mjs';
import { createPipeline } from './pipeline.mjs';
import { createBatchManager } from './batch.mjs';
import { createProviderUploader } from './provider-upload.mjs';
import { createStore } from './store.mjs';
import { createScheduler } from './scheduler.mjs';
import { handleV3ExtensionRoutes } from './routes/v3-extensions.mjs';
import { handleV34DramaRoutes } from './routes/v34-drama.mjs';

const SURFACE_PATH = '/studio';
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const RAW_BODY_PATHS = new Set(['/api/media/upload']);
const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const SECURITY_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "connect-src 'self'",
  "frame-ancestors 'self'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

function applySecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', SECURITY_CSP);
}

function normalizeIpHost(rawHost) {
  const host = String(rawHost ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return '';
  if (isIP(host) !== 6) return host;
  try {
    return new URL(`http://[${host}]/`).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return host;
  }
}

function isLoopbackIpv4Address(host) {
  if (isIP(host) !== 4) return false;
  return host.split('.')[0] === '127';
}

function isLoopbackIpv6Address(host) {
  if (host === '::1') return true;
  // IPv4 映射回环：::ffff:127.0.0.0/104（规范化后形如 ::ffff:7f00:1）。
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (!mapped) return false;
  return (Number.parseInt(mapped[1], 16) >> 8) === 0x7f;
}

function isLoopbackHostValue(host) {
  const normalized = normalizeIpHost(host);
  if (!normalized) return false;
  if (normalized === 'localhost') return true;
  if (isLoopbackIpv4Address(normalized)) return true;
  return isIP(normalized) === 6 && isLoopbackIpv6Address(normalized);
}

/** 仅接受实际绑定的 IP 地址（server.address().address），主机名别名一律返回 false。 */
export function isLoopbackListenHost(host) {
  const normalized = normalizeIpHost(host);
  if (!normalized) return false;
  if (isLoopbackIpv4Address(normalized)) return true;
  return isIP(normalized) === 6 && isLoopbackIpv6Address(normalized);
}

function extractHostHeaderName(hostHeader) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return '';
  if (isIP(raw) === 6) return raw;
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    if (end < 0) return '';
    const rest = raw.slice(end + 1);
    if (rest && !/^:\d*$/.test(rest)) return '';
    return raw.slice(1, end);
  }
  const match = /^([^:]+)(?::\d*)?$/.exec(raw);
  if (!match) return '';
  return match[1].replace(/\.+$/, '');
}

/** 规范化同源比较用的主机名：小写、去尾点、IPv6 经 URL 压缩为规范写法。 */
function normalizeHostnameForCompare(rawHostname) {
  const value = normalizeIpHost(rawHostname);
  if (!value) return '';
  if (isIP(value) === 6) return value;
  const hostname = value.replace(/\.+$/, '');
  if (!hostname || hostname.includes(':')) return '';
  return hostname;
}

/** 规范化端口：缺省端口按协议补 80 / 443。 */
function normalizeComparePort(rawPort, protocol) {
  const text = String(rawPort ?? '').trim();
  if (!text) return protocol === 'https:' ? '443' : '80';
  if (!/^\d+$/.test(text)) return '';
  const port = Number(text);
  if (!Number.isInteger(port) || port < 0 || port > 65535) return '';
  return String(port);
}

/** 把 Host 头（或 URL.host）拆成 { hostname, port }，处理 IPv6 方括号与缺省端口。 */
function splitHostAndPort(rawHost, protocol) {
  const value = String(rawHost ?? '').trim().toLowerCase();
  if (!value) return null;
  let hostnamePart = '';
  let portPart = '';
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end < 0) return null;
    hostnamePart = value.slice(1, end);
    const rest = value.slice(end + 1);
    if (rest && !/^:\d*$/.test(rest)) return null;
    portPart = rest.slice(1);
  } else if (isIP(value) === 6) {
    hostnamePart = value;
  } else {
    const match = /^([^:]+)(?::(\d*))?$/.exec(value);
    if (!match) return null;
    hostnamePart = match[1];
    portPart = match[2] ?? '';
  }
  const hostname = normalizeHostnameForCompare(hostnamePart);
  const port = normalizeComparePort(portPart, protocol);
  if (!hostname || !port) return null;
  return { hostname, port };
}

/** Origin 与 Host 走同一套 hostname/port 规范化后比较；无 Origin 头不拦截。 */
function originMatchesHost(originHeader, hostHeader) {
  if (originHeader === undefined) return true;
  if (!hostHeader) return false;
  let originUrl;
  try {
    originUrl = new URL(String(originHeader).trim());
  } catch {
    return false;
  }
  if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return false;
  const originHost = {
    hostname: normalizeHostnameForCompare(originUrl.hostname),
    port: normalizeComparePort(originUrl.port, originUrl.protocol),
  };
  const requestHost = splitHostAndPort(hostHeader, originUrl.protocol);
  if (!originHost.hostname || !originHost.port || !requestHost) return false;
  return originHost.hostname === requestHost.hostname && originHost.port === requestHost.port;
}

function requestHasBody(req) {
  const te = req.headers['transfer-encoding'];
  if (te !== undefined && String(te).trim() !== '') return true;
  const cl = req.headers['content-length'];
  if (cl === undefined || cl === null || String(cl).trim() === '') return false;
  const n = Number(cl);
  if (!Number.isFinite(n)) return true;
  return n > 0;
}

/** 集中的请求入口守卫：防跨站 Origin、防 DNS 重绑定 Host 与跨站表单式非 JSON 写请求。 */
function checkRequestGuard(req, listenHost) {
  const hostHeader = req.headers.host;
  if (req.headers.origin !== undefined && !originMatchesHost(req.headers.origin, hostHeader)) {
    return { status: 403, code: 'FORBIDDEN_ORIGIN', error: '跨站请求已拒绝（Origin 与 Host 不一致）' };
  }
  if (isLoopbackListenHost(listenHost)) {
    const hostName = extractHostHeaderName(hostHeader);
    if (!isLoopbackHostValue(hostName)) {
      return { status: 403, code: 'FORBIDDEN_HOST', error: 'Host 校验失败，已拒绝非本机 Host 请求' };
    }
  }
  const method = String(req.method || '').toUpperCase();
  if (BODY_METHODS.has(method) && requestHasBody(req)) {
    let pathname = '';
    try {
      pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    } catch {
      pathname = '';
    }
    if (!RAW_BODY_PATHS.has(pathname)) {
      const contentType = String(req.headers['content-type'] || '').trim().toLowerCase();
      if (!contentType.startsWith('application/json')) {
        return { status: 415, code: 'UNSUPPORTED_MEDIA_TYPE', error: '请求 Content-Type 必须为 application/json' };
      }
    }
  }
  return null;
}


const TERMINAL_JOB_STATUSES = new Set(['completed', 'failed', 'cancelled', 'canceled', 'done', 'error', 'succeeded', 'success']);

function isInFlightJobStatus(job) {
  if (!job) return false;
  const status = String(job.status ?? '').trim().toLowerCase();
  if (!status) return false;
  return !TERMINAL_JOB_STATUSES.has(status);
}

/** 与前端 helpers.js 的 deriveProjectStatus/activeJobOf 保持一致：done > running（含同项目其它在飞作业）> failed > unknown > draft。 */
function deriveProjectStatusForFilter(project, jobById, jobs) {
  if (!project) return 'draft';
  if (project.outputVideo) return 'done';
  const job = project.latestJobId ? (jobById.get(project.latestJobId) ?? null) : null;
  const inFlight = isInFlightJobStatus(job)
    ? job
    : (Array.isArray(jobs) ? jobs.find((item) => item?.projectId === project.id && isInFlightJobStatus(item)) : null);
  if (inFlight) return 'running';
  if (String(job?.status ?? '').trim().toLowerCase() === 'failed') return 'failed';
  if (!job && project.latestJobId) return 'unknown';
  return 'draft';
}

export const CLIENT_FILES = new Map([
  ['/styles.css', { file: 'styles.css', type: 'text/css; charset=utf-8' }],
  ['/drama.css', { file: 'drama.css', type: 'text/css; charset=utf-8' }],
  ['/js/main.js', { file: 'js/main.js', type: 'text/javascript; charset=utf-8' }],
  ['/js/state.js', { file: 'js/state.js', type: 'text/javascript; charset=utf-8' }],
  ['/js/api.js', { file: 'js/api.js', type: 'text/javascript; charset=utf-8' }],
  ['/js/helpers.js', { file: 'js/helpers.js', type: 'text/javascript; charset=utf-8' }],
  ['/js/views-home.js', { file: 'js/views-home.js', type: 'text/javascript; charset=utf-8' }],
  ['/js/views-drama.js', { file: 'js/views-drama.js', type: 'text/javascript; charset=utf-8' }],
  ['/js/views-works.js', { file: 'js/views-works.js', type: 'text/javascript; charset=utf-8' }],
  ['/js/views-step1.js', { file: 'js/views-step1.js', type: 'text/javascript; charset=utf-8' }],
  ['/js/views-step2.js', { file: 'js/views-step2.js', type: 'text/javascript; charset=utf-8' }],
  ['/js/views-step3.js', { file: 'js/views-step3.js', type: 'text/javascript; charset=utf-8' }],
]);

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(payload ?? null));
}

function sendText(res, status, body, type) {
  res.writeHead(status, {
    'content-type': type,
    'cache-control': 'no-store',
  });
  res.end(body);
}

function sendMediaFile(res, mediaStore, asset, downloadName = '', rangeHeader = '') {
  const total = Number(asset.size ?? 0);
  const headers = {
    'content-type': asset.mimeType,
    'content-length': total,
    'cache-control': 'no-store',
    'accept-ranges': 'bytes',
  };
  if (downloadName) {
    const safe = String(downloadName).replace(/[\r\n"\\]/g, '').trim();
    if (safe) {
      headers['content-disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(safe)}`;
    }
  }
  const range = parseByteRange(rangeHeader, total);
  if (range === 'unsatisfiable') {
    res.writeHead(416, { 'content-range': `bytes */${total}`, 'accept-ranges': 'bytes' });
    return res.end();
  }
  if (range) {
    headers['content-length'] = range.end - range.start + 1;
    headers['content-range'] = `bytes ${range.start}-${range.end}/${total}`;
    res.writeHead(206, headers);
  } else {
    res.writeHead(200, headers);
  }
  const stream = mediaStore.createAssetStream(asset.filePath, range);
  stream.on('error', () => {
    if (!res.writableEnded) res.destroy();
  });
  res.on('close', () => {
    if (!stream.destroyed) stream.destroy();
  });
  stream.pipe(res);
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_JSON_BYTES) {
      throw Object.assign(new Error('请求体过大'), { code: 'INVALID_ARGUMENTS', status: 413 });
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('请求体不是合法 JSON'), { code: 'INVALID_ARGUMENTS', status: 400 });
  }
}

/**
 * MiniApp Node entry point. Listens on `context.listen` before resolving and returns `{ dispose }`.
 */
export async function start(context) {
  const store = createStore(context.dataDir);
  const mediaStore = createMediaStore(context.dataDir);
  const ffmpeg = createFfmpeg(context);
  const matrix = createMatrixClient(context, mediaStore);
  const uploader = createProviderUploader(context);
  const pipeline = createPipeline({ context, store, mediaStore, matrix, uploader, ffmpeg });
  const batchManager = createBatchManager({ store, pipeline, emit: pipeline.emit });
  const scheduler = createScheduler({ dataDir: context.dataDir, pipeline, batchManager, emit: pipeline.emit });

  const assetCache = new Map();

  async function readAsset(name) {
    const filePath = join(context.pluginRoot, 'miniapp', 'client', name);
    const info = await stat(filePath);
    const cached = assetCache.get(name);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
      return cached.data;
    }
    const data = await readFile(filePath);
    assetCache.set(name, { mtimeMs: info.mtimeMs, size: info.size, data });
    return data;
  }

  async function clientBuildHash() {
    try {
      const hash = createHash('sha256');
      hash.update(await readAsset('index.html'));
      for (const entry of CLIENT_FILES.values()) {
        hash.update(await readAsset(entry.file));
      }
      return hash.digest('hex').slice(0, 10);
    } catch {
      return 'dev';
    }
  }

  async function renderHtml() {
    const build = await clientBuildHash();
    const html = (await readAsset('index.html')).toString('utf8');
    return html
      .replace('./styles.css', `./styles.css?v=${build}`)
    .replace('./drama.css', `./drama.css?v=${build}`)
      .replace('./js/main.js', `./js/main.js?v=${build}`)
      ;
  }

  async function handleRoute(req, res) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;

    // 1. Page and static assets
    if ((path === SURFACE_PATH || path === '/' || path === `${SURFACE_PATH}/`) && req.method === 'GET') {
      const html = await renderHtml();
      return sendText(res, 200, html, 'text/html; charset=utf-8');
    }

    const clientFile = CLIENT_FILES.get(path)
      ?? (path.startsWith(`${SURFACE_PATH}/`) ? CLIENT_FILES.get(path.slice(SURFACE_PATH.length)) : null);
    if (clientFile && req.method === 'GET') {
      const data = await readAsset(clientFile.file);
      return sendText(res, 200, data, clientFile.type);
    }

    // 2. Managed MCP endpoint
    if (path === MCP_PATH) {
      const body = req.method === 'POST' ? await readJsonBody(req) : null;
      return handleMcpRequest(req, res, body, { context, store, pipeline, batchManager, scheduler });
    }

    // 3. Server-Sent Events stream for real-time job/project sync
    if (path === '/api/events' && req.method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      });
      res.write('event: connected\ndata: {"ok":true}\n\n');
      const unsub = pipeline.subscribeSse(res);
      req.on('close', unsub);
      return;
    }

    // 4. Bootstrap & discovery endpoints
    if (path === '/api/bootstrap' && req.method === 'GET') {
      const [scenes, presets, customTemplates, assets, projects, jobs, batches, caps, ff, ffCaps] = await Promise.all([
        pipeline.loadScenes(),
        pipeline.loadPresets(),
        store.listCustomTemplates(),
        store.listAssets(),
        store.listProjects(),
        store.listJobs(),
        batchManager.listBatches(),
        matrix.inspectCapabilities(),
        ffmpeg.checkAvailable(),
        ffmpeg.checkCapabilities(),
      ]);
      return sendJson(res, 200, {
        scenes,
        presets,
        customTemplates,
        assets,
        compliancePlatforms: COMPLIANCE_PLATFORMS,
        ipAvatarStyles: IP_AVATAR_STYLES,
        ipAvatarPoses: IP_AVATAR_POSES,
        supportedLocales: SUPPORTED_LOCALES,
        projects,
        jobs,
        batches,
        tiers: VIDEO_TIERS,
        postProductionOptions: {
          defaults: DEFAULT_POST_PRODUCTION,
          subtitleStyles: Object.values(SUBTITLE_STYLES).map(({ id, label }) => ({ id, label })),
          safeZonePresets: Object.values(SAFE_ZONE_PRESETS).map(({ id, label }) => ({ id, label })),
          subtitleFonts: SUBTITLE_FONTS,
          sfxPresets: SFX_PRESETS,
          transitions: TRANSITION_TYPES,
        },
        capabilities: {
          agentAvailable: Boolean(context.agent),
          ...caps,
          ffmpegAvailable: ff.available,
          ffmpegReason: ff.reason ?? null,
          ffmpegFilters: ffCaps,
        },
      });
    }

    if (path === '/api/scenes' && req.method === 'GET') {
      return sendJson(res, 200, { scenes: await pipeline.loadScenes() });
    }

    if (path === '/api/presets' && req.method === 'GET') {
      return sendJson(res, 200, {
        presets: await pipeline.loadPresets(),
        customTemplates: await store.listCustomTemplates(),
      });
    }

    // 5. Custom templates CRUD
    // 5.5 Reusable asset library (product / model / brand)
    if (path === '/api/assets/export' && req.method === 'GET') {
      const bundle = await pipeline.exportAssetsBundle();
      return sendJson(res, 200, { ok: true, ...bundle });
    }
    if (path === '/api/assets/import' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const result = await pipeline.importAssetsBundle(body ?? {});
      return sendJson(res, 200, result);
    }
    if (path === '/api/assets' && req.method === 'GET') {
      const type = url.searchParams.get('type') || '';
      return sendJson(res, 200, { assets: await pipeline.listAssets(type) });
    }
    if (path === '/api/assets' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const asset = await pipeline.saveAsset(body);
      return sendJson(res, 200, { asset });
    }
    const assetIdMatch = /^\/api\/assets\/([A-Za-z0-9_-]+)$/.exec(path);
    if (assetIdMatch && req.method === 'PUT') {
      const body = await readJsonBody(req);
      const asset = await pipeline.updateAsset(assetIdMatch[1], body ?? {});
      return sendJson(res, 200, { asset });
    }
    if (assetIdMatch && req.method === 'DELETE') {
      const ok = await pipeline.deleteAsset(assetIdMatch[1]);
      return sendJson(res, 200, { ok });
    }

    if (path === '/api/templates' && req.method === 'GET') {
      return sendJson(res, 200, { templates: await store.listCustomTemplates() });
    }
    if (path === '/api/templates' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const project = body.projectId ? await store.getProject(body.projectId) : null;
      const scenes = await pipeline.loadScenes();
      const scene = scenes.find((s) => s.id === (body.sceneId || project?.sceneId)) ?? scenes[0];
      const tpl = await store.saveCustomTemplate({
        id: `tpl_${Date.now().toString(36)}`,
        title: String(body.title || project?.title || `${project?.productName || '我的'}带货模板`).trim(),
        category: scene.name,
        sceneId: scene.id,
        badge: '我的模板',
        duration: Number(body.duration || project?.duration || scene.defaultDuration),
        rhythmTags: [scene.name, '私藏模板'],
        coverGradient: 'linear-gradient(135deg, #FF7A2F 0%, #FFB067 100%)',
        coverEmoji: '⭐',
        sampleProduct: project?.productName || body.sampleProduct || '',
        sampleSellingPoints: project?.sellingPoints || body.sampleSellingPoints || [],
        sampleAudience: project?.targetAudience || body.sampleAudience || '',
        sampleHooks: project?.hooks || body.sampleHooks || [],
        shotTemplates: (project?.shots || body.shotTemplates || []).map((s) => ({
          role: s.role,
          seconds: s.seconds,
          visualCn: s.visualCn,
          voiceover: s.voiceover,
          onScreenText: s.onScreenText,
        })),
      });
      return sendJson(res, 200, { template: tpl });
    }
    const tplMatch = /^\/api\/templates\/([A-Za-z0-9_-]+)$/.exec(path);
    if (tplMatch && req.method === 'DELETE') {
      const deleted = await store.deleteCustomTemplate(tplMatch[1]);
      return sendJson(res, 200, { ok: deleted });
    }

    // 5.8 Voiceover TTS preview
    if (path === '/api/tts/preview' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const result = await pipeline.previewVoiceover(body);
      return sendJson(res, 200, result);
    }

    // 5.9 Digital Human IP studio (v2.4)
    if (path === '/api/ip-avatars/styles' && req.method === 'GET') {
      return sendJson(res, 200, { styles: IP_AVATAR_STYLES, poses: IP_AVATAR_POSES });
    }
    if (path === '/api/ip-avatars/generate' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const result = await pipeline.generateIpAvatar(body ?? {});
      return sendJson(res, 200, result);
    }

    // 6. Media upload & Range-enabled playback/download
    if (path === '/api/media/upload' && req.method === 'POST') {
      const filename = url.searchParams.get('filename') || 'upload.bin';
      const kind = url.searchParams.get('kind') || 'image';
      const projectId = url.searchParams.get('projectId') || '';
      // 直接流式落盘：避免把最大 256MB 的请求体整包 Buffer.concat 到内存。
      const saved = await mediaStore.saveFromStream(req, { filename, kind, projectId });
      return sendJson(res, 200, {
        media: {
          id: saved.id,
          kind: saved.kind,
          filename: saved.filename,
          mimeType: saved.mimeType,
          bytes: saved.bytes,
          url: saved.url,
        },
      });
    }

    const mediaMatch = /^\/api\/media\/([A-Za-z0-9_-]+)$/.exec(path);
    if (mediaMatch && req.method === 'GET') {
      const asset = await mediaStore.statAsset(mediaMatch[1]);
      if (!asset) return sendJson(res, 404, { error: '媒体文件不存在' });
      const dl = url.searchParams.get('download') || '';
      return sendMediaFile(res, mediaStore, asset, dl, req.headers.range ?? '');
    }

    // 7. Projects CRUD & pipeline actions
    if (path === '/api/projects' && req.method === 'GET') {
      const [allProjects, jobs] = await Promise.all([store.listProjects(), store.listJobs()]);
      const q = (url.searchParams.get('q') || '').trim().toLowerCase();
      const sceneFilter = (url.searchParams.get('scene') || '').trim();
      const platformFilter = (url.searchParams.get('platform') || '').trim().toLowerCase();
      const statusFilter = (url.searchParams.get('status') || '').trim().toLowerCase();
      const campaignFilter = (url.searchParams.get('campaignId') || '').trim();
      const jobById = new Map(jobs.map((j) => [j.id, j]));
      const filtered = allProjects.filter((proj) => {
        if (q) {
          const sellingPointsText = Array.isArray(proj.sellingPoints)
            ? proj.sellingPoints.join(' ')
            : (typeof proj.sellingPoints === 'string' ? proj.sellingPoints : '');
          const hay = `${proj.title || ''} ${proj.productName || ''} ${sellingPointsText} ${proj.campaignName || ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        if (sceneFilter && proj.sceneId !== sceneFilter) return false;
        if (platformFilter && (proj.targetPlatform || 'douyin').toLowerCase() !== platformFilter) return false;
        if (campaignFilter && (proj.campaignId || '') !== campaignFilter) return false;
        if (statusFilter) {
          const derived = deriveProjectStatusForFilter(proj, jobById, jobs);
          if (derived !== statusFilter) return false;
        }
        return true;
      });
      return sendJson(res, 200, { projects: filtered, totalCount: allProjects.length, jobs });
    }

    if (path === '/api/projects/bulk-delete' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const result = await pipeline.bulkDeleteProjects(body?.projectIds, {
        pruneOrphanMedia: body?.pruneOrphanMedia !== false,
      });
      return sendJson(res, 200, result);
    }

    if (path === '/api/projects' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const project = body?.useViralDna ? await pipeline.createProjectWithViralDna(body) : await pipeline.createProject(body);
      return sendJson(res, 200, { project });
    }

    const projMatch = /^\/api\/projects\/([A-Za-z0-9_-]+)$/.exec(path);
    if (projMatch) {
      const id = projMatch[1];
      if (req.method === 'GET') {
        const project = await store.getProject(id);
        if (!project) return sendJson(res, 404, { error: '项目不存在' });
        const job = project.latestJobId ? await store.getJob(project.latestJobId) : null;
        return sendJson(res, 200, { project, job });
      }
      if (req.method === 'PUT') {
        const body = await readJsonBody(req);
        const project = await pipeline.updateScript(id, body);
        return sendJson(res, 200, { project });
      }
      if (req.method === 'DELETE') {
        const ok = await pipeline.deleteProject(id);
        return sendJson(res, 200, { ok });
      }
    }

    const actionMatch = /^\/api\/projects\/([A-Za-z0-9_-]+)\/([a-z-]+)$/.exec(path);
    if (actionMatch && req.method === 'POST') {
      const [, projectId, action] = actionMatch;
      const body = await readJsonBody(req);

      if (action === 'analyze-product') {
        const result = await pipeline.analyzeProduct(projectId);
        return sendJson(res, 200, result);
      }
      if (action === 'analyze-reference') {
        const { warnings, ...project } = (await pipeline.analyzeReferenceVideo(projectId, body.mediaId)) || {};
        return sendJson(res, 200, { project, warnings: Array.isArray(warnings) ? warnings : [] });
      }
      if (action === 'generate-script') {
        const project = await pipeline.generateScript(projectId, body);
        return sendJson(res, 200, { project });
      }
      if (action === 'apply-pitch') {
        const project = await pipeline.applyCreativePitch(projectId, body);
        return sendJson(res, 200, { project });
      }
      if (action === 'lock-frame') {
        const project = await pipeline.generateLockFrame(projectId, { slot: body.slot || 'first' });
        return sendJson(res, 200, { project });
      }
      if (action === 'generate-video') {
        const job = await pipeline.startVideoGeneration(projectId, {
          tier: body.tier,
          productionMode: body.productionMode,
        });
        return sendJson(res, 200, { job });
      }
      if (action === 'reassemble') {
        const result = await pipeline.reassembleMultiShot(projectId);
        return sendJson(res, 200, { ok: true, job: result.job, project: result.project });
      }
      if (action === 'ab-variants') {
        const result = await pipeline.generateAbHookVariants(projectId, {
          hookIndices: Array.isArray(body.hookIndices) ? body.hookIndices : undefined,
        });
        return sendJson(res, 200, { job: result.job, project: result.project });
      }
      if (action === 'apply-asset') {
        const result = await pipeline.applyAssetToProject(projectId, body.assetId);
        return sendJson(res, 200, result);
      }
      if (action === 'bind-ip-avatar') {
        const result = await pipeline.bindIpAvatar(projectId, body ?? {});
        return sendJson(res, 200, result);
      }
      if (action === 'compliance-fix') {
        const project = await pipeline.fixProjectCompliance(projectId);
        return sendJson(res, 200, { project });
      }
      if (action === 'rerender-post') {
        const result = await pipeline.rerenderPostProduction(projectId, body);
        return sendJson(res, 200, { ok: true, job: result.job, project: result.project });
      }
      if (action === 'transcode-ratio') {
        const result = await pipeline.transcodeProjectRatio(projectId, {
          ratio: body.ratio || '1:1',
          fitMode: body.fitMode || 'blur_pad',
        });
        return sendJson(res, 200, result);
      }
      if (action === 'cover-frame') {
        const result = await pipeline.extractCustomCoverFrame(projectId, body);
        return sendJson(res, 200, result);
      }
      if (action === 'localize') {
        const result = await pipeline.localizeProject(projectId, {
          targetLang: body.targetLang || body.lang || 'en',
          voiceId: body.voiceId,
          voiceEmotion: body.voiceEmotion,
        });
        return sendJson(res, 200, result);
      }
      if (action === 'carousel-cards') {
        const result = await pipeline.generateCarouselCards(projectId, {
          count: body?.count,
          theme: body?.theme,
        });
        return sendJson(res, 200, result);
      }
      if (action === 'shots') {
        const project = await pipeline.addShot(projectId, body ?? {});
        return sendJson(res, 200, { project });
      }
      if (action === 'clone') {
        const result = await pipeline.cloneProject(projectId, { title: body.title || '' });
        return sendJson(res, 200, result);
      }
      if (action === 'clone-winner') {
        const result = await pipeline.cloneWinnerProject(projectId, {
          variantTag: body.variantTag || '',
        });
        return sendJson(res, 200, result);
      }
      if (action === 'qc') {
        const result = await pipeline.runProjectQc(projectId);
        return sendJson(res, 200, result);
      }
      if (action === 'export-copy') {
        const project = await store.getProject(projectId);
        if (!project) return sendJson(res, 404, { error: '项目不存在' });
        const copyText = [
          `标题：${project.publishCopy?.title || project.title}`,
          `话题：${(project.publishCopy?.hashtags || []).join(' ')}`,
          `挂车引导：${project.publishCopy?.cta || ''}`,
          '',
          '口播全稿：',
          ...(project.shots || []).map((s, i) => `${i + 1}. [${s.seconds}s] ${s.voiceover}`),
        ].join('\n');
        return sendJson(res, 200, { copyText });
      }
    }

    const metricsMatch = /^\/api\/projects\/([A-Za-z0-9_-]+)\/metrics$/.exec(path);
    if (metricsMatch && req.method === 'PUT') {
      const [, projectId] = metricsMatch;
      const body = await readJsonBody(req);
      const result = await pipeline.updateProjectMetrics(projectId, body);
      return sendJson(res, 200, result);
    }

    const shotDelMatch = /^\/api\/projects\/([A-Za-z0-9_-]+)\/shots\/([A-Za-z0-9_-]+)$/.exec(path);
    if (shotDelMatch && req.method === 'DELETE') {
      const [, projectId, shotId] = shotDelMatch;
      const project = await pipeline.removeShot(projectId, shotId);
      return sendJson(res, 200, { project });
    }

    const shotReorderMatch = /^\/api\/projects\/([A-Za-z0-9_-]+)\/shots\/reorder$/.exec(path);
    if (shotReorderMatch && req.method === 'POST') {
      const [, projectId] = shotReorderMatch;
      const body = await readJsonBody(req);
      const project = await pipeline.reorderShots(projectId, body.shotIds);
      return sendJson(res, 200, { project });
    }

    const shotTrimMatch = /^\/api\/projects\/([A-Za-z0-9_-]+)\/shots\/([A-Za-z0-9_-]+)\/trim$/.exec(path);
    if (shotTrimMatch && req.method === 'PUT') {
      const [, projectId, shotId] = shotTrimMatch;
      const body = await readJsonBody(req);
      const project = await pipeline.trimShot(projectId, shotId, {
        trimStart: body.trimStart,
        trimEnd: body.trimEnd,
      });
      return sendJson(res, 200, { project });
    }

    const shotClipMatch = /^\/api\/projects\/([A-Za-z0-9_-]+)\/shots\/([A-Za-z0-9_-]+)\/clip$/.exec(path);
    if (shotClipMatch && req.method === 'POST') {
      const [, projectId, shotId] = shotClipMatch;
      const body = await readJsonBody(req);
      const result = await pipeline.attachRealClipToShot(projectId, shotId, body);
      return sendJson(res, 200, result);
    }

    const shotRegenerateMatch = /^\/api\/projects\/([A-Za-z0-9_-]+)\/shots\/([A-Za-z0-9_-]+)\/regenerate$/.exec(path);
    if (shotRegenerateMatch && req.method === 'POST') {
      const [, projectId, shotId] = shotRegenerateMatch;
      const body = await readJsonBody(req);
      const result = await pipeline.regenerateSingleShot(projectId, shotId, { tier: body.tier });
      return sendJson(res, 200, { job: result.job, project: result.project });
    }

    const platformCopyMatch = /^\/api\/projects\/([A-Za-z0-9_-]+)\/platform-copy$/.exec(path);
    if (platformCopyMatch && req.method === 'GET') {
      const result = await pipeline.getPlatformCopyPack(platformCopyMatch[1]);
      return sendJson(res, 200, result);
    }

    if (path === '/api/autopilot/campaign' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const result = await pipeline.runAutopilotCampaign(body ?? {});
      return sendJson(res, 200, result);
    }

    if (path === '/api/analytics/summary' && req.method === 'GET') {
      const result = await pipeline.getAnalyticsSummary();
      return sendJson(res, 200, result);
    }
    if (await handleV3ExtensionRoutes({ req, res, path, readJsonBody, sendJson, pipeline, mediaStore, scheduler })) {
      return;
    }
    if (await handleV34DramaRoutes({ req, res, path, readJsonBody, sendJson, pipeline })) {
      return;
    }

    const bundleMatch = /^\/api\/projects\/([A-Za-z0-9_-]+)\/export-bundle$/.exec(path);
    if (bundleMatch && req.method === 'GET') {
      const bundle = await pipeline.exportDeliveryBundle(bundleMatch[1]);
      const encoded = encodeURIComponent(bundle.filename);
      res.writeHead(200, {
        'content-type': 'application/zip',
        'content-length': String(bundle.buffer.length),
        'content-disposition': `attachment; filename="commerce-bundle.zip"; filename*=UTF-8''${encoded}`,
        'cache-control': 'no-store',
      });
      res.end(bundle.buffer);
      return;
    }

    if (path === '/api/batches' && req.method === 'GET') {
      const batches = await batchManager.listBatches();
      return sendJson(res, 200, { batches });
    }

    if (path === '/api/batches/import-csv' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const result = await batchManager.importBatchFromCsv(body ?? {});
      return sendJson(res, 200, { ok: true, ...result });
    }

    if (path === '/api/batches' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const batch = await batchManager.createBatch(body ?? {});
      return sendJson(res, 201, { batch });
    }

    const batchBundleMatch = /^\/api\/batches\/([A-Za-z0-9_-]+)\/export-bundle$/.exec(path);
    if (batchBundleMatch && req.method === 'GET') {
      const bundle = await batchManager.exportBatchBundle(batchBundleMatch[1], { mediaStore });
      const safeName = encodeURIComponent(bundle.filename);
      res.writeHead(200, {
        'content-type': 'application/zip',
        'content-length': String(bundle.buffer.length),
        'content-disposition': `attachment; filename="commerce-batch.zip"; filename*=UTF-8''${safeName}`,
        'cache-control': 'no-store',
      });
      return res.end(bundle.buffer);
    }

    const batchRetryMatch = /^\/api\/batches\/([A-Za-z0-9_-]+)\/retry$/.exec(path);
    if (batchRetryMatch && req.method === 'POST') {
      const body = await readJsonBody(req);
      const batch = await batchManager.retryBatch(batchRetryMatch[1], body ?? {});
      return sendJson(res, 200, { batch });
    }

    const batchIdMatch = /^\/api\/batches\/([A-Za-z0-9_-]+)$/.exec(path);
    if (batchIdMatch && req.method === 'GET') {
      const batch = await batchManager.getBatch(batchIdMatch[1]);
      if (!batch) return sendJson(res, 404, { error: '未找到对应的批量矩阵任务' });
      return sendJson(res, 200, { batch });
    }

    if (path === '/api/storage/stats' && req.method === 'GET') {
      const rawMinAge = url.searchParams.get('minAgeMs');
      const minAgeMs = rawMinAge !== null && rawMinAge !== '' && Number.isFinite(Number(rawMinAge))
        ? Math.max(0, Number(rawMinAge))
        : 60_000;
      const protectedIds = await pipeline.collectProtectedMediaIds();
      const stats = await mediaStore.getStorageStats(protectedIds, { minAgeMs });
      return sendJson(res, 200, { ok: true, stats });
    }

    if (path === '/api/storage/prune' && req.method === 'POST') {
      const body = await readJsonBody(req).catch(() => ({}));
      const rawMinAge = body?.minAgeMs;
      const minAgeMs = rawMinAge !== undefined && rawMinAge !== null && rawMinAge !== '' && Number.isFinite(Number(rawMinAge))
        ? Math.max(0, Number(rawMinAge))
        : 60_000;
      const protectedIds = await pipeline.collectProtectedMediaIds();
      const result = await mediaStore.pruneOrphanMedia(protectedIds, { minAgeMs });
      return sendJson(res, 200, { ok: true, ...result });
    }

    const jobMatch = /^\/api\/jobs\/([A-Za-z0-9_-]+)$/.exec(path);
    if (jobMatch && req.method === 'GET') {
      const job = await store.getJob(jobMatch[1]);
      return job ? sendJson(res, 200, { job }) : sendJson(res, 404, { error: '任务不存在' });
    }

    return sendJson(res, 404, { error: 'not_found' });
  }

  const listenOpts = context.listen ?? { host: '127.0.0.1', port: 0 };
  // 是否回环监听按 server 实际绑定地址（listening 后的 server.address().address）判定，不再从配置字符串推断。
  let boundHost = '';

  const server = createServer(async (req, res) => {
    applySecurityHeaders(res);
    try {
      const guardError = checkRequestGuard(req, boundHost);
      if (guardError) {
        if (!res.headersSent) sendJson(res, guardError.status, { error: guardError.error, code: guardError.code });
        return;
      }
      await handleRoute(req, res);
    } catch (error) {
      context.logger?.error?.('http_route_error', {
        url: req.url,
        message: error?.message ?? String(error),
      });
      if (!res.headersSent) {
        const status = Number(error?.status) || (error?.code === 'NOT_FOUND' ? 404 : error?.code === 'CONFLICT' ? 409 : error?.code === 'INVALID_ARGUMENTS' ? 400 : 500);
        sendJson(res, status, {
          error: error?.message ?? '服务内部错误',
          code: error?.code ?? 'INTERNAL_ERROR',
        });
      } else {
        res.end();
      }
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenOpts.port, listenOpts.host, () => {
      server.removeListener('error', reject);
      const boundAddr = server.address();
      boundHost = typeof boundAddr === 'object' && boundAddr ? String(boundAddr.address || '') : '';
      resolve();
    });
  });

  await pipeline.restore();
  await batchManager.restore();
  scheduler.start();

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : listenOpts.port;

  let disposed = false;
  async function dispose() {
    if (disposed) return;
    disposed = true;
    scheduler.dispose();
    batchManager.dispose();
    pipeline.dispose();
    ffmpeg.dispose();
    await new Promise((resolve) => {
      server.close(() => resolve());
    });
  }

  context.signal?.addEventListener('abort', () => {
    void dispose();
  }, { once: true });

  return {
    port: actualPort,
    dispose,
  };
}
