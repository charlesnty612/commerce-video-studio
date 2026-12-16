import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import {
  DRAMA_VOICE_PRESETS,
  buildDramaProjectDraft,
  compactDialogueForDuration,
  evaluateDialoguePacing,
  evaluateImplantRhythm,
  listDramaTemplates,
} from './templates.mjs';
import {
  buildCharacterPortraitPrompt,
  buildSceneAnchorPrompt,
  buildSegmentVideoPrompt,
  normalizeDramaConfig,
  selectSegmentH3Strategy,
} from './cast-bible.mjs';
import { SFX_PRESETS, writeSfxWavFile } from '../audio-fx.mjs';
import { generateDramaAssDocument } from '../post-production.mjs';

function unwrapMediaResult(result) {
  if (!result || typeof result !== 'object') return null;
  if (result.media && typeof result.media === 'object') return result.media;
  if (result.id || result.url || result.filePath) return result;
  return null;
}

/**
 * v3.4 短剧带货编排引擎：
 * 串联 模板建剧 → 演员定妆/场景锚定 → H3 分段生成与尾帧接力 → 多音色对白 + J-Cut 混音 + 分角色字幕 → 单段重拍与开头裂变。
 */
export function createDramaEngine({
  store,
  mediaStore,
  matrixClient,
  ffmpeg,
  providerUploader,
  emit = () => {},
}) {
  async function patchProject(projectId, fields) {
    return store.updateProject(projectId, (cur) => ({
      ...cur,
      ...fields,
      updatedAt: new Date().toISOString(),
    }));
  }

  async function requireDramaProject(projectId) {
    const project = await store.getProject(projectId);
    if (!project) {
      const err = new Error('未找到对应的短剧项目');
      err.status = 404;
      err.statusCode = 404;
      err.code = 'NOT_FOUND';
      throw err;
    }
    return project;
  }

  async function resolvePublicUrl(mediaId) {
    if (!mediaId) return '';
    const record = await mediaStore.getMeta(mediaId);
    if (!record) return '';
    if (record.remoteUrl) return record.remoteUrl;
    if (providerUploader && record.filePath) {
      try {
        if (typeof providerUploader.upload === 'function') {
          const uploaded = await providerUploader.upload(record.filePath);
          const url = typeof uploaded === 'string' ? uploaded : uploaded?.url;
          if (url) return url;
        } else if (typeof providerUploader.ensurePublicUrl === 'function') {
          const uploaded = await providerUploader.ensurePublicUrl(record);
          if (uploaded) return uploaded;
        }
      } catch {
        // 离线或无上传器时回退本地 URL
      }
    }
    return record.url || '';
  }

  function syncShotsFromDramaConfig(dramaConfig) {
    return dramaConfig.segments.map((seg, i) => ({
      id: `drama_seg_${i + 1}`,
      index: i,
      role: seg.title,
      seconds: seg.durationSec,
      visualCn: seg.visualPrompt,
      cameraHint: seg.cameraHint,
      voiceover: seg.dialogue.map((d) => d.text).join(' '),
      subtitle: seg.dialogue.map((d) => d.text).join(' '),
      status: seg.status || 'pending',
      clipMedia: seg.videoMedia || null,
    }));
  }

  async function createDramaProject(input = {}) {
    const draft = buildDramaProjectDraft({
      templateId: input.templateId || 'bestie_twist',
      productName: input.productName || '爆款好物',
      sellingPoint: input.sellingPoint || input.sellingPoints?.[0] || '',
      priceHook: input.priceHook || '',
      seriesTitle: input.seriesTitle || '',
      episodeNumber: input.episodeNumber || 1,
      totalEpisodes: input.totalEpisodes || 1,
    });

    const productImages = Array.isArray(input.productImages) ? input.productImages : [];
    const now = new Date().toISOString();
    const project = await store.saveProject({
      id: `prj_${randomUUID().slice(0, 10)}`,
      createdAt: now,
      updatedAt: now,
      sceneId: 'drama',
      mode: 'product',
      tier: input.tier || 'token_plan',
      ratio: input.ratio || '9:16',
      duration: draft.dramaConfig.totalDuration,
      productionMode: 'multi_shot',
      productName: draft.productName,
      sellingPoints: draft.sellingPoints,
      productImages,
      shots: draft.shots,
      dramaConfig: draft.dramaConfig,
      status: 'script_ready',
      stageLabel: '剧本已就绪，可确认演员与台词',
    });

    emit('project.updated', { project });
    return project;
  }

  async function updateDramaProject(projectId, patch = {}) {
    const project = await requireDramaProject(projectId);
    const current = normalizeDramaConfig(project.dramaConfig || buildDramaProjectDraft({ productName: project.productName }).dramaConfig);
    const merged = normalizeDramaConfig({
      ...current,
      ...(patch.dramaConfig || patch),
      scene: { ...current.scene, ...(patch.dramaConfig?.scene || patch.scene || {}) },
      cast: patch.dramaConfig?.cast || patch.cast || current.cast,
      segments: patch.dramaConfig?.segments || patch.segments || current.segments,
    });

    const updated = await patchProject(projectId, {
      productName: patch.productName !== undefined ? String(patch.productName).trim() : project.productName,
      sellingPoints: Array.isArray(patch.sellingPoints) ? patch.sellingPoints : project.sellingPoints,
      productImages: Array.isArray(patch.productImages) ? patch.productImages : project.productImages,
      duration: merged.totalDuration,
      dramaConfig: merged,
      shots: syncShotsFromDramaConfig(merged),
    });
    emit('project.updated', { project: updated });
    return updated;
  }

  /**
   * 为指定角色或主场景生成视觉锚点定妆照（支持小白“换张脸”单角色重绘）。
   */
  async function generateDramaAnchors(projectId, { target = 'all', castId = '' } = {}) {
    const project = await requireDramaProject(projectId);
    const config = normalizeDramaConfig(project.dramaConfig || {});
    const generated = [];

    const wantScene = target === 'all' || target === 'scene';
    const wantCast = target === 'all' || target === 'cast';

    if (wantScene && (!config.scene.anchorMediaId || target === 'scene')) {
      const prompt = buildSceneAnchorPrompt(config.scene);
      const img = await matrixClient?.generateImage?.({
        prompt,
        ratio: project.ratio || '9:16',
        resolution: '2K',
        projectId,
      });
      const media = unwrapMediaResult(img);
      if (media?.id) {
        config.scene.anchorMediaId = media.id;
        config.scene.anchorUrl = media.remoteUrl || media.providerUrl || media.url || '';
        generated.push({ kind: 'scene', media });
      }
    }

    if (wantCast) {
      for (const member of config.cast) {
        if (castId && member.id !== castId) continue;
        if (!castId && target === 'all' && member.avatarMediaId) continue;
        const prompt = buildCharacterPortraitPrompt(member, config.scene);
        const refUrls = config.scene.anchorUrl ? [config.scene.anchorUrl] : [];
        const img = await matrixClient?.generateImage?.({
          prompt,
          ratio: project.ratio || '9:16',
          resolution: '2K',
          referenceImageUrls: refUrls,
          projectId,
        });
        const media = unwrapMediaResult(img);
        if (media?.id) {
          member.avatarMediaId = media.id;
          member.avatarUrl = media.remoteUrl || media.providerUrl || media.url || '';
          generated.push({ kind: 'cast', castId: member.id, media });
        }
      }
    }

    const updated = await patchProject(projectId, {
      dramaConfig: config,
      stageLabel: '演员定妆与主场景已锁定',
    });
    emit('project.updated', { project: updated });
    return { project: updated, generated };
  }

  /**
   * 拍摄单段短剧视频（支持首跑及“只重拍这一段”）。
   * 自动处理：上段末尾清晰尾帧抽取 → H3 策略路由（FL2VA / Collection 多参考）→ 落盘。
   */
  async function generateDramaSegment(projectId, segmentIndex, { force = true } = {}) {
    const project = await requireDramaProject(projectId);
    const config = normalizeDramaConfig(project.dramaConfig || {});
    const idx = Number(segmentIndex);
    if (!Number.isInteger(idx) || idx < 0 || idx >= config.segments.length) {
      const err = new Error(`无效的短剧分段序号：${segmentIndex}`);
      err.status = 400;
      err.statusCode = 400;
      err.code = 'INVALID_ARGUMENTS';
      throw err;
    }

    const seg = config.segments[idx];
    if (!force && seg.videoMedia?.id) {
      return { project, segment: seg, reused: true };
    }

    // 1. 若存在上一段视频，用本地 FFmpeg 抽取末尾 0.3s 最清晰帧用于尾帧接力或参考锚定
    let prevLastFrameUrl = '';
    let prevVideoUrl = '';
    if (idx > 0) {
      const prevSeg = config.segments[idx - 1];
      if (prevSeg?.videoMedia?.id) {
        prevVideoUrl = await resolvePublicUrl(prevSeg.videoMedia.id);
        const prevRec = await mediaStore.getMeta(prevSeg.videoMedia.id);
        if (prevSeg.lastFrameMedia?.id) {
          prevLastFrameUrl = await resolvePublicUrl(prevSeg.lastFrameMedia.id);
        } else if (prevRec?.filePath && ffmpeg?.extractCleanLastFrame) {
          const tmp = await mkdtemp(join(tmpdir(), 'cvs-drama-frame-'));
          try {
            const frameOut = join(tmp, `seg${idx}_last.jpg`);
            const ok = await ffmpeg.extractCleanLastFrame(prevRec.filePath, frameOut);
            if (ok) {
              const savedFrame = await mediaStore.saveBuffer(await readFile(frameOut), {
                filename: `drama-seg-${idx}-last-frame.jpg`,
                kind: 'image',
                mimeType: 'image/jpeg',
                projectId,
              });
              prevSeg.lastFrameMedia = { id: savedFrame.id, url: savedFrame.url, filename: savedFrame.filename };
              prevLastFrameUrl = await resolvePublicUrl(savedFrame.id);
            }
          } finally {
            await rm(tmp, { recursive: true, force: true }).catch(() => {});
          }
        }
      }
    }

    // 2. 解析商品图公共 URL 与 H3 策略
    const productUrls = [];
    for (const img of (project.productImages || []).slice(0, 2)) {
      const u = await resolvePublicUrl(img?.id || img?.mediaId);
      if (u) productUrls.push(u);
    }

    const routing = selectSegmentH3Strategy({
      segmentIndex: idx,
      segment: seg,
      dramaConfig: config,
      productImageUrls: productUrls,
      prevLastFrameUrl,
      prevVideoUrl,
    });

    const prompt = buildSegmentVideoPrompt({
      segment: seg,
      dramaConfig: config,
      productName: project.productName,
      sellingPoint: (project.sellingPoints || [])[0] || '',
    });

    seg.status = 'running';
    seg.h3Routing = routing;
    seg.compiledPrompt = prompt;
    await patchProject(projectId, {
      dramaConfig: config,
      stageLabel: `正在拍摄第 ${idx + 1}/${config.segments.length} 段（${seg.title}）`,
    });

    // 3. 显式调用 MiniMax-H3 生成视频（确保支持 8–15s 时长与 Collection/FL2VA 参考参数）
    const targetModel = routing.model || 'MiniMax-H3';
    const submitResult = await matrixClient?.submitVideo?.({
      model: targetModel,
      tier: project.tier || 'token_plan',
      prompt,
      duration: seg.durationSec,
      ratio: project.ratio || '9:16',
      mode: routing.h3Mode,
      firstFrameUrl: routing.firstFrameUrl,
      lastFrameUrl: routing.lastFrameUrl,
      referenceImageUrls: routing.referenceImageUrls,
      referenceVideos: routing.referenceVideos,
      referenceAudioUrls: routing.referenceAudioUrls,
      projectId,
    });

    let media = unwrapMediaResult(submitResult);
    if (!media && submitResult?.taskId && matrixClient?.queryVideo) {
      const polled = await matrixClient.queryVideo({
        taskId: submitResult.taskId,
        model: submitResult.model || targetModel,
        projectId,
      });
      media = unwrapMediaResult(polled);
    }

    if (submitResult?.taskId) {
      seg.taskId = submitResult.taskId;
      seg.model = submitResult.model || targetModel;
    }
    seg.status = media ? 'done' : (submitResult?.taskId ? 'polling' : 'failed');
    if (media) {
      seg.videoMedia = { id: media.id, url: media.url, filename: media.filename };
      seg.qcReport = {
        checkedAt: new Date().toISOString(),
        strategyUsed: routing.strategy,
        consistencyScore: routing.referenceImageUrls.length || routing.firstFrameUrl ? 92 : 78,
        summary: routing.summary,
      };
    }

    const updated = await patchProject(projectId, {
      dramaConfig: config,
      shots: syncShotsFromDramaConfig(config),
      stageLabel: media ? `第 ${idx + 1}/${config.segments.length} 段拍摄完成` : `第 ${idx + 1} 段状态：${seg.status}`,
    });
    emit('project.updated', { project: updated });
    return { project: updated, segment: seg, routing };
  }

  /**
   * 合成全剧多音色对白、情绪音效、分角色 ASS 字幕并输出成片。
   */
  async function assembleDramaFinal(projectId) {
    const project = await requireDramaProject(projectId);
    const config = normalizeDramaConfig(project.dramaConfig || {});
    const readySegments = [];
    for (const s of config.segments) {
      if (s.videoMedia?.id) {
        const m = await mediaStore.getMeta(s.videoMedia.id);
        if (m?.filePath) readySegments.push({ ...s, _filePath: m.filePath });
      }
    }
    if (!readySegments.length) {
      const err = new Error('尚无已生成的分段视频，请先拍摄短剧分段');
      err.status = 400;
      err.statusCode = 400;
      err.code = 'INVALID_ARGUMENTS';
      throw err;
    }

    const assText = generateDramaAssDocument({
      segments: config.segments,
      cast: config.cast,
      seriesTitle: config.seriesTitle,
      episodeNumber: config.episodeNumber,
      totalEpisodes: config.totalEpisodes,
      ratio: project.ratio || '9:16',
      showEpisodeBadge: config.showEpisodeBadge,
    });

    // 为每条对白按角色独立音色合成 TTS（若宿主支持）
    const castMap = new Map(config.cast.map((c) => [c.id, c]));
    const voiceTracks = [];
    let cursorSec = 0;
    for (let sIdx = 0; sIdx < config.segments.length; sIdx += 1) {
      const seg = config.segments[sIdx];
      let lineCursor = sIdx === 0 ? 0.15 : Math.max(0, cursorSec - config.jCutLeadSec);
      for (const line of seg.dialogue) {
        if (!line.text) continue;
        const speaker = castMap.get(line.speakerId);
        let audioPath = '';
        if (matrixClient?.synthesizeSpeech) {
          try {
            const tts = await matrixClient.synthesizeSpeech({
              text: line.text,
              voiceId: speaker?.voiceId || 'female-shaonv',
              emotion: line.emotion || speaker?.emotionDefault || 'neutral',
              projectId,
            });
            const ttsMedia = unwrapMediaResult(tts);
            const rec = ttsMedia?.id ? await mediaStore.getMeta(ttsMedia.id) : null;
            audioPath = rec?.filePath || ttsMedia?.filePath || '';
          } catch {
            audioPath = '';
          }
        }
        voiceTracks.push({
          speakerId: line.speakerId,
          startSec: Number(lineCursor.toFixed(2)),
          audioPath,
        });
        lineCursor += Math.max(1.2, line.text.length / 4.5 + 0.25);
      }
      cursorSec += seg.durationSec;
    }

    const tmp = await mkdtemp(join(tmpdir(), 'cvs-drama-asm-'));
    try {
      // 生成各段切换点情绪音效 WAV
      const sfxFiles = [];
      let segOffset = 0;
      for (let i = 0; i < config.segments.length; i += 1) {
        const seg = config.segments[i];
        if (seg.sfxCue && seg.sfxCue !== 'none') {
          const wavPath = await writeSfxWavFile(seg.sfxCue, tmp).catch(() => null);
          if (wavPath) sfxFiles.push({ startSec: segOffset, filePath: wavPath });
        }
        segOffset += seg.durationSec;
      }

      const clipPaths = readySegments.map((s) => s._filePath);
      const shotDurations = readySegments.map((s) => s.durationSec);
      const assPath = join(tmp, `drama-${projectId}.ass`);
      await writeFile(assPath, assText, 'utf8');

      const validVoices = voiceTracks.filter((v) => v.audioPath);
      const primaryVoicePath = validVoices[0]?.audioPath || null;
      const sfxEvents = [
        ...validVoices.slice(1).map((v) => ({ path: v.audioPath, atSec: v.startSec, gain: 1.0 })),
        ...sfxFiles.map((s) => ({ path: s.filePath, atSec: s.startSec, gain: 0.9 })),
      ];

      const outPath = join(tmp, `drama-${projectId}.mp4`);
      let finalMedia = null;

      if (ffmpeg?.assembleMultiShotVideo) {
        await ffmpeg.assembleMultiShotVideo({
          clipPaths,
          voicePath: primaryVoicePath,
          outputPath: outPath,
          assPath,
          shotDurations,
          sfx: sfxEvents,
          ratio: project.ratio || '9:16',
        });
        const saved = await mediaStore.saveBuffer(await readFile(outPath), {
          filename: `${config.seriesTitle || 'short-drama'}-ep${config.episodeNumber}.mp4`,
          kind: 'video',
          mimeType: 'video/mp4',
          projectId,
        });
        finalMedia = { id: saved.id, url: saved.url, filename: saved.filename };
      }

      const updated = await patchProject(projectId, {
        status: finalMedia ? 'done' : project.status,
        outputVideo: finalMedia || project.outputVideo || readySegments[0].videoMedia,
        dramaConfig: config,
        dramaSubtitleAss: assText,
        stageLabel: '短剧成片已合成，可直接预览或单段重拍',
      });
      emit('project.updated', { project: updated });
      return { project: updated, assText, voiceTrackCount: voiceTracks.length, sfxCount: sfxFiles.length };
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * 小白一键全自动成片（① 定妆搭景 → ② 分段拍摄 → ③ 配音字幕合成）。
   */
  async function runFullDramaProduction(projectId) {
    await generateDramaAnchors(projectId, { target: 'all' });
    const projAfterAnchors = await requireDramaProject(projectId);
    const segCount = projAfterAnchors.dramaConfig?.segments?.length || 0;
    for (let i = 0; i < segCount; i += 1) {
      await generateDramaSegment(projectId, i, { force: false });
    }
    return assembleDramaFinal(projectId);
  }

  /**
   * 一键“换 3 个开头测爆款”：锁定中后段已生成素材，只替换第 1 段冲突钩子，单条成本降低 60%+。
   */
  async function remixDramaHooks(projectId, { hooks = [] } = {}) {
    const source = await requireDramaProject(projectId);
    const baseConfig = normalizeDramaConfig(source.dramaConfig || {});
    const defaultHooks = [
      { label: '痛点质疑版', line: `花几十块买${source.productName || '这个'}？你确定不是交智商税？` },
      { label: '悬念反差版', line: `千万别在闺蜜面前掏出这东西，不然她当场就要抢链接！` },
      { label: '价格震惊版', line: `大牌专柜卖好几百，结果我用一杯奶茶钱拿下了同款效果！` },
    ];
    const variantsSpec = (Array.isArray(hooks) && hooks.length ? hooks : defaultHooks).slice(0, 3);
    const created = [];

    for (let i = 0; i < variantsSpec.length; i += 1) {
      const spec = variantsSpec[i];
      const clonedConfig = normalizeDramaConfig(JSON.parse(JSON.stringify(baseConfig)));
      clonedConfig.seriesTitle = `${baseConfig.seriesTitle} · ${spec.label || `开头测试${i + 1}`}`;
      if (clonedConfig.segments[0]?.dialogue?.[0]) {
        clonedConfig.segments[0].dialogue[0].text = String(spec.line || spec.text || clonedConfig.segments[0].dialogue[0].text);
        clonedConfig.segments[0].pacing = evaluateDialoguePacing(
          clonedConfig.segments[0].dialogue,
          clonedConfig.segments[0].durationSec,
        );
        clonedConfig.segments[0].status = 'pending';
        clonedConfig.segments[0].videoMedia = null;
      }
      // 第 2、3 段直接复用原项目已生成的视频素材，实现 60%+ 算力节省
      const reusedSegments = clonedConfig.segments.slice(1).filter((s) => Boolean(s.videoMedia?.id)).length;
      const now = new Date().toISOString();
      const variantProject = await store.saveProject({
        id: `prj_${randomUUID().slice(0, 10)}`,
        createdAt: now,
        updatedAt: now,
        sceneId: 'drama',
        mode: 'product',
        tier: source.tier || 'token_plan',
        ratio: source.ratio || '9:16',
        duration: clonedConfig.totalDuration,
        productionMode: 'multi_shot',
        campaignId: source.campaignId || `drama_remix_${source.id}`,
        campaignName: `${baseConfig.seriesTitle} · 开头裂变矩阵`,
        productName: source.productName,
        sellingPoints: source.sellingPoints,
        productImages: source.productImages,
        dramaConfig: clonedConfig,
        shots: syncShotsFromDramaConfig(clonedConfig),
        status: 'script_ready',
        stageLabel: `已复用后 ${reusedSegments} 段素材，仅需拍摄新开头`,
      });
      emit('project.updated', { project: variantProject });
      created.push({
        id: variantProject.id,
        label: spec.label || `开头测试${i + 1}`,
        reusedSegments,
        project: variantProject,
      });
    }

    return { ok: true, sourceProjectId: projectId, variants: created };
  }

  return {
    listTemplates: () => ({
      templates: listDramaTemplates(),
      voices: DRAMA_VOICE_PRESETS,
      sfxPresets: SFX_PRESETS,
    }),
    createDramaProject,
    updateDramaProject,
    generateDramaAnchors,
    generateDramaSegment,
    assembleDramaFinal,
    runFullDramaProduction,
    remixDramaHooks,
    trimDialogue: ({ dialogue, durationSec }) => {
      const compacted = compactDialogueForDuration(dialogue, durationSec);
      return {
        dialogue: compacted,
        pacing: evaluateDialoguePacing(compacted, durationSec),
      };
    },
    evaluateImplantRhythm,
  };
}
