import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createLedger } from '../miniapp/node/ledger.mjs';
import { createMediaStore } from '../miniapp/node/media-store.mjs';
import { createScriptHandlers } from '../miniapp/node/pipeline/scripts.mjs';
import { start } from '../miniapp/node/server.mjs';

const PLUGIN_ROOT = process.cwd();

test('P1-1 ledger: ENOENT 返回空账本；EBUSY 重试恢复；持续失败或 EISDIR 抛错；损坏 JSON 归档为 orphan 并告警', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr17-ledger-'));
  try {
    // 1. ENOENT -> empty
    const ledger = createLedger(dir);
    assert.deepEqual(await ledger.listEntries(), []);

    // 2. Transient EBUSY retries and succeeds
    let attempts = 0;
    const retryOkLedger = createLedger(dir, {
      readFileImpl: async () => {
        attempts += 1;
        if (attempts <= 2) {
          throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
        }
        return JSON.stringify({ version: 2, entries: [{ id: 'ldg_1', estimatedCredits: 1, estimatedCostCny: 1.5 }], truncatedCount: 0 });
      },
    });
    const retried = await retryOkLedger.listEntries();
    assert.equal(retried.length, 1);
    assert.equal(attempts, 3);

    // 3. Persistent EPERM throws after 5 retries (6 total attempts)
    let failAttempts = 0;
    const retryFailLedger = createLedger(dir, {
      readFileImpl: async () => {
        failAttempts += 1;
        throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
      },
    });
    await assert.rejects(() => retryFailLedger.listEntries(), { code: 'EPERM' });
    assert.equal(failAttempts, 6);

    // 4. Corrupt JSON is archived to ledger.orphan.<ts>.json and logs a warning
    const ledgerPath = join(dir, 'ledger.json');
    await writeFile(ledgerPath, '{corrupt json!!!', 'utf8');
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      const entries = await ledger.listEntries();
      assert.deepEqual(entries, []);
    } finally {
      console.warn = origWarn;
    }
    const files = await readdir(dir);
    const orphanFile = files.find((f) => f.startsWith('ledger.orphan.'));
    assert.ok(orphanFile, '应将损坏的 ledger.json 归档为 ledger.orphan.*');
    assert.equal(await readFile(join(dir, orphanFile), 'utf8'), '{corrupt json!!!');
    assert.ok(warnings.some((w) => w.includes('ledger.orphan.')), '应输出损坏归档告警日志');

    // 5. Non-ENOENT error (EISDIR) throws instead of returning empty state
    await mkdir(ledgerPath);
    await assert.rejects(() => ledger.listEntries(), { code: 'EISDIR' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('P1-2 scripts: buildScriptUpdate 仅允许客户端可编辑字段，忽略服务端托管字段', async () => {
  const initialProject = {
    id: 'proj_allowlist',
    title: '原标题',
    productName: '测试商品',
    sellingPoints: ['卖点1'],
    targetAudience: '大众',
    targetPlatform: 'douyin',
    tier: 'token_plan',
    realClips: [],
    shots: [
      { id: 's1', role: 'hook', seconds: 3, visualCn: '画面1', cameraHint: '特写', voiceover: '口播1', onScreenText: '字幕1' },
    ],
    outputVideo: { id: 'm_out', url: '/api/media/m_out' },
    latestJobId: 'job_real_123',
    metrics: { impressions: 1000, gmv: 500 },
    localizedExports: [{ locale: 'en', url: '/api/media/m_en' }],
    ratioExports: [{ ratio: '16:9', url: '/api/media/m_169' }],
    carouselCards: [{ id: 'c1' }],
    qcReport: { passed: true },
  };
  let stored = structuredClone(initialProject);
  const store = {
    async getProject(id) {
      return id === stored.id ? structuredClone(stored) : null;
    },
    async updateProject(id, mutator) {
      if (id !== stored.id) return null;
      stored = mutator(structuredClone(stored));
      return stored;
    },
  };
  const handlers = createScriptHandlers({
    context: { pluginRoot: PLUGIN_ROOT },
    store,
    emit: () => {},
  });

  const updated = await handlers.updateScript('proj_allowlist', {
    productName: '新商品名',
    tier: 'fast_h3_max',
    realClips: [{ id: 'rc_1', url: '/api/media/rc_1' }],
    // Server-managed fields that must be ignored:
    id: 'proj_hijacked',
    outputVideo: { id: 'm_evil' },
    latestJobId: 'job_evil',
    metrics: { impressions: 999999, gmv: 999999 },
    localizedExports: [],
    ratioExports: [],
    carouselCards: [],
    qcReport: { passed: false },
  });

  assert.equal(updated.productName, '新商品名');
  assert.equal(updated.tier, 'fast_h3_max');
  assert.deepEqual(updated.realClips, [{ id: 'rc_1', url: '/api/media/rc_1' }]);
  assert.equal(updated.id, 'proj_allowlist');
  assert.deepEqual(updated.outputVideo, initialProject.outputVideo);
  assert.equal(updated.latestJobId, 'job_real_123');
  assert.deepEqual(updated.metrics, initialProject.metrics);
  assert.deepEqual(updated.localizedExports, initialProject.localizedExports);
  assert.deepEqual(updated.ratioExports, initialProject.ratioExports);
  assert.deepEqual(updated.carouselCards, initialProject.carouselCards);
  assert.deepEqual(updated.qcReport, initialProject.qcReport);
});

test('P2-1 media-store: saveFromUrl 流式落盘、校验 Content-Type、限制大小并清理失败残片', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr17-media-'));
  const srv = createServer((req, res) => {
    if (req.url === '/ok.mp4') {
      const payload = Buffer.alloc(1024, 0x41);
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(payload.length) });
      return res.end(payload);
    }
    if (req.url === '/bad-type.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end('<html>error</html>');
    }
    if (req.url === '/too-big-header.mp4') {
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': '5000' });
      return res.end(Buffer.alloc(5000, 0x42));
    }
    if (req.url === '/too-big-stream.mp4') {
      res.writeHead(200, { 'content-type': 'video/mp4' });
      res.write(Buffer.alloc(600, 0x43));
      res.write(Buffer.alloc(600, 0x43));
      return res.end();
    }
    if (req.url === '/empty.mp4') {
      res.writeHead(200, { 'content-type': 'video/mp4' });
      return res.end();
    }
    res.writeHead(404);
    return res.end();
  });

  try {
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const { port } = srv.address();
    const base = `http://127.0.0.1:${port}`;
    const mediaStore = createMediaStore(dir);

    // 1. Valid stream download (local test server uses loopback, opt-in via allowPrivateHosts)
    const saved = await mediaStore.saveFromUrl(`${base}/ok.mp4`, { kind: 'video', projectId: 'p1', maxBytes: 2048, allowPrivateHosts: true });
    assert.equal(saved.bytes, 1024);
    assert.equal(saved.mimeType, 'video/mp4');

    // 2. Reject non-media Content-Type
    await assert.rejects(
      () => mediaStore.saveFromUrl(`${base}/bad-type.html`, { kind: 'video', maxBytes: 2048, allowPrivateHosts: true }),
      { code: 'INVALID_MEDIA_TYPE' },
    );

    // 3. Reject oversized Content-Length
    await assert.rejects(
      () => mediaStore.saveFromUrl(`${base}/too-big-header.mp4`, { kind: 'video', maxBytes: 1000, allowPrivateHosts: true }),
      { code: 'PAYLOAD_TOO_LARGE' },
    );

    // 4. Reject oversized chunked stream & clean up partial file
    await assert.rejects(
      () => mediaStore.saveFromUrl(`${base}/too-big-stream.mp4`, { kind: 'video', maxBytes: 1000, allowPrivateHosts: true }),
      { code: 'PAYLOAD_TOO_LARGE' },
    );

    // 5. Reject empty response
    await assert.rejects(
      () => mediaStore.saveFromUrl(`${base}/empty.mp4`, { kind: 'video', maxBytes: 1000, allowPrivateHosts: true }),
      /0 字节/,
    );

    // Only 1 valid file should remain in media/
    const mediaFiles = await readdir(join(dir, 'media'));
    assert.equal(mediaFiles.length, 1);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test('P2-4 & P3 server/mcp: 安全响应头与 MCP serverInfo.version === 3.3.0', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cvs-pr17-srv-'));
  const app = await start({
    pluginRoot: PLUGIN_ROOT,
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
  });
  try {
    const base = `http://127.0.0.1:${app.port}`;

    // Security headers on HTML
    const htmlRes = await fetch(`${base}/studio`);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(htmlRes.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(htmlRes.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(htmlRes.headers.get('permissions-policy'), 'camera=(), microphone=(), geolocation=()');
    assert.ok(htmlRes.headers.get('content-security-policy')?.includes("default-src 'self'"));

    // Security headers on JSON & MCP initialize version
    const mcpRes = await fetch(`${base}/mcp/commerce`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(mcpRes.status, 200);
    assert.equal(mcpRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(mcpRes.headers.get('x-frame-options'), 'SAMEORIGIN');
    const rpc = await mcpRes.json();
    assert.equal(rpc.result?.serverInfo?.version, '3.3.0');
  } finally {
    await app.dispose();
    await rm(dataDir, { recursive: true, force: true });
  }
});
