import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { decodeHostConnectorValue } from '../miniapp/node/host-connector-value.mjs';
import { createUploadSignal } from '../miniapp/node/provider-upload.mjs';
import { createMediaStore } from '../miniapp/node/media-store.mjs';
import { createStore } from '../miniapp/node/store.mjs';
import {
  buildUnderstandCompressionArgs,
  canApplyXfade,
  createFfmpeg,
  escapeFilterPath,
  understandingPlan,
} from '../miniapp/node/ffmpeg.mjs';
import { autoFixComplianceText, checkComplianceText, loadComplianceRules } from '../miniapp/node/compliance.mjs';
import {
  buildCreativePitches,
  buildDeterministicProductDna,
  buildSceneWorkflowScript,
  compileImagePrompt,
  compileVideoPrompt,
  evaluateProjectPacing,
  evaluateShotPacing,
  SPEAKING_CHARS_PER_SEC,
} from '../miniapp/node/creative-engine.mjs';
import { start } from '../miniapp/node/server.mjs';
import { isJobPollExpired } from '../miniapp/node/pipeline.mjs';
import {
  buildSubtitleCues,
  extractCommerceHighlights,
  generateAssDocument,
  generateCoverCardAss,
  highlightAssKeywords,
  normalizePostProduction,
  splitCaptionSegments,
} from '../miniapp/node/post-production.mjs';

const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { shell: false, windowsHide: true });
    let err = '';
    child.stderr.on('data', (c) => { err += c.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`ffmpeg exited ${code}: ${err.slice(-300)}`));
      else resolve();
    });
  });
}

test('1. MiniMax Code v3.1.20+ manifest and package contract validation', async () => {
  const pluginJson = JSON.parse(await readFile(join(PLUGIN_ROOT, '.minimax-plugin', 'plugin.json'), 'utf8'));
  const pkgJson = JSON.parse(await readFile(join(PLUGIN_ROOT, 'package.json'), 'utf8'));
  const miniappJson = JSON.parse(await readFile(join(PLUGIN_ROOT, 'miniapp', 'miniapp.json'), 'utf8'));
  const mcpJson = JSON.parse(await readFile(join(PLUGIN_ROOT, 'servers.mcp.json'), 'utf8'));

  assert.equal(pluginJson.schemaVersion, 1);
  assert.equal(pluginJson.name, 'commerce-video-studio');
  assert.ok(pluginJson.exampleQueries.length >= 1);
  await assert.doesNotReject(() => access(join(PLUGIN_ROOT, pluginJson.icon)));
  await assert.doesNotReject(() => access(join(PLUGIN_ROOT, pluginJson.skills[0])));

  const iconBytes = await readFile(join(PLUGIN_ROOT, pluginJson.icon));
  assert.deepEqual([...iconBytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);

  assert.deepEqual(Object.keys(pkgJson.mcode), ['schemaVersion', 'miniApp']);
  assert.equal(pkgJson.mcode.schemaVersion, 2);
  assert.equal(pkgJson.mcode.miniApp, './miniapp/miniapp.json');

  assert.equal(miniappJson.schemaVersion, 1);
  assert.equal(miniappJson.engines.mcode, '>=3.1.20');
  assert.equal(miniappJson.runtime.lifecycle, 'on-demand');
  assert.ok(!miniappJson.surface.path.startsWith('/__mavis'));
  assert.ok(miniappJson.permissions && !miniappJson.agentAccess && !miniappJson.hostConnectorAccess);
  assert.deepEqual(miniappJson.permissions.agent, ['run']);
  assert.deepEqual(miniappJson.permissions.connector, ['matrix']);

  for (const rel of [...miniappJson.artifacts.client, ...miniappJson.artifacts.node]) {
    await assert.doesNotReject(() => access(join(PLUGIN_ROOT, rel)));
  }

  for (const ep of miniappJson.mcpEndpoints) {
    assert.ok(!ep.path.startsWith('/__mavis'));
    assert.ok(mcpJson.mcpServers[ep.server]);
    assert.equal(mcpJson.mcpServers[ep.server].type, 'streamable-http');
  }

  await assert.rejects(() => access(join(PLUGIN_ROOT, 'node_modules')));
});

test('2. 8 scenes and 8 viral presets integrity', async () => {
  const scenes = JSON.parse(await readFile(join(PLUGIN_ROOT, 'miniapp', 'templates', 'scenes.json'), 'utf8'));
  const presets = JSON.parse(await readFile(join(PLUGIN_ROOT, 'miniapp', 'templates', 'presets.json'), 'utf8'));

  assert.equal(scenes.length, 8);
  assert.equal(presets.length, 8);
  const sceneIds = new Set(scenes.map((s) => s.id));
  for (const s of scenes) {
    assert.ok(s.name && s.tagline && s.hookFormulas.length === 3 && s.shotBlueprint.length >= 3);
  }
  for (const p of presets) {
    assert.ok(sceneIds.has(p.sceneId), `preset ${p.id} references valid scene ${p.sceneId}`);
    assert.ok(p.sampleHooks.length >= 3 && p.shotTemplates.length >= 3);
  }

  // v2.0：每个场景都必须带玩法（workflow）元数据，供单镜 / 多镜与双锁品首尾帧调度。
  for (const s of scenes) {
    assert.ok(
      typeof s.workflowPromptLabel === 'string' && s.workflowPromptLabel.trim().length > 0,
      `scene ${s.id} 缺少 workflowPromptLabel`,
    );
    assert.equal(typeof s.supportsDualLockFrame, 'boolean', `scene ${s.id} 缺少 supportsDualLockFrame`);
    assert.ok(
      ['single', 'multi_shot'].includes(s.recommendedProductionMode),
      `scene ${s.id} 的 recommendedProductionMode 只能是 single / multi_shot`,
    );
    assert.ok(
      Array.isArray(s.workflowOptions) && s.workflowOptions.length >= 3,
      `scene ${s.id} 至少要有 3 套玩法`,
    );
    for (const option of s.workflowOptions) {
      assert.ok(option.id && option.label && option.visualStyle && option.toneHint && option.cameraStyle);
      assert.equal(typeof option.supportsFirstLast, 'boolean');
    }
    assert.equal(new Set(s.workflowOptions.map((o) => o.id)).size, s.workflowOptions.length);
  }

  const drama = scenes.find((s) => s.id === 'drama');
  assert.equal(drama.workflowOptions.length, 4);
  assert.deepEqual(
    drama.workflowOptions.map((o) => o.id),
    ['bestie_twist', 'office_awkward', 'family_daily', 'ancient_travel'],
  );
  assert.equal(drama.recommendedProductionMode, 'multi_shot');

  const apparel = scenes.find((s) => s.id === 'apparel');
  assert.equal(apparel.supportsDualLockFrame, true);
  assert.equal(apparel.recommendedProductionMode, 'single');
  assert.ok(apparel.workflowOptions.every((o) => o.supportsFirstLast === true));
});

test('3. Compliance scanner and auto-fix across all 4 risk categories', async () => {
  const rules = await loadComplianceRules(PLUGIN_ROOT);
  const sample = '全网最便宜！100%有效根治敏感问题，加微信立领！';
  const report = checkComplianceText(sample, rules);

  assert.equal(report.passed, false);
  const categories = new Set(report.hits.map((h) => h.category));
  assert.ok(categories.has('极限词'));
  assert.ok(categories.has('医疗功效红线'));
  assert.ok(categories.has('虚假承诺'));
  assert.ok(categories.has('站外导流敏感词'));

  const fixed = autoFixComplianceText(sample, rules);
  const after = checkComplianceText(fixed, rules);
  assert.equal(after.passed, true);
  assert.equal(after.score, 100);
});

test('4. decodeHostConnectorValue and ffmpeg tiered compression planner', () => {
  const nested = [{ type: 'text', text: JSON.stringify(JSON.stringify({ code: 0, task_id: 't_1' })) }];
  assert.deepEqual(decodeHostConnectorValue(nested), { code: 0, task_id: 't_1' });

  const plan = understandingPlan({ bytes: 8 * 1024 * 1024, duration: 20, width: 1080, height: 1920, fps: 60 });
  assert.equal(plan.compress, true);
  assert.equal(plan.tiers.length, 2);

  const args = buildUnderstandCompressionArgs({
    input: 'in.mp4',
    output: 'out.mp4',
    tier: plan.tiers[0],
    width: 1080,
    height: 1920,
    fps: 60,
    duration: 20,
    hasAudio: true,
  });
  assert.ok(args.includes('-t') && args.includes('12'));
  assert.ok(args.includes('libx264'));
});

test('5. Full HTTP, Media Range, Mock Matrix Pipeline (with real ffmpeg muxing), Restart Recovery, and MCP test', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'commerce-studio-test-'));
  const dataDir = join(tempRoot, 'data');
  const fixtureDir = join(tempRoot, 'fixtures');
  await rm(fixtureDir, { recursive: true, force: true }).catch(() => {});
  await import('node:fs/promises').then((fs) => fs.mkdir(fixtureDir, { recursive: true }));

  // Synthesize real 1s test MP4 video & 1s test MP3 audio using local ffmpeg
  const sampleMp4 = join(fixtureDir, 'sample.mp4');
  const sampleAudio = join(fixtureDir, 'voice.mp3');
  await runFfmpeg([
    '-y', '-f', 'lavfi', '-i', 'color=c=orange:s=360x640:d=1:r=24',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', sampleMp4,
  ]);
  await runFfmpeg([
    '-y', '-f', 'lavfi', '-i', 'sine=frequency=520:duration=1',
    '-c:a', 'libmp3lame', sampleAudio,
  ]);
  const sampleMp4Bytes = await readFile(sampleMp4);
  const sampleAudioBytes = await readFile(sampleAudio);
  const iconPngBytes = await readFile(join(PLUGIN_ROOT, 'icon.png'));

  // Local mock media & signed-upload HTTP server
  let uploadedCount = 0;
  const mockCdn = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/upload' && req.method === 'POST') {
      for await (const _ of req) { /* drain */ }
      uploadedCount += 1;
      res.writeHead(200);
      return res.end('ok');
    }
    if (reqUrl.pathname === '/lock.png') {
      res.writeHead(200, { 'content-type': 'image/png' });
      return res.end(iconPngBytes);
    }
    if (reqUrl.pathname === '/gen.mp4') {
      res.writeHead(200, { 'content-type': 'video/mp4' });
      return res.end(sampleMp4Bytes);
    }
    if (reqUrl.pathname === '/voice.mp3') {
      res.writeHead(200, { 'content-type': 'audio/mpeg' });
      return res.end(sampleAudioBytes);
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockCdn.listen(0, '127.0.0.1', r));
  const cdnPort = mockCdn.address().port;
  const cdnBase = `http://127.0.0.1:${cdnPort}`;

  let imageAttempts = 0;
  let videoPolls = 0;

  const mockTools = [
    { name: 'matrix__upload_temp_url', toolRef: 'ref_upload', provider: 'matrix' },
    { name: 'matrix__describe_images', toolRef: 'ref_img_understand', provider: 'matrix' },
    { name: 'matrix__videos_understand', toolRef: 'ref_vid_understand', provider: 'matrix' },
    { name: 'matrix__generate_image', toolRef: 'ref_gen_img', provider: 'matrix' },
    { name: 'matrix__submit_video_generation', toolRef: 'ref_vid_sub', provider: 'matrix' },
    { name: 'matrix__query_video_generation', toolRef: 'ref_vid_qry', provider: 'matrix' },
    { name: 'matrix__synthesize_speech', toolRef: 'ref_tts', provider: 'matrix' },
    { name: 'matrix__batch_text_to_music', toolRef: 'ref_music', provider: 'matrix' },
    { name: 'matrix__get_asset_url', toolRef: 'ref_asset_url', provider: 'matrix' },
  ];

  const mockConnector = {
    async list() {
      return { tools: mockTools, partial: false };
    },
    async call(ref, args) {
      if (ref === 'ref_upload') {
        return {
          kind: 'connector',
          value: {
            code: 0,
            upload_host: `${cdnBase}/upload`,
            temp_url: `${cdnBase}/uploaded/${args.filename}`,
            fields: { token: 'mock' },
          },
        };
      }
      if (ref === 'ref_img_understand') {
        return { kind: 'connector', value: { code: 0, description: '烟台红富士苹果礼盒，红润饱满脆甜' } };
      }
      if (ref === 'ref_vid_understand') {
        return { kind: 'connector', value: { code: 0, description: '黄金3秒直接掰开爆汁苹果，紧接果园现摘展示与优惠引导' } };
      }
      if (ref === 'ref_gen_img') {
        imageAttempts += 1;
        if (imageAttempts === 1) {
          throw Object.assign(new Error('30s timeout'), { code: 'CONNECTOR_TIMEOUT' });
        }
        return { kind: 'connector', value: { code: 0, success_items: [{ url: `${cdnBase}/lock.png` }] } };
      }
      if (ref === 'ref_tts') {
        return { kind: 'connector', value: { code: 0, success_items: [{ url: `${cdnBase}/voice.mp3` }] } };
      }
      if (ref === 'ref_music') {
        return { kind: 'connector', value: { code: 0, success_items: [] } };
      }
      if (ref === 'ref_vid_sub') {
        return { kind: 'connector', value: { code: 0, task_id: 'vt_mock_123' } };
      }
      if (ref === 'ref_vid_qry') {
        videoPolls += 1;
        if (videoPolls === 1) {
          return { kind: 'connector', value: { code: 0, status: 'processing' } };
        }
        return { kind: 'connector', value: { code: 0, status: 'succeeded', video_url: `${cdnBase}/gen.mp4` } };
      }
      throw new Error(`Unexpected tool ref ${ref}`);
    },
  };

  const mockAgent = {
    async run({ text }) {
      if (text.includes('suggestedSceneId')) {
        return {
          status: 'finished',
          text: JSON.stringify({
            productName: '烟台脆甜红富士',
            sellingPoints: ['果园现摘不打蜡', '一口爆汁清甜', '坏果包赔直发'],
            targetAudience: '家庭买水果人群',
            suggestedSceneId: 'snacks_daily',
          }),
        };
      }
      return { status: 'finished', text: '{}' };
    },
  };

  let handle = await start({
    pluginId: 'commerce-video-studio',
    pluginRoot: PLUGIN_ROOT,
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    connector: mockConnector,
    agent: mockAgent,
  });

  try {
    const base = `http://127.0.0.1:${handle.port}`;

    // HTML & Bootstrap
    const htmlRes = await fetch(`${base}/studio`);
    assert.equal(htmlRes.status, 200);
    const htmlText = await htmlRes.text();
    assert.ok(htmlText.includes('带货快拍'));

    const boot = await (await fetch(`${base}/api/bootstrap`)).json();
    assert.equal(boot.scenes.length, 8);
    assert.equal(boot.capabilities.connectorAvailable, true);
    assert.equal(boot.capabilities.ffmpegAvailable, true);

    // Upload image + test HTTP 206 Range & download header
    const upImgRes = await fetch(`${base}/api/media/upload?filename=apple.png&kind=image`, {
      method: 'POST',
      body: iconPngBytes,
    });
    const upImg = (await upImgRes.json()).media;
    assert.ok(upImg.id.startsWith('m_'));

    const rangeRes = await fetch(`${base}${upImg.url}?download=myapple.png`, {
      headers: { Range: 'bytes=0-15' },
    });
    assert.equal(rangeRes.status, 206);
    assert.ok(rangeRes.headers.get('content-disposition').includes('myapple.png'));
    const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
    assert.equal(rangeBuf.length, 16);

    // Upload reference video
    const upVidRes = await fetch(`${base}/api/media/upload?filename=ref.mp4&kind=video`, {
      method: 'POST',
      body: sampleMp4Bytes,
    });
    const upVid = (await upVidRes.json()).media;

    // Create project & run product analysis + remix + lock-frame (verifies 2K timeout -> 1K fallback)
    const created = await (await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sceneId: 'snacks_daily',
        mode: 'remix',
        productMedia: [upImg],
        referenceVideo: upVid,
      }),
    })).json();
    const pid = created.project.id;

    const analyzed = await (await fetch(`${base}/api/projects/${pid}/analyze-product`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })).json();
    assert.equal(analyzed.project.productName, '烟台脆甜红富士');

    const remixed = await (await fetch(`${base}/api/projects/${pid}/analyze-reference`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mediaId: upVid.id }),
    })).json();
    assert.ok(remixed.project.referenceBreakdown.summary);

    const locked = await (await fetch(`${base}/api/projects/${pid}/lock-frame`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })).json();
    assert.equal(imageAttempts, 2); // 1st 2K timed out, 2nd 1K succeeded
    assert.ok(locked.project.lockFrame.url.startsWith('/api/media/'));

    // Start async video generation
    const genRes = await (await fetch(`${base}/api/projects/${pid}/generate-video`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tier: 'token_plan' }),
    })).json();
    const jobId = genRes.job.id;

    // Wait until submission reaches 'polling' state (with providerTaskId persisted)
    let jobState = null;
    for (let i = 0; i < 40; i += 1) {
      await new Promise((r) => setTimeout(r, 80));
      const jr = await (await fetch(`${base}/api/jobs/${jobId}`)).json();
      jobState = jr.job;
      if (jobState.status === 'polling' || jobState.status === 'completed') break;
    }
    assert.equal(jobState.providerTaskId, 'vt_mock_123');

    // Simulate MiniMax Code service restart before polling completes!
    await handle.dispose();
    handle = await start({
      pluginId: 'commerce-video-studio',
      pluginRoot: PLUGIN_ROOT,
      dataDir,
      listen: { host: '127.0.0.1', port: 0 },
      connector: mockConnector,
      agent: mockAgent,
    });
    const restartedBase = `http://127.0.0.1:${handle.port}`;

    // Wait for restored poller to pick up vt_mock_123 and mux audio + video with local ffmpeg
    let finalJob = null;
    for (let i = 0; i < 70; i += 1) {
      await new Promise((r) => setTimeout(r, 200));
      const jr = await (await fetch(`${restartedBase}/api/jobs/${jobId}`)).json();
      finalJob = jr.job;
      if (finalJob.status === 'completed' || finalJob.status === 'failed') break;
    }
    assert.equal(finalJob.status, 'completed', `Job error: ${finalJob?.error}`);
    assert.ok(finalJob.outputVideo.url.startsWith('/api/media/'));
    assert.ok(finalJob.outputThumbnail.url.startsWith('/api/media/'));

    // MCP Streamable HTTP tests (initialize, tools/list, all 10 tools, and invalid arg rejection)
    const mcpCall = async (method, params = {}, id = 1) => {
      const r = await fetch(`${restartedBase}/mcp/commerce`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      });
      return r.json();
    };

    const initRpc = await mcpCall('initialize');
    assert.equal(initRpc.result.serverInfo.name, 'commerce-video-studio');

    const toolsRpc = await mcpCall('tools/list');
    assert.ok(toolsRpc.result.tools.length >= 27);

    const listScenesRpc = await mcpCall('tools/call', { name: 'commerce_list_scenes', arguments: {} });
    assert.equal(listScenesRpc.result.structuredContent.scenes.length, 8);

    const listProjRpc = await mcpCall('tools/call', { name: 'commerce_list_projects', arguments: {} });
    assert.ok(listProjRpc.result.structuredContent.projects.length >= 1);

    const getProjRpc = await mcpCall('tools/call', { name: 'commerce_get_project', arguments: { projectId: pid } });
    assert.equal(getProjRpc.result.structuredContent.project.id, pid);

    const createRpc = await mcpCall('tools/call', {
      name: 'commerce_create_project',
      arguments: { sceneId: 'drama', productName: '测试短剧好物' },
    });
    const pid2 = createRpc.result.structuredContent.project.id;

    const updateRpc = await mcpCall('tools/call', {
      name: 'commerce_update_script',
      arguments: {
        projectId: pid2,
        hooks: ['全网最棒的新品？看这个！', '第二版开头', '第三版开头'],
        selectedHookIndex: 0,
      },
    });
    assert.equal(updateRpc.result.structuredContent.project.compliance.passed, false);

    const compRpc = await mcpCall('tools/call', {
      name: 'commerce_check_compliance',
      arguments: { projectId: pid2 },
    });
    assert.equal(compRpc.result.structuredContent.passed, false);

    const startGenRpc = await mcpCall('tools/call', {
      name: 'commerce_start_generation',
      arguments: { projectId: pid2, target: 'lock_frame' },
    });
    assert.equal(startGenRpc.result.structuredContent.target, 'lock_frame');

    const badArgRpc = await mcpCall('tools/call', {
      name: 'commerce_create_project',
      arguments: { unknownField: 123 },
    });
    assert.equal(badArgRpc.result.isError, true);
    assert.ok(uploadedCount >= 1);
  } finally {
    await handle.dispose();
    mockCdn.close();
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
});

/* ------------------------------------------------------------------ */
/* 通用小工具                                                          */
/* ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(predicate, { attempts = 80, interval = 200, label = '条件' } = {}) {
  for (let i = 0; i < attempts; i += 1) {
    const value = await predicate();
    if (value) return value;
    await sleep(interval);
  }
  throw new Error(`等待超时：${label}`);
}

/* ------------------------------------------------------------------ */
/* Test 6 — creative-engine v2.0 单元测试                              */
/* ------------------------------------------------------------------ */

test('6. creative-engine v2.0 unit: pacing states, Product DNA, 4 pitches, per-scene scripts, dual-track prompts', async () => {
  const scenes = JSON.parse(await readFile(join(PLUGIN_ROOT, 'miniapp', 'templates', 'scenes.json'), 'utf8'));
  const sceneById = new Map(scenes.map((s) => [s.id, s]));

  /* 6.1 口播节奏：ok / tight / overflow 三态精确输出 + 超字提示 */
  assert.equal(SPEAKING_CHARS_PER_SEC, 4.5);
  assert.deepEqual(evaluateShotPacing('这件衣服真好用', 6), {
    charCount: 7,
    recommendedMin: 18,
    recommendedMax: 27,
    estimatedSeconds: 1.6,
    status: 'ok',
    tip: '节奏刚好（约 1.6s）',
  });

  const tight = evaluateShotPacing('好'.repeat(25), 6);
  assert.deepEqual(tight, {
    charCount: 25,
    recommendedMin: 18,
    recommendedMax: 27,
    estimatedSeconds: 5.6,
    status: 'tight',
    tip: '节奏略满，注意语速',
  });

  const overflow = evaluateShotPacing('好'.repeat(30), 6);
  assert.deepEqual(overflow, {
    charCount: 30,
    recommendedMin: 18,
    recommendedMax: 27,
    estimatedSeconds: 6.7,
    status: 'overflow',
    tip: '约需 6.7s，超出 6s 镜头约 3 字，建议精简',
  });

  // 标点、空白不计入发音字数；并以 6 秒镜头的字数上限为分界线
  assert.equal(evaluateShotPacing('好用，真的！', 3).charCount, 4);
  assert.equal(evaluateShotPacing('', 6).status, 'ok');
  assert.equal(evaluateShotPacing('好'.repeat(27), 6).status, 'tight');
  assert.equal(evaluateShotPacing('好'.repeat(28), 6).status, 'overflow');

  const pacingSummary = evaluateProjectPacing([
    { voiceover: '好'.repeat(30), seconds: 6 },
    { voiceover: '好用', seconds: 3 },
  ]);
  assert.equal(pacingSummary.shotsWithPacing.length, 2);
  assert.equal(pacingSummary.shotsWithPacing[0].pacing.status, 'overflow');
  assert.equal(pacingSummary.shotsWithPacing[1].pacing.status, 'ok');
  assert.deepEqual(pacingSummary.summary, {
    totalSeconds: 9,
    totalChars: 32,
    overflowCount: 1,
    status: 'overflow',
  });

  /* 6.2 Product DNA：确定性解构 */
  const dnaInput = {
    productName: '奶杏色针织开衫',
    filename: 'cardigan_cream.png',
    visionDescription: '奶杏色针织开衫，微宽松版型，领口罗纹清晰',
    sellingPoints: ['遮肉显瘦', '面料软糯'],
    targetAudience: '通勤女生',
    sceneId: 'apparel',
  };
  const dna = buildDeterministicProductDna(dnaInput);
  assert.equal(dna.productName, '奶杏色针织开衫');
  assert.equal(dna.category, '服装穿搭');
  assert.equal(dna.recommendedSceneId, 'apparel');
  assert.equal(dna.targetAudience, '通勤女生');
  assert.ok(dna.visualAnchor.includes('领口') && dna.visualAnchor.includes('锁品要求'));
  assert.ok(dna.painScene.includes('通勤女生'));
  assert.ok(dna.moneyShot.length >= 12);
  assert.ok(dna.sellingPoints.length >= 3);
  assert.deepEqual(buildDeterministicProductDna(dnaInput), dna, '同一入参必须返回完全一致的 Product DNA');

  const fallbackDna = buildDeterministicProductDna({});
  assert.equal(fallbackDna.productName, '精选好物');
  assert.equal(fallbackDna.category, '通用好物');
  assert.equal(fallbackDna.recommendedSceneId, 'template');
  assert.ok(fallbackDna.visualAnchor && fallbackDna.painScene && fallbackDna.moneyShot);
  assert.ok(fallbackDna.sellingPoints.length >= 3);

  /* 6.3 创意企划卡：稳定产出 4 张差异化方向 */
  const pitches = buildCreativePitches(dna, scenes);
  assert.equal(pitches.length, 4);
  assert.deepEqual(pitches.map((p) => p.id), ['pitch_1', 'pitch_2', 'pitch_3', 'pitch_4']);
  assert.equal(new Set(pitches.map((p) => p.sceneId)).size, 4, '4 张企划卡必须落在 4 个不同场景');
  assert.equal(new Set(pitches.map((p) => p.title)).size, 4);
  assert.equal(new Set(pitches.map((p) => p.angle)).size, 4);
  assert.equal(new Set(pitches.map((p) => p.hookPreview)).size, 4);
  assert.equal(pitches[0].sceneId, dna.recommendedSceneId);
  assert.deepEqual(buildCreativePitches(dna, scenes), pitches);
  for (const card of pitches) {
    const scene = sceneById.get(card.sceneId);
    assert.ok(scene, `企划卡 ${card.id} 指向合法场景 ${card.sceneId}`);
    assert.ok(card.title.includes(dna.productName) && card.title.includes(card.angle));
    assert.ok(card.summary.includes(dna.sellingPoints[0]));
    assert.ok(card.hookPreview.length > 6 && card.workflowOptionLabel);
    assert.equal(card.productionMode, scene.recommendedProductionMode);
    assert.ok(scene.workflowOptions.some((o) => o.id === card.workflowOptionId));
  }

  /* 6.4 场景 / 玩法差异化脚本 + 每条 shot 都带 pacing */
  const buildSpec = (sceneId, productionMode = sceneById.get(sceneId).recommendedProductionMode, optionIndex = 0, duration) => {
    const scene = sceneById.get(sceneId);
    return buildSceneWorkflowScript({
      project: {
        productName: '奶杏色针织开衫',
        sellingPoints: ['遮肉显瘦', '面料软糯', '三色可选好搭配'],
        targetAudience: '通勤女生',
        style: '真实种草',
        sceneId,
        duration: duration ?? scene.defaultDuration,
      },
      scene,
      productDna: null,
      workflowOption: scene.workflowOptions[optionIndex],
      productionMode,
      hookIndex: 0,
    });
  };

  const dramaScript = buildSpec('drama', 'multi_shot');
  const apparelScript = buildSpec('apparel', 'single');
  const ugcScript = buildSpec('ugc', 'multi_shot');

  assert.equal(dramaScript.shots.length, 3);
  assert.deepEqual(dramaScript.shots.map((s) => s.seconds), [4, 6, 5]);
  assert.equal(dramaScript.pacing.totalSeconds, 15);
  assert.ok(dramaScript.shots[0].role.includes('冲突'));
  assert.ok(dramaScript.hooks.length === 3 && new Set(dramaScript.hooks).size === 3);

  assert.equal(apparelScript.shots.length, 3);
  assert.deepEqual(apparelScript.shots.map((s) => s.seconds), [2, 2, 2]);
  assert.equal(apparelScript.pacing.totalSeconds, 6);

  assert.equal(ugcScript.shots.length, 3);
  assert.equal(ugcScript.pacing.totalSeconds, 15);

  for (const [label, script] of [['drama', dramaScript], ['apparel', apparelScript], ['ugc', ugcScript]]) {
    assert.equal(script.pacing.overflowCount, 0, `${label} 场景不应有超字镜头`);
    script.shots.forEach((shot, index) => {
      assert.equal(shot.id, `shot_${index + 1}`);
      assert.equal(shot.order, index + 1);
      assert.ok(shot.seconds >= 1);
      assert.ok(shot.visualCn && shot.cameraHint && shot.voiceover && shot.onScreenText, `${label} 第 ${index + 1} 镜字段齐全`);
      assert.ok(shot.pacing && typeof shot.pacing.charCount === 'number');
      assert.ok(['ok', 'tight', 'overflow'].includes(shot.pacing.status));
      assert.ok(shot.pacing.charCount > 0);
      assert.ok(
        shot.pacing.charCount <= shot.pacing.recommendedMax,
        `${label} 第 ${index + 1} 镜口播 ${shot.pacing.charCount} 字超出预算 ${shot.pacing.recommendedMax} 字`,
      );
    });
  }

  // 三个场景的同名商品，分镜角色 / 运镜 / 台词必须完全不同
  const cameraKey = (script) => script.shots.map((s) => s.cameraHint).join('|');
  const voiceKey = (script) => script.shots.map((s) => s.voiceover).join('|');
  const roleKey = (script) => script.shots.map((s) => s.role).join('|');
  assert.equal(new Set([cameraKey(dramaScript), cameraKey(apparelScript), cameraKey(ugcScript)]).size, 3);
  assert.equal(new Set([voiceKey(dramaScript), voiceKey(apparelScript), voiceKey(ugcScript)]).size, 3);
  assert.equal(new Set([roleKey(dramaScript), roleKey(apparelScript), roleKey(ugcScript)]).size, 3);
  assert.notEqual(dramaScript.shots[0].voiceover, apparelScript.shots[0].voiceover);
  assert.notEqual(dramaScript.shots[0].voiceover, ugcScript.shots[0].voiceover);
  assert.notEqual(apparelScript.hooks[0], ugcScript.hooks[0]);

  // 同一场景切换玩法也要出完全不同的脚本（闺蜜反差 vs 职场尴尬）
  const dramaAlt = buildSpec('drama', 'multi_shot', 1);
  assert.notDeepEqual(dramaAlt.shots.map((s) => s.voiceover), dramaScript.shots.map((s) => s.voiceover));
  assert.notDeepEqual(dramaAlt.shots.map((s) => s.role), dramaScript.shots.map((s) => s.role));
  assert.notEqual(dramaAlt.hooks[0], dramaScript.hooks[0]);

  /* 6.5 双轨提示词：锁品首 / 尾帧 + 分档视频提示词 */
  const apparelScene = sceneById.get('apparel');
  const promptProject = {
    productName: '奶杏色针织开衫',
    ratio: '9:16',
    style: '真实种草',
    duration: 6,
    shots: [
      { order: 1, seconds: 3, visualCn: '模特正面全身展示版型', cameraHint: '缓慢推进', voiceover: '这件真的显瘦', onScreenText: '显瘦版型' },
      { order: 2, seconds: 3, visualCn: '近景展示面料纹理', cameraHint: '微距推近', voiceover: '面料很软', onScreenText: '软糯面料' },
    ],
  };
  const firstFramePrompt = compileImagePrompt({
    project: promptProject, scene: apparelScene, productDna: dna, slot: 'first',
  });
  const lastFramePrompt = compileImagePrompt({
    project: promptProject, scene: apparelScene, productDna: dna, slot: 'last',
  });

  assert.notEqual(firstFramePrompt, lastFramePrompt);
  assert.ok(firstFramePrompt.includes('首帧构图') && firstFramePrompt.includes('模特正面全身'));
  assert.ok(lastFramePrompt.includes('尾帧定妆') && lastFramePrompt.includes('近景展示面料纹理'));
  assert.ok(lastFramePrompt.includes('与首帧保持同一模特'));
  for (const prompt of [firstFramePrompt, lastFramePrompt]) {
    assert.ok(prompt.includes('奶杏色针织开衫'));
    assert.ok(prompt.includes('外观锁定') && prompt.includes('9:16'));
    assert.ok(!prompt.includes('{{'), '提示词不允许残留模板占位符');
  }
  assert.ok(!firstFramePrompt.includes('尾帧'));

  const flagshipPrompt = compileVideoPrompt({
    project: promptProject, scene: apparelScene, productDna: dna, tierId: 'flagship_h3', refCount: 2, useFirstLast: true,
  });
  assert.ok(flagshipPrompt.includes('@图片1'), '有声旗舰版必须用 @图片1 指代商品参考图');
  assert.ok(flagshipPrompt.includes('FL2VA 首尾帧衔接'));
  assert.ok(flagshipPrompt.includes('integrated_multimodal_description'));
  assert.ok(flagshipPrompt.includes('overall_soundscape') && flagshipPrompt.includes('non_diegetic_music'));
  assert.ok(flagshipPrompt.includes('(S1)') && flagshipPrompt.includes('[Shot 2]'));

  const flagshipNoRef = compileVideoPrompt({
    project: promptProject, scene: apparelScene, productDna: dna, tierId: 'flagship_h3', refCount: 0,
  });
  assert.ok(!flagshipNoRef.includes('@图片1'));
  assert.ok(!flagshipNoRef.includes('FL2VA'));

  const fastSingleShotPrompt = compileVideoPrompt({
    project: promptProject, scene: apparelScene, productDna: dna, tierId: 'fast_h3_max', shot: promptProject.shots[1], refCount: 1,
  });
  assert.ok(fastSingleShotPrompt.includes('本段只生成整片第 2 镜'));
  assert.ok(fastSingleShotPrompt.includes('[Shot 2]') && !fastSingleShotPrompt.includes('[Shot 1]'));
  assert.ok(!fastSingleShotPrompt.includes('FL2VA'));

  const fastFirstLastPrompt = compileVideoPrompt({
    project: promptProject, scene: apparelScene, productDna: dna, tierId: 'fast_h3_max', refCount: 1, useFirstLast: true,
  });
  assert.ok(fastFirstLastPrompt.includes('FL2VA 首尾帧衔接'));
  assert.ok(fastFirstLastPrompt.includes('以首帧（模特正面全身展示版型）为起点'));

  const tokenPlanPrompt = compileVideoPrompt({
    project: promptProject, scene: apparelScene, productDna: dna, tierId: 'token_plan', refCount: 1,
  });
  assert.ok(tokenPlanPrompt.includes('[Shot 1]') && tokenPlanPrompt.includes('[Shot 2]'));
  assert.ok(tokenPlanPrompt.includes('画面干净'));
  assert.ok(!tokenPlanPrompt.includes('FL2VA') && !tokenPlanPrompt.includes('{{'));
});

/* ------------------------------------------------------------------ */
/* Test 7 — v2.0 全链路端到端集成测试                                   */
/* ------------------------------------------------------------------ */

test('7. v2.0 end-to-end: dual lock-frame FL2VA, multi-shot assembly with real ffmpeg, restart recovery, single-shot reroll, reassemble, new MCP tools', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'commerce-studio-v2-'));
  const dataDir = join(tempRoot, 'data');
  const fixtureDir = join(tempRoot, 'fixtures');
  await mkdir(fixtureDir, { recursive: true });

  // 真实 1 秒测试素材（用于模拟厂商返回的视频 / 配音）
  const sampleMp4 = join(fixtureDir, 'sample.mp4');
  const sampleAudio = join(fixtureDir, 'voice.mp3');
  await runFfmpeg([
    '-y', '-f', 'lavfi', '-i', 'color=c=teal:s=360x640:d=1:r=24',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', sampleMp4,
  ]);
  await runFfmpeg([
    '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
    '-c:a', 'libmp3lame', sampleAudio,
  ]);
  const sampleMp4Bytes = await readFile(sampleMp4);
  const sampleAudioBytes = await readFile(sampleAudio);
  const iconPngBytes = await readFile(join(PLUGIN_ROOT, 'icon.png'));

  let uploadedCount = 0;
  const mockCdn = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/upload' && req.method === 'POST') {
      for await (const _ of req) { /* drain */ }
      uploadedCount += 1;
      res.writeHead(200);
      return res.end('ok');
    }
    if (reqUrl.pathname === '/lock.png') {
      res.writeHead(200, { 'content-type': 'image/png' });
      return res.end(iconPngBytes);
    }
    if (reqUrl.pathname === '/gen.mp4') {
      res.writeHead(200, { 'content-type': 'video/mp4' });
      return res.end(sampleMp4Bytes);
    }
    if (reqUrl.pathname === '/voice.mp3') {
      res.writeHead(200, { 'content-type': 'audio/mpeg' });
      return res.end(sampleAudioBytes);
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockCdn.listen(0, '127.0.0.1', r));
  const cdnBase = `http://127.0.0.1:${mockCdn.address().port}`;

  const mockTools = [
    { name: 'matrix__upload_temp_url', toolRef: 'ref_upload', provider: 'matrix' },
    { name: 'matrix__describe_images', toolRef: 'ref_img_understand', provider: 'matrix' },
    { name: 'matrix__videos_understand', toolRef: 'ref_vid_understand', provider: 'matrix' },
    { name: 'matrix__generate_image', toolRef: 'ref_gen_img', provider: 'matrix' },
    { name: 'matrix__submit_video_generation', toolRef: 'ref_vid_sub', provider: 'matrix' },
    { name: 'matrix__query_video_generation', toolRef: 'ref_vid_qry', provider: 'matrix' },
    { name: 'matrix__synthesize_speech', toolRef: 'ref_tts', provider: 'matrix' },
    { name: 'matrix__batch_text_to_music', toolRef: 'ref_music', provider: 'matrix' },
    { name: 'matrix__get_asset_url', toolRef: 'ref_asset_url', provider: 'matrix' },
  ];

  /** 记录每次 submit_video_generation 的请求载荷，用于断言首尾帧参数 */
  const submitCalls = [];
  const queryPolls = new Map();
  let submitSeq = 0;
  // true 时提交的任务 id 带 vt_fast_ 前缀，查询第一次即返回成功（加快多镜 / 重抽链路）
  let fastPolling = false;
  // true 时强制让 query_video_generation 保持 processing，避免重启断言前被旧轮询抢跑完成
  let holdPolling = false;

  const succeededVideo = { kind: 'connector', value: { code: 0, status: 'succeeded', video_url: `${cdnBase}/gen.mp4` } };

  const mockConnector = {
    async list() {
      return { tools: mockTools, partial: false };
    },
    async call(ref, args) {
      if (ref === 'ref_upload') {
        return {
          kind: 'connector',
          value: {
            code: 0,
            upload_host: `${cdnBase}/upload`,
            temp_url: `${cdnBase}/uploaded/${args.filename}`,
            fields: { token: 'mock' },
          },
        };
      }
      if (ref === 'ref_img_understand') {
        return { kind: 'connector', value: { code: 0, description: '奶杏色针织开衫，微宽松版型，领口罗纹清晰，通勤可穿' } };
      }
      if (ref === 'ref_vid_understand') {
        return { kind: 'connector', value: { code: 0, description: '黄金3秒对镜试穿，紧接面料特写与促单' } };
      }
      if (ref === 'ref_gen_img') {
        return { kind: 'connector', value: { code: 0, success_items: [{ url: `${cdnBase}/lock.png` }] } };
      }
      if (ref === 'ref_tts') {
        return { kind: 'connector', value: { code: 0, success_items: [{ url: `${cdnBase}/voice.mp3` }] } };
      }
      if (ref === 'ref_music') {
        return { kind: 'connector', value: { code: 0, success_items: [] } };
      }
      if (ref === 'ref_vid_sub') {
        submitSeq += 1;
        const taskId = `vt_${fastPolling ? 'fast' : 'slow'}_${submitSeq}`;
        submitCalls.push({ taskId, payload: JSON.parse(JSON.stringify(args)) });
        return { kind: 'connector', value: { code: 0, task_id: taskId } };
      }
      if (ref === 'ref_vid_qry') {
        const taskId = String(args?.task_id ?? '');
        if (holdPolling) return { kind: 'connector', value: { code: 0, status: 'processing' } };
        const seen = (queryPolls.get(taskId) || 0) + 1;
        queryPolls.set(taskId, seen);
        if (taskId.includes('_fast_') || seen > 1) return succeededVideo;
        return { kind: 'connector', value: { code: 0, status: 'processing' } };
      }
      throw new Error(`Unexpected tool ref ${ref}`);
    },
  };

  const mockAgent = {
    async run({ text }) {
      if (String(text).includes('「Product DNA」')) {
        return {
          status: 'finished',
          text: JSON.stringify({
            productDna: {
              productName: '奶杏色针织开衫',
              category: '服装穿搭',
              visualAnchor: '奶杏色针织面料，微宽松版型；锁品要求：领口罗纹、门襟纽扣位置与衣身廓形和参考图完全一致',
              painScene: '换季没衣服穿，显胖还起球，通勤女生出门前只剩焦虑',
              moneyShot: '模特侧身回眸、衣摆自然垂落的瞬间',
              sellingPoints: ['遮肉显瘦', '面料软糯', '三色可选好搭配'],
              targetAudience: '20-35岁通勤女生',
              recommendedSceneId: 'apparel',
            },
          }),
        };
      }
      return { status: 'finished', text: '{}' };
    },
  };

  const context = {
    pluginId: 'commerce-video-studio',
    pluginRoot: PLUGIN_ROOT,
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    connector: mockConnector,
    agent: mockAgent,
  };

  let handle = await start(context);
  let base = `http://127.0.0.1:${handle.port}`;

  const json = async (path, { method = 'GET', body } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    return { status: res.status, json: parsed };
  };
  const getProject = async (id) => (await json(`/api/projects/${id}`)).json?.project;
  const getJob = async (id) => (await json(`/api/jobs/${id}`)).json?.job;
  const uploadMedia = async (bytes, filename, kind) => {
    const res = await fetch(`${base}/api/media/upload?filename=${encodeURIComponent(filename)}&kind=${kind}`, {
      method: 'POST',
      body: bytes,
    });
    assert.equal(res.status, 200);
    return (await res.json()).media;
  };

  try {
    /* ============ 流程 A：单镜 + 双锁品首尾帧（FL2VA） ============ */
    const productImageA = await uploadMedia(iconPngBytes, 'cardigan.png', 'image');
    assert.ok(productImageA.id.startsWith('m_'));

    const createdA = await json('/api/projects', {
      method: 'POST',
      body: { sceneId: 'apparel', productMedia: [productImageA] },
    });
    assert.equal(createdA.status, 200);
    const pidA = createdA.json.project.id;
    assert.equal(createdA.json.project.sceneId, 'apparel');
    assert.equal(createdA.json.project.productionMode, 'single');
    assert.equal(createdA.json.project.shots.length, 3);

    const analyzedA = await json(`/api/projects/${pidA}/analyze-product`, { method: 'POST', body: {} });
    assert.equal(analyzedA.status, 200);
    assert.equal(analyzedA.json.productDna.productName, '奶杏色针织开衫');
    assert.equal(analyzedA.json.productDna.category, '服装穿搭');
    assert.equal(analyzedA.json.suggestedSceneId, 'apparel');
    assert.equal(analyzedA.json.creativePitches.length, 4);
    assert.ok(analyzedA.json.visionDescription.includes('针织开衫'));

    const storedA = await getProject(pidA);
    assert.ok(storedA.productDna && storedA.productDna.visualAnchor.includes('锁品要求'));
    assert.equal(storedA.creativePitches.length, 4);
    assert.equal(new Set(storedA.creativePitches.map((p) => p.sceneId)).size, 4);
    assert.equal(storedA.productName, '奶杏色针织开衫');
    assert.ok(storedA.sellingPoints.length >= 3);

    // 切换玩法选项 → 脚本 + pacing 立即刷新
    const appliedA = await json(`/api/projects/${pidA}/apply-pitch`, {
      method: 'POST',
      body: { workflowOptionId: 'mirror_outfit' },
    });
    assert.equal(appliedA.status, 200);
    const afterPitch = appliedA.json.project;
    assert.equal(afterPitch.workflowChoice.optionId, 'mirror_outfit');
    assert.equal(afterPitch.workflowChoice.label, '居家对镜');
    assert.equal(afterPitch.shots.length, 3);
    assert.notEqual(afterPitch.hooks[0], storedA.hooks[0]);
    assert.notEqual(afterPitch.shots[0].role, storedA.shots[0].role);
    assert.notEqual(afterPitch.shots[0].voiceover, storedA.shots[0].voiceover);
    assert.ok(afterPitch.pacing.totalSeconds > 0 && afterPitch.pacing.totalChars > 0);
    assert.ok(['ok', 'tight', 'overflow'].includes(afterPitch.pacing.status));
    assert.ok(afterPitch.shots.every((s) => s.pacing && typeof s.pacing.charCount === 'number'));

    // 双锁品：首帧 + 尾帧
    const firstLock = await json(`/api/projects/${pidA}/lock-frame`, { method: 'POST', body: { slot: 'first' } });
    assert.equal(firstLock.status, 200);
    assert.ok(firstLock.json.project.lockFrame.url.startsWith('/api/media/'));
    assert.equal(firstLock.json.project.endLockFrame, null);
    assert.ok(firstLock.json.project.lockFrame.prompt.includes('首帧'));

    const lastLock = await json(`/api/projects/${pidA}/lock-frame`, { method: 'POST', body: { slot: 'last' } });
    assert.equal(lastLock.status, 200);
    assert.ok(lastLock.json.project.endLockFrame.url.startsWith('/api/media/'));
    assert.ok(lastLock.json.project.lockFrame.url.startsWith('/api/media/'));
    assert.notEqual(lastLock.json.project.endLockFrame.id, lastLock.json.project.lockFrame.id);
    assert.ok(lastLock.json.project.endLockFrame.prompt.includes('尾帧'));

    const persistedLockA = await getProject(pidA);
    assert.ok(persistedLockA.lockFrame?.id && persistedLockA.endLockFrame?.id);

    // 提交单镜成片：必须带 input_image + last_frame_image + reference_type: first_frame
    const submitMarkA = submitCalls.length;
    const genA = await json(`/api/projects/${pidA}/generate-video`, {
      method: 'POST',
      body: { tier: 'fast_h3_max', productionMode: 'single' },
    });
    assert.equal(genA.status, 200);
    const jobAId = genA.json.job.id;
    await waitUntil(() => submitCalls.length > submitMarkA, { label: '流程A 视频提交' });
    const jobA = await waitUntil(async () => {
      const j = await getJob(jobAId);
      return j && ['polling', 'completed', 'failed'].includes(j.status) ? j : null;
    }, { label: '流程A 任务进入轮询' });
    assert.equal(jobA.status, 'polling');
    assert.equal(jobA.mode, 'single');
    assert.equal(jobA.useFirstLast, true);
    assert.ok(jobA.providerTaskId);

    const payloadA = submitCalls[submitMarkA].payload;
    assert.equal(payloadA.model, 'MiniMax-H3-Max');
    assert.ok(payloadA.input_image?.url, '首帧参考图 input_image 必须存在');
    assert.ok(payloadA.last_frame_image?.url, '尾帧参考图 last_frame_image 必须存在');
    assert.equal(payloadA.reference_type, 'first_frame');
    assert.equal(payloadA.ratio, 'adaptive');
    assert.notEqual(payloadA.input_image.url, payloadA.last_frame_image.url);
    assert.ok(payloadA.input_image.url.includes('/uploaded/'));
    assert.ok(payloadA.prompt.length > 40);

    /* ============ 流程 B：多镜 + 重启断点恢复 + 真实 ffmpeg 拼接 + 单镜重抽 ============ */
    const createdB = await json('/api/projects', {
      method: 'POST',
      body: { sceneId: 'drama', productionMode: 'multi_shot', productMedia: [productImageA] },
    });
    assert.equal(createdB.status, 200);
    const pidB = createdB.json.project.id;
    assert.equal(createdB.json.project.productionMode, 'multi_shot');
    assert.equal(createdB.json.project.shots.length, 3);
    assert.equal(createdB.json.project.duration, 15);
    assert.equal(createdB.json.project.pacing.totalSeconds, 15);

    holdPolling = true;
    fastPolling = true;
    const genB = await json(`/api/projects/${pidB}/generate-video`, {
      method: 'POST',
      body: { tier: 'token_plan', productionMode: 'multi_shot' },
    });
    assert.equal(genB.status, 200);
    const jobBId = genB.json.job.id;

    const jobB = await waitUntil(async () => {
      const j = await getJob(jobBId);
      if (!j) return null;
      if (j.status === 'failed') return j;
      return j.status === 'polling' && Array.isArray(j.shotTasks) && j.shotTasks.length === 3 ? j : null;
    }, { label: '流程B 三镜进入轮询' });
    fastPolling = false;
    assert.equal(jobB.status, 'polling');
    assert.equal(jobB.mode, 'multi_shot');
    assert.equal(jobB.shotTasks.length, 3);
    assert.ok(jobB.shotTasks.every((t) => t.status === 'polling' && t.taskId && t.seconds > 0));
    assert.deepEqual(jobB.shotTasks.map((t) => t.shotId), ['shot_1', 'shot_2', 'shot_3']);
    const multiSubmitPayloads = submitCalls.slice(submitMarkA + 1).map((c) => c.payload);
    assert.equal(multiSubmitPayloads.length, 3);
    assert.ok(multiSubmitPayloads.every((p) => p.model === 'MiniMax-Hailuo-2.3' && p.input_image?.url));

    const pollingProjectB = await getProject(pidB);
    assert.ok(pollingProjectB.shots.every((s) => s.clipStatus === 'polling' && s.clipTaskId));

    // 模拟服务重启（且模拟停机超过 2 小时）：用同一个 dataDir 重新启动，断点恢复轮询并真实拼接
    await handle.dispose();
    await createStore(dataDir).updateJob(jobBId, {
      createdAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
    });
    handle = await start(context);
    base = `http://127.0.0.1:${handle.port}`;

    const restoredJobB = await getJob(jobBId);
    assert.equal(restoredJobB.status, 'polling', '重启后未完成任务必须被持久化恢复');
    holdPolling = false;

    const finalJobB = await waitUntil(async () => {
      const j = await getJob(jobBId);
      return j && ['completed', 'failed'].includes(j.status) ? j : null;
    }, { attempts: 100, interval: 250, label: '流程B 重启后完成拼接' });
    assert.equal(finalJobB.status, 'completed', `多镜任务失败：${finalJobB?.error}`);
    assert.ok(finalJobB.outputVideo.url.startsWith('/api/media/'));
    assert.ok(finalJobB.outputThumbnail?.url.startsWith('/api/media/'));

    const projectB1 = await getProject(pidB);
    assert.ok(projectB1.outputVideo?.url.startsWith('/api/media/'));
    assert.equal(projectB1.shots.length, 3);
    assert.ok(projectB1.shots.every((s) => s.clipStatus === 'done' && s.clipMedia?.id));
    const clipIdsBefore = projectB1.shots.map((s) => s.clipMedia.id);
    assert.equal(new Set(clipIdsBefore).size, 3, '三镜必须是三段独立素材');
    const outputBefore = projectB1.outputVideo.id;

    // 真实 ffmpeg 拼接产物必须是可播放的 MP4（ftyp 头）+ 真实 JPEG 缩略图
    const videoRes = await fetch(`${base}${projectB1.outputVideo.url}`);
    assert.equal(videoRes.status, 200);
    const videoBytes = Buffer.from(await videoRes.arrayBuffer());
    assert.ok(videoBytes.length > 1000, '多镜成片体积异常，可能拼接失败');
    assert.equal(videoBytes.subarray(4, 8).toString('latin1'), 'ftyp');
    const thumbRes = await fetch(`${base}${finalJobB.outputThumbnail.url}`);
    const thumbBytes = Buffer.from(await thumbRes.arrayBuffer());
    assert.deepEqual([...thumbBytes.subarray(0, 2)], [0xFF, 0xD8]);

    // 单镜重抽第 2 镜：1/3 镜素材必须原样保留，重新拼出新成片
    fastPolling = true;
    const regen = await json(`/api/projects/${pidB}/shots/shot_2/regenerate`, { method: 'POST', body: {} });
    assert.equal(regen.status, 200);
    const jobRerollId = regen.json.job.id;
    assert.equal(regen.json.job.mode, 'single_shot_reroll');
    assert.equal(regen.json.job.targetShotId, 'shot_2');
    assert.equal(regen.json.project.shots[1].clipStatus, 'polling');

    const rerollJob = await waitUntil(async () => {
      const j = await getJob(jobRerollId);
      if (!j) return null;
      if (j.status === 'failed') return j;
      return ['polling', 'completed'].includes(j.status) ? j : null;
    }, { label: '流程B 单镜重抽提交' });
    fastPolling = false;
    assert.equal(rerollJob.status, 'polling');
    assert.equal(rerollJob.stageLabel.includes('单镜重抽'), true);

    const finishedReroll = await waitUntil(async () => {
      const j = await getJob(jobRerollId);
      return j && ['completed', 'failed'].includes(j.status) ? j : null;
    }, { attempts: 120, interval: 250, label: '流程B 单镜重抽完成重拼' });
    assert.equal(finishedReroll.status, 'completed', `单镜重抽失败：${finishedReroll?.error}`);
    assert.ok(finishedReroll.stageLabel.includes('重新拼接'));

    const projectB2 = await getProject(pidB);
    const clipIdsAfter = projectB2.shots.map((s) => s.clipMedia.id);
    assert.equal(clipIdsAfter[0], clipIdsBefore[0], '第 1 镜素材不应被重抽影响');
    assert.notEqual(clipIdsAfter[1], clipIdsBefore[1], '第 2 镜必须换成新素材');
    assert.equal(clipIdsAfter[2], clipIdsBefore[2], '第 3 镜素材不应被重抽影响');
    assert.equal(projectB2.shots[1].clipStatus, 'done');
    assert.notEqual(projectB2.outputVideo.id, outputBefore);
    const rerolledOutputId = projectB2.outputVideo.id;

    // 手动重拼接口
    const reassembled = await json(`/api/projects/${pidB}/reassemble`, { method: 'POST', body: {} });
    assert.equal(reassembled.status, 200);
    assert.ok(reassembled.json.job.id.startsWith('job_'));
    assert.ok(reassembled.json.project.shots.every((s) => s.clipMedia?.id));
    const finishedReassemble = await waitUntil(async () => {
      const j = await getJob(reassembled.json.job.id);
      return j && ['completed', 'failed'].includes(j.status) ? j : null;
    }, { attempts: 80, interval: 250, label: '流程B 手动重拼完成' });
    assert.equal(finishedReassemble.status, 'completed', `手动重拼失败：${finishedReassemble?.error}`);
    assert.ok(finishedReassemble.outputVideo.url.startsWith('/api/media/'));

    const projectB3 = await getProject(pidB);
    assert.notEqual(projectB3.outputVideo.id, rerolledOutputId, '手动重拼必须产出新成片');
    const reassembledRes = await fetch(`${base}${projectB3.outputVideo.url}`);
    const reassembledBytes = Buffer.from(await reassembledRes.arrayBuffer());
    assert.equal(reassembledBytes.subarray(4, 8).toString('latin1'), 'ftyp');

    /* ============ 流程 C：新增 MCP 工具校验 ============ */
    const mcp = async (method, params = {}, id = 1) => {
      const res = await fetch(`${base}/mcp/commerce`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      });
      return res.json();
    };

    const initRpc = await mcp('initialize');
    assert.equal(initRpc.result.serverInfo.name, 'commerce-video-studio');
    assert.equal(initRpc.result.serverInfo.version, '2.0.0');

    const toolsRpc = await mcp('tools/list');
    assert.ok(toolsRpc.result.tools.length >= 27);
    const toolNames = toolsRpc.result.tools.map((t) => t.name);
    for (const expectedName of [
      'commerce_list_scenes',
      'commerce_list_projects',
      'commerce_get_project',
      'commerce_create_project',
      'commerce_analyze_product',
      'commerce_apply_pitch',
      'commerce_update_script',
      'commerce_check_compliance',
      'commerce_start_generation',
      'commerce_regenerate_shot',
      'commerce_edit_shots',
      'commerce_generate_ab_variants',
      'commerce_list_assets',
      'commerce_save_asset',
      'commerce_apply_asset',
      'commerce_rerender_post',
      'commerce_transcode_ratio',
      'commerce_export_bundle',
      'commerce_create_batch',
      'commerce_get_batch',
      'commerce_attach_shot_clip',
      'commerce_create_ip_avatar',
      'commerce_bind_ip_avatar',
      'commerce_export_batch_bundle',
      'commerce_set_cover_frame',
      'commerce_localize_project',
      'commerce_update_ip_avatar',
    ]) {
      assert.ok(toolNames.includes(expectedName), `missing MCP tool: ${expectedName}`);
    }

    const analyzeRpc = await mcp('tools/call', { name: 'commerce_analyze_product', arguments: { projectId: pidA } });
    const analyzeData = analyzeRpc.result?.structuredContent;
    assert.ok(analyzeData, 'commerce_analyze_product 必须返回 structuredContent');
    assert.equal(analyzeData.project.id, pidA);
    assert.equal(analyzeData.productDna.productName, '奶杏色针织开衫');
    assert.equal(analyzeData.creativePitches.length, 4);
    assert.equal(analyzeData.suggestedSceneId, 'apparel');
    assert.ok(analyzeData.note.includes('4 张创意企划卡'));

    const regenRpc = await mcp('tools/call', {
      name: 'commerce_regenerate_shot',
      arguments: { projectId: pidB, shotId: 'shot_2', tier: 'fast_h3_max' },
    });
    const regenData = regenRpc.result?.structuredContent;
    assert.ok(regenData, 'commerce_regenerate_shot 必须返回 structuredContent');
    assert.ok(String(regenData.jobId).startsWith('job_'));
    assert.equal(regenData.projectId, pidB);
    assert.equal(regenData.shotId, 'shot_2');
    assert.ok(regenData.stageLabel.includes('第 2 镜'));
    assert.ok(regenData.note.includes('回头') || regenData.note.includes('重新拼接'));

    // 等提交阶段落地，避免测试收尾时仍有写盘动作
    const mcpRerollJob = await waitUntil(async () => {
      const j = await getJob(regenData.jobId);
      return j && ['polling', 'completed', 'failed'].includes(j.status) ? j : null;
    }, { attempts: 40, interval: 150, label: '流程C 重抽提交' });
    assert.equal(mcpRerollJob.mode, 'single_shot_reroll');
    assert.ok(['polling', 'completed'].includes(mcpRerollJob.status));

    const badArgRpc = await mcp('tools/call', { name: 'commerce_regenerate_shot', arguments: { projectId: pidB } });
    assert.equal(badArgRpc.result.isError, true);
    assert.ok(badArgRpc.result.content[0].text.includes('shotId'));

    assert.ok(uploadedCount >= 1);
  } finally {
    await sleep(300);
    await handle.dispose();
    mockCdn.close();
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 }).catch(() => {});
  }
});

/* ------------------------------------------------------------------ */
/* Test 8 — Code Review 回归：流式媒体、并发锁、重启清理、Node18、MCP v2 */
/* ------------------------------------------------------------------ */

test('8. Review fixes: atomic media-store + GC, orphaned running recovery, 409 conflict guard, Node 18 signal, landscape prompt, MCP 202 & v2 args', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'commerce-studio-review-'));
  const dataDir = join(tempRoot, 'data');

  // 8.1 Node 18 compatible createUploadSignal fallback (simulate missing AbortSignal.any)
  const origAny = AbortSignal.any;
  try {
    Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true, writable: true });
    const parent = new AbortController();
    const { signal, cleanup } = createUploadSignal(parent.signal, 5000);
    assert.equal(signal.aborted, false);
    parent.abort(new Error('parent-aborted'));
    assert.equal(signal.aborted, true);
    cleanup();
  } finally {
    Object.defineProperty(AbortSignal, 'any', { value: origAny, configurable: true, writable: true });
  }

  // 8.2 Landscape 16:9 prompt wording
  const imgPrompt169 = compileImagePrompt({ project: { productName: '咖啡机', ratio: '16:9' } });
  const vidPrompt169 = compileVideoPrompt({ project: { productName: '咖啡机', ratio: '16:9' }, tierId: 'fast_h3_max' });
  assert.ok(imgPrompt169.includes('16:9 横屏'), '16:9 图片提示词应标注横屏');
  assert.ok(!imgPrompt169.includes('16:9 竖屏'), '16:9 图片提示词不应硬编码竖屏');
  assert.ok(vidPrompt169.includes('横屏16:9'), '16:9 视频提示词应标注横屏');

  // 8.2b isJobPollExpired: single 30m / multi_shot 60m / pollResumedAt reset
  const now = Date.now();
  assert.equal(isJobPollExpired({ mode: 'single', createdAt: new Date(now - 2 * 3600_000).toISOString() }, now), true);
  assert.equal(
    isJobPollExpired(
      { mode: 'single', createdAt: new Date(now - 2 * 3600_000).toISOString(), pollResumedAt: new Date(now).toISOString() },
      now,
    ),
    false,
  );
  assert.equal(isJobPollExpired({ mode: 'single', createdAt: new Date(now - 45 * 60_000).toISOString() }, now), true);
  assert.equal(isJobPollExpired({ mode: 'multi_shot', createdAt: new Date(now - 45 * 60_000).toISOString() }, now), false);
  assert.equal(isJobPollExpired({ mode: 'multi_shot', createdAt: new Date(now - 61 * 60_000).toISOString() }, now), true);
  assert.equal(isJobPollExpired({}, now), false);

  // 8.3 Concurrent media-store writes (atomic index) + deleteByProject GC
  const mediaStore = createMediaStore(dataDir);
  const savedBatch = await Promise.all(
    Array.from({ length: 8 }, (_, idx) =>
      mediaStore.saveBuffer(Buffer.from(`chunk-${idx}-payload`), {
        filename: `img_${idx}.png`,
        kind: 'image',
        projectId: 'proj_gc_test',
      }),
    ),
  );
  assert.equal(savedBatch.length, 8);
  for (const item of savedBatch) {
    const st = await mediaStore.statAsset(item.id);
    assert.ok(st && st.size > 0);
  }
  const removedCount = await mediaStore.deleteByProject('proj_gc_test');
  assert.equal(removedCount, 8);
  assert.equal(await mediaStore.statAsset(savedBatch[0].id), null);

  // 8.4 Pre-seed an orphaned `running` job before server start to verify restore() recovery
  const preStore = createStore(dataDir);
  await preStore.saveJob({
    id: 'job_orphan_1',
    projectId: 'proj_orphan',
    tier: 'token_plan',
    model: 'MiniMax-Hailuo-2.3',
    mode: 'single',
    productionMode: 'single',
    status: 'running',
    progress: 30,
    stageLabel: '正在提交...',
  });
  await preStore.saveJob({
    id: 'job_stale_poll',
    projectId: 'proj_stale',
    tier: 'token_plan',
    model: 'MiniMax-Hailuo-2.3',
    mode: 'single',
    productionMode: 'single',
    status: 'polling',
    providerTaskId: 'vt_stale',
    providerModel: 'MiniMax-Hailuo-2.3',
    progress: 70,
    stageLabel: '云端渲染中',
    createdAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
  });

  const mockTools = [
    { name: 'matrix__upload_temp_url', toolRef: 'ref_upload', provider: 'matrix' },
    { name: 'matrix__generate_image', toolRef: 'ref_gen_img', provider: 'matrix' },
    { name: 'matrix__submit_video_generation', toolRef: 'ref_vid_sub', provider: 'matrix' },
    { name: 'matrix__query_video_generation', toolRef: 'ref_vid_qry', provider: 'matrix' },
  ];
  const mockCdn = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/upload' && req.method === 'POST') {
      for await (const _ of req) { /* drain */ }
      res.writeHead(200);
      return res.end('ok');
    }
    if (reqUrl.pathname === '/lock.png') {
      const iconBytes = await readFile(join(PLUGIN_ROOT, 'icon.png'));
      res.writeHead(200, { 'content-type': 'image/png' });
      return res.end(iconBytes);
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockCdn.listen(0, '127.0.0.1', r));
  const cdnBase = `http://127.0.0.1:${mockCdn.address().port}`;

  const context = {
    pluginId: 'commerce-video-studio',
    pluginRoot: PLUGIN_ROOT,
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    connector: {
      async list() { return { tools: mockTools, partial: false }; },
      async call(ref, args) {
        if (ref === 'ref_upload') {
          return { kind: 'connector', value: { code: 0, upload_host: `${cdnBase}/upload`, temp_url: `${cdnBase}/u/${args.filename}`, fields: {} } };
        }
        if (ref === 'ref_gen_img') {
          return { kind: 'connector', value: { code: 0, success_items: [{ url: `${cdnBase}/lock.png` }] } };
        }
        if (ref === 'ref_vid_sub') {
          return { kind: 'connector', value: { code: 0, task_id: 'vt_conflict_1' } };
        }
        if (ref === 'ref_vid_qry') {
          return { kind: 'connector', value: { code: 0, status: 'processing' } };
        }
        throw new Error(`Unexpected tool ${ref}`);
      },
    },
    logger: { info() {}, warn() {}, error() {} },
  };

  const handle = await start(context);
  const base = `http://127.0.0.1:${handle.port}`;
  try {
    // Orphaned running job must be marked failed on startup
    const orphanRes = await fetch(`${base}/api/jobs/job_orphan_1`);
    const orphanJson = await orphanRes.json();
    assert.equal(orphanJson.job.status, 'failed');
    assert.ok(orphanJson.job.stageLabel.includes('重启中断'));

    // MCP notifications/initialized without id returns 202 Accepted
    const notifRes = await fetch(`${base}/mcp/commerce`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(notifRes.status, 202);

    // MCP checkArgs rejects wrong types
    const badTypeRes = await fetch(`${base}/mcp/commerce`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'commerce_create_project', arguments: { duration: 'not-a-number' } },
      }),
    });
    const badTypeJson = await badTypeRes.json();
    assert.equal(badTypeJson.result.isError, true);
    assert.ok(badTypeJson.result.content[0].text.includes('number'));

    // MCP v2.0 create_project with productionMode + apply_pitch + start_generation(slot: 'last')
    const createRes = await fetch(`${base}/mcp/commerce`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'commerce_create_project',
          arguments: { sceneId: 'apparel', productName: '法式衬衫', productionMode: 'multi_shot' },
        },
      }),
    });
    const createdProj = (await createRes.json()).result.structuredContent.project;
    assert.equal(createdProj.productionMode, 'multi_shot');

    const applyRes = await fetch(`${base}/mcp/commerce`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'commerce_apply_pitch',
          arguments: { projectId: createdProj.id, productionMode: 'single' },
        },
      }),
    });
    assert.equal((await applyRes.json()).result.structuredContent.project.productionMode, 'single');

    const tailRes = await fetch(`${base}/mcp/commerce`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'commerce_start_generation',
          arguments: { projectId: createdProj.id, target: 'lock_frame', slot: 'last' },
        },
      }),
    });
    const tailData = (await tailRes.json()).result.structuredContent;
    assert.equal(tailData.slot, 'last');
    assert.ok(tailData.endLockFrame?.url?.startsWith('/api/media/'));

    // Per-project concurrency guard: second generate-video while active returns 409 CONFLICT
    const gen1 = await fetch(`${base}/api/projects/${createdProj.id}/generate-video`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tier: 'token_plan', productionMode: 'single' }),
    });
    assert.equal(gen1.status, 200);
    const gen2 = await fetch(`${base}/api/projects/${createdProj.id}/generate-video`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tier: 'token_plan', productionMode: 'single' }),
    });
    assert.equal(gen2.status, 409);

    // Concurrent simultaneous generate-video calls race guard (sync in-memory lock)
    const concCreateRes = await fetch(`${base}/mcp/commerce`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'commerce_create_project',
          arguments: { sceneId: 'beauty', productName: '清透防晒霜', productionMode: 'single' },
        },
      }),
    });
    const concProj = (await concCreateRes.json()).result.structuredContent.project;
    const [raceA, raceB] = await Promise.all([
      fetch(`${base}/api/projects/${concProj.id}/generate-video`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tier: 'token_plan', productionMode: 'single' }),
      }),
      fetch(`${base}/api/projects/${concProj.id}/generate-video`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tier: 'token_plan', productionMode: 'single' }),
      }),
    ]);
    assert.deepEqual([raceA.status, raceB.status].sort((a, b) => a - b), [200, 409]);

    // Restart poll window renewal: stale polling job stays polling after boot poll (800ms)
    await new Promise((r) => setTimeout(r, 1500));
    const staleRes = await fetch(`${base}/api/jobs/job_stale_poll`);
    const staleJson = await staleRes.json();
    assert.equal(staleJson.job.status, 'polling', '重启后旧 polling 任务应刷新窗口并继续轮询而非直接超时失败');
    assert.ok(staleJson.job.pollResumedAt, 'restore() 应写入 pollResumedAt');
  } finally {
    await handle.dispose();
    mockCdn.close();
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 }).catch(() => {});
  }
});


test('9. Phase 1 Commercial Post-Production: ASS subtitles, badges, xfade transitions, BGM ducking & cover card', async () => {
  // 9.1 Pure unit tests for post-production.mjs
  const norm = normalizePostProduction({
    subtitleStyle: 'yellow_stroke',
    transition: 'wipeleft',
    transitionDuration: 0.4,
    badgeText: '限时买一送一',
    priceTag: '¥89',
    bgmDucking: true,
    coverCardEnabled: true,
  });
  assert.equal(norm.subtitleStyle, 'yellow_stroke');
  assert.equal(norm.transition, 'wipeleft');
  assert.equal(norm.transitionDuration, 0.4);
  assert.equal(norm.badgeText, '限时买一送一');
  assert.equal(norm.priceTag, '¥89');

  const fallbackNorm = normalizePostProduction({ subtitleStyle: 'invalid_style', transition: 'bad_tx', transitionDuration: 99 });
  assert.equal(fallbackNorm.subtitleStyle, 'commerce_pop');
  assert.equal(fallbackNorm.transition, 'fade');
  assert.equal(fallbackNorm.transitionDuration, 0.35);

  const segs = splitCaptionSegments('姐妹们快看！这款防晒霜限时直降¥89，清爽不黏腻，出门3秒成膜！', 14);
  assert.ok(segs.length >= 2 && segs.every((s) => s.length <= 16), `字幕切分应控制在短句内: ${JSON.stringify(segs)}`);

  const mockProject = {
    productName: '清透防晒乳',
    sellingPoints: ['3秒成膜', '限时¥89包邮'],
    hooks: ['痛点反问：夏天涂防晒总是搓泥闷痘？'],
    selectedHookIndex: 0,
    ratio: '9:16',
    duration: 6,
    shots: [
      { id: 's1', order: 1, seconds: 2, voiceover: '夏天涂防晒总是搓泥？试试这款清透防晒乳！', onScreenText: '3秒成膜' },
      { id: 's2', order: 2, seconds: 2, voiceover: '限时¥89包邮到手，闭眼冲！', onScreenText: '限时¥89' },
    ],
  };

  const hl = extractCommerceHighlights(mockProject);
  assert.equal(hl.autoPriceTag, '¥89');
  assert.ok(hl.autoBadgeText.includes('3秒成膜'));

  const cues = buildSubtitleCues(mockProject, { shotDurations: [2, 2], transitionDuration: 0.35 });
  assert.ok(cues.length >= 2);
  assert.ok(cues[0].start >= 0 && cues[0].end > cues[0].start);

  const assDoc = generateAssDocument({
    project: mockProject,
    postProduction: norm,
    cues,
    width: 720,
    height: 1280,
    totalDuration: 3.65,
  });
  assert.ok(assDoc.includes('[V4+ Styles]') && assDoc.includes('Style: Subtitle,'));
  assert.ok(assDoc.includes('Style: Badge,') && assDoc.includes('Style: Price,'));
  assert.ok(assDoc.includes('&H26181818') && assDoc.includes('&H182E3BFF'), 'ASS 角标应使用高不透明度底框');
  assert.ok(!assDoc.includes('&HAA181818') && !assDoc.includes('&HCC2E3BFF'), '不应使用反转透明度 Alpha');
  assert.ok(assDoc.includes('限时买一送一') && assDoc.includes('¥89'));
  assert.ok(assDoc.includes('{\\c&H'), '应包含关键词高亮标签');
  assert.ok(!assDoc.includes('{\\r}'), '高亮结束不应重置整句缩放动画');

  const hlLine = highlightAssKeywords('限时¥89包邮', ['包邮'], '&H0000D4FF', '&H00FFFFFF');
  assert.ok(hlLine.includes('{\\c&H00FFFFFF}') && !hlLine.includes('{\\r}'));

  const coverAss = generateCoverCardAss({ project: mockProject, postProduction: norm, width: 720, height: 1280 });
  assert.ok(coverAss.includes('Style: CoverTitle,') && coverAss.includes('Style: CoverBadge,'));
  assert.ok(coverAss.includes('&H142E3BFF') && coverAss.includes('&H0D00D4FF'));
  assert.ok(!coverAss.includes('&HDD2E3BFF') && !coverAss.includes('&HEE00D4FF'));

  assert.equal(canApplyXfade({ clipDurations: [0.5, 0.5], transition: 'fade', transitionDuration: 0.35, hasXfade: true }), false);
  assert.equal(canApplyXfade({ clipDurations: [2, 2], transition: 'fade', transitionDuration: 0.35, hasXfade: true }), true);
  assert.equal(escapeFilterPath("C:\\Users\\O'Brien\\sub.ass"), "C\\:/Users/O'\\\\\\''Brien/sub.ass");

  // 9.2 Real FFmpeg integration: ASS burn-in + sidechaincompress ducking + xfade + cover card
  const ff = createFfmpeg();
  const avail = await ff.checkAvailable();
  if (!avail.available) return;

  const caps = await ff.checkCapabilities();
  const tmpDir = await mkdtemp(join(tmpdir(), 'cvs-phase1-'));
  try {
    const clip1 = join(tmpDir, 'clip1.mp4');
    const clip2 = join(tmpDir, 'clip2.mp4');
    const voiceWav = join(tmpDir, 'voice.wav');
    const bgmWav = join(tmpDir, 'bgm.wav');
    const assFile = join(tmpDir, 'sub.ass');
    const coverAssFile = join(tmpDir, 'cover.ass');
    const muxOut = join(tmpDir, 'mux_out.mp4');
    const multiOut = join(tmpDir, 'multi_out.mp4');
    const coverOut = join(tmpDir, 'cover.jpg');

    await writeFile(assFile, assDoc, 'utf8');
    await writeFile(coverAssFile, coverAss, 'utf8');

    // Generate synthetic 2s clips + mono voice + stereo BGM via ffmpeg lavfi
    const runFf = (ffArgs) => new Promise((resolve, reject) => {
      const child = spawn('ffmpeg', ffArgs, { shell: false });
      const errs = [];
      child.stderr?.on('data', (c) => errs.push(c));
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(Buffer.concat(errs).toString('utf8').slice(-400)))));
      child.on('error', reject);
    });

    await Promise.all([
      runFf(['-y', '-f', 'lavfi', '-i', 'color=c=0x1e293b:s=360x640:r=30:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip1]),
      runFf(['-y', '-f', 'lavfi', '-i', 'color=c=0x334155:s=360x640:r=30:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip2]),
      runFf(['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=24000:duration=3.5', '-ac', '1', voiceWav]),
      runFf(['-y', '-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=44100:duration=4', '-ac', '2', bgmWav]),
    ]);

    // Single-shot mux with ASS + BGM sidechain ducking (mono voice + stereo bgm!)
    await ff.muxVideoWithAudio({
      videoPath: clip1,
      voicePath: voiceWav,
      bgmPath: bgmWav,
      outputPath: muxOut,
      assPath: assFile,
      bgmDucking: true,
    });
    const muxProbe = await ff.probe(muxOut);
    assert.ok(muxProbe.bytes > 1000 && muxProbe.hasAudio && muxProbe.duration >= 1.8);

    // Multi-shot assemble with xfade + ASS + BGM sidechain ducking
    await ff.assembleMultiShotVideo({
      clipPaths: [clip1, clip2],
      voicePath: voiceWav,
      bgmPath: bgmWav,
      outputPath: multiOut,
      ratio: '9:16',
      shotDurations: [2, 2],
      assPath: assFile,
      transition: 'fade',
      transitionDuration: 0.35,
      bgmDucking: true,
    });
    const multiProbe = await ff.probe(multiOut);
    assert.ok(multiProbe.bytes > 1000 && multiProbe.hasAudio && multiProbe.width === 720 && multiProbe.height === 1280);
    if (caps.xfade) {
      // Two 2.0s clips with 0.35s xfade overlap => ~3.65s (and voice is 3.5s with -shortest)
      assert.ok(multiProbe.duration >= 3.2 && multiProbe.duration <= 3.85, `xfade 拼接时长应反映转场重叠，实际=${multiProbe.duration}`);
    }

    // Cover card rendering
    await ff.renderCoverCard({
      videoPath: multiOut,
      outputPath: coverOut,
      assPath: coverAssFile,
      ratio: '9:16',
    });
    const coverStat = await stat(coverOut);
    assert.ok(coverStat.size > 1000, '封面卡 JPG 应成功生成且非空');
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* Test 10 — 阶段二：分镜重排、入出点轻量裁剪、多版 Hook A/B 测款成片  */
/* ------------------------------------------------------------------ */

test('10. Phase 2: shot reorder, trimStart/trimEnd FFmpeg assembly, multi-Hook A/B variants & MCP tools', async () => {
  const ff = createFfmpeg();
  const avail = await ff.checkAvailable();
  if (!avail.available) return;

  const tempRoot = await mkdtemp(join(tmpdir(), 'cvs-phase2-'));
  const dataDir = join(tempRoot, 'data');
  const synthDir = join(tempRoot, 'synth');
  await mkdir(synthDir, { recursive: true });

  const runFf = (ffArgs) => new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', ffArgs, { shell: false });
    const errs = [];
    child.stderr?.on('data', (c) => errs.push(c));
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(Buffer.concat(errs).toString('utf8').slice(-400)))));
    child.on('error', reject);
  });

  // 10.1 Direct FFmpeg shotTrims duration verification (2s + 2s trimmed to 1.0s + 1.0s => ~2.0s)
  const clipA = join(synthDir, 'clipA.mp4');
  const clipB = join(synthDir, 'clipB.mp4');
  const trimmedOut = join(synthDir, 'trimmed_out.mp4');
  await Promise.all([
    runFf(['-y', '-f', 'lavfi', '-i', 'color=c=0x1e293b:s=360x640:r=30:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clipA]),
    runFf(['-y', '-f', 'lavfi', '-i', 'color=c=0x0f766e:s=360x640:r=30:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clipB]),
  ]);

  await ff.assembleMultiShotVideo({
    clipPaths: [clipA, clipB],
    outputPath: trimmedOut,
    ratio: '9:16',
    shotDurations: [1.0, 1.0],
    shotTrims: [
      { start: 0.4, end: 1.4 },
      { start: 0.2, end: 1.2 },
    ],
    transition: 'none',
  });
  const trimProbe = await ff.probe(trimmedOut);
  assert.ok(trimProbe.duration >= 1.7 && trimProbe.duration <= 2.35, `裁剪拼接后总时长应约 2.0s，实际=${trimProbe.duration}`);

  // 10.1b Out-of-bounds trimStart (without trimEnd) should clamp gracefully instead of failing FFmpeg
  const oobTrimmedOut = join(synthDir, 'oob_trimmed.mp4');
  await ff.assembleMultiShotVideo({
    clipPaths: [clipA, clipB],
    outputPath: oobTrimmedOut,
    ratio: '9:16',
    shotDurations: [2.0, 2.0],
    shotTrims: [
      { start: 5.0, end: null },
      { start: 0, end: null },
    ],
    transition: 'none',
  });
  const oobProbe = await ff.probe(oobTrimmedOut);
  assert.ok(oobProbe.bytes > 1000 && oobProbe.duration >= 1.8, `越界 trimStart 应钳位并正常输出，实际=${oobProbe.duration}`);

  // 10.2 Full HTTP + MCP integration for reorder, trim, autoReassemble TTS refresh, and A/B variants
  const voiceWav = join(synthDir, 'voice.wav');
  await runFf(['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=24000:duration=1.5', '-ac', '1', voiceWav]);
  const voiceBytes = await readFile(voiceWav);
  const ttsTexts = [];
  const mockAudioServer = createServer((req, res) => {
    if (req.url === '/voice.wav') {
      res.writeHead(200, { 'content-type': 'audio/wav' });
      return res.end(voiceBytes);
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockAudioServer.listen(0, '127.0.0.1', r));
  const audioBase = `http://127.0.0.1:${mockAudioServer.address().port}`;

  const context = {
    pluginId: 'commerce-video-studio',
    pluginRoot: PLUGIN_ROOT,
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    logger: { info() {}, warn() {}, error() {} },
    connector: {
      async list() {
        return {
          tools: [{ name: 'matrix__synthesize_speech', toolRef: 'ref_tts', provider: 'matrix' }],
          partial: false,
        };
      },
      async call(ref, args) {
        if (ref === 'ref_tts') {
          ttsTexts.push(String(args.text || ''));
          return { kind: 'connector', value: { code: 0, success_items: [{ url: `${audioBase}/voice.wav` }] } };
        }
        throw new Error(`unexpected toolRef: ${ref}`);
      },
    },
  };
  const handle = await start(context);
  const base = `http://127.0.0.1:${handle.port}`;

  try {
    const createRes = await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sceneId: 'snacks_daily',
        productName: '零糖气泡水',
        sellingPoints: ['0糖0卡', '劲爽解腻'],
        productionMode: 'multi_shot',
      }),
    });
    assert.equal(createRes.status, 200);
    const { project: proj } = await createRes.json();
    assert.ok(proj.shots.length >= 2);
    const origOrder = proj.shots.map((s) => s.id);

    // Reorder shots via REST
    const reversed = [...origOrder].reverse();
    const reorderRes = await fetch(`${base}/api/projects/${proj.id}/shots/reorder`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ shotIds: reversed }),
    });
    assert.equal(reorderRes.status, 200);
    const { project: reorderedProj } = await reorderRes.json();
    assert.deepEqual(reorderedProj.shots.map((s) => s.id), reversed);

    // Trim shot via REST
    const targetShotId = reversed[0];
    const trimRes = await fetch(`${base}/api/projects/${proj.id}/shots/${targetShotId}/trim`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ trimStart: 0.3, trimEnd: 1.5 }),
    });
    assert.equal(trimRes.status, 200);
    const { project: trimmedProj } = await trimRes.json();
    assert.equal(trimmedProj.shots[0].trimStart, 0.3);
    assert.equal(trimmedProj.shots[0].trimEnd, 1.5);

    // MCP commerce_edit_shots: restore order + update trim
    const mcp = async (method, params = {}, id = 1) => {
      const r = await fetch(`${base}/mcp/commerce`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      });
      return r.json();
    };
    const editMcp = await mcp('tools/call', {
      name: 'commerce_edit_shots',
      arguments: {
        projectId: proj.id,
        shotIds: origOrder,
        trims: [{ shotId: origOrder[0], trimStart: 0.2, trimEnd: 1.4 }],
      },
    });
    assert.ok(!editMcp.result.isError);
    assert.deepEqual(editMcp.result.structuredContent.project.shots.map((s) => s.id), origOrder);
    assert.equal(editMcp.result.structuredContent.project.shots[0].trimStart, 0.2);

    // Attach synthetic clip media + old voiceover job to verify reorder + autoReassemble re-synthesizes TTS in new order
    const clipBytes = await readFile(clipA);
    const uploadedClips = [];
    for (let i = 0; i < origOrder.length; i += 1) {
      const up = await fetch(`${base}/api/media/upload?kind=video&filename=shot_${i}.mp4&projectId=${proj.id}`, {
        method: 'POST',
        headers: { 'content-type': 'video/mp4' },
        body: clipBytes,
      });
      assert.equal(up.status, 200);
      const { media } = await up.json();
      uploadedClips.push(media);
    }
    const oldVoiceUpload = await fetch(`${base}/api/media/upload?kind=audio&filename=old_voice.wav&projectId=${proj.id}`, {
      method: 'POST',
      headers: { 'content-type': 'audio/wav' },
      body: voiceBytes,
    });
    const { media: oldVoiceMedia } = await oldVoiceUpload.json();

    const storeDirect = createStore(dataDir);
    const oldJob = await storeDirect.saveJob({
      id: 'job_prev_voice',
      projectId: proj.id,
      status: 'completed',
      mode: 'multi_shot',
      voiceMediaId: oldVoiceMedia.id,
      voiceText: '第一句旧顺序，第二句旧顺序',
      bgmMediaId: null,
    });
    await storeDirect.updateProject(proj.id, (cur) => ({
      ...cur,
      latestJobId: oldJob.id,
      hooks: [
        '反问：夏天喝水没味道？试试这瓶零糖气泡水！',
        '痛点：怕胖又想喝碳酸？0糖0卡闭眼冲！',
        '场景：吃火锅配它太解腻了，限时¥19.9！',
      ],
      shots: cur.shots.map((s, idx) => ({
        ...s,
        voiceover: idx === 0 ? '镜头A第一句' : idx === cur.shots.length - 1 ? '镜头Z最后一句' : `中间镜头${idx}`,
        clipStatus: 'done',
        clipMedia: uploadedClips[idx],
        trimStart: 0.2,
        trimEnd: 1.4,
      })),
    }));

    // Reorder via MCP with autoReassemble: true — must NOT reuse stale old_voice.wav, must re-synthesize TTS in reversed order
    const reassembleMcp = await mcp('tools/call', {
      name: 'commerce_edit_shots',
      arguments: {
        projectId: proj.id,
        shotIds: reversed,
        autoReassemble: true,
      },
    });
    assert.ok(!reassembleMcp.result.isError);
    assert.equal(reassembleMcp.result.structuredContent.reassembled, true);
    const reassembleJobId = reassembleMcp.result.structuredContent.jobId;
    const reassembleDone = await waitUntil(async () => {
      const r = await fetch(`${base}/api/jobs/${reassembleJobId}`);
      const d = await r.json();
      return d.job && ['completed', 'failed'].includes(d.job.status) ? d.job : null;
    }, { attempts: 120, interval: 250, label: '重排后自动重拼' });
    assert.equal(reassembleDone.status, 'completed', `重排重拼失败: ${reassembleDone.error}`);
    assert.ok(ttsTexts.length >= 1, '分镜顺序/台词变化后重拼必须重新合成口播配音');
    assert.ok(ttsTexts[0].startsWith('镜头Z最后一句'), `重拼口播应按最新分镜顺序合成，实际=${ttsTexts[0]}`);

    // Trigger A/B variants via MCP commerce_generate_ab_variants (2 hooks for speed)
    const abMcp = await mcp('tools/call', {
      name: 'commerce_generate_ab_variants',
      arguments: { projectId: proj.id, hookIndices: [0, 1] },
    });
    assert.ok(!abMcp.result.isError, `commerce_generate_ab_variants 失败: ${JSON.stringify(abMcp)}`);
    const abJobId = abMcp.result.structuredContent.jobId;
    assert.ok(String(abJobId).startsWith('job_'));

    const abDoneJob = await waitUntil(async () => {
      const r = await fetch(`${base}/api/jobs/${abJobId}`);
      const d = await r.json();
      return d.job && ['completed', 'failed'].includes(d.job.status) ? d.job : null;
    }, { attempts: 120, interval: 250, label: 'A/B 测款变体批量合成' });
    assert.equal(abDoneJob.status, 'completed', `A/B 任务失败: ${abDoneJob.error}`);

    const projAfterRes = await fetch(`${base}/api/projects/${proj.id}`);
    const { project: projAfter } = await projAfterRes.json();
    assert.equal(projAfter.abVariants.length, 2);
    assert.equal(projAfter.abVariants[0].variantTag, 'A');
    assert.equal(projAfter.abVariants[1].variantTag, 'B');
    assert.ok(projAfter.abVariants[0].video?.url);
    assert.ok(projAfter.abVariants[1].video?.url);
    assert.ok(projAfter.abVariants[0].thumbnail?.url);
  } finally {
    await handle.dispose();
    mockAudioServer.close();
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 }).catch(() => {});
  }
});

/* ------------------------------------------------------------------ */
/* Test 11 — 阶段三：可复用资产库、多图视觉驱动脚本、分平台合规规则    */
/* ------------------------------------------------------------------ */

test('11. Phase 3: reusable asset library, multi-image vision analysis & platform-segmented compliance', async () => {
  // 11.1 Platform-segmented compliance rules
  const rules = await loadComplianceRules(PLUGIN_ROOT);
  const xhsText = '姐妹们直接评论区扣1，点击小黄车入手！';
  const xhsReport = checkComplianceText(xhsText, rules, { platform: 'xiaohongshu' });
  const douyinReport = checkComplianceText(xhsText, rules, { platform: 'douyin' });
  assert.equal(xhsReport.platform, 'xiaohongshu');
  assert.equal(xhsReport.passed, false);
  assert.ok(xhsReport.hits.some((h) => h.word.includes('评论区扣1') || h.word.includes('点击小黄车')));
  assert.equal(douyinReport.passed, true, '小红书专属敏感词不应在抖音规则下误报');

  const channelsText = '这款抖音同款假一赔十，放心买！';
  const channelsReport = checkComplianceText(channelsText, rules, { platform: 'channels' });
  assert.equal(channelsReport.passed, false);
  const channelsFixed = autoFixComplianceText(channelsText, rules, { platform: 'channels' });
  assert.equal(checkComplianceText(channelsFixed, rules, { platform: 'channels' }).passed, true);

  // P1 non-contradiction: global redirect fix under xiaohongshu must not re-introduce '小黄车'
  const xhsRedirectFixed = autoFixComplianceText('加微信领福利', rules, { platform: 'xiaohongshu' });
  assert.ok(!xhsRedirectFixed.includes('小黄车'), `小红书合规修复不应替换为小黄车: ${xhsRedirectFixed}`);
  assert.equal(checkComplianceText(xhsRedirectFixed, rules, { platform: 'xiaohongshu' }).passed, true);

  // 11.2 Full HTTP + MCP integration: multi-image vision + asset library CRUD & apply
  const tempRoot = await mkdtemp(join(tmpdir(), 'cvs-phase3-'));
  const dataDir = join(tempRoot, 'data');
  let understoodUrls = [];

  const mockCdn = createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (u.pathname === '/upload' && req.method === 'POST') {
      for await (const _ of req) { /* drain */ }
      res.writeHead(200);
      return res.end('ok');
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockCdn.listen(0, '127.0.0.1', r));
  const cdnBase = `http://127.0.0.1:${mockCdn.address().port}`;

  const mockTools = [
    { name: 'matrix__upload_temp_url', toolRef: 'ref_upload', provider: 'matrix' },
    { name: 'matrix__describe_images', toolRef: 'ref_img_understand', provider: 'matrix' },
  ];
  const context = {
    pluginId: 'commerce-video-studio',
    pluginRoot: PLUGIN_ROOT,
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    logger: { info() {}, warn() {}, error() {} },
    connector: {
      async list() {
        return { tools: mockTools, partial: false };
      },
      async call(ref, args) {
        if (ref === 'ref_upload') {
          return {
            kind: 'connector',
            value: {
              code: 0,
              upload_host: `${cdnBase}/upload`,
              temp_url: `${cdnBase}/uploaded/${args.filename}`,
              fields: { token: 'mock' },
            },
          };
        }
        if (ref === 'ref_img_understand') {
          const url = Array.isArray(args.image_urls) ? args.image_urls[0] : (args.image_url || args.url || '');
          understoodUrls.push(url);
          return {
            kind: 'connector',
            value: { code: 0, description: `识别角度${understoodUrls.length}：冰感防晒衣，轻薄透气冰丝面料，带隐藏防晒帽檐` },
          };
        }
        throw new Error(`unexpected toolRef: ${ref}`);
      },
    },
  };

  const handle = await start(context);
  const base = `http://127.0.0.1:${handle.port}`;

  try {
    const bootRes = await fetch(`${base}/api/bootstrap`);
    const boot = await bootRes.json();
    assert.ok(Array.isArray(boot.assets));
    assert.ok(Array.isArray(boot.compliancePlatforms) && boot.compliancePlatforms.length >= 4);

    // Create project A with 2 product images and run multi-image analyze-product
    const pARes = await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sceneId: 'apparel',
        workflowOptionId: 'mirror_outfit',
        duration: 8,
        productName: '冰感防晒衣',
        targetPlatform: 'xiaohongshu',
        postProduction: { subtitleStyle: 'clean_white', badgeText: 'UPF50+冰感' },
      }),
    });
    const { project: projA } = await pARes.json();
    assert.equal(projA.targetPlatform, 'xiaohongshu');

    const iconBytes = await readFile(join(PLUGIN_ROOT, 'icon.png'));
    const uploadedImgs = [];
    for (const fname of ['front.png', 'detail.png']) {
      const up = await fetch(`${base}/api/media/upload?kind=image&filename=${fname}&projectId=${projA.id}`, {
        method: 'POST',
        headers: { 'content-type': 'image/png' },
        body: iconBytes,
      });
      const { media } = await up.json();
      uploadedImgs.push(media);
    }
    await fetch(`${base}/api/projects/${projA.id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ productMedia: uploadedImgs }),
    });

    const analyzeRes = await fetch(`${base}/api/projects/${projA.id}/analyze-product`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(analyzeRes.status, 200);
    const analyzed = await analyzeRes.json();
    assert.equal(analyzed.analyzedImageCount, 2, '多图识图应覆盖 2 张商品图');
    assert.equal(understoodUrls.length, 2);
    assert.ok(analyzed.visionDescription.includes('图1') && analyzed.visionDescription.includes('图2'));
    assert.ok(analyzed.project.shots.length >= 1);
    assert.equal(analyzed.project.workflowChoice?.optionId, 'mirror_outfit', '识图刷新脚本时应保留已选玩法');
    assert.equal(analyzed.project.pacing?.totalSeconds, 8, '识图刷新脚本时应保留项目自定义时长');
    assert.ok(analyzed.project.shots[0].role.includes('镜前') && analyzed.project.shots[0].onScreenText.includes('对镜'), '动态脚本应按已选玩法 mirror_outfit 生成');

    // Save product & brand assets via REST and MCP, then apply to Project B
    const saveProdAssetRes = await fetch(`${base}/api/assets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'product', projectId: projA.id, name: '冰感防晒衣主推款' }),
    });
    const { asset: prodAsset } = await saveProdAssetRes.json();
    assert.equal(prodAsset.type, 'product');
    assert.equal(prodAsset.payload.productName, '冰感防晒衣');

    const mcp = async (method, params = {}, id = 1) => {
      const r = await fetch(`${base}/mcp/commerce`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      });
      return r.json();
    };
    const saveBrandMcp = await mcp('tools/call', {
      name: 'commerce_save_asset',
      arguments: { type: 'brand', projectId: projA.id, name: '小红书高质感品牌规范' },
    });
    assert.ok(!saveBrandMcp.result.isError);
    const brandAssetId = saveBrandMcp.result.structuredContent.asset.id;

    const listAssetsMcp = await mcp('tools/call', { name: 'commerce_list_assets', arguments: {} });
    assert.equal(listAssetsMcp.result.structuredContent.assets.length, 2);

    // Create empty Project B and apply both product & brand assets
    const pBRes = await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sceneId: 'ugc' }),
    });
    const { project: projB } = await pBRes.json();

    const applyProdRes = await fetch(`${base}/api/projects/${projB.id}/apply-asset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assetId: prodAsset.id }),
    });
    assert.equal(applyProdRes.status, 200);
    const { project: projBAfterProd } = await applyProdRes.json();
    assert.equal(projBAfterProd.productName, '冰感防晒衣');
    assert.ok(projBAfterProd.title.includes('冰感防晒衣'), `套用商品资产应更新项目标题: ${projBAfterProd.title}`);
    assert.equal(projBAfterProd.productMedia.length, 2);
    assert.notEqual(projBAfterProd.productMedia[0].id, uploadedImgs[0].id, '资产媒体应独立克隆保存');

    // P0 media survival: deleting source Project A must NOT break Asset or Project B's productMedia!
    const delProjARes = await fetch(`${base}/api/projects/${projA.id}`, { method: 'DELETE' });
    assert.equal((await delProjARes.json()).ok, true);
    for (const m of projBAfterProd.productMedia) {
      const imgRes = await fetch(`${base}${m.url}`);
      assert.equal(imgRes.status, 200, `源项目删除后，资产/复用项目图片 ${m.url} 必须仍可访问`);
      assert.ok((await imgRes.arrayBuffer()).byteLength > 100);
    }

    // Create Project C, apply prodAsset again after Project A deletion, and verify still readable
    const pCRes = await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sceneId: 'apparel' }),
    });
    const { project: projC } = await pCRes.json();
    await fetch(`${base}/api/projects/${projC.id}/apply-asset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assetId: prodAsset.id }),
    });
    const imgCRes = await fetch(`${base}${prodAsset.payload.productMedia[0].url}`);
    assert.equal(imgCRes.status, 200);

    // P2 model asset appearanceNotes roundtrip + compileVideoPrompt integration
    const saveModelMcp = await mcp('tools/call', {
      name: 'commerce_save_asset',
      arguments: {
        type: 'model',
        name: '干练职场女主播',
        voiceId: 'female-tianmei',
        voiceEmotion: 'happy',
        appearanceNotes: '25岁短发干练职场女生，米白色西装外套',
      },
    });
    assert.ok(!saveModelMcp.result.isError);
    const modelAssetId = saveModelMcp.result.structuredContent.asset.id;
    const applyModelMcp = await mcp('tools/call', {
      name: 'commerce_apply_asset',
      arguments: { projectId: projB.id, assetId: modelAssetId },
    });
    assert.ok(!applyModelMcp.result.isError);
    const projBAfterModel = applyModelMcp.result.structuredContent.project;
    assert.equal(projBAfterModel.modelAppearanceNotes, '25岁短发干练职场女生，米白色西装外套');
    assert.ok(compileVideoPrompt({ project: projBAfterModel }).includes('25岁短发干练职场女生'));
    assert.ok(compileImagePrompt({ project: projBAfterModel, slot: 'first' }).includes('25岁短发干练职场女生'));
    assert.ok(compileImagePrompt({ project: projBAfterModel, slot: 'last' }).includes('25岁短发干练职场女生'));

    const applyBrandMcp = await mcp('tools/call', {
      name: 'commerce_apply_asset',
      arguments: { projectId: projB.id, assetId: brandAssetId },
    });
    assert.ok(!applyBrandMcp.result.isError);
    assert.equal(applyBrandMcp.result.structuredContent.project.targetPlatform, 'xiaohongshu');
    assert.equal(applyBrandMcp.result.structuredContent.project.postProduction.subtitleStyle, 'clean_white');

    // MCP platform-segmented compliance check
    const compMcp = await mcp('tools/call', {
      name: 'commerce_check_compliance',
      arguments: { text: '评论区扣1领福利', platform: 'xiaohongshu' },
    });
    assert.equal(compMcp.result.structuredContent.passed, false);
    assert.equal(compMcp.result.structuredContent.platform, 'xiaohongshu');

    // Delete asset via REST: Project B & Project C media must STILL remain accessible (protectedIds!)
    const delRes = await fetch(`${base}/api/assets/${prodAsset.id}`, { method: 'DELETE' });
    assert.equal((await delRes.json()).ok, true);
    const surviveAfterAssetDel = await fetch(`${base}${projBAfterProd.productMedia[0].url}`);
    assert.equal(surviveAfterAssetDel.status, 200, '删除资产后仍被项目引用的图片文件不应被误删');
  } finally {
    await handle.dispose();
    mockCdn.close();
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 }).catch(() => {});
  }
});
test('12. v2.1 仅重渲后期 + 多画幅转码 + TTS 试听 + 零依赖 ZIP 交付包与 SRT 字幕导出', async () => {
  const { generateSrtDocument } = await import('../miniapp/node/post-production.mjs');
  const { createZipBuffer, buildPublishCopyText } = await import('../miniapp/node/zip-bundle.mjs');

  const srt = generateSrtDocument({
    shots: [
      { id: 's1', order: 1, seconds: 2, voiceover: '夏天防晒不搓泥！' },
      { id: 's2', order: 2, seconds: 2, voiceover: '限时¥89包邮带走！' },
    ],
    totalDuration: 4,
  });
  assert.ok(srt.includes(' --> ') && srt.includes('00:00:0'));
  assert.ok(srt.includes('00:00:03,'), `SRT 应该严格在 4s 内结束，实际：\n${srt}`);
  assert.ok(!srt.includes('00:00:07,'), `SRT 不应回退为 8s 默认时长，实际：\n${srt}`);
  assert.ok(srt.includes('夏天防晒不搓泥！'));

  const zipBuf = createZipBuffer([
    { name: 'subtitles.srt', data: srt },
    { name: 'publish-copy.txt', data: buildPublishCopyText({ productName: '清透防晒乳', publishCopy: { title: '爆款标题', hashtags: ['#防晒'] }, shots: [] }) },
  ]);
  assert.equal(zipBuf[0], 0x50);
  assert.equal(zipBuf[1], 0x4b);
  assert.ok(zipBuf.includes(Buffer.from('subtitles.srt')));

  const tempRoot = await mkdtemp(join(tmpdir(), 'cvs-v21-'));
  const dataDir = join(tempRoot, 'data');
  const synthDir = join(tempRoot, 'synth');
  await mkdir(synthDir, { recursive: true });
  const clipMp4 = join(synthDir, 'clip.mp4');
  const voiceWav = join(synthDir, 'voice.wav');
  const runFf = (args) => new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { stdio: 'ignore' });
    proc.on('close', (c) => (c === 0 ? resolve() : reject(new Error(`ffmpeg exit ${c}`))));
  });
  await runFf(['-y', '-f', 'lavfi', '-i', 'color=c=0x1e293b:s=360x640:r=30:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clipMp4]);
  await runFf(['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=24000:duration=1.8', '-ac', '1', voiceWav]);
  const clipBytes = await readFile(clipMp4);
  const voiceBytes = await readFile(voiceWav);

  const mockCdn = createServer((req, res) => {
    if (req.url === '/voice.wav' || req.url === '/bgm.wav') {
      res.writeHead(200, { 'content-type': 'audio/wav', connection: 'close' });
      return res.end(voiceBytes);
    }
    res.writeHead(404);
    res.end();
  });
  let handle = null;
  let ff = null;
  try {
    await new Promise((resolve) => mockCdn.listen(0, '127.0.0.1', resolve));
    const cdnBase = `http://127.0.0.1:${mockCdn.address().port}`;

    let videoCalls = 0;
    let ttsCalls = 0;
    let musicCalls = 0;
    const mockTools = [
      { name: 'matrix__synthesize_speech', toolRef: 'ref_tts', provider: 'matrix' },
      { name: 'matrix__batch_text_to_music', toolRef: 'ref_music', provider: 'matrix' },
      { name: 'matrix__generate_video', toolRef: 'ref_video', provider: 'matrix' },
    ];
    const context = {
      pluginId: 'commerce-video-studio',
      pluginRoot: PLUGIN_ROOT,
      dataDir,
      listen: { host: '127.0.0.1', port: 0 },
      logger: { info() {}, warn() {}, error() {} },
      connector: {
        async list() {
          return { tools: mockTools, partial: false };
        },
        async call(ref) {
          if (ref === 'ref_tts') {
            ttsCalls += 1;
            return { kind: 'connector', value: { code: 0, success_items: [{ url: `${cdnBase}/voice.wav` }] } };
          }
          if (ref === 'ref_music') {
            musicCalls += 1;
            return { kind: 'connector', value: { code: 0, success_items: [{ url: `${cdnBase}/bgm.wav` }] } };
          }
          if (ref === 'ref_video') {
            videoCalls += 1;
            throw new Error('v2.1 rerender-post should NOT invoke cloud generate_video');
          }
          return { kind: 'text', value: '{}' };
        },
      },
    };

    handle = await start(context);
    const base = `http://127.0.0.1:${handle.port}`;
    const mcp = async (method, params) => {
      const r = await fetch(`${base}/mcp/commerce`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      return r.json();
    };

    const projRes = await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sceneId: 'product-showcase',
        productName: '清透防晒乳',
        sellingPoints: ['3秒成膜', '不搓泥'],
        priceInfo: '限时¥89',
        productionMode: 'single_shot',
      }),
    });
    const proj = (await projRes.json()).project;

    const upClip = await fetch(`${base}/api/media/upload?kind=video&filename=raw.mp4&projectId=${proj.id}`, {
      method: 'POST',
      headers: { 'content-type': 'video/mp4' },
      body: clipBytes,
    });
    const rawMedia = (await upClip.json()).media;

    const upVoice = await fetch(`${base}/api/media/upload?kind=audio&filename=voice.wav&projectId=${proj.id}`, {
      method: 'POST',
      headers: { 'content-type': 'audio/wav' },
      body: voiceBytes,
    });
    const voiceMedia = (await upVoice.json()).media;

    const storeDirect = createStore(dataDir);
    await storeDirect.saveJob({
      id: 'job_v21_seed',
      projectId: proj.id,
      status: 'completed',
      mode: 'single_shot',
      rawVideoMediaId: rawMedia.id,
      voiceMediaId: voiceMedia.id,
      outputVideo: rawMedia,
    });
    await storeDirect.updateProject(proj.id, (cur) => ({
      ...cur,
      latestJobId: 'job_v21_seed',
      outputVideo: rawMedia,
      shots: [
        { id: 's1', order: 1, seconds: 2, visualCn: '特写涂抹', voiceover: '夏天涂防晒不搓泥！', onScreenText: '3秒成膜' },
      ],
    }));

    ff = createFfmpeg();

    // 1) TTS Preview endpoint with 1.25x speed
    const previewRes = await fetch(`${base}/api/tts/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectId: proj.id, text: '试听一句带货口播', voiceSpeed: 1.25 }),
    });
    const previewJson = await previewRes.json();
    assert.equal(previewRes.status, 200);
    assert.equal(previewJson.ok, true);
    assert.ok(previewJson.audio?.url);
    assert.equal(ttsCalls, 1);
    const previewMeta = await createMediaStore(dataDir).getMeta(previewJson.audio.id);
    const previewInfo = await ff.probe(previewMeta.filePath);
    assert.ok(previewInfo.duration > 1.0 && previewInfo.duration < 1.65, `1.25x 语速试听时长应缩短，实际 ${previewInfo.duration}`);

    // 2) Rerender Post-Production WITHOUT invoking cloud AI video (reuse seeded voice, no BGM yet)
    const rerenderRes = await fetch(`${base}/api/projects/${proj.id}/rerender-post`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        postProduction: { subtitleStyle: 'yellow_stroke', voiceSpeed: 1.15, normalizeLoudness: true, badgeText: '爆款直降' },
        includeBgm: false,
        reSynthesizeVoice: false,
      }),
    });
    const rerenderJson = await rerenderRes.json();
    assert.equal(rerenderRes.status, 200);
    assert.equal(rerenderJson.ok, true);
    assert.equal(videoCalls, 0, '仅重渲后期绝不能调用云端 generate_video');
    assert.equal(rerenderJson.project.postProduction.subtitleStyle, 'yellow_stroke');
    assert.equal(rerenderJson.project.postProduction.voiceSpeed, 1.15);
    assert.ok(rerenderJson.project.outputVideo?.url);

    const waitRerenderDone = async (jobId) => {
      for (let i = 0; i < 60; i += 1) {
        const jRes = await fetch(`${base}/api/jobs/${jobId}`);
        const jData = await jRes.json();
        const curJob = jData.job;
        if (curJob?.id === jobId && (curJob.status === 'completed' || curJob.status === 'succeeded' || curJob.status === 'failed')) {
          return curJob;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      throw new Error(`rerender job ${jobId} did not finish in time`);
    };
    const doneJob1 = await waitRerenderDone(rerenderJson.job.id);
    assert.ok(doneJob1.status === 'completed' || doneJob1.status === 'succeeded', `job1 failed: ${doneJob1.error}`);
    assert.equal(ttsCalls, 1, '复用已合成口播时不应再次调用 TTS');
    assert.equal(musicCalls, 0);
    const out1Meta = await createMediaStore(dataDir).getMeta(doneJob1.outputVideo.id);
    const out1Info = await ff.probe(out1Meta.filePath);
    assert.equal(out1Info.audioSampleRate, 44100, `开启 loudnorm 后输出音频采样率仍应为 44100Hz，实际 ${out1Info.audioSampleRate}`);

    // Toggle includeBgm=true while reusing voice: BGM must still be generated!
    const bgmRes = await fetch(`${base}/api/projects/${proj.id}/rerender-post`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ includeBgm: true, reSynthesizeVoice: false }),
    });
    const bgmJson = await bgmRes.json();
    assert.equal(bgmRes.status, 200);
    const doneJobBgm = await waitRerenderDone(bgmJson.job.id);
    assert.ok(doneJobBgm.status === 'completed' || doneJobBgm.status === 'succeeded', `jobBgm failed: ${doneJobBgm.error}`);
    assert.equal(ttsCalls, 1, '开启 BGM 时仍可复用已合成口播');
    assert.equal(musicCalls, 1, '复用口播但尚无 BGM 时必须补生成背景音乐');

    // MCP commerce_rerender_post changing voiceId & voiceEmotion MUST trigger re-TTS
    const rerenderMcp = await mcp('tools/call', {
      name: 'commerce_rerender_post',
      arguments: {
        projectId: proj.id,
        voiceId: 'female-shaonv',
        voiceEmotion: 'excited',
        postProduction: { subtitleStyle: 'clean_white' },
      },
    });
    assert.ok(!rerenderMcp.result.isError, JSON.stringify(rerenderMcp));
    assert.equal(rerenderMcp.result.structuredContent.projectId, proj.id);
    const doneJob2 = await waitRerenderDone(rerenderMcp.result.structuredContent.jobId);
    assert.ok(doneJob2.status === 'completed' || doneJob2.status === 'succeeded', `job2 failed: ${doneJob2.error}`);
    assert.equal(ttsCalls, 2, '切换音色/情绪后必须重新调用 TTS 合成');
    assert.equal(videoCalls, 0);

    // 3) Multi-platform aspect ratio transcode (1:1 & 16:9)
    const transcodeRes = await fetch(`${base}/api/projects/${proj.id}/transcode-ratio`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ratio: '1:1', fitMode: 'blur_pad' }),
    });
    const transcodeJson = await transcodeRes.json();
    assert.equal(transcodeRes.status, 200);
    assert.equal(transcodeJson.ok, true);
    assert.equal(transcodeJson.ratioExport.ratio, '1:1');
    const sqMeta = await createMediaStore(dataDir).getMeta(transcodeJson.ratioExport.video.id);
    const sqInfo = await ff.probe(sqMeta.filePath);
    assert.equal(sqInfo.width, 1024);
    assert.equal(sqInfo.height, 1024);

    const transcodeMcp = await mcp('tools/call', {
      name: 'commerce_transcode_ratio',
      arguments: { projectId: proj.id, ratio: '16:9', fitMode: 'crop' },
    });
    assert.ok(!transcodeMcp.result.isError);
    assert.equal(transcodeMcp.result.structuredContent.exportItem.ratio, '16:9');

    // 4) Delivery ZIP bundle (HTTP download + MCP)
    const zipRes = await fetch(`${base}/api/projects/${proj.id}/export-bundle`);
    assert.equal(zipRes.status, 200);
    assert.ok(String(zipRes.headers.get('content-type') || '').includes('application/zip'));
    const zipBytes = Buffer.from(await zipRes.arrayBuffer());
    assert.equal(zipBytes[0], 0x50);
    assert.equal(zipBytes[1], 0x4b);
    assert.ok(zipBytes.includes(Buffer.from('subtitles.srt')));
    assert.ok(zipBytes.includes(Buffer.from('publish-copy.txt')));
    assert.ok(zipBytes.includes(Buffer.from('manifest.json')));

    const bundleMcp = await mcp('tools/call', {
      name: 'commerce_export_bundle',
      arguments: { projectId: proj.id },
    });
    assert.ok(!bundleMcp.result.isError);
    assert.ok(bundleMcp.result.structuredContent.downloadPath.includes('/export-bundle'));
    assert.ok(bundleMcp.result.structuredContent.entryNames.includes('subtitles.srt'));
  } finally {
    ff?.dispose();
    if (handle) await handle.dispose();
    mockCdn.close();
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 }).catch(() => {});
  }
});
