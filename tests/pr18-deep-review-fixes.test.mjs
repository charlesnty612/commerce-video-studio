import assert from 'node:assert/strict';
import http from 'node:http';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import { readJsonWithRecovery } from '../miniapp/node/fs-safe.mjs';
import { createMediaStore } from '../miniapp/node/media-store.mjs';
import { createScriptHandlers } from '../miniapp/node/pipeline/scripts.mjs';
import { createScheduler } from '../miniapp/node/scheduler.mjs';
import { start } from '../miniapp/node/server.mjs';
import { createStore } from '../miniapp/node/store.mjs';

const PLUGIN_ROOT = process.cwd();

function captureWarnings() {
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  return {
    warnings,
    restore() {
      console.warn = origWarn;
    },
  };
}

test('P1-1 fs-safe: 瞬时锁错误重试恢复、持续失败或 EISDIR 抛错、损坏 JSON 归档 orphan 并告警', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr18-fs-'));
  try {
    // 1. Transient EBUSY retries then returns parsed JSON
    let attempts = 0;
    const value = await readJsonWithRecovery(join(dir, 'a.json'), [], {
      readFileImpl: async () => {
        attempts += 1;
        if (attempts <= 2) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        return JSON.stringify({ ok: true });
      },
    });
    assert.deepEqual(value, { ok: true });
    assert.equal(attempts, 3);

    // 2. Persistent EPERM throws after 5 retries (6 total attempts)
    let failAttempts = 0;
    await assert.rejects(
      () => readJsonWithRecovery(join(dir, 'b.json'), [], {
        readFileImpl: async () => {
          failAttempts += 1;
          throw Object.assign(new Error('eperm'), { code: 'EPERM' });
        },
      }),
      { code: 'EPERM' },
    );
    assert.equal(failAttempts, 6);

    // 3. Corrupt JSON is renamed to <name>.orphan.<ts>.json and warning mentions the archive path
    const corruptPath = join(dir, 'demo.json');
    await writeFile(corruptPath, '{ broken json', 'utf8');
    const cap = captureWarnings();
    let fallback;
    try {
      fallback = await readJsonWithRecovery(corruptPath, []);
    } finally {
      cap.restore();
    }
    assert.deepEqual(fallback, []);
    const files = await readdir(dir);
    const orphanFile = files.find((f) => f.startsWith('demo.orphan.') && f.endsWith('.json'));
    assert.ok(orphanFile, '损坏 JSON 应归档为 demo.orphan.<ts>.json');
    assert.equal(await readFile(join(dir, orphanFile), 'utf8'), '{ broken json');
    assert.ok(cap.warnings.some((w) => w.includes(orphanFile)));

    // 4. Non-ENOENT read error (EISDIR) throws instead of falling back
    const dirAsFile = join(dir, 'adir.json');
    await mkdir(dirAsFile);
    await assert.rejects(() => readJsonWithRecovery(dirAsFile, []), { code: 'EISDIR' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('P1-1 scheduler/media-store/store: 损坏 JSON 归档 orphan 且非 ENOENT 读取错误显式抛错', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr18-store-'));
  try {
    const cap = captureWarnings();
    try {
      // store: assets.json / batches.json corrupt -> archived, fallback []
      const store = createStore(dir);
      await writeFile(join(dir, 'assets.json'), '{bad assets', 'utf8');
      await writeFile(join(dir, 'batches.json'), '{bad batches', 'utf8');
      assert.deepEqual(await store.listAssets(), []);
      assert.deepEqual(await store.listBatches(), []);
      const storeFiles = await readdir(dir);
      assert.ok(storeFiles.some((f) => f.startsWith('assets.orphan.') && f.endsWith('.json')));
      assert.ok(storeFiles.some((f) => f.startsWith('batches.orphan.') && f.endsWith('.json')));

      // scheduler: corrupt schedules.json -> archived, empty list
      const schedulesPath = join(dir, 'schedules.json');
      await writeFile(schedulesPath, '{bad schedules', 'utf8');
      const scheduler = createScheduler({ dataDir: dir, pipeline: {}, batchManager: {}, emit: () => {} });
      assert.deepEqual(await scheduler.listSchedules(), []);
      const schedFiles = await readdir(dir);
      assert.ok(schedFiles.some((f) => f.startsWith('schedules.orphan.') && f.endsWith('.json')));
      // scheduler: EISDIR must throw rather than return []
      await mkdir(schedulesPath);
      await assert.rejects(() => scheduler.listSchedules(), { code: 'EISDIR' });

      // media-store: corrupt media-index.json -> archived, empty index; EISDIR throws
      const mediaDir = await mkdtemp(join(tmpdir(), 'cvs-pr18-media-'));
      try {
        await writeFile(join(mediaDir, 'media-index.json'), '{bad index', 'utf8');
        const mediaStore = createMediaStore(mediaDir);
        assert.equal(await mediaStore.getMeta('anything'), null);
        const mediaFiles = await readdir(mediaDir);
        assert.ok(mediaFiles.some((f) => f.startsWith('media-index.orphan.') && f.endsWith('.json')));
        await rm(join(mediaDir, 'media-index.json'), { force: true });
        await mkdir(join(mediaDir, 'media-index.json'));
        const freshStore = createMediaStore(mediaDir);
        await assert.rejects(() => freshStore.getMeta('anything'), { code: 'EISDIR' });
      } finally {
        await rm(mediaDir, { recursive: true, force: true });
      }
    } finally {
      cap.restore();
    }
    assert.ok(cap.warnings.some((w) => w.includes('assets.orphan.')));
    assert.ok(cap.warnings.some((w) => w.includes('schedules.orphan.')));
    assert.ok(cap.warnings.some((w) => w.includes('media-index.orphan.')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('P1-3 media-store: saveFromStream 流式落盘、超限/空流/中断清理残片', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr18-upload-'));
  try {
    const mediaStore = createMediaStore(dir);

    // 1. Valid stream
    const saved = await mediaStore.saveFromStream(Readable.from([Buffer.alloc(600, 0x41), Buffer.alloc(424, 0x42)]), {
      filename: 'clip.mp4',
      kind: 'video',
      projectId: 'p1',
      maxBytes: 2048,
    });
    assert.equal(saved.bytes, 1024);
    assert.equal(saved.mimeType, 'video/mp4');
    assert.ok(await mediaStore.getMeta(saved.id));

    // 2. Oversized stream is rejected and partial file removed
    await assert.rejects(
      () => mediaStore.saveFromStream(Readable.from([Buffer.alloc(600), Buffer.alloc(600)]), {
        filename: 'big.mp4',
        kind: 'video',
        maxBytes: 1000,
      }),
      { code: 'PAYLOAD_TOO_LARGE', status: 413 },
    );

    // 3. Empty stream -> 400 INVALID_ARGUMENTS
    await assert.rejects(
      () => mediaStore.saveFromStream(Readable.from([]), { filename: 'empty.mp4', kind: 'video' }),
      { code: 'INVALID_ARGUMENTS', status: 400, message: '上传文件为空' },
    );

    // 4. Mid-stream failure (client abort) -> cleans partial file
    async function* brokenStream() {
      yield Buffer.alloc(128, 0x43);
      throw Object.assign(new Error('aborted'), { code: 'ECONNRESET' });
    }
    await assert.rejects(
      () => mediaStore.saveFromStream(Readable.from(brokenStream()), { filename: 'abort.mp4', kind: 'video', maxBytes: 4096 }),
      { code: 'ECONNRESET' },
    );

    const files = await readdir(join(dir, 'media'));
    assert.equal(files.length, 1, '仅保留第一次成功上传的文件，失败/超限/空流不得残留半成品');
    const stats = await mediaStore.getStorageStats();
    assert.equal(stats.totalFiles, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('P1-3 server: /api/media/upload 流式落盘、空上传 400、客户端中断无残留', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cvs-pr18-srv-upload-'));
  const app = await start({ pluginRoot: PLUGIN_ROOT, dataDir, listen: { host: '127.0.0.1', port: 0 } });
  try {
    const base = `http://127.0.0.1:${app.port}`;

    // Valid raw upload (streamed from request)
    const payload = Buffer.alloc(2048, 0x5a);
    const upRes = await fetch(`${base}/api/media/upload?filename=stream.png&kind=image&projectId=p_up`, {
      method: 'POST',
      body: payload,
    });
    assert.equal(upRes.status, 200);
    const upJson = await upRes.json();
    assert.equal(upJson.media.bytes, 2048);
    assert.equal(upJson.media.mimeType, 'image/png');
    const dlRes = await fetch(`${base}${upJson.media.url}`);
    assert.equal(dlRes.status, 200);
    assert.equal((await dlRes.arrayBuffer()).byteLength, 2048);

    // Empty upload -> 400
    const emptyRes = await fetch(`${base}/api/media/upload?filename=empty.png&kind=image`, {
      method: 'POST',
      body: '',
    });
    assert.equal(emptyRes.status, 400);
    const emptyJson = await emptyRes.json();
    assert.equal(emptyJson.error, '上传文件为空');

    // Client aborts midway: no partial file or index entry should remain
    await new Promise((resolve) => {
      const req = http.request(`${base}/api/media/upload?filename=abort.mp4&kind=video&projectId=p_abort`, {
        method: 'POST',
        headers: { 'content-length': '100000' },
      });
      req.on('error', () => {});
      req.write(Buffer.alloc(1024, 0x44));
      setTimeout(() => {
        req.destroy();
        setTimeout(resolve, 250);
      }, 80);
    });

    const mediaFiles = await readdir(join(dataDir, 'media'));
    assert.equal(mediaFiles.length, 1, '中断的上传不应在 media 目录残留半成品');
  } finally {
    await app.dispose();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('P1-2 media-store: saveFromUrl 拦截私网/回环/元数据/非法协议与重定向，默认拒绝 loopback', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr18-ssrf-'));
  let hits = 0;
  let okHits = 0;
  const srv = createServer((req, res) => {
    hits += 1;
    if (req.url === '/redirect') {
      res.writeHead(302, { location: '/ok.mp4' });
      return res.end();
    }
    if (req.url === '/ok.mp4') {
      okHits += 1;
      const data = Buffer.alloc(256, 0x46);
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(data.length) });
      return res.end(data);
    }
    res.writeHead(404);
    return res.end();
  });
  try {
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const { port } = srv.address();
    const base = `http://127.0.0.1:${port}`;
    const mediaStore = createMediaStore(dir);

    // 1. Default rejects loopback URL before any network request
    await assert.rejects(
      () => mediaStore.saveFromUrl(`${base}/ok.mp4`, { kind: 'video', maxBytes: 2048 }),
      { code: 'MEDIA_URL_BLOCKED', status: 400 },
    );
    assert.equal(hits, 0, '被拒绝的 loopback 地址不应发起网络请求');

    // 2. Rejects cloud metadata IP & non-http protocols
    await assert.rejects(
      () => mediaStore.saveFromUrl('http://169.254.169.254/latest/meta-data/', { kind: 'video' }),
      { code: 'MEDIA_URL_BLOCKED', status: 400 },
    );
    await assert.rejects(
      () => mediaStore.saveFromUrl('file:///etc/passwd', { kind: 'video' }),
      { code: 'MEDIA_URL_BLOCKED', status: 400 },
    );

    // 3. Domain resolving to a private address is rejected via DNS check
    await assert.rejects(
      () => mediaStore.saveFromUrl('https://cdn.example.test/video.mp4', {
        kind: 'video',
        lookupImpl: async () => [{ address: '10.1.2.3', family: 4 }],
      }),
      { code: 'MEDIA_URL_BLOCKED', status: 400 },
    );

    // 4. Redirects are rejected (even when the target host itself is allowed in test mode)
    await assert.rejects(
      () => mediaStore.saveFromUrl(`${base}/redirect`, { kind: 'video', maxBytes: 2048, allowPrivateHosts: true }),
      { code: 'MEDIA_REDIRECT_BLOCKED', status: 400 },
    );
    assert.equal(okHits, 0, '重定向目标不应被自动跟随');

    // 5. Preview redirect rejection happened after reaching only /redirect
    assert.equal(hits, 1);

    // 6. Explicit test-only allowPrivateHosts still works for allowed loopback downloads
    const saved = await mediaStore.saveFromUrl(`${base}/ok.mp4`, {
      kind: 'video',
      maxBytes: 2048,
      allowPrivateHosts: true,
    });
    assert.equal(saved.bytes, 256);

    // 7. No residue from rejected requests
    const files = await readdir(join(dir, 'media'));
    assert.equal(files.length, 1);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test('P2-2 scripts: buildScriptUpdate 对嵌套字段与数值做入口归一化，畸形值被忽略或钳制', async () => {
  const initialProject = {
    id: 'proj_nested',
    title: '原标题',
    productName: '测试商品',
    sellingPoints: ['卖点1'],
    targetAudience: '大众',
    targetPlatform: 'douyin',
    tier: 'token_plan',
    duration: 9,
    ratio: '9:16',
    voiceSpeed: 1,
    selectedHookIndex: 0,
    includeBgm: true,
    hooks: ['旧钩子'],
    publishCopy: { title: '旧标题', hashtags: ['#旧'], cta: '旧引导' },
    productMedia: [],
    realClips: [],
    referenceVideo: null,
    lockFrame: null,
    endLockFrame: null,
    ipAvatar: null,
    shots: [
      { id: 's1', role: 'hook', seconds: 3, visualCn: '画面1', cameraHint: '特写', voiceover: '口播1', onScreenText: '字幕1' },
    ],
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
  const handlers = createScriptHandlers({ context: { pluginRoot: PLUGIN_ROOT }, store, emit: () => {} });

  const updated = await handlers.updateScript('proj_nested', {
    productMedia: [{ id: ' m1 ' }, 5, { id: '' }, null],
    realClips: [{ id: ' rc1 ', url: '/api/media/rc1' }, { id: '' }, 'bad'],
    referenceVideo: 123,
    lockFrame: 'bad',
    endLockFrame: { id: ' ef1 ' },
    hooks: ['h1', 5, ''],
    selectedHookIndex: 999,
    publishCopy: { title: 123, hashtags: ['#a', 5, ''], cta: null },
    voiceSpeed: -99,
    duration: 99999,
    ratio: 'evil',
    tier: 'evil_tier',
    includeBgm: 'yes',
    ipAvatar: {
      name: ' 我的IP ',
      styleId: 'studio_founder',
      avatarMedia: { id: ' av1 ' },
      sourcePhotos: [{ id: ' sp1 ' }, { id: '' }],
      posePack: { talking_head: { id: ' p1 ' }, bad: 5 },
      voiceSampleMedia: 7,
    },
  });

  assert.deepEqual(updated.productMedia, [{ id: 'm1' }]);
  assert.deepEqual(updated.realClips, [{ id: 'rc1', url: '/api/media/rc1' }]);
  assert.equal(updated.referenceVideo, null, '畸形 referenceVideo 应被忽略');
  assert.equal(updated.lockFrame, null, '畸形 lockFrame 应被忽略');
  assert.deepEqual(updated.endLockFrame, { id: 'ef1' });
  assert.deepEqual(updated.hooks, ['h1', '5']);
  assert.equal(updated.selectedHookIndex, 20);
  assert.equal(updated.publishCopy.title, '123');
  assert.deepEqual(updated.publishCopy.hashtags, ['#a', '5']);
  assert.equal(updated.publishCopy.cta, '旧引导');
  assert.equal(updated.voiceSpeed, 0.8);
  assert.equal(updated.duration, 180);
  assert.equal(updated.ratio, '9:16');
  assert.equal(updated.tier, 'token_plan');
  assert.equal(updated.includeBgm, true);
  assert.equal(updated.ipAvatar.name, '我的IP');
  assert.deepEqual(updated.ipAvatar.avatarMedia, { id: 'av1' });
  assert.deepEqual(updated.ipAvatar.sourcePhotos, [{ id: 'sp1' }]);
  assert.deepEqual(updated.ipAvatar.posePack, { talking_head: { id: 'p1' } });
  assert.equal(updated.ipAvatar.voiceSampleMedia, null);

  // 全非法类型：保持当前值不回退，也不会把字符串/对象写进结构化字段
  const unchanged = await handlers.updateScript('proj_nested', {
    productMedia: 'oops',
    realClips: 'oops',
    hooks: 'oops',
    publishCopy: 'oops',
    ipAvatar: 'oops',
    duration: 'NaN',
    voiceSpeed: 'fast',
    selectedHookIndex: 'NaN',
    ratio: 'abc',
    tier: 123,
  });
  assert.deepEqual(unchanged.productMedia, updated.productMedia);
  assert.deepEqual(unchanged.realClips, updated.realClips);
  assert.deepEqual(unchanged.hooks, updated.hooks);
  assert.deepEqual(unchanged.publishCopy, updated.publishCopy);
  assert.deepEqual(unchanged.ipAvatar, updated.ipAvatar);
  assert.equal(unchanged.duration, 180);
  assert.equal(unchanged.voiceSpeed, 0.8);
  assert.equal(unchanged.selectedHookIndex, 20);
  assert.equal(unchanged.ratio, '9:16');
  assert.equal(unchanged.tier, 'token_plan');

  // 显式 null 允许清空 ipAvatar / referenceVideo / lockFrame
  const cleared = await handlers.updateScript('proj_nested', {
    ipAvatar: null,
    referenceVideo: null,
    lockFrame: null,
  });
  assert.equal(cleared.ipAvatar, null);
  assert.equal(cleared.referenceVideo, null);
  assert.equal(cleared.lockFrame, null);
});