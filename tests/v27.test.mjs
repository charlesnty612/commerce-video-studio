import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createVideoJobHandlers } from '../miniapp/node/pipeline/video-jobs.mjs';
import { CLIENT_FILES, start } from '../miniapp/node/server.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');

function makeTestContext(dataDir) {
  return {
    pluginRoot: PLUGIN_ROOT,
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    logger: { info() {}, warn() {}, error() {} },
    env: {},
    connectors: {
      async list() { return []; },
      async call() { throw new Error('connector not configured'); },
    },
  };
}

test('v2.7: pipeline/video-jobs.mjs exports expected handler factory contract', () => {
  assert.equal(typeof createVideoJobHandlers, 'function');
  const handlers = createVideoJobHandlers({
    context: {},
    store: {},
    mediaStore: {},
    matrix: {},
    ffmpeg: {},
    loadScenes: async () => [],
    updateJobProgress: async () => ({}),
    uploadProjectImagesToProvider: async () => [],
    uploadFrameUrl: async () => '',
    synthesizeProjectAudio: async () => ({}),
    preparePostProductionAss: async () => ({}),
    assembleShotsToVideo: async () => ({}),
    finalizeJobWithVideo: async () => ({}),
    finalizeAssembledJob: async () => ({}),
    emit: () => {},
    isDisposed: () => false,
  });
  for (const key of [
    'executeJobSubmission',
    'executeSingleShotSubmission',
    'executeMultiShotSubmission',
    'pollMultiShotJob',
    'pollRerollJob',
    'regenerateSingleShotUnlocked',
    'reassembleMultiShotUnlocked',
    'pollPendingJobsOnce',
  ]) {
    assert.equal(typeof handlers[key], 'function', `missing handler ${key}`);
  }
});

test('v2.7: /studio serves native ESM ./js/main.js and all registered /js/*.js modules', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cvs-v27-esm-'));
  const handle = await start(makeTestContext(dataDir));
  const baseUrl = `http://127.0.0.1:${handle.port}`;
  try {
    const htmlRes = await fetch(`${baseUrl}/studio`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /type="module"\s+src="\.\/js\/main\.js\?v=[0-9a-f]+"/);

    const expectedJsRoutes = [
      '/app.js',
      '/js/main.js',
      '/js/state.js',
      '/js/api.js',
      '/js/helpers.js',
      '/js/views-home.js',
      '/js/views-works.js',
      '/js/views-step1.js',
      '/js/views-step2.js',
      '/js/views-step3.js',
    ];
    for (const route of expectedJsRoutes) {
      assert.ok(CLIENT_FILES.has(route), `CLIENT_FILES missing ${route}`);
      const res = await fetch(`${baseUrl}${route}`);
      assert.equal(res.status, 200, `GET ${route} failed`);
      assert.match(res.headers.get('content-type') || '', /text\/javascript/);
      const body = await res.text();
      assert.ok(body.length > 10, `GET ${route} empty body`);
    }
  } finally {
    await handle.dispose();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('v2.7: GET /api/storage/stats and POST /api/storage/prune protect referenced media and clean orphans', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cvs-v27-storage-'));
  const handle = await start(makeTestContext(dataDir));
  const baseUrl = `http://127.0.0.1:${handle.port}`;
  try {
    // 1. Create a project and upload one protected image + one orphan image
    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sceneId: 'snack_daily', productName: '存储测试商品' }),
    });
    assert.equal(projRes.status, 200);
    const { project } = await projRes.json();

    const uploadMedia = async (name, bytes) => {
      const res = await fetch(`${baseUrl}/api/media/upload?kind=image&filename=${encodeURIComponent(name)}`, {
        method: 'POST',
        headers: { 'content-type': 'image/png' },
        body: Buffer.alloc(bytes, 0x41),
      });
      assert.equal(res.status, 200);
      return (await res.json()).media;
    };

    const protectedMedia = await uploadMedia('protected.png', 2048);
    const orphanMedia = await uploadMedia('orphan.png', 4096);

    // Attach protectedMedia to project
    const patchRes = await fetch(`${baseUrl}/api/projects/${project.id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ productMedia: [protectedMedia] }),
    });
    assert.equal(patchRes.status, 200);

    // Also drop an unindexed stray file inside mediaDir to verify disk orphan cleanup
    await writeFile(join(dataDir, 'media', 'stray_unindexed.png'), Buffer.alloc(1024, 0x42));

    // 2. Check stats before prune
    const statsBeforeRes = await fetch(`${baseUrl}/api/storage/stats`);
    assert.equal(statsBeforeRes.status, 200);
    const { stats: before } = await statsBeforeRes.json();
    assert.equal(before.protectedFiles, 1);
    assert.equal(before.protectedBytes, 2048);
    assert.equal(before.orphanFiles, 2);
    assert.equal(before.orphanBytes, 4096 + 1024);
    assert.equal(before.totalFiles, 3);

    // 3. Prune orphans
    const pruneRes = await fetch(`${baseUrl}/api/storage/prune`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(pruneRes.status, 200);
    const prune = await pruneRes.json();
    assert.equal(prune.ok, true);
    assert.equal(prune.removedFiles, 2);
    assert.equal(prune.freedBytes, 4096 + 1024);
    assert.equal(prune.remainingFiles, 1);
    assert.equal(prune.remainingBytes, 2048);

    // 4. Verify protected media still serves 200, orphan returns 404
    const okMediaRes = await fetch(`${baseUrl}/api/media/${protectedMedia.id}`);
    assert.equal(okMediaRes.status, 200);
    const goneMediaRes = await fetch(`${baseUrl}/api/media/${orphanMedia.id}`);
    assert.equal(goneMediaRes.status, 404);
  } finally {
    await handle.dispose();
    await rm(dataDir, { recursive: true, force: true });
  }
});
