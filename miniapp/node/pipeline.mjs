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
  MAX_PROJECT_SHOTS,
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
import { createAssetHandlers, normalizeImportedAsset } from './pipeline/assets.mjs';
import { createDeliveryHandlers } from './pipeline/delivery.mjs';
import { createScriptHandlers } from './pipeline/scripts.mjs';
import { createVideoJobHandlers, prepareSfxTrack } from './pipeline/video-jobs.mjs';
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

    // 多镜启动前同步校验分镜数量：超限或为空直接拒绝，避免先记账/建任务再异步失败。
    const shots = Array.isArray(project.shots) ? project.shots : [];
    if (jobMode === 'multi_shot') {
      if (!shots.length) {
        throw Object.assign(
          new Error('当前项目还没有分镜，请先生成脚本再出片'),
          { code: 'INVALID_ARGUMENTS', status: 400 },
        );
      }
      if (shots.length > MAX_PROJECT_SHOTS) {
        throw Object.assign(
          new Error(`当前项目共有 ${shots.length} 个分镜，超过多镜生成上限 ${MAX_PROJECT_SHOTS} 镜，请先删减分镜后再提交`),
          { code: 'INVALID_ARGUMENTS', status: 400 },
        );
      }
    }

    const jobId = `job_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    const aiShotCount = shots.filter((s) => s.clipSource !== 'real').length;
    let ledgerEntryId = null;
    try {
      const entry = await ledger.record({
        projectId,
        type: 'video_gen',
        tier: tier.id,
        shotCount: jobMode === 'multi_shot' ? Math.min(MAX_PROJECT_SHOTS, aiShotCount) : 1,
        note: `视频生成任务 (${jobMode}/${tier.id})`,
      });
      ledgerEntryId = entry?.id ? String(entry.id) : null;
    } catch {
      ledgerEntryId = null;
    }

    const job = await store.saveJob({
      id: jobId,
      projectId,
      ledgerEntryId,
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

    const updatedProject = await store.updateProject(projectId, (cur) => ({
      ...cur,
      tier: tier.id,
      productionMode,
      latestJobId: jobId,
    }));
    emit('job.updated', { job });
    if (updatedProject) emit('project.updated', { project: updatedProject });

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
    const td = transitionDuration !== null && transitionDuration !== undefined
      ? Math.max(0, Number(transitionDuration) || 0)
      : (cfg.transition !== 'none' && shotDurations.length > 1 ? cfg.transitionDuration : 0);
    // ding / countdown 音效要靠字幕时间轴定位价格出现的时刻，关闭字幕时也照样计算（只是不烧录）。
    const needsCueTimeline = cfg.subtitlesEnabled || cfg.sfxPreset === 'ding' || cfg.sfxPreset === 'countdown';
    const buildCues = () => (needsCueTimeline
      ? buildSubtitleCues(project, { totalDuration, shotDurations, transitionDuration: td, maxCharsPerCue, wordWrap })
      : []);
    if (!cfg.subtitlesEnabled && !cfg.badgeEnabled) {
      return { cfg, assPath: null, cleanup: async () => {}, cues: buildCues() };
    }
    const cues = buildCues();
    const assText = generateAssDocument({
      project,
      postProduction: cfg,
      cues: cfg.subtitlesEnabled ? cues : [],
      width,
      height,
      totalDuration: Math.max(2, Number(totalDuration) || Number(project?.duration) || 8),
      targetLang,
    });
    if (!assText) return { cfg, assPath: null, cleanup: async () => {}, cues };
    const assPath = join(mediaStore.mediaDirPath(), `post_${randomUUID().slice(0, 8)}.ass`);
    await writeFile(assPath, assText, 'utf8');
    return {
      cfg,
      assPath,
      cleanup: () => unlink(assPath).catch(() => {}),
      cues,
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
      let post = { cfg: postCfg, assPath: null, cleanup: async () => {}, cues: [] };
      if (needsVisualPost) {
        const rawProbe = await ffmpeg.probe(rawMeta.filePath).catch(() => ({ width: 0, height: 0, duration: 0 }));
        const dims = RATIO_DIMENSIONS[project.ratio || '9:16'] ?? RATIO_DIMENSIONS['9:16'];
        post = await preparePostProductionAss(project, {
          totalDuration: rawProbe.duration || Number(project.duration) || 8,
          width: rawProbe.width || dims.width,
          height: rawProbe.height || dims.height,
        });
      } else if (postCfg.sfxPreset === 'ding' || postCfg.sfxPreset === 'countdown') {
        // 不烧字幕也不烧角标时没有 ASS 可出，但价格类音效仍需要字幕时间轴来定位。
        const rawProbe = await ffmpeg.probe(rawMeta.filePath).catch(() => ({ duration: 0 }));
        post.cues = buildSubtitleCues(project, { totalDuration: rawProbe.duration || Number(project.duration) || 8 });
      }
      const tempOut = join(mediaStore.mediaDirPath(), `mux_${randomUUID().slice(0, 8)}.mp4`);
      const sfxTrack = await prepareSfxTrack({
        preset: post.cfg.sfxPreset,
        cues: post.cues,
        logger: context?.logger,
      });
      try {
        await ffmpeg.muxVideoWithAudio({
          videoPath: rawMeta.filePath,
          voicePath: voiceMeta?.filePath ?? null,
          bgmPath: bgmMeta?.filePath ?? null,
          outputPath: tempOut,
          assPath: post.assPath,
          bgmDucking: post.cfg.bgmDucking,
          bgmFadeInSec: post.cfg.bgmFadeInSec,
          bgmFadeOutSec: post.cfg.bgmFadeOutSec,
          sfx: sfxTrack.sfx,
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
        await sfxTrack.cleanup();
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
    const sfxTrack = await prepareSfxTrack({
      preset: post.cfg.sfxPreset,
      cues: post.cues,
      clipDurations: effectiveDurations,
      transitionDuration: effectiveTd,
      logger: context?.logger,
    });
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
        bgmFadeInSec: post.cfg.bgmFadeInSec,
        bgmFadeOutSec: post.cfg.bgmFadeOutSec,
        sfx: sfxTrack.sfx,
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
      await sfxTrack.cleanup();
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
    ledger,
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


  /** 阶段二：分镜拖拽/上下移重排（基于最新记录校验并重排，避免覆盖并发新增/编辑） */
  async function reorderShots(projectId, shotIds) {
    const saved = await store.updateProject(projectId, (cur) => {
      const shots = Array.isArray(cur.shots) ? cur.shots : [];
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
      return { ...cur, shots: paced.shots, pacing: paced.pacing };
    });
    if (!saved) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });
    emit('project.updated', { project: saved });
    return saved;
  }

  /** 阶段二：单镜入点/出点轻量裁剪（基于最新分镜定位目标，不覆盖其它分镜的并发变更） */
  async function trimShot(projectId, shotId, { trimStart = 0, trimEnd = null } = {}) {
    const saved = await store.updateProject(projectId, (cur) => {
      const shots = Array.isArray(cur.shots) ? cur.shots : [];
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
      return { ...cur, shots: paced.shots, pacing: paced.pacing };
    });
    if (!saved) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });
    emit('project.updated', { project: saved });
    return saved;
  }

  /** v2.3：为指定分镜挂载本地实拍片段，实现 AI + 实拍混合多镜时间线 */
  async function attachRealClipToShot(projectId, shotId, input = {}) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND', status: 404 });
    const shots = Array.isArray(project.shots) ? project.shots : [];
    if (!shots.some((s) => s.id === shotId)) {
      throw Object.assign(new Error(`分镜 ${shotId} 不存在`), { code: 'NOT_FOUND', status: 404 });
    }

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
    const updated = await store.updateProject(projectId, (cur) => {
      const currentShots = Array.isArray(cur.shots) ? cur.shots : [];
      if (!currentShots.some((s) => s.id === shotId)) {
        throw Object.assign(new Error(`分镜 ${shotId} 不存在`), { code: 'NOT_FOUND', status: 404 });
      }
      const nextShots = currentShots.map((s, idx) => (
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
      return {
        ...cur,
        productionMode: 'multi_shot',
        shots: paced.shots,
        pacing: paced.pacing,
      };
    });
    if (!updated) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND', status: 404 });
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
    ledger,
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
    const updated = await store.updateProject(projectId, (cur) => ({
      ...cur,
      metrics: normalizeMetrics(input, cur.metrics),
    }));
    if (!updated) {
      throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND', status: 404 });
    }
    emit('project.updated', { project: updated });
    return { ok: true, metrics: updated.metrics, project: updated };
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
    // 新建项目的分镜 id 与源项目不同，克隆爆款分镜须整体替换而非按 id 增量编辑。
    const hydrated = await updateScript(created.id, patch, { replaceShots: true });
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
      shots: (project.shots || []).map((s, idx) => {
        const isReal = s.clipSource === 'real';
        return normalizeShot({
          ...s,
          // AI 分镜会重新生成素材，不能沿用原素材的裁剪区间；实拍分镜保留原裁剪。
          trimStart: isReal ? s.trimStart : 0,
          trimEnd: isReal ? s.trimEnd : null,
          clipMedia: isReal ? s.clipMedia : null,
          clipStatus: isReal && s.clipMedia ? 'done' : 'idle',
          clipTaskId: null,
          clipError: null,
        }, idx);
      }),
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
    const activeProjectIds = new Set(startingProjects);
    if (typeof store.listJobs === 'function') {
      const jobs = await store.listJobs().catch(() => []);
      for (const job of Array.isArray(jobs) ? jobs : []) {
        if (!job?.projectId) continue;
        if (job.status === 'running' || job.status === 'polling') {
          activeProjectIds.add(String(job.projectId));
        }
      }
    }
    const deletedIds = [];
    const skippedIds = [];
    const skipped = [];
    const warnings = [];
    for (const pid of ids) {
      const existing = await store.getProject(pid).catch(() => undefined);
      if (existing === null) {
        // 项目已不存在：幂等删除，计入 deleted。
        deletedIds.push(pid);
        continue;
      }
      if (activeProjectIds.has(pid)) {
        skippedIds.push(pid);
        skipped.push({ id: pid, reason: '有进行中的生成任务' });
        continue;
      }
      let deleted = false;
      try {
        deleted = await store.deleteProject(pid);
      } catch (err) {
        const stillExists = await store.getProject(pid).catch(() => undefined);
        if (stillExists !== null) {
          skippedIds.push(pid);
          skipped.push({ id: pid, reason: `项目删除失败：${err?.message ?? err}` });
          continue;
        }
        deleted = true;
      }
      if (!deleted) {
        const stillExists = await store.getProject(pid).catch(() => null);
        if (stillExists) {
          skippedIds.push(pid);
          skipped.push({ id: pid, reason: '项目未找到或未能删除' });
          continue;
        }
        deletedIds.push(pid);
        continue;
      }
      deletedIds.push(pid);
      try {
        const protectedIds = await assetHandlers.collectProtectedMediaIds({ excludeProjectId: pid });
        await mediaStore.deleteByProject(pid, protectedIds);
      } catch (err) {
        warnings.push(`项目 ${pid} 媒体清理失败：${err?.message ?? err}`);
      }
    }
    let pruneResult = null;
    let pruneError = null;
    if (pruneOrphanMedia && deletedIds.length) {
      try {
        const protectedIds = await assetHandlers.collectProtectedMediaIds();
        pruneResult = await mediaStore.pruneOrphanMedia(protectedIds, { minAgeMs: 60_000 });
      } catch (err) {
        pruneError = String(err?.message ?? err);
        warnings.push(`孤儿媒体清理失败：${pruneError}`);
      }
    }
    return {
      ok: true,
      deletedCount: deletedIds.length,
      deletedIds,
      skippedIds,
      skipped,
      skippedReasons: Object.fromEntries(skipped.map((item) => [item.id, item.reason])),
      warnings,
      pruneError,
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

    const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
    const isMediaRef = (value) => isPlainObject(value) && String(value.id ?? '').trim() !== '';
    const mediaExistsCache = new Map();
    async function mediaExists(id) {
      const clean = String(id ?? '').trim();
      if (!clean) return false;
      if (mediaExistsCache.has(clean)) return mediaExistsCache.get(clean);
      const meta = await mediaStore.getMeta(clean).catch(() => null);
      mediaExistsCache.set(clean, Boolean(meta));
      return Boolean(meta);
    }

    const importedAssets = [];
    const skipped = [];
    let droppedMediaRefs = 0;

    // model 条目：在别名派生之前按原始输入逐字段过滤缺失媒体，并按唯一媒体 id 去重统计被丢弃引用，
    // 避免 avatarMedia / lockFrame / posePack 互相覆盖导致有效媒体丢失或同一引用被重复计数。
    async function filterModelRawMedia(source) {
      const missingIds = new Set();
      const checkRef = async (value) => {
        if (!isMediaRef(value)) return null;
        const id = String(value.id).trim();
        if (await mediaExists(id)) return value;
        missingIds.add(id);
        return null;
      };
      const filtered = { ...source };
      filtered.avatarMedia = await checkRef(source.avatarMedia);
      filtered.lockFrame = await checkRef(source.lockFrame);
      filtered.secondaryPoseMedia = await checkRef(source.secondaryPoseMedia);
      filtered.voiceSampleMedia = await checkRef(source.voiceSampleMedia);
      if (Array.isArray(source.sourcePhotos)) {
        const kept = [];
        for (const photo of source.sourcePhotos) {
          const ref = await checkRef(photo);
          if (ref) kept.push(ref);
        }
        filtered.sourcePhotos = kept;
      }
      if (isPlainObject(source.posePack)) {
        const nextPack = {};
        for (const [poseKey, media] of Object.entries(source.posePack)) {
          if (!isMediaRef(media)) continue;
          const ref = await checkRef(media);
          if (ref) nextPack[poseKey] = ref;
        }
        filtered.posePack = nextPack;
      }
      return { filtered, missingIds };
    }

    const limitedAssets = rawAssets.slice(0, 100);
    for (let index = 0; index < limitedAssets.length; index += 1) {
      const item = limitedAssets[index];
      const recordSkip = (reason) => {
        skipped.push({
          index,
          id: isPlainObject(item) ? (item.id ?? null) : null,
          type: isPlainObject(item) ? (item.type ?? null) : null,
          name: isPlainObject(item) ? (item.name ?? null) : null,
          reason,
        });
      };
      if (!isPlainObject(item)) {
        recordSkip('资产条目必须为 JSON 对象');
        continue;
      }
      const rawType = String(item.type ?? '').trim().toLowerCase();
      if (rawType && !['product', 'model', 'brand'].includes(rawType)) {
        recordSkip('资产类型仅支持 product / model / brand');
        continue;
      }
      let source;
      let rawForNormalize;
      if (item.payload !== undefined && item.payload !== null) {
        if (!isPlainObject(item.payload)) {
          recordSkip('payload 必须为 JSON 对象');
          continue;
        }
        source = item.payload;
        rawForNormalize = item;
      } else {
        source = { ...item };
        rawForNormalize = { ...item, payload: { ...item } };
      }

      // 先确定最终 type 再按该 type 校验原始条目，保证校验、缺失媒体过滤与落库口径一致。
      // 缺省 type 与 normalizeImportedAsset 默认统一回落 brand；仅当缺省 type 但携带商品专属字段时按 product 归一，
      // 避免合法商品字段被按 brand 落库静默丢弃。显式未知 type 已在上面跳过。
      const hasProductFields = (source.productMedia !== undefined && source.productMedia !== null)
        || (source.lockFrame !== undefined && source.lockFrame !== null)
        || String(source.productName ?? '').trim() !== '';
      const fallbackId = `asset_${Date.now().toString(36)}_${randomUUID().slice(0, 5)}`;
      const type = rawType || (hasProductFields ? 'product' : 'brand');
      let normalizeInput = !rawType && hasProductFields ? { ...rawForNormalize, type: 'product' } : rawForNormalize;

      // 严格校验媒体字段结构：畸形字段直接跳过该条目，不写进 store。
      let invalidReason = '';
      if (type === 'product') {
        if (source.productMedia !== undefined && source.productMedia !== null) {
          if (!Array.isArray(source.productMedia) || !source.productMedia.every(isMediaRef)) {
            invalidReason = 'productMedia 必须为数组且仅包含有效媒体引用';
          }
        }
        if (!invalidReason && source.lockFrame !== undefined && source.lockFrame !== null && !isMediaRef(source.lockFrame)) {
          invalidReason = 'lockFrame 必须为包含媒体 id 的对象';
        }
      } else if (type === 'model') {
        if (source.sourcePhotos !== undefined && source.sourcePhotos !== null) {
          if (!Array.isArray(source.sourcePhotos) || !source.sourcePhotos.every(isMediaRef)) {
            invalidReason = 'sourcePhotos 必须为数组且仅包含有效媒体引用';
          }
        }
        for (const field of ['avatarMedia', 'lockFrame', 'secondaryPoseMedia', 'voiceSampleMedia']) {
          if (invalidReason) break;
          const value = source[field];
          if (value !== undefined && value !== null && !isMediaRef(value)) {
            invalidReason = `${field} 必须为包含媒体 id 的对象`;
          }
        }
        if (!invalidReason && source.posePack !== undefined && source.posePack !== null) {
          if (!isPlainObject(source.posePack)) {
            invalidReason = 'posePack 必须为对象';
          } else {
            for (const [poseKey, media] of Object.entries(source.posePack)) {
              if (media === null || media === undefined) continue;
              if (!isMediaRef(media)) {
                invalidReason = `posePack.${poseKey} 必须为包含媒体 id 的对象`;
                break;
              }
            }
          }
        }
      } else if (type === 'brand') {
        if (source.postProduction !== undefined && source.postProduction !== null) {
          if (!isPlainObject(source.postProduction)) {
            invalidReason = 'postProduction 必须为对象';
          } else {
            for (const field of ['customBgmMedia', 'watermarkMedia']) {
              if (invalidReason) break;
              const value = source.postProduction[field];
              if (value !== undefined && value !== null && !isMediaRef(value)) {
                invalidReason = `postProduction.${field} 必须为包含媒体 id 的对象`;
              }
            }
          }
        }
      }
      if (invalidReason) {
        recordSkip(invalidReason);
        continue;
      }

      let assetDropped = 0;
      if (type === 'model') {
        const { filtered, missingIds } = await filterModelRawMedia(source);
        assetDropped = missingIds.size;
        normalizeInput = { ...normalizeInput, payload: filtered };
      }

      const normalized = normalizeImportedAsset(normalizeInput, { fallbackId });
      if (!normalized) {
        recordSkip('资产条目必须为 JSON 对象');
        continue;
      }

      const payload = normalized.payload && typeof normalized.payload === 'object' ? normalized.payload : {};
      const dropIfMissing = async (container, field) => {
        const value = container[field];
        if (!isMediaRef(value)) return;
        if (!(await mediaExists(value.id))) {
          container[field] = null;
          assetDropped += 1;
        }
      };
      const filterMediaList = async (container, field) => {
        const list = container[field];
        if (!Array.isArray(list)) return;
        const kept = [];
        for (const media of list) {
          if (await mediaExists(media.id)) kept.push(media);
          else assetDropped += 1;
        }
        container[field] = kept;
      };

      if (normalized.type === 'product') {
        await filterMediaList(payload, 'productMedia');
        await dropIfMissing(payload, 'lockFrame');
      } else if (normalized.type === 'model') {
        // 缺失媒体已在上方别名归一化前过滤；这里同步重算依赖媒体存在性的派生字段。
        const hasDigitalMedia = Boolean(
          payload.avatarMedia?.id
          || (Array.isArray(payload.sourcePhotos) && payload.sourcePhotos.length > 0)
          || (isPlainObject(payload.posePack) && Object.keys(payload.posePack).length > 0),
        );
        payload.isDigitalHuman = payload.isDigitalHuman === false ? false : hasDigitalMedia;
      } else if (normalized.type === 'brand' && isPlainObject(payload.postProduction)) {
        await dropIfMissing(payload.postProduction, 'customBgmMedia');
        await dropIfMissing(payload.postProduction, 'watermarkMedia');
      }

      try {
        const saved = await assetHandlers.saveAsset({
          ...payload,
          projectId: undefined,
          id: normalized.id,
          type: normalized.type,
          name: normalized.name,
        });
        importedAssets.push(saved);
        droppedMediaRefs += assetDropped;
      } catch (err) {
        recordSkip(String(err?.message ?? err) || '保存资产失败');
      }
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
      skipped,
      skippedCount: skipped.length,
      droppedMediaRefs,
      droppedMediaCount: droppedMediaRefs,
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
      const updated = await store.updateProject(created.id, (cur) => ({
        ...cur,
        viralDnaApplied: appliedViralDna,
      }));
      if (updated) emit('project.updated', { project: updated });
      return updated;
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
