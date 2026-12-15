import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  IP_AVATAR_POSES,
  buildIpAvatarPrompt,
  normalizeIpAvatar,
  selectIpPoseForShot,
} from '../miniapp/node/ip-avatar.mjs';
import { start } from '../miniapp/node/server.mjs';

const PLUGIN_ROOT = path.resolve('.');
const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0ioAAAAASUVORK5CYII=',
  'base64',
);

test('v2.8 IP_AVATAR_POSES、side_interact 提示词与多机位防站桩调度', () => {
  assert.equal(IP_AVATAR_POSES.length, 3);
  assert.deepEqual(IP_AVATAR_POSES.map((p) => p.id), ['talking_head', 'holding_product', 'side_interact']);

  const sidePrompt = buildIpAvatarPrompt({
    styleId: 'pro_educator',
    pose: 'side_interact',
    personaNotes: '硬核测评博主',
  });
  assert.ok(sidePrompt.includes('微侧 30 度互动中景构图'));
  assert.ok(sidePrompt.includes('硬核测评博主'));

  const ip = normalizeIpAvatar({
    name: '老陈主理人',
    posePack: {
      talking_head: { id: 'm_talk', url: '/api/media/m_talk' },
      holding_product: { id: 'm_hold', url: '/api/media/m_hold' },
      side_interact: { id: 'm_side', url: '/api/media/m_side' },
    },
  });
  assert.equal(ip.avatarMedia.id, 'm_talk');
  assert.equal(ip.secondaryPoseMedia.id, 'm_hold');
  assert.equal(Object.keys(ip.posePack).length, 3);

  const s0 = selectIpPoseForShot(ip, { role: '钩子', visualCn: '开场口播' }, 0, 3);
  const s1 = selectIpPoseForShot(ip, { role: '中段', visualCn: '成分拆解讲解' }, 1, 3);
  const s2 = selectIpPoseForShot(ip, { role: '收尾', visualCn: '促单引导' }, 2, 3);
  assert.equal(s0.poseId, 'talking_head');
  assert.equal(s0.media.id, 'm_talk');
  assert.equal(s1.poseId, 'side_interact');
  assert.equal(s1.media.id, 'm_side');
  assert.equal(s2.poseId, 'holding_product');
  assert.equal(s2.media.id, 'm_hold');
});

test('v2.8 3 机位定妆包生成、媒体保护、PUT /api/assets/:id、MCP #27、多镜机位调度与批量自动绑定 IP/品牌', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cvs-v28-'));
  const cdnServer = createServer((req, res) => {
    if (req.method === 'POST') {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
        res.end('{"ok":true}');
      });
      return;
    }
    res.writeHead(200, { 'content-type': 'image/png', connection: 'close' });
    res.end(ONE_PIXEL_PNG);
  });
  await new Promise((r) => cdnServer.listen(0, '127.0.0.1', r));
  const cdnBase = `http://127.0.0.1:${cdnServer.address().port}`;

  const submittedLog = [];
  let seq = 0;
  const mockTools = [
    { toolRef: 'ref_upload', name: 'matrix__upload_temp_url' },
    { toolRef: 'ref_img', name: 'matrix__generate_image' },
    { toolRef: 'ref_vid_sub', name: 'matrix__submit_video_generation' },
    { toolRef: 'ref_vid_qry', name: 'matrix__query_video_generation' },
    { toolRef: 'ref_tts', name: 'matrix__synthesize_speech' },
  ];

  try {
    const app = await start({
      pluginRoot: PLUGIN_ROOT,
      dataDir: dir,
      listen: { host: '127.0.0.1', port: 0 },
      logger: { info() {}, warn() {}, error() {} },
      env: {},
      connector: {
        async list() {
          return { tools: mockTools, partial: false };
        },
        async call(ref, args) {
          seq += 1;
          if (ref === 'ref_upload') {
            return {
              kind: 'connector',
              value: {
                code: 0,
                upload_host: `${cdnBase}/upload`,
                temp_url: `${cdnBase}/uploaded/${seq}_${args.filename || 'file.bin'}`,
                fields: { token: 'mock' },
              },
            };
          }
          if (ref === 'ref_img') {
            return {
              kind: 'connector',
              value: { code: 0, success_items: [{ url: `${cdnBase}/pose_${seq}.png` }] },
            };
          }
          if (ref === 'ref_vid_sub') {
            submittedLog.push(args);
            return { kind: 'connector', value: { code: 0, task_id: `task_v28_${seq}` } };
          }
          if (ref === 'ref_vid_qry') {
            return { kind: 'connector', value: { code: 0, status: 'processing' } };
          }
          if (ref === 'ref_tts') {
            return { kind: 'connector', value: { code: 0, success_items: [{ url: `${cdnBase}/tts.mp3` }] } };
          }
          return { kind: 'connector', value: { code: 0 } };
        },
      },
    });
    const base = `http://127.0.0.1:${app.port}`;

    try {
      // 1. Upload source photo & generate 3-pose pack
      const upRes = await fetch(`${base}/api/media/upload?filename=me.png&kind=image&projectId=ip_avatars`, {
        method: 'POST',
        body: ONE_PIXEL_PNG,
      }).then((r) => r.json());
      assert.ok(upRes.media?.id);

      const genRes = await fetch(`${base}/api/ip-avatars/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: '老陈主理人',
          styleId: 'studio_founder',
          sourceMediaIds: [upRes.media.id],
          generatePosePack: true,
          saveAsAsset: true,
        }),
      }).then((r) => r.json());

      assert.equal(genRes.ok, true);
      assert.equal(genRes.generatePosePack, true);
      assert.equal(genRes.candidates.length, 3);
      assert.ok(genRes.posePack?.talking_head?.id);
      assert.ok(genRes.posePack?.holding_product?.id);
      assert.ok(genRes.posePack?.side_interact?.id);
      assert.ok(genRes.asset?.id);
      assert.equal(genRes.asset.payload.avatarMedia?.id, genRes.asset.payload.posePack?.talking_head?.id);

      // Verify storage prune with minAgeMs: 0 deletes unreferenced orphan while protecting posePack media IDs
      const orphanRes = await fetch(`${base}/api/media/upload?filename=orphan-check.png&kind=image`, {
        method: 'POST',
        body: ONE_PIXEL_PNG,
      }).then((r) => r.json());
      assert.ok(orphanRes.media?.id);

      const pruneRes = await fetch(`${base}/api/storage/prune`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ minAgeMs: 0 }),
      }).then((r) => r.json());
      assert.ok(pruneRes.removedFiles >= 1, 'Expected unreferenced orphan file to be pruned');
      for (const poseMedia of Object.values(genRes.asset.payload.posePack)) {
        const checkMedia = await fetch(`${base}/api/media/${poseMedia.id}`);
        assert.equal(checkMedia.status, 200, `posePack media ${poseMedia.id} must remain protected after prune`);
      }

      // PUT /api/assets/:id 404 on missing & 400 on invalid media ID
      const missingPut = await fetch(`${base}/api/assets/asset_does_not_exist`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'test' }),
      });
      assert.equal(missingPut.status, 404);
      const badMediaPut = await fetch(`${base}/api/assets/${genRes.asset.id}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ avatarMedia: { id: 'nonexistent_media_id' } }),
      });
      assert.equal(badMediaPut.status, 400);

      // 2. PUT /api/assets/:id updates IP name & catchphrases
      const putRes = await fetch(`${base}/api/assets/${genRes.asset.id}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: '老陈严选主理人',
          personaNotes: '真诚硬核测评',
          catchphrases: ['听老陈一句劝', '真材实料不吹牛'],
        }),
      }).then((r) => r.json());
      assert.equal(putRes.asset.name, '老陈严选主理人');
      assert.deepEqual(putRes.asset.payload.catchphrases, ['听老陈一句劝', '真材实料不吹牛']);

      // 3. MCP tool #27 commerce_update_ip_avatar
      const mcpRes = await fetch(`${base}/mcp/commerce`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 28,
          method: 'tools/call',
          params: {
            name: 'commerce_update_ip_avatar',
            arguments: {
              assetId: genRes.asset.id,
              name: '老陈严选 Pro',
              catchphrases: ['买前先看老陈测'],
            },
          },
        }),
      }).then((r) => r.json());
      const mcpPayload = JSON.parse(mcpRes.result.content[0].text);
      assert.equal(mcpPayload.asset.name, '老陈严选 Pro');
      assert.deepEqual(mcpPayload.asset.payload.catchphrases, ['买前先看老陈测']);

      // 4. Multi-shot video generation uses distinct poses from posePack
      const projRes = await fetch(`${base}/api/projects`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sceneId: 'talking_head',
          productName: '冰丝防晒衣',
          sellingPoints: ['UPF50+', '冰感透气'],
          productionMode: 'multi_shot',
        }),
      }).then((r) => r.json());
      const projId = projRes.project.id;

      await fetch(`${base}/api/projects/${projId}/bind-ip-avatar`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ assetId: genRes.asset.id, applyAbRoll: true }),
      }).then((r) => r.json());

      await fetch(`${base}/api/projects/${projId}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          shots: [
            { id: 'shot_1', order: 1, role: '钩子', seconds: 4, visualCn: '开场口播', voiceover: '今天实测' },
            { id: 'shot_2', order: 2, role: '拆解', seconds: 4, visualCn: '面料讲解', voiceover: '冰感透气' },
            { id: 'shot_3', order: 3, role: '促单', seconds: 4, visualCn: '手持同框促单', voiceover: '点击小黄车' },
          ],
        }),
      }).then((r) => r.json());

      submittedLog.length = 0;
      const jobRes = await fetch(`${base}/api/projects/${projId}/generate-video`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tier: 'token_plan', productionMode: 'multi_shot' }),
      }).then((r) => r.json());
      assert.ok(jobRes.job?.id);

      for (let t = 0; t < 80 && submittedLog.length < 3; t += 1) {
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(submittedLog.length, 3);
      const firstFrames = submittedLog.map((s) => s.input_image?.url || s.reference_images?.[0]?.url || '');
      assert.equal(new Set(firstFrames).size, 3, `Expected 3 distinct pose frames, got ${JSON.stringify(firstFrames)}`);

      // 5. Batch CSV import auto-binding IP + Brand assets
      const brandRes = await fetch(`${base}/api/assets`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'brand',
          name: '老陈严选品牌规范',
          targetPlatform: 'xiaohongshu',
          hashtags: ['#老陈严选', '#好物实测'],
        }),
      }).then((r) => r.json());

      const badBatchRes = await fetch(`${base}/api/batches/import-csv`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          csvText: '商品名,卖点\n测试品,卖点A',
          ipAvatarAssetId: brandRes.asset.id,
          autoGenerate: false,
        }),
      });
      assert.equal(badBatchRes.status, 400);

      const csvRes = await fetch(`${base}/api/batches/import-csv`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          csvText: '商品名,卖点,受众\n冰丝防晒衣,UPF50+、透气,通勤女生\n燕麦蛋白奶昔,0蔗糖、高饱腹,健身人群',
          sceneId: 'talking_head',
          ipAvatarAssetId: genRes.asset.id,
          brandAssetId: brandRes.asset.id,
          autoGenerate: false,
        }),
      }).then((r) => r.json());
      assert.ok(csvRes.batch?.id);
      assert.equal(csvRes.batch.ipAvatarAssetId, genRes.asset.id);
      assert.equal(csvRes.batch.brandAssetId, brandRes.asset.id);

      let finishedBatch = null;
      let lastBatch = null;
      for (let t = 0; t < 200; t += 1) {
        const curRes = await fetch(`${base}/api/batches/${csvRes.batch.id}`).then((r) => r.json());
        lastBatch = curRes.batch;
        if (curRes.batch?.status === 'completed') {
          finishedBatch = curRes.batch;
          break;
        }
        if (curRes.batch?.status === 'failed') break;
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.ok(finishedBatch, `batch should complete (last=${JSON.stringify(lastBatch)})`);
      assert.equal(finishedBatch.items.length, 2);
      for (const item of finishedBatch.items) {
        assert.ok(item.projectId);
        const child = await fetch(`${base}/api/projects/${item.projectId}`).then((r) => r.json());
        assert.equal(child.project.ipAvatar?.assetId, genRes.asset.id);
        assert.equal(child.project.targetPlatform, 'xiaohongshu');
      }

      // 6. MCP commerce_update_ip_avatar rejects non-model (brand) asset
      const badMcpRes = await fetch(`${base}/mcp/commerce`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 29,
          method: 'tools/call',
          params: {
            name: 'commerce_update_ip_avatar',
            arguments: { assetId: brandRes.asset.id, name: '不应成功' },
          },
        }),
      }).then((r) => r.json());
      assert.ok(badMcpRes.error || badMcpRes.result?.isError, 'MCP commerce_update_ip_avatar must reject brand asset');

      // 7. Multi-shot flagship_h3 + IP sends collection reference_images
      submittedLog.length = 0;
      const h3ProjRes = await fetch(`${base}/api/projects`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sceneId: 'talking_head',
          productName: '冰感防晒袖套',
          productionMode: 'multi_shot',
          duration: 15,
          tier: 'flagship_h3',
        }),
      }).then((r) => r.json());
      await fetch(`${base}/api/projects/${h3ProjRes.project.id}/bind-ip-avatar`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ assetId: genRes.asset.id, applyAbRoll: true }),
      });
      await fetch(`${base}/api/projects/${h3ProjRes.project.id}/generate-video`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tier: 'flagship_h3', productionMode: 'multi_shot' }),
      });
      for (let t = 0; t < 80 && submittedLog.length < 3; t += 1) {
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(submittedLog.length, 3);
      for (const reqBody of submittedLog) {
        assert.ok(Array.isArray(reqBody.reference_images) && reqBody.reference_images.length >= 1, 'flagship_h3 multi-shot IP should send collection reference_images');
      }
    } finally {
      await app.dispose();
    }
  } finally {
    cdnServer.closeAllConnections?.();
    await new Promise((r) => cdnServer.close(r));
    // 后台任务可能在清理期间才落盘（高负载下时序会变），目录被重新写入时短暂重试再删除。
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rm(dir, { recursive: true, force: true });
        break;
      } catch (err) {
        if (!['ENOTEMPTY', 'EPERM', 'EBUSY'].includes(err?.code) || attempt >= 5) throw err;
        await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
      }
    }
  }
});
