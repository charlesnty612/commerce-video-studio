import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { start } from '../miniapp/node/server.mjs';
import { createPipeline, isJobPollExpired } from '../miniapp/node/pipeline.mjs';
import { normalizeShot, isJobPollExpired as helperIsJobPollExpired } from '../miniapp/node/pipeline/helpers.mjs';
import { createAssetHandlers } from '../miniapp/node/pipeline/assets.mjs';
import { createDeliveryHandlers } from '../miniapp/node/pipeline/delivery.mjs';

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

test('v2.3.1 Modular pipeline sub-modules export contract & normalizeShot clipSource', () => {
  assert.equal(typeof createPipeline, 'function');
  assert.equal(typeof isJobPollExpired, 'function');
  assert.equal(isJobPollExpired, helperIsJobPollExpired);
  assert.equal(typeof createAssetHandlers, 'function');
  assert.equal(typeof createDeliveryHandlers, 'function');

  const realShot = normalizeShot({ id: 'shot_1', clipSource: 'real', seconds: 4 }, 0);
  assert.equal(realShot.clipSource, 'real');
  const aiShot = normalizeShot({ id: 'shot_2', clipSource: 'ai', seconds: 5 }, 1);
  assert.equal(aiShot.clipSource, 'ai');
  const defaultShot = normalizeShot({ id: 'shot_3', seconds: 3 }, 2);
  assert.equal(defaultShot.clipSource, null);
});

test('v2.3.2 AI + Real mixed multi-shot timeline: attach real clip via REST & MCP, skip AI submit for real shot, assemble with FFmpeg', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'cvs-v23-'));
  const dataDir = join(tempRoot, 'data');
  const fixtureDir = join(tempRoot, 'fixtures');
  await mkdir(fixtureDir, { recursive: true });

  const realClipPath = join(fixtureDir, 'real_shot.mp4');
  const aiClipPath = join(fixtureDir, 'ai_shot.mp4');
  const voicePath = join(fixtureDir, 'voice.mp3');
  await Promise.all([
    runFfmpeg(['-y', '-f', 'lavfi', '-i', 'color=c=0x16a34a:s=360x640:d=1.2:r=24', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', realClipPath]),
    runFfmpeg(['-y', '-f', 'lavfi', '-i', 'color=c=0x2563eb:s=360x640:d=1.2:r=24', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', aiClipPath]),
    runFfmpeg(['-y', '-f', 'lavfi', '-i', 'sine=frequency=480:duration=2', '-c:a', 'libmp3lame', voicePath]),
  ]);
  const realClipBytes = await readFile(realClipPath);
  const aiClipBytes = await readFile(aiClipPath);
  const voiceBytes = await readFile(voicePath);
  const iconPngBytes = await readFile(join(PLUGIN_ROOT, 'icon.png'));

  const mockCdn = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/upload' && req.method === 'POST') {
      for await (const _ of req) { /* drain */ }
      res.writeHead(200);
      return res.end('ok');
    }
    if (reqUrl.pathname === '/ai.mp4') {
      res.writeHead(200, { 'content-type': 'video/mp4' });
      return res.end(aiClipBytes);
    }
    if (reqUrl.pathname === '/voice.mp3') {
      res.writeHead(200, { 'content-type': 'audio/mpeg' });
      return res.end(voiceBytes);
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockCdn.listen(0, '127.0.0.1', r));
  const cdnBase = `http://127.0.0.1:${mockCdn.address().port}`;

  const submittedPrompts = [];
  let submitSeq = 0;
  const mockTools = [
    { name: 'matrix__upload_temp_url', toolRef: 'ref_upload', provider: 'matrix' },
    { name: 'matrix__submit_video_generation', toolRef: 'ref_vid_sub', provider: 'matrix' },
    { name: 'matrix__query_video_generation', toolRef: 'ref_vid_qry', provider: 'matrix' },
    { name: 'matrix__synthesize_speech', toolRef: 'ref_tts', provider: 'matrix' },
    { name: 'matrix__batch_text_to_music', toolRef: 'ref_music', provider: 'matrix' },
  ];

  const handle = await start({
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
        if (ref === 'ref_tts') {
          return { kind: 'connector', value: { code: 0, success_items: [{ url: `${cdnBase}/voice.mp3` }] } };
        }
        if (ref === 'ref_music') {
          return { kind: 'connector', value: { code: 0, success_items: [] } };
        }
        if (ref === 'ref_vid_sub') {
          submitSeq += 1;
          submittedPrompts.push(String(args.prompt || ''));
          return { kind: 'connector', value: { code: 0, task_id: `vt_mixed_${submitSeq}` } };
        }
        if (ref === 'ref_vid_qry') {
          return { kind: 'connector', value: { code: 0, status: 'succeeded', video_url: `${cdnBase}/ai.mp4` } };
        }
        throw new Error(`Unexpected tool ref ${ref}`);
      },
    },
  });

  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const mcp = async (method, params = {}, id = 1) => {
      const r = await fetch(`${base}/mcp/commerce`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      });
      return r.json();
    };

    // Upload product image & 2 real clips
    const imgUp = await (await fetch(`${base}/api/media/upload?filename=item.png&kind=image`, {
      method: 'POST',
      body: iconPngBytes,
    })).json();
    const realUp1 = await (await fetch(`${base}/api/media/upload?filename=real1.mp4&kind=video`, {
      method: 'POST',
      body: realClipBytes,
    })).json();
    const realUp2 = await (await fetch(`${base}/api/media/upload?filename=real2.mp4&kind=video`, {
      method: 'POST',
      body: realClipBytes,
    })).json();

    // Create a 3-shot multi_shot project
    const created = await (await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sceneId: 'drama',
        productName: '实拍混剪咖啡杯',
        productionMode: 'multi_shot',
        productMedia: [imgUp.media],
      }),
    })).json();
    const pid = created.project.id;
    assert.equal(created.project.shots.length, 3);

    // Reject non-video media on attach
    const badAttach = await fetch(`${base}/api/projects/${pid}/shots/shot_1/clip`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mediaId: imgUp.media.id }),
    });
    assert.equal(badAttach.status, 400);

    // 1) Attach real clip to shot_1 via REST
    const attachRest = await fetch(`${base}/api/projects/${pid}/shots/shot_1/clip`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mediaId: realUp1.media.id }),
    });
    assert.equal(attachRest.status, 200);
    const attachRestJson = await attachRest.json();
    assert.equal(attachRestJson.ok, true);
    assert.equal(attachRestJson.shot.clipSource, 'real');
    assert.equal(attachRestJson.shot.clipStatus, 'done');
    assert.equal(attachRestJson.shot.clipMedia.id, realUp1.media.id);

    // 2) Attach real clip to shot_3 via MCP commerce_attach_shot_clip
    const attachMcp = await mcp('tools/call', {
      name: 'commerce_attach_shot_clip',
      arguments: { projectId: pid, shotId: 'shot_3', mediaId: realUp2.media.id },
    });
    assert.ok(!attachMcp.result.isError, JSON.stringify(attachMcp));
    assert.equal(attachMcp.result.structuredContent.shot.clipSource, 'real');
    assert.equal(attachMcp.result.structuredContent.shot.clipMedia.id, realUp2.media.id);

    // 3) Trigger multi_shot generation: ONLY shot_2 should be submitted to cloud AI!
    const genRes = await (await fetch(`${base}/api/projects/${pid}/generate-video`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tier: 'token_plan', productionMode: 'multi_shot' }),
    })).json();
    const jobId = genRes.job.id;

    let finalJob = null;
    for (let i = 0; i < 80; i += 1) {
      await new Promise((r) => setTimeout(r, 200));
      const jr = await (await fetch(`${base}/api/jobs/${jobId}`)).json();
      finalJob = jr.job;
      if (finalJob?.status === 'completed' || finalJob?.status === 'failed') break;
    }
    assert.equal(finalJob.status, 'completed', `Mixed multi-shot job failed: ${finalJob?.error}`);
    assert.equal(submittedPrompts.length, 1, '已挂实拍的 2 个分镜必须跳过 AI 提交，只提交中间 1 个 AI 分镜');
    assert.ok(finalJob.outputVideo?.url?.startsWith('/api/media/'));
    assert.ok(finalJob.qcReport && typeof finalJob.qcReport.score === 'number');

    const projAfter = (await (await fetch(`${base}/api/projects/${pid}`)).json()).project;
    assert.equal(projAfter.shots[0].clipSource, 'real');
    assert.equal(projAfter.shots[0].clipMedia.id, realUp1.media.id);
    assert.equal(projAfter.shots[1].clipSource, 'ai');
    assert.equal(projAfter.shots[1].clipStatus, 'done');
    assert.equal(projAfter.shots[2].clipSource, 'real');
    assert.equal(projAfter.shots[2].clipMedia.id, realUp2.media.id);

    const videoRes = await fetch(`${base}${projAfter.outputVideo.url}`);
    assert.equal(videoRes.status, 200);
    const videoBytes = Buffer.from(await videoRes.arrayBuffer());
    assert.equal(videoBytes.subarray(4, 8).toString('latin1'), 'ftyp');
  } finally {
    await handle.dispose();
    mockCdn.close();
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test('v2.3.3 All-real multi-shot timeline skips ALL cloud image upload & video submission APIs', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'cvs-v23-allreal-'));
  const dataDir = join(tempRoot, 'data');
  const fixtureDir = join(tempRoot, 'fixtures');
  await mkdir(fixtureDir, { recursive: true });

  const realClipPath = join(fixtureDir, 'real_shot.mp4');
  const voicePath = join(fixtureDir, 'voice.mp3');
  await Promise.all([
    runFfmpeg(['-y', '-f', 'lavfi', '-i', 'color=c=0x16a34a:s=360x640:d=1.2:r=24', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', realClipPath]),
    runFfmpeg(['-y', '-f', 'lavfi', '-i', 'sine=frequency=480:duration=2', '-c:a', 'libmp3lame', voicePath]),
  ]);
  const realClipBytes = await readFile(realClipPath);
  const voiceBytes = await readFile(voicePath);
  const iconPngBytes = await readFile(join(PLUGIN_ROOT, 'icon.png'));

  const mockCdn = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/voice.mp3') {
      res.writeHead(200, { 'content-type': 'audio/mpeg' });
      return res.end(voiceBytes);
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockCdn.listen(0, '127.0.0.1', r));
  const cdnBase = `http://127.0.0.1:${mockCdn.address().port}`;

  let uploadCalls = 0;
  let submitCalls = 0;
  const mockTools = [
    { name: 'matrix__upload_temp_url', toolRef: 'ref_upload', provider: 'matrix' },
    { name: 'matrix__submit_video_generation', toolRef: 'ref_vid_sub', provider: 'matrix' },
    { name: 'matrix__query_video_generation', toolRef: 'ref_vid_qry', provider: 'matrix' },
    { name: 'matrix__synthesize_speech', toolRef: 'ref_tts', provider: 'matrix' },
    { name: 'matrix__batch_text_to_music', toolRef: 'ref_music', provider: 'matrix' },
  ];

  const handle = await start({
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
        if (ref === 'ref_upload') {
          uploadCalls += 1;
          throw new Error('全实拍多镜时间线绝不能调用 upload_temp_url');
        }
        if (ref === 'ref_vid_sub') {
          submitCalls += 1;
          throw new Error('全实拍多镜时间线绝不能调用 submit_video_generation');
        }
        if (ref === 'ref_tts') {
          return { kind: 'connector', value: { code: 0, success_items: [{ url: `${cdnBase}/voice.mp3` }] } };
        }
        if (ref === 'ref_music') {
          return { kind: 'connector', value: { code: 0, success_items: [] } };
        }
        throw new Error(`Unexpected tool ref ${ref}`);
      },
    },
  });

  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const imgUp = await (await fetch(`${base}/api/media/upload?filename=item.png&kind=image`, {
      method: 'POST',
      body: iconPngBytes,
    })).json();
    const realUp1 = await (await fetch(`${base}/api/media/upload?filename=r1.mp4&kind=video`, {
      method: 'POST',
      body: realClipBytes,
    })).json();
    const realUp2 = await (await fetch(`${base}/api/media/upload?filename=r2.mp4&kind=video`, {
      method: 'POST',
      body: realClipBytes,
    })).json();
    const realUp3 = await (await fetch(`${base}/api/media/upload?filename=r3.mp4&kind=video`, {
      method: 'POST',
      body: realClipBytes,
    })).json();

    const created = await (await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sceneId: 'drama',
        productName: '全实拍多镜商品',
        productionMode: 'multi_shot',
        productMedia: [imgUp.media],
      }),
    })).json();
    const pid = created.project.id;
    assert.equal(created.project.shots.length, 3);

    for (const [shotId, media] of [['shot_1', realUp1.media], ['shot_2', realUp2.media], ['shot_3', realUp3.media]]) {
      const r = await fetch(`${base}/api/projects/${pid}/shots/${shotId}/clip`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mediaId: media.id }),
      });
      assert.equal(r.status, 200);
    }

    const genRes = await (await fetch(`${base}/api/projects/${pid}/generate-video`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tier: 'token_plan', productionMode: 'multi_shot' }),
    })).json();
    const jobId = genRes.job.id;

    let finalJob = null;
    for (let i = 0; i < 80; i += 1) {
      await new Promise((r) => setTimeout(r, 150));
      const jr = await (await fetch(`${base}/api/jobs/${jobId}`)).json();
      finalJob = jr.job;
      if (finalJob?.status === 'completed' || finalJob?.status === 'failed') break;
    }
    assert.equal(finalJob.status, 'completed', `All-real multi-shot job failed: ${finalJob?.error}`);
    assert.equal(uploadCalls, 0, '全实拍多镜不应触发任何云端图片上传');
    assert.equal(submitCalls, 0, '全实拍多镜不应触发任何云端视频生成提交');
    assert.ok(finalJob.outputVideo?.url?.startsWith('/api/media/'));
    assert.ok(finalJob.qcReport && typeof finalJob.qcReport.score === 'number');

    const videoRes = await fetch(`${base}${finalJob.outputVideo.url}`);
    assert.equal(videoRes.status, 200);
    const videoBytes = Buffer.from(await videoRes.arrayBuffer());
    assert.equal(videoBytes.subarray(4, 8).toString('latin1'), 'ftyp');
  } finally {
    await handle.dispose();
    mockCdn.close();
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
});
