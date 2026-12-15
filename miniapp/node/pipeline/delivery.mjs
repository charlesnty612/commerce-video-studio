import { randomUUID } from 'node:crypto';
import { readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { RATIO_DIMENSIONS, canApplyXfade } from '../ffmpeg.mjs';
import { createLedger } from '../ledger.mjs';
import {
  buildSubtitleCues,
  generateSrtDocument,
  normalizePostProduction,
} from '../post-production.mjs';
import { generateCarouselCardsForProject } from '../carousel-cards.mjs';
import { localizeProjectContent, wrapLocalizedCaption } from '../localization.mjs';
import { buildMultiPlatformCopyPack, formatMultiPlatformCopyText } from '../platform-copy.mjs';
import { runVideoQc } from '../qc.mjs';
import { buildPublishCopyText, createZipBuffer } from '../zip-bundle.mjs';
import { buildVoiceoverText } from './helpers.mjs';
import { prepareSfxTrack } from './video-jobs.mjs';

/** 与多镜拼接一致：结合实际探针时长与裁剪信息计算每镜真实拼接时长。 */
function computeEffectiveClipDurations(shotDurations, shotTrims, probes) {
  return shotDurations.map((sec, idx) => {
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
}

/**
 * 后期交付、A/B 测款变体、多画幅转码、交付包 ZIP、配音试听与自动化 QC 复检。
 */
export function createDeliveryHandlers({
  context,
  store,
  mediaStore,
  matrix,
  ffmpeg,
  ledger = null,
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
}) {
  // 兼容尚未显式注入 ledger 的旧装配：按 dataDir 懒创建同构账本实例。
  const effectiveLedger = ledger ?? (context?.dataDir ? createLedger(context.dataDir) : null);

  /** 阶段二：一键基于已有视频/分镜批量生成多版「黄金 3 秒 Hook」A/B 测款成片 */
  async function generateAbHookVariantsUnlocked(projectId, { hookIndices } = {}) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });

    const ffStatus = await ffmpeg.checkAvailable();
    if (!ffStatus.available) {
      throw Object.assign(new Error('本机未检测到 ffmpeg，无法批量生成 Hook A/B 测款变体'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const hooks = Array.isArray(project.hooks) ? project.hooks.filter(Boolean) : [];
    if (!hooks.length) {
      throw Object.assign(new Error('当前项目没有可用的黄金 3 秒开头文案'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }

    const shots = Array.isArray(project.shots) ? project.shots : [];
    const orderedShots = [...shots].sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
    const hasAllMultiClips = orderedShots.length > 0 && orderedShots.every((s) => Boolean(s.clipMedia?.id));
    const realClipPaths = [];
    if (project.tier === 'real_cut' && Array.isArray(project.realClips)) {
      for (const item of project.realClips) {
        const meta = item?.id ? await mediaStore.getMeta(item.id) : null;
        if (meta?.filePath) realClipPaths.push(meta.filePath);
      }
    }
    const hasRealClips = project.tier === 'real_cut' && realClipPaths.length > 0;
    const cleanSingleId = project.rawOutputVideo?.id || null;
    const legacySingleId = project.outputVideo?.id || null;
    if (!hasAllMultiClips && !hasRealClips && !cleanSingleId && !legacySingleId) {
      throw Object.assign(
        new Error('请先生成至少一条成片或完成全部分镜素材后，再一键批量生成 Hook A/B 测款成片'),
        { code: 'INVALID_ARGUMENTS', status: 400 },
      );
    }

    const requested = Array.isArray(hookIndices) && hookIndices.length
      ? hookIndices.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0 && n < hooks.length)
      : hooks.slice(0, 3).map((_, idx) => idx);
    const indices = [...new Set(requested)].slice(0, 3);
    if (!indices.length) {
      throw Object.assign(new Error('hookIndices 参数无效，未匹配到可用开头'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }

    const scenes = await loadScenes();
    const scene = scenes.find((s) => s.id === project.sceneId) ?? scenes[0];
    const latestJob = project.latestJobId ? await store.getJob(project.latestJobId) : null;

    const jobId = `job_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    const job = await store.saveJob({
      id: jobId,
      projectId,
      tier: project.tier || 'token_plan',
      model: 'local-ffmpeg-ab',
      mode: 'ab_variants',
      productionMode: hasAllMultiClips ? 'multi_shot' : 'single',
      status: 'running',
      progress: 10,
      stageLabel: `正在批量生成 ${indices.length} 版黄金 3 秒 A/B 测款成片...`,
      providerTaskId: null,
      error: null,
      fallbackSuggested: false,
      shotTasks: [],
      voiceMediaId: null,
      bgmMediaId: latestJob?.bgmMediaId ?? null,
      outputVideo: null,
      outputThumbnail: null,
    });
    await store.updateProject(projectId, (cur) => ({ ...cur, latestJobId: jobId }));
    emit('job.updated', { job });

    void (async () => {
      const variants = [];
      const postBaseCfg = normalizePostProduction(project.postProduction);
      const bgmMediaId = project.includeBgm === false ? null : (postBaseCfg.customBgmMedia?.id ?? job.bgmMediaId ?? null);
      const bgmMeta = bgmMediaId ? await mediaStore.getMeta(bgmMediaId) : null;
      const wmMeta = postBaseCfg.watermarkMedia?.id ? await mediaStore.getMeta(postBaseCfg.watermarkMedia.id) : null;
      const dims = RATIO_DIMENSIONS[project.ratio || '9:16'] ?? RATIO_DIMENSIONS['9:16'];

      for (let pos = 0; pos < indices.length; pos += 1) {
        const hookIdx = indices[pos];
        const variantTag = String.fromCharCode(65 + pos);
        const variantStartedAt = Date.now();
        const rawHook = String(hooks[hookIdx] || '').trim();
        const cleanHook = rawHook.replace(/^[^：:]{1,12}[：:]\s*"?|"?$/g, '').trim() || rawHook;
        await updateJobProgress(
          jobId,
          15 + Math.round((pos / indices.length) * 75),
          `正在合成 A/B 版本 ${variantTag}（${pos + 1}/${indices.length}）：${cleanHook.slice(0, 14)}...`,
        );

        const variantShots = orderedShots.map((s, idx) => (
          idx === 0 ? { ...s, voiceover: cleanHook } : { ...s }
        ));
        const variantProject = {
          ...project,
          selectedHookIndex: hookIdx,
          shots: variantShots,
          postProduction: normalizePostProduction({
            ...(project.postProduction || {}),
            coverTitle: cleanHook.slice(0, 20),
          }),
        };

        let voiceMedia = null;
        const voiceText = buildVoiceoverText(variantShots);
        if (voiceText) {
          try {
            voiceMedia = await matrix.synthesizeSpeech({
              text: voiceText,
              voiceId: project.voiceId || 'male-qn-qingse',
              emotion: project.voiceEmotion || scene.defaultVoiceEmotion || 'happy',
              projectId: project.id,
            });
          } catch (err) {
            context.logger?.warn?.('ab_variant_tts_skip', { variantTag, message: err?.message });
          }
        }

        let variantVideo = null;
        let coverSourcePath = null;
        if (hasAllMultiClips) {
          variantVideo = await assembleShotsToVideo(
            { ...job, voiceMediaId: voiceMedia?.id ?? null, bgmMediaId },
            variantProject,
            { silentProgress: true, filenamePrefix: `${project.productName || '带货成片'}_Hook${variantTag}` },
          );
          const firstMeta = orderedShots[0]?.clipMedia?.id ? await mediaStore.getMeta(orderedShots[0].clipMedia.id) : null;
          coverSourcePath = firstMeta?.filePath ?? null;
        } else if (hasRealClips) {
          const voiceMeta = voiceMedia ? await mediaStore.getMeta(voiceMedia.id) : null;
          const [caps, clipProbes] = await Promise.all([
            ffmpeg.checkCapabilities(),
            Promise.all(realClipPaths.map((p) => ffmpeg.probe(p).catch(() => ({ duration: 0 })))),
          ]);
          const maxDuration = Number(project.duration) || 10;
          const perClipSec = Math.max(2, Math.min(5, maxDuration / realClipPaths.length));
          const effectiveDurations = clipProbes.map((pr) => Math.min(perClipSec, Number(pr?.duration) || perClipSec));
          const postCfg = normalizePostProduction(variantProject.postProduction);
          const xfadeApplied = canApplyXfade({
            clipDurations: effectiveDurations,
            transition: postCfg.transition,
            transitionDuration: postCfg.transitionDuration,
            hasXfade: caps.xfade,
          });
          const effectiveTd = xfadeApplied ? postCfg.transitionDuration : 0;
          const estTotal = Math.max(
            2,
            effectiveDurations.reduce((sum, sec) => sum + sec, 0) - effectiveTd * Math.max(0, effectiveDurations.length - 1),
          );
          const post = await preparePostProductionAss(variantProject, {
            totalDuration: estTotal,
            transitionDuration: effectiveTd,
            width: dims.width,
            height: dims.height,
          });
          const tempOut = join(mediaStore.mediaDirPath(), `ab_real_${variantTag}_${randomUUID().slice(0, 6)}.mp4`);
          const sfxTrack = await prepareSfxTrack({
            preset: post.cfg.sfxPreset,
            cues: post.cues,
            clipDurations: effectiveDurations,
            transitionDuration: effectiveTd,
            logger: context?.logger,
          });
          try {
            await ffmpeg.concatRealClips({
              clipPaths: realClipPaths,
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
              bgmFadeInSec: post.cfg.bgmFadeInSec,
              bgmFadeOutSec: post.cfg.bgmFadeOutSec,
              sfx: sfxTrack.sfx,
              watermarkPath: wmMeta?.filePath ?? null,
              watermarkPosition: post.cfg.watermarkPosition,
              watermarkOpacity: post.cfg.watermarkOpacity,
            });
            variantVideo = await mediaStore.saveFromLocalPath(tempOut, {
              filename: `${project.productName || '带货成片'}_Hook${variantTag}.mp4`,
              kind: 'video',
              projectId: project.id,
            });
          } finally {
            await sfxTrack.cleanup();
            await Promise.resolve(post.cleanup?.()).catch(() => {});
            await unlink(tempOut).catch(() => {});
          }
          coverSourcePath = realClipPaths[0];
        } else {
          const singleId = cleanSingleId || legacySingleId;
          const baseMeta = await mediaStore.getMeta(singleId);
          if (!baseMeta) throw new Error('找不到基础成片视频文件');
          const voiceMeta = voiceMedia ? await mediaStore.getMeta(voiceMedia.id) : null;
          let post = { cfg: normalizePostProduction(variantProject.postProduction), assPath: null, cleanup: async () => {} };
          if (cleanSingleId) {
            const baseProbe = await ffmpeg.probe(baseMeta.filePath).catch(() => ({ width: 0, height: 0, duration: 0 }));
            post = await preparePostProductionAss(variantProject, {
              totalDuration: baseProbe.duration || Number(project.duration) || 8,
              width: baseProbe.width || dims.width,
              height: baseProbe.height || dims.height,
            });
            coverSourcePath = baseMeta.filePath;
          }
          const tempOut = join(mediaStore.mediaDirPath(), `ab_${variantTag}_${randomUUID().slice(0, 6)}.mp4`);
          const sfxTrack = await prepareSfxTrack({
            preset: post.cfg.sfxPreset,
            cues: post.cues,
            logger: context?.logger,
          });
          try {
            await ffmpeg.muxVideoWithAudio({
              videoPath: baseMeta.filePath,
              voicePath: voiceMeta?.filePath ?? null,
              bgmPath: bgmMeta?.filePath ?? null,
              outputPath: tempOut,
              assPath: post.assPath,
              bgmDucking: post.cfg.bgmDucking,
              voiceSpeed: post.cfg.voiceSpeed,
              normalizeLoudness: post.cfg.normalizeLoudness,
              bgmFadeInSec: post.cfg.bgmFadeInSec,
              bgmFadeOutSec: post.cfg.bgmFadeOutSec,
              sfx: sfxTrack.sfx,
              watermarkPath: wmMeta?.filePath ?? null,
              watermarkPosition: post.cfg.watermarkPosition,
              watermarkOpacity: post.cfg.watermarkOpacity,
            });
            variantVideo = await mediaStore.saveFromLocalPath(tempOut, {
              filename: `${project.productName || '带货成片'}_Hook${variantTag}.mp4`,
              kind: 'video',
              projectId: project.id,
            });
          } finally {
            await sfxTrack.cleanup();
            await Promise.resolve(post.cleanup?.()).catch(() => {});
            await unlink(tempOut).catch(() => {});
          }
        }

        const finalFile = await mediaStore.getMeta(variantVideo.id);
        const thumbSource = coverSourcePath || finalFile?.filePath;
        const thumbMeta = thumbSource ? await renderProjectThumbnail(variantProject, thumbSource) : null;
        variants.push({
          id: `ab_${variantTag.toLowerCase()}_${hookIdx}`,
          variantTag,
          label: `版本 ${variantTag}`,
          hookIndex: hookIdx,
          hookText: cleanHook,
          video: { id: variantVideo.id, url: variantVideo.url },
          thumbnail: thumbMeta ? { id: thumbMeta.id, url: thumbMeta.url } : null,
          createdAt: new Date().toISOString(),
        });
        if (effectiveLedger) {
          try {
            await effectiveLedger.record({
              projectId,
              type: 'ab_variant',
              tier: project.tier || 'token_plan',
              shotCount: 1,
              renderDurationMs: Date.now() - variantStartedAt,
              note: `A/B 测款成片 版本 ${variantTag} (Hook#${hookIdx})`,
            });
          } catch (err) {
            context?.logger?.warn?.('ledger_record_ab_variant_failed', {
              projectId,
              variantTag,
              message: err?.message,
            });
          }
        }
      }

      const completedJob = await store.updateJob(jobId, {
        status: 'completed',
        progress: 100,
        stageLabel: `已生成 ${variants.length} 版 Hook A/B 测款成片，可对比下载`,
        outputVideo: variants[0]?.video ?? null,
        outputThumbnail: variants[0]?.thumbnail ?? null,
      });
      const updatedProject = await store.updateProject(projectId, (cur) => ({
        ...cur,
        abVariants: variants,
      }));
      emit('job.updated', { job: completedJob });
      if (updatedProject) emit('project.updated', { project: updatedProject });
    })().catch(async (err) => {
      const failedJob = await store.updateJob(jobId, {
        status: 'failed',
        progress: 100,
        stageLabel: 'A/B 测款成片生成失败',
        error: String(err?.message ?? err),
      });
      emit('job.updated', { job: failedJob });
    });

    const currentProject = await store.getProject(projectId);
    return { job, project: currentProject ?? project };
  }

  function generateAbHookVariants(projectId, opts = {}) {
    return withProjectStartLock(projectId, () => generateAbHookVariantsUnlocked(projectId, opts));
  }

  /** v2.1：口播配音试听（不创建生成任务，直接返回临时音频供试听） */
  async function previewVoiceover({ text = '', voiceId = 'male-qn-qingse', voiceEmotion = '', emotion = '', voiceSpeed = 1.0, projectId = null } = {}) {
    const cleanText = String(text ?? '').trim();
    if (!cleanText) {
      throw Object.assign(new Error('请先输入试听口播台词'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    let media = await matrix.synthesizeSpeech({
      text: cleanText.slice(0, 120),
      voiceId: String(voiceId || 'male-qn-qingse').trim(),
      emotion: String(voiceEmotion || emotion || 'happy').trim(),
      projectId: projectId || null,
    });
    const speedNum = Number(voiceSpeed);
    const speed = Number.isFinite(speedNum) ? Math.max(0.8, Math.min(1.4, speedNum)) : 1.0;
    if (Math.abs(speed - 1.0) >= 0.02 && media?.id) {
      try {
        const [ffAvail, caps, srcMeta] = await Promise.all([
          ffmpeg.checkAvailable(),
          ffmpeg.checkCapabilities(),
          mediaStore.getMeta(media.id),
        ]);
        if (ffAvail.available && caps.atempo && srcMeta?.filePath) {
          const tempOut = join(mediaStore.mediaDirPath(), `preview_${speed.toFixed(2)}x_${randomUUID().slice(0, 6)}.wav`);
          try {
            await ffmpeg.applyAudioSpeed({ audioPath: srcMeta.filePath, outputPath: tempOut, voiceSpeed: speed });
            media = await mediaStore.saveFromLocalPath(tempOut, {
              filename: `preview_${speed.toFixed(2)}x.wav`,
              kind: 'audio',
              projectId: projectId || null,
            });
          } finally {
            await unlink(tempOut).catch(() => {});
          }
        }
      } catch (err) {
        context.logger?.warn?.('tts_preview_speed_fallback', { message: err?.message });
      }
    }
    return { ok: true, media, audio: media };
  }

  /** v2.1：免重跑云端视频，基于已有原始视频/分镜秒级重渲染后期（字幕/角标/封面/配音/语速/响度） */
  async function rerenderPostProductionUnlocked(projectId, options = {}) {
    let project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });

    const ffStatus = await ffmpeg.checkAvailable();
    if (!ffStatus.available) {
      throw Object.assign(new Error('本机未检测到 ffmpeg，无法执行秒级重渲染后期'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }

    const prevVoiceId = String(project.voiceId || '');
    const prevVoiceEmotion = String(project.voiceEmotion || '');
    const voiceExplicitlyChanged = (
      (options.voiceId !== undefined && String(options.voiceId).trim() !== prevVoiceId)
      || (options.voiceEmotion !== undefined && String(options.voiceEmotion).trim() !== prevVoiceEmotion)
    );

    const prevCustomBgmId = project.postProduction?.customBgmMedia?.id ?? null;
    const patch = {};
    if (options.postProduction && typeof options.postProduction === 'object') {
      patch.postProduction = normalizePostProduction({
        ...(project.postProduction || {}),
        ...options.postProduction,
      });
    }
    if (options.voiceId) patch.voiceId = String(options.voiceId).trim();
    if (options.voiceEmotion) patch.voiceEmotion = String(options.voiceEmotion).trim();
    if (options.includeBgm !== undefined) patch.includeBgm = Boolean(options.includeBgm);
    if (Object.keys(patch).length) {
      project = await updateScript(projectId, patch);
    }
    const nextCustomBgmId = project.postProduction?.customBgmMedia?.id ?? null;

    const shots = Array.isArray(project.shots) ? project.shots : [];
    const orderedShots = [...shots].sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
    const hasAllMultiClips = orderedShots.length > 0 && orderedShots.every((s) => Boolean(s.clipMedia?.id));
    const realClipPaths = [];
    if (project.tier === 'real_cut' && Array.isArray(project.realClips)) {
      for (const item of project.realClips) {
        const meta = item?.id ? await mediaStore.getMeta(item.id) : null;
        if (meta?.filePath) realClipPaths.push(meta.filePath);
      }
    }
    const hasRealClips = project.tier === 'real_cut' && realClipPaths.length > 0;
    const baseVideoId = project.rawOutputVideo?.id || project.outputVideo?.id || null;
    if (!hasAllMultiClips && !hasRealClips && !baseVideoId) {
      throw Object.assign(new Error('请先生成至少一条成片或完成分镜素材后，再使用秒级重渲染后期'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }

    const scenes = await loadScenes();
    const scene = scenes.find((s) => s.id === project.sceneId) ?? scenes[0];
    const latestJob = project.latestJobId ? await store.getJob(project.latestJobId) : null;
    const currentVoiceText = buildVoiceoverText(project.shots);
    const voiceSignature = `${project.voiceId || ''}|${project.voiceEmotion || ''}|${currentVoiceText}`;
    let canReuseVoice = false;
    if (options.reSynthesizeVoice === true) {
      canReuseVoice = false;
    } else if (options.reSynthesizeVoice === false) {
      canReuseVoice = Boolean(latestJob?.voiceMediaId)
        && !voiceExplicitlyChanged
        && (!latestJob?.voiceText || latestJob.voiceText === currentVoiceText)
        && (!latestJob?.voiceSignature || latestJob.voiceSignature === voiceSignature);
    } else {
      canReuseVoice = Boolean(latestJob?.voiceMediaId)
        && !voiceExplicitlyChanged
        && latestJob?.voiceText === currentVoiceText
        && (!latestJob?.voiceSignature || latestJob.voiceSignature === voiceSignature);
    }

    const jobId = `job_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    const job = await store.saveJob({
      id: jobId,
      projectId,
      tier: project.tier || 'token_plan',
      model: 'local-ffmpeg-post',
      mode: 'rerender_post',
      productionMode: hasAllMultiClips ? 'multi_shot' : 'single',
      status: 'running',
      progress: 15,
      stageLabel: '正在准备音频与后期配置（无需重跑云端视频）...',
      providerTaskId: null,
      error: null,
      fallbackSuggested: false,
      shotTasks: [],
      voiceMediaId: canReuseVoice ? latestJob.voiceMediaId : null,
      voiceText: canReuseVoice ? currentVoiceText : '',
      voiceSignature,
      bgmMediaId: project.includeBgm === false
        ? null
        : (nextCustomBgmId ?? (latestJob?.bgmMediaId && latestJob.bgmMediaId !== prevCustomBgmId ? latestJob.bgmMediaId : null)),
      outputVideo: null,
      outputThumbnail: null,
    });
    await store.updateProject(projectId, (cur) => ({ ...cur, latestJobId: jobId }));
    emit('job.updated', { job });

    void (async () => {
      let voiceMediaId = job.voiceMediaId ?? null;
      let voiceText = job.voiceText || '';
      let bgmMediaId = job.bgmMediaId ?? null;
      const needVoice = !voiceMediaId && Boolean(currentVoiceText);
      const needBgm = project.includeBgm !== false && !bgmMediaId && Boolean(scene.bgmMood);
      if (needVoice || needBgm) {
        const synth = await synthesizeProjectAudio(project, scene, jobId, {
          skipVoice: !needVoice,
          skipBgm: !needBgm,
        });
        if (needVoice) {
          voiceMediaId = synth.voiceMedia?.id ?? null;
          voiceText = synth.voiceText || currentVoiceText;
        }
        if (needBgm) {
          bgmMediaId = synth.bgmMedia?.id ?? null;
        }
      }
      const jobWithAudio = await store.updateJob(jobId, {
        voiceMediaId,
        voiceText,
        voiceSignature,
        bgmMediaId,
        progress: 65,
        stageLabel: '正在本地秒级重烧字幕、角标与封面卡...',
      });
      emit('job.updated', { job: jobWithAudio });

      if (hasAllMultiClips) {
        const finalVideo = await assembleShotsToVideo(jobWithAudio, project);
        await finalizeAssembledJob(jobWithAudio, project, finalVideo, {
          stageLabel: '后期已秒级重渲染完成，可预览与导出',
        });
        return;
      }

      if (hasRealClips) {
        const voiceMeta = voiceMediaId ? await mediaStore.getMeta(voiceMediaId) : null;
        const bgmMeta = bgmMediaId ? await mediaStore.getMeta(bgmMediaId) : null;
        const [caps, clipProbes] = await Promise.all([
          ffmpeg.checkCapabilities(),
          Promise.all(realClipPaths.map((fp) => ffmpeg.probe(fp).catch(() => ({ duration: 0 })))),
        ]);
        const maxDuration = Number(project.duration) || 10;
        const perClipSec = Math.max(2, Math.min(5, maxDuration / realClipPaths.length));
        const effectiveDurations = clipProbes.map((pr) => Math.min(perClipSec, Number(pr?.duration) || perClipSec));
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
        const tempOut = join(mediaStore.mediaDirPath(), `post_real_${randomUUID().slice(0, 8)}.mp4`);
        const sfxTrack = await prepareSfxTrack({
          preset: post.cfg.sfxPreset,
          cues: post.cues,
          clipDurations: effectiveDurations,
          transitionDuration: effectiveTd,
          logger: context?.logger,
        });
        let finalVideo;
        try {
          await ffmpeg.concatRealClips({
            clipPaths: realClipPaths,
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
            bgmFadeInSec: post.cfg.bgmFadeInSec,
            bgmFadeOutSec: post.cfg.bgmFadeOutSec,
            sfx: sfxTrack.sfx,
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
          await sfxTrack.cleanup();
          await Promise.resolve(post.cleanup?.()).catch(() => {});
          await unlink(tempOut).catch(() => {});
        }
        await finalizeJobWithVideo(jobWithAudio, project, finalVideo, {
          skipVisualPost: true,
          coverSourcePath: realClipPaths[0],
        });
        return;
      }

      const rawMeta = await mediaStore.getMeta(baseVideoId);
      if (!rawMeta) throw new Error('找不到原始视频文件，无法重渲染后期');
      const voiceMeta = voiceMediaId ? await mediaStore.getMeta(voiceMediaId) : null;
      const bgmMeta = bgmMediaId ? await mediaStore.getMeta(bgmMediaId) : null;
      await finalizeJobWithVideo(
        jobWithAudio,
        project,
        { id: rawMeta.id, url: rawMeta.url },
        { voiceMedia: voiceMeta, bgmMedia: bgmMeta },
      );
    })().catch(async (err) => {
      const failedJob = await store.updateJob(jobId, {
        status: 'failed',
        progress: 100,
        stageLabel: '秒级重渲染后期失败',
        error: String(err?.message ?? err),
      });
      emit('job.updated', { job: failedJob });
    });

    const latestProject = await store.getProject(projectId);
    return { ok: true, job, project: latestProject ?? project };
  }

  function rerenderPostProduction(projectId, options = {}) {
    return withProjectStartLock(projectId, () => rerenderPostProductionUnlocked(projectId, options));
  }

  /** v2.1：多平台画幅一键转码（9:16 / 1:1 / 16:9，支持高斯模糊背景填充或居中裁切） */
  async function transcodeProjectRatio(projectId, { ratio = '1:1', fitMode = 'blur_pad' } = {}) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });
    if (!RATIO_DIMENSIONS[ratio]) {
      throw Object.assign(new Error('目标画幅仅支持 9:16、1:1 或 16:9'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const cleanFit = fitMode === 'crop' ? 'crop' : 'blur_pad';
    const sourceId = project.outputVideo?.id || project.rawOutputVideo?.id;
    if (!sourceId) {
      throw Object.assign(new Error('请先生成成片后再进行多画幅转码'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const ffStatus = await ffmpeg.checkAvailable();
    if (!ffStatus.available) {
      throw Object.assign(new Error('本机未检测到 ffmpeg，无法执行多画幅转码'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const sourceMeta = await mediaStore.getMeta(sourceId);
    if (!sourceMeta) throw Object.assign(new Error('找不到成片文件'), { code: 'NOT_FOUND' });

    const safeRatio = ratio.replace(':', 'x');
    const tempOut = join(mediaStore.mediaDirPath(), `ratio_${safeRatio}_${randomUUID().slice(0, 6)}.mp4`);
    let savedVideo;
    try {
      await ffmpeg.transcodeAspectRatio({
        videoPath: sourceMeta.filePath,
        outputPath: tempOut,
        ratio,
        fitMode: cleanFit,
      });
      savedVideo = await mediaStore.saveFromLocalPath(tempOut, {
        filename: `${project.productName || '带货成片'}_${safeRatio}.mp4`,
        kind: 'video',
        projectId: project.id,
      });
    } finally {
      await unlink(tempOut).catch(() => {});
    }

    const exportItem = {
      id: `ratio_${safeRatio}_${cleanFit}`,
      ratio,
      fitMode: cleanFit,
      video: { id: savedVideo.id, url: savedVideo.url },
      createdAt: new Date().toISOString(),
    };
    const updated = await store.updateProject(projectId, (cur) => {
      const existing = Array.isArray(cur.ratioExports) ? cur.ratioExports : [];
      const filtered = existing.filter((e) => !(e.ratio === ratio && e.fitMode === cleanFit));
      return {
        ...cur,
        ratioExports: [exportItem, ...filtered],
      };
    });
    emit('project.updated', { project: updated });
    return { ok: true, project: updated, exportItem, ratioExport: exportItem };
  }

  /** v2.1：一键打包零依赖投放交付包 ZIP（成片 + A/B 变体 + 多画幅 + 封面 + SRT 字幕 + 发布文案） */
  async function exportDeliveryBundle(projectId) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });

    const entries = [];
    const safeBase = String(project.productName || project.title || 'commerce-bundle')
      .replace(/[\\/:*?"<>|\r\n]+/g, '_')
      .trim()
      .slice(0, 40) || 'commerce-bundle';

    async function appendMedia(mediaId, zipPath) {
      if (!mediaId) return false;
      const meta = await mediaStore.getMeta(mediaId);
      if (!meta?.filePath) return false;
      try {
        const data = await readFile(meta.filePath);
        entries.push({ name: zipPath, data, compress: false });
        return true;
      } catch {
        return false;
      }
    }

    await appendMedia(project.outputVideo?.id, `01_主成片_${safeBase}.mp4`);
    await appendMedia(project.outputThumbnail?.id, `02_封面卡_${safeBase}.jpg`);

    for (const v of (project.abVariants || [])) {
      const tag = String(v.variantTag || 'A').replace(/[^A-Za-z0-9_-]/g, '');
      await appendMedia(v?.video?.id, `ab_variants/Hook_${tag}_${safeBase}.mp4`);
      await appendMedia(v?.thumbnail?.id, `ab_variants/Hook_${tag}_封面.jpg`);
    }

    for (const r of (project.ratioExports || [])) {
      const tag = String(r.ratio || '1:1').replace(':', 'x');
      await appendMedia(r?.video?.id, `ratio_exports/${safeBase}_${tag}_${r.fitMode || 'blur_pad'}.mp4`);
    }

    const cues = buildSubtitleCues(project, { totalDuration: Number(project.duration) || 8 });
    const srtText = generateSrtDocument(cues);
    if (srtText) {
      entries.push({ name: 'subtitles.srt', data: srtText, compress: true });
    }

    const copyText = buildPublishCopyText(project);
    entries.push({ name: 'publish-copy.txt', data: copyText, compress: true });

    const platformPack = buildMultiPlatformCopyPack(project);
    entries.push({ name: 'platform-copy/publish-copy-pack.txt', data: formatMultiPlatformCopyText(platformPack), compress: true });
    entries.push({ name: 'platform-copy/platform-copy.json', data: JSON.stringify(platformPack, null, 2), compress: true });

    const cards = Array.isArray(project.carouselCards) ? project.carouselCards : [];
    for (let i = 0; i < cards.length; i += 1) {
      const card = cards[i];
      const idx = String(Math.max(1, Math.floor(Number(card?.index) || (i + 1)))).padStart(2, '0');
      const role = String(card?.role || 'card').replace(/[^A-Za-z0-9_-]/g, '');
      await appendMedia(card?.media?.id, `carousel_cards/${idx}_${role}_${safeBase}.jpg`);
    }

    const manifest = {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      projectId: project.id,
      title: project.title,
      productName: project.productName,
      targetPlatform: project.targetPlatform || 'douyin',
      ratio: project.ratio || '9:16',
      compliance: project.compliance || null,
      files: entries.map((e) => e.name),
    };
    entries.push({ name: 'manifest.json', data: JSON.stringify(manifest, null, 2), compress: true });

    const buffer = createZipBuffer(entries);
    return {
      filename: `${safeBase}_投放交付包.zip`,
      buffer,
      entryNames: entries.map((e) => e.name),
    };
  }

  /** 对已生成成片手动或重新执行自动化质检并回写 project.qcReport。 */
  async function runProjectQc(projectId) {
    const project = await store.getProject(projectId);
    if (!project) {
      const err = new Error('未找到对应的带货项目');
      err.status = 404;
      throw err;
    }
    if (!project.outputVideo?.id) {
      const err = new Error('当前项目尚未生成成片，无法执行质检');
      err.status = 400;
      throw err;
    }
    const meta = await mediaStore.getMeta(project.outputVideo.id);
    if (!meta?.filePath) {
      const err = new Error('未找到成片本地文件，请重新生成成片后再质检');
      err.status = 404;
      throw err;
    }
    const qcReport = await runVideoQc({ videoPath: meta.filePath, project, ffmpeg });
    const updated = await store.updateProject(projectId, (cur) => ({
      ...cur,
      qcReport,
    }));
    emit('project.updated', { project: updated });
    return { project: updated, qcReport };
  }

  /** v2.5：指定视频秒数自定义抽帧并重生成封面卡 */
  async function extractCustomCoverFrame(projectId, { timestampSec, coverTitle, coverCardEnabled } = {}) {
    let project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND', status: 404 });

    const rawTsMissing = timestampSec === '' || timestampSec === null || timestampSec === undefined;
    const tsNum = rawTsMissing ? NaN : Number(timestampSec);
    if (!Number.isFinite(tsNum) || tsNum < 0 || tsNum > 600) {
      throw Object.assign(new Error('请提供有效的抽帧秒数 timestampSec（0 - 600）'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const sourceId = project.rawOutputVideo?.id || project.outputVideo?.id;
    if (!sourceId) {
      throw Object.assign(new Error('当前项目尚未生成成片，无法抽取封面帧'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const ffStatus = await ffmpeg.checkAvailable();
    if (!ffStatus.available) {
      throw Object.assign(new Error('本机未检测到 ffmpeg，无法抽取自定义封面帧'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const sourceMeta = await mediaStore.getMeta(sourceId);
    if (!sourceMeta?.filePath) {
      throw Object.assign(new Error('找不到成片本地文件'), { code: 'NOT_FOUND', status: 404 });
    }

    const nextPost = normalizePostProduction({
      ...(project.postProduction || {}),
      coverTimestamp: Number(tsNum.toFixed(2)),
      ...(coverTitle !== undefined ? { coverTitle: String(coverTitle) } : {}),
      ...(coverCardEnabled !== undefined ? { coverCardEnabled: Boolean(coverCardEnabled) } : {}),
    });
    project = await updateScript(projectId, { postProduction: nextPost });

    const thumbMeta = await renderProjectThumbnail(project, sourceMeta.filePath, {
      timestampSec: nextPost.coverTimestamp,
    });
    if (!thumbMeta) {
      throw Object.assign(new Error('封面帧抽取失败，请确认视频文件完整'), { code: 'INTERNAL_ERROR', status: 500 });
    }
    const updated = await store.updateProject(projectId, (cur) => ({
      ...cur,
      outputThumbnail: { id: thumbMeta.id, url: thumbMeta.url },
    }));
    emit('project.updated', { project: updated });
    return {
      ok: true,
      project: updated,
      thumbnail: { id: thumbMeta.id, url: thumbMeta.url },
      timestampSec: nextPost.coverTimestamp,
    };
  }

/** v2.6：零云端视频额度多语种出海本地化（翻译脚本/字幕/文案 + 目标语种 TTS + 本地 FFmpeg 重渲） */
  async function localizeProject(projectId, { targetLang, voiceId, voiceEmotion } = {}) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND', status: 404 });

    const ffStatus = await ffmpeg.checkAvailable();
    if (!ffStatus.available) {
      throw Object.assign(new Error('本机未检测到 ffmpeg，无法执行多语种本地化重渲'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }

    const baseCfg = normalizePostProduction(project.postProduction);
    // 本地化最终 mux 复用干净底片时，保留多镜/多片段的实际切换时间轴供 whoosh 使用。
    let localizedSfxTimeline = null;
    let tempCleanBase = null;
    let baseVideoPath = null;
    if (project.rawOutputVideo?.id) {
      const rawMeta = await mediaStore.getMeta(project.rawOutputVideo.id);
      if (rawMeta?.filePath) baseVideoPath = rawMeta.filePath;
    }
    if (!baseVideoPath && project.productionMode === 'multi_shot') {
      const orderedShots = [...(project.shots || [])].sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
      if (orderedShots.length && orderedShots.every((s) => Boolean(s.clipMedia?.id))) {
        const metas = await Promise.all(orderedShots.map((s) => mediaStore.getMeta(s.clipMedia.id)));
        if (metas.every((m) => Boolean(m?.filePath))) {
          tempCleanBase = join(mediaStore.mediaDirPath(), `loc_base_${randomUUID().slice(0, 6)}.mp4`);
          const pendingShotDurations = orderedShots.map((s) => Number(s.seconds) || 0);
          const pendingShotTrims = orderedShots.map((s) => (s.trimStart || s.trimEnd ? { start: s.trimStart, end: s.trimEnd } : null));
          const [caps, probes] = await Promise.all([
            ffmpeg.checkCapabilities(),
            Promise.all(metas.map((m) => ffmpeg.probe(m.filePath).catch(() => ({ duration: 0 })))),
          ]);
          const effectiveDurations = computeEffectiveClipDurations(pendingShotDurations, pendingShotTrims, probes);
          const xfadeApplied = canApplyXfade({
            clipDurations: effectiveDurations,
            transition: baseCfg.transition,
            transitionDuration: baseCfg.transitionDuration,
            hasXfade: caps.xfade,
          });
          const effectiveTd = xfadeApplied ? baseCfg.transitionDuration : 0;
          const baseTotal = Math.max(
            1,
            effectiveDurations.reduce((sum, sec) => sum + sec, 0) - effectiveTd * Math.max(0, effectiveDurations.length - 1),
          );
          localizedSfxTimeline = { clipDurations: effectiveDurations, transitionDuration: effectiveTd };
          const baseCues = buildSubtitleCues(
            { ...project, shots: orderedShots },
            {
              totalDuration: baseTotal,
              shotDurations: effectiveDurations,
              transitionDuration: effectiveTd,
            },
          );
          const baseSfx = await prepareSfxTrack({
            preset: baseCfg.sfxPreset,
            cues: baseCues,
            clipDurations: effectiveDurations,
            transitionDuration: effectiveTd,
            logger: context?.logger,
          });
          try {
            await ffmpeg.assembleMultiShotVideo({
              clipPaths: metas.map((m) => m.filePath),
              outputPath: tempCleanBase,
              ratio: project.ratio || '9:16',
              shotDurations: pendingShotDurations,
              shotTrims: pendingShotTrims,
              transition: baseCfg.transition,
              transitionDuration: baseCfg.transitionDuration,
              bgmFadeInSec: baseCfg.bgmFadeInSec,
              bgmFadeOutSec: baseCfg.bgmFadeOutSec,
              sfx: baseSfx.sfx,
            });
          } finally {
            await baseSfx.cleanup();
          }
          baseVideoPath = tempCleanBase;
        }
      }
    }
    if (!baseVideoPath && project.tier === 'real_cut' && Array.isArray(project.realClips) && project.realClips.length) {
      const metas = await Promise.all(project.realClips.map((c) => (c?.id ? mediaStore.getMeta(c.id) : null)));
      const clipPaths = metas.map((m) => m?.filePath).filter(Boolean);
      if (clipPaths.length) {
        tempCleanBase = join(mediaStore.mediaDirPath(), `loc_base_${randomUUID().slice(0, 6)}.mp4`);
        const maxDuration = Number(project.duration) || 10;
        const perClipSec = Math.max(2, Math.min(5, maxDuration / clipPaths.length));
        const [caps, clipProbes] = await Promise.all([
          ffmpeg.checkCapabilities(),
          Promise.all(clipPaths.map((p) => ffmpeg.probe(p).catch(() => ({ duration: 0 })))),
        ]);
        const effectiveDurations = clipProbes.map((pr) => {
          const actual = Number(pr?.duration) || perClipSec;
          return Math.min(perClipSec, actual);
        });
        const xfadeApplied = canApplyXfade({
          clipDurations: effectiveDurations,
          transition: baseCfg.transition,
          transitionDuration: baseCfg.transitionDuration,
          hasXfade: caps.xfade,
        });
        const effectiveTd = xfadeApplied ? baseCfg.transitionDuration : 0;
        const baseTotal = Math.max(
          2,
          effectiveDurations.reduce((sum, sec) => sum + sec, 0) - effectiveTd * Math.max(0, effectiveDurations.length - 1),
        );
        localizedSfxTimeline = { clipDurations: effectiveDurations, transitionDuration: effectiveTd };
        const baseCues = buildSubtitleCues(project, { totalDuration: baseTotal, transitionDuration: effectiveTd });
        const baseSfx = await prepareSfxTrack({
          preset: baseCfg.sfxPreset,
          cues: baseCues,
          clipDurations: effectiveDurations,
          transitionDuration: effectiveTd,
          logger: context?.logger,
        });
        try {
          await ffmpeg.concatRealClips({
            clipPaths,
            outputPath: tempCleanBase,
            ratio: project.ratio || '9:16',
            transition: baseCfg.transition,
            transitionDuration: baseCfg.transitionDuration,
            bgmFadeInSec: baseCfg.bgmFadeInSec,
            bgmFadeOutSec: baseCfg.bgmFadeOutSec,
            sfx: baseSfx.sfx,
          });
        } finally {
          await baseSfx.cleanup();
        }
        baseVideoPath = tempCleanBase;
      }
    }
    if (!baseVideoPath && project.outputVideo?.id) {
      const outMeta = await mediaStore.getMeta(project.outputVideo.id);
      if (outMeta?.filePath) baseVideoPath = outMeta.filePath;
    }
    if (!baseVideoPath) {
      throw Object.assign(new Error('请先生成至少一条成片后，再一键本地化导出多语种版本'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }

    const localized = await localizeProjectContent({
      project,
      targetLang,
      agent: context.agent,
    });
    const { locale } = localized;

    const cleanPriceTag = locale.code !== 'ja' && /[\u4e00-\u9fff]/.test(baseCfg.priceTag || '')
      ? ''
      : baseCfg.priceTag;
    const postCfg = normalizePostProduction({
      ...baseCfg,
      badgeText: localized.badgeText,
      coverTitle: localized.coverTitle,
      priceTag: cleanPriceTag,
    });
    const localizedProject = {
      ...project,
      productName: localized.productName,
      sellingPoints: localized.badgeText ? [localized.badgeText] : [],
      hooks: localized.coverTitle ? [localized.coverTitle] : [],
      selectedHookIndex: 0,
      shots: localized.shots,
      publishCopy: localized.publishCopy,
      postProduction: postCfg,
    };

    const chosenVoiceId = String(voiceId || locale.defaultVoiceId).trim();
    const chosenEmotion = String(voiceEmotion || project.voiceEmotion || 'happy').trim();
    const voiceText = buildVoiceoverText(localized.shots);
    let voiceMedia = null;
    if (voiceText) {
      try {
        voiceMedia = await matrix.synthesizeSpeech({
          text: voiceText,
          voiceId: chosenVoiceId,
          emotion: chosenEmotion,
          projectId: project.id,
        });
      } catch (err) {
        if (tempCleanBase) await unlink(tempCleanBase).catch(() => {});
        throw Object.assign(
          new Error(`外语配音合成失败，无法生成出海版本：${err?.message || 'TTS 不可用'}`),
          { code: 'TTS_FAILED', status: 502 },
        );
      }
    }

    const latestJob = project.latestJobId ? await store.getJob(project.latestJobId) : null;
    const bgmMediaId = project.includeBgm === false ? null : (postCfg.customBgmMedia?.id ?? latestJob?.bgmMediaId ?? null);
    const [voiceMeta, bgmMeta, wmMeta, probe] = await Promise.all([
      voiceMedia?.id ? mediaStore.getMeta(voiceMedia.id) : null,
      bgmMediaId ? mediaStore.getMeta(bgmMediaId) : null,
      postCfg.watermarkMedia?.id ? mediaStore.getMeta(postCfg.watermarkMedia.id) : null,
      ffmpeg.probe(baseVideoPath).catch(() => ({ width: 0, height: 0, duration: 0 })),
    ]);

    const dims = RATIO_DIMENSIONS[project.ratio || '9:16'] ?? RATIO_DIMENSIONS['9:16'];
    const post = await preparePostProductionAss(localizedProject, {
      totalDuration: probe.duration || Number(project.duration) || 8,
      width: probe.width || dims.width,
      height: probe.height || dims.height,
      maxCharsPerCue: locale.maxCharsPerLine,
      wordWrap: locale.wordWrap,
      targetLang: locale.code,
    });

    const tempOut = join(mediaStore.mediaDirPath(), `loc_${locale.code}_${randomUUID().slice(0, 6)}.mp4`);
    const sfxTrack = await prepareSfxTrack({
      preset: post.cfg.sfxPreset,
      cues: post.cues,
      clipDurations: localizedSfxTimeline?.clipDurations ?? [],
      transitionDuration: localizedSfxTimeline?.transitionDuration ?? 0,
      logger: context?.logger,
    });
    let localizedVideo = null;
    let thumbMeta = null;
    try {
      await ffmpeg.muxVideoWithAudio({
        videoPath: baseVideoPath,
        voicePath: voiceMeta?.filePath ?? null,
        bgmPath: bgmMeta?.filePath ?? null,
        outputPath: tempOut,
        assPath: post.assPath,
        bgmDucking: post.cfg.bgmDucking,
        voiceSpeed: post.cfg.voiceSpeed,
        normalizeLoudness: post.cfg.normalizeLoudness,
        bgmFadeInSec: post.cfg.bgmFadeInSec,
        bgmFadeOutSec: post.cfg.bgmFadeOutSec,
        sfx: sfxTrack.sfx,
        watermarkPath: wmMeta?.filePath ?? null,
        watermarkPosition: post.cfg.watermarkPosition,
        watermarkOpacity: post.cfg.watermarkOpacity,
      });
      localizedVideo = await mediaStore.saveFromLocalPath(tempOut, {
        filename: `${project.productName || '带货成片'}_${locale.code.toUpperCase()}.mp4`,
        kind: 'video',
        projectId: project.id,
      });
      thumbMeta = await renderProjectThumbnail(localizedProject, baseVideoPath, {
        timestampSec: postCfg.coverTimestamp ?? 0.5,
        maxCharsPerCue: Math.max(12, Math.min(20, locale.maxCharsPerLine)),
        wordWrap: locale.wordWrap,
        targetLang: locale.code,
      }).catch(() => null);
    } finally {
      await sfxTrack.cleanup();
      await Promise.resolve(post.cleanup?.()).catch(() => {});
      await unlink(tempOut).catch(() => {});
      if (tempCleanBase) await unlink(tempCleanBase).catch(() => {});
    }

    const exportItem = {
      lang: locale.code,
      label: locale.label,
      voiceId: chosenVoiceId,
      usedAgent: localized.usedAgent,
      video: { id: localizedVideo.id, url: localizedVideo.url },
      thumbnail: thumbMeta ? { id: thumbMeta.id, url: thumbMeta.url } : null,
      publishCopy: localized.publishCopy,
      shots: localized.shots.map((s) => ({ id: s.id, voiceover: s.voiceover, onScreenText: s.onScreenText })),
      createdAt: new Date().toISOString(),
    };

    const updated = await store.updateProject(projectId, (cur) => {
      const prev = Array.isArray(cur.localizedExports) ? cur.localizedExports : [];
      return {
        ...cur,
        localizedExports: [exportItem, ...prev.filter((item) => item.lang !== locale.code)],
      };
    });
    emit('project.updated', { project: updated });
    return { ok: true, localizedExport: exportItem, project: updated };
  }

  /** v2.9：生成四平台差异化发布文案包（抖音/小红书/视频号/TikTok） */
  async function getPlatformCopyPack(projectId) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND', status: 404 });
    const pack = buildMultiPlatformCopyPack(project);
    return {
      ok: true,
      projectId,
      pack,
      formattedText: formatMultiPlatformCopyText(pack),
    };
  }

  /** v2.9：零积分本地 FFmpeg 生成小红书 3:4 图文轮播卡 */
  async function generateCarouselCards(projectId, { count = 4, theme = 'warm' } = {}) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND', status: 404 });
    const result = await generateCarouselCardsForProject({
      project,
      mediaStore,
      ffmpeg,
      count,
      theme,
    });
    const updated = await store.updateProject(projectId, (cur) => ({
      ...cur,
      carouselCards: result.cards,
    }));
    emit('project.updated', { project: updated });
    return {
      ok: true,
      project: updated,
      theme: result.theme,
      themeLabel: result.themeLabel,
      carouselCards: result.cards,
    };
  }

  return {
    generateAbHookVariants,
    previewVoiceover,
    rerenderPostProduction,
    transcodeProjectRatio,
    exportDeliveryBundle,
    extractCustomCoverFrame,
    localizeProject,
    getPlatformCopyPack,
    generateCarouselCards,
    runProjectQc,
  };
}
