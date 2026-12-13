import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { parseQcStderr, runVideoQc } from '../miniapp/node/qc.mjs';
import { estimateBatchQuota } from '../miniapp/node/batch.mjs';
import { createFfmpeg } from '../miniapp/node/ffmpeg.mjs';
import { createStore } from '../miniapp/node/store.mjs';
import { start } from '../miniapp/node/server.mjs';

const execFileAsync = promisify(execFile);

async function makeTestMp4(outPath, { color = '0xFF6633', duration = 3, silent = false } = {}) {
  const args = [
    '-y',
    '-f', 'lavfi',
    '-i', `color=c=${color}:s=360x640:d=${duration}:r=24`,
    '-f', 'lavfi',
    '-i', silent ? `anullsrc=r=44100:cl=stereo:d=${duration}` : `sine=frequency=440:duration=${duration}`,
    '-shortest',
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    outPath,
  ];
  await execFileAsync('ffmpeg', args);
}

test('v2.2 QC 解析器与真实 FFmpeg 自动质检（通过 vs 告警）', async () => {
  const parsed = parseQcStderr(
    '[silencedetect @ 0x1] silence_start: 0.2\n'
    + '[silencedetect @ 0x1] silence_end: 2.8 | silence_duration: 2.6\n'
    + '[blackdetect @ 0x2] black_start:0 black_end:1.4 black_duration:1.4\n',
  );
  assert.equal(parsed.silenceCount, 1);
  assert.equal(parsed.maxSilenceSec, 2.6);
  assert.equal(parsed.blackCount, 1);
  assert.equal(parsed.maxBlackSec, 1.4);

  const dir = await mkdtemp(join(tmpdir(), 'cvs-v22-qc-'));
  const ffmpeg = createFfmpeg();
  try {
    const goodPath = join(dir, 'good.mp4');
    const badPath = join(dir, 'bad.mp4');
    await makeTestMp4(goodPath, { color: '0x22AA88', duration: 3, silent: false });
    await makeTestMp4(badPath, { color: 'black', duration: 3, silent: true });

    const goodQc = await runVideoQc({
      videoPath: goodPath,
      project: { duration: 3, compliance: { passed: true, riskLevel: 'low', hits: [] } },
      ffmpeg,
    });
    assert.equal(goodQc.status, 'pass');
    assert.ok(goodQc.score >= 90, `预期高分，实际 ${goodQc.score}`);
    assert.ok(goodQc.metrics.duration > 2.5);

    const badQc = await runVideoQc({
      videoPath: badPath,
      project: { duration: 3, compliance: { passed: false, riskLevel: 'high', hits: [{ word: '最有效' }] } },
      ffmpeg,
    });
    assert.equal(badQc.status, 'warn');
    assert.ok(badQc.score < 80, `预期告警扣分，实际 ${badQc.score}`);
    assert.ok(badQc.issues.some((i) => i.code === 'long_silence'));
    assert.ok(badQc.issues.some((i) => i.code === 'black_screen'));
    assert.ok(badQc.issues.some((i) => i.code === 'compliance_risk'));
  } finally {
    ffmpeg.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test('v2.2 批量矩阵配额预估、HTTP 接口、质检端点与 MCP 批次工具', async () => {
  const quota = estimateBatchQuota({ itemCount: 4, tier: 'token_plan', productionMode: 'multi_shot', autoGenerate: true });
  assert.equal(quota.itemCount, 4);
  assert.equal(quota.estimatedCredits, 12);
  assert.ok(quota.estimatedSeconds > 0);

  const dataDir = await mkdtemp(join(tmpdir(), 'cvs-v22-srv-'));
  const sampleMp4 = join(dataDir, 'sample.mp4');
  await makeTestMp4(sampleMp4, { color: '0x3366FF', duration: 6, silent: false });

  const app = await start({
    pluginId: 'commerce-video-studio',
    pluginRoot: process.cwd(),
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    logger: { info() {}, warn() {}, error() {} },
    agent: null,
  });

  const base = `http://127.0.0.1:${app.port}`;
  try {
    // 1. Bootstrap includes batches array
    const boot = await fetch(`${base}/api/bootstrap`).then((r) => r.json());
    assert.ok(Array.isArray(boot.batches));

    // 2. Create a source project + real clip for QC check
    const created = await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sceneId: 'drama',
        productName: '冰丝防晒防风衣',
        sellingPoints: 'UPF50+、冰感透气、轻便收纳',
        targetAudience: '夏日通勤女生',
      }),
    }).then((r) => r.json());
    const sourceId = created.project.id;

    // 3. Batch mode 1: single_product_multi_scene (autoGenerate: false for fast deterministic test)
    const batch1Res = await fetch(`${base}/api/batches`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'single_product_multi_scene',
        sourceProjectId: sourceId,
        sceneIds: ['drama', 'template', 'beauty'],
        concurrency: 2,
        autoGenerate: false,
      }),
    });
    assert.equal(batch1Res.status, 201);
    const { batch: batch1 } = await batch1Res.json();
    assert.equal(batch1.mode, 'single_product_multi_scene');
    assert.equal(batch1.items.length, 3);
    assert.equal(batch1.totalCount, 3);
    let doneBatch1 = batch1;
    for (let i = 0; i < 30 && doneBatch1.status === 'running'; i += 1) {
      await new Promise((r) => setTimeout(r, 80));
      doneBatch1 = (await fetch(`${base}/api/batches/${batch1.id}`).then((r) => r.json())).batch;
    }
    assert.equal(doneBatch1.completedCount, 3);
    assert.equal(doneBatch1.status, 'completed');

    // 4. Batch mode 2: multi_sku_template via MCP commerce_create_batch & commerce_get_batch
    async function mcp(method, params = {}) {
      const r = await fetch(`${base}/mcp/commerce`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      return r.json();
    }

    const createBatchRpc = await mcp('tools/call', {
      name: 'commerce_create_batch',
      arguments: {
        mode: 'multi_sku_template',
        sceneId: 'apparel',
        autoGenerate: false,
        skus: [
          { productName: '法式碎花连衣裙', sellingPoints: '显瘦收腰、雪纺透气' },
          { productName: '垂感阔腿西装裤', sellingPoints: '显腿长、抗皱免烫' },
        ],
      },
    });
    const batch2 = createBatchRpc.result?.structuredContent?.batch;
    assert.ok(batch2?.id);
    assert.equal(batch2.items.length, 2);
    let doneBatch2 = batch2;
    for (let i = 0; i < 30 && doneBatch2.status === 'running'; i += 1) {
      await new Promise((r) => setTimeout(r, 80));
      doneBatch2 = (await fetch(`${base}/api/batches/${batch2.id}`).then((r) => r.json())).batch;
    }
    assert.equal(doneBatch2.completedCount, 2);
    assert.equal(doneBatch2.status, 'completed');
    const skuProj1 = (await fetch(`${base}/api/projects/${doneBatch2.items[0].projectId}`).then((r) => r.json())).project;
    assert.deepEqual(skuProj1.sellingPoints, ['显瘦收腰', '雪纺透气']);

    const badSourceRes = await fetch(`${base}/api/batches`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'single_product_multi_scene',
        sourceProjectId: 'proj_nonexistent_404',
        sceneIds: ['drama'],
        autoGenerate: false,
      }),
    });
    assert.equal(badSourceRes.status, 404);

    const getBatchRpc = await mcp('tools/call', {
      name: 'commerce_get_batch',
      arguments: { batchId: batch2.id },
    });
    assert.equal(getBatchRpc.result?.structuredContent?.batch?.id, batch2.id);

    const listBatchesRes = await fetch(`${base}/api/batches`).then((r) => r.json());
    assert.equal(listBatchesRes.batches.length, 2);

    // 5. Upload media & verify POST /api/projects/:id/qc returns 400 when no outputVideo yet
    const qcNoVideo = await fetch(`${base}/api/projects/${sourceId}/qc`, { method: 'POST' });
    assert.equal(qcNoVideo.status, 400);

    // Attach an output video by uploading via media endpoint + patching project directly isn't exposed,
    // so run real_edit generation on source project using sampleMp4
    const mp4Buf = await readFile(sampleMp4);
    const upRes = await fetch(`${base}/api/media/upload?filename=real_clip.mp4&kind=video&projectId=${sourceId}`, {
      method: 'POST',
      headers: { 'content-type': 'video/mp4' },
      body: mp4Buf,
    }).then((r) => r.json());
    assert.ok(upRes.media?.id);

    await fetch(`${base}/api/projects/${sourceId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tier: 'real_cut',
        realClips: [upRes.media],
        postProduction: { subtitlesEnabled: false, badgeEnabled: false },
      }),
    });

    const genRes = await fetch(`${base}/api/projects/${sourceId}/generate-video`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tier: 'real_cut', includeVoice: false, includeBgm: false }),
    }).then((r) => r.json());
    assert.ok(genRes.job?.id);

    // Wait for real_edit job to complete and verify qcReport is automatically populated
    let latestProj = null;
    for (let i = 0; i < 40; i += 1) {
      const p = await fetch(`${base}/api/projects/${sourceId}`).then((r) => r.json());
      if (p.project?.outputVideo?.id && p.project?.qcReport) {
        latestProj = p.project;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(latestProj?.qcReport, '成片完成后应自动生成 qcReport');
    assert.ok(['pass', 'warn'].includes(latestProj.qcReport.status));
    assert.ok(latestProj.qcReport.metrics.duration > 1);
    assert.ok(latestProj.qcReport.score >= 70);

    // Manual re-run QC via HTTP endpoint
    const rerunQc = await fetch(`${base}/api/projects/${sourceId}/qc`, { method: 'POST' }).then((r) => r.json());
    assert.ok(['pass', 'warn'].includes(rerunQc.qcReport.status));
    assert.ok(rerunQc.qcReport.checkedAt);

    // 6. autoGenerate: true batch execution with tier='real_cut'
    const autoBatchRes = await fetch(`${base}/api/batches`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'multi_sku_template',
        sceneId: 'apparel',
        tier: 'real_cut',
        autoGenerate: true,
        realClips: [upRes.media],
        postProduction: { subtitlesEnabled: false, badgeEnabled: false },
        skus: [{ productName: '自动实拍批量测试款', sellingPoints: '剪裁利落、亲肤透气' }],
      }),
    });
    assert.equal(autoBatchRes.status, 201);
    const { batch: autoBatch } = await autoBatchRes.json();
    let doneAuto = autoBatch;
    for (let i = 0; i < 60 && doneAuto.status === 'running'; i += 1) {
      await new Promise((r) => setTimeout(r, 150));
      doneAuto = (await fetch(`${base}/api/batches/${autoBatch.id}`).then((r) => r.json())).batch;
    }
    assert.equal(doneAuto.status, 'completed');
    assert.equal(doneAuto.completedCount, 1);
    assert.ok(doneAuto.items[0].outputVideo?.id);
    assert.ok(['pass', 'warn'].includes(doneAuto.items[0].qcStatus));
  } finally {
    await app.dispose();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('v2.2.3 批量引擎重启中断恢复（batchManager.restore）与失败项 retry', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cvs-v22-restore-'));
  let app2 = null;
  try {
    const storeDirect = createStore(dataDir);
    await storeDirect.saveBatch({
      id: 'batch_orphan_1',
      title: '重启恢复测试批次',
      mode: 'single_product_multi_scene',
      tier: 'token_plan',
      productionMode: 'single',
      concurrency: 1,
      autoGenerate: false,
      status: 'running',
      totalCount: 1,
      completedCount: 0,
      failedCount: 0,
      items: [
        {
          itemId: 'item_orphan_1',
          label: '测试款 · 短剧',
          sceneId: 'drama',
          productName: '测试款',
          projectId: null,
          jobId: null,
          status: 'running',
          outputVideo: null,
          qcStatus: null,
          error: null,
          projectInput: { sceneId: 'drama', productName: '测试款' },
        },
      ],
    });

    app2 = await start({
      pluginId: 'commerce-video-studio',
      pluginRoot: process.cwd(),
      dataDir,
      listen: { host: '127.0.0.1', port: 0 },
      logger: { info() {}, warn() {}, error() {} },
      agent: null,
    });
    const base2 = `http://127.0.0.1:${app2.port}`;

    const restored = (await fetch(`${base2}/api/batches/batch_orphan_1`).then((r) => r.json())).batch;
    assert.equal(restored.status, 'failed');
    assert.equal(restored.failedCount, 1);
    assert.equal(restored.items[0].status, 'failed');

    const retryRes = await fetch(`${base2}/api/batches/batch_orphan_1/retry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(retryRes.status, 200);

    let afterRetry = (await retryRes.json()).batch;
    for (let i = 0; i < 30 && afterRetry.status === 'running'; i += 1) {
      await new Promise((r) => setTimeout(r, 80));
      afterRetry = (await fetch(`${base2}/api/batches/batch_orphan_1`).then((r) => r.json())).batch;
    }
    assert.equal(afterRetry.status, 'completed');
    assert.equal(afterRetry.completedCount, 1);
    assert.equal(afterRetry.failedCount, 0);
  } finally {
    if (app2) await app2.dispose();
    await rm(dataDir, { recursive: true, force: true });
  }
});
