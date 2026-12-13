import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { decodeHostConnectorValue } from '../miniapp/node/host-connector-value.mjs';
import { buildUnderstandCompressionArgs, understandingPlan } from '../miniapp/node/ffmpeg.mjs';
import { autoFixComplianceText, checkComplianceText, loadComplianceRules } from '../miniapp/node/compliance.mjs';
import { start } from '../miniapp/node/server.mjs';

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
    for (let i = 0; i < 40; i += 1) {
      await new Promise((r) => setTimeout(r, 200));
      const jr = await (await fetch(`${restartedBase}/api/jobs/${jobId}`)).json();
      finalJob = jr.job;
      if (finalJob.status === 'completed' || finalJob.status === 'failed') break;
    }
    assert.equal(finalJob.status, 'completed', `Job error: ${finalJob?.error}`);
    assert.ok(finalJob.outputVideo.url.startsWith('/api/media/'));
    assert.ok(finalJob.outputThumbnail.url.startsWith('/api/media/'));

    // MCP Streamable HTTP tests (initialize, tools/list, all 7 tools, and invalid arg rejection)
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
    assert.equal(toolsRpc.result.tools.length, 7);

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
