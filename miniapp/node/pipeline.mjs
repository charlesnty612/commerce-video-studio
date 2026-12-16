import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { checkComplianceText, loadComplianceRules, normalizeComplianceConfig, normalizePlatform } from './compliance.mjs';
import { compileImagePrompt } from './creative-engine.mjs';
import { VIDEO_TIERS } from './matrix-client.mjs';
import {
  MAX_PROJECT_SHOTS,
  VIDEO_POLL_MS,
  applyPacing,
  buildCombinedScriptText,
  buildVoiceoverText,
  extractJsonObject,
  isJobPollExpired,
  normalizeProductionMode,
  normalizeShot,
} from './pipeline/helpers.mjs';
import { createAssetHandlers } from './pipeline/assets.mjs';
import { createDeliveryHandlers } from './pipeline/delivery.mjs';
import { createIpAvatarHandlers } from './pipeline/ip-avatar-ops.mjs';
import { createManagementHandlers } from './pipeline/management.mjs';
import { createProductionHelpers } from './pipeline/production.mjs';
import { createScriptHandlers } from './pipeline/scripts.mjs';
import { createVideoJobHandlers } from './pipeline/video-jobs.mjs';
import { runAutopilotCampaign as executeAutopilotCampaign } from './autopilot.mjs';
import { extractViralDna } from './viral-dna.mjs';
import { createLedger } from './ledger.mjs';
import { createDramaEngine } from './drama/engine.mjs';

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

  const {
    updateJobProgress,
    preparePostProductionAss,
    renderProjectThumbnail,
    finalizeJobWithVideo,
    finalizeAssembledJob,
    assembleShotsToVideo,
  } = createProductionHelpers({ context, store, mediaStore, ffmpeg, emit });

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
  const managementHandlers = createManagementHandlers({
    store,
    mediaStore,
    ledger,
    loadScenes,
    assetHandlers,
    startingProjects,
    createProject,
    updateScript,
    emit,
  });
  const {
    getAnalyticsSummary,
    getViralDna,
    getLedgerSummary,
    getProjectCost,
    recordLedgerEntry,
    updateProjectMetrics,
    cloneWinnerProject,
    cloneProject,
    bulkDeleteProjects,
    exportAssetsBundle,
    importAssetsBundle,
  } = managementHandlers;

  const { generateIpAvatar, bindIpAvatar } = createIpAvatarHandlers({
    store,
    mediaStore,
    matrix,
    assetHandlers,
    updateScript,
    uploadFrameUrl,
  });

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

  const dramaEngine = createDramaEngine({
    store,
    mediaStore,
    matrixClient: matrix,
    ffmpeg,
    providerUploader: uploader,
    emit,
  });

  return {
    loadScenes,
    dramaEngine,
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
