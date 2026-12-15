import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { SFX_PRESETS, buildBgmFadeFilter, generateSfxWavBuffer } from '../miniapp/node/audio-fx.mjs';
import { estimateEventCredits } from '../miniapp/node/ledger.mjs';
import { MCP_PATH } from '../miniapp/node/mcp.mjs';
import { SAFE_ZONE_PRESETS, generateAssDocument, normalizePostProduction } from '../miniapp/node/post-production.mjs';
import { start } from '../miniapp/node/server.mjs';
import { extractViralDna } from '../miniapp/node/viral-dna.mjs';

const PLUGIN_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

async function httpJson(base, path, options = {}) {
  const res = await fetch(`${base}${path}`, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

test('v3.2 unit: viral DNA extraction, zero-dep WAV SFX synthesis, safe-zone ASS & credit estimation', () => {
  // 1. Viral DNA
  const dna = extractViralDna(
    [
      {
        id: 'p1',
        title: '高转化口播',
        sceneId: 'talking_head',
        duration: 15,
        hooks: ['别划走！这件防晒衣太凉快了'],
        selectedHookIndex: 0,
        postProduction: { subtitleStyle: 'yellow_stroke' },
        metrics: { score: 88, ctr: 6.2, retention3s: 52, orders: 14, gmv: 1386 },
      },
      {
        id: 'p2',
        title: '普通测评',
        sceneId: 'ugc',
        duration: 8,
        hooks: ['开箱看看这个杯子'],
        selectedHookIndex: 0,
        postProduction: { subtitleStyle: 'clean_white' },
        metrics: { score: 42, ctr: 2.1, retention3s: 28, orders: 1, gmv: 69 },
      },
    ],
    [{ id: 'talking_head', name: '达人口播' }, { id: 'ugc', name: '真实种草' }],
  );
  assert.equal(dna.ready, true);
  assert.equal(dna.recommendedRecipe.sceneId, 'talking_head');
  assert.equal(dna.recommendedRecipe.subtitleStyle, 'yellow_stroke');
  assert.ok(dna.winningHooks.includes('别划走！这件防晒衣太凉快了'));

  // 2. Zero-dep SFX synthesis & BGM fade filter
  assert.equal(SFX_PRESETS.length, 4);
  for (const preset of ['whoosh', 'ding', 'countdown']) {
    const wav = generateSfxWavBuffer(preset);
    assert.ok(Buffer.isBuffer(wav) && wav.length > 4000, `${preset} WAV must be valid`);
    assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE');
  }
  assert.equal(generateSfxWavBuffer('none'), null);
  const fade = buildBgmFadeFilter({ durationSec: 12, fadeInSec: 1, fadeOutSec: 1.5 });
  assert.ok(fade.includes('afade=t=in') && fade.includes('afade=t=out'));

  // 3. Safe-zone ASS & post-production normalization
  const pp = normalizePostProduction({ safeZonePreset: 'douyin', subtitleFont: 'PingFang SC', sfxPreset: 'ding' });
  assert.equal(pp.safeZonePreset, 'douyin');
  assert.equal(pp.subtitleFont, 'PingFang SC');
  assert.equal(pp.sfxPreset, 'ding');
  assert.ok(SAFE_ZONE_PRESETS.douyin.marginR > SAFE_ZONE_PRESETS.default.marginR);
  const ass = generateAssDocument({
    project: { productName: '防晒衣', shots: [{ seconds: 4, voiceover: '冰丝凉感限时特惠', onScreenText: '限时¥99' }] },
    postProduction: pp,
    width: 720,
    height: 1280,
  });
  assert.ok(ass.includes('PingFang SC'));

  // Verify asymmetric MarginL/MarginR for Douyin safe-zone and karaokeHighlight=false
  assert.ok(ass.includes(',48,136,240,1'), 'Douyin safe-zone must apply asymmetric MarginL=48 and MarginR=136');
  const assNoKaraoke = generateAssDocument({
    project: { productName: '防晒衣', shots: [{ seconds: 4, voiceover: '限时¥99冰丝防晒衣', onScreenText: '限时¥99' }] },
    postProduction: { ...pp, karaokeHighlight: false },
    cues: [{ start: 0, end: 3, text: '限时¥99冰丝防晒衣' }],
    width: 720,
    height: 1280,
  });
  assert.ok(!assNoKaraoke.includes('{\\c&H'), 'karaokeHighlight=false must not inject inline keyword color tags');

  // 4. Credit estimation (canonical tiers + aliases)
  assert.equal(estimateEventCredits({ type: 'video_gen', tier: 'flagship_h3', shotCount: 2 }), 10);
  assert.equal(estimateEventCredits({ type: 'video_gen', tier: 'fast_h3_max', shotCount: 2 }), 4);
  assert.equal(estimateEventCredits({ type: 'video_gen', tier: 'real_cut', shotCount: 3 }), 0);
  assert.equal(estimateEventCredits({ type: 'local_render', tier: 'flagship_h3' }), 0);
});

test('v3.2 E2E: viral DNA -> new project injection, SFX preview API, ledger & ROI tracking, MCP #31', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cvs-v32-'));
  const app = await start({
    pluginRoot: PLUGIN_ROOT,
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
  });
  const base = `http://127.0.0.1:${app.port}`;

  try {
    // 1. Create a high-performing project and record metrics with GMV
    const p1Res = await httpJson(base, '/api/projects', {
      method: 'POST',
      body: JSON.stringify({
        productName: '胶原蛋白面膜',
        sceneId: 'beauty',
        duration: 14,
        postProduction: { subtitleStyle: 'yellow_stroke', safeZonePreset: 'xiaohongshu', sfxPreset: 'ding' },
      }),
    });
    assert.equal(p1Res.status, 200);
    const p1Id = p1Res.data.project.id;

    const mRes = await httpJson(base, `/api/projects/${p1Id}/metrics`, {
      method: 'PUT',
      body: JSON.stringify({ impressions: 12000, retention3s: 55, ctr: 6.5, orders: 22, gmv: 2178 }),
    });
    assert.equal(mRes.status, 200);
    assert.equal(mRes.data.metrics.gmv, 2178);

    // 2. Viral DNA endpoint returns distilled recipe
    const dnaRes = await httpJson(base, '/api/analytics/viral-dna');
    assert.equal(dnaRes.status, 200);
    assert.equal(dnaRes.data.viralDna.ready, true);
    assert.equal(dnaRes.data.viralDna.recommendedRecipe.sceneId, 'beauty');
    assert.equal(dnaRes.data.viralDna.recommendedRecipe.subtitleStyle, 'yellow_stroke');

    // 3. New project with useViralDna: true automatically adopts winning scene & subtitle style
    const p2Res = await httpJson(base, '/api/projects', {
      method: 'POST',
      body: JSON.stringify({ productName: '补水精华液', useViralDna: true }),
    });
    assert.equal(p2Res.status, 200);
    assert.equal(p2Res.data.project.sceneId, 'beauty');
    assert.equal(p2Res.data.project.postProduction.subtitleStyle, 'yellow_stroke');
    assert.ok(p2Res.data.project.viralDnaApplied);

    // 4. Audio SFX preview endpoint produces real playable WAV asset
    const sfxRes = await httpJson(base, '/api/audio-fx/preview', {
      method: 'POST',
      body: JSON.stringify({ preset: 'whoosh' }),
    });
    assert.equal(sfxRes.status, 200);
    assert.ok(sfxRes.data.media.id && sfxRes.data.media.bytes > 4000);

    // 5. Ledger recording & ROI calculation
    const recRes = await httpJson(base, '/api/ledger/record', {
      method: 'POST',
      body: JSON.stringify({ projectId: p1Id, type: 'video_gen', tier: 'fast_hd', shotCount: 3, renderDurationMs: 4200 }),
    });
    assert.equal(recRes.status, 200);
    assert.equal(recRes.data.entry.estimatedCredits, 6);

    const costRes = await httpJson(base, `/api/projects/${p1Id}/cost`);
    assert.equal(costRes.status, 200);
    assert.equal(costRes.data.cost.totalCredits, 6);
    assert.equal(costRes.data.cost.gmv, 2178);
    assert.ok(costRes.data.cost.roi > 100);

    const summaryRes = await httpJson(base, '/api/ledger/summary');
    assert.equal(summaryRes.status, 200);
    assert.equal(summaryRes.data.totalCredits, 6);
    assert.equal(summaryRes.data.totalGmv, 2178);

    // 6. MCP #31 commerce_get_viral_dna_and_roi
    const mcpRes = await httpJson(base, MCP_PATH, {
      method: 'POST',
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 31,
        method: 'tools/call',
        params: { name: 'commerce_get_viral_dna_and_roi', arguments: { projectId: p1Id } },
      }),
    });
    assert.equal(mcpRes.status, 200);
    const parsed = JSON.parse(mcpRes.data.result.content[0].text);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.viralDna.recommendedRecipe.sceneId, 'beauty');
    assert.equal(parsed.projectCost.totalCredits, 6);
  } finally {
    await app.dispose();
    await rm(dataDir, { recursive: true, force: true });
  }
});
