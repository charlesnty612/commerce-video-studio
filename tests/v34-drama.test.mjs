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
  normalizeDramaConfig,
  selectSegmentH3Strategy,
} from '../miniapp/node/drama/cast-bible.mjs';
import { handleV34DramaRoutes } from '../miniapp/node/routes/v34-drama.mjs';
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

    // 真实契约 mock：generateImage 直出本地 media（url=/api/media/<id>），
    // submitVideo 只返回 { taskId, model }，queryVideo 先 pending 后 done
    const submittedCalls = [];
    const queryCalls = [];
    const pendingTasks = new Map();
    const fakeMatrix = {
      async generateImage({ projectId }) {
        return mediaStore.saveBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), {
          filename: 'anchor.png',
          kind: 'image',
          mimeType: 'image/png',
          projectId,
        });
      },
      async submitVideo(args) {
        submittedCalls.push(args);
        const saved = await mediaStore.saveBuffer(await readFile(fakeClipPath), {
          filename: `seg-${submittedCalls.length}.mp4`,
          kind: 'video',
          mimeType: 'video/mp4',
          projectId: args.projectId,
        });
        const taskId = `task_${submittedCalls.length}`;
        pendingTasks.set(taskId, { media: saved, polls: 0 });
        return { taskId, model: args.model };
      },
      async queryVideo({ taskId, model }) {
        queryCalls.push({ taskId, model });
        const task = pendingTasks.get(taskId);
        task.polls += 1;
        if (task.polls < 2) return { state: 'pending', providerStatus: 'processing' };
        return { state: 'done', media: task.media, providerUrl: `https://cdn.test/${taskId}.mp4` };
      },
    };

    const uploadCalls = [];
    const ffmpeg = createFfmpeg({});
    const dramaEngine = createDramaEngine({
      store,
      mediaStore,
      matrixClient: fakeMatrix,
      ffmpeg,
      providerUploader: {
        async upload(filePath) {
          uploadCalls.push(filePath);
          return { url: `https://cdn.test/up/${uploadCalls.length}` };
        },
      },
      pollIntervalMs: 1,
      pollTimeoutMs: 5000,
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
    // 锚点存的是经 uploader 转的公网 URL，不是本地 /api/media/ 路径
    assert.match(anchorRes.project.dramaConfig.scene.anchorUrl, /^https:\/\/cdn\.test\//);
    for (const member of anchorRes.project.dramaConfig.cast) {
      assert.match(member.avatarUrl, /^https:\/\/cdn\.test\//);
    }

    // 生成第 1 段（collection）、第 2 段（cut_collection 含上段尾帧+视频）、第 3 段（chain_last_frame FL2VA）
    const s0 = await dramaEngine.generateDramaSegment(proj.id, 0);
    assert.equal(s0.routing.strategy, 'opening_collection');
    const s1 = await dramaEngine.generateDramaSegment(proj.id, 1);
    assert.equal(s1.routing.strategy, 'cut_collection');
    assert.equal(s1.routing.referenceVideos.length, 1);
    const s2 = await dramaEngine.generateDramaSegment(proj.id, 2);
    assert.equal(s2.routing.strategy, 'chain_last_frame');
    assert.ok(s2.routing.firstFrameUrl.includes('https://cdn.test/'));

    // 真正提交给 submitVideo 的参数：全部公网 URL、无本地路径，且轮询到 done
    assert.equal(submittedCalls.length, 3);
    assert.equal(submittedCalls[0].model, 'MiniMax-H3');
    assert.equal(submittedCalls[0].mode, 'collection');
    assert.equal(submittedCalls[0].referenceImageUrls.length, 3); // 2 定妆 + 1 场景
    assert.ok(submittedCalls[0].referenceImageUrls.every((u) => u.startsWith('https://cdn.test/')));
    assert.ok(submittedCalls[1].referenceImageUrls.every((u) => u.startsWith('https://')));
    assert.equal(submittedCalls[1].referenceVideos.length, 1);
    assert.match(submittedCalls[1].referenceVideos[0], /^https:\/\//);
    assert.equal(submittedCalls[2].mode, 'firstFrame');
    assert.match(submittedCalls[2].firstFrameUrl, /^https:\/\/cdn\.test\//);
    for (const call of submittedCalls) {
      const allUrls = [call.firstFrameUrl, call.lastFrameUrl, ...(call.referenceImageUrls || []), ...(call.referenceVideos || [])];
      assert.ok(allUrls.every((u) => !u || !u.includes('/api/media/')), '不得把本地路径喂给云端');
    }
    assert.ok(queryCalls.length >= 6, '每段应至少轮询 pending + done 两次');
    const afterSegs = await store.getProject(proj.id);
    assert.equal(afterSegs.dramaConfig.segments[0].taskId, 'task_1');
    assert.equal(afterSegs.dramaConfig.segments[0].status, 'done');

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
    const pendingTasks = new Map();
    const realLikeMatrix = {
      // 真实契约：generateImage 直出本地 media；submitVideo 只回 taskId，queryVideo 轮询
      async generateImage({ projectId }) {
        return mediaStore.saveBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), {
          filename: 'direct-anchor.png',
          kind: 'image',
          mimeType: 'image/png',
          projectId,
        });
      },
      async submitVideo(args) {
        submitted.push(args);
        const saved = await mediaStore.saveBuffer(await readFile(fakeClipPath), {
          filename: `seg-${submitted.length}.mp4`,
          kind: 'video',
          mimeType: 'video/mp4',
          projectId: args.projectId,
        });
        const taskId = `task_${submitted.length}`;
        pendingTasks.set(taskId, saved);
        return { taskId, model: args.model };
      },
      async queryVideo({ taskId }) {
        return { state: 'done', media: pendingTasks.get(taskId) };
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
      pollIntervalMs: 1,
      pollTimeoutMs: 5000,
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

    // 3. 缺段 assemble 必须拒绝并列出缺哪段，不报 done
    await assert.rejects(
      () => dramaEngine.assembleDramaFinal(proj.id),
      (err) => err.status === 400 && err.message.includes('第 3 段'),
    );
    await dramaEngine.generateDramaSegment(proj.id, 2);

    // 4. 真实 FFmpeg assembleDramaFinal 端到端合成（clipPaths / assPath / sfx 契约一致）
    const assembled = await dramaEngine.assembleDramaFinal(proj.id);
    assert.equal(assembled.project.status, 'done');
    assert.ok(assembled.project.outputVideo?.id, '应输出真实合成后的短剧 MP4');
    const outMeta = await mediaStore.getMeta(assembled.project.outputVideo.id);
    const outStat = await stat(outMeta.filePath);
    assert.ok(outStat.size > 1000);

    // 5. 媒体回收保护必须覆盖短剧场景锚点、演员定妆照、分段视频与尾帧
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

test('v3.4 review regressions: polling failure states, guards, non-drama rejection, taskId retention', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-v34-guard-'));
  try {
    const store = await createStore(dir);
    const mediaStore = await createMediaStore(dir);
    const fakeClipPath = join(dir, 'clip.mp4');
    execFileSync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=0x1e293b:s=360x640:r=24:d=1.0',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', fakeClipPath,
    ], { stdio: 'ignore' });

    // normalize 保留任务标识，jCutLeadSec NaN 钳制
    const normalized = normalizeDramaConfig({
      jCutLeadSec: 'abc',
      segments: [{ taskId: 't1', model: 'MiniMax-H3', compiledPrompt: 'p', h3Routing: { strategy: 'x' } }],
    });
    assert.equal(normalized.jCutLeadSec, 0.3);
    assert.equal(normalizeDramaConfig({ jCutLeadSec: 5 }).jCutLeadSec, 0.8);
    assert.equal(normalized.segments[0].taskId, 't1');
    assert.equal(normalized.segments[0].model, 'MiniMax-H3');
    assert.equal(normalized.segments[0].compiledPrompt, 'p');
    assert.equal(normalized.segments[0].h3Routing.strategy, 'x');

    let submitImpl = null;
    let queryImpl = null;
    const matrix = {
      async generateImage({ projectId }) {
        return mediaStore.saveBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47]), {
          filename: 'a.png', kind: 'image', mimeType: 'image/png', projectId,
        });
      },
      async submitVideo(args) {
        if (submitImpl) return submitImpl(args);
        const saved = await mediaStore.saveBuffer(await readFile(fakeClipPath), {
          filename: 'seg.mp4', kind: 'video', mimeType: 'video/mp4', projectId: args.projectId,
        });
        matrix._lastMedia = saved;
        return { taskId: 'task_ok', model: args.model };
      },
      async queryVideo(args) {
        if (queryImpl) return queryImpl(args);
        return { state: 'done', media: matrix._lastMedia };
      },
    };
    let uploadSeq = 0;
    const engine = createDramaEngine({
      store,
      mediaStore,
      matrixClient: matrix,
      ffmpeg: createFfmpeg({}),
      providerUploader: { upload: async () => ({ url: `https://cdn.test/up/${++uploadSeq}` }) },
      pollIntervalMs: 1,
      pollTimeoutMs: 5000,
    });

    const proj = await engine.createDramaProject({ productName: '测试商品' });

    // anchors 参数校验与 matrix 缺失不吞成成功
    await assert.rejects(() => engine.generateDramaAnchors(proj.id, { target: 'bogus' }), (e) => e.status === 400);
    await assert.rejects(() => engine.generateDramaAnchors(proj.id, { target: 'cast', castId: 'nope' }), (e) => e.status === 400);
    const noMatrixEngine = createDramaEngine({ store, mediaStore, matrixClient: {}, ffmpeg: null, providerUploader: null });
    await assert.rejects(() => noMatrixEngine.generateDramaAnchors(proj.id, { target: 'all' }), (e) => e.status === 503);

    await engine.generateDramaAnchors(proj.id, { target: 'all' });

    // 同段重复 generate / produce 并发被在途守卫拒绝（force 也不绕过）
    let releaseSubmit;
    submitImpl = () => new Promise((resolve) => { releaseSubmit = resolve; });
    const firstGen = engine.generateDramaSegment(proj.id, 0, { force: true });
    await new Promise((r) => setTimeout(r, 30));
    await assert.rejects(() => engine.generateDramaSegment(proj.id, 0, { force: true }), (e) => e.status === 409);
    await assert.rejects(() => engine.runFullDramaProduction(proj.id), (e) => e.status === 409);
    const savedSeg = await mediaStore.saveBuffer(await readFile(fakeClipPath), {
      filename: 'seg0.mp4', kind: 'video', mimeType: 'video/mp4', projectId: proj.id,
    });
    matrix._lastMedia = savedSeg;
    submitImpl = null;
    releaseSubmit({ taskId: 'task_seg0', model: 'MiniMax-H3' });
    const seg0 = await firstGen;
    assert.equal(seg0.segment.status, 'done');
    assert.equal(seg0.segment.taskId, 'task_seg0');

    // taskId 经 update 保留（改第 2 段台词不动第 1 段）
    const cur = await store.getProject(proj.id);
    const cfgCopy = JSON.parse(JSON.stringify(cur.dramaConfig));
    cfgCopy.segments[1].dialogue[0].text = '改过的台词';
    const updated = await engine.updateDramaProject(proj.id, { dramaConfig: cfgCopy });
    assert.equal(updated.dramaConfig.segments[0].taskId, 'task_seg0');
    assert.ok(updated.dramaConfig.segments[0].videoMedia?.id);

    // 改第 1 段台词使该段素材失效
    const cfgCopy2 = JSON.parse(JSON.stringify(updated.dramaConfig));
    cfgCopy2.segments[0].dialogue[0].text = '全新开头台词';
    const updated2 = await engine.updateDramaProject(proj.id, { dramaConfig: cfgCopy2 });
    assert.equal(updated2.dramaConfig.segments[0].videoMedia, null);
    assert.equal(updated2.dramaConfig.segments[0].status, 'pending');
    assert.equal(updated2.dramaConfig.segments[0].taskId, '');

    // avatarMediaId 被 update 改动时旧 avatarUrl 失效并重新解析公网 URL
    const newAvatar = await mediaStore.saveBuffer(Buffer.from([0x89, 0x50]), {
      filename: 'new-avatar.png', kind: 'image', mimeType: 'image/png', projectId: proj.id,
    });
    const cfgCopy3 = JSON.parse(JSON.stringify(updated2.dramaConfig));
    const oldAvatarUrl = cfgCopy3.cast[0].avatarUrl;
    cfgCopy3.cast[0].avatarMediaId = newAvatar.id;
    const updated3 = await engine.updateDramaProject(proj.id, { dramaConfig: cfgCopy3 });
    assert.match(updated3.dramaConfig.cast[0].avatarUrl, /^https:\/\/cdn\.test\/up\//);
    assert.notEqual(updated3.dramaConfig.cast[0].avatarUrl, oldAvatarUrl);

    // submit 抛错 -> 段状态 failed 不卡 running
    submitImpl = async () => { throw new Error('submit boom'); };
    await assert.rejects(() => engine.generateDramaSegment(proj.id, 0), /submit boom/);
    let latest = await store.getProject(proj.id);
    assert.equal(latest.dramaConfig.segments[0].status, 'failed');
    submitImpl = null;

    // query 抛错 -> failed 且 taskId 已落盘保留
    queryImpl = async () => { throw new Error('query boom'); };
    await assert.rejects(() => engine.generateDramaSegment(proj.id, 0), /query boom/);
    latest = await store.getProject(proj.id);
    assert.equal(latest.dramaConfig.segments[0].status, 'failed');
    assert.equal(latest.dramaConfig.segments[0].taskId, 'task_ok');
    queryImpl = null;

    // 非 drama 项目拒绝一切短剧操作
    const normal = await store.saveProject({
      id: 'prj_normal1', sceneId: 'template', productName: '普通项目', shots: [{ id: 's1' }],
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    await assert.rejects(() => engine.updateDramaProject(normal.id, {}), (e) => e.status === 400);
    await assert.rejects(() => engine.generateDramaAnchors(normal.id, { target: 'all' }), (e) => e.status === 400);
    await assert.rejects(() => engine.generateDramaSegment(normal.id, 0), (e) => e.status === 400);
    await assert.rejects(() => engine.runFullDramaProduction(normal.id), (e) => e.status === 400);
    const normalAfter = await store.getProject(normal.id);
    assert.equal(normalAfter.dramaConfig, undefined);
    assert.deepEqual(normalAfter.shots, [{ id: 's1' }]);

    // 路由层 readJsonBody 400 不再被吞成默认生成
    let anchorsCalled = 0;
    await assert.rejects(
      () => handleV34DramaRoutes({
        req: { method: 'POST' },
        res: {},
        path: `/api/drama/projects/${proj.id}/anchors`,
        readJsonBody: async () => { throw Object.assign(new Error('请求体不是合法 JSON'), { status: 400 }); },
        sendJson: () => {},
        pipeline: { dramaEngine: { generateDramaAnchors: async () => { anchorsCalled += 1; } } },
      }),
      (e) => e.status === 400,
    );
    assert.equal(anchorsCalled, 0);

    // MCP generate_segment 缺 segmentIndex 报错，不默认第 0 段
    const fakeRes = {
      statusCode: 0, headers: {}, body: '',
      writeHead(code, h) { this.statusCode = code; this.headers = h; },
      end(data) { this.body = data; },
    };
    await handleMcpRequest(
      { method: 'POST', headers: {} },
      fakeRes,
      {
        jsonrpc: '2.0', id: 7, method: 'tools/call',
        params: { name: 'commerce_regenerate_drama_segment', arguments: { action: 'generate_segment', projectId: proj.id } },
      },
      { context: {}, store, pipeline: { dramaEngine: engine }, batchManager: null, scheduler: null },
    );
    const mcpResult = JSON.parse(fakeRes.body).result;
    assert.equal(mcpResult.isError, true);
    assert.ok(mcpResult.content[0].text.includes('segmentIndex'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('v3.4 review regressions: TTS assemble keeps full duration, all-TTS-fail keeps sfx', async (t) => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
  } catch {
    t.skip('ffmpeg 不可用，跳过真实组装时长测试');
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'cvs-v34-tts-'));
  try {
    const store = await createStore(dir);
    const mediaStore = await createMediaStore(dir);
    const clipPath = join(dir, 'clip3s.mp4');
    execFileSync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=0x334155:s=360x640:r=24:d=3',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clipPath,
    ], { stdio: 'ignore' });
    const ttsPath = join(dir, 'tts.wav');
    execFileSync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=0.4',
      '-ac', '1', ttsPath,
    ], { stdio: 'ignore' });

    let ttsShouldFail = false;
    const pendingTasks = new Map();
    let submitSeq = 0;
    const matrix = {
      async generateImage({ projectId }) {
        return mediaStore.saveBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47]), {
          filename: 'a.png', kind: 'image', mimeType: 'image/png', projectId,
        });
      },
      async submitVideo(args) {
        submitSeq += 1;
        const saved = await mediaStore.saveBuffer(await readFile(clipPath), {
          filename: `seg${submitSeq}.mp4`, kind: 'video', mimeType: 'video/mp4', projectId: args.projectId,
        });
        pendingTasks.set(`task_${submitSeq}`, saved);
        return { taskId: `task_${submitSeq}`, model: args.model };
      },
      async queryVideo({ taskId }) {
        return { state: 'done', media: pendingTasks.get(taskId) };
      },
      async synthesizeSpeech({ projectId }) {
        if (ttsShouldFail) throw new Error('tts down');
        return mediaStore.saveBuffer(await readFile(ttsPath), {
          filename: 'tts.wav', kind: 'audio', mimeType: 'audio/wav', projectId,
        });
      },
    };
    let uploadSeq = 0;
    const ffmpeg = createFfmpeg({});
    const engine = createDramaEngine({
      store,
      mediaStore,
      matrixClient: matrix,
      ffmpeg,
      providerUploader: { upload: async () => ({ url: `https://cdn.test/up/${++uploadSeq}` }) },
      pollIntervalMs: 1,
      pollTimeoutMs: 5000,
    });

    const proj = await engine.createDramaProject({ productName: '时长测试商品' });
    await engine.generateDramaAnchors(proj.id, { target: 'all' });
    for (let i = 0; i < 3; i += 1) await engine.generateDramaSegment(proj.id, i);

    // 3 段各 3s 素材（计划 8/12/10 被实际时长截到 3s）-> 成片应 ≈9s，不被第一句 TTS 截断
    const assembled = await engine.assembleDramaFinal(proj.id);
    assert.equal(assembled.project.status, 'done');
    assert.equal(assembled.ttsFailedCount, 0);
    const outMeta = await mediaStore.getMeta(assembled.project.outputVideo.id);
    const info = await ffmpeg.probe(outMeta.filePath);
    assert.equal(info.hasAudio, true);
    assert.ok(info.duration > 8.4 && info.duration < 9.6, `成片时长应≈9s，实际 ${info.duration}`);

    // 全部 TTS 失败：仍合成、sfx 保留、文案如实、时长不塌
    ttsShouldFail = true;
    const assembled2 = await engine.assembleDramaFinal(proj.id);
    assert.equal(assembled2.project.status, 'done');
    assert.ok(assembled2.ttsFailedCount > 0);
    assert.ok(assembled2.warnings.some((w) => w.includes('配音合成失败')));
    assert.ok(assembled2.project.stageLabel.includes('配音合成失败'));
    const outMeta2 = await mediaStore.getMeta(assembled2.project.outputVideo.id);
    const info2 = await ffmpeg.probe(outMeta2.filePath);
    assert.equal(info2.hasAudio, true, '无 TTS 时 sfx 音轨应保留');
    assert.ok(info2.duration > 8.4 && info2.duration < 9.6, `无 TTS 成片时长应≈9s，实际 ${info2.duration}`);

    // ffmpeg 缺失：状态 failed、抛错、不拿分段冒充成片
    const noFfmpegEngine = createDramaEngine({
      store, mediaStore, matrixClient: matrix, ffmpeg: null,
      providerUploader: { upload: async () => ({ url: 'https://cdn.test/x' }) },
    });
    await assert.rejects(() => noFfmpegEngine.assembleDramaFinal(proj.id), (e) => e.status === 503);
    const afterFail = await store.getProject(proj.id);
    assert.equal(afterFail.status, 'failed');
    assert.ok(afterFail.stageLabel.includes('合成失败'));
    assert.equal(afterFail.outputVideo.id, assembled2.project.outputVideo.id);
    assert.notEqual(afterFail.outputVideo.id, afterFail.dramaConfig.segments[0].videoMedia.id);

    ffmpeg.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
