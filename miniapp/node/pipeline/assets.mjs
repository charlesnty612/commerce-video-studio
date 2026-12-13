import { randomUUID } from 'node:crypto';

import { normalizePlatform } from '../compliance.mjs';
import { normalizeIpAvatar } from '../ip-avatar.mjs';
import { normalizePostProduction } from '../post-production.mjs';

const ASSET_TYPES = new Set(['product', 'model', 'brand']);

/**
 * 可复用资产库与项目删除媒体引用保护逻辑。
 */
export function createAssetHandlers({ store, mediaStore, loadScenes, updateScript, emit }) {
  async function collectProtectedMediaIds({ excludeProjectId = '', excludeAssetId = '' } = {}) {
    const [projects, assets, jobs, batches] = await Promise.all([
      store.listProjects(),
      store.listAssets(),
      typeof store.listJobs === 'function' ? store.listJobs() : [],
      typeof store.listBatches === 'function' ? store.listBatches() : [],
    ]);
    const protectedIds = new Set();
    const activeLatestJobIds = new Set();
    const addId = (id) => {
      const clean = String(id || '').trim();
      if (clean) protectedIds.add(clean);
    };

    for (const p of projects) {
      if (!p || p.id === excludeProjectId) continue;
      if (p.latestJobId) activeLatestJobIds.add(p.latestJobId);
      for (const m of (p.productMedia || [])) addId(m?.id);
      addId(p.lockFrame?.id);
      addId(p.endLockFrame?.id);
      addId(p.referenceVideo?.id);
      for (const c of (p.realClips || [])) addId(c?.id);
      for (const s of (p.shots || [])) addId(s?.clipMedia?.id);
      addId(p.outputVideo?.id);
      addId(p.rawOutputVideo?.id);
      addId(p.outputThumbnail?.id);
      for (const v of (p.abVariants || [])) {
        addId(v?.video?.id);
        addId(v?.thumbnail?.id);
      }
      for (const r of (p.ratioExports || [])) {
        addId(r?.video?.id);
      }
      // v2.4 数字人 IP 媒体保护
      if (p.ipAvatar) {
        addId(p.ipAvatar.avatarMedia?.id);
        addId(p.ipAvatar.secondaryPoseMedia?.id);
        addId(p.ipAvatar.voiceSampleMedia?.id);
        for (const sp of (p.ipAvatar.sourcePhotos || [])) addId(sp?.id);
      }
      // v2.5 品牌自定义 BGM 与 PNG 水印媒体保护
      if (p.postProduction) {
        addId(p.postProduction.customBgmMedia?.id);
        addId(p.postProduction.watermarkMedia?.id);
      }
      // v2.6 多语种出海本地化成片与封面保护
      for (const loc of (p.localizedExports || [])) {
        addId(loc?.video?.id);
        addId(loc?.thumbnail?.id);
      }
    }

    for (const a of assets) {
      if (!a || a.id === excludeAssetId) continue;
      const pl = a.payload || {};
      for (const m of (pl.productMedia || [])) addId(m?.id);
      addId(pl.lockFrame?.id);
      addId(pl.avatarMedia?.id);
      addId(pl.secondaryPoseMedia?.id);
      addId(pl.voiceSampleMedia?.id);
      for (const sp of (pl.sourcePhotos || [])) addId(sp?.id);
      if (pl.postProduction) {
        addId(pl.postProduction.customBgmMedia?.id);
        addId(pl.postProduction.watermarkMedia?.id);
      }
    }
    for (const j of jobs) {
      if (!j || (j.status !== 'running' && j.status !== 'polling' && !activeLatestJobIds.has(j.id))) continue;
      if (excludeProjectId && j.projectId === excludeProjectId) continue;
      addId(j.voiceMediaId);
      addId(j.bgmMediaId);
      addId(j.outputVideo?.id);
      addId(j.outputThumbnail?.id);
      for (const st of (j.shotTasks || [])) addId(st?.mediaId);
    }
    for (const b of batches) {
      for (const item of (b?.items || [])) {
        if (!item) continue;
        if (excludeProjectId && item.projectId === excludeProjectId) continue;
        addId(item.outputVideo?.id);
        const inp = item.projectInput || {};
        for (const m of (inp.productMedia || [])) addId(m?.id);
        for (const c of (inp.realClips || [])) addId(c?.id);
        addId(inp.postProduction?.customBgmMedia?.id);
        addId(inp.postProduction?.watermarkMedia?.id);
      }
    }
    return protectedIds;
  }

  async function cloneMediaItem(item, ownerTag) {
    if (!item || typeof item !== 'object' || !item.id) return item ?? null;
    const cloned = await mediaStore.cloneMedia(item.id, { projectId: ownerTag });
    return cloned ? { ...item, ...cloned } : item;
  }

  async function deleteProject(projectId) {
    const ok = await store.deleteProject(projectId);
    if (ok) {
      const protectedIds = await collectProtectedMediaIds({ excludeProjectId: projectId });
      await mediaStore.deleteByProject(projectId, protectedIds).catch(() => {});
    }
    return ok;
  }

  async function listAssets(type = '') {
    const clean = String(type || '').trim().toLowerCase();
    return store.listAssets(ASSET_TYPES.has(clean) ? clean : '');
  }

  async function saveAsset(input = {}) {
    const type = String(input.type || 'product').trim().toLowerCase();
    if (!ASSET_TYPES.has(type)) {
      throw Object.assign(new Error('资产类型仅支持 product / model / brand'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const sourceProject = input.projectId ? await store.getProject(input.projectId) : null;
    const id = String(input.id || '').trim() || `asset_${type}_${Date.now().toString(36)}_${randomUUID().slice(0, 5)}`;
    const assetOwner = `asset:${id}`;

    let payload = {};
    let defaultName = '';
    if (type === 'product') {
      const productName = String(input.productName ?? sourceProject?.productName ?? '').trim();
      defaultName = productName || '未命名商品资产';
      const rawMedia = Array.isArray(input.productMedia) ? input.productMedia : (sourceProject?.productMedia || []);
      const rawLock = input.lockFrame ?? sourceProject?.lockFrame ?? null;
      const clonedMedia = await Promise.all(rawMedia.map((m) => cloneMediaItem(m, assetOwner)));
      const clonedLock = rawLock ? await cloneMediaItem(rawLock, assetOwner) : null;
      payload = {
        productName,
        sellingPoints: Array.isArray(input.sellingPoints) ? input.sellingPoints : (sourceProject?.sellingPoints || []),
        targetAudience: String(input.targetAudience ?? sourceProject?.targetAudience ?? '').trim(),
        productMedia: clonedMedia.filter(Boolean),
        productDna: input.productDna ?? sourceProject?.productDna ?? null,
        lockFrame: clonedLock,
      };
    } else if (type === 'model') {
      const srcIp = sourceProject?.ipAvatar ?? null;
      defaultName = String(input.name || input.modelName || srcIp?.name || '专属出镜人设').trim();
      const rawAvatar = input.avatarMedia ?? input.lockFrame ?? srcIp?.avatarMedia ?? sourceProject?.lockFrame ?? null;
      const rawSecondary = input.secondaryPoseMedia ?? srcIp?.secondaryPoseMedia ?? null;
      const rawVoiceSample = input.voiceSampleMedia ?? srcIp?.voiceSampleMedia ?? null;
      const rawSourcePhotos = Array.isArray(input.sourcePhotos) ? input.sourcePhotos : (srcIp?.sourcePhotos || []);
      const [clonedAvatar, clonedSecondary, clonedVoiceSample, clonedSourcePhotos] = await Promise.all([
        rawAvatar ? cloneMediaItem(rawAvatar, assetOwner) : null,
        rawSecondary ? cloneMediaItem(rawSecondary, assetOwner) : null,
        rawVoiceSample ? cloneMediaItem(rawVoiceSample, assetOwner) : null,
        Promise.all(rawSourcePhotos.slice(0, 4).map((m) => cloneMediaItem(m, assetOwner))),
      ]);
      const normalized = normalizeIpAvatar({
        assetId: id,
        name: String(input.name || defaultName).trim(),
        styleId: input.styleId ?? srcIp?.styleId ?? 'studio_founder',
        personaNotes: input.personaNotes ?? srcIp?.personaNotes ?? '',
        appearanceNotes: input.appearanceNotes ?? srcIp?.appearanceNotes ?? sourceProject?.modelAppearanceNotes ?? '',
        catchphrases: input.catchphrases ?? srcIp?.catchphrases ?? [],
        voiceId: input.voiceId ?? srcIp?.voiceId ?? sourceProject?.voiceId ?? 'male-qn-qingse',
        voiceEmotion: input.voiceEmotion ?? srcIp?.voiceEmotion ?? sourceProject?.voiceEmotion ?? 'happy',
        avatarMedia: clonedAvatar,
        secondaryPoseMedia: clonedSecondary,
        sourcePhotos: clonedSourcePhotos.filter(Boolean),
        voiceSampleMedia: clonedVoiceSample,
      });
      payload = {
        ...normalized,
        style: String(input.style ?? sourceProject?.style ?? normalized.styleLabel ?? '真实种草').trim(),
        lockFrame: clonedAvatar,
        isDigitalHuman: Boolean(input.isDigitalHuman ?? (clonedAvatar && (clonedSourcePhotos.length > 0 || input.styleId))),
      };
    } else {
      defaultName = String(input.name || input.brandName || '品牌视觉规范').trim();
      const rawPost = normalizePostProduction(input.postProduction ?? sourceProject?.postProduction ?? {});
      const [clonedCustomBgm, clonedWatermark] = await Promise.all([
        rawPost.customBgmMedia ? cloneMediaItem(rawPost.customBgmMedia, assetOwner) : null,
        rawPost.watermarkMedia ? cloneMediaItem(rawPost.watermarkMedia, assetOwner) : null,
      ]);
      payload = {
        targetPlatform: normalizePlatform(input.targetPlatform || sourceProject?.targetPlatform || 'douyin'),
        postProduction: normalizePostProduction({
          ...rawPost,
          customBgmMedia: clonedCustomBgm,
          watermarkMedia: clonedWatermark,
        }),
        hashtags: Array.isArray(input.hashtags) ? input.hashtags : (sourceProject?.publishCopy?.hashtags || []),
      };
    }

    const saved = await store.saveAsset({
      id,
      type,
      name: String(input.name || defaultName).trim(),
      payload,
    });
    emit('assets.updated', { assets: await store.listAssets() });
    return saved;
  }

  async function deleteAsset(assetId) {
    const ok = await store.deleteAsset(assetId);
    if (ok) {
      const protectedIds = await collectProtectedMediaIds({ excludeAssetId: assetId });
      await mediaStore.deleteByProject(`asset:${assetId}`, protectedIds).catch(() => {});
      emit('assets.updated', { assets: await store.listAssets() });
    }
    return ok;
  }

  async function applyAssetToProject(projectId, assetId) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });
    const asset = await store.getAsset(assetId);
    if (!asset) throw Object.assign(new Error('资产不存在'), { code: 'NOT_FOUND' });

    const p = asset.payload || {};
    const patch = {};
    if (asset.type === 'product') {
      if (p.productName) {
        patch.productName = p.productName;
        const scenes = await loadScenes();
        const sceneName = (scenes.find((s) => s.id === project.sceneId) ?? scenes[0])?.name || '带货';
        patch.title = `${p.productName} · ${sceneName}`;
      }
      if (Array.isArray(p.sellingPoints) && p.sellingPoints.length) patch.sellingPoints = p.sellingPoints;
      if (p.targetAudience) patch.targetAudience = p.targetAudience;
      if (Array.isArray(p.productMedia) && p.productMedia.length) patch.productMedia = p.productMedia;
      if (p.productDna) patch.productDna = p.productDna;
      if (p.lockFrame) patch.lockFrame = p.lockFrame;
    } else if (asset.type === 'model') {
      if (p.voiceId) patch.voiceId = p.voiceId;
      if (p.voiceEmotion) patch.voiceEmotion = p.voiceEmotion;
      if (p.style) patch.style = p.style;
      if (p.appearanceNotes || p.personaNotes) {
        patch.modelAppearanceNotes = [p.appearanceNotes, p.personaNotes].filter(Boolean).join('；');
      }
      const primaryImg = p.avatarMedia ?? p.lockFrame ?? null;
      if (primaryImg) patch.lockFrame = primaryImg;
      const isDigitalHumanAsset = p.isDigitalHuman === true || (
        p.isDigitalHuman === undefined && Boolean(
          p.avatarMedia?.id
          || (Array.isArray(p.sourcePhotos) && p.sourcePhotos.length > 0),
        )
      );
      if (isDigitalHumanAsset) {
        patch.ipAvatar = normalizeIpAvatar({
          ...p,
          assetId: asset.id,
          name: asset.name || p.name,
          avatarMedia: primaryImg,
        });
      }
    } else if (asset.type === 'brand') {
      if (p.targetPlatform) patch.targetPlatform = normalizePlatform(p.targetPlatform);
      if (p.postProduction) {
        patch.postProduction = normalizePostProduction({
          ...(project.postProduction || {}),
          ...p.postProduction,
        });
      }
      if (Array.isArray(p.hashtags) && p.hashtags.length) {
        patch.publishCopy = {
          ...(project.publishCopy || {}),
          hashtags: p.hashtags,
        };
      }
    }

    const updated = await updateScript(projectId, patch);
    return { project: updated, asset };
  }

  return {
    collectProtectedMediaIds,
    deleteProject,
    listAssets,
    saveAsset,
    deleteAsset,
    applyAssetToProject,
  };
}
