import { selectIpPoseForShot } from '../ip-avatar.mjs';
import { randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { compileVideoPrompt } from '../creative-engine.mjs';
import { RATIO_DIMENSIONS, canApplyXfade } from '../ffmpeg.mjs';
import { VIDEO_TIERS } from '../matrix-client.mjs';
import { normalizePostProduction } from '../post-production.mjs';
import {
  MAX_MULTI_SHOT_CLIPS,
  MAX_TRANSIENT_QUERY_ATTEMPTS,
  buildVoiceoverText,
  effectiveShotDuration,
  isJobPollExpired,
  shotSubmitDuration,
} from './helpers.mjs';

/**
 * v2.7: 视频任务提交、多镜/单镜重抽轮询、单镜重抽与重新拼接模块。
 * 从 pipeline.mjs 拆出以控制主编排文件体积，保持原有行为与 SSE 契约完全一致。
 */
export function createVideoJobHandlers({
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
  isDisposed,
}) {
  let pollingBusy = false;

  async function executeJobSubmission(jobId, project, scene, tier, productionMode) {
    if (tier.id === 'real_cut') {
      const clips = project.realClips || [];
      if (!clips.length) {
        throw new Error('「实拍快剪版」需要至少上传 1 段手机实拍视频片段');
      }
      const ffStatus = await ffmpeg.checkAvailable();
      if (!ffStatus.available) {
        throw new Error('本机未检测到 ffmpeg，无法运行「实拍快剪版」，请安装 ffmpeg 或切换 AI 生成档位');
      }
      const clipPaths = [];
      for (const item of clips) {
        const meta = await mediaStore.getMeta(item.id);
        if (meta) clipPaths.push(meta.filePath);
      }
      if (!clipPaths.length) throw new Error('未找到有效的实拍视频文件');

      const { voiceMedia, bgmMedia, voiceText } = await synthesizeProjectAudio(project, scene, jobId);
      const voiceSignature = `${project.voiceId || ''}|${project.voiceEmotion || ''}|${voiceText}`;
      await updateJobProgress(jobId, 75, '正在快速剪辑拼接实拍片段...', {
        voiceMediaId: voiceMedia?.id ?? null,
        voiceText,
        voiceSignature,
        bgmMediaId: bgmMedia?.id ?? null,
      });
      const [caps, clipProbes, voiceMeta, bgmMeta] = await Promise.all([
        ffmpeg.checkCapabilities(),
        Promise.all(clipPaths.map((p) => ffmpeg.probe(p).catch(() => ({ duration: 0 })))),
        voiceMedia ? mediaStore.getMeta(voiceMedia.id) : Promise.resolve(null),
        bgmMedia ? mediaStore.getMeta(bgmMedia.id) : Promise.resolve(null),
      ]);
      const maxDuration = Number(project.duration) || 10;
      const perClipSec = Math.max(2, Math.min(5, maxDuration / clipPaths.length));
      const effectiveDurations = clipProbes.map((pr) => {
        const actual = Number(pr?.duration) || perClipSec;
        return Math.min(perClipSec, actual);
      });
      const postCfg = normalizePostProduction(project?.postProduction);
      const xfadeApplied = canApplyXfade({
        clipDurations: effectiveDurations,
        transition: postCfg.transition,
        transitionDuration: postCfg.transitionDuration,
        hasXfade: caps.xfade,
      });
      const effectiveTd = xfadeApplied ? postCfg.transitionDuration : 0;
      const estRealTotal = Math.max(
        2,
        effectiveDurations.reduce((sum, sec) => sum + sec, 0) - effectiveTd * Math.max(0, effectiveDurations.length - 1),
      );
      const dims = RATIO_DIMENSIONS[project.ratio || '9:16'] ?? RATIO_DIMENSIONS['9:16'];
      const post = await preparePostProductionAss(project, {
        totalDuration: estRealTotal,
        transitionDuration: effectiveTd,
        width: dims.width,
        height: dims.height,
      });
      const tempOut = join(mediaStore.mediaDirPath(), `realcut_${randomUUID().slice(0, 8)}.mp4`);
      let finalVideo;
      try {
        await ffmpeg.concatRealClips({
          clipPaths,
          voicePath: voiceMeta?.filePath ?? null,
          bgmPath: bgmMeta?.filePath ?? null,
          outputPath: tempOut,
          ratio: project.ratio || '9:16',
          maxDuration,
          assPath: post.assPath,
          transition: post.cfg.transition,
          transitionDuration: post.cfg.transitionDuration,
          bgmDucking: post.cfg.bgmDucking,
          voiceSpeed: post.cfg.voiceSpeed,
          normalizeLoudness: post.cfg.normalizeLoudness,
          watermarkPath: post.cfg.watermarkMedia?.id ? (await mediaStore.getMeta(post.cfg.watermarkMedia.id))?.filePath ?? null : null,
          watermarkPosition: post.cfg.watermarkPosition,
          watermarkOpacity: post.cfg.watermarkOpacity,
        });
        finalVideo = await mediaStore.saveFromLocalPath(tempOut, {
          filename: `${project.productName || '实拍带货'}.mp4`,
          kind: 'video',
          projectId: project.id,
        });
      } finally {
        await post.cleanup();
        await unlink(tempOut).catch(() => {});
      }
      const job = await store.getJob(jobId);
      await finalizeJobWithVideo(job, project, finalVideo, {
        skipVisualPost: true,
        coverSourcePath: clipPaths[0],
      });
      return;
    }

    if (productionMode === 'multi_shot') {
      await executeMultiShotSubmission(jobId, project, scene, tier);
      return;
    }

    await executeSingleShotSubmission(jobId, project, scene, tier);
  }

  async function executeSingleShotSubmission(jobId, project, scene, tier) {
    await updateJobProgress(jobId, 20, '正在上传商品与数字人参考图...');
    const productUrls = await uploadProjectImagesToProvider(project);
    let ipAvatarUrl = '';
    if (project.ipAvatar?.avatarMedia?.id) {
      ipAvatarUrl = await uploadFrameUrl(project.ipAvatar.avatarMedia.id);
    }
    let voiceSampleUrl = '';
    if (project.ipAvatar?.voiceSampleMedia?.id) {
      try {
        voiceSampleUrl = await uploadFrameUrl(project.ipAvatar.voiceSampleMedia.id);
      } catch (err) {
        context.logger?.warn?.('ip_voice_sample_upload_skip', { message: err?.message });
      }
    }

    let firstFrameUrl = ipAvatarUrl || productUrls[0] || '';
    if (!ipAvatarUrl && project.lockFrame?.id) {
      const lockUrl = await uploadFrameUrl(project.lockFrame.id);
      if (lockUrl) firstFrameUrl = lockUrl;
    }

    // 仅极速高清版 / 有声旗舰版支持首尾帧；需要首帧存在才能真正走 FL2VA。
    let lastFrameUrl = '';
    let useFirstLast = false;
    const supportsLastFrame = tier.id === 'fast_h3_max' || tier.id === 'flagship_h3';
    if (supportsLastFrame && project.endLockFrame?.id) {
      lastFrameUrl = await uploadFrameUrl(project.endLockFrame.id);
      useFirstLast = Boolean(lastFrameUrl && firstFrameUrl);
    }

    let audioAssets = { voiceMedia: null, bgmMedia: null };
    if (!tier.nativeAudio) {
      audioAssets = await synthesizeProjectAudio(project, scene, jobId);
    }

    await updateJobProgress(jobId, 60, `正在向 ${tier.label} 提交视频生成任务...`);
    const hasIpAvatar = Boolean(ipAvatarUrl);
    const productRefUrls = hasIpAvatar ? productUrls.filter((u) => u !== ipAvatarUrl) : productUrls;
    const refImgs = hasIpAvatar
      ? [ipAvatarUrl, ...productRefUrls]
      : (firstFrameUrl ? [firstFrameUrl, ...productUrls.filter((u) => u !== firstFrameUrl)] : productUrls);
    const submitMode = useFirstLast
      ? 'firstLast'
      : (tier.id === 'flagship_h3' && refImgs.length ? 'collection' : 'keyframe');
    const hasVoiceSample = Boolean(voiceSampleUrl) && submitMode === 'collection';
    const prompt = compileVideoPrompt({
      project,
      scene,
      productDna: project.productDna ?? null,
      workflowOption: project.workflowChoice ?? null,
      tierId: tier.id,
      refCount: productRefUrls.length,
      useFirstLast,
      hasIpAvatar,
      hasVoiceSample,
    });

    const submitted = await matrix.submitVideo({
      model: tier.model,
      prompt,
      duration: Math.min(15, Math.max(4, Number(project.duration) || tier.defaultDuration)),
      resolution: tier.defaultResolution,
      ratio: project.ratio || '9:16',
      mode: submitMode,
      firstFrameUrl,
      lastFrameUrl: useFirstLast ? lastFrameUrl : '',
      referenceImageUrls: refImgs,
      referenceAudioUrls: hasVoiceSample ? [voiceSampleUrl] : [],
    });

    await updateJobProgress(jobId, 68, '云端视频渲染排队中，可关闭弹窗稍后回来查看...', {
      status: 'polling',
      mode: 'single',
      providerTaskId: submitted.taskId,
      providerModel: submitted.model,
      useFirstLast,
      voiceMediaId: audioAssets.voiceMedia?.id ?? null,
      voiceText: audioAssets.voiceText ?? buildVoiceoverText(project.shots),
      voiceSignature: `${project.voiceId || ''}|${project.voiceEmotion || ''}|${audioAssets.voiceText ?? buildVoiceoverText(project.shots)}`,
      bgmMediaId: audioAssets.bgmMedia?.id ?? null,
    });
  }

  async function executeMultiShotSubmission(jobId, project, scene, tier) {
    await updateJobProgress(jobId, 15, '正在准备多镜分镜素材...');
    const shots = [...(project.shots || [])]
      .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
    if (!shots.length) throw new Error('当前项目还没有分镜，请先生成脚本再出片');

    const targets = shots.slice(0, MAX_MULTI_SHOT_CLIPS);
    const realMetaByShotId = new Map();
    for (const shot of targets) {
      if (shot.clipSource === 'real' && shot.clipMedia?.id) {
        const realMeta = await mediaStore.getMeta(shot.clipMedia.id);
        if (realMeta) realMetaByShotId.set(shot.id, realMeta);
      }
    }
    const hasAiShots = targets.some((shot) => !realMetaByShotId.has(shot.id));

    let shotRefUrl = '';
    let productUrls = [];
    const ipPoseUrlCache = new Map();
    const resolveIpPoseUrl = async (media) => {
      if (!media?.id) return '';
      if (ipPoseUrlCache.has(media.id)) return ipPoseUrlCache.get(media.id);
      const url = await uploadFrameUrl(media.id);
      ipPoseUrlCache.set(media.id, url || '');
      return url || '';
    };
    if (hasAiShots) {
      productUrls = await uploadProjectImagesToProvider(project);
      shotRefUrl = await uploadFrameUrl(project.lockFrame?.id);
      if (!shotRefUrl) shotRefUrl = productUrls[0] || '';
    }

    // 多镜拼接时 concat 只保留视频轨，每镜原声会被丢弃，
    // 因此即使旗舰版自带音轨，也要补一条统一配音，避免成片静音。
    const audioAssets = await synthesizeProjectAudio(project, scene, jobId);

    const shotTasks = [];
    for (let i = 0; i < targets.length; i += 1) {
      const shot = targets[i];
      const realMeta = realMetaByShotId.get(shot.id);
      if (realMeta) {
        shotTasks.push({
          shotId: shot.id,
          order: shot.order,
          seconds: effectiveShotDuration(shot),
          taskId: null,
          model: 'real-clip',
          clipSource: 'real',
          status: 'done',
          mediaId: realMeta.id,
          mediaUrl: realMeta.url || shot.clipMedia.url || `/api/media/${realMeta.id}`,
          error: null,
          attempts: 0,
        });
        continue;
      }
      await updateJobProgress(
        jobId,
        20 + Math.round((i / targets.length) * 38),
        `正在提交第 ${shot.order} 镜渲染任务（${i + 1}/${targets.length}）...`,
      );
      const selectedPose = project.ipAvatar
        ? selectIpPoseForShot(project.ipAvatar, shot, i, targets.length)
        : { poseId: 'talking_head', media: null };
      const shotIpUrl = selectedPose.media ? await resolveIpPoseUrl(selectedPose.media) : '';
      const effectiveFirstFrame = shotIpUrl || shotRefUrl;
      const effectiveRefs = shotIpUrl
        ? [shotIpUrl, ...productUrls.filter((u) => u && u !== shotIpUrl)]
        : (shotRefUrl ? [shotRefUrl] : []);
      const prompt = compileVideoPrompt({
        project,
        scene,
        productDna: project.productDna ?? null,
        workflowOption: project.workflowChoice ?? null,
        tierId: tier.id,
        shot,
        refCount: shotIpUrl ? productUrls.filter((u) => u && u !== shotIpUrl).length : (shotRefUrl ? 1 : 0),
        useFirstLast: false,
        hasIpAvatar: Boolean(shotIpUrl),
        hasVoiceSample: false,
      });
      const submitMode = tier.id === 'flagship_h3' && effectiveRefs.length ? 'collection' : 'keyframe';
      const submitted = await matrix.submitVideo({
        model: tier.model,
        prompt,
        duration: shotSubmitDuration(shot.seconds, tier),
        resolution: tier.defaultResolution,
        ratio: project.ratio || '9:16',
        mode: submitMode,
        firstFrameUrl: effectiveFirstFrame,
        referenceImageUrls: effectiveRefs,
      });
      shotTasks.push({
        shotId: shot.id,
        order: shot.order,
        seconds: shotSubmitDuration(shot.seconds, tier),
        taskId: submitted.taskId,
        model: submitted.model,
        ipPoseId: shotIpUrl ? selectedPose.poseId : null,
        clipSource: 'ai',
        status: 'polling',
        mediaId: null,
        mediaUrl: null,
        error: null,
        attempts: 0,
      });
    }

    const taskByShotId = new Map(shotTasks.map((task) => [task.shotId, task]));
    const updatedProject = await store.updateProject(project.id, (cur) => ({
      ...cur,
      productionMode: 'multi_shot',
      shots: (cur.shots || []).map((s) => {
        const task = taskByShotId.get(s.id);
        if (!task) return s;
        if (task.clipSource === 'real' && task.status === 'done') {
          return { ...s, clipSource: 'real', clipStatus: 'done', clipTaskId: null, clipError: null };
        }
        return { ...s, clipSource: 'ai', clipStatus: 'polling', clipTaskId: task.taskId, clipError: null };
      }),
    }));
    if (updatedProject) emit('project.updated', { project: updatedProject });

    const pendingAiCount = shotTasks.filter((t) => t.status === 'polling').length;
    const realCount = shotTasks.filter((t) => t.clipSource === 'real').length;
    if (pendingAiCount === 0 && updatedProject) {
      const readyJob = await updateJobProgress(jobId, 84, `全部分镜均为实拍素材（${realCount} 镜），正在本地混剪拼接...`, {
        status: 'running',
        mode: 'multi_shot',
        productionMode: 'multi_shot',
        shotTasks,
        providerTaskId: null,
        providerModel: 'real-clip',
        voiceMediaId: audioAssets.voiceMedia?.id ?? null,
        voiceText: audioAssets.voiceText ?? buildVoiceoverText(project.shots),
        voiceSignature: `${project.voiceId || ''}|${project.voiceEmotion || ''}|${audioAssets.voiceText ?? buildVoiceoverText(project.shots)}`,
        bgmMediaId: audioAssets.bgmMedia?.id ?? null,
      });
      const finalVideo = await assembleShotsToVideo(readyJob, updatedProject);
      await finalizeAssembledJob(readyJob, updatedProject, finalVideo, {
        stageLabel: '实拍多镜成片已拼接完成，可预览与导出',
      });
      return;
    }

    const queueLabel = realCount > 0
      ? `AI + 实拍混剪已排队（${realCount} 镜实拍就绪，${pendingAiCount} 镜 AI 渲染中）...`
      : `多镜渲染已排队（共 ${shotTasks.length} 镜，逐镜回填）...`;

    await updateJobProgress(jobId, 62, queueLabel, {
      status: 'polling',
      mode: 'multi_shot',
      productionMode: 'multi_shot',
      shotTasks,
      providerTaskId: null,
      providerModel: tier.model,
      voiceMediaId: audioAssets.voiceMedia?.id ?? null,
      voiceText: audioAssets.voiceText ?? buildVoiceoverText(project.shots),
      voiceSignature: `${project.voiceId || ''}|${project.voiceEmotion || ''}|${audioAssets.voiceText ?? buildVoiceoverText(project.shots)}`,
      bgmMediaId: audioAssets.bgmMedia?.id ?? null,
    });
  }

  /** 多镜任务：逐镜轮询 → 回填 clipMedia → 全部完成自动拼接成片。 */
  async function pollMultiShotJob(job) {
    if (isDisposed()) return;
    const project = await store.getProject(job.projectId);
    if (!project) return;

    const tasks = (job.shotTasks || []).map((task) => ({ ...task }));
    let failedMessage = '';

    for (const task of tasks) {
      if (isDisposed()) return;
      if (task.status !== 'polling') continue;
      try {
        const res = await matrix.queryVideo({
          taskId: task.taskId,
          model: task.model || job.providerModel || job.model,
          projectId: job.projectId,
        });
        if (res.state === 'done' && res.media) {
          task.status = 'done';
          task.mediaId = res.media.id;
          task.mediaUrl = res.media.url ?? null;
          task.error = null;
          task.attempts = 0;
        } else {
          task.attempts = 0;
        }
      } catch (err) {
        const message = String(err?.message ?? err);
        const isProviderError = err?.code === 'CONNECTOR_PROVIDER_ERROR';
        task.attempts = Number(task.attempts || 0) + 1;
        if (isProviderError || task.attempts >= MAX_TRANSIENT_QUERY_ATTEMPTS) {
          task.status = 'failed';
          task.error = message;
          failedMessage = failedMessage || `第 ${task.order} 镜生成失败：${message}`;
        } else {
          context.logger?.warn?.('multi_shot_query_retry', { jobId: job.id, order: task.order, message });
        }
      }
    }

    if (!failedMessage && isJobPollExpired(job) && tasks.some((t) => t.status === 'polling')) {
      const timeoutMsg = '云端多镜渲染超时（超过 60 分钟），请重试或单镜重抽';
      for (const t of tasks) if (t.status === 'polling') { t.status = 'failed'; t.error = timeoutMsg; }
      failedMessage = timeoutMsg;
    }

    const taskByShotId = new Map(tasks.map((task) => [task.shotId, task]));
    const updatedProject = await store.updateProject(project.id, (cur) => ({
      ...cur,
      shots: (cur.shots || []).map((s) => {
        const task = taskByShotId.get(s.id);
        if (!task) return s;
        if (task.status === 'done' && task.mediaId) {
          return {
            ...s,
            clipMedia: { id: task.mediaId, url: task.mediaUrl || `/api/media/${task.mediaId}` },
            clipSource: task.clipSource === 'real' ? 'real' : 'ai',
            clipStatus: 'done',
            clipTaskId: null,
            clipError: null,
          };
        }
        if (task.status === 'failed') {
          return { ...s, clipStatus: 'failed', clipError: task.error || '生成失败' };
        }
        return { ...s, clipStatus: 'polling', clipTaskId: task.taskId, clipError: null };
      }),
    }));

    if (failedMessage) {
      const failedJob = await store.updateJob(job.id, {
        status: 'failed',
        progress: 100,
        stageLabel: '多镜生成失败',
        error: failedMessage,
        shotTasks: tasks,
      });
      emit('job.updated', { job: failedJob });
      if (updatedProject) emit('project.updated', { project: updatedProject });
      return;
    }

    const doneCount = tasks.filter((t) => t.status === 'done').length;
    const allDone = tasks.length > 0 && doneCount === tasks.length;
    const progress = allDone ? 84 : Math.min(82, 62 + Math.round((doneCount / Math.max(1, tasks.length)) * 20));
    const savedJob = await updateJobProgress(
      job.id,
      progress,
      allDone ? '全部分镜已生成，正在拼接成片...' : `多镜渲染中（${doneCount}/${tasks.length} 镜已完成）...`,
      { shotTasks: tasks },
    );
    if (updatedProject) emit('project.updated', { project: updatedProject });

    if (!allDone || !updatedProject) return;

    const finalVideo = await assembleShotsToVideo(savedJob, updatedProject);
    await finalizeAssembledJob(savedJob, updatedProject, finalVideo);
  }

  /** 单镜重抽任务：只轮询目标分镜，全部素材齐了自动重新拼接成片。 */
  async function pollRerollJob(job) {
    if (isDisposed()) return;
    const project = await store.getProject(job.projectId);
    if (!project) return;

    async function failRerollTimeout() {
      const timeoutMsg = '单镜重抽超时（超过 30 分钟），请重试';
      const failedJob = await store.updateJob(job.id, {
        status: 'failed',
        progress: 100,
        stageLabel: '单镜重抽超时',
        error: timeoutMsg,
      });
      emit('job.updated', { job: failedJob });
      const updated = await store.updateProject(job.projectId, (cur) => ({
        ...cur,
        shots: (cur.shots || []).map((s) => (
          s.id === job.targetShotId ? { ...s, clipStatus: 'failed', clipError: timeoutMsg } : s
        )),
      }));
      if (updated) emit('project.updated', { project: updated });
    }

    let res;
    try {
      res = await matrix.queryVideo({
        taskId: job.providerTaskId,
        model: job.providerModel || job.model,
        projectId: job.projectId,
      });
    } catch (err) {
      const message = String(err?.message ?? err);
      const attempts = Number(job.queryAttempts || 0) + 1;
      const isProviderError = err?.code === 'CONNECTOR_PROVIDER_ERROR';
      if (isProviderError || attempts >= MAX_TRANSIENT_QUERY_ATTEMPTS) {
        const failedJob = await store.updateJob(job.id, {
          status: 'failed',
          progress: 100,
          stageLabel: '单镜重抽失败',
          error: message,
          queryAttempts: attempts,
        });
        emit('job.updated', { job: failedJob });
        const updated = await store.updateProject(job.projectId, (cur) => ({
          ...cur,
          shots: (cur.shots || []).map((s) => (
            s.id === job.targetShotId ? { ...s, clipStatus: 'failed', clipError: message } : s
          )),
        }));
        if (updated) emit('project.updated', { project: updated });
        return;
      }
      if (isJobPollExpired(job)) {
        await failRerollTimeout();
        return;
      }
      await updateJobProgress(
        job.id,
        Math.min(82, (Number(job.progress) || 68) + 2),
        `单镜重抽查询重试中（${attempts}/${MAX_TRANSIENT_QUERY_ATTEMPTS}）...`,
        { queryAttempts: attempts },
      );
      return;
    }

    if (res.state !== 'done' || !res.media) {
      if (isJobPollExpired(job)) {
        await failRerollTimeout();
        return;
      }
      await updateJobProgress(
        job.id,
        Math.min(82, (Number(job.progress) || 68) + 2),
        `单镜重抽渲染中（${res.providerStatus || 'processing'}）...`,
        { queryAttempts: 0 },
      );
      return;
    }

    const updatedProject = await store.updateProject(project.id, (cur) => ({
      ...cur,
      shots: (cur.shots || []).map((s) => (
        s.id === job.targetShotId
          ? {
              ...s,
              clipMedia: { id: res.media.id, url: res.media.url },
              clipSource: 'ai',
              clipStatus: 'done',
              clipTaskId: null,
              clipError: null,
            }
          : s
      )),
    }));
    if (updatedProject) emit('project.updated', { project: updatedProject });

    const allHaveClips = Boolean(updatedProject?.shots?.length)
      && updatedProject.shots.every((s) => Boolean(s.clipMedia?.id));

    if (!allHaveClips) {
      const completedJob = await store.updateJob(job.id, {
        status: 'completed',
        progress: 100,
        stageLabel: '单镜重抽完成，其余分镜待生成',
        error: null,
      });
      emit('job.updated', { job: completedJob });
      return;
    }

    const finalVideo = await assembleShotsToVideo(job, updatedProject);
    await finalizeAssembledJob(job, updatedProject, finalVideo, {
      stageLabel: '单镜重抽完成，成片已重新拼接',
    });
  }

  async function regenerateSingleShotUnlocked(projectId, shotId, { tier: tierInput } = {}) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });

    const shots = Array.isArray(project.shots) ? project.shots : [];
    const shot = shots.find((s) => s.id === shotId);
    if (!shot) throw Object.assign(new Error(`分镜 ${shotId} 不存在`), { code: 'NOT_FOUND' });

    const tierId = tierInput || project.tier || 'token_plan';
    const tier = VIDEO_TIERS.find((t) => t.id === tierId) ?? VIDEO_TIERS[0];
    if (tier.id === 'real_cut') {
      throw Object.assign(
        new Error('「实拍快剪版」不支持单镜重抽，请切换为 AI 生成档位后再重抽'),
        { code: 'INVALID_ARGUMENTS' },
      );
    }

    const scenes = await loadScenes();
    const scene = scenes.find((s) => s.id === project.sceneId) ?? scenes[0];
    const latestJob = project.latestJobId ? await store.getJob(project.latestJobId) : null;

    const currentVoiceText = buildVoiceoverText(project.shots);
    const voiceSignature = `${project.voiceId || ''}|${project.voiceEmotion || ''}|${currentVoiceText}`;
    const canReuseVoice = Boolean(latestJob?.voiceMediaId)
      && latestJob?.voiceText === currentVoiceText
      && (!latestJob?.voiceSignature || latestJob.voiceSignature === voiceSignature);

    const jobId = `job_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    const job = await store.saveJob({
      id: jobId,
      projectId,
      tier: tier.id,
      model: tier.model,
      mode: 'single_shot_reroll',
      productionMode: 'multi_shot',
      targetShotId: shot.id,
      status: 'running',
      progress: 10,
      stageLabel: `正在提交第 ${shot.order} 镜重抽任务...`,
      providerTaskId: null,
      providerModel: null,
      error: null,
      fallbackSuggested: false,
      shotTasks: [],
      voiceMediaId: canReuseVoice ? latestJob.voiceMediaId : null,
      voiceText: canReuseVoice ? currentVoiceText : '',
      voiceSignature,
      bgmMediaId: latestJob?.bgmMediaId ?? null,
      outputVideo: null,
      outputThumbnail: null,
    });
    await store.updateProject(projectId, (cur) => ({ ...cur, tier: tier.id, latestJobId: jobId }));
    emit('job.updated', { job });

    const markedProject = await store.updateProject(projectId, (cur) => ({
      ...cur,
      shots: (cur.shots || []).map((s) => (
        s.id === shot.id ? { ...s, clipStatus: 'polling', clipTaskId: null, clipError: null } : s
      )),
    }));
    if (markedProject) emit('project.updated', { project: markedProject });

    void (async () => {
      const productUrls = await uploadProjectImagesToProvider(project);
      let refUrl = await uploadFrameUrl(project.lockFrame?.id);
      if (!refUrl) refUrl = productUrls[0] || '';

      const sortedShots = [...(project.shots || [])].sort((a, b) => (a.order || 0) - (b.order || 0));
      const shotIdx = Math.max(0, sortedShots.findIndex((s) => s.id === shot.id));
      const selectedPose = project.ipAvatar
        ? selectIpPoseForShot(project.ipAvatar, shot, shotIdx, sortedShots.length)
        : { poseId: 'talking_head', media: null };
      const shotIpUrl = selectedPose.media ? await uploadFrameUrl(selectedPose.media.id) : '';
      const effectiveFirstFrame = shotIpUrl || refUrl;
      const effectiveRefs = shotIpUrl
        ? [shotIpUrl, ...productUrls.filter((u) => u && u !== shotIpUrl)]
        : (refUrl ? [refUrl] : []);

      let voiceMediaId = job.voiceMediaId ?? null;
      let voiceText = job.voiceText || '';
      let bgmMediaId = job.bgmMediaId ?? null;
      if (!voiceMediaId) {
        const synth = await synthesizeProjectAudio(project, scene, jobId, { skipBgm: Boolean(bgmMediaId) });
        voiceMediaId = synth.voiceMedia?.id ?? null;
        voiceText = synth.voiceText || currentVoiceText;
        bgmMediaId = bgmMediaId ?? synth.bgmMedia?.id ?? null;
      }

      const prompt = compileVideoPrompt({
        project,
        scene,
        productDna: project.productDna ?? null,
        workflowOption: project.workflowChoice ?? null,
        tierId: tier.id,
        shot,
        refCount: shotIpUrl ? productUrls.filter((u) => u && u !== shotIpUrl).length : (refUrl ? 1 : 0),
        useFirstLast: false,
        hasIpAvatar: Boolean(shotIpUrl),
        hasVoiceSample: false,
      });
      const submitMode = tier.id === 'flagship_h3' && effectiveRefs.length ? 'collection' : 'keyframe';
      const submitted = await matrix.submitVideo({
        model: tier.model,
        prompt,
        duration: shotSubmitDuration(shot.seconds, tier),
        resolution: tier.defaultResolution,
        ratio: project.ratio || '9:16',
        mode: submitMode,
        firstFrameUrl: effectiveFirstFrame,
        referenceImageUrls: effectiveRefs,
      });

      await updateJobProgress(jobId, 68, '单镜重抽渲染排队中...', {
        status: 'polling',
        providerTaskId: submitted.taskId,
        providerModel: submitted.model,
        voiceMediaId,
        voiceText,
        voiceSignature,
        bgmMediaId,
      });
      const afterSubmit = await store.updateProject(projectId, (cur) => ({
        ...cur,
        shots: (cur.shots || []).map((s) => (
          s.id === shot.id ? { ...s, clipStatus: 'polling', clipTaskId: submitted.taskId, clipError: null } : s
        )),
      }));
      if (afterSubmit) emit('project.updated', { project: afterSubmit });
    })().catch(async (err) => {
      const message = String(err?.message ?? err);
      const failedJob = await store.updateJob(jobId, {
        status: 'failed',
        progress: 100,
        stageLabel: '单镜重抽提交失败',
        error: message,
      });
      emit('job.updated', { job: failedJob });
      const updated = await store.updateProject(projectId, (cur) => ({
        ...cur,
        shots: (cur.shots || []).map((s) => (
          s.id === shot.id ? { ...s, clipStatus: 'failed', clipError: message } : s
        )),
      }));
      if (updated) emit('project.updated', { project: updated });
    });

    return { job, project: markedProject ?? project };
  }

  async function reassembleMultiShotUnlocked(projectId) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });

    const shots = Array.isArray(project.shots) ? project.shots : [];
    if (!shots.length) {
      throw Object.assign(new Error('当前项目还没有分镜，请先生成脚本'), { code: 'INVALID_ARGUMENTS' });
    }
    const missing = shots.filter((s) => !s.clipMedia?.id);
    if (missing.length) {
      throw Object.assign(
        new Error(`还有 ${missing.length} 镜没有生成视频（第 ${missing.map((s) => s.order).join('、')} 镜），请先生成或重抽再拼接`),
        { code: 'INVALID_ARGUMENTS' },
      );
    }

    const scenes = await loadScenes();
    const scene = scenes.find((s) => s.id === project.sceneId) ?? scenes[0];
    const latestJob = project.latestJobId ? await store.getJob(project.latestJobId) : null;
    const tierId = project.tier || 'token_plan';
    const tier = VIDEO_TIERS.find((t) => t.id === tierId) ?? VIDEO_TIERS[0];

    const currentVoiceText = buildVoiceoverText(project.shots);
    const voiceSignature = `${project.voiceId || ''}|${project.voiceEmotion || ''}|${currentVoiceText}`;
    const canReuseVoice = Boolean(latestJob?.voiceMediaId)
      && latestJob?.voiceText === currentVoiceText
      && (!latestJob?.voiceSignature || latestJob.voiceSignature === voiceSignature);

    const jobId = `job_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    const job = await store.saveJob({
      id: jobId,
      projectId,
      tier: tier.id,
      model: 'local-ffmpeg',
      mode: 'reassemble',
      productionMode: 'multi_shot',
      status: 'running',
      progress: 20,
      stageLabel: '正在重新合成配音与背景音乐...',
      providerTaskId: null,
      error: null,
      fallbackSuggested: false,
      shotTasks: [],
      voiceMediaId: canReuseVoice ? latestJob.voiceMediaId : null,
      voiceText: canReuseVoice ? currentVoiceText : '',
      voiceSignature,
      bgmMediaId: latestJob?.bgmMediaId ?? null,
      outputVideo: null,
      outputThumbnail: null,
    });
    await store.updateProject(projectId, (cur) => ({ ...cur, latestJobId: jobId }));
    emit('job.updated', { job });

    void (async () => {
      let voiceMediaId = job.voiceMediaId ?? null;
      let voiceText = job.voiceText || '';
      let bgmMediaId = job.bgmMediaId ?? null;
      if (!voiceMediaId) {
        const synth = await synthesizeProjectAudio(project, scene, jobId, { skipBgm: Boolean(bgmMediaId) });
        voiceMediaId = synth.voiceMedia?.id ?? null;
        voiceText = synth.voiceText || currentVoiceText;
        bgmMediaId = bgmMediaId ?? synth.bgmMedia?.id ?? null;
      }
      const jobWithAudio = await store.updateJob(jobId, {
        voiceMediaId,
        voiceText,
        voiceSignature,
        bgmMediaId,
        progress: 60,
        stageLabel: '正在拼接最新分镜成片...',
      });
      emit('job.updated', { job: jobWithAudio });

      const finalVideo = await assembleShotsToVideo(jobWithAudio, project);
      await finalizeAssembledJob(jobWithAudio, project, finalVideo, {
        stageLabel: '成片已重新拼接，可预览与导出',
      });
    })().catch(async (err) => {
      const failedJob = await store.updateJob(jobId, {
        status: 'failed',
        progress: 100,
        stageLabel: '重新拼接失败',
        error: String(err?.message ?? err),
      });
      emit('job.updated', { job: failedJob });
    });

    const currentProject = await store.getProject(projectId);
    return { job, project: currentProject ?? project };
  }

  async function pollPendingJobsOnce() {
    if (isDisposed() || pollingBusy) return;
    pollingBusy = true;
    try {
      const jobs = await store.listJobs();
      const pending = jobs.filter((j) => j.status === 'polling');
      for (const job of pending) {
        if (isDisposed()) break;
        try {
          if (job.mode === 'multi_shot') {
            await pollMultiShotJob(job);
            continue;
          }
          if (job.mode === 'single_shot_reroll') {
            await pollRerollJob(job);
            continue;
          }
          if (!job.providerTaskId) continue;

          // 原有单镜任务轮询逻辑：先查云端，未完成且超过轮询窗口才判超时，避免重启误杀已完成任务。
          const res = await matrix.queryVideo({
            taskId: job.providerTaskId,
            model: job.providerModel || job.model,
            projectId: job.projectId,
          });
          if (isDisposed()) break;
          if (res.state === 'done' && res.media) {
            const project = await store.getProject(job.projectId);
            if (!project) continue;
            const voiceMedia = job.voiceMediaId ? await mediaStore.getMeta(job.voiceMediaId) : null;
            const bgmMedia = job.bgmMediaId ? await mediaStore.getMeta(job.bgmMediaId) : null;
            await finalizeJobWithVideo(job, project, res.media, { voiceMedia, bgmMedia });
          } else if (isJobPollExpired(job)) {
            const failedJob = await store.updateJob(job.id, {
              status: 'failed',
              progress: 100,
              stageLabel: '生成超时',
              error: '云端视频渲染超时（超过 30 分钟），请重试',
            });
            emit('job.updated', { job: failedJob });
          } else {
            const nextProg = Math.min(82, (Number(job.progress) || 68) + 2);
            await updateJobProgress(job.id, nextProg, `云端渲染中（${res.providerStatus || 'processing'}）...`, { queryAttempts: 0 });
          }
        } catch (err) {
          if (isDisposed()) break;
          const message = String(err?.message ?? err);
          const attempts = Number(job.queryAttempts || 0) + 1;
          const isProviderError = err?.code === 'CONNECTOR_PROVIDER_ERROR';
          if (isProviderError || attempts >= MAX_TRANSIENT_QUERY_ATTEMPTS) {
            const failedJob = await store.updateJob(job.id, {
              status: 'failed',
              progress: 100,
              stageLabel: '生成失败',
              error: message,
              queryAttempts: attempts,
            });
            emit('job.updated', { job: failedJob });
          } else if (isJobPollExpired(job)) {
            const failedJob = await store.updateJob(job.id, {
              status: 'failed',
              progress: 100,
              stageLabel: '生成超时',
              error: '云端视频渲染超时（超过 30 分钟），请重试',
              queryAttempts: attempts,
            });
            emit('job.updated', { job: failedJob });
          } else {
            await updateJobProgress(
              job.id,
              Math.min(82, (Number(job.progress) || 68) + 1),
              `云端查询重试中（${attempts}/${MAX_TRANSIENT_QUERY_ATTEMPTS}）...`,
              { queryAttempts: attempts },
            );
          }
        }
      }
    } finally {
      pollingBusy = false;
    }
  }

  return {
    executeJobSubmission,
    executeSingleShotSubmission,
    executeMultiShotSubmission,
    pollMultiShotJob,
    pollRerollJob,
    regenerateSingleShotUnlocked,
    reassembleMultiShotUnlocked,
    pollPendingJobsOnce,
  };
}
