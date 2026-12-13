import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseSkuCsvText } from '../miniapp/node/batch-csv.mjs';
import { normalizePostProduction } from '../miniapp/node/post-production.mjs';
import { createFfmpeg } from '../miniapp/node/ffmpeg.mjs';
import { createStore } from '../miniapp/node/store.mjs';
import { start } from '../miniapp/node/server.mjs';

const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

function runFf(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { shell: false, windowsHide: true });
    let err = '';
    child.stderr?.on('data', (c) => { err += c.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exit ${code}: ${err.slice(-300)}`))));
  });
}

test('v2.5 unit: CSV/TSV SKU parser & brand post-production normalization', () => {
  const csv = [
    '商品名,卖点,受众,价格',
    '冰丝防晒衣,"UPF50+、冰感透气",通勤女生,¥99',
    '燕麦蛋白奶昔,0蔗糖;高饱腹,健身人群,¥69',
  ].join('\n');
  const parsedCsv = parseSkuCsvText(csv);
  assert.equal(parsedCsv.delimiter, 'csv');
  assert.equal(parsedCsv.skus.length, 2);
  assert.equal(parsedCsv.skus[0].productName, '冰丝防晒衣');
  assert.ok(parsedCsv.skus[0].sellingPoints.includes('UPF50+'));
  assert.ok(parsedCsv.skus[0].sellingPoints.includes('¥99'));

  const tsv = '产品名称\t核心卖点\t人群\n云感拖鞋\t踩屎感、防滑\t居家宝妈';
  const parsedTsv = parseSkuCsvText(tsv);
  assert.equal(parsedTsv.delimiter, 'tsv');
  assert.equal(parsedTsv.skus.length, 1);
  assert.equal(parsedTsv.skus[0].productName, '云感拖鞋');

  const pp = normalizePostProduction({
    customBgmMedia: { id: 'm_bgm_1', url: '/api/media/m_bgm_1', filename: 'brand.mp3' },
    watermarkMedia: { id: 'm_wm_1', url: '/api/media/m_wm_1', filename: 'logo.png' },
    watermarkPosition: 'bottom_left',
    watermarkOpacity: 0.7,
    coverTimestamp: 1.25,
  });
  assert.equal(pp.customBgmMedia.id, 'm_bgm_1');
  assert.equal(pp.watermarkMedia.id, 'm_wm_1');
  assert.equal(pp.watermarkPosition, 'bottom_left');
  assert.equal(pp.watermarkOpacity, 0.7);
  assert.equal(pp.coverTimestamp, 1.25);
});

test('v2.5 integration: CSV batch import + master ZIP export + PNG watermark + custom BGM + cover frame extraction + MCP #24-#25', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'cvs-v25-'));
  const dataDir = join(tempRoot, 'data');
  const synthDir = join(tempRoot, 'synth');
  await mkdir(synthDir, { recursive: true });

  const sampleMp4 = join(synthDir, 'sample.mp4');
  const customBgmWav = join(synthDir, 'custom_bgm.wav');
  await runFf(['-y', '-f', 'lavfi', '-i', 'color=c=0x1e293b:s=360x640:r=24:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', sampleMp4]);
  await runFf(['-y', '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=44100:duration=2', '-ac', '2', customBgmWav]);
  const mp4Bytes = await readFile(sampleMp4);
  const bgmBytes = await readFile(customBgmWav);
  const logoPngBytes = await readFile(join(PLUGIN_ROOT, 'icon.png'));

  let cloudMusicCalls = 0;
  const handle = await start({
    pluginId: 'commerce-video-studio',
    pluginRoot: PLUGIN_ROOT,
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    logger: { info() {}, warn() {}, error() {} },
    connector: {
      async list() {
        return {
          tools: [{ name: 'matrix__batch_text_to_music', toolRef: 'ref_music', provider: 'matrix' }],
          partial: false,
        };
      },
      async call(ref) {
        if (ref === 'ref_music') {
          cloudMusicCalls += 1;
          return { kind: 'connector', value: { code: 0, success_items: [] } };
        }
        return { kind: 'text', value: '{}' };
      },
    },
  });

  const base = `http://127.0.0.1:${handle.port}`;
  const ff = createFfmpeg();
  const mcp = async (method, params, id = 1) => {
    const r = await fetch(`${base}/mcp/commerce`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    return r.json();
  };

  try {
    // 1) CSV import batch
    const csvRes = await fetch(`${base}/api/batches/import-csv`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        csvText: '商品名,卖点,受众,价格\n冰感防晒衣,UPF50+、冰丝透气,通勤女生,¥99\n黑咖啡液,0糖0脂、冷萃即溶,打工人,¥39',
        sceneId: 'apparel',
        autoGenerate: false,
      }),
    });
    assert.equal(csvRes.status, 200);
    const csvData = await csvRes.json();
    assert.equal(csvData.ok, true);
    assert.equal(csvData.parsed.skus.length, 2);
    const batchId = csvData.batch.id;

    // Wait for batch draft creation to complete
    let batchState = null;
    for (let i = 0; i < 40; i += 1) {
      const bRes = await fetch(`${base}/api/batches/${batchId}`);
      batchState = (await bRes.json()).batch;
      if (batchState.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.equal(batchState.status, 'completed');
    assert.equal(batchState.items.length, 2);
    const firstProjId = batchState.items[0].projectId;
    assert.ok(firstProjId);

    // 2) Upload raw video + custom BGM + PNG watermark and run rerender-post (0 cloud music calls!)
    const upVid = await (await fetch(`${base}/api/media/upload?kind=video&filename=raw.mp4&projectId=${firstProjId}`, {
      method: 'POST',
      body: mp4Bytes,
    })).json();
    const upBgm = await (await fetch(`${base}/api/media/upload?kind=audio&filename=brand_bgm.wav&projectId=${firstProjId}`, {
      method: 'POST',
      body: bgmBytes,
    })).json();
    const upWm = await (await fetch(`${base}/api/media/upload?kind=image&filename=brand_logo.png&projectId=${firstProjId}`, {
      method: 'POST',
      body: logoPngBytes,
    })).json();

    const storeDirect = createStore(dataDir);
    await storeDirect.updateProject(firstProjId, (cur) => ({
      ...cur,
      rawOutputVideo: upVid.media,
      outputVideo: upVid.media,
    }));

    const rerenderRes = await fetch(`${base}/api/projects/${firstProjId}/rerender-post`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        includeBgm: true,
        reSynthesizeVoice: false,
        postProduction: {
          customBgmMedia: upBgm.media,
          watermarkMedia: upWm.media,
          watermarkPosition: 'top_right',
          watermarkOpacity: 0.8,
        },
      }),
    });
    assert.equal(rerenderRes.status, 200);
    const rrJobId = (await rerenderRes.json()).job.id;
    let rrJob = null;
    for (let i = 0; i < 60; i += 1) {
      rrJob = (await (await fetch(`${base}/api/jobs/${rrJobId}`)).json()).job;
      if (rrJob.status === 'completed' || rrJob.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(rrJob.status, 'completed', `rerender failed: ${rrJob?.error}`);
    assert.equal(cloudMusicCalls, 0, '配置自定义品牌 BGM 后不应调用云端 AI 音乐接口');
    assert.ok(rrJob.outputVideo?.id);
    const rrOutBuf = Buffer.from(await (await fetch(`${base}${rrJob.outputVideo.url}`)).arrayBuffer());
    const rrProbePath = join(tempRoot, 'rr_probe.mp4');
    await writeFile(rrProbePath, rrOutBuf);
    const rrProbe = await ff.probe(rrProbePath);
    assert.equal(rrProbe.hasAudio, true);
    assert.equal(rrProbe.audioSampleRate, 44100);

    // 回归：CSV 多行带引号单元格、字段内引号、非首列商品名不回退第0列、每行 sceneId 生效
    const { parseSkuCsvText } = await import('../miniapp/node/batch-csv.mjs');
    const complexCsv = [
      '序号,商品名,卖点,场景',
      '1,"24""旅行箱","轻便静音\n万向轮",apparel',
      '2,,空商品名应跳过,snack',
    ].join('\n');
    const complexParsed = parseSkuCsvText(complexCsv);
    assert.equal(complexParsed.skus.length, 1);
    assert.equal(complexParsed.skus[0].productName, '24"旅行箱');
    assert.deepEqual(complexParsed.skus[0].sellingPoints, ['轻便静音', '万向轮']);
    assert.equal(complexParsed.skus[0].sceneId, 'apparel');

    const perSkuBatchRes = await fetch(`${base}/api/batches/import-csv`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ csvText: complexCsv, sceneId: 'beauty', autoGenerate: false }),
    }).then((r) => r.json());
    assert.equal(perSkuBatchRes.batch.items[0].sceneId, 'apparel');

    // 3) Custom cover-frame extraction via REST & MCP #25 (plus 400 validation checks)
    for (const badTs of ['', null, 700, -1]) {
      const badCover = await fetch(`${base}/api/projects/${firstProjId}/cover-frame`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ timestampSec: badTs }),
      });
      assert.equal(badCover.status, 400, `timestampSec=${JSON.stringify(badTs)} must return 400`);
    }
    const coverRes = await fetch(`${base}/api/projects/${firstProjId}/cover-frame`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ timestampSec: 1.1, coverTitle: '夏日冰感防晒实测' }),
    });
    assert.equal(coverRes.status, 200);
    const coverJson = await coverRes.json();
    assert.equal(coverJson.timestampSec, 1.1);
    assert.ok(coverJson.thumbnail?.url?.startsWith('/api/media/'));

    const coverMcp = await mcp('tools/call', {
      name: 'commerce_set_cover_frame',
      arguments: { projectId: firstProjId, timestampSec: 0.8, coverTitle: 'MCP 抽帧封面' },
    });
    assert.ok(!coverMcp.result.isError);
    assert.equal(coverMcp.result.structuredContent.timestampSec, 0.8);

    // 4) Master Batch ZIP export (HTTP + MCP #24)
    const batchZipRes = await fetch(`${base}/api/batches/${batchId}/export-bundle`);
    assert.equal(batchZipRes.status, 200);
    assert.ok(String(batchZipRes.headers.get('content-type') || '').includes('application/zip'));
    const zipBuf = Buffer.from(await batchZipRes.arrayBuffer());
    assert.equal(zipBuf[0], 0x50);
    assert.equal(zipBuf[1], 0x4b);
    assert.ok(zipBuf.includes(Buffer.from('batch-summary.json')));
    assert.ok(zipBuf.includes(Buffer.from('batch-copy.txt')));

    const batchMcp = await mcp('tools/call', {
      name: 'commerce_export_batch_bundle',
      arguments: { batchId },
    });
    assert.ok(!batchMcp.result.isError);
    assert.ok(batchMcp.result.structuredContent.downloadPath.includes(`/api/batches/${batchId}/export-bundle`));

    // 5) Brand asset saves & protects customBgmMedia / watermarkMedia when source project is deleted
    const saveBrand = await (await fetch(`${base}/api/assets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'brand', projectId: firstProjId, name: '品牌全套水印规范' }),
    })).json();
    assert.ok(saveBrand.asset.payload.postProduction.watermarkMedia?.id);
    assert.ok(saveBrand.asset.payload.postProduction.customBgmMedia?.id);
    await fetch(`${base}/api/projects/${firstProjId}`, { method: 'DELETE' });
    const wmSurvive = await fetch(`${base}${saveBrand.asset.payload.postProduction.watermarkMedia.url}`);
    assert.equal(wmSurvive.status, 200, '源项目删除后品牌资产中的 PNG 水印必须保留');
  } finally {
    ff.dispose();
    await handle.dispose();
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 }).catch(() => {});
  }
});
