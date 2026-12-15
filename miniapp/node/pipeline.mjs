import { randomUUID } from 'node:crypto';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { checkComplianceText, loadComplianceRules, normalizeComplianceConfig, normalizePlatform } from './compliance.mjs';
import { compileImagePrompt } from './creative-engine.mjs';
import { RATIO_DIMENSIONS, canApplyXfade } from './ffmpeg.mjs';
import { VIDEO_TIERS } from './matrix-client.mjs';
import {
  buildSubtitleCues,
  generateAssDocument,
  generateCoverCardAss,
  normalizePostProduction,
} from './post-production.mjs';
import { runVideoQc } from './qc.mjs';
import {
  VIDEO_POLL_MS,
  applyPacing,
  buildCombinedScriptText,
  buildVoiceoverText,
  effectiveShotDuration,
  extractJsonObject,
  isJobPollExpired,
  normalizeProductionMode,
  normalizeShot,
} from './pipeline/helpers.mjs';
import {
  IP_AVATAR_POSES,
  buildIpAvatarPrompt,
  decorateShotsForIpTalk,
  getIpAvatarStyle,
  normalizeIpAvatar,
} from './ip-avatar.mjs';
import { createAssetHandlers } from './pipeline/assets.mjs';
import { createDeliveryHandlers } from './pipeline/delivery.mjs';
import { createScriptHandlers } from './pipeline/scripts.mjs';
import { createVideoJobHandlers } from './pipeline/video-jobs.mjs';
import { runAutopilotCampaign as executeAutopilotCampaign } from './autopilot.mjs';
import { buildWinnerClonePayload, normalizeMetrics, summarizeAnalytics } from './metrics.mjs';
import { extractViralDna } from './viral-dna.mjs';
import { createLedger } from './ledger.mjs';

export { isJobPollExpired };

/**
 * Orchestrates product analysis, reference video remixing, beginner script generation,
 * SKU lock-frame generation, mixed AI+real multi-shot timeline, and persistent async video generation.
 *
 * v2.3: 模块化拆分 helpers / assets / delivery，并支持多镜时间线 AI 与实拍混剪。
 */
export function createPipeline({ context, store, mediaStore, matrix, uploader, ffmpeg }) {
  const sseClients = new Set();
  const ledger = createLedger(context.dataDir);
  let scenesCache = null;
  let presetsCache = null;
  let pollTimer = null;
  let bootTimer = null;
  let disposed = false;

  const startingProjects = new Set();

  async function assertNoActiveJob(projectId) {
    const jobs = await store.listJobs();
    const active = jobs.find((j) => j.projectId === projectId && (j.status === 'running' || j.status === 'polling'));
    if (active) {
      throw Object.assign(
        new Error('该项目已有正在进行的生成任务，请等待当前任务完成后再操作'),
        { code: 'CONFLICT', status: 409 },
      );
    }
  }

  async function withProjectStartLock(projectId, fn) {
    const key = String(projectId ?? '');
    if (startingProjects.has(key)) {
      throw Object.assign(
        new Error('该项目已有正在进行的生成任务，请等待当前任务完成后再操作'),
        { code: 'CONFLICT', status: 409 },
      );
    }
    startingProjects.add(key);
    try {
      await assertNoActiveJob(projectId);
      return await fn();
    } finally {
      startingProjects.delete(key);
    }
  }

  async function loadScenes() {
    if (scenesCache) return scenesCache;
    const raw = await readFile(join(context.pluginRoot, 'miniapp', 'templates', 'scenes.json'), 'utf8');
    scenesCache = JSON.parse(raw);
    return scenesCache;
  }

  async function loadPresets() {
    if (presetsCache) return presetsCache;
    const raw = await readFile(join(context.pluginRoot, 'miniapp', 'templates', 'presets.json'), 'utf8');
    presetsCache = JSON.parse(raw);
    return presetsCache;
  }

  function emit(event, payload) {
    const line = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(line);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function subscribeSse(res) {
    sseClients.add(res);
    return () => {
      sseClients.delete(res);
    };
  }

  async function runAgentJson(promptText) {
    if (!context.agent?.run) return null;
    try {
      const result = await context.agent.run({ text: promptText }, {
        onEvent(evt) {
          if (evt?.type === 'permission.requested' && context.agent?.reply) {
            // Do not auto-approve unexpected tools; deny safely so structured JSON turn finishes cleanly.
            void context.agent.reply({
              sessionId: evt.sessionId,
              requestId: evt.requestId,
              decision: 'deny',
            }).catch(() => {});
          }
        },
      });
      if (result?.status === 'finished' && result.text) {
        return extractJsonObject(result.text);
      }
      return null;
    } catch {
      return null;
    }
  }

  async function evaluateCompliance(project) {
    const rules = await loadComplianceRules(context.pluginRoot);
    const platform = normalizePlatform(project?.targetPlatform || 'douyin');
    const customLists = normalizeComplianceConfig(project?.complianceConfig);
    return checkComplianceText(buildCombinedScriptText(project), rules, { platform, ...customLists });
  }

  const scriptHandlers = createScriptHandlers({
    context,
    store,
    mediaStore,
    matrix,
    uploader,
    ffmpeg,
    loadScenes,
    loadPresets,
    evaluateCompliance,
    runAgentJson,
    emit,
  });

  const {
    createProject,
    analyzeProduct,
    applyCreativePitch,
    analyzeReferenceVideo,
    generateScript,
    updateScript,
    fixProjectCompliance,
    addShot,
    removeShot,
  } = scriptHandlers;

  async function uploadProjectImagesToProvider(project) {
    const urls = [];
    for (const item of (project.productMedia || []).slice(0, 9)) {
      const meta = await mediaStore.getMeta(item.id);
      if (!meta) continue;
      const uploaded = await uploader.upload(meta.filePath);
      if (uploaded?.url) urls.push(uploaded.url);
    }
    return urls;
  }

  /** 上传一张本地图片并返回可给厂商使用的 URL，失败返回空串。 */
  async function uploadFrameUrl(mediaId) {
    if (!mediaId) return '';
    const meta = await mediaStore.getMeta(mediaId);
    if (!meta) return '';
    const uploaded = await uploader.upload(meta.filePath);
    return uploaded?.url ?? '';
  }

  async function generateLockFrame(projectId, { slot = 'first' } = {}) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });

    const scenes = await loadScenes();
    const scene = scenes.find((s) => s.id === project.sceneId) ?? scenes[0];
    const targetSlot = slot === 'last' ? 'last' : 'first';
    const prompt = compileImagePrompt({
      project,
      scene,
      productDna: project.productDna ?? null,
      workflowOption: project.workflowChoice ?? null,
      slot: targetSlot,
    });

    const refUrls = await uploadProjectImagesToProvider(project);
    let savedImage;
    try {
      savedImage = await matrix.generateImage({
        prompt,
        ratio: project.ratio || '9:16',
        resolution: '2K',
        referenceImageUrls: refUrls,
        projectId,
      });
    } catch (err) {
      const isTimeout = err?.code === 'CONNECTOR_TIMEOUT' || err?.code === 'CONNECTOR_OUTCOME_UNKNOWN';
      if (!isTimeout) throw err;
      // Graceful fallback to 1K & at most 4 references so connector 30s window completes reliably.
      savedImage = await matrix.generateImage({
        prompt,
        ratio: project.ratio || '9:16',
        resolution: '1K',
        referenceImageUrls: refUrls.slice(0, 4),
        projectId,
      });
    }

    const frame = {
      id: savedImage.id,
      url: savedImage.url,
      prompt,
      createdAt: new Date().toISOString(),
    };
    const updated = await store.updateProject(projectId, (cur) => ({
      ...cur,
      ...(targetSlot === 'last' ? { endLockFrame: frame } : { lockFrame: frame }),
    }));
    emit('project.updated', { project: updated });
    return updated;
  }

  async function startVideoGenerationUnlocked(projectId, options = {}) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });

    const tierId = options.tier || project.tier || 'token_plan';
    const tier = VIDEO_TIERS.find((t) => t.id === tierId) ?? VIDEO_TIERS[0];
    const scenes = await loadScenes();
    const scene = scenes.find((s) => s.id === project.sceneId) ?? scenes[0];
    const productionMode = normalizeProductionMode(options.productionMode)
      || normalizeProductionMode(project.productionMode)
      || normalizeProductionMode(scene.recommendedProductionMode)
      || 'single';
    const jobMode = tier.id === 'real_cut' ? 'real_cut' : productionMode;

    const jobId = `job_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    void ledger.record({
      projectId,
      type: 'video_gen',
      tier: tier.id,
      shotCount: jobMode === 'multi_shot' ? Math.max(1, (project.shots || []).filter((s) => s.clipSource !== 'real').length) : 1,
      note: `视频生成任务 (${jobMode}/${tier.id})`,
    }).catch(() => {});

    const job = await store.saveJob({
      id: jobId,
      projectId,
      tier: tier.id,
      model: tier.model,
      mode: jobMode,
      productionMode,
      status: 'running',
      progress: 10,
      stageLabel: tier.id === 'real_cut' ? '正在准备实拍素材与配音...' : '正在准备素材并提交视频生成任务...',
      providerTaskId: null,
      error: null,
      fallbackSuggested: false,
      shotTasks: [],
      voiceMediaId: null,
      bgmMediaId: null,
      outputVideo: null,
      outputThumbnail: null,
    });

    await store.updateProject(projectId, (cur) => ({
      ...cur,
      tier: tier.id,
      productionMode,
      latestJobId: jobId,
    }));
    emit('job.updated', { job });

    // Execute submission asynchronously so HTTP/MCP calls return immediately.
    void executeJobSubmission(jobId, { ...project, productionMode }, scene, tier, productionMode).catch(async (err) => {
      const rawMsg = String(err?.message ?? err);
      const isCreditIssue = /402|balance|quota|额度|余额|credit/i.test(rawMsg);
      const friendlyMsg = isCreditIssue && tier.id !== 'token_plan'
        ? `当前账号的余额/高阶视频额度不足（${rawMsg}），建议一键切换为「省额度套餐版（Hailuo-2.3）」或「实拍快剪版」继续出片。`
        : rawMsg;
      const failedJob = await store.updateJob(jobId, {
        status: 'failed',
        progress: 100,
        stageLabel: '生成失败',
        error: friendlyMsg,
        fallbackSuggested: isCreditIssue && tier.id !== 'token_plan',
      });
      emit('job.updated', { job: failedJob });
      if (productionMode === 'multi_shot' && tier.id !== 'real_cut') {
        const updated = await store.updateProject(projectId, (cur) => ({
          ...cur,
          shots: (cur.shots || []).map((s) => (
            s.clipStatus === 'polling'
              ? { ...s, clipStatus: 'failed', clipError: friendlyMsg }
              : s
          )),
        }));
        if (updated) emit('project.updated', { project: updated });
      }
    });

    return job;
  }

  async function synthesizeProjectAudio(project, scene, jobId, { skipVoice = false, skipBgm = false } = {}) {
    const voiceText = buildVoiceoverText(project.shots);

    let voiceMedia = null;
    let bgmMedia = null;

    if (!skipVoice && voiceText) {
      try {
        await updateJobProgress(jobId, 40, '正在合成自然中文口播配音...');
        voiceMedia = await matrix.synthesizeSpeech({
          text: voiceText,
          voiceId: project.voiceId || 'male-qn-qingse',
          emotion: project.voiceEmotion || scene.defaultVoiceEmotion || 'happy',
          projectId: project.id,
        });
      } catch (err) {
        context.logger?.warn?.('tts_optional_skip', { message: err?.message });
      }
    }

    if (!skipBgm && project.includeBgm !== false) {
      const customBgmId = project.postProduction?.customBgmMedia?.id;
      if (customBgmId) {
        const customMeta = await mediaStore.getMeta(customBgmId).catch(() => null);
        if (customMeta) {
          bgmMedia = { id: customMeta.id, url: customMeta.url };
        }
      }
      if (!bgmMedia && scene.bgmMood) {
        try {
          await updateJobProgress(jobId, 52, '正在生成免版权电商背景音乐...');
          bgmMedia = await matrix.generateMusic({
            prompt: scene.bgmMood,
            projectId: project.id,
          });
        } catch (err) {
          context.logger?.warn?.('bgm_optional_skip', { message: err?.message });
        }
      }
    }

    return { voiceMedia, bgmMedia, voiceText };
  }

  async function updateJobProgress(jobId, progress, stageLabel, extra = {}) {
    const updated = await store.updateJob(jobId, { progress, stageLabel, ...extra });
    emit('job.updated', { job: updated });
    return updated;
  }

  async function preparePostProductionAss(
    project,
    {
      totalDuration = 0,
      shotDurations = [],
      transitionDuration = null,
      width = 720,
      height = 1280,
      maxCharsPerCue = 14,
      wordWrap = false,
      targetLang = '',
    } = {},
  ) {
    const cfg = normalizePostProduction(project?.postProduction);
    if (!cfg.subtitlesEnabled && !cfg.badgeEnabled) {
      return { cfg, assPath: null, cleanup: async () => {} };
    }
    const td = transitionDuration !== null && transitionDuration !== undefined
      ? Math.max(0, Number(transitionDuration) || 0)
      : (cfg.transition !== 'none' && shotDurations.length > 1 ? cfg.transitionDuration : 0);
    const cues = cfg.subtitlesEnabled
      ? buildSubtitleCues(project, { totalDuration, shotDurations, transitionDuration: td, maxCharsPerCue, wordWrap })
      : [];
    const assText = generateAssDocument({
      project,
      postProduction: cfg,
      cues,
      width,
      height,
      totalDuration: Math.max(2, Number(totalDuration) || Number(project?.duration) || 8),
      targetLang,
    });
    if (!assText) return { cfg, assPath: null, cleanup: async () => {} };
    const assPath = join(mediaStore.mediaDirPath(), `post_${randomUUID().slice(0, 8)}.ass`);
    await writeFile(assPath, assText, 'utf8');
    return {
      cfg,
      assPath,
      cleanup: () => unlink(assPath).catch(() => {}),
    };
  }

  async function renderProjectThumbnail(
    project,
    videoFilePath,
    { timestampSec = null, maxCharsPerCue = 10, wordWrap = false, targetLang = '' } = {},
  ) {
    const cfg = normalizePostProduction(project?.postProduction);
    const effectiveTs = timestampSec !== null && timestampSec !== undefined ? timestampSec : cfg.coverTimestamp;
    const dims = RATIO_DIMENSIONS[project?.ratio || '9:16'] ?? RATIO_DIMENSIONS['9:16'];
    const tempThumb = join(mediaStore.mediaDirPath(), `thumb_${randomUUID().slice(0, 8)}.jpg`);
    let coverAssPath = null;
    try {
      if (cfg.coverCardEnabled) {
        const assText = generateCoverCardAss({
          project,
          postProduction: cfg,
          width: dims.width,
          height: dims.height,
          maxCharsPerCue,
          wordWrap,
          targetLang,
        });
        coverAssPath = join(mediaStore.mediaDirPath(), `cover_${randomUUID().slice(0, 8)}.ass`);
        await writeFile(coverAssPath, assText, 'utf8');
        await ffmpeg.renderCoverCard({
          videoPath: videoFilePath,
          outputPath: tempThumb,
          assPath: coverAssPath,
          ratio: project?.ratio || '9:16',
          timestampSec: effectiveTs,
        });
      } else {
        await ffmpeg.extractThumbnail(videoFilePath, tempThumb, effectiveTs);
      }
      return await mediaStore.saveFromLocalPath(tempThumb, {
        filename: `${project?.productName || 'cover'}.jpg`,
        kind: 'image',
        projectId: project?.id ?? null,
      });
    } catch {
      return null;
    } finally {
      if (coverAssPath) await unlink(coverAssPath).catch(() => {});
      await unlink(tempThumb).catch(() => {});
    }
  }

  async function finalizeJobWithVideo(
    job,
    project,
    rawVideoMeta,
    { voiceMedia = null, bgmMedia = null, skipVisualPost = false, coverSourcePath = null } = {},
  ) {
    let finalVideo = rawVideoMeta;
    const ffStatus = await ffmpeg.checkAvailable();
    const postCfg = normalizePostProduction(project?.postProduction);
    const wmMeta = !skipVisualPost && postCfg.watermarkMedia?.id
      ? await mediaStore.getMeta(postCfg.watermarkMedia.id).catch(() => null)
      : null;
    const needsVisualPost = !skipVisualPost && (postCfg.subtitlesEnabled || postCfg.badgeEnabled || Boolean(wmMeta));
    const effectiveBgmId = bgmMedia?.id || (!skipVisualPost && project.includeBgm !== false ? postCfg.customBgmMedia?.id : null);
    const rawMeta = await mediaStore.getMeta(rawVideoMeta.id);

    if (ffStatus.available && rawMeta && (voiceMedia || effectiveBgmId || needsVisualPost)) {
      await updateJobProgress(
        job.id,
        85,
        needsVisualPost ? '正在烧录动态字幕、品牌水印角标并合成配音音乐...' : '正在用本地 FFmpeg 合成口播配音与背景音乐...',
      );
      const voiceMeta = voiceMedia ? await mediaStore.getMeta(voiceMedia.id) : null;
      const bgmMeta = effectiveBgmId ? await mediaStore.getMeta(effectiveBgmId) : null;
      let post = { cfg: postCfg, assPath: null, cleanup: async () => {} };
      if (needsVisualPost) {
        const rawProbe = await ffmpeg.probe(rawMeta.filePath).catch(() => ({ width: 0, height: 0, duration: 0 }));
        const dims = RATIO_DIMENSIONS[project.ratio || '9:16'] ?? RATIO_DIMENSIONS['9:16'];
        post = await preparePostProductionAss(project, {
          totalDuration: rawProbe.duration || Number(project.duration) || 8,
          width: rawProbe.width || dims.width,
          height: rawProbe.height || dims.height,
        });
      }
      const tempOut = join(mediaStore.mediaDirPath(), `mux_${randomUUID().slice(0, 8)}.mp4`);
      try {
        await ffmpeg.muxVideoWithAudio({
          videoPath: rawMeta.filePath,
          voicePath: voiceMeta?.filePath ?? null,
          bgmPath: bgmMeta?.filePath ?? null,
          outputPath: tempOut,
          assPath: post.assPath,
          bgmDucking: post.cfg.bgmDucking,
          voiceSpeed: post.cfg.voiceSpeed,
          normalizeLoudness: post.cfg.normalizeLoudness,
          watermarkPath: wmMeta?.filePath ?? null,
          watermarkPosition: post.cfg.watermarkPosition,
          watermarkOpacity: post.cfg.watermarkOpacity,
        });
        finalVideo = await mediaStore.saveFromLocalPath(tempOut, {
          filename: `${project.productName || '带货成片'}.mp4`,
          kind: 'video',
          projectId: project.id,
        });
      } finally {
        await post.cleanup();
        await unlink(tempOut).catch(() => {});
      }
    }

    let thumbMeta = null;
    if (ffStatus.available) {
      const finalFile = await mediaStore.getMeta(finalVideo.id);
      const cleanCoverSource = coverSourcePath || (!skipVisualPost ? rawMeta?.filePath : null) || finalFile?.filePath;
      if (cleanCoverSource) {
        thumbMeta = await renderProjectThumbnail(project, cleanCoverSource);
      }
    }

    let qcReport = null;
    try {
      const finalFile = await mediaStore.getMeta(finalVideo.id);
      if (finalFile?.filePath) {
        qcReport = await runVideoQc({ videoPath: finalFile.filePath, project, ffmpeg });
      }
    } catch {
      qcReport = null;
    }

    const completedJob = await store.updateJob(job.id, {
      status: 'completed',
      progress: 100,
      stageLabel: '成片已就绪，可预览与导出',
      outputVideo: { id: finalVideo.id, url: finalVideo.url },
      outputThumbnail: thumbMeta ? { id: thumbMeta.id, url: thumbMeta.url } : null,
      qcReport,
    });

    const updatedProject = await store.updateProject(project.id, (cur) => ({
      ...cur,
      outputVideo: { id: finalVideo.id, url: finalVideo.url, updatedAt: new Date().toISOString() },
      ...(skipVisualPost ? {} : { rawOutputVideo: { id: rawVideoMeta.id, url: rawVideoMeta.url } }),
      outputThumbnail: thumbMeta ? { id: thumbMeta.id, url: thumbMeta.url } : cur.outputThumbnail,
      qcReport,
    }));

    emit('job.updated', { job: completedJob });
    emit('project.updated', { project: updatedProject });
    return completedJob;
  }

  /** 多镜拼接成片后的收尾：抽缩略图、写 job / project、广播 SSE。 */
  async function finalizeAssembledJob(
    job,
    project,
    finalVideo,
    { stageLabel = '多镜成片已拼接完成，可预览与导出', coverSourcePath = null } = {},
  ) {
    const ffStatus = await ffmpeg.checkAvailable();
    let thumbMeta = null;
    if (ffStatus.available) {
      let cleanCoverSource = coverSourcePath;
      if (!cleanCoverSource) {
        const firstShot = [...(project.shots || [])]
          .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0))
          .find((s) => s.clipMedia?.id);
        if (firstShot?.clipMedia?.id) {
          const shotMeta = await mediaStore.getMeta(firstShot.clipMedia.id);
          if (shotMeta?.filePath) cleanCoverSource = shotMeta.filePath;
        }
      }
      const finalFile = cleanCoverSource ? null : await mediaStore.getMeta(finalVideo.id);
      const sourcePath = cleanCoverSource || finalFile?.filePath;
      if (sourcePath) {
        thumbMeta = await renderProjectThumbnail(project, sourcePath);
      }
    }

    let qcReport = null;
    try {
      const finalFile = await mediaStore.getMeta(finalVideo.id);
      if (finalFile?.filePath) {
        qcReport = await runVideoQc({ videoPath: finalFile.filePath, project, ffmpeg });
      }
    } catch {
      qcReport = null;
    }

    const completedJob = await store.updateJob(job.id, {
      status: 'completed',
      progress: 100,
      stageLabel,
      error: null,
      outputVideo: { id: finalVideo.id, url: finalVideo.url },
      outputThumbnail: thumbMeta ? { id: thumbMeta.id, url: thumbMeta.url } : null,
      qcReport,
    });

    const updatedProject = await store.updateProject(project.id, (cur) => ({
      ...cur,
      outputVideo: { id: finalVideo.id, url: finalVideo.url, updatedAt: new Date().toISOString() },
      outputThumbnail: thumbMeta ? { id: thumbMeta.id, url: thumbMeta.url } : cur.outputThumbnail,
      qcReport,
      shots: (cur.shots || []).map((s) => (
        s.clipMedia?.id && s.clipStatus !== 'done' ? { ...s, clipStatus: 'done', clipError: null } : s
      )),
    }));

    emit('job.updated', { job: completedJob });
    emit('project.updated', { project: updatedProject });
    return completedJob;
  }

  /** 按分镜顺序取出本地素材，调用 ffmpeg 拼成一条成片并入库。 */
  async function assembleShotsToVideo(job, project, { silentProgress = false, filenamePrefix = '' } = {}) {
    const ffStatus = await ffmpeg.checkAvailable();
    if (!ffStatus.available) {
      throw new Error('本机未检测到 ffmpeg，无法拼接多镜成片，请安装 ffmpeg 或改用单镜模式');
    }
    const ordered = [...(project.shots || [])]
      .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
    const activeShots = [];
    const clipPaths = [];
    const shotDurations = [];
    const shotTrims = [];
    for (const shot of ordered) {
      if (!shot.clipMedia?.id) continue;
      const meta = await mediaStore.getMeta(shot.clipMedia.id);
      if (!meta) continue;
      activeShots.push(shot);
      clipPaths.push(meta.filePath);
      shotDurations.push(effectiveShotDuration(shot));
      shotTrims.push({ start: Number(shot.trimStart) || 0, end: shot.trimEnd ?? null });
    }
    if (!clipPaths.length) throw new Error('没有可用的分镜视频素材，无法拼接成片');

    const customBgmId = project.includeBgm !== false ? project.postProduction?.customBgmMedia?.id : null;
    const wmId = project.postProduction?.watermarkMedia?.id || null;
    const [caps, probes, voiceMeta, bgmMeta, wmMeta] = await Promise.all([
      ffmpeg.checkCapabilities(),
      Promise.all(clipPaths.map((p) => ffmpeg.probe(p).catch(() => ({ duration: 0 })))),
      job.voiceMediaId ? mediaStore.getMeta(job.voiceMediaId) : Promise.resolve(null),
      (customBgmId || job.bgmMediaId) ? mediaStore.getMeta(customBgmId || job.bgmMediaId) : Promise.resolve(null),
      wmId ? mediaStore.getMeta(wmId) : Promise.resolve(null),
    ]);
    const effectiveDurations = shotDurations.map((sec, idx) => {
      const actual = Number(probes[idx]?.duration) || 0;
      const trim = shotTrims[idx];
      const trimStart = Math.max(0, Number(trim?.start) || 0);
      const rawEnd = trim?.end !== undefined && trim?.end !== null && trim?.end !== '' ? Number(trim.end) : 0;
      const trimEnd = Number.isFinite(rawEnd) && rawEnd > trimStart ? rawEnd : 0;
      if (trimEnd > trimStart) {
        const clampedEnd = actual > 0 ? Math.min(trimEnd, actual) : trimEnd;
        const clampedStart = Math.min(trimStart, Math.max(0, clampedEnd - 0.2));
        return Math.max(0.2, clampedEnd - clampedStart);
      }
      if (trimStart > 0) {
        const clampedStart = actual > 0 ? Math.min(trimStart, Math.max(0, actual - 0.2)) : trimStart;
        const availAfterStart = actual > 0 ? Math.max(0.2, actual - clampedStart) : 0;
        if (sec > 0) return availAfterStart > 0 ? Math.min(sec, availAfterStart) : sec;
        return availAfterStart;
      }
      return sec > 0 && actual > 0 ? Math.min(sec, actual) : (sec > 0 ? sec : actual);
    });
    const postCfg = normalizePostProduction(project?.postProduction);
    const xfadeApplied = canApplyXfade({
      clipDurations: effectiveDurations,
      transition: postCfg.transition,
      transitionDuration: postCfg.transitionDuration,
      hasXfade: caps.xfade,
    });
    const effectiveTd = xfadeApplied ? postCfg.transitionDuration : 0;
    const estTotal = Math.max(
      1,
      effectiveDurations.reduce((sum, sec) => sum + sec, 0) - effectiveTd * Math.max(0, effectiveDurations.length - 1),
    );
    const dims = RATIO_DIMENSIONS[project.ratio || '9:16'] ?? RATIO_DIMENSIONS['9:16'];
    const post = await preparePostProductionAss(
      { ...project, shots: activeShots },
      {
        totalDuration: estTotal,
        shotDurations: effectiveDurations,
        transitionDuration: effectiveTd,
        width: dims.width,
        height: dims.height,
      },
    );
    const tempOut = join(mediaStore.mediaDirPath(), `multi_${randomUUID().slice(0, 8)}.mp4`);
    let finalVideo;
    try {
      if (!silentProgress) {
        await updateJobProgress(job.id, 90, `正在把 ${clipPaths.length} 段分镜转场拼接并烧录字幕角标...`);
      }
      await ffmpeg.assembleMultiShotVideo({
        clipPaths,
        voicePath: voiceMeta?.filePath ?? null,
        bgmPath: bgmMeta?.filePath ?? null,
        outputPath: tempOut,
        ratio: project.ratio || '9:16',
        shotDurations,
        shotTrims,
        assPath: post.assPath,
        transition: post.cfg.transition,
        transitionDuration: post.cfg.transitionDuration,
        bgmDucking: post.cfg.bgmDucking,
        voiceSpeed: post.cfg.voiceSpeed,
        normalizeLoudness: post.cfg.normalizeLoudness,
        watermarkPath: wmMeta?.filePath ?? null,
        watermarkPosition: post.cfg.watermarkPosition,
        watermarkOpacity: post.cfg.watermarkOpacity,
      });
      finalVideo = await mediaStore.saveFromLocalPath(tempOut, {
        filename: `${filenamePrefix || project.productName || '带货成片'}.mp4`,
        kind: 'video',
        projectId: project.id,
      });
    } finally {
      await post.cleanup();
      await unlink(tempOut).catch(() => {});
    }
    return finalVideo;
  }

  const videoJobHandlers = createVideoJobHandlers({
    context,
    store,
    mediaStore,
    matrix,
    ffmpeg,
    loadScenes,
    updateJobProgress,
    uploadProjectImagesToProvider,
    uploadFrameUrl,
    synthesizeProjectAudio,
    preparePostProductionAss,
    assembleShotsToVideo,
    finalizeJobWithVideo,
    finalizeAssembledJob,
    emit,
    isDisposed: () => disposed,
  });

  const {
    executeJobSubmission,
    regenerateSingleShotUnlocked,
    reassembleMultiShotUnlocked,
    pollPendingJobsOnce,
  } = videoJobHandlers;

  async function restore() {
    disposed = false;
    // Clean up orphaned `running` jobs interrupted by process restart so UI never stays stuck.
    const jobs = await store.listJobs();
    const orphaned = jobs.filter((j) => j.status === 'running');
    for (const job of orphaned) {
      const failedJob = await store.updateJob(job.id, {
        status: 'failed',
        progress: 100,
        stageLabel: '服务重启中断',
        error: '服务重启导致该任务中断，请点击重新生成',
      });
      if (failedJob) emit('job.updated', { job: failedJob });
      if (job.projectId) {
        const cleanedProject = await store.updateProject(job.projectId, (cur) => ({
          ...cur,
          shots: (cur.shots || []).map((s) => (
            s.clipStatus === 'polling' && !s.clipTaskId
              ? { ...s, clipStatus: 'idle', clipError: null }
              : s
          )),
        }));
        if (cleanedProject) emit('project.updated', { project: cleanedProject });
      }
    }

    const resumedAt = new Date().toISOString();
    for (const job of jobs.filter((j) => j.status === 'polling')) {
      await store.updateJob(job.id, { pollResumedAt: resumedAt });
    }

    if (!pollTimer) {
      pollTimer = setInterval(() => {
        if (!disposed) void pollPendingJobsOnce();
      }, VIDEO_POLL_MS);
    }
    // Kick one non-blocking poll soon after restart so pending jobs resume immediately.
    if (bootTimer) clearTimeout(bootTimer);
    bootTimer = setTimeout(() => {
      bootTimer = null;
      if (!disposed) void pollPendingJobsOnce();
    }, 800);
    bootTimer.unref?.();
  }

  function dispose() {
    disposed = true;
    if (bootTimer) {
      clearTimeout(bootTimer);
      bootTimer = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    for (const res of sseClients) {
      try {
        res.end();
      } catch {
        // Ignore SSE close errors.
      }
    }
    sseClients.clear();
  }

  function startVideoGeneration(projectId, options = {}) {
    return withProjectStartLock(projectId, () => startVideoGenerationUnlocked(projectId, options));
  }

  function regenerateSingleShot(projectId, shotId, opts = {}) {
    return withProjectStartLock(projectId, () => regenerateSingleShotUnlocked(projectId, shotId, opts));
  }


  /** 阶段二：分镜拖拽/上下移重排 */
  async function reorderShots(projectId, shotIds) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });
    const shots = Array.isArray(project.shots) ? project.shots : [];
    if (!Array.isArray(shotIds) || shotIds.length !== shots.length) {
      throw Object.assign(new Error('shotIds 必须包含项目全部分镜 ID'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const byId = new Map(shots.map((s) => [s.id, s]));
    const seen = new Set();
    const reordered = [];
    for (const sid of shotIds) {
      const id = String(sid || '');
      if (seen.has(id) || !byId.has(id)) {
        throw Object.assign(new Error(`无效或重复的分镜 ID：${id}`), { code: 'INVALID_ARGUMENTS', status: 400 });
      }
      seen.add(id);
      reordered.push(normalizeShot(byId.get(id), reordered.length));
    }
    const paced = applyPacing(reordered);
    const saved = await store.updateProject(projectId, (cur) => ({
      ...cur,
      shots: paced.shots,
      pacing: paced.pacing,
    }));
    emit('project.updated', { project: saved });
    return saved;
  }

  /** 阶段二：单镜入点/出点轻量裁剪 */
  async function trimShot(projectId, shotId, { trimStart = 0, trimEnd = null } = {}) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });
    const shots = Array.isArray(project.shots) ? project.shots : [];
    if (!shots.some((s) => s.id === shotId)) {
      throw Object.assign(new Error(`分镜 ${shotId} 不存在`), { code: 'NOT_FOUND' });
    }
    const start = Number(trimStart ?? 0);
    if (!Number.isFinite(start) || start < 0) {
      throw Object.assign(new Error('裁剪入点 trimStart 必须为非负数字'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const end = trimEnd === null || trimEnd === undefined || trimEnd === '' ? null : Number(trimEnd);
    if (end !== null && (!Number.isFinite(end) || end <= start)) {
      throw Object.assign(new Error('裁剪出点 trimEnd 必须大于入点 trimStart'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const nextShots = shots.map((s, idx) => (
      s.id === shotId ? normalizeShot({ ...s, trimStart: start, trimEnd: end }, idx) : normalizeShot(s, idx)
    ));
    const paced = applyPacing(nextShots);
    const saved = await store.updateProject(projectId, (cur) => ({
      ...cur,
      shots: paced.shots,
      pacing: paced.pacing,
    }));
    emit('project.updated', { project: saved });
    return saved;
  }

  /** v2.3：为指定分镜挂载本地实拍片段，实现 AI + 实拍混合多镜时间线 */
  async function attachRealClipToShot(projectId, shotId, input = {}) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND', status: 404 });
    const shots = Array.isArray(project.shots) ? project.shots : [];
    const targetShot = shots.find((s) => s.id === shotId);
    if (!targetShot) throw Object.assign(new Error(`分镜 ${shotId} 不存在`), { code: 'NOT_FOUND', status: 404 });

    const mediaId = String(input?.mediaId || input?.media?.id || input?.id || '').trim();
    if (!mediaId) {
      throw Object.assign(new Error('请提供已上传实拍视频的 mediaId'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const meta = await mediaStore.getMeta(mediaId);
    if (!meta) {
      throw Object.assign(new Error(`未找到媒体文件：${mediaId}`), { code: 'NOT_FOUND', status: 404 });
    }
    if (meta.kind && meta.kind !== 'video') {
      throw Object.assign(new Error('只能为分镜挂载视频类型的实拍素材'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }

    const clipMedia = {
      id: meta.id,
      url: meta.url || `/api/media/${meta.id}`,
      filename: meta.filename || input?.media?.filename || '',
    };
    const nextShots = shots.map((s, idx) => (
      s.id === shotId
        ? normalizeShot({
            ...s,
            clipMedia,
            clipSource: 'real',
            clipStatus: 'done',
            clipTaskId: null,
            clipError: null,
          }, idx)
        : normalizeShot(s, idx)
    ));
    const paced = applyPacing(nextShots);
    const updated = await store.updateProject(projectId, (cur) => ({
      ...cur,
      productionMode: 'multi_shot',
      shots: paced.shots,
      pacing: paced.pacing,
    }));
    emit('project.updated', { project: updated });
    const updatedShot = (updated?.shots || []).find((s) => s.id === shotId) || null;
    return { ok: true, project: updated, shot: updatedShot };
  }

  function reassembleMultiShot(projectId) {
    return withProjectStartLock(projectId, () => reassembleMultiShotUnlocked(projectId));
  }

  const assetHandlers = createAssetHandlers({
    store,
    mediaStore,
    loadScenes,
    updateScript,
    emit,
  });

  const deliveryHandlers = createDeliveryHandlers({
    context,
    store,
    mediaStore,
    matrix,
    ffmpeg,
    loadScenes,
    updateScript,
    updateJobProgress,
    synthesizeProjectAudio,
    preparePostProductionAss,
    renderProjectThumbnail,
    assembleShotsToVideo,
    finalizeJobWithVideo,
    finalizeAssembledJob,
    withProjectStartLock,
    emit,
  });

  /**
   * v2.4 数字人 IP 工坊：基于用户上传的 1-4 张真人照片调用 H3 Image 生成形神兼备的网感定妆候选图，
   * 可选直接保存为可复用 `model` 资产（数字人 IP 档案）。
   */
  async function generateIpAvatar(input = {}) {
    const sourceMediaIds = Array.isArray(input.sourceMediaIds)
      ? input.sourceMediaIds.map((id) => String(id || '').trim()).filter(Boolean).slice(0, 4)
      : [];
    const sourcePhotos = [];
    const refUrls = [];
    for (const mid of sourceMediaIds) {
      const meta = await mediaStore.getMeta(mid);
      if (!meta || meta.kind !== 'image') continue;
      sourcePhotos.push({
        id: meta.id,
        kind: meta.kind,
        filename: meta.filename,
        mimeType: meta.mimeType,
        bytes: meta.bytes,
        url: meta.url || `/api/media/${meta.id}`,
      });
      const uploadedUrl = await uploadFrameUrl(meta.id);
      if (uploadedUrl) refUrls.push(uploadedUrl);
    }
    if (!sourcePhotos.length || !refUrls.length) {
      throw Object.assign(new Error('请先上传至少 1 张有效的本人照片'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }

    let voiceSampleMedia = null;
    if (input.voiceSampleMediaId) {
      const vm = await mediaStore.getMeta(String(input.voiceSampleMediaId).trim());
      if (!vm || vm.kind !== 'audio') {
        throw Object.assign(new Error('音色样本必须是已上传的音频文件'), { code: 'INVALID_ARGUMENTS', status: 400 });
      }
      voiceSampleMedia = {
        id: vm.id,
        kind: vm.kind,
        filename: vm.filename,
        mimeType: vm.mimeType,
        bytes: vm.bytes,
        url: vm.url || `/api/media/${vm.id}`,
      };
    }

    const style = getIpAvatarStyle(input.styleId || 'studio_founder');
    const ratio = String(input.ratio || '9:16').trim();
    const generatePosePack = Boolean(input.generatePosePack);
    const validPoses = new Set(IP_AVATAR_POSES.map((p) => p.id));
    const singlePose = validPoses.has(input.pose) ? input.pose : 'talking_head';
    const plan = generatePosePack
      ? IP_AVATAR_POSES.map((p, idx) => ({ pose: p.id, poseLabel: p.label, variantIndex: idx }))
      : Array.from(
          { length: Math.min(3, Math.max(1, Number(input.count) || 2)) },
          (_, idx) => ({ pose: singlePose, poseLabel: IP_AVATAR_POSES.find((p) => p.id === singlePose)?.label || singlePose, variantIndex: idx }),
        );

    const candidates = [];
    const posePack = {};
    for (const item of plan) {
      const prompt = buildIpAvatarPrompt({
        styleId: style.id,
        personaNotes: input.personaNotes || '',
        appearanceNotes: input.appearanceNotes || '',
        pose: item.pose,
        ratio,
        variantIndex: item.variantIndex,
      });
      const img = await matrix.generateImage({
        prompt,
        ratio,
        resolution: '2K',
        referenceImageUrls: refUrls,
        projectId: input.projectId || 'ip_avatars',
      });
      const cand = {
        id: img.id,
        kind: 'image',
        filename: img.filename,
        mimeType: img.mimeType,
        bytes: img.bytes,
        url: img.url || `/api/media/${img.id}`,
        styleId: style.id,
        styleLabel: style.label,
        pose: item.pose,
        poseLabel: item.poseLabel,
        variantIndex: item.variantIndex,
      };
      candidates.push(cand);
      if (generatePosePack && !posePack[item.pose]) {
        posePack[item.pose] = cand;
      }
    }

    const pickIdx = Math.min(candidates.length - 1, Math.max(0, Number(input.selectedIndex) || 0));
    const primaryMedia = generatePosePack ? (posePack.talking_head ?? candidates[0]) : candidates[pickIdx];
    const secondaryMedia = generatePosePack
      ? (posePack.holding_product ?? candidates[1] ?? null)
      : (candidates[pickIdx === 0 ? 1 : 0] ?? null);
    if (!generatePosePack && primaryMedia) {
      posePack[singlePose] = primaryMedia;
      if (secondaryMedia && singlePose === 'talking_head') {
        posePack.holding_product = secondaryMedia;
      }
    }

    let asset = null;
    if (input.saveAsAsset !== false && candidates.length) {
      asset = await assetHandlers.saveAsset({
        type: 'model',
        name: String(input.name || `${style.label} · 我的数字人IP`).trim(),
        styleId: style.id,
        style: style.label,
        personaNotes: input.personaNotes || '',
        appearanceNotes: input.appearanceNotes || '',
        catchphrases: input.catchphrases || [],
        voiceId: input.voiceId || 'male-qn-qingse',
        voiceEmotion: input.voiceEmotion || 'happy',
        avatarMedia: primaryMedia,
        secondaryPoseMedia: secondaryMedia,
        posePack,
        sourcePhotos,
        voiceSampleMedia,
        isDigitalHuman: true,
      });
    }

    return {
      ok: true,
      style,
      generatePosePack,
      posePack: asset?.payload?.posePack ?? posePack,
      candidates,
      sourcePhotos,
      voiceSampleMedia,
      asset,
    };
  }

  /**
   * 将数字人 IP 档案绑定到项目，可选自动为分镜注入 IP 口播 + A/B-Roll 防站桩运镜提示。
   */
  async function bindIpAvatar(projectId, input = {}) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });

    let ipAvatar = null;
    let boundAsset = null;
    if (input.assetId) {
      const targetAsset = await store.getAsset(input.assetId);
      if (!targetAsset) {
        throw Object.assign(new Error('数字人 IP 资产不存在'), { code: 'NOT_FOUND', status: 404 });
      }
      if (targetAsset.type !== 'model') {
        throw Object.assign(new Error('仅支持绑定数字人/出镜人设（model）类型资产'), { code: 'INVALID_ARGUMENTS', status: 400 });
      }
      const tp = targetAsset.payload || {};
      const hasDigitalMedia = Boolean(
        tp.avatarMedia?.id
        || tp.posePack?.talking_head?.id
        || tp.posePack?.holding_product?.id
        || tp.posePack?.side_interact?.id,
      );
      if (tp.isDigitalHuman === false || !hasDigitalMedia) {
        throw Object.assign(new Error('该出镜人设资产缺少数字人定妆照，请先生成数字人 IP 定妆照后再绑定'), {
          code: 'INVALID_ARGUMENTS',
          status: 400,
        });
      }
      const res = await assetHandlers.applyAssetToProject(projectId, input.assetId);
      boundAsset = res.asset;
      ipAvatar = res.project?.ipAvatar ?? null;
    } else if (input.ipAvatar && typeof input.ipAvatar === 'object') {
      ipAvatar = normalizeIpAvatar(input.ipAvatar);
      if (ipAvatar.avatarMedia?.id && !(await mediaStore.getMeta(ipAvatar.avatarMedia.id))) {
        throw Object.assign(new Error('数字人定妆照媒体不存在'), { code: 'INVALID_ARGUMENTS', status: 400 });
      }
      if (ipAvatar.voiceSampleMedia?.id && !(await mediaStore.getMeta(ipAvatar.voiceSampleMedia.id))) {
        throw Object.assign(new Error('数字人音色样本媒体不存在'), { code: 'INVALID_ARGUMENTS', status: 400 });
      }
      const patch = {
        ipAvatar,
        voiceId: ipAvatar.voiceId || project.voiceId,
        voiceEmotion: ipAvatar.voiceEmotion || project.voiceEmotion,
      };
      if (ipAvatar.avatarMedia) patch.lockFrame = ipAvatar.avatarMedia;
      if (ipAvatar.appearanceNotes || ipAvatar.personaNotes) {
        patch.modelAppearanceNotes = [ipAvatar.appearanceNotes, ipAvatar.personaNotes].filter(Boolean).join('；');
      }
      await updateScript(projectId, patch);
    } else {
      throw Object.assign(new Error('请提供 assetId 或 ipAvatar 对象'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }

    let latest = await store.getProject(projectId);
    if (input.applyAbRoll && ipAvatar && Array.isArray(latest?.shots) && latest.shots.length) {
      const decorated = decorateShotsForIpTalk(latest.shots, ipAvatar, latest.productName);
      latest = await updateScript(projectId, { shots: decorated });
    }

    return { ok: true, project: latest, asset: boundAsset, ipAvatar: latest?.ipAvatar ?? ipAvatar };
  }

  async function getAnalyticsSummary() {
    const [projects, scenes] = await Promise.all([store.listProjects(), loadScenes()]);
    const summary = summarizeAnalytics(projects, scenes);
    const viralDna = extractViralDna(projects, scenes);
    return { ok: true, summary, viralDna };
  }

  async function getViralDna() {
    const [projects, scenes] = await Promise.all([store.listProjects(), loadScenes()]);
    return { ok: true, viralDna: extractViralDna(projects, scenes) };
  }

  async function getLedgerSummary() {
    const projects = await store.listProjects();
    return ledger.getSummary(projects);
  }

  async function getProjectCost(projectId) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND', status: 404 });
    const entries = await ledger.listEntries({ projectId });
    return { ok: true, cost: ledger.computeProjectCost(project, entries), entries };
  }

  async function recordLedgerEntry(input = {}) {
    const entry = await ledger.record(input);
    return { ok: true, entry };
  }

  async function updateProjectMetrics(projectId, input = {}) {
    const project = await store.getProject(projectId);
    if (!project) {
      throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND', status: 404 });
    }
    const metrics = normalizeMetrics(input, project.metrics);
    const updated = await store.updateProject(projectId, (cur) => ({ ...cur, metrics }));
    emit('project.updated', { project: updated });
    return { ok: true, metrics, project: updated };
  }

  async function cloneWinnerProject(projectId, { variantTag = '' } = {}) {
    const project = await store.getProject(projectId);
    if (!project) {
      throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND', status: 404 });
    }
    const payload = buildWinnerClonePayload(project, { variantTag });
    const created = await createProject(payload);
    const patch = {
      mode: payload.mode || created.mode,
      includeBgm: payload.includeBgm !== false,
      realClips: Array.isArray(payload.realClips) ? payload.realClips : [],
      referenceVideo: payload.referenceVideo ?? null,
      lockFrame: payload.lockFrame ?? null,
      endLockFrame: payload.endLockFrame ?? null,
      ipAvatar: payload.ipAvatar ?? created.ipAvatar ?? null,
      clonedFromProjectId: payload.clonedFromProjectId,
      clonedWinningVariant: payload.clonedWinningVariant,
    };
    if (Array.isArray(payload.hooks) && payload.hooks.length) {
      patch.hooks = payload.hooks;
      patch.selectedHookIndex = payload.selectedHookIndex ?? 0;
    }
    if (Array.isArray(payload.shots) && payload.shots.length) {
      patch.shots = payload.shots;
    }
    if (payload.publishCopy) {
      patch.publishCopy = payload.publishCopy;
    }
    if (payload.postProduction) {
      patch.postProduction = normalizePostProduction(payload.postProduction);
    }
    const hydrated = await updateScript(created.id, patch);
    emit('project.updated', { project: hydrated });
    return { ok: true, project: hydrated, sourceProjectId: projectId, variantTag: payload.clonedWinningVariant };
  }

  async function cloneProject(projectId, { title = '' } = {}) {
    const project = await store.getProject(projectId);
    if (!project) {
      throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND', status: 404 });
    }
    const newId = `proj_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    const cloneTitle = String(title ?? '').trim() || `${project.title || project.productName || '未命名项目'}（副本）`;
    const cloned = {
      ...project,
      id: newId,
      title: cloneTitle,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      latestJobId: null,
      outputVideo: null,
      rawOutputVideo: null,
      outputThumbnail: null,
      abVariants: [],
      ratioExports: [],
      localizedExports: [],
      carouselCards: [],
      qcReport: null,
      metrics: null,
      clonedFromProjectId: project.id,
      shots: (project.shots || []).map((s, idx) => normalizeShot({
        ...s,
        clipMedia: s.clipSource === 'real' ? s.clipMedia : null,
        clipStatus: s.clipSource === 'real' && s.clipMedia ? 'done' : 'idle',
        clipTaskId: null,
        clipError: null,
      }, idx)),
    };
    const saved = await store.saveProject(cloned);
    emit('project.updated', { project: saved });
    return { ok: true, project: saved, sourceProjectId: project.id };
  }

  async function bulkDeleteProjects(projectIds = [], { pruneOrphanMedia = true } = {}) {
    const ids = [...new Set((Array.isArray(projectIds) ? projectIds : []).map((x) => String(x ?? '').trim()).filter(Boolean))];
    if (!ids.length) {
      throw Object.assign(new Error('请提供至少 1 个待删除的项目 ID'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const deletedIds = [];
    const skippedIds = [];
    for (const pid of ids) {
      try {
        const ok = await assetHandlers.deleteProject(pid);
        if (ok) deletedIds.push(pid);
        else skippedIds.push(pid);
      } catch {
        skippedIds.push(pid);
      }
    }
    let pruneResult = null;
    if (pruneOrphanMedia && deletedIds.length) {
      const protectedIds = await assetHandlers.collectProtectedMediaIds();
      pruneResult = await mediaStore.pruneOrphanMedia(protectedIds, { minAgeMs: 0 });
    }
    return {
      ok: true,
      deletedCount: deletedIds.length,
      deletedIds,
      skippedIds,
      prunedFiles: pruneResult?.removedFiles ?? 0,
      freedBytes: pruneResult?.freedBytes ?? 0,
    };
  }

  async function exportAssetsBundle() {
    const [assets, customTemplates] = await Promise.all([
      store.listAssets(),
      store.listCustomTemplates(),
    ]);
    return {
      schemaVersion: 'commerce-assets-v1',
      exportedAt: new Date().toISOString(),
      assets,
      customTemplates,
    };
  }

  async function importAssetsBundle(bundle = {}) {
    if (!bundle || typeof bundle !== 'object') {
      throw Object.assign(new Error('导入内容必须为 JSON 对象'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const rawAssets = Array.isArray(bundle.assets) ? bundle.assets : [];
    const rawTemplates = Array.isArray(bundle.customTemplates)
      ? bundle.customTemplates
      : (Array.isArray(bundle.templates) ? bundle.templates : []);
    if (!rawAssets.length && !rawTemplates.length) {
      throw Object.assign(new Error('导入包中没有可导入的资产或自定义模板'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const importedAssets = [];
    for (const item of rawAssets.slice(0, 100)) {
      if (!item || typeof item !== 'object') continue;
      const type = ['product', 'model', 'brand'].includes(item.type) ? item.type : 'brand';
      const saved = await store.saveAsset({
        ...item,
        id: String(item.id || `asset_${Date.now().toString(36)}_${randomUUID().slice(0, 5)}`),
        type,
        name: String(item.name || '导入资产').trim(),
        payload: item.payload && typeof item.payload === 'object' ? item.payload : {},
      });
      importedAssets.push(saved);
    }
    const importedTemplates = [];
    for (const tpl of rawTemplates.slice(0, 100)) {
      if (!tpl || typeof tpl !== 'object') continue;
      const saved = await store.saveCustomTemplate({
        ...tpl,
        id: String(tpl.id || `tpl_${Date.now().toString(36)}_${randomUUID().slice(0, 5)}`),
        title: String(tpl.title || '导入模板').trim(),
      });
      importedTemplates.push(saved);
    }
    return {
      ok: true,
      importedAssetCount: importedAssets.length,
      importedTemplateCount: importedTemplates.length,
      assets: importedAssets,
      customTemplates: importedTemplates,
    };
  }

  async function createProjectWithViralDna(input = {}) {
    let enriched = { ...input };
    let appliedViralDna = null;
    if (input?.useViralDna) {
      const [projects, scenes] = await Promise.all([store.listProjects(), loadScenes()]);
      const dna = extractViralDna(projects, scenes);
      if (dna.ready && dna.recommendedRecipe) {
        appliedViralDna = dna.recommendedRecipe;
        if (!enriched.sceneId) enriched.sceneId = dna.recommendedRecipe.sceneId;
        if (!enriched.duration) enriched.duration = dna.recommendedRecipe.durationSec;
        enriched.postProduction = {
          ...(enriched.postProduction || {}),
          subtitleStyle: enriched.postProduction?.subtitleStyle || dna.recommendedRecipe.subtitleStyle,
        };
      }
    }
    const created = await createProject(enriched);
    if (appliedViralDna) {
      return store.updateProject(created.id, (cur) => ({
        ...cur,
        viralDnaApplied: appliedViralDna,
      }));
    }
    return created;
  }

  async function runAutopilotCampaign(input = {}) {
    return executeAutopilotCampaign({
      pipeline: {
        loadScenes,
        createProject,
        updateScript,
        deleteProject: assetHandlers.deleteProject,
        applyAssetToProject: assetHandlers.applyAssetToProject,
        bindIpAvatar,
        fixProjectCompliance,
        getPlatformCopyPack: deliveryHandlers.getPlatformCopyPack,
        generateCarouselCards: deliveryHandlers.generateCarouselCards,
        ffmpeg,
      },
      store,
      input,
    });
  }

  return {
    loadScenes,
    loadPresets,
    subscribeSse,
    emit,
    createProject,
    collectProtectedMediaIds: assetHandlers.collectProtectedMediaIds,
    deleteProject: assetHandlers.deleteProject,
    analyzeProduct,
    applyCreativePitch,
    analyzeReferenceVideo,
    generateScript,
    updateScript,
    fixProjectCompliance,
    addShot,
    removeShot,
    cloneProject,
    bulkDeleteProjects,
    exportAssetsBundle,
    importAssetsBundle,
    generateLockFrame,
    startVideoGeneration,
    regenerateSingleShot,
    reassembleMultiShot,
    reorderShots,
    trimShot,
    attachRealClipToShot,
    generateAbHookVariants: deliveryHandlers.generateAbHookVariants,
    listAssets: assetHandlers.listAssets,
    saveAsset: assetHandlers.saveAsset,
    updateAsset: assetHandlers.updateAsset,
    deleteAsset: assetHandlers.deleteAsset,
    applyAssetToProject: assetHandlers.applyAssetToProject,
    generateIpAvatar,
    bindIpAvatar,
    previewVoiceover: deliveryHandlers.previewVoiceover,
    rerenderPostProduction: deliveryHandlers.rerenderPostProduction,
    transcodeProjectRatio: deliveryHandlers.transcodeProjectRatio,
    exportDeliveryBundle: deliveryHandlers.exportDeliveryBundle,
    extractCustomCoverFrame: deliveryHandlers.extractCustomCoverFrame,
    localizeProject: deliveryHandlers.localizeProject,
    getPlatformCopyPack: deliveryHandlers.getPlatformCopyPack,
    generateCarouselCards: deliveryHandlers.generateCarouselCards,
    createProjectWithViralDna,
    getAnalyticsSummary,
    getViralDna,
    getLedgerSummary,
    getProjectCost,
    recordLedgerEntry,
    ledger,
    updateProjectMetrics,
    cloneWinnerProject,
    runAutopilotCampaign,
    runProjectQc: deliveryHandlers.runProjectQc,
    pollPendingJobsOnce,
    restore,
    dispose,
  };
}
