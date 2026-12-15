import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  MAX_LEDGER_ENTRIES,
  createLedger,
  estimateEventCredits,
} from '../miniapp/node/ledger.mjs';
import { VIDEO_TIERS } from '../miniapp/node/matrix-client.mjs';
import { createDeliveryHandlers } from '../miniapp/node/pipeline/delivery.mjs';
import {
  MAX_MULTI_SHOT_CLIPS,
  MAX_PROJECT_SHOTS,
  buildVoiceoverText,
  getJobPollAgeLimitMs,
  isJobPollExpired,
  patchJobRenderDuration,
} from '../miniapp/node/pipeline/helpers.mjs';
import { createVideoJobHandlers } from '../miniapp/node/pipeline/video-jobs.mjs';
import { normalizePostProduction } from '../miniapp/node/post-production.mjs';
import { createStore } from '../miniapp/node/store.mjs';

const noopLogger = { info() {}, warn() {}, error() {} };

async function waitFor(condition, { timeoutMs = 3000, intervalMs = 15 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await condition();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error('waitFor timeout');
}

function makeMediaStore(dir, overrides = {}) {
  const mediaDir = join(dir, 'media');
  return {
    mediaDirPath: () => mediaDir,
    getMeta: async (id) => (id ? { id, filePath: join(mediaDir, `${id}.mp4`), url: `/api/media/${id}` } : null),
    saveFromLocalPath: async () => ({ id: 'saved_media', url: '/api/media/saved_media' }),
    ...overrides,
  };
}

function makeVideoHandlers({ dir, store, ledger, overrides = {} }) {
  const calls = { submit: [], query: [], assemble: [], finalizeVideo: [], finalizeAssembled: [], synth: [], events: [], warns: [] };
  let submitSeq = 0;
  const mediaStore = overrides.mediaStore ?? makeMediaStore(dir);
  const matrix = {
    submitVideo: async (payload) => {
      calls.submit.push(payload);
      submitSeq += 1;
      return { taskId: `task_${submitSeq}`, model: payload.model };
    },
    queryVideo: async ({ taskId }) => {
      calls.query.push(taskId);
      return { state: 'done', media: { id: `clip_${taskId}`, url: `/api/media/clip_${taskId}` } };
    },
    ...overrides.matrix,
  };
  const ffmpeg = {
    checkAvailable: async () => ({ available: true }),
    checkCapabilities: async () => ({ xfade: false }),
    probe: async () => ({ duration: 2 }),
    ...overrides.ffmpeg,
  };
  const handlers = createVideoJobHandlers({
    context: {
      dataDir: dir,
      logger: { info() {}, error() {}, warn: (tag, payload) => calls.warns.push({ tag, payload }) },
    },
    store,
    mediaStore,
    matrix,
    ffmpeg,
    ledger,
    loadScenes: overrides.loadScenes ?? (async () => [{ id: 'ugc', name: '真实种草', defaultVoiceEmotion: 'happy', bgmMood: '' }]),
    updateJobProgress: async (jobId, progress, stageLabel, extra = {}) => {
      const updated = await store.updateJob(jobId, { progress, stageLabel, ...extra });
      calls.events.push({ event: 'job.updated', payload: { job: updated } });
      return updated;
    },
    uploadProjectImagesToProvider: overrides.uploadProjectImagesToProvider ?? (async () => ['https://cdn.example/p1.jpg']),
    uploadFrameUrl: overrides.uploadFrameUrl ?? (async () => 'https://cdn.example/frame.jpg'),
    synthesizeProjectAudio: overrides.synthesizeProjectAudio ?? (async (proj) => {
      calls.synth.push(proj);
      return {
        voiceMedia: { id: 'voice_1', url: '/api/media/voice_1' },
        bgmMedia: { id: 'bgm_1', url: '/api/media/bgm_1' },
        voiceText: buildVoiceoverText(proj.shots),
      };
    }),
    preparePostProductionAss: overrides.preparePostProductionAss ?? (async (proj) => ({
      cfg: normalizePostProduction(proj?.postProduction),
      assPath: null,
      cleanup: async () => {},
    })),
    assembleShotsToVideo: overrides.assembleShotsToVideo ?? (async (job, project) => {
      calls.assemble.push({ job, project });
      return { id: 'assembled_final', url: '/api/media/assembled_final' };
    }),
    finalizeJobWithVideo: overrides.finalizeJobWithVideo ?? (async (job, project, video, extra = {}) => {
      calls.finalizeVideo.push({ job, project, video, extra });
      return store.updateJob(job.id, {
        status: 'completed',
        progress: 100,
        outputVideo: { id: video.id, url: video.url },
        error: null,
      });
    }),
    finalizeAssembledJob: overrides.finalizeAssembledJob ?? (async (job, project, video, extra = {}) => {
      calls.finalizeAssembled.push({ job, project, video, extra });
      return store.updateJob(job.id, {
        status: 'completed',
        progress: 100,
        outputVideo: { id: video.id, url: video.url },
        error: null,
      });
    }),
    emit: (event, payload) => calls.events.push({ event, payload }),
    isDisposed: () => false,
  });
  return { handlers, calls, mediaStore, matrix, ffmpeg };
}

function makeDeliveryHandlers({ dir, store, ledger, overrides = {} }) {
  const calls = { tts: [], mux: [], concat: [], assemble: [], assembleVideos: [], finalizeVideo: [], finalizeAssembled: [], events: [], warns: [] };
  let ttsSeq = 0;
  const mediaStore = overrides.mediaStore ?? makeMediaStore(dir);
  const matrix = {
    synthesizeSpeech: async (args) => {
      calls.tts.push(args);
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
    context: {
      dataDir: dir,
      logger: { info() {}, error() {}, warn: (tag, payload) => calls.warns.push({ tag, payload }) },
    },
    store,
    mediaStore,
    matrix,
    ffmpeg,
    ledger,
    loadScenes: overrides.loadScenes ?? (async () => [{ id: 'ugc', name: '真实种草', defaultVoiceEmotion: 'happy', bgmMood: '' }]),
    updateScript: overrides.updateScript ?? (async (projectId, patch) => store.updateProject(projectId, (cur) => ({ ...cur, ...patch }))),
    updateJobProgress: async (jobId, progress, stageLabel, extra = {}) => {
      const updated = await store.updateJob(jobId, { progress, stageLabel, ...extra });
      calls.events.push({ event: 'job.updated', payload: { job: updated } });
      return updated;
    },
    synthesizeProjectAudio: overrides.synthesizeProjectAudio ?? (async () => ({
      voiceMedia: { id: 'voice_d', url: '/api/media/voice_d' },
      bgmMedia: null,
      voiceText: '',
    })),
    preparePostProductionAss: overrides.preparePostProductionAss ?? (async (proj) => ({
      cfg: normalizePostProduction(proj?.postProduction),
      assPath: null,
      cleanup: async () => {},
    })),
    renderProjectThumbnail: overrides.renderProjectThumbnail ?? (async () => ({ id: 'thumb_1', url: '/api/media/thumb_1' })),
    assembleShotsToVideo: overrides.assembleShotsToVideo ?? (async (job, project, opts = {}) => {
      calls.assembleVideos.push({ job, project, opts });
      return { id: 'delivery_assembled', url: '/api/media/delivery_assembled' };
    }),
    finalizeJobWithVideo: overrides.finalizeJobWithVideo ?? (async (job, project, video, extra = {}) => {
      calls.finalizeVideo.push({ job, project, video, extra });
      return store.updateJob(job.id, {
        status: 'completed',
        progress: 100,
        outputVideo: { id: video.id, url: video.url },
        error: null,
      });
    }),
    finalizeAssembledJob: overrides.finalizeAssembledJob ?? (async (job, project, video, extra = {}) => {
      calls.finalizeAssembled.push({ job, project, video, extra });
      return store.updateJob(job.id, {
        status: 'completed',
        progress: 100,
        outputVideo: { id: video.id, url: video.url },
        error: null,
      });
    }),
    withProjectStartLock: (projectId, fn) => fn(),
    emit: (event, payload) => calls.events.push({ event, payload }),
  });
  return { handlers, calls, mediaStore, matrix, ffmpeg };
}

function tierById(id) {
  return VIDEO_TIERS.find((t) => t.id === id) ?? VIDEO_TIERS[0];
}

function makeEightShotProject(overrides = {}) {
  return {
    id: 'proj_eight',
    productName: '八镜防晒衣',
    sceneId: 'ugc',
    tier: 'token_plan',
    ratio: '9:16',
    voiceId: 'voice_8',
    voiceEmotion: 'happy',
    shots: Array.from({ length: 8 }, (_, idx) => ({
      id: `shot_${idx + 1}`,
      order: idx + 1,
      seconds: 5,
      visualCn: `第${idx + 1}镜画面展示`,
      voiceover: `第${idx + 1}镜口播`,
      onScreenText: `卖点${idx + 1}`,
      clipSource: 'ai',
      clipStatus: 'idle',
      clipTaskId: null,
      clipError: null,
      clipMedia: null,
    })),
    ...overrides,
  };
}

test('pr16 ledger: patchEntry 仅更新耗时与备注、截断计数可查、零成本 ROI 不再 999、负数单价被拒', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-ledger-'));
  try {
    const ledger = createLedger(dir);
    const entry = await ledger.record({
      projectId: 'proj_patch',
      type: 'video_gen',
      tier: 'fast_h3_max',
      shotCount: 2,
      note: '初始备注',
    });
    assert.equal(entry.estimatedCredits, 4);
    assert.equal(entry.estimatedCostCny, 6);

    const patched = await ledger.patchEntry(entry.id, {
      renderDurationMs: 1234.6,
      note: '成片完成',
      estimatedCredits: 999,
      estimatedCostCny: 999,
      type: 'hack',
    });
    assert.equal(patched.renderDurationMs, 1235);
    assert.equal(patched.note, '成片完成');
    assert.equal(patched.estimatedCredits, 4);
    assert.equal(patched.estimatedCostCny, 6);
    assert.equal(patched.type, 'video_gen');
    assert.equal(await ledger.patchEntry('ldg_missing', { renderDurationMs: 1 }), null);
    assert.equal(await ledger.patchEntry('', { note: 'x' }), null);
    const entries = await ledger.listEntries({ projectId: 'proj_patch' });
    assert.equal(entries[0].renderDurationMs, 1235);
    assert.equal(entries[0].note, '成片完成');

    // 负数 / 非有限数单价必须被 400 拒绝
    for (const bad of [-5, Number.NaN, Number.POSITIVE_INFINITY, 'abc']) {
      await assert.rejects(
        () => ledger.record({ projectId: 'proj_patch', type: 'video_gen', tier: 'token_plan', creditPriceCny: bad }),
        (err) => err?.status === 400 && err?.code === 'INVALID_ARGUMENTS',
      );
    }
    assert.throws(
      () => createLedger(dir, { creditPriceCny: -1 }),
      (err) => err?.status === 400 && err?.code === 'INVALID_ARGUMENTS',
    );

    // 零成本 + GMV：ROI 返回 null + roiInfinite 标记，不再出现哨兵 999
    const freeLedger = createLedger(join(dir, 'free-ledger'));
    const free = await freeLedger.record({ projectId: 'proj_free', type: 'video_gen', tier: 'real_cut', shotCount: 3 });
    assert.equal(free.estimatedCredits, 0);
    assert.equal(free.estimatedCostCny, 0);
    const freeProject = { id: 'proj_free', title: '零成本项目', tier: 'real_cut', metrics: { gmv: 128, orders: 2 } };
    const cost = freeLedger.computeProjectCost(freeProject, await freeLedger.listEntries({ projectId: 'proj_free' }));
    assert.equal(cost.roi, null);
    assert.equal(cost.roiInfinite, true);
    assert.ok(!String(cost.tierAdvice).includes('999'));
    const zeroSummary = await freeLedger.getSummary([freeProject]);
    assert.equal(zeroSummary.overallRoi, null);
    assert.equal(zeroSummary.overallRoiInfinite, true);
    assert.equal(zeroSummary.truncatedCount, 0);
    assert.equal(zeroSummary.topRoiProjects[0].roiInfinite, true);

    // 历史截断：兼容旧数组格式，保留最近 MAX_LEDGER_ENTRIES 条并累计 truncatedCount
    const seeded = Array.from({ length: MAX_LEDGER_ENTRIES }, (_, idx) => ({
      id: `old_${idx}`,
      projectId: 'legacy',
      batchId: null,
      type: 'video_gen',
      tier: 'token_plan',
      estimatedCredits: 1,
      estimatedCostCny: 1.5,
      renderDurationMs: 0,
      note: '',
      createdAt: new Date(Date.now() - 1_000_000 + idx).toISOString(),
    }));
    await writeFile(join(dir, 'ledger.json'), JSON.stringify(seeded), 'utf8');
    const fresh = await ledger.record({ projectId: 'legacy', type: 'video_gen', tier: 'token_plan' });
    const after = await ledger.listEntries();
    assert.equal(after.length, MAX_LEDGER_ENTRIES);
    assert.equal(after[0].id, fresh.id);
    assert.equal(after.some((e) => e.id === `old_${MAX_LEDGER_ENTRIES - 1}`), false);
    const truncatedSummary = await ledger.getSummary([]);
    assert.equal(truncatedSummary.truncatedCount, 1);
    assert.equal(truncatedSummary.eventCount, MAX_LEDGER_ENTRIES);
    await ledger.patchEntry(fresh.id, { renderDurationMs: 4321 });
    assert.equal((await ledger.getSummary([])).truncatedCount, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 H2: 多镜轮询超时按提交片段数放大（每镜 15 分钟、至少 60 分钟，旧任务按 4 镜）', () => {
  assert.equal(MAX_PROJECT_SHOTS, 8);
  assert.equal(MAX_MULTI_SHOT_CLIPS, MAX_PROJECT_SHOTS);
  const now = Date.parse('2026-12-15T12:00:00Z');
  const ago = (ms) => new Date(now - ms).toISOString();

  // 旧 job 无 shotCount 按 4 镜 → 60 分钟
  assert.equal(getJobPollAgeLimitMs({ mode: 'multi_shot' }), 60 * 60_000);
  assert.equal(isJobPollExpired({ mode: 'multi_shot', createdAt: ago(59 * 60_000) }, now), false);
  assert.equal(isJobPollExpired({ mode: 'multi_shot', createdAt: ago(61 * 60_000) }, now), true);
  // 8 镜 → 120 分钟
  assert.equal(getJobPollAgeLimitMs({ mode: 'multi_shot', shotCount: 8 }), 120 * 60_000);
  assert.equal(isJobPollExpired({ mode: 'multi_shot', shotCount: 8, createdAt: ago(90 * 60_000) }, now), false);
  assert.equal(isJobPollExpired({ mode: 'multi_shot', shotCount: 8, createdAt: ago(119 * 60_000) }, now), false);
  assert.equal(isJobPollExpired({ mode: 'multi_shot', shotCount: 8, createdAt: ago(121 * 60_000) }, now), true);
  // 5 镜 → 75 分钟；1 镜仍保底 60 分钟
  assert.equal(getJobPollAgeLimitMs({ mode: 'multi_shot', shotCount: 5 }), 75 * 60_000);
  assert.equal(getJobPollAgeLimitMs({ mode: 'multi_shot', shotCount: 1 }), 60 * 60_000);
  // 单镜与重抽仍为 30 分钟
  assert.equal(getJobPollAgeLimitMs({ mode: 'single' }), 30 * 60_000);
  assert.equal(getJobPollAgeLimitMs({ mode: 'single_shot_reroll' }), 30 * 60_000);
  assert.equal(isJobPollExpired({ mode: 'single', createdAt: ago(31 * 60_000) }, now), true);
});

test('pr16 H2: 8 镜项目提交 8 个任务，配音、拼接、记账一致；重拼复用 8 镜配音', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-eight-'));
  try {
    const store = createStore(dir);
    const ledger = createLedger(dir);
    const project = makeEightShotProject({ latestJobId: 'job_eight' });
    await store.saveProject(project);
    const tier = tierById('token_plan');
    const scene = { id: 'ugc', name: '真实种草', defaultVoiceEmotion: 'happy', bgmMood: '' };

    // 模拟启动记账：8 镜 video_gen 按 8 个单镜额度记账，并把条目 id 写进 job
    const ledgerEntry = await ledger.record({
      projectId: project.id,
      type: 'video_gen',
      tier: tier.id,
      shotCount: 8,
      note: '视频生成任务 (multi_shot/token_plan)',
    });
    assert.equal(ledgerEntry.estimatedCredits, 8);
    assert.equal(ledgerEntry.estimatedCredits, estimateEventCredits({ type: 'video_gen', tier: tier.id, shotCount: 8 }));
    await store.saveJob({
      id: 'job_eight',
      projectId: project.id,
      tier: tier.id,
      model: tier.model,
      mode: 'multi_shot',
      productionMode: 'multi_shot',
      status: 'running',
      progress: 10,
      stageLabel: '',
      providerTaskId: null,
      shotTasks: [],
      ledgerEntryId: ledgerEntry.id,
      createdAt: new Date(Date.now() - 5000).toISOString(),
    });

    const assembleCalls = [];
    const { handlers, calls } = makeVideoHandlers({
      dir,
      store,
      ledger,
      overrides: {
        assembleShotsToVideo: async (job, proj) => {
          assembleCalls.push({ job, project: proj });
          return { id: 'final_eight', url: '/api/media/final_eight' };
        },
      },
    });

    await handlers.executeMultiShotSubmission('job_eight', project, scene, tier);

    assert.equal(calls.submit.length, 8, '应提交全部 8 个分镜任务');
    for (let idx = 0; idx < 8; idx += 1) {
      const visual = `第${idx + 1}镜画面展示`;
      assert.equal(calls.submit.filter((p) => String(p.prompt).includes(visual)).length, 1, `每个分镜只应提交一次：${visual}`);
    }
    const expectedVoice = Array.from({ length: 8 }, (_, idx) => `第${idx + 1}镜口播`).join('，');
    const savedJob = await store.getJob('job_eight');
    assert.equal(savedJob.status, 'polling');
    assert.equal(savedJob.shotCount, 8);
    assert.equal(savedJob.shotTasks.length, 8);
    assert.equal(savedJob.shotTasks.filter((t) => t.status === 'polling').length, 8);
    assert.equal(calls.synth.length, 1);
    assert.equal(calls.synth[0].shots.length, 8);
    assert.equal(savedJob.voiceMediaId, 'voice_1');
    assert.equal(savedJob.voiceText, expectedVoice);
    const savedProject = await store.getProject(project.id);
    assert.equal(savedProject.shots.length, 8);
    assert.ok(savedProject.shots.every((s) => s.clipStatus === 'polling' && Boolean(s.clipTaskId)));

    // 轮询 8 镜全部完成 → 拼接 8 镜 → 回写 renderDurationMs
    await handlers.pollMultiShotJob(savedJob);
    assert.equal(calls.query.length, 8);
    assert.equal(assembleCalls.length, 1);
    assert.equal(assembleCalls[0].project.shots.length, 8);
    assert.ok(assembleCalls[0].project.shots.every((s) => String(s.clipMedia?.id || '').startsWith('clip_task_')));
    assert.equal(calls.finalizeAssembled.length, 1);
    const completedJob = await store.getJob('job_eight');
    assert.equal(completedJob.status, 'completed');
    assert.equal(completedJob.outputVideo?.id, 'final_eight');
    assert.equal(completedJob.voiceText, expectedVoice);
    const genEntry = (await ledger.listEntries({ projectId: project.id })).find((e) => e.id === ledgerEntry.id);
    assert.equal(genEntry.estimatedCredits, 8);
    assert.ok(genEntry.renderDurationMs >= 4000, `renderDurationMs 应写回耗时，实际 ${genEntry.renderDurationMs}`);

    // 重拼（reassemble）复用 8 镜同一配音并拼接全部 8 镜
    const reassembled = await handlers.reassembleMultiShotUnlocked(project.id);
    await waitFor(async () => {
      const j = await store.getJob(reassembled.job.id);
      return j?.status === 'completed';
    });
    assert.equal(assembleCalls.length, 2);
    assert.equal(assembleCalls[1].project.shots.length, 8);
    assert.equal(assembleCalls[1].job.voiceMediaId, 'voice_1');
    assert.equal(assembleCalls[1].job.voiceText, expectedVoice);
    assert.equal(calls.synth.length, 1, '重拼时应复用已有 8 镜配音，不重复合成');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 H2: 分镜数超过 MAX_PROJECT_SHOTS 直接报错，不静默截断', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-limit-'));
  try {
    const store = createStore(dir);
    const ledger = createLedger(dir);
    const project = makeEightShotProject({
      id: 'proj_nine',
      shots: [
        ...makeEightShotProject().shots,
        {
          id: 'shot_9',
          order: 9,
          seconds: 5,
          visualCn: '第9镜画面展示',
          voiceover: '第9镜口播',
          onScreenText: '卖点9',
          clipSource: 'ai',
          clipStatus: 'idle',
          clipTaskId: null,
          clipError: null,
          clipMedia: null,
        },
      ],
    });
    await store.saveProject(project);
    await store.saveJob({
      id: 'job_nine',
      projectId: project.id,
      tier: 'token_plan',
      mode: 'multi_shot',
      productionMode: 'multi_shot',
      status: 'running',
      progress: 10,
      shotTasks: [],
    });
    const { handlers, calls } = makeVideoHandlers({ dir, store, ledger });
    await assert.rejects(
      () => handlers.executeMultiShotSubmission('job_nine', project, { id: 'ugc', name: '真实种草' }, tierById('token_plan')),
      (err) => /超过多镜生成上限 8 镜/.test(err.message) && err.status === 400 && err.code === 'INVALID_ARGUMENTS',
    );
    assert.equal(calls.submit.length, 0, '超出上限时不应提交任何分镜任务');
    assert.equal((await store.getJob('job_nine')).status, 'running');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 H2: pollMultiShotJob 超时文案按 8 镜实际限制显示 120 分钟', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-timeout-'));
  try {
    const store = createStore(dir);
    const ledger = createLedger(dir);
    const project = makeEightShotProject({ id: 'proj_timeout' });
    await store.saveProject(project);
    const oldCreatedAt = new Date(Date.now() - 121 * 60_000).toISOString();
    await store.saveJob({
      id: 'job_timeout',
      projectId: project.id,
      tier: 'token_plan',
      mode: 'multi_shot',
      productionMode: 'multi_shot',
      status: 'polling',
      progress: 62,
      shotCount: 8,
      providerModel: 'MiniMax-Hailuo-2.3',
      createdAt: oldCreatedAt,
      shotTasks: project.shots.map((s, idx) => ({
        shotId: s.id,
        order: s.order,
        seconds: s.seconds,
        taskId: `old_task_${idx + 1}`,
        model: 'MiniMax-Hailuo-2.3',
        clipSource: 'ai',
        status: 'polling',
        mediaId: null,
        mediaUrl: null,
        error: null,
        attempts: 0,
      })),
    });
    const { handlers } = makeVideoHandlers({
      dir,
      store,
      ledger,
      overrides: {
        matrix: {
          queryVideo: async () => ({ state: 'processing', providerStatus: 'processing' }),
        },
      },
    });
    const job = await store.getJob('job_timeout');
    await handlers.pollMultiShotJob(job);
    const failed = await store.getJob('job_timeout');
    assert.equal(failed.status, 'failed');
    assert.ok(failed.error.includes('120 分钟'), `超时文案应包含 120 分钟：${failed.error}`);
    assert.ok(failed.shotTasks.every((t) => t.status === 'failed' && t.error.includes('120 分钟')));
    const updatedProject = await store.getProject(project.id);
    assert.ok(updatedProject.shots.every((s) => s.clipStatus === 'failed'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 L2: 重抽耗时回写失败只记日志不影响主流程；无 ledgerEntryId 时跳过', async () => {
  const warns = [];
  const result = await patchJobRenderDuration({
    ledger: { patchEntry: async () => { throw new Error('disk full'); } },
    job: { id: 'job_x', ledgerEntryId: 'ldg_x', createdAt: new Date(Date.now() - 1000).toISOString() },
    logger: { warn: (tag, payload) => warns.push({ tag, payload }) },
  });
  assert.equal(result, null);
  assert.equal(warns.length, 1);
  assert.equal(warns[0].tag, 'ledger_patch_render_duration_failed');
  assert.equal(warns[0].payload.jobId, 'job_x');
  let called = false;
  const skipped = await patchJobRenderDuration({
    ledger: { patchEntry: async () => { called = true; return {}; } },
    job: { id: 'job_no_entry', createdAt: new Date().toISOString() },
    logger: noopLogger,
  });
  assert.equal(skipped, null);
  assert.equal(called, false);
});

test('pr16 L2: 单镜重抽记账 shot_regen 并按档位单镜成本、完成时回写耗时', async () => {
  assert.equal(estimateEventCredits({ type: 'shot_regen', tier: 'fast_h3_max', shotCount: 1 }), 2);
  assert.equal(estimateEventCredits({ type: 'shot_regen', tier: 'flagship_h3', shotCount: 1 }), 5);
  assert.equal(estimateEventCredits({ type: 'shot_regen', tier: 'real_cut', shotCount: 1 }), 0);

  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-reroll-'));
  try {
    const store = createStore(dir);
    const ledger = createLedger(dir);
    const shots = [
      {
        id: 'shot_1',
        order: 1,
        seconds: 4,
        visualCn: '展示面料',
        voiceover: '开场不闷汗',
        onScreenText: '',
        clipMedia: { id: 'clip_a', url: '/api/media/clip_a' },
        clipSource: 'ai',
        clipStatus: 'done',
      },
      {
        id: 'shot_2',
        order: 2,
        seconds: 4,
        visualCn: '展示细节',
        voiceover: '透气更清爽',
        onScreenText: '',
        clipMedia: { id: 'clip_b', url: '/api/media/clip_b' },
        clipSource: 'ai',
        clipStatus: 'done',
      },
    ];
    const project = {
      id: 'proj_reroll',
      productName: '重抽测试',
      sceneId: 'ugc',
      tier: 'fast_h3_max',
      ratio: '9:16',
      voiceId: 'v1',
      voiceEmotion: 'happy',
      latestJobId: 'job_prev',
      shots,
    };
    await store.saveProject(project);
    const voiceText = buildVoiceoverText(shots);
    await store.saveJob({
      id: 'job_prev',
      projectId: project.id,
      status: 'completed',
      voiceMediaId: 'voice_prev',
      voiceText,
      voiceSignature: `v1|happy|${voiceText}`,
      bgmMediaId: null,
    });

    const assembleCalls = [];
    const { handlers, calls } = makeVideoHandlers({
      dir,
      store,
      ledger,
      overrides: {
        synthesizeProjectAudio: async () => { throw new Error('复用配音时不应重新合成'); },
        assembleShotsToVideo: async (job, proj) => {
          assembleCalls.push({ job, project: proj });
          return { id: 'reroll_final', url: '/api/media/reroll_final' };
        },
      },
    });

    const { job } = await handlers.regenerateSingleShotUnlocked(project.id, 'shot_1');
    const regenEntries = (await ledger.listEntries({ projectId: project.id })).filter((e) => e.type === 'shot_regen');
    assert.equal(regenEntries.length, 1);
    assert.equal(regenEntries[0].tier, 'fast_h3_max');
    assert.equal(regenEntries[0].estimatedCredits, 2);
    assert.equal(regenEntries[0].estimatedCostCny, 3);
    assert.equal(job.ledgerEntryId, regenEntries[0].id);

    await waitFor(async () => (await store.getJob(job.id))?.status === 'polling');
    assert.equal(calls.submit.length, 1, '单镜重抽应只提交 1 个视频任务');
    await store.updateJob(job.id, { createdAt: new Date(Date.now() - 4000).toISOString() });

    const pollingJob = await store.getJob(job.id);
    await handlers.pollRerollJob(pollingJob);
    assert.equal(assembleCalls.length, 1);
    assert.equal(assembleCalls[0].project.shots.length, 2);
    assert.equal(
      assembleCalls[0].project.shots.find((s) => s.id === 'shot_1')?.clipMedia?.id,
      'clip_task_1',
    );
    const completed = await store.getJob(job.id);
    assert.equal(completed.status, 'completed');
    const patchedEntry = (await ledger.listEntries({ projectId: project.id })).find((e) => e.id === job.ledgerEntryId);
    assert.ok(patchedEntry, '重抽账本条目应存在');
    assert.ok(patchedEntry.renderDurationMs >= 3000, `重抽耗时未回写：${patchedEntry.renderDurationMs}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 L2: A/B 测款变体逐个记账 ab_variant（沿用零积分语义）且不改动现有返回结构', async () => {
  assert.equal(estimateEventCredits({ type: 'ab_variant', tier: 'flagship_h3' }), 0);
  assert.equal(estimateEventCredits({ type: 'ab_variants', tier: 'flagship_h3' }), 0);

  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-ab-'));
  try {
    const store = createStore(dir);
    const ledger = createLedger(dir);
    const project = {
      id: 'proj_ab',
      productName: 'AB测试商品',
      sceneId: 'ugc',
      tier: 'token_plan',
      ratio: '9:16',
      includeBgm: false,
      hooks: ['开头一：凉感开场', '开头二：防晒实测'],
      shots: [
        {
          id: 'shot_1',
          order: 1,
          seconds: 4,
          voiceover: '原口播',
          onScreenText: '',
          clipMedia: { id: 'clip_1', url: '/api/media/clip_1' },
          clipSource: 'ai',
          clipStatus: 'done',
        },
        {
          id: 'shot_2',
          order: 2,
          seconds: 4,
          voiceover: '面料细节',
          onScreenText: '',
          clipMedia: { id: 'clip_2', url: '/api/media/clip_2' },
          clipSource: 'ai',
          clipStatus: 'done',
        },
      ],
    };
    await store.saveProject(project);

    const abAssembleCalls = [];
    let variantSeq = 0;
    const { handlers, calls } = makeDeliveryHandlers({
      dir,
      store,
      ledger,
      overrides: {
        assembleShotsToVideo: async (job, proj, opts) => {
          variantSeq += 1;
          abAssembleCalls.push({ job, project: proj, opts });
          return { id: `ab_video_${variantSeq}`, url: `/api/media/ab_video_${variantSeq}` };
        },
      },
    });

    const { job } = await handlers.generateAbHookVariants(project.id, {});
    await waitFor(async () => {
      const latest = await store.getProject(project.id);
      const currentJob = await store.getJob(job.id);
      return latest?.abVariants?.length === 2 && currentJob?.status === 'completed';
    });

    assert.equal(abAssembleCalls.length, 2);
    assert.equal(abAssembleCalls[0].project.shots[0].voiceover, '凉感开场');
    assert.equal(abAssembleCalls[1].project.shots[0].voiceover, '防晒实测');
    assert.equal(calls.tts.length, 2);

    const abEntries = (await ledger.listEntries({ projectId: project.id })).filter((e) => e.type === 'ab_variant');
    assert.equal(abEntries.length, 2, '每个 A/B 变体各记一笔账');
    for (const entry of abEntries) {
      assert.equal(entry.tier, 'token_plan');
      assert.equal(entry.estimatedCredits, 0);
      assert.equal(entry.estimatedCostCny, 0);
      assert.ok(entry.note.includes('版本'));
      assert.ok(typeof entry.renderDurationMs === 'number' && entry.renderDurationMs >= 0);
    }
    assert.ok(abEntries.some((e) => e.note.includes('版本 A')));
    assert.ok(abEntries.some((e) => e.note.includes('版本 B')));
    const updatedProject = await store.getProject(project.id);
    assert.equal(updatedProject.abVariants.length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 L1: 实拍快剪、重渲染与本地化合成调用均透传 bgmFadeInSec / bgmFadeOutSec', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-bgm-'));
  try {
    const store = createStore(dir);
    const ledger = createLedger(dir);
    const scene = { id: 'ugc', name: '真实种草', defaultVoiceEmotion: 'happy', bgmMood: '' };

    // 1) video-jobs 实拍快剪 concatRealClips
    const realProject = {
      id: 'proj_real',
      productName: '实拍测试',
      sceneId: 'ugc',
      tier: 'real_cut',
      ratio: '9:16',
      duration: 10,
      realClips: [{ id: 'rc1' }, { id: 'rc2' }],
      shots: [{ id: 's1', order: 1, seconds: 4, voiceover: '实拍口播' }],
      postProduction: { bgmFadeInSec: 0.6, bgmFadeOutSec: 1.4 },
    };
    await store.saveProject(realProject);
    const realEntry = await ledger.record({ projectId: realProject.id, type: 'video_gen', tier: 'real_cut', shotCount: 1 });
    await store.saveJob({
      id: 'job_real',
      projectId: realProject.id,
      tier: 'real_cut',
      model: 'local-ffmpeg',
      mode: 'real_cut',
      productionMode: 'single',
      status: 'running',
      progress: 10,
      shotTasks: [],
      ledgerEntryId: realEntry.id,
      createdAt: new Date(Date.now() - 3000).toISOString(),
    });
    const concatCalls = [];
    const realHandles = makeVideoHandlers({
      dir,
      store,
      ledger,
      overrides: {
        ffmpeg: {
          concatRealClips: async (opts) => {
            concatCalls.push(opts);
            return opts.outputPath;
          },
        },
      },
    });
    await realHandles.handlers.executeJobSubmission('job_real', realProject, scene, tierById('real_cut'), 'single');
    assert.equal(concatCalls.length, 1);
    assert.equal(concatCalls[0].bgmFadeInSec, 0.6);
    assert.equal(concatCalls[0].bgmFadeOutSec, 1.4);
    assert.ok(concatCalls[0].voicePath && concatCalls[0].bgmPath);
    assert.equal((await store.getJob('job_real')).status, 'completed');
    const realLedger = (await ledger.listEntries({ projectId: realProject.id })).find((e) => e.id === realEntry.id);
    assert.ok(realLedger.renderDurationMs >= 2000, `实拍成片耗时未回写：${realLedger.renderDurationMs}`);

    // 2) delivery 重渲染实拍路径 concatRealClips
    const rerenderProject = {
      id: 'proj_rerender',
      productName: '重渲染测试',
      sceneId: 'ugc',
      tier: 'real_cut',
      ratio: '9:16',
      duration: 10,
      includeBgm: false,
      realClips: [{ id: 'rc1' }],
      shots: [{ id: 's1', order: 1, seconds: 4, voiceover: '重渲口播' }],
      postProduction: { bgmFadeInSec: 0.3, bgmFadeOutSec: 0.9 },
    };
    await store.saveProject(rerenderProject);
    const deliveryHandles = makeDeliveryHandlers({ dir, store, ledger });
    const { job: rerenderJob } = await deliveryHandles.handlers.rerenderPostProduction(rerenderProject.id, {});
    await waitFor(async () => (await store.getJob(rerenderJob.id))?.status === 'completed');
    assert.equal(deliveryHandles.calls.concat.length, 1);
    assert.equal(deliveryHandles.calls.concat[0].bgmFadeInSec, 0.3);
    assert.equal(deliveryHandles.calls.concat[0].bgmFadeOutSec, 0.9);
    assert.ok(deliveryHandles.calls.concat[0].voicePath);

    // 3) delivery 本地化 muxVideoWithAudio
    const localizeProject = {
      id: 'proj_loc',
      productName: '本地化测试',
      sceneId: 'ugc',
      tier: 'token_plan',
      ratio: '9:16',
      duration: 8,
      includeBgm: true,
      rawOutputVideo: { id: 'raw_loc', url: '/api/media/raw_loc' },
      shots: [{ id: 's1', order: 1, seconds: 4, voiceover: '中文口播', onScreenText: '卖点' }],
      publishCopy: { title: '标题' },
      postProduction: {
        bgmFadeInSec: 0.25,
        bgmFadeOutSec: 0.75,
        customBgmMedia: { id: 'bgm_loc', url: '/api/media/bgm_loc' },
      },
    };
    await store.saveProject(localizeProject);
    const locHandles = makeDeliveryHandlers({ dir, store, ledger });
    await locHandles.handlers.localizeProject(localizeProject.id, { targetLang: 'en' });
    assert.equal(locHandles.calls.mux.length, 1);
    assert.equal(locHandles.calls.mux[0].bgmFadeInSec, 0.25);
    assert.equal(locHandles.calls.mux[0].bgmFadeOutSec, 0.75);
    assert.ok(locHandles.calls.mux[0].voicePath && locHandles.calls.mux[0].bgmPath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
