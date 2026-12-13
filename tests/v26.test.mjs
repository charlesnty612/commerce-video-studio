import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SUPPORTED_LOCALES,
  getLocaleConfig,
  localizeProjectContent,
  wrapLocalizedCaption,
} from '../miniapp/node/localization.mjs';
import { buildWinnerClonePayload, normalizeMetrics } from '../miniapp/node/metrics.mjs';
import { buildSubtitleCues, generateAssDocument } from '../miniapp/node/post-production.mjs';
import { createAssetHandlers } from '../miniapp/node/pipeline/assets.mjs';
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

test('v2.6 unit: localization helpers, metrics scoring & winner clone payload', async () => {
  assert.equal(SUPPORTED_LOCALES.length, 5);
  assert.equal(getLocaleConfig('en').code, 'en');
  assert.equal(getLocaleConfig('ja').wordWrap, false);

  const wrapped = wrapLocalizedCaption('Ultra cool breathable summer UV jacket for daily commute', 20, true);
  assert.ok(Array.isArray(wrapped) && wrapped.length >= 2, 'word-wrap should split into multiple lines');
  assert.ok(wrapped.every((line) => line.length <= 20));

  const localized = await localizeProjectContent({
    project: {
      productName: '冰丝防晒衣',
      sellingPoints: ['UPF50+ 冰感透气', '到手价 99元'],
      shots: [{ id: 's1', voiceover: '夏天穿它冰凉透气不闷汗', onScreenText: 'UPF50+冰感防晒' }],
      publishCopy: { title: '夏天防晒就选它', hashtags: ['#防晒衣'], cta: '点击小黄车' },
    },
    targetLang: 'en',
  });
  assert.equal(localized.locale.code, 'en');
  assert.equal(localized.shots.length, 1);
  assert.ok(localized.publishCopy.title.length > 0);

  // 回归：英文字幕按词边界换行不得在单词中间截断，且不泄露中文价格角标
  const enCues = buildSubtitleCues(
    {
      shots: [{ id: 's1', voiceover: 'Ultra breathable summer cooling jacket for daily outdoor commute' }],
      duration: 6,
    },
    { totalDuration: 6, maxCharsPerCue: 28, wordWrap: true },
  );
  assert.ok(enCues.length >= 2);
  assert.ok(enCues.every((c) => !/breat$|summ$|jack$/.test(c.text)));
  const enAss = generateAssDocument({
    project: {
      productName: 'UV Cooling Jacket',
      sellingPoints: ['UPF50+ Breathable'],
      hooks: ['Stay cool all summer'],
      postProduction: { badgeText: 'UPF50+ Breathable' },
    },
    cues: enCues,
    targetLang: 'en',
  });
  assert.doesNotMatch(enAss, /99元|冰感透气/);

  // 回归：normalizeMetrics 尊重显式指定的 winningVariantTag 与清空操作
  const metricsExplicit = normalizeMetrics({
    impressions: 20000,
    retention3s: 52,
    ctr: 7.5,
    orders: 60,
    winningVariantTag: 'A',
    variantMetrics: [
      { variantTag: 'A', impressions: 8000, retention3s: 38, ctr: 4.1, orders: 12 },
      { variantTag: 'B', impressions: 12000, retention3s: 58, ctr: 8.2, orders: 48 },
    ],
  });
  assert.equal(metricsExplicit.winningVariantTag, 'A');
  const metricsCleared = normalizeMetrics({ winningVariantTag: '', variantMetrics: metricsExplicit.variantMetrics });
  assert.equal(metricsCleared.winningVariantTag, null);

  const metrics = normalizeMetrics({
    impressions: 20000,
    retention3s: 52,
    ctr: 7.5,
    orders: 60,
    variantMetrics: [
      { variantTag: 'A', impressions: 8000, retention3s: 38, ctr: 4.1, orders: 12 },
      { variantTag: 'B', impressions: 12000, retention3s: 58, ctr: 8.2, orders: 48 },
    ],
  });
  assert.ok(metrics.score > 0);
  assert.equal(metrics.winningVariantTag, 'B');

  const clonePayload = buildWinnerClonePayload({
    id: 'proj_src_1',
    title: '冰丝防晒衣-测款',
    productName: '冰丝防晒衣',
    sceneId: 'apparel',
    shots: [{ id: 's1', voiceover: '原开头', caption: '原字幕', seconds: 5 }],
    abVariants: [{ variantTag: 'B', hookText: '胜出黄金3秒Hook', caption: '胜出字幕' }],
    metrics,
  });
  assert.equal(clonePayload.clonedFromProjectId, 'proj_src_1');
  assert.equal(clonePayload.clonedWinningVariant, 'B');
  assert.equal(clonePayload.shots[0].voiceover, '胜出黄金3秒Hook');

  const assetHandlers = createAssetHandlers({
    store: {
      listProjects: async () => [{
        id: 'p1',
        localizedExports: [
          { lang: 'en', video: { id: 'm_loc_v1' }, thumbnail: { id: 'm_loc_t1' } },
        ],
      }],
      listAssets: async () => [],
    },
    mediaStore: {},
    loadScenes: async () => [],
    updateScript: async () => {},
    emit: () => {},
  });
  const protectedIds = await assetHandlers.collectProtectedMediaIds();
  assert.ok(protectedIds.has('m_loc_v1'));
  assert.ok(protectedIds.has('m_loc_t1'));
});

test('v2.6 integration: zero-credit localize + metrics loop + clone-winner + MCP #26', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'cvs-v26-'));
  const dataDir = join(tempRoot, 'data');
  const synthDir = join(tempRoot, 'synth');
  await mkdir(synthDir, { recursive: true });

  const sampleMp4 = join(synthDir, 'source.mp4');
  await runFf([
    '-y',
    '-f', 'lavfi', '-i', 'color=c=0x1e293b:s=360x640:d=2:r=24',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest',
    sampleMp4,
  ]);
  const sampleMp3 = join(synthDir, 'tts.mp3');
  await runFf(['-y', '-f', 'lavfi', '-i', 'sine=frequency=660:duration=1.5', '-c:a', 'libmp3lame', sampleMp3]);
  const sampleMp3Buf = await readFile(sampleMp3);

  let ttsShouldFail = false;
  const { createServer } = await import('node:http');
  const mediaSrv = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'audio/mpeg' });
    res.end(sampleMp3Buf);
  });
  await new Promise((r) => mediaSrv.listen(0, '127.0.0.1', r));
  const mediaPort = mediaSrv.address().port;

  const connector = {
    async list() {
      return {
        tools: [{ toolRef: 'ref_tts', name: 'matrix__synthesize_speech' }],
        partial: false,
      };
    },
    async call(ref) {
      if (ref === 'ref_tts') {
        if (ttsShouldFail) throw new Error('mock tts outage');
        return { kind: 'connector', value: { code: 0, success_items: [{ url: `http://127.0.0.1:${mediaPort}/tts.mp3` }] } };
      }
      return { kind: 'connector', value: { code: 0, success_items: [] } };
    },
  };

  const handle = await start({
    pluginRoot: PLUGIN_ROOT,
    dataDir,
    host: '127.0.0.1',
    port: 0,
    env: {},
    connector,
    agent: {
      async run() {
        return {
          text: JSON.stringify({
            productName: 'Ice Silk UV Sleeves',
            badgeText: 'UPF50+ Cooling',
            coverTitle: 'Beat Summer Sunburn',
            publishCopy: { title: 'Keep arms cool while driving', hashtags: ['#uvsleeves'], cta: 'Shop now' },
            shots: [{ id: 's1', voiceover: 'Driving in summer sun? Stay cool instantly!', onScreenText: 'UPF50+ Cool' }],
          }),
        };
      },
    },
  });

  const base = `http://127.0.0.1:${handle.port}`;
  try {
    const bootRes = await fetch(`${base}/api/bootstrap`);
    assert.equal(bootRes.status, 200);
    const boot = await bootRes.json();
    assert.equal(boot.supportedLocales.length, 5);

    const createRes = await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        productName: '冰感防晒袖套',
        sellingPoints: 'UPF50+、冰丝透气、开车防晒',
        sceneId: boot.scenes[0].id,
      }),
    });
    assert.equal(createRes.status, 200);
    const { project } = await createRes.json();

    const mp4Buf = await readFile(sampleMp4);
    const upRes = await fetch(`${base}/api/media/upload`, {
      method: 'POST',
      headers: {
        'content-type': 'video/mp4',
        'x-file-name': encodeURIComponent('source.mp4'),
      },
      body: mp4Buf,
    });
    assert.equal(upRes.status, 200);
    const { media: uploadedVideo } = await upRes.json();

    const store = createStore(dataDir);
    await store.updateProject(project.id, (cur) => ({
      ...cur,
      status: 'completed',
      rawOutputVideo: uploadedVideo,
      outputVideo: uploadedVideo,
      shots: [
        { id: 's1', index: 1, title: '痛点钩子', seconds: 2, voiceover: '开车晒黑胳膊？试试这双冰丝袖套', onScreenText: '开车防晒必备', clipSource: 'real', trimStart: 0.2, trimEnd: 1.8 },
      ],
      includeBgm: false,
      abVariants: [
        { variantTag: 'A', hookText: '普通钩子A', caption: '普通A' },
        { variantTag: 'B', hookText: '爆款钩子B：3秒降温5度', caption: '3秒降温5度' },
      ],
      publishCopy: { title: '开车不怕晒黑的秘密', hashtags: ['#防晒袖套'], cta: '点左下角' },
    }));

    // 1. POST /api/projects/:id/localize (zero cloud video credits + agent translation)
    const locRes = await fetch(`${base}/api/projects/${project.id}/localize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targetLang: 'en' }),
    });
    assert.equal(locRes.status, 200);
    const locData = await locRes.json();
    assert.equal(locData.ok, true);
    assert.equal(locData.localizedExport.lang, 'en');
    assert.equal(locData.localizedExport.usedAgent, true);
    assert.ok(locData.localizedExport.video?.id);
    assert.ok(locData.localizedExport.video?.url);

    // 1b. Invalid targetLang returns 400; missing project returns 404
    const badLangRes = await fetch(`${base}/api/projects/${project.id}/localize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targetLang: 'xx' }),
    });
    assert.equal(badLangRes.status, 400);
    const missingProjRes = await fetch(`${base}/api/projects/no_such_proj/localize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targetLang: 'en' }),
    });
    assert.equal(missingProjRes.status, 404);

    // 1c. TTS failure must NOT silently mix Chinese audio
    ttsShouldFail = true;
    const ttsFailRes = await fetch(`${base}/api/projects/${project.id}/localize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targetLang: 'es' }),
    });
    assert.equal(ttsFailRes.status, 502);
    ttsShouldFail = false;

    // Verify localized video is downloadable via /api/media/:id
    const dlRes = await fetch(`${base}${locData.localizedExport.video.url}`);
    assert.equal(dlRes.status, 200);
    const dlBytes = new Uint8Array(await dlRes.arrayBuffer());
    assert.ok(dlBytes.byteLength > 1000);

    // 2. PUT /api/projects/:id/metrics
    const metRes = await fetch(`${base}/api/projects/${project.id}/metrics`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        impressions: 15000,
        retention3s: 55,
        ctr: 8.1,
        orders: 45,
        winningVariantTag: 'B',
      }),
    });
    assert.equal(metRes.status, 200);
    const metData = await metRes.json();
    assert.equal(metData.ok, true);
    assert.equal(metData.metrics.winningVariantTag, 'B');
    assert.ok(metData.metrics.score > 0);

    // 3. POST /api/projects/:id/clone-winner
    const cloneRes = await fetch(`${base}/api/projects/${project.id}/clone-winner`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(cloneRes.status, 200);
    const cloneData = await cloneRes.json();
    assert.equal(cloneData.ok, true);
    assert.notEqual(cloneData.project.id, project.id);
    assert.equal(cloneData.project.clonedFromProjectId, project.id);
    assert.equal(cloneData.project.clonedWinningVariant, 'B');
    assert.equal(cloneData.project.shots[0].voiceover, '3秒降温5度');
    assert.equal(cloneData.project.shots[0].clipSource, null);
    assert.equal(cloneData.project.shots[0].trimStart, 0);
    assert.equal(cloneData.project.includeBgm, false);
    assert.ok(cloneData.project.pacing);
    assert.ok(cloneData.project.compliance);

    // 4. MCP tool #26: commerce_localize_project (Japanese)
    const mcpRes = await fetch(`${base}/mcp/commerce`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 26,
        method: 'tools/call',
        params: {
          name: 'commerce_localize_project',
          arguments: { projectId: project.id, targetLang: 'ja' },
        },
      }),
    });
    assert.equal(mcpRes.status, 200);
    const mcpJson = await mcpRes.json();
    assert.equal(mcpJson.result.isError, undefined);
    const parsedMcp = mcpJson.result.structuredContent || JSON.parse(mcpJson.result.content[0].text);
    assert.equal(parsedMcp.targetLang, 'ja');
    assert.ok(parsedMcp.localizedExport?.video?.id);
  } finally {
    await handle.dispose();
    await new Promise((r) => mediaSrv.close(r));
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 }).catch(() => {});
  }
});
