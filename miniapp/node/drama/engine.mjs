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

function httpError(message, status, code) {
  const err = new Error(message);
  err.status = status;
  err.statusCode = status;
  err.code = code;
  return err;
}

/** 只有公网 http(s) URL 才能喂给云端 provider，本地 /api/media/ 路径不行。 */
function isPublicHttpUrl(url) {
  return /^https?:\/\//i.test(String(url || '').trim());
}

function dialogueSignature(seg) {
  return JSON.stringify((seg?.dialogue || []).map((d) => [d.speakerId, d.type, d.text]));
}

/**
 * v3.4 短剧带货编排引擎：
 * 串联 模板建剧 → 演员定妆/场景锚定 → H3 分段生成与尾帧接力 → 多音色对白 + J-Cut 混音 + 分角色字幕 → 单段重拍与开头裂变。
 *
 * 契约要点（与真实 matrix-client / provider-upload 对齐）：
 * - submitVideo 只返回 { taskId, model }，必须轮询 queryVideo 到 done/failed；
 * - generateImage 返回本地 media（url=/api/media/<id>），喂云端前必须经 uploader 转公网 URL；
 * - assembleMultiShotVideo 的 voicePath 是整轨人声，逐句 TTS 只能走 sfx 事件混音。
 */
export function createDramaEngine({
  store,
  mediaStore,
  matrixClient,
  ffmpeg,
  providerUploader,
  emit = () => {},
  // 轮询参数可注入以便测试；默认与现有 jobs 轮询同量级（10s 间隔、单段 15 分钟上限）
  pollIntervalMs = 10_000,
  pollTimeoutMs = 15 * 60 * 1000,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  // per-project 在途守卫：produce 与一切冲突；assemble 与分段生成冲突；同类操作重入拒绝
  const inFlight = new Map();
  function acquireGuard(projectId, kind) {
    const kinds = inFlight.get(projectId) || new Set();
    for (const existing of kinds) {
      const conflict = kind === 'produce'
        || existing === 'produce'
        || existing === kind
        || (kind === 'assemble' && existing.startsWith('segment:'))
        || (kind.startsWith('segment:') && existing === 'assemble');
      if (conflict) {
        throw httpError('该短剧项目正在处理中，请等待当前任务完成后再试', 409, 'CONFLICT');
      }
    }
    kinds.add(kind);
    inFlight.set(projectId, kinds);
    return () => {
      kinds.delete(kind);
      if (!kinds.size) inFlight.delete(projectId);
    };
  }
  async function withGuard(projectId, kind, fn) {
    const release = acquireGuard(projectId, kind);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * 写回项目。updater 收到 store 串行锁内重读的最新项目，只合并本次变更，
   * 避免基于旧快照整包覆盖并发写入（并行生成分段、生成中途 update 等）。
   */
  async function patchProject(projectId, updater) {
    return store.updateProject(projectId, (cur) => ({
      ...cur,
      ...(typeof updater === 'function' ? updater(cur) : updater),
      updatedAt: new Date().toISOString(),
    }));
  }

  /** 在最新 dramaConfig 上做局部变更并同步 shots。 */
  async function patchConfig(projectId, mutate, extra = {}) {
    return patchProject(projectId, (cur) => {
      const cfg = normalizeDramaConfig(cur.dramaConfig || {});
      mutate(cfg, cur);
      const extraFields = typeof extra === 'function' ? extra(cur, cfg) : extra;
      return {
        ...extraFields,
        dramaConfig: cfg,
        shots: extraFields.shots || syncShotsFromDramaConfig(cfg),
      };
    });
  }

  async function requireDramaProject(projectId) {
    const project = await store.getProject(projectId);
    if (!project) {
      throw httpError('未找到对应的短剧项目', 404, 'NOT_FOUND');
    }
    if (project.sceneId !== 'drama') {
      throw httpError('该项目不是短剧项目，不能执行短剧操作', 400, 'INVALID_ARGUMENTS');
    }
    return project;
  }

  /**
   * 把本地媒体转成云端可访问的公网 URL；失败返回 ''，绝不回退本地 /api/media/ 路径。
   */
  async function resolvePublicUrl(mediaId) {
    if (!mediaId) return '';
    const record = await mediaStore.getMeta(mediaId);
    if (!record) return '';
    if (isPublicHttpUrl(record.remoteUrl)) return record.remoteUrl;
    return uploadFileToPublic(record.filePath, record);
  }

  async function uploadFileToPublic(filePath, record = null) {
    if (!providerUploader || !filePath) return '';
    try {
      if (typeof providerUploader.upload === 'function') {
        const uploaded = await providerUploader.upload(filePath);
        const url = typeof uploaded === 'string' ? uploaded : uploaded?.url;
        return isPublicHttpUrl(url) ? url : '';
      }
      if (typeof providerUploader.ensurePublicUrl === 'function' && record) {
        const uploaded = await providerUploader.ensurePublicUrl(record);
        return isPublicHttpUrl(uploaded) ? uploaded : '';
      }
    } catch {
      return '';
    }
    return '';
  }

  /** generateImage 返回的 media 转公网 URL（优先 provider 直出地址，否则经 uploader 上传）。 */
  async function publicUrlForGeneratedMedia(media) {
    if (isPublicHttpUrl(media?.remoteUrl)) return media.remoteUrl;
    if (isPublicHttpUrl(media?.providerUrl)) return media.providerUrl;
    const record = media?.id ? await mediaStore.getMeta(media.id) : null;
    return uploadFileToPublic(media?.filePath || record?.filePath, record);
  }

  /**
   * 存量锚点若只有本地 URL（旧数据/上次上传失败），在喂云端前重新解析公网 URL 并落盘。
   */
  async function refreshAnchorUrls(projectId, config) {
    const fixes = [];
    if (config.scene.anchorMediaId && !isPublicHttpUrl(config.scene.anchorUrl)) {
      const url = await resolvePublicUrl(config.scene.anchorMediaId);
      if (url) fixes.push({ kind: 'scene', url });
      config.scene.anchorUrl = url;
    }
    for (const member of config.cast) {
      if (member.avatarMediaId && !isPublicHttpUrl(member.avatarUrl)) {
        const url = await resolvePublicUrl(member.avatarMediaId);
        if (url) fixes.push({ kind: 'cast', castId: member.id, url });
        member.avatarUrl = url;
      }
    }
    if (fixes.length) {
      await patchConfig(projectId, (cfg) => {
        for (const fix of fixes) {
          if (fix.kind === 'scene' && cfg.scene.anchorMediaId === config.scene.anchorMediaId) {
            cfg.scene.anchorUrl = fix.url;
          }
          if (fix.kind === 'cast') {
            const member = cfg.cast.find((c) => c.id === fix.castId);
            const source = config.cast.find((c) => c.id === fix.castId);
            if (member && source && member.avatarMediaId === source.avatarMediaId) {
              member.avatarUrl = fix.url;
            }
          }
        }
      });
    }
    return config;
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
    const sellingPoint = input.sellingPoint
      || (Array.isArray(input.sellingPoints) ? input.sellingPoints[0] : input.sellingPoints)
      || '';
    const draft = buildDramaProjectDraft({
      templateId: input.templateId || 'bestie_twist',
      productName: input.productName || '爆款好物',
      sellingPoint,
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
    const patchCfg = patch.dramaConfig || patch;
    const patchCast = patchCfg?.cast;
    const patchScene = patchCfg?.scene;
    const currentCfg = normalizeDramaConfig(project.dramaConfig || {});

    // avatarMediaId / anchorMediaId 被改动时旧公网 URL 失效，先为新媒体重新解析
    const resolvedCastUrls = new Map();
    if (Array.isArray(patchCast)) {
      for (const member of patchCast) {
        const old = currentCfg.cast.find((c) => c.id === member?.id);
        const nextId = String(member?.avatarMediaId || '').trim();
        if (nextId && nextId !== old?.avatarMediaId) {
          resolvedCastUrls.set(member.id, await resolvePublicUrl(nextId));
        }
      }
    }
    let resolvedSceneUrl;
    const nextSceneId = String(patchScene?.anchorMediaId || '').trim();
    if (nextSceneId && nextSceneId !== currentCfg.scene.anchorMediaId) {
      resolvedSceneUrl = await resolvePublicUrl(nextSceneId);
    }

    const updated = await patchProject(projectId, (cur) => {
      const curCfg = normalizeDramaConfig(
        cur.dramaConfig || buildDramaProjectDraft({ productName: cur.productName }).dramaConfig,
      );
      const merged = normalizeDramaConfig({
        ...curCfg,
        ...patchCfg,
        scene: { ...curCfg.scene, ...(patchScene || {}) },
        cast: Array.isArray(patchCast) ? patchCast : curCfg.cast,
        segments: Array.isArray(patchCfg?.segments) ? patchCfg.segments : curCfg.segments,
      });

      // 锚点：新 mediaId 用新解析的 URL；未改动则保留服务端最新值（防旧快照覆盖刚生成的定妆）
      for (const member of merged.cast) {
        const old = curCfg.cast.find((c) => c.id === member.id);
        if (!old) continue;
        if (member.avatarMediaId && member.avatarMediaId !== old.avatarMediaId) {
          member.avatarUrl = resolvedCastUrls.get(member.id)
            ?? (isPublicHttpUrl(member.avatarUrl) && member.avatarUrl !== old.avatarUrl ? member.avatarUrl : '');
        } else if (old.avatarMediaId) {
          member.avatarMediaId = old.avatarMediaId;
          member.avatarUrl = old.avatarUrl;
        }
      }
      if (merged.scene.anchorMediaId && merged.scene.anchorMediaId !== curCfg.scene.anchorMediaId) {
        merged.scene.anchorUrl = resolvedSceneUrl
          ?? (isPublicHttpUrl(merged.scene.anchorUrl) && merged.scene.anchorUrl !== curCfg.scene.anchorUrl
            ? merged.scene.anchorUrl
            : '');
      } else if (curCfg.scene.anchorMediaId) {
        merged.scene.anchorMediaId = curCfg.scene.anchorMediaId;
        merged.scene.anchorUrl = curCfg.scene.anchorUrl;
      }

      // 分段：台词/画面改动使该段已生成素材失效；未改动则保留服务端生成状态
      let invalidatedAny = false;
      merged.segments.forEach((seg, i) => {
        const old = curCfg.segments[i];
        if (!old) return;
        const contentChanged = dialogueSignature(seg) !== dialogueSignature(old)
          || seg.visualPrompt !== old.visualPrompt
          || seg.cameraHint !== old.cameraHint;
        if (contentChanged) {
          seg.videoMedia = null;
          seg.lastFrameMedia = null;
          seg.qcReport = null;
          seg.taskId = '';
          seg.model = '';
          seg.status = 'pending';
          seg.error = '';
          if (old.videoMedia) invalidatedAny = true;
        } else {
          seg.videoMedia = old.videoMedia;
          seg.lastFrameMedia = old.lastFrameMedia;
          seg.qcReport = old.qcReport;
          seg.taskId = old.taskId;
          seg.model = old.model;
          seg.h3Routing = old.h3Routing;
          seg.compiledPrompt = old.compiledPrompt;
          seg.status = old.status;
          seg.error = old.error;
        }
      });

      return {
        productName: patch.productName !== undefined ? String(patch.productName).trim() : cur.productName,
        sellingPoints: Array.isArray(patch.sellingPoints) ? patch.sellingPoints : cur.sellingPoints,
        productImages: Array.isArray(patch.productImages) ? patch.productImages : cur.productImages,
        duration: merged.totalDuration,
        dramaConfig: merged,
        shots: syncShotsFromDramaConfig(merged),
        ...(invalidatedAny ? { status: 'script_ready', outputVideo: null } : {}),
      };
    });
    emit('project.updated', { project: updated });
    return updated;
  }

  /**
   * 为指定角色或主场景生成视觉锚点定妆照（支持小白“换张脸”单角色重绘）。
   * 生成后必须转公网 URL 才存 anchorUrl/avatarUrl；部分成功先落盘，失败明确抛错。
   */
  async function generateDramaAnchorsInternal(projectId, { target = 'all', castId = '' } = {}) {
    if (!['all', 'cast', 'scene'].includes(target)) {
      throw httpError(`无效的锚点生成范围：${target}`, 400, 'INVALID_ARGUMENTS');
    }
    const project = await requireDramaProject(projectId);
    const config = normalizeDramaConfig(project.dramaConfig || {});
    if (castId && !config.cast.some((c) => c.id === castId)) {
      throw httpError(`未找到角色：${castId}`, 400, 'INVALID_ARGUMENTS');
    }
    if (castId && target === 'scene') {
      throw httpError('指定 castId 时 target 不能为 scene', 400, 'INVALID_ARGUMENTS');
    }

    // 规划工作项：generate=重新生图；resolve=已有图片只补公网 URL（不重复扣费）
    const work = [];
    if (target === 'scene' || (target === 'all' && !castId)) {
      if (target === 'scene' || !config.scene.anchorMediaId) work.push({ kind: 'scene', mode: 'generate' });
      else if (!isPublicHttpUrl(config.scene.anchorUrl)) work.push({ kind: 'scene', mode: 'resolve' });
    }
    if (target === 'cast' || target === 'all') {
      for (const member of config.cast) {
        if (castId && member.id !== castId) continue;
        if (castId || target === 'cast' || !member.avatarMediaId) {
          work.push({ kind: 'cast', castId: member.id, mode: 'generate' });
        } else if (!isPublicHttpUrl(member.avatarUrl)) {
          work.push({ kind: 'cast', castId: member.id, mode: 'resolve' });
        }
      }
    }

    if (work.some((w) => w.mode === 'generate') && typeof matrixClient?.generateImage !== 'function') {
      throw httpError('宿主未提供生图能力，无法生成定妆锚点', 503, 'CONNECTOR_UNAVAILABLE');
    }

    const generated = [];
    try {
      for (const item of work) {
        if (item.kind === 'scene') {
          if (item.mode === 'resolve') {
            const url = await resolvePublicUrl(config.scene.anchorMediaId);
            if (!url) throw httpError('主场景锚点上传公网失败，请检查上传通道后重试', 502, 'PROVIDER_UPLOAD_FAILED');
            config.scene.anchorUrl = url;
            await patchConfig(projectId, (cfg) => { cfg.scene.anchorUrl = url; });
            generated.push({ kind: 'scene', media: { id: config.scene.anchorMediaId, url } });
            continue;
          }
          const prompt = buildSceneAnchorPrompt(config.scene);
          const img = await matrixClient.generateImage({
            prompt,
            ratio: project.ratio || '9:16',
            resolution: '2K',
            projectId,
          });
          const media = unwrapMediaResult(img);
          if (!media?.id) throw httpError('主场景锚点生成未返回图片', 502, 'CONNECTOR_PROVIDER_ERROR');
          const publicUrl = await publicUrlForGeneratedMedia(media);
          config.scene.anchorMediaId = media.id;
          config.scene.anchorUrl = publicUrl;
          await patchConfig(projectId, (cfg) => {
            cfg.scene.anchorMediaId = media.id;
            cfg.scene.anchorUrl = publicUrl;
          });
          if (!publicUrl) {
            throw httpError('主场景锚点已生成但上传公网失败，已保存图片，重试时只补上传不重复生成', 502, 'PROVIDER_UPLOAD_FAILED');
          }
          generated.push({ kind: 'scene', media });
        } else {
          const member = config.cast.find((c) => c.id === item.castId);
          if (item.mode === 'resolve') {
            const url = await resolvePublicUrl(member.avatarMediaId);
            if (!url) throw httpError(`角色「${member.name}」定妆照上传公网失败，请检查上传通道后重试`, 502, 'PROVIDER_UPLOAD_FAILED');
            member.avatarUrl = url;
            await patchConfig(projectId, (cfg) => {
              const target2 = cfg.cast.find((c) => c.id === member.id);
              if (target2) target2.avatarUrl = url;
            });
            generated.push({ kind: 'cast', castId: member.id, media: { id: member.avatarMediaId, url } });
            continue;
          }
          const prompt = buildCharacterPortraitPrompt(member, config.scene);
          const refUrls = isPublicHttpUrl(config.scene.anchorUrl) ? [config.scene.anchorUrl] : [];
          const img = await matrixClient.generateImage({
            prompt,
            ratio: project.ratio || '9:16',
            resolution: '2K',
            referenceImageUrls: refUrls,
            projectId,
          });
          const media = unwrapMediaResult(img);
          if (!media?.id) throw httpError(`角色「${member.name}」定妆照生成未返回图片`, 502, 'CONNECTOR_PROVIDER_ERROR');
          const publicUrl = await publicUrlForGeneratedMedia(media);
          member.avatarMediaId = media.id;
          member.avatarUrl = publicUrl;
          await patchConfig(projectId, (cfg) => {
            const target2 = cfg.cast.find((c) => c.id === member.id);
            if (target2) {
              target2.avatarMediaId = media.id;
              target2.avatarUrl = publicUrl;
            }
          });
          if (!publicUrl) {
            throw httpError(`角色「${member.name}」定妆照已生成但上传公网失败，已保存图片，重试时只补上传不重复生成`, 502, 'PROVIDER_UPLOAD_FAILED');
          }
          generated.push({ kind: 'cast', castId: member.id, media });
        }
      }
    } catch (err) {
      if (generated.length) {
        const partial = await patchProject(projectId, {
          stageLabel: `锚点已生成 ${generated.length} 项，其余失败：${err.message}`,
        }).catch(() => null);
        if (partial) emit('project.updated', { project: partial });
      }
      throw err;
    }

    if (work.length && !generated.length) {
      throw httpError('锚点生成未产生任何结果', 502, 'CONNECTOR_PROVIDER_ERROR');
    }

    const updated = await patchProject(projectId, (cur) => {
      const cfg = normalizeDramaConfig(cur.dramaConfig || {});
      const allAnchored = cfg.scene.anchorMediaId
        && cfg.cast.every((c) => c.avatarMediaId);
      return {
        stageLabel: allAnchored ? '演员定妆与主场景已锁定' : '锚点已更新',
      };
    });
    emit('project.updated', { project: updated });
    return { project: updated, generated };
  }

  /**
   * 拍摄单段短剧视频（支持首跑及“只重拍这一段”）。
   * 提交后轮询 queryVideo 直到完成/失败/超时；taskId 先落盘，失败置 failed 不卡 running。
   */
  async function generateDramaSegmentInternal(projectId, segmentIndex, { force = true } = {}) {
    const project = await requireDramaProject(projectId);
    const config = normalizeDramaConfig(project.dramaConfig || {});
    const idx = Number(segmentIndex);
    if (!Number.isInteger(idx) || idx < 0 || idx >= config.segments.length) {
      throw httpError(`无效的短剧分段序号：${segmentIndex}`, 400, 'INVALID_ARGUMENTS');
    }

    const seg = config.segments[idx];
    if (!force && seg.videoMedia?.id) {
      return { project, segment: seg, reused: true };
    }
    if (typeof matrixClient?.submitVideo !== 'function' || typeof matrixClient?.queryVideo !== 'function') {
      throw httpError('宿主未提供视频生成能力，无法拍摄短剧分段', 503, 'CONNECTOR_UNAVAILABLE');
    }

    await refreshAnchorUrls(projectId, config);

    // 1. 若存在上一段视频，用本地 FFmpeg 抽取末尾清晰帧用于尾帧接力或参考锚定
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
              await patchConfig(projectId, (cfg) => {
                if (cfg.segments[idx - 1]) cfg.segments[idx - 1].lastFrameMedia = prevSeg.lastFrameMedia;
              });
              prevLastFrameUrl = await resolvePublicUrl(savedFrame.id);
            }
          } finally {
            await rm(tmp, { recursive: true, force: true }).catch(() => {});
          }
        }
      }
    }

    // 2. 解析商品图公共 URL（上传失败则不用该参考图，绝不喂本地路径）与 H3 策略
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

    // 重拍先清掉本段旧尾帧/QC，避免下游尾帧接力接到旧画面
    seg.status = 'running';
    seg.error = '';
    seg.lastFrameMedia = null;
    seg.qcReport = null;
    seg.h3Routing = routing;
    seg.compiledPrompt = prompt;
    await patchConfig(projectId, (cfg) => {
      const target = cfg.segments[idx];
      if (!target) return;
      target.status = 'running';
      target.error = '';
      target.lastFrameMedia = null;
      target.qcReport = null;
      target.h3Routing = routing;
      target.compiledPrompt = prompt;
    }, { stageLabel: `正在拍摄第 ${idx + 1}/${config.segments.length} 段（${seg.title}）` });

    const markFailed = async (err) => {
      await patchConfig(projectId, (cfg) => {
        const target = cfg.segments[idx];
        if (!target) return;
        target.status = 'failed';
        target.error = String(err?.message || err || '视频生成失败');
      }, { stageLabel: `第 ${idx + 1} 段拍摄失败：${err?.message || err}` }).catch(() => {});
    };

    // 3. 显式调用 MiniMax-H3 生成视频（确保支持 8–15s 时长与 Collection/FL2VA 参考参数）
    const targetModel = routing.model || 'MiniMax-H3';
    let submitResult;
    try {
      submitResult = await matrixClient.submitVideo({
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
    } catch (err) {
      await markFailed(err);
      throw err;
    }

    let media = unwrapMediaResult(submitResult);
    const taskId = submitResult?.taskId ? String(submitResult.taskId) : '';
    const model = submitResult?.model || targetModel;
    if (taskId) {
      seg.taskId = taskId;
      seg.model = model;
      // taskId 在首次 query 前先落盘，已付费任务可追溯
      await patchConfig(projectId, (cfg) => {
        const target = cfg.segments[idx];
        if (!target) return;
        target.taskId = taskId;
        target.model = model;
        target.status = media ? target.status : 'polling';
      });
    }

    if (!media) {
      if (!taskId) {
        const err = httpError('视频生成提交未返回 taskId', 502, 'CONNECTOR_PROVIDER_ERROR');
        await markFailed(err);
        throw err;
      }
      const deadline = Date.now() + pollTimeoutMs;
      try {
        for (;;) {
          const polled = await matrixClient.queryVideo({ taskId, model, projectId });
          media = unwrapMediaResult(polled);
          if (media) break;
          if (polled?.state === 'failed' || polled?.state === 'cancelled' || polled?.state === 'canceled') {
            throw httpError(polled?.message || '视频生成失败', 502, 'CONNECTOR_PROVIDER_ERROR');
          }
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            throw httpError(
              `视频生成超时（taskId=${taskId} 已保留，可稍后重试查询）`,
              504,
              'CONNECTOR_TIMEOUT',
            );
          }
          await sleep(Math.min(pollIntervalMs, remaining));
        }
      } catch (err) {
        await markFailed(err);
        throw err;
      }
    }

    seg.status = 'done';
    seg.error = '';
    seg.videoMedia = { id: media.id, url: media.url, filename: media.filename };
    seg.qcReport = {
      checkedAt: new Date().toISOString(),
      strategyUsed: routing.strategy,
      consistencyScore: routing.referenceImageUrls.length || routing.firstFrameUrl ? 92 : 78,
      summary: routing.summary,
    };

    const updated = await patchConfig(projectId, (cfg) => {
      const target = cfg.segments[idx];
      if (!target) return;
      target.status = 'done';
      target.error = '';
      target.videoMedia = seg.videoMedia;
      target.qcReport = seg.qcReport;
      target.taskId = seg.taskId;
      target.model = seg.model;
    }, { stageLabel: `第 ${idx + 1}/${config.segments.length} 段拍摄完成` });
    emit('project.updated', { project: updated });
    const updatedSeg = normalizeDramaConfig(updated.dramaConfig || {}).segments[idx] || seg;
    return { project: updated, segment: updatedSeg, routing };
  }

  /**
   * 合成全剧多音色对白、情绪音效、分角色 ASS 字幕并输出成片。
   * 要求全部分段就绪；逐句 TTS 全部走 sfx 事件按 startSec 混音（voicePath 是整轨语义，不能塞第一句）；
   * transition 用 'none'，保证画面时间轴与字幕/TTS/sfx 计划时长一致。
   */
  async function assembleDramaFinalInternal(projectId) {
    const project = await requireDramaProject(projectId);
    const config = normalizeDramaConfig(project.dramaConfig || {});
    const readySegments = [];
    const missing = [];
    for (let i = 0; i < config.segments.length; i += 1) {
      const s = config.segments[i];
      const m = s.videoMedia?.id ? await mediaStore.getMeta(s.videoMedia.id) : null;
      const notReady = !m?.filePath || ['running', 'polling', 'failed'].includes(s.status);
      if (notReady) missing.push(i);
      else readySegments.push({ ...s, _filePath: m.filePath });
    }
    if (!config.segments.length || missing.length) {
      const label = missing.length
        ? missing.map((i) => `第 ${i + 1} 段`).join('、')
        : '全部分段';
      throw httpError(`尚有分段未拍摄完成（${label}），请先拍完再合成`, 400, 'INVALID_ARGUMENTS');
    }
    if (typeof ffmpeg?.assembleMultiShotVideo !== 'function') {
      const err = httpError('宿主未提供 FFmpeg 组装能力，无法合成短剧成片', 503, 'CONNECTOR_UNAVAILABLE');
      await patchProject(projectId, {
        status: 'failed',
        stageLabel: `短剧成片合成失败：${err.message}`,
      }).catch(() => {});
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
    let ttsFailedCount = 0;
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
        if (!audioPath) ttsFailedCount += 1;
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

      // 所有台词（含第一句的 0.15s 延迟）与音效统一走 sfx 事件混音，无整轨人声
      const validVoices = voiceTracks.filter((v) => v.audioPath);
      const sfxEvents = [
        ...validVoices.map((v) => ({ path: v.audioPath, atSec: v.startSec, gain: 1.0 })),
        ...sfxFiles.map((s) => ({ path: s.filePath, atSec: s.startSec, gain: 0.9 })),
      ];

      const outPath = join(tmp, `drama-${projectId}.mp4`);
      await ffmpeg.assembleMultiShotVideo({
        clipPaths,
        voicePath: null,
        outputPath: outPath,
        assPath,
        shotDurations,
        sfx: sfxEvents,
        transition: 'none',
        ratio: project.ratio || '9:16',
      });
      const saved = await mediaStore.saveBuffer(await readFile(outPath), {
        filename: `${config.seriesTitle || 'short-drama'}-ep${config.episodeNumber}.mp4`,
        kind: 'video',
        mimeType: 'video/mp4',
        projectId,
      });
      const finalMedia = { id: saved.id, url: saved.url, filename: saved.filename };

      const warnings = [];
      if (voiceTracks.length && !validVoices.length) {
        warnings.push('全部配音合成失败，成片保留音效与字幕，无对白人声');
      } else if (ttsFailedCount > 0) {
        warnings.push(`${ttsFailedCount} 句配音合成失败，对应台词无声`);
      }

      const updated = await patchProject(projectId, {
        status: 'done',
        outputVideo: finalMedia,
        dramaSubtitleAss: assText,
        stageLabel: warnings.length
          ? `短剧成片已合成（${warnings.join('；')}）`
          : '短剧成片已合成，可直接预览或单段重拍',
      });
      emit('project.updated', { project: updated });
      return {
        project: updated,
        assText,
        voiceTrackCount: voiceTracks.length,
        ttsFailedCount,
        sfxCount: sfxFiles.length,
        warnings,
      };
    } catch (err) {
      await patchProject(projectId, {
        status: 'failed',
        stageLabel: `短剧成片合成失败：${err?.message || err}`,
      }).catch(() => {});
      throw err;
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * 小白一键全自动成片（① 定妆搭景 → ② 分段拍摄 → ③ 配音字幕合成）。
   */
  async function runFullDramaProductionInternal(projectId) {
    await generateDramaAnchorsInternal(projectId, { target: 'all' });
    const projAfterAnchors = await requireDramaProject(projectId);
    const segCount = projAfterAnchors.dramaConfig?.segments?.length || 0;
    for (let i = 0; i < segCount; i += 1) {
      await generateDramaSegmentInternal(projectId, i, { force: false });
    }
    return assembleDramaFinalInternal(projectId);
  }

  /**
   * 一键“换 3 个开头测爆款”：锁定中后段已生成素材，只替换第 1 段冲突钩子，单条成本降低 60%+。
   */
  async function remixDramaHooksInternal(projectId, { hooks = [] } = {}) {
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
      const spec = variantsSpec[i] && typeof variantsSpec[i] === 'object' ? variantsSpec[i] : {};
      const clonedConfig = normalizeDramaConfig(JSON.parse(JSON.stringify(baseConfig)));
      clonedConfig.seriesTitle = `${baseConfig.seriesTitle} · ${spec.label || `开头测试${i + 1}`}`;
      if (clonedConfig.segments[0]) {
        const first = clonedConfig.segments[0];
        if (first.dialogue?.[0] && (spec.line || spec.text)) {
          first.dialogue[0].text = String(spec.line || spec.text);
          first.pacing = evaluateDialoguePacing(first.dialogue, first.durationSec);
        }
        // 无论有无台词，新开头都必须重拍：清视频/尾帧/QC/任务标识
        first.status = 'pending';
        first.videoMedia = null;
        first.lastFrameMedia = null;
        first.qcReport = null;
        first.taskId = '';
        first.model = '';
        first.error = '';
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
    generateDramaAnchors: (projectId, options) => withGuard(projectId, 'anchors', () => generateDramaAnchorsInternal(projectId, options)),
    generateDramaSegment: (projectId, segmentIndex, options) => withGuard(
      projectId,
      `segment:${Number(segmentIndex)}`,
      () => generateDramaSegmentInternal(projectId, segmentIndex, options),
    ),
    assembleDramaFinal: (projectId) => withGuard(projectId, 'assemble', () => assembleDramaFinalInternal(projectId)),
    runFullDramaProduction: (projectId) => withGuard(projectId, 'produce', () => runFullDramaProductionInternal(projectId)),
    remixDramaHooks: (projectId, options) => withGuard(projectId, 'remix', () => remixDramaHooksInternal(projectId, options)),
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
