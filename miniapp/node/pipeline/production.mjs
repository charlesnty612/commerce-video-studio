import { randomUUID } from 'node:crypto';
import { unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  buildSubtitleCues,
  generateAssDocument,
  generateCoverCardAss,
  normalizePostProduction,
} from '../post-production.mjs';
import { runVideoQc } from '../qc.mjs';
import { RATIO_DIMENSIONS, canApplyXfade } from '../ffmpeg.mjs';
import { effectiveShotDuration } from './helpers.mjs';
import { prepareSfxTrack } from './video-jobs.mjs';

/**
 * 成片后期与多镜拼接相关的共享流程（从 pipeline.mjs 抽离，行为保持不变）：
 * ASS 字幕/角标准备、封面缩略图、单镜成片收尾、多镜拼接收尾与拼接主流程。
 */
export function createProductionHelpers({ context, store, mediaStore, ffmpeg, emit }) {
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

  return {
    updateJobProgress,
    preparePostProductionAss,
    renderProjectThumbnail,
    finalizeJobWithVideo,
    finalizeAssembledJob,
    assembleShotsToVideo,
  };
}
