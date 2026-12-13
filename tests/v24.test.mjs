import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';

import {
  buildIpAvatarPrompt,
  decorateShotsForIpTalk,
  IP_AVATAR_STYLES,
  normalizeIpAvatar,
} from '../miniapp/node/ip-avatar.mjs';
import { compileVideoPrompt } from '../miniapp/node/creative-engine.mjs';
import { start } from '../miniapp/node/server.mjs';

const PLUGIN_ROOT = resolve('.');
const SAMPLE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
);

function makeSampleAudioBuffer() {
  const res = spawnSync('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
    '-f', 'mp3', 'pipe:1',
  ]);
  return res.status === 0 && res.stdout?.length ? res.stdout : Buffer.from('ID3-mock-mp3');
}

function makeSampleVideoBuffer() {
  const res = spawnSync('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'color=c=0x224466:s=360x640:d=1.5',
    '-f', 'lavfi', '-i', 'sine=frequency=330:duration=1.5',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
    '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1',
  ]);
  assert.equal(res.status, 0, 'ffmpeg should synthesize sample mp4');
  return res.stdout;
}

test('v2.4.1 ip-avatar unit: 4 net-feel styles, identity-preserving prompt & H3 @图片1/@音频1 prompt binding', () => {
  assert.equal(IP_AVATAR_STYLES.length, 4);
  const prompt = buildIpAvatarPrompt({
    styleId: 'studio_founder',
    personaNotes: '真诚选品主理人',
    appearanceNotes: '黑框眼镜',
    ratio: '9:16',
  });
  assert.match(prompt, /形神一致/);
  assert.match(prompt, /质感主理人棚拍/);
  assert.match(prompt, /黑框眼镜/);

  const norm = normalizeIpAvatar({
    name: '老陈主理人',
    styleId: 'cozy_lifestyle',
    catchphrases: '听我一句劝、别再交智商税',
    avatarMedia: { id: 'm_av_1', url: '/api/media/m_av_1' },
  });
  assert.deepEqual(norm.catchphrases, ['听我一句劝', '别再交智商税']);
  assert.equal(norm.styleLabel, '自然居家松弛感');

  const h3Prompt = compileVideoPrompt({
    project: {
      productName: '冰丝防晒衣',
      ratio: '9:16',
      ipAvatar: norm,
      shots: [{ order: 1, seconds: 6, visualCn: '开场口播', voiceover: '姐妹们防晒衣别乱买' }],
    },
    tierId: 'flagship_h3',
    refCount: 1,
    hasIpAvatar: true,
    hasVoiceSample: true,
  });
  assert.match(h3Prompt, /@图片1 是出镜数字人IP本人定妆形象/);
  assert.match(h3Prompt, /@图片2 是冰丝防晒衣的商品参考图/);
  assert.match(h3Prompt, /@音频1 是主理人本人声线参考/);

  const decorated = decorateShotsForIpTalk(
    [
      { id: 's1', order: 1, visualCn: '抛痛点', voiceover: '测试1' },
      { id: 's2', order: 2, visualCn: '特写', voiceover: '测试2' },
      { id: 's3', order: 3, visualCn: '促单', voiceover: '测试3' },
    ],
    norm,
    '冰丝防晒衣',
  );
  assert.match(decorated[0].visualCn, /老陈主理人/);
  assert.match(decorated[2].visualCn, /手持冰丝防晒衣同框/);
});

test('v2.4.2 Digital Human IP end-to-end: H3 Image optimize -> save model asset -> bind via MCP -> H3 native audio submit', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cvs-v24-'));
  const sampleMp4 = makeSampleVideoBuffer();
  const sampleMp3 = makeSampleAudioBuffer();

  const mediaSrv = createServer((req, res) => {
    if (req.url?.startsWith('/upload')) {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      });
      return;
    }
    if (req.url?.includes('.mp4')) {
      res.writeHead(200, { 'content-type': 'video/mp4' });
      res.end(sampleMp4);
      return;
    }
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end(SAMPLE_PNG);
  });
  await new Promise((r) => mediaSrv.listen(0, '127.0.0.1', r));
  const cdnBase = `http://127.0.0.1:${mediaSrv.address().port}`;

  const calls = { generateImage: [], submitVideo: [], synthesizeSpeech: [] };
  const mockTools = [
    { toolRef: 'ref_upload', name: 'matrix__upload_temp_url' },
    { toolRef: 'ref_img', name: 'matrix__generate_image' },
    { toolRef: 'ref_vid_sub', name: 'matrix__submit_video_generation' },
    { toolRef: 'ref_vid_qry', name: 'matrix__query_video_generation' },
    { toolRef: 'ref_tts', name: 'matrix__synthesize_speech' },
    { toolRef: 'ref_music', name: 'matrix__generate_music' },
  ];
  const connector = {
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
            temp_url: `${cdnBase}/uploaded/${args.filename || 'file.bin'}`,
            fields: { token: 'mock' },
          },
        };
      }
      if (ref === 'ref_img') {
        calls.generateImage.push(args);
        return {
          kind: 'connector',
          value: { code: 0, success_items: [{ url: `${cdnBase}/avatar_${calls.generateImage.length}.png` }] },
        };
      }
      if (ref === 'ref_vid_sub') {
        calls.submitVideo.push(args);
        return { kind: 'connector', value: { code: 0, task_id: 'task_v24_ip_1' } };
      }
      if (ref === 'ref_vid_qry') {
        return { kind: 'connector', value: { code: 0, status: 'succeeded', video_url: `${cdnBase}/ip_talk.mp4` } };
      }
      if (ref === 'ref_tts') {
        calls.synthesizeSpeech.push(args);
        return { kind: 'connector', value: { code: 0, success_items: [{ url: `${cdnBase}/tts.mp3` }] } };
      }
      return { kind: 'connector', value: { code: 0, success_items: [] } };
    },
  };

  const app = await start({
    pluginId: 'commerce-video-studio',
    pluginRoot: PLUGIN_ROOT,
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    logger: { info() {}, warn() {}, error() {} },
    connector,
  });
  const base = `http://127.0.0.1:${app.port}`;

  try {
    const upPhoto = await fetch(`${base}/api/media/upload?filename=me.png&kind=image&projectId=ip_avatars`, {
      method: 'POST',
      body: SAMPLE_PNG,
    }).then((r) => r.json());
    assert.ok(upPhoto.media?.id);

    const upVoice = await fetch(`${base}/api/media/upload?filename=my_voice.mp3&kind=audio&projectId=ip_avatars`, {
      method: 'POST',
      body: sampleMp3,
    }).then((r) => r.json());
    assert.ok(upVoice.media?.id);

    const mcpCreate = await fetch(`${base}/mcp/commerce`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'commerce_create_ip_avatar',
          arguments: {
            name: '老陈主理人',
            sourceMediaIds: [upPhoto.media.id],
            voiceSampleMediaId: upVoice.media.id,
            styleId: 'studio_founder',
            personaNotes: '真诚选品不踩坑',
            count: 2,
            saveAsAsset: true,
          },
        },
      }),
    }).then((r) => r.json());
    assert.equal(mcpCreate.result.isError, undefined);
    const createdIp = mcpCreate.result.structuredContent;
    assert.equal(createdIp.candidates.length, 2);
    assert.ok(createdIp.asset?.id);
    assert.equal(createdIp.asset.type, 'model');
    assert.equal(calls.generateImage.length, 2);
    assert.match(calls.generateImage[0].requests[0].prompt, /形神一致/);
    assert.ok(calls.generateImage[0].requests[0].reference_images?.length === 1);

    const projRes = await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sceneId: 'ip', productName: '防晒冰丝开衫', tier: 'flagship_h3', productionMode: 'single' }),
    }).then((r) => r.json());
    const projectId = projRes.project.id;

    const mcpBind = await fetch(`${base}/mcp/commerce`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'commerce_bind_ip_avatar',
          arguments: { projectId, assetId: createdIp.asset.id, applyAbRoll: true },
        },
      }),
    }).then((r) => r.json());
    assert.equal(mcpBind.result.isError, undefined);
    assert.equal(mcpBind.result.structuredContent.ipAvatar.name, '老陈主理人');
    assert.ok(mcpBind.result.structuredContent.project.lockFrame?.id);

    const genRes = await fetch(`${base}/api/projects/${projectId}/generate-video`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tier: 'flagship_h3', productionMode: 'single' }),
    }).then((r) => r.json());
    assert.ok(genRes.job?.id);

    for (let i = 0; i < 40; i += 1) {
      if (calls.submitVideo.length > 0) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(calls.submitVideo.length, 1);
    assert.equal(calls.synthesizeSpeech.length, 0, 'flagship_h3 nativeAudio must skip duplicate TTS');
    assert.match(calls.submitVideo[0].prompt, /@图片1 是出镜数字人IP本人定妆形象/);
    assert.equal(calls.submitVideo[0].input_image, undefined, 'collection mode must not send input_image');
    assert.ok(calls.submitVideo[0].reference_images?.length >= 1);
    assert.ok(calls.submitVideo[0].reference_audios?.length === 1);

    // 回归：compileVideoPrompt 显式 hasIpAvatar: false 与 useFirstLast: true 不得输出悬空 @图片1 / @音频1
    const { compileVideoPrompt } = await import('../miniapp/node/creative-engine.mjs');
    const projWithIp = {
      productName: '防晒冰丝开衫',
      ipAvatar: { name: '老陈', avatarMedia: { id: 'm_avatar' } },
      shots: [{ order: 1, seconds: 5, visualCn: '出镜口播', voiceover: '大家好' }],
    };
    const noIpPrompt = compileVideoPrompt({ project: projWithIp, tierId: 'flagship_h3', refCount: 1, hasIpAvatar: false, hasVoiceSample: false });
    assert.doesNotMatch(noIpPrompt, /@图片1 是出镜数字人IP/);
    const flPrompt = compileVideoPrompt({ project: projWithIp, tierId: 'flagship_h3', refCount: 1, useFirstLast: true, hasIpAvatar: true, hasVoiceSample: true });
    assert.doesNotMatch(flPrompt, /@图片1|@音频1/);

    // 回归：空 sourceMediaIds / 非法类型调用 generateIpAvatar 必须返回 400
    const badGenRes = await fetch(`${base}/api/ip-avatars/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourceMediaIds: [] }),
    });
    assert.equal(badGenRes.status, 400);

    // 回归：bind-ip-avatar 传入 product 资产必须返回 400
    const prodAssetRes = await fetch(`${base}/api/assets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'product', name: '普通商品资产', productName: '冰丝开衫' }),
    }).then((r) => r.json());
    const badBindRes = await fetch(`${base}/api/projects/${projectId}/bind-ip-avatar`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assetId: prodAssetRes.asset.id }),
    });
    assert.equal(badBindRes.status, 400);

    // 回归：旧版 model 资产（仅 lockFrame 无数字人字段）不应被误升级为 ipAvatar
    const legacyModelAsset = await fetch(`${base}/api/assets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'model', name: '旧版人设', lockFrame: upPhoto.media, appearanceNotes: '日常穿搭' }),
    }).then((r) => r.json());
    const proj2Res = await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sceneId: 'ip', productName: '防晒冰丝开衫' }),
    }).then((r) => r.json());
    const applyLegacy = await fetch(`${base}/api/projects/${proj2Res.project.id}/apply-asset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assetId: legacyModelAsset.asset.id }),
    }).then((r) => r.json());
    assert.equal(applyLegacy.project.ipAvatar ?? null, null);
    assert.equal(applyLegacy.project.lockFrame?.id, legacyModelAsset.asset.payload.lockFrame.id);
  } finally {
    await app.dispose();
    await new Promise((r) => mediaSrv.close(r));
    await rm(dataDir, { recursive: true, force: true });
  }
});
