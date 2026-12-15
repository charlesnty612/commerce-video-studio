import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createFfmpeg } from '../miniapp/node/ffmpeg.mjs';
import { VIDEO_TIERS } from '../miniapp/node/matrix-client.mjs';
import { buildSubtitleCues, normalizePostProduction } from '../miniapp/node/post-production.mjs';
import { createDeliveryHandlers } from '../miniapp/node/pipeline/delivery.mjs';
import {
  SFX_COUNTDOWN_LEAD_SEC,
  SFX_DEFAULT_GAIN,
  buildSfxEvents,
  buildSfxTimeline,
  computeSfxSwitchPoints,
  createVideoJobHandlers,
  isPriceCueText,
  prepareSfxTrack,
} from '../miniapp/node/pipeline/video-jobs.mjs';
import { createStore } from '../miniapp/node/store.mjs';

const STUB_LEDGER = {
  record: async () => ({ id: 'ldg_stub' }),
  patchEntry: async () => null,
};

async function waitFor(condition, { timeoutMs = 4000, intervalMs = 15 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await condition();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error('waitFor timeout');
}

function tierById(id) {
  return VIDEO_TIERS.find((t) => t.id === id) ?? VIDEO_TIERS[0];
}

function defaultPreparePost(project, options = {}) {
  return {
    cfg: normalizePostProduction(project?.postProduction),
    assPath: null,
    cleanup: async () => {},
    cues: buildSubtitleCues(project, {
      totalDuration: options.totalDuration,
      shotDurations: options.shotDurations,
      transitionDuration: options.transitionDuration ?? 0,
    }),
  };
}

function makeVideoHandlers({ dir, store, overrides = {} }) {
  const calls = { concat: [], finalizeVideo: [], finalizeAssembled: [], warns: [] };
  const mediaDir = join(dir, 'media');
  const mediaStore = overrides.mediaStore ?? {
    mediaDirPath: () => mediaDir,
    getMeta: async (id) => (id ? { id, filePath: join(mediaDir, `${id}.mp4`), url: `/api/media/${id}` } : null),
    saveFromLocalPath: async () => ({ id: 'saved_result', url: '/api/media/saved_result' }),
  };
  const ffmpeg = {
    checkAvailable: async () => ({ available: true }),
    checkCapabilities: async () => ({ xfade: false }),
    probe: async (filePath) => {
      const base = String(filePath).split(/[\\/]/).pop();
      if (base === 'rc1.mp4') return { duration: 3 };
      if (base === 'rc2.mp4') return { duration: 4 };
      if (base === 'rc3.mp4') return { duration: 5 };
      return { duration: 10 };
    },
    concatRealClips: async (opts) => {
      calls.concat.push(opts);
      return opts.outputPath;
    },
    ...overrides.ffmpeg,
  };
  const handlers = createVideoJobHandlers({
    context: { dataDir: dir, logger: { info() {}, error() {}, warn: (tag, payload) => calls.warns.push({ tag, payload }) } },
    store,
    mediaStore,
    matrix: {
      submitVideo: async () => ({ taskId: 'task_sfx', model: 'model_sfx' }),
      queryVideo: async () => ({ state: 'processing' }),
      ...overrides.matrix,
    },
    ffmpeg,
    ledger: STUB_LEDGER,
    loadScenes: async () => [{ id: 'ugc', name: '真实种草', defaultVoiceEmotion: 'happy', bgmMood: '' }],
    updateJobProgress: async (jobId, progress, stageLabel, extra = {}) => store.updateJob(jobId, { progress, stageLabel, ...extra }),
    uploadProjectImagesToProvider: async () => [],
    uploadFrameUrl: async () => '',
    synthesizeProjectAudio: overrides.synthesizeProjectAudio ?? (async () => ({
      voiceMedia: { id: 'voice_r', url: '/api/media/voice_r' },
      bgmMedia: { id: 'bgm_r', url: '/api/media/bgm_r' },
      voiceText: '实拍口播',
    })),
    preparePostProductionAss: overrides.preparePostProductionAss
      ?? (async (proj, options = {}) => defaultPreparePost(proj, options)),
    assembleShotsToVideo: overrides.assembleShotsToVideo ?? (async () => ({ id: 'assembled', url: '/api/media/assembled' })),
    finalizeJobWithVideo: overrides.finalizeJobWithVideo ?? (async (job, project, video) => store.updateJob(job.id, {
      status: 'completed',
      progress: 100,
      outputVideo: { id: video.id, url: video.url },
    })),
    finalizeAssembledJob: overrides.finalizeAssembledJob ?? (async (job, project, video) => store.updateJob(job.id, {
      status: 'completed',
      progress: 100,
      outputVideo: { id: video.id, url: video.url },
    })),
    emit: () => {},
    isDisposed: () => false,
  });
  return { handlers, calls, ffmpeg };
}

function makeDeliveryHandlers({ dir, store, overrides = {} }) {
  const calls = {
    mux: [],
    concat: [],
    assemble: [],
    assembleVideos: [],
    finalizeVideo: [],
    finalizeAssembled: [],
    warns: [],
  };
  const mediaDir = join(dir, 'media');
  const mediaStore = overrides.mediaStore ?? {
    mediaDirPath: () => mediaDir,
    getMeta: async (id) => (id ? { id, filePath: join(mediaDir, `${id}.mp4`), url: `/api/media/${id}` } : null),
    saveFromLocalPath: async () => ({ id: 'saved_delivery', url: '/api/media/saved_delivery' }),
  };
  let ttsSeq = 0;
  const matrix = {
    synthesizeSpeech: async () => {
      ttsSeq += 1;
      return { id: `tts_${ttsSeq}`, url: `/api/media/tts_${ttsSeq}` };
    },
    ...overrides.matrix,
  };
  const ffmpeg = {
    checkAvailable: async () => ({ available: true }),
    checkCapabilities: async () => ({ xfade: false }),
    probe: async () => ({ duration: 2, width: 720, height: 1280 }),
    muxVideoWithAudio: async (opts) => {
      calls.mux.push(opts);
      return opts.outputPath;
    },
    concatRealClips: async (opts) => {
      calls.concat.push(opts);
      return opts.outputPath;
    },
    assembleMultiShotVideo: async (opts) => {
      calls.assemble.push(opts);
      return opts.outputPath;
    },
    ...overrides.ffmpeg,
  };
  const handlers = createDeliveryHandlers({
    context: { dataDir: dir, logger: { info() {}, error() {}, warn: (tag, payload) => calls.warns.push({ tag, payload }) } },
    store,
    mediaStore,
    matrix,
    ffmpeg,
    ledger: STUB_LEDGER,
    loadScenes: async () => [{ id: 'ugc', name: '真实种草', defaultVoiceEmotion: 'happy', bgmMood: '' }],
    updateScript: overrides.updateScript ?? (async (projectId, patch) => store.updateProject(projectId, (cur) => ({ ...cur, ...patch }))),
    updateJobProgress: async (jobId, progress, stageLabel, extra = {}) => store.updateJob(jobId, { progress, stageLabel, ...extra }),
    synthesizeProjectAudio: overrides.synthesizeProjectAudio ?? (async (proj) => ({
      voiceMedia: { id: 'voice_d', url: '/api/media/voice_d' },
      bgmMedia: null,
      voiceText: String(proj?.shots?.[0]?.voiceover || '本地化口播'),
    })),
    preparePostProductionAss: overrides.preparePostProductionAss
      ?? (async (proj, options = {}) => defaultPreparePost(proj, options)),
    renderProjectThumbnail: async () => ({ id: 'thumb_1', url: '/api/media/thumb_1' }),
    assembleShotsToVideo: overrides.assembleShotsToVideo ?? (async (job, project) => {
      calls.assembleVideos.push({ job, project });
      return { id: 'delivery_assembled', url: '/api/media/delivery_assembled' };
    }),
    finalizeJobWithVideo: overrides.finalizeJobWithVideo ?? (async (job, project, video) => {
      calls.finalizeVideo.push({ job, project, video });
      return store.updateJob(job.id, {
        status: 'completed',
        progress: 100,
        outputVideo: { id: video.id, url: video.url },
      });
    }),
    finalizeAssembledJob: overrides.finalizeAssembledJob ?? (async (job, project, video) => {
      calls.finalizeAssembled.push({ job, project, video });
      return store.updateJob(job.id, {
        status: 'completed',
        progress: 100,
        outputVideo: { id: video.id, url: video.url },
      });
    }),
    withProjectStartLock: (projectId, fn) => fn(),
    emit: () => {},
  });
  return { handlers, calls, ffmpeg };
}

test('pr16 audio-wiring unit: whoosh 切换点、ding 与 countdown 锚点、无价格 cue 不播', () => {
  assert.equal(SFX_DEFAULT_GAIN, 0.6);
  assert.equal(SFX_COUNTDOWN_LEAD_SEC, 0.6);

  // none / 非法预设不出声
  assert.deepEqual(buildSfxTimeline({ preset: 'none', clipDurations: [4, 4] }), []);
  assert.deepEqual(buildSfxTimeline({ preset: 'unknown', clipDurations: [4] }), []);

  // whoosh：单镜仅开场 0 秒；无时长信息仍保证开场
  assert.deepEqual(buildSfxTimeline({ preset: 'whoosh', clipDurations: [5] }), [{ type: 'whoosh', atSec: 0 }]);
  assert.deepEqual(buildSfxTimeline({ preset: 'whoosh' }), [{ type: 'whoosh', atSec: 0 }]);

  // whoosh：多镜硬切按实际拼接累计时间轴
  assert.deepEqual(
    computeSfxSwitchPoints([3, 4, 5], 0),
    [0, 3, 7],
  );
  assert.deepEqual(
    buildSfxTimeline({ preset: 'whoosh', clipDurations: [3, 4, 5], transitionDuration: 0 }),
    [{ type: 'whoosh', atSec: 0 }, { type: 'whoosh', atSec: 3 }, { type: 'whoosh', atSec: 7 }],
  );

  // whoosh：多镜 xfade 扣除转场重叠时长（与 buildSubtitleCues 的镜头时间窗一致）
  assert.deepEqual(
    buildSfxTimeline({ preset: 'whoosh', clipDurations: [4, 4, 4], transitionDuration: 0.35 }),
    [{ type: 'whoosh', atSec: 0 }, { type: 'whoosh', atSec: 3.65 }, { type: 'whoosh', atSec: 7.3 }],
  );

  // 首个切换点贴近 0 秒时去重，不重复开场 whoosh
  assert.deepEqual(
    buildSfxTimeline({ preset: 'whoosh', clipDurations: [0.3, 2], transitionDuration: 0.3 }),
    [{ type: 'whoosh', atSec: 0 }],
  );

  // 价格信息识别
  for (const text of ['限时¥99', '￥ 199.00', '只要99元', '到手价 59', '特价88', '99块', '$19.9']) {
    assert.equal(isPriceCueText(text), true, `应识别为价格：${text}`);
  }
  for (const text of ['第1镜口播', '冰丝凉感面料', '买一送一']) {
    assert.equal(isPriceCueText(text), false, `不应识别为价格：${text}`);
  }

  const cues = [
    { start: 0.5, end: 1.5, text: '开场不闷汗' },
    { start: 2.4, end: 3.4, text: '今日只要99元' },
    { start: 4, end: 5, text: '再减10元' },
  ];
  // ding：第一个价格 cue 起点（非第一条 cue）
  assert.deepEqual(buildSfxTimeline({ preset: 'ding', cues }), [{ type: 'ding', atSec: 2.4 }]);
  // countdown：价格 cue 起点前 0.6 秒（最后一拍落在价格出现处）
  assert.deepEqual(buildSfxTimeline({ preset: 'countdown', cues }), [{ type: 'countdown', atSec: 1.8 }]);
  // 价格 cue 靠近开头：前推后限制在 0 秒之后
  assert.deepEqual(
    buildSfxTimeline({ preset: 'countdown', cues: [{ start: 0.3, end: 1, text: '¥49' }] }),
    [{ type: 'countdown', atSec: 0 }],
  );

  // 无价格 cue：ding / countdown 都不播
  const noPriceCues = [
    { start: 0, end: 2, text: '开场介绍' },
    { start: 2, end: 4, text: '面料细节' },
  ];
  assert.deepEqual(buildSfxTimeline({ preset: 'ding', cues: noPriceCues }), []);
  assert.deepEqual(buildSfxTimeline({ preset: 'countdown', cues: noPriceCues }), []);
  assert.deepEqual(buildSfxTimeline({ preset: 'ding' }), []);
  assert.deepEqual(buildSfxTimeline({ preset: 'countdown', cues: [] }), []);
});

test('pr16 audio-wiring unit: buildSfxEvents 组装 path/atSec/gain；prepareSfxTrack 写临时 WAV 并清理，无锚点不写、失败降级', async () => {
  const events = buildSfxEvents({
    preset: 'whoosh',
    path: 'C:/tmp/sfx.wav',
    clipDurations: [3, 3],
    gain: 0.7,
  });
  assert.deepEqual(events, [
    { path: 'C:/tmp/sfx.wav', atSec: 0, gain: 0.7 },
    { path: 'C:/tmp/sfx.wav', atSec: 3, gain: 0.7 },
  ]);
  assert.deepEqual(
    buildSfxEvents({ preset: 'ding', path: 'C:/tmp/ding.wav', cues: [{ start: 1, text: '¥9' }] }),
    [{ path: 'C:/tmp/ding.wav', atSec: 1, gain: 0.6 }],
  );
  assert.deepEqual(buildSfxEvents({ preset: 'ding', path: '', cues: [{ start: 1, text: '¥9' }] }), []);
  assert.deepEqual(buildSfxEvents({ preset: 'ding', path: 'C:/tmp/ding.wav', cues: [{ start: 1, text: '无价格' }] }), []);

  const writes = [];
  const fakeWrite = async (preset, outDir) => {
    writes.push({ preset, outDir });
    const filePath = join(outDir, `${preset}.wav`);
    await writeFile(filePath, Buffer.from('RIFF'));
    return filePath;
  };

  // 无价格锚点：不写临时文件
  const noAnchor = await prepareSfxTrack({
    preset: 'ding',
    cues: [{ start: 0, end: 2, text: '开场介绍' }],
    writeSfxFile: fakeWrite,
  });
  assert.deepEqual(noAnchor.sfx, []);
  assert.equal(writes.length, 0, '无锚点时不应生成临时 WAV');
  await noAnchor.cleanup();

  // 有事件：写出 WAV，cleanup 删除临时目录
  const track = await prepareSfxTrack({
    preset: 'ding',
    cues: [{ start: 2.4, end: 3.4, text: '只要99元' }],
    writeSfxFile: fakeWrite,
  });
  assert.equal(writes.length, 1);
  assert.equal(track.sfx.length, 1);
  assert.equal(track.sfx[0].atSec, 2.4);
  assert.equal(track.sfx[0].gain, 0.6);
  assert.ok(existsSync(track.sfx[0].path));
  const tempDir = writes[0].outDir;
  await track.cleanup();
  assert.equal(existsSync(tempDir), false, 'cleanup 应删除临时音效目录');

  // 真实 writeSfxWavFile：whoosh 多事件共用同一 WAV
  const realTrack = await prepareSfxTrack({
    preset: 'whoosh',
    clipDurations: [3, 3],
    transitionDuration: 0,
  });
  assert.equal(realTrack.sfx.length, 2);
  assert.equal(realTrack.sfx[0].path, realTrack.sfx[1].path);
  assert.ok(existsSync(realTrack.sfx[0].path));
  assert.equal(realTrack.sfx[0].gain, 0.6);
  await realTrack.cleanup();
  assert.equal(existsSync(realTrack.sfx[0].path), false, '真实 WAV 应被 cleanup 清理');

  // 写 WAV 失败：记录日志并降级为空音效，不影响主流程
  const warns = [];
  const failed = await prepareSfxTrack({
    preset: 'whoosh',
    logger: { warn: (tag, payload) => warns.push({ tag, payload }) },
    writeSfxFile: async () => { throw new Error('disk full'); },
  });
  assert.deepEqual(failed.sfx, []);
  assert.equal(warns.length, 1);
  assert.equal(warns[0].tag, 'sfx_generate_skip');
  assert.equal(warns[0].payload.preset, 'whoosh');
  await failed.cleanup();
});

test('pr16 audio-wiring: 实拍快剪 concatRealClips 透传 whoosh/ding 时间轴，成功与失败后均清理临时 WAV', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-wiring-realcut-'));
  try {
    const store = createStore(dir);
    const scene = { id: 'ugc', name: '真实种草', defaultVoiceEmotion: 'happy', bgmMood: '' };
    const project = {
      id: 'proj_real_sfx',
      productName: '实拍音效',
      sceneId: 'ugc',
      tier: 'real_cut',
      ratio: '9:16',
      duration: 12,
      realClips: [{ id: 'rc1' }, { id: 'rc2' }, { id: 'rc3' }],
      shots: [{ id: 's1', order: 1, seconds: 4, voiceover: '实拍口播' }],
      postProduction: {
        sfxPreset: 'whoosh',
        transition: 'none',
        bgmFadeInSec: 0.5,
        bgmFadeOutSec: 1.0,
      },
    };
    await store.saveProject(project);
    await store.saveJob({
      id: 'job_real_sfx',
      projectId: project.id,
      tier: 'real_cut',
      model: 'local-ffmpeg',
      mode: 'real_cut',
      productionMode: 'single',
      status: 'running',
      progress: 10,
      shotTasks: [],
    });

    let sfxExistedDuringConcat = false;
    const { handlers, calls } = makeVideoHandlers({
      dir,
      store,
      overrides: {
        ffmpeg: {
          concatRealClips: async (opts) => {
            calls.concat.push(opts);
            sfxExistedDuringConcat = Boolean(opts.sfx?.[0]?.path && existsSync(opts.sfx[0].path));
            return opts.outputPath;
          },
        },
      },
    });

    await handlers.executeJobSubmission('job_real_sfx', project, scene, tierById('real_cut'), 'single');
    assert.equal(calls.concat.length, 1);
    const whoosh = calls.concat[0].sfx;
    assert.ok(Array.isArray(whoosh) && whoosh.length === 3, `应有开场+2 个切换点 whoosh：${JSON.stringify(whoosh)}`);
    assert.deepEqual(whoosh.map((ev) => ev.atSec), [0, 3, 7]);
    assert.ok(whoosh.every((ev) => ev.gain === 0.6 && ev.path.endsWith('.wav')));
    assert.equal(new Set(whoosh.map((ev) => ev.path)).size, 1, '同一合成共用一条临时 WAV');
    assert.equal(sfxExistedDuringConcat, true, '合成期间临时 WAV 应存在');
    assert.equal(existsSync(whoosh[0].path), false, '合成成功后临时 WAV 应被清理');
    assert.equal(calls.concat[0].bgmFadeInSec, 0.5);
    assert.equal(calls.concat[0].bgmFadeOutSec, 1.0);

    // ding：锚定 preparePostProductionAss 返回的第一个价格 cue；无价格 cue 时传空数组
    let activeCues = [
      { start: 0.4, end: 1.2, text: '开场不闷汗' },
      { start: 2.4, end: 3.2, text: '今日只要99元' },
    ];
    const dingHandles = makeVideoHandlers({
      dir,
      store,
      overrides: {
        preparePostProductionAss: async (proj) => ({
          cfg: normalizePostProduction(proj.postProduction),
          assPath: null,
          cleanup: async () => {},
          cues: activeCues,
        }),
      },
    });
    const dingProject = {
      ...project,
      id: 'proj_real_ding',
      postProduction: { ...project.postProduction, sfxPreset: 'ding' },
    };
    await store.saveProject(dingProject);
    await store.saveJob({
      id: 'job_real_ding',
      projectId: dingProject.id,
      tier: 'real_cut',
      model: 'local-ffmpeg',
      mode: 'real_cut',
      productionMode: 'single',
      status: 'running',
      progress: 10,
      shotTasks: [],
    });
    await dingHandles.handlers.executeJobSubmission('job_real_ding', dingProject, scene, tierById('real_cut'), 'single');
    const ding = dingHandles.calls.concat[0].sfx;
    assert.equal(ding.length, 1);
    assert.equal(ding[0].atSec, 2.4);
    assert.equal(ding[0].gain, 0.6);
    assert.equal(existsSync(ding[0].path), false, 'ding 临时 WAV 应被清理');

    activeCues = [{ start: 0.4, end: 1.2, text: '开场不闷汗' }, { start: 2.4, end: 3.2, text: '面料细节' }];
    await store.saveJob({
      id: 'job_real_ding2',
      projectId: dingProject.id,
      tier: 'real_cut',
      model: 'local-ffmpeg',
      mode: 'real_cut',
      productionMode: 'single',
      status: 'running',
      progress: 10,
      shotTasks: [],
    });
    await dingHandles.handlers.executeJobSubmission('job_real_ding2', dingProject, scene, tierById('real_cut'), 'single');
    assert.deepEqual(dingHandles.calls.concat[1].sfx, [], '无价格 cue 时不应播放 ding');

    // 合成失败也必须清理临时 WAV，并继续执行 post.cleanup
    let sfxPathOnFailure = null;
    let postCleaned = false;
    const failHandles = makeVideoHandlers({
      dir,
      store,
      overrides: {
        preparePostProductionAss: async (proj) => ({
          cfg: normalizePostProduction(proj.postProduction),
          assPath: null,
          cleanup: async () => { postCleaned = true; },
          cues: [],
        }),
        ffmpeg: {
          concatRealClips: async (opts) => {
            sfxPathOnFailure = opts.sfx?.[0]?.path ?? null;
            throw new Error('ffmpeg boom');
          },
        },
      },
    });
    await store.saveJob({
      id: 'job_real_fail',
      projectId: project.id,
      tier: 'real_cut',
      model: 'local-ffmpeg',
      mode: 'real_cut',
      productionMode: 'single',
      status: 'running',
      progress: 10,
      shotTasks: [],
    });
    await assert.rejects(
      () => failHandles.handlers.executeJobSubmission('job_real_fail', project, scene, tierById('real_cut'), 'single'),
      /ffmpeg boom/,
    );
    assert.ok(sfxPathOnFailure && sfxPathOnFailure.endsWith('.wav'));
    assert.equal(existsSync(sfxPathOnFailure), false, '合成失败后临时 WAV 也必须清理');
    assert.equal(postCleaned, true, '失败时也应执行 post.cleanup');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 audio-wiring: 重渲染 concatRealClips / A-B 合成透传 sfx 并清理临时 WAV', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-wiring-delivery-'));
  try {
    const store = createStore(dir);

    // 1) 秒级重渲染实拍路径：countdown 锚定价格 cue 起点前 0.6s
    const rerenderProject = {
      id: 'proj_rerender_sfx',
      productName: '重渲染音效',
      sceneId: 'ugc',
      tier: 'real_cut',
      ratio: '9:16',
      duration: 10,
      includeBgm: false,
      realClips: [{ id: 'rc1' }],
      shots: [{ id: 's1', order: 1, seconds: 4, voiceover: '重渲口播' }],
      postProduction: {
        sfxPreset: 'countdown',
        transition: 'none',
        bgmFadeInSec: 0.3,
        bgmFadeOutSec: 0.9,
      },
    };
    await store.saveProject(rerenderProject);
    let sfxExistedDuringConcat = false;
    const rerenderHandles = makeDeliveryHandlers({
      dir,
      store,
      overrides: {
        preparePostProductionAss: async (proj) => ({
          cfg: normalizePostProduction(proj.postProduction),
          assPath: null,
          cleanup: async () => {},
          cues: [
            { start: 0.4, end: 1.2, text: '开场介绍' },
            { start: 2.4, end: 3.4, text: '限时只要99元' },
          ],
        }),
        ffmpeg: {
          concatRealClips: async (opts) => {
            rerenderHandles.calls.concat.push(opts);
            sfxExistedDuringConcat = Boolean(opts.sfx?.[0]?.path && existsSync(opts.sfx[0].path));
            return opts.outputPath;
          },
        },
      },
    });
    const { job: rerenderJob } = await rerenderHandles.handlers.rerenderPostProduction(rerenderProject.id, {});
    await waitFor(async () => (await store.getJob(rerenderJob.id))?.status === 'completed');
    assert.equal(rerenderHandles.calls.concat.length, 1);
    const countdown = rerenderHandles.calls.concat[0].sfx;
    assert.equal(countdown.length, 1);
    assert.equal(countdown[0].atSec, 1.8);
    assert.equal(countdown[0].gain, 0.6);
    assert.equal(sfxExistedDuringConcat, true, '重渲染合成期间临时 WAV 应存在');
    assert.equal(existsSync(countdown[0].path), false, '重渲染完成后临时 WAV 应被清理');
    assert.equal(rerenderHandles.calls.concat[0].bgmFadeInSec, 0.3);
    assert.equal(rerenderHandles.calls.concat[0].bgmFadeOutSec, 0.9);

    // 2) A/B 单视频 mux 路径（cleanSingleId）：ding 锚定价格 cue 起点
    const abSingleProject = {
      id: 'proj_ab_single_sfx',
      productName: 'AB单视频音效',
      sceneId: 'ugc',
      tier: 'token_plan',
      ratio: '9:16',
      includeBgm: false,
      rawOutputVideo: { id: 'raw_ab', url: '/api/media/raw_ab' },
      hooks: ['开头一：全场爆款'],
      shots: [],
      postProduction: { sfxPreset: 'ding' },
    };
    await store.saveProject(abSingleProject);
    const abSingleHandles = makeDeliveryHandlers({
      dir,
      store,
      overrides: {
        preparePostProductionAss: async (proj) => ({
          cfg: normalizePostProduction(proj.postProduction),
          assPath: null,
          cleanup: async () => {},
          cues: [{ start: 1.2, end: 2.2, text: '只要88元' }],
        }),
        ffmpeg: {
          muxVideoWithAudio: async (opts) => {
            abSingleHandles.calls.mux.push(opts);
            assert.equal(existsSync(opts.sfx?.[0]?.path ?? ''), true, 'A/B mux 期间临时 WAV 应存在');
            return opts.outputPath;
          },
        },
      },
    });
    const { job: abSingleJob } = await abSingleHandles.handlers.generateAbHookVariants(abSingleProject.id, { hookIndices: [0] });
    await waitFor(async () => {
      const latest = await store.getProject(abSingleProject.id);
      const currentJob = await store.getJob(abSingleJob.id);
      return latest?.abVariants?.length === 1 && currentJob?.status === 'completed';
    });
    assert.equal(abSingleHandles.calls.mux.length, 1);
    const abDing = abSingleHandles.calls.mux[0].sfx;
    assert.equal(abDing.length, 1);
    assert.equal(abDing[0].atSec, 1.2);
    assert.equal(abDing[0].gain, 0.6);
    assert.equal(existsSync(abDing[0].path), false, 'A/B mux 完成后临时 WAV 应被清理');

    // 3) A/B 实拍拼接路径：whoosh 按实际片段时长透传
    const abRealProject = {
      id: 'proj_ab_real_sfx',
      productName: 'AB实拍音效',
      sceneId: 'ugc',
      tier: 'real_cut',
      ratio: '9:16',
      duration: 8,
      includeBgm: false,
      realClips: [{ id: 'rc1' }, { id: 'rc2' }],
      hooks: ['开头一：实拍开场'],
      shots: [],
      postProduction: { sfxPreset: 'whoosh', transition: 'none' },
    };
    await store.saveProject(abRealProject);
    const abRealHandles = makeDeliveryHandlers({ dir, store });
    const { job: abRealJob } = await abRealHandles.handlers.generateAbHookVariants(abRealProject.id, { hookIndices: [0] });
    await waitFor(async () => {
      const latest = await store.getProject(abRealProject.id);
      const currentJob = await store.getJob(abRealJob.id);
      return latest?.abVariants?.length === 1 && currentJob?.status === 'completed';
    });
    assert.equal(abRealHandles.calls.concat.length, 1);
    const abWhoosh = abRealHandles.calls.concat[0].sfx;
    assert.ok(abWhoosh.length >= 2, `多片段实拍应有开场+切换 whoosh：${JSON.stringify(abWhoosh)}`);
    assert.equal(abWhoosh[0].atSec, 0);
    assert.ok(abWhoosh.every((ev) => ev.gain === 0.6));
    assert.equal(existsSync(abWhoosh[0].path), false, 'A/B 实拍拼接完成后临时 WAV 应被清理');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 audio-wiring: 本地化 clean base assemble/concat 与最终 mux 透传 sfx，无价格 cue 时不播', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-wiring-localize-'));
  try {
    const store = createStore(dir);

    // 1) 多镜 clean base（assembleMultiShotVideo）+ 最终 mux（muxVideoWithAudio）
    const multiProject = {
      id: 'proj_loc_multi_sfx',
      productName: '本地化多镜音效',
      sceneId: 'ugc',
      tier: 'token_plan',
      ratio: '9:16',
      duration: 8,
      productionMode: 'multi_shot',
      includeBgm: false,
      shots: [
        { id: 's1', order: 1, seconds: 4, voiceover: '开场介绍', onScreenText: '', clipMedia: { id: 'clip_1', url: '/api/media/clip_1' } },
        { id: 's2', order: 2, seconds: 4, voiceover: '卖点展示', onScreenText: '', clipMedia: { id: 'clip_2', url: '/api/media/clip_2' } },
      ],
      publishCopy: { title: '标题' },
      postProduction: { sfxPreset: 'whoosh', transition: 'none', bgmFadeInSec: 0.4, bgmFadeOutSec: 0.8 },
    };
    await store.saveProject(multiProject);
    let baseSfxPath = null;
    let muxSfxPath = null;
    const multiHandles = makeDeliveryHandlers({
      dir,
      store,
      overrides: {
        ffmpeg: {
          assembleMultiShotVideo: async (opts) => {
            multiHandles.calls.assemble.push(opts);
            baseSfxPath = opts.sfx?.[0]?.path ?? null;
            assert.equal(existsSync(baseSfxPath ?? ''), true, 'clean base 拼接期间临时 WAV 应存在');
            return opts.outputPath;
          },
          muxVideoWithAudio: async (opts) => {
            multiHandles.calls.mux.push(opts);
            muxSfxPath = opts.sfx?.[0]?.path ?? null;
            assert.equal(existsSync(muxSfxPath ?? ''), true, '本地化最终 mux 期间临时 WAV 应存在');
            return opts.outputPath;
          },
        },
      },
    });
    await multiHandles.handlers.localizeProject(multiProject.id, { targetLang: 'en' });
    assert.equal(multiHandles.calls.assemble.length, 1);
    const baseSfx = multiHandles.calls.assemble[0].sfx;
    assert.deepEqual(baseSfx.map((ev) => ev.atSec), [0, 2], 'clean base 多镜 whoosh 应含开场与按实际时长计算的切换点');
    assert.ok(baseSfx.every((ev) => ev.gain === 0.6));
    assert.equal(multiHandles.calls.assemble[0].bgmFadeInSec, 0.4);
    assert.equal(multiHandles.calls.assemble[0].bgmFadeOutSec, 0.8);
    assert.equal(existsSync(baseSfxPath), false, 'clean base 拼接结束后临时 WAV 应清理');

    assert.equal(multiHandles.calls.mux.length, 1);
    const muxSfx = multiHandles.calls.mux[0].sfx;
    assert.deepEqual(muxSfx.map((ev) => ev.atSec), [0, 2], '本地化多镜最终 mux 应保留镜头切换点 whoosh');
    assert.ok(muxSfx.every((ev) => ev.gain === 0.6));
    assert.equal(existsSync(muxSfxPath), false, '本地化最终 mux 结束后临时 WAV 应清理');

    // 2) 实拍 clean base（concatRealClips）透传 sfx
    const realLocProject = {
      id: 'proj_loc_real_sfx',
      productName: '本地化实拍音效',
      sceneId: 'ugc',
      tier: 'real_cut',
      ratio: '9:16',
      duration: 6,
      productionMode: 'single',
      includeBgm: false,
      realClips: [{ id: 'rc1' }],
      shots: [{ id: 's1', order: 1, seconds: 4, voiceover: '实拍口播' }],
      publishCopy: { title: '标题' },
      postProduction: { sfxPreset: 'whoosh', transition: 'none' },
    };
    await store.saveProject(realLocProject);
    const realLocHandles = makeDeliveryHandlers({ dir, store });
    await realLocHandles.handlers.localizeProject(realLocProject.id, { targetLang: 'en' });
    assert.equal(realLocHandles.calls.concat.length, 1);
    assert.ok(Array.isArray(realLocHandles.calls.concat[0].sfx) && realLocHandles.calls.concat[0].sfx.length === 1);
    assert.equal(realLocHandles.calls.concat[0].sfx[0].atSec, 0);

    // 3) 最终 mux：有价格 cue 播 ding；无价格 cue 不播（空数组）
    const singleLocProject = {
      id: 'proj_loc_single_sfx',
      productName: '本地化单视频音效',
      sceneId: 'ugc',
      tier: 'token_plan',
      ratio: '9:16',
      duration: 8,
      includeBgm: true,
      rawOutputVideo: { id: 'raw_loc_sfx', url: '/api/media/raw_loc_sfx' },
      shots: [{ id: 's1', order: 1, seconds: 4, voiceover: '中文口播', onScreenText: '卖点' }],
      publishCopy: { title: '标题' },
      postProduction: {
        sfxPreset: 'ding',
        bgmFadeInSec: 0.25,
        bgmFadeOutSec: 0.75,
        customBgmMedia: { id: 'bgm_loc', url: '/api/media/bgm_loc' },
      },
    };
    await store.saveProject(singleLocProject);
    let activeCues = [{ start: 0.5, end: 1.5, text: 'Hello' }, { start: 2.6, end: 3.6, text: 'Only $19.99' }];
    const singleHandles = makeDeliveryHandlers({
      dir,
      store,
      overrides: {
        preparePostProductionAss: async (proj) => ({
          cfg: normalizePostProduction(proj.postProduction),
          assPath: null,
          cleanup: async () => {},
          cues: activeCues,
        }),
      },
    });
    await singleHandles.handlers.localizeProject(singleLocProject.id, { targetLang: 'en' });
    assert.equal(singleHandles.calls.mux.length, 1);
    assert.equal(singleHandles.calls.mux[0].sfx.length, 1);
    assert.equal(singleHandles.calls.mux[0].sfx[0].atSec, 2.6);
    assert.equal(singleHandles.calls.mux[0].sfx[0].gain, 0.6);
    assert.equal(existsSync(singleHandles.calls.mux[0].sfx[0].path), false, '本地化 mux 完成后临时 WAV 应清理');
    assert.equal(singleHandles.calls.mux[0].bgmFadeInSec, 0.25);
    assert.equal(singleHandles.calls.mux[0].bgmFadeOutSec, 0.75);

    activeCues = [{ start: 0.5, end: 1.5, text: 'Hello' }, { start: 2.6, end: 3.6, text: 'Soft fabric' }];
    await singleHandles.handlers.localizeProject(singleLocProject.id, { targetLang: 'en' });
    assert.equal(singleHandles.calls.mux.length, 2);
    assert.deepEqual(singleHandles.calls.mux[1].sfx, [], '无价格 cue 时不应播放 ding');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 audio-wiring E2E: 真实 ffmpeg 实拍快剪带 ding 音效，输出在价格时点有声且临时 WAV 清理', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-wiring-e2e-'));
  const realFf = createFfmpeg();
  try {
    const avail = await realFf.checkAvailable();
    if (!avail.available) {
      t.skip('ffmpeg 不可用，跳过真实合成测试');
      return;
    }
    const runFf = (args) => new Promise((resolve, reject) => {
      const child = spawn('ffmpeg', args, { shell: false, windowsHide: true });
      const chunks = [];
      child.stderr?.on('data', (c) => chunks.push(c));
      child.on('error', reject);
      child.on('close', (code) => {
        const stderr = Buffer.concat(chunks).toString('utf8');
        if (code === 0) resolve(stderr);
        else reject(new Error(stderr.slice(-400)));
      });
    });

    const clip1 = join(dir, 'clip1.mp4');
    const clip2 = join(dir, 'clip2.mp4');
    const voicePath = join(dir, 'voice.wav');
    const bgmPath = join(dir, 'bgm.wav');
    await Promise.all([
      runFf(['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=0x334155:s=320x480:r=30:d=2', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', clip1]),
      runFf(['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=0x475569:s=320x480:r=30:d=2', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', clip2]),
      runFf(['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono', '-t', '4', '-c:a', 'pcm_s16le', voicePath]),
      runFf(['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=44100:duration=4', '-ac', '2', bgmPath]),
    ]);

    const store = createStore(dir);
    const project = {
      id: 'proj_e2e_sfx',
      productName: '真实音效验证',
      sceneId: 'ugc',
      tier: 'real_cut',
      ratio: '9:16',
      duration: 4,
      realClips: [{ id: 'rc1' }, { id: 'rc2' }],
      shots: [{ id: 's1', order: 1, seconds: 4, voiceover: '开场介绍，只要99元' }],
      postProduction: {
        sfxPreset: 'ding',
        transition: 'none',
        bgmDucking: false,
        normalizeLoudness: false,
        subtitlesEnabled: false,
        badgeEnabled: false,
        bgmFadeInSec: 0.5,
        bgmFadeOutSec: 0.5,
      },
    };
    await store.saveProject(project);
    await store.saveJob({
      id: 'job_e2e_sfx',
      projectId: project.id,
      tier: 'real_cut',
      model: 'local-ffmpeg',
      mode: 'real_cut',
      productionMode: 'single',
      status: 'running',
      progress: 10,
      shotTasks: [],
    });

    const mediaDir = join(dir, 'media');
    await mkdir(mediaDir, { recursive: true });
    const savedOut = join(dir, 'saved_out.mp4');
    const metaMap = new Map([
      ['rc1', clip1],
      ['rc2', clip2],
      ['voice_e2e', voicePath],
      ['bgm_e2e', bgmPath],
    ]);
    let capturedSfx = null;
    let sfxExistedDuringConcat = false;
    const ffmpeg = {
      ...realFf,
      concatRealClips: async (opts) => {
        capturedSfx = opts.sfx;
        sfxExistedDuringConcat = Boolean(opts.sfx?.[0]?.path && existsSync(opts.sfx[0].path));
        return realFf.concatRealClips(opts);
      },
    };
    const mediaStore = {
      mediaDirPath: () => mediaDir,
      getMeta: async (id) => (id && metaMap.has(id) ? { id, filePath: metaMap.get(id), url: `/api/media/${id}` } : null),
      saveFromLocalPath: async (localPath) => {
        await copyFile(localPath, savedOut);
        return { id: 'saved_e2e', url: '/api/media/saved_e2e' };
      },
    };
    const handlers = createVideoJobHandlers({
      context: { dataDir: dir, logger: { info() {}, error() {}, warn() {} } },
      store,
      mediaStore,
      matrix: {},
      ffmpeg,
      ledger: STUB_LEDGER,
      loadScenes: async () => [{ id: 'ugc', name: '真实种草', defaultVoiceEmotion: 'happy', bgmMood: '' }],
      updateJobProgress: async (jobId, progress, stageLabel, extra = {}) => store.updateJob(jobId, { progress, stageLabel, ...extra }),
      uploadProjectImagesToProvider: async () => [],
      uploadFrameUrl: async () => '',
      synthesizeProjectAudio: async () => ({
        voiceMedia: { id: 'voice_e2e', url: '/api/media/voice_e2e' },
        bgmMedia: { id: 'bgm_e2e', url: '/api/media/bgm_e2e' },
        voiceText: '开场介绍，只要99元',
      }),
      preparePostProductionAss: async (proj) => ({
        cfg: normalizePostProduction(proj.postProduction),
        assPath: null,
        cleanup: async () => {},
        cues: [{ start: 1.5, end: 3, text: '只要99元' }],
      }),
      assembleShotsToVideo: async () => { throw new Error('unused'); },
      finalizeJobWithVideo: async (job, proj, video) => store.updateJob(job.id, {
        status: 'completed',
        progress: 100,
        outputVideo: { id: video.id, url: video.url },
      }),
      finalizeAssembledJob: async () => { throw new Error('unused'); },
      emit: () => {},
      isDisposed: () => false,
    });

    await handlers.executeJobSubmission('job_e2e_sfx', project, { id: 'ugc', name: '真实种草' }, tierById('real_cut'), 'single');
    const sfxPath = capturedSfx?.[0]?.path ?? null;
    assert.ok(capturedSfx && capturedSfx.length === 1, '实拍合成应传入 1 个 ding 事件');
    assert.equal(capturedSfx[0].atSec, 1.5);
    assert.equal(capturedSfx[0].gain, 0.6);
    assert.equal(sfxExistedDuringConcat, true, '真实合成期间临时 WAV 应存在');
    assert.ok(sfxPath && sfxPath.endsWith('.wav'), '应记录到临时音效 WAV 路径');
    assert.equal(existsSync(sfxPath), false, '真实合成结束后临时 WAV 应被清理');

    const info = await realFf.probe(savedOut);
    assert.equal(info.hasAudio, true);
    assert.ok(info.duration >= 3.6 && info.duration <= 4.5, `输出时长异常: ${info.duration}`);

    const measureMeanDb = async (af) => {
      const stderr = await runFf(['-hide_banner', '-i', savedOut, '-af', af, '-f', 'null', '-']);
      const match = stderr.match(/mean_volume:\s*(-?(?:inf|[\d.]+))\s*dB/);
      assert.ok(match, `未找到 volumedetect 输出: ${stderr.slice(-200)}`);
      return match[1].includes('inf') ? -Infinity : Number(match[1]);
    };
    // 220Hz BGM 被 highpass 滤除，仅保留 atSec=1.5s 的 Ding 高频
    const sfxDb = await measureMeanDb('atrim=1.45:1.75,asetpts=PTS-STARTPTS,highpass=f=800,volumedetect');
    const afterDb = await measureMeanDb('atrim=2.6:2.9,asetpts=PTS-STARTPTS,highpass=f=800,volumedetect');
    t.diagnostic(`真实合成 audio: 1.45-1.75s=${sfxDb}dB, 2.6-2.9s=${afterDb}dB, duration=${info.duration}s`);
    assert.ok(sfxDb > -45, `音效时点应可听见: ${sfxDb}dB`);
    assert.ok(sfxDb > afterDb + 12, `音效应集中在 1.5s 附近: sfx=${sfxDb}dB after=${afterDb}dB`);
  } finally {
    realFf.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
