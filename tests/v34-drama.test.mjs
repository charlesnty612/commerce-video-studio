import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  DRAMA_TEMPLATES,
  DRAMA_VOICE_PRESETS,
  buildDramaProjectDraft,
  compactDialogueForDuration,
  evaluateDialoguePacing,
  evaluateImplantRhythm,
  listDramaTemplates,
} from '../miniapp/node/drama/templates.mjs';
import {
  buildCharacterPortraitPrompt,
  buildSceneAnchorPrompt,
  buildSegmentVideoPrompt,
  selectSegmentH3Strategy,
} from '../miniapp/node/drama/cast-bible.mjs';
import { createDramaEngine } from '../miniapp/node/drama/engine.mjs';
import { SFX_PRESETS, generateSfxWavBuffer } from '../miniapp/node/audio-fx.mjs';
import { generateDramaAssDocument } from '../miniapp/node/post-production.mjs';
import { createFfmpeg } from '../miniapp/node/ffmpeg.mjs';
import { createStore } from '../miniapp/node/store.mjs';
import { createMediaStore } from '../miniapp/node/media-store.mjs';
import { MCP_TOOLS, handleMcpRequest } from '../miniapp/node/mcp.mjs';
import { createAssetHandlers } from '../miniapp/node/pipeline/assets.mjs';

test('v3.4 drama templates: 5 beginner templates, 8+12+10s plan, pacing traffic light & 1-click trim', () => {
  const list = listDramaTemplates();
  assert.equal(list.length, 5);
  assert.equal(DRAMA_TEMPLATES.length, 5);
  assert.ok(DRAMA_VOICE_PRESETS.length >= 6);

  const draft = buildDramaProjectDraft({
    templateId: 'bestie_twist',
    productName: '小分子胶原素颜霜',
    sellingPoint: '一抹提亮不假白',
    priceHook: '今天拍一发二',
    episodeNumber: 2,
    totalEpisodes: 3,
  });

  assert.equal(draft.dramaConfig.totalDuration, 30);
  assert.deepEqual(draft.dramaConfig.segmentPlan, [8, 12, 10]);
  assert.equal(draft.dramaConfig.cast.length, 2);
  assert.equal(draft.dramaConfig.segments.length, 3);
  assert.equal(draft.dramaConfig.segments[0].productVisible, false);
  assert.equal(draft.dramaConfig.segments[1].productVisible, true);
  assert.equal(draft.dramaConfig.implantRhythm.ok, true);
  assert.equal(draft.dramaConfig.implantRhythm.firstRevealSec, 8);

  // 超长台词红灯检测与一键精简
  const longLines = [
    { speakerId: 'cast_lead', text: '这段台词故意写得非常非常长，长到在八秒钟里面按照正常语速根本完全念不完，系统应该立刻亮红灯并且支持小白一键精简成自然短句！' },
  ];
  const before = evaluateDialoguePacing(longLines, 8);
  assert.equal(before.status, 'red');
  assert.ok(before.overBySec > 1);

  const compacted = compactDialogueForDuration(longLines, 8);
  const after = evaluateDialoguePacing(compacted, 8);
  assert.notEqual(after.status, 'red');
  assert.ok(after.totalChars <= after.maxChars);

  // 植入节奏校验：第 1 段硬露货应提示告警
  const badRhythm = evaluateImplantRhythm([
    { durationSec: 8, productVisible: true },
    { durationSec: 12, productVisible: true },
  ]);
  assert.equal(badRhythm.ok, false);
  assert.ok(badRhythm.issues.length >= 1);
});

test('v3.4 H3 segment consistency router: opening_collection, cut_collection & chain_last_frame', () => {
  const draft = buildDramaProjectDraft({ templateId: 'workplace_slap', productName: '静音筋膜枪' });
  const cfg = draft.dramaConfig;
  cfg.cast[0].avatarUrl = 'https://cdn.example/lead.png';
  cfg.cast[1].avatarUrl = 'https://cdn.example/rival.png';
  cfg.scene.anchorUrl = 'https://cdn.example/office.png';

  assert.ok(buildCharacterPortraitPrompt(cfg.cast[0], cfg.scene).includes('定妆照'));
  assert.ok(buildSceneAnchorPrompt(cfg.scene).includes('空镜'));
  assert.ok(buildSegmentVideoPrompt({ segment: cfg.segments[1], dramaConfig: cfg, productName: '静音筋膜枪' }).includes('道具自然入画'));

  // 第 1 段：多参考锚定（不露货，不含商品图）
  const r0 = selectSegmentH3Strategy({
    segmentIndex: 0,
    segment: cfg.segments[0],
    dramaConfig: cfg,
    productImageUrls: ['https://cdn.example/sku.png'],
  });
  assert.equal(r0.strategy, 'opening_collection');
  assert.equal(r0.h3Mode, 'collection');
  assert.equal(r0.referenceImageUrls.includes('https://cdn.example/sku.png'), false);
  assert.equal(r0.referenceImageUrls.length, 3);

  // 第 2 段：正反打切景别（含商品图 + 上段尾帧 + 上段视频光影锚点）
  const r1 = selectSegmentH3Strategy({
    segmentIndex: 1,
    segment: cfg.segments[1],
    dramaConfig: cfg,
    productImageUrls: ['https://cdn.example/sku.png'],
    prevLastFrameUrl: 'https://cdn.example/seg0_last.jpg',
    prevVideoUrl: 'https://cdn.example/seg0.mp4',
  });
  assert.equal(r1.strategy, 'cut_collection');
  assert.equal(r1.h3Mode, 'collection');
  assert.ok(r1.referenceImageUrls.includes('https://cdn.example/sku.png'));
  assert.ok(r1.referenceImageUrls.includes('https://cdn.example/seg0_last.jpg'));
  assert.deepEqual(r1.referenceVideos, ['https://cdn.example/seg0.mp4']);

  // 第 3 段：同场景连续动作 -> 链式尾帧接力（FL2VA 首帧）
  const r2 = selectSegmentH3Strategy({
    segmentIndex: 2,
    segment: cfg.segments[2],
    dramaConfig: cfg,
    prevLastFrameUrl: 'https://cdn.example/seg1_last.jpg',
  });
  assert.equal(r2.strategy, 'chain_last_frame');
  assert.equal(r2.h3Mode, 'firstFrame');
  assert.equal(r2.firstFrameUrl, 'https://cdn.example/seg1_last.jpg');
});

test('v3.4 drama emotional SFX WAV synthesis & speaker-colored ASS subtitles with episode badge', () => {
  assert.ok(SFX_PRESETS.some((s) => s.id === 'impact'));
  assert.ok(SFX_PRESETS.some((s) => s.id === 'record_scratch'));
  assert.ok(SFX_PRESETS.some((s) => s.id === 'heartbeat'));

  for (const preset of ['impact', 'record_scratch', 'heartbeat']) {
    const wav = generateSfxWavBuffer(preset);
    assert.ok(Buffer.isBuffer(wav));
    assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE');
    assert.ok(wav.length > 10000);
  }

  const draft = buildDramaProjectDraft({
    templateId: 'bestie_twist',
    productName: '冰感防晒喷雾',
    seriesTitle: '闺蜜的秘密',
    episodeNumber: 1,
    totalEpisodes: 3,
  });
  const ass = generateDramaAssDocument({
    segments: draft.dramaConfig.segments,
    cast: draft.dramaConfig.cast,
    seriesTitle: draft.dramaConfig.seriesTitle,
    episodeNumber: 1,
    totalEpisodes: 3,
  });
  assert.ok(ass.includes('Style: Lead,'));
  assert.ok(ass.includes('Style: Rival,'));
  assert.ok(ass.includes('Style: InnerOS,'));
  assert.ok(ass.includes('《闺蜜的秘密》 · 第1集/共3集'));
});

test('v3.4 ffmpeg extractCleanLastFrame & buildJCutAudioFilter', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-v34-ff-'));
  try {
    const ffmpeg = createFfmpeg({});
    const filter = ffmpeg.buildJCutAudioFilter({
      voiceTracks: [{ startSec: 0.2 }, { startSec: 8.0 }],
      jCutLeadSec: 0.3,
    });
    assert.ok(filter.includes('adelay='));
    assert.ok(filter.includes('amix=inputs=2'));
    assert.ok(filter.includes('loudnorm='));

    const clipPath = join(dir, 'sample.mp4');
    const outFrame = join(dir, 'last.jpg');
    execFileSync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=0x223344:s=360x640:r=24:d=1.2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clipPath,
    ], { stdio: 'ignore' });

    const ok = await ffmpeg.extractCleanLastFrame(clipPath, outFrame);
    assert.equal(ok, true);
    const st = await stat(outFrame);
    assert.ok(st.size > 500);
    ffmpeg.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('v3.4 drama engine E2E: create, anchors, H3 segment chaining, hook remix & 36 MCP tools', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-v34-e2e-'));
  try {
    const store = await createStore(dir);
    const mediaStore = await createMediaStore(dir);
    const fakeClipPath = join(dir, 'fake_seg.mp4');
    execFileSync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=0x1e293b:s=360x640:r=24:d=1.0',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', fakeClipPath,
    ], { stdio: 'ignore' });

    const submittedCalls = [];
    const fakeMatrix = {
      async generateImage({ projectId }) {
        const saved = await mediaStore.saveBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), {
          filename: 'anchor.png',
          kind: 'image',
          mimeType: 'image/png',
          projectId,
        });
        return { media: { ...saved, remoteUrl: `https://cdn.test/${saved.id}.png` } };
      },
      async submitVideo(args) {
        submittedCalls.push(args);
        const saved = await mediaStore.saveBuffer(await readFile(fakeClipPath), {
          filename: `seg-${submittedCalls.length}.mp4`,
          kind: 'video',
          mimeType: 'video/mp4',
          projectId: args.projectId,
        });
        return { media: saved };
      },
    };

    const ffmpeg = createFfmpeg({});
    const dramaEngine = createDramaEngine({
      store,
      mediaStore,
      matrixClient: fakeMatrix,
      ffmpeg,
      providerUploader: { ensurePublicUrl: async (rec) => `https://cdn.test/${rec.id}` },
    });

    const proj = await dramaEngine.createDramaProject({
      templateId: 'inlaw_comeback',
      productName: '免手洗蒸汽拖把',
      sellingPoint: '高温除菌一拖即干',
    });
    assert.equal(proj.sceneId, 'drama');
    assert.equal(proj.dramaConfig.cast.length, 2);

    const anchorRes = await dramaEngine.generateDramaAnchors(proj.id, { target: 'all' });
    assert.equal(anchorRes.generated.length, 3); // 1 scene + 2 cast

    // 生成第 1 段（collection）、第 2 段（cut_collection 含上段尾帧+视频）、第 3 段（chain_last_frame FL2VA）
    const s0 = await dramaEngine.generateDramaSegment(proj.id, 0);
    assert.equal(s0.routing.strategy, 'opening_collection');
    const s1 = await dramaEngine.generateDramaSegment(proj.id, 1);
    assert.equal(s1.routing.strategy, 'cut_collection');
    assert.equal(s1.routing.referenceVideos.length, 1);
    const s2 = await dramaEngine.generateDramaSegment(proj.id, 2);
    assert.equal(s2.routing.strategy, 'chain_last_frame');
    assert.ok(s2.routing.firstFrameUrl.includes('https://cdn.test/'));

    // 一键换 3 个开头测爆款：后 2 段直接复用已生成素材
    const remix = await dramaEngine.remixDramaHooks(proj.id);
    assert.equal(remix.variants.length, 3);
    assert.equal(remix.variants[0].reusedSegments, 2);

    // MCP 工具表总数应为 36，并验证新工具 JSON-RPC 调用
    assert.equal(MCP_TOOLS.length, 36);
    const fakeRes = {
      statusCode: 0,
      headers: {},
      body: '',
      writeHead(code, h) { this.statusCode = code; this.headers = h; },
      end(data) { this.body = data; },
    };
    await handleMcpRequest(
      { method: 'POST', headers: {} },
      fakeRes,
      {
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: {
          name: 'commerce_create_drama_project',
          arguments: { templateId: 'mom_rescue', productName: '恒温调奶器' },
        },
      },
      { context: {}, store, pipeline: { dramaEngine }, batchManager: null, scheduler: null },
    );
    const parsed = JSON.parse(fakeRes.body);
    const payload = JSON.parse(parsed.result.content[0].text);
    assert.equal(payload.ok, true);
    assert.equal(payload.project.productName, '恒温调奶器');

    ffmpeg.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('v3.4 self-audit regressions: MiniMax-H3 model, direct media unwrap, upload(), real FFmpeg assemble, HTTP status & GC protection', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-v34-reg-'));
  try {
    const store = await createStore(dir);
    const mediaStore = await createMediaStore(dir);
    const fakeClipPath = join(dir, 'clip.mp4');
    execFileSync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=0x1e293b:s=360x640:r=24:d=1.0',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', fakeClipPath,
    ], { stdio: 'ignore' });

    const submitted = [];
    const realLikeMatrix = {
      // 模拟真实 matrix-client.mjs：直接返回保存后的 media 对象而非 { media }
      async generateImage({ projectId }) {
        const saved = await mediaStore.saveBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), {
          filename: 'direct-anchor.png',
          kind: 'image',
          mimeType: 'image/png',
          projectId,
        });
        return { ...saved, providerUrl: `https://cdn.real/${saved.id}.png` };
      },
      async submitVideo(args) {
        submitted.push(args);
        const saved = await mediaStore.saveBuffer(await readFile(fakeClipPath), {
          filename: `seg-${submitted.length}.mp4`,
          kind: 'video',
          mimeType: 'video/mp4',
          projectId: args.projectId,
        });
        return { taskId: `task_${submitted.length}`, model: args.model, media: saved };
      },
    };

    const uploadCalls = [];
    const ffmpeg = createFfmpeg({});
    const dramaEngine = createDramaEngine({
      store,
      mediaStore,
      matrixClient: realLikeMatrix,
      ffmpeg,
      providerUploader: {
        async upload(filePath) {
          uploadCalls.push(filePath);
          return { url: `https://cdn.real/up/${uploadCalls.length}` };
        },
      },
    });

    // 1. 404 / 400 错误应携带 server.mjs 识别的 err.status 与 err.code
    await assert.rejects(
      () => dramaEngine.generateDramaSegment('prj_missing', 0),
      (err) => err.status === 404 && err.code === 'NOT_FOUND',
    );

    const proj = await dramaEngine.createDramaProject({
      templateId: 'bestie_twist',
      productName: '胶原素颜霜',
    });
    await assert.rejects(
      () => dramaEngine.generateDramaSegment(proj.id, 99),
      (err) => err.status === 400 && err.code === 'INVALID_ARGUMENTS',
    );

    // 2. 定妆照生成（直出 media）+ 分段拍摄（必须显式传 MiniMax-H3 且通过 upload() 上传尾帧）
    const anchors = await dramaEngine.generateDramaAnchors(proj.id, { target: 'all' });
    assert.equal(anchors.generated.length, 3);

    await dramaEngine.generateDramaSegment(proj.id, 0);
    await dramaEngine.generateDramaSegment(proj.id, 1);
    assert.equal(submitted[0].model, 'MiniMax-H3');
    assert.equal(submitted[1].model, 'MiniMax-H3');
    assert.ok(uploadCalls.length >= 1, '应调用真实 providerUploader.upload(filePath)');

    // 3. 真实 FFmpeg assembleDramaFinal 端到端合成（clipPaths / assPath / sfx 契约一致）
    const assembled = await dramaEngine.assembleDramaFinal(proj.id);
    assert.equal(assembled.project.status, 'done');
    assert.ok(assembled.project.outputVideo?.id, '应输出真实合成后的短剧 MP4');
    const outMeta = await mediaStore.getMeta(assembled.project.outputVideo.id);
    const outStat = await stat(outMeta.filePath);
    assert.ok(outStat.size > 1000);

    // 4. 媒体回收保护必须覆盖短剧场景锚点、演员定妆照、分段视频与尾帧
    const assetHandlers = createAssetHandlers({
      store,
      mediaStore,
      loadScenes: async () => [],
      updateScript: async () => {},
      emit: () => {},
    });
    const protectedIds = await assetHandlers.collectProtectedMediaIds();
    const latest = await store.getProject(proj.id);
    assert.ok(protectedIds.has(latest.dramaConfig.scene.anchorMediaId));
    assert.ok(protectedIds.has(latest.dramaConfig.cast[0].avatarMediaId));
    assert.ok(protectedIds.has(latest.dramaConfig.segments[0].videoMedia.id));
    assert.ok(protectedIds.has(latest.dramaConfig.segments[0].lastFrameMedia.id));

    ffmpeg.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
