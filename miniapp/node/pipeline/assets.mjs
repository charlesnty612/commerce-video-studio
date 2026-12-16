import { randomUUID } from 'node:crypto';

import { normalizePlatform } from '../compliance.mjs';
import { normalizeIpAvatar } from '../ip-avatar.mjs';
import { normalizePostProduction } from '../post-production.mjs';

const ASSET_TYPES = new Set(['product', 'model', 'brand']);

const asArray = (value) => (Array.isArray(value) ? value : []);
const asObject = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});

/** 卖点字段统一规范化为字符串数组：数组逐项转字符串，字符串按换行 / 顿号 / 逗号拆分，其余视为空。 */
function normalizeSellingPointList(value) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item ?? '').trim()).filter(Boolean);
  }
  if (typeof value === 'string') {
    return value.split(/[\r\n,，、]+/).map((item) => item.trim()).filter(Boolean);
  }
  return [];
}

/** 媒体引用必须是带非空字符串 id 的对象，避免畸形 payload 把非对象写入引用字段。 */
function normalizeMediaReference(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const id = String(value.id ?? '').trim();
  if (!id) return null;
  return { ...value, id };
}

function normalizeMediaReferenceList(value) {
  return asArray(value).map((item) => normalizeMediaReference(item)).filter(Boolean);
}

function normalizeMediaPosePack(value) {
  const out = {};
  for (const [poseKey, media] of Object.entries(asObject(value))) {
    const ref = normalizeMediaReference(media);
    if (ref) out[poseKey] = ref;
  }
  return out;
}

/**
 * 把导入包中的单个资产条目规范化成可安全落库的结构（纯函数，不读写磁盘、不修改入参）。
 * 非对象条目返回 null；未知类型按历史导入约定回落为 brand；关键字段按类型清洗，未知扩展字段原样保留。
 */
export function normalizeImportedAsset(raw, { fallbackId = '' } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rawType = String(raw.type ?? '').trim().toLowerCase();
  const type = ASSET_TYPES.has(rawType) ? rawType : 'brand';
  const id = String(raw.id ?? '').trim()
    || String(fallbackId ?? '').trim()
    || `asset_${type}_${Date.now().toString(36)}_${randomUUID().slice(0, 5)}`;
  const name = String(raw.name ?? '').trim() || '导入资产';
  const rawPayload = asObject(raw.payload);
  let payload;
  if (type === 'product') {
    payload = {
      ...rawPayload,
      productName: String(rawPayload.productName ?? '').trim(),
      sellingPoints: normalizeSellingPointList(rawPayload.sellingPoints),
      targetAudience: String(rawPayload.targetAudience ?? '').trim(),
      productMedia: normalizeMediaReferenceList(rawPayload.productMedia),
      productDna: asObject(rawPayload.productDna) && Object.keys(asObject(rawPayload.productDna)).length
        ? rawPayload.productDna
        : null,
      lockFrame: normalizeMediaReference(rawPayload.lockFrame),
    };
  } else if (type === 'model') {
    const avatarMedia = normalizeMediaReference(rawPayload.avatarMedia) ?? normalizeMediaReference(rawPayload.lockFrame);
    const normalized = normalizeIpAvatar({
      ...rawPayload,
      assetId: rawPayload.assetId || id,
      name: rawPayload.name || raw.name || '我的数字人 IP',
      avatarMedia,
      lockFrame: avatarMedia,
      secondaryPoseMedia: normalizeMediaReference(rawPayload.secondaryPoseMedia),
      voiceSampleMedia: normalizeMediaReference(rawPayload.voiceSampleMedia),
      posePack: normalizeMediaPosePack(rawPayload.posePack),
      sourcePhotos: normalizeMediaReferenceList(rawPayload.sourcePhotos),
    });
    payload = {
      ...rawPayload,
      ...normalized,
      style: String(rawPayload.style || normalized.styleLabel || '真实种草').trim(),
      lockFrame: normalized.avatarMedia,
      isDigitalHuman: rawPayload.isDigitalHuman !== undefined
        ? Boolean(rawPayload.isDigitalHuman)
        : Boolean(normalized.avatarMedia || normalized.sourcePhotos.length || Object.keys(normalized.posePack).length > 0),
    };
  } else {
    payload = {
      ...rawPayload,
      targetPlatform: normalizePlatform(rawPayload.targetPlatform || 'douyin'),
      postProduction: normalizePostProduction(rawPayload.postProduction),
      hashtags: Array.isArray(rawPayload.hashtags)
        ? rawPayload.hashtags.map((tag) => String(tag ?? '').trim()).filter(Boolean)
        : [],
    };
  }
  return { ...raw, id, type, name, payload };
}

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
      // 只接受字符串 / 数字 ID，避免畸形数据里的对象被 String() 成 "[object Object]" 或触发异常。
      if (typeof id !== 'string' && typeof id !== 'number') return;
      const clean = String(id).trim();
      if (clean) protectedIds.add(clean);
    };
    const addPosePackIds = (posePack) => {
      if (!posePack || typeof posePack !== 'object') return;
      for (const media of Object.values(posePack)) addId(media?.id);
    };

    for (const p of asArray(projects)) {
      if (!p || typeof p !== 'object' || Array.isArray(p) || p.id === excludeProjectId) continue;
      if (p.latestJobId) activeLatestJobIds.add(p.latestJobId);
      for (const m of asArray(p.productMedia)) addId(m?.id);
      addId(p.lockFrame?.id);
      addId(p.endLockFrame?.id);
      addId(p.referenceVideo?.id);
      for (const c of asArray(p.realClips)) addId(c?.id);
      for (const s of asArray(p.shots)) addId(s?.clipMedia?.id);
      addId(p.outputVideo?.id);
      addId(p.rawOutputVideo?.id);
      addId(p.outputThumbnail?.id);
      for (const v of asArray(p.abVariants)) {
        addId(v?.video?.id);
        addId(v?.thumbnail?.id);
      }
      for (const r of asArray(p.ratioExports)) {
        addId(r?.video?.id);
      }
      // v2.4 / v2.8 数字人 IP 媒体保护（含多机位定妆包）
      if (p.ipAvatar && typeof p.ipAvatar === 'object' && !Array.isArray(p.ipAvatar)) {
        addId(p.ipAvatar.avatarMedia?.id);
        addId(p.ipAvatar.secondaryPoseMedia?.id);
        addId(p.ipAvatar.voiceSampleMedia?.id);
        addPosePackIds(p.ipAvatar.posePack);
        for (const sp of asArray(p.ipAvatar.sourcePhotos)) addId(sp?.id);
      }
      // v2.5 品牌自定义 BGM 与 PNG 水印媒体保护
      if (p.postProduction && typeof p.postProduction === 'object' && !Array.isArray(p.postProduction)) {
        addId(p.postProduction.customBgmMedia?.id);
        addId(p.postProduction.watermarkMedia?.id);
      }
      // v3.4 短剧带货项目媒体保护（商品图、场景锚点、演员定妆照、分段视频与尾帧）
      for (const img of asArray(p.productImages)) addId(img?.id ?? img?.mediaId);
      if (p.dramaConfig && typeof p.dramaConfig === 'object' && !Array.isArray(p.dramaConfig)) {
        addId(p.dramaConfig.scene?.anchorMediaId);
        for (const member of asArray(p.dramaConfig.cast)) addId(member?.avatarMediaId);
        for (const seg of asArray(p.dramaConfig.segments)) {
          addId(seg?.videoMedia?.id);
          addId(seg?.lastFrameMedia?.id);
        }
      }
      // v2.6 多语种出海本地化成片与封面保护
      for (const loc of asArray(p.localizedExports)) {
        addId(loc?.video?.id);
        addId(loc?.thumbnail?.id);
      }
      // v2.9 小红书 3:4 图文轮播卡保护
      for (const card of asArray(p.carouselCards)) {
        addId(card?.media?.id);
      }
    }

    for (const a of asArray(assets)) {
      if (!a || typeof a !== 'object' || Array.isArray(a) || a.id === excludeAssetId) continue;
      const pl = asObject(a.payload);
      for (const m of asArray(pl.productMedia)) addId(m?.id);
      addId(pl.lockFrame?.id);
      addId(pl.avatarMedia?.id);
      addId(pl.secondaryPoseMedia?.id);
      addId(pl.voiceSampleMedia?.id);
      addPosePackIds(pl.posePack);
      for (const sp of asArray(pl.sourcePhotos)) addId(sp?.id);
      if (pl.postProduction && typeof pl.postProduction === 'object' && !Array.isArray(pl.postProduction)) {
        addId(pl.postProduction.customBgmMedia?.id);
        addId(pl.postProduction.watermarkMedia?.id);
      }
    }
    for (const j of asArray(jobs)) {
      if (!j || typeof j !== 'object' || Array.isArray(j)) continue;
      if (j.status !== 'running' && j.status !== 'polling' && !activeLatestJobIds.has(j.id)) continue;
      if (excludeProjectId && j.projectId === excludeProjectId) continue;
      addId(j.voiceMediaId);
      addId(j.bgmMediaId);
      addId(j.outputVideo?.id);
      addId(j.outputThumbnail?.id);
      for (const st of asArray(j.shotTasks)) addId(st?.mediaId);
    }
    for (const b of asArray(batches)) {
      if (!b || typeof b !== 'object' || Array.isArray(b)) continue;
      for (const item of asArray(b.items)) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        if (excludeProjectId && item.projectId === excludeProjectId) continue;
        addId(item.outputVideo?.id);
        const inp = asObject(item.projectInput);
        for (const m of asArray(inp.productMedia)) addId(m?.id);
        for (const c of asArray(inp.realClips)) addId(c?.id);
        const inpPost = asObject(inp.postProduction);
        addId(inpPost.customBgmMedia?.id);
        addId(inpPost.watermarkMedia?.id);
        if (inp.ipAvatar && typeof inp.ipAvatar === 'object' && !Array.isArray(inp.ipAvatar)) {
          addId(inp.ipAvatar.avatarMedia?.id);
          addId(inp.ipAvatar.secondaryPoseMedia?.id);
          addId(inp.ipAvatar.voiceSampleMedia?.id);
          for (const sp of asArray(inp.ipAvatar.sourcePhotos)) addId(sp?.id);
          addPosePackIds(inp.ipAvatar.posePack);
        }
      }
    }
    return protectedIds;
  }

  async function cloneMediaItem(item, ownerTag, cloneCache = null) {
    if (!item || typeof item !== 'object' || !item.id) return item ?? null;
    if (cloneCache?.has(item.id)) {
      const cached = cloneCache.get(item.id);
      return cached ? { ...item, ...cached } : item;
    }
    const cloned = await mediaStore.cloneMedia(item.id, { projectId: ownerTag });
    if (cloneCache && cloned) cloneCache.set(item.id, cloned);
    return cloned ? { ...item, ...cloned } : item;
  }

  async function clonePosePack(rawPosePack, ownerTag, cloneCache = null) {
    if (!rawPosePack || typeof rawPosePack !== 'object') return {};
    const out = {};
    for (const [poseKey, media] of Object.entries(rawPosePack)) {
      if (media && typeof media === 'object' && media.id) {
        out[poseKey] = await cloneMediaItem(media, ownerTag, cloneCache);
      }
    }
    return out;
  }

  async function validateAndCloneMedia(item, ownerTag, expectedKind, label, cloneCache = null) {
    if (item === null) return null;
    if (!item || typeof item !== 'object' || !String(item.id || '').trim()) {
      throw Object.assign(new Error(`${label} 必须包含有效的媒体 id`), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const meta = await mediaStore.getMeta(item.id);
    if (!meta || (expectedKind && meta.kind !== expectedKind)) {
      throw Object.assign(new Error(`${label} 媒体不存在或类型不匹配`), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    return cloneMediaItem({ ...item, id: meta.id }, ownerTag, cloneCache);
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
      const rawPosePack = input.posePack ?? srcIp?.posePack ?? null;
      const cloneCache = new Map();
      const clonedAvatar = rawAvatar ? await cloneMediaItem(rawAvatar, assetOwner, cloneCache) : null;
      const clonedSecondary = rawSecondary ? await cloneMediaItem(rawSecondary, assetOwner, cloneCache) : null;
      const clonedVoiceSample = rawVoiceSample ? await cloneMediaItem(rawVoiceSample, assetOwner, cloneCache) : null;
      const clonedSourcePhotos = [];
      for (const m of rawSourcePhotos.slice(0, 4)) {
        clonedSourcePhotos.push(await cloneMediaItem(m, assetOwner, cloneCache));
      }
      const clonedPosePack = await clonePosePack(rawPosePack, assetOwner, cloneCache);
      const normalized = normalizeIpAvatar({
        assetId: id,
        name: String(input.name || defaultName).trim(),
        styleId: input.styleId ?? srcIp?.styleId ?? 'studio_founder',
        personaNotes: input.personaNotes ?? srcIp?.personaNotes ?? '',
        appearanceNotes: input.appearanceNotes ?? srcIp?.appearanceNotes ?? sourceProject?.modelAppearanceNotes ?? '',
        catchphrases: input.catchphrases ?? srcIp?.catchphrases ?? [],
        voiceId: input.voiceId ?? srcIp?.voiceId ?? sourceProject?.voiceId ?? 'male-qn-qingse',
        voiceEmotion: input.voiceEmotion ?? srcIp?.voiceEmotion ?? sourceProject?.voiceEmotion ?? 'happy',
        avatarMedia: clonedAvatar ?? clonedPosePack.talking_head ?? null,
        secondaryPoseMedia: clonedSecondary ?? clonedPosePack.holding_product ?? null,
        posePack: clonedPosePack,
        sourcePhotos: clonedSourcePhotos.filter(Boolean),
        voiceSampleMedia: clonedVoiceSample,
      });
      payload = {
        ...normalized,
        style: String(input.style ?? sourceProject?.style ?? normalized.styleLabel ?? '真实种草').trim(),
        lockFrame: normalized.avatarMedia,
        isDigitalHuman: Boolean(input.isDigitalHuman ?? (normalized.avatarMedia && (clonedSourcePhotos.length > 0 || input.styleId || Object.keys(clonedPosePack).length > 0))),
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

  /**
   * v2.8 独立更新资产（支持数字人 IP 改名、口头禅、人设、音色、风格、多机位定妆包更新）。
   */
  async function updateAsset(assetId, patch = {}, options = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw Object.assign(new Error('更新参数必须为对象'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const existing = await store.getAsset(assetId);
    if (!existing) {
      throw Object.assign(new Error('资产不存在'), { code: 'NOT_FOUND', status: 404 });
    }
    if (options.expectedType && existing.type !== options.expectedType) {
      throw Object.assign(new Error(`仅支持更新 ${options.expectedType} 类型资产`), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const assetOwner = `asset:${existing.id}`;
    const cloneCache = new Map();
    const nextName = patch.name !== undefined && String(patch.name).trim()
      ? String(patch.name).trim()
      : existing.name;
    const prev = existing.payload || {};
    let nextPayload = { ...prev };

    if (existing.type === 'model') {
      let mergedPosePack = prev.posePack;
      if (patch.posePack !== undefined) {
        if (patch.posePack === null) {
          mergedPosePack = {};
        } else if (typeof patch.posePack === 'object' && !Array.isArray(patch.posePack)) {
          const validatedPack = {};
          for (const [poseKey, media] of Object.entries(patch.posePack)) {
            if (media !== null && media !== undefined) {
              validatedPack[poseKey] = await validateAndCloneMedia(media, assetOwner, 'image', `posePack.${poseKey}`, cloneCache);
            }
          }
          mergedPosePack = { ...(prev.posePack || {}), ...validatedPack };
        } else {
          throw Object.assign(new Error('posePack 必须为对象'), { code: 'INVALID_ARGUMENTS', status: 400 });
        }
      }
      const nextAvatar = patch.avatarMedia !== undefined
        ? await validateAndCloneMedia(patch.avatarMedia, assetOwner, 'image', 'avatarMedia', cloneCache)
        : prev.avatarMedia;
      const nextSecondary = patch.secondaryPoseMedia !== undefined
        ? await validateAndCloneMedia(patch.secondaryPoseMedia, assetOwner, 'image', 'secondaryPoseMedia', cloneCache)
        : prev.secondaryPoseMedia;
      const nextVoiceSample = patch.voiceSampleMedia !== undefined
        ? await validateAndCloneMedia(patch.voiceSampleMedia, assetOwner, 'audio', 'voiceSampleMedia', cloneCache)
        : prev.voiceSampleMedia;

      const styleIdOverride = String(patch.styleId || '').trim();
      const voiceIdOverride = String(patch.voiceId || '').trim();
      const voiceEmotionOverride = String(patch.voiceEmotion || '').trim();

      const normalized = normalizeIpAvatar({
        ...prev,
        lockFrame: nextAvatar,
        assetId: existing.id,
        name: nextName,
        styleId: styleIdOverride || prev.styleId || 'studio_founder',
        personaNotes: patch.personaNotes !== undefined ? patch.personaNotes : prev.personaNotes,
        appearanceNotes: patch.appearanceNotes !== undefined ? patch.appearanceNotes : prev.appearanceNotes,
        catchphrases: patch.catchphrases !== undefined ? patch.catchphrases : prev.catchphrases,
        voiceId: voiceIdOverride || prev.voiceId || 'male-qn-qingse',
        voiceEmotion: voiceEmotionOverride || prev.voiceEmotion || 'happy',
        avatarMedia: nextAvatar,
        secondaryPoseMedia: nextSecondary,
        posePack: mergedPosePack,
        sourcePhotos: prev.sourcePhotos || [],
        voiceSampleMedia: nextVoiceSample,
      });
      nextPayload = {
        ...prev,
        ...normalized,
        style: patch.style !== undefined && String(patch.style).trim()
          ? String(patch.style).trim()
          : (styleIdOverride ? normalized.styleLabel : (prev.style || normalized.styleLabel || '真实种草')),
        lockFrame: normalized.avatarMedia,
        isDigitalHuman: patch.isDigitalHuman !== undefined ? Boolean(patch.isDigitalHuman) : prev.isDigitalHuman,
      };
    } else if (existing.type === 'product') {
      nextPayload = {
        ...prev,
        ...(patch.productName !== undefined ? { productName: String(patch.productName).trim() } : {}),
        ...(Array.isArray(patch.sellingPoints) ? { sellingPoints: patch.sellingPoints } : {}),
        ...(patch.targetAudience !== undefined ? { targetAudience: String(patch.targetAudience).trim() } : {}),
      };
    } else if (existing.type === 'brand') {
      let nextPost = prev.postProduction;
      if (patch.postProduction && typeof patch.postProduction === 'object' && !Array.isArray(patch.postProduction)) {
        const mergedPost = normalizePostProduction({ ...(prev.postProduction || {}), ...patch.postProduction });
        if (patch.postProduction.customBgmMedia !== undefined) {
          mergedPost.customBgmMedia = await validateAndCloneMedia(
            patch.postProduction.customBgmMedia,
            assetOwner,
            'audio',
            'postProduction.customBgmMedia',
            cloneCache,
          );
        }
        if (patch.postProduction.watermarkMedia !== undefined) {
          mergedPost.watermarkMedia = await validateAndCloneMedia(
            patch.postProduction.watermarkMedia,
            assetOwner,
            'image',
            'postProduction.watermarkMedia',
            cloneCache,
          );
        }
        nextPost = mergedPost;
      }
      nextPayload = {
        ...prev,
        ...(patch.targetPlatform ? { targetPlatform: normalizePlatform(patch.targetPlatform) } : {}),
        ...(nextPost !== prev.postProduction ? { postProduction: nextPost } : {}),
        ...(Array.isArray(patch.hashtags) ? { hashtags: patch.hashtags } : {}),
      };
    }

    const updated = await store.saveAsset({
      ...existing,
      id: existing.id,
      type: existing.type,
      name: nextName,
      payload: nextPayload,
    });
    emit('assets.updated', { assets: await store.listAssets() });
    return updated;
  }

  /** 汇总仍直接引用该资产 ID 的项目 / 批量任务，避免删除资产后留下悬空 assetId。 */
  async function collectAssetIdReferences(assetId) {
    const [projects, batches] = await Promise.all([
      store.listProjects(),
      typeof store.listBatches === 'function' ? store.listBatches() : [],
    ]);
    const references = [];
    for (const p of asArray(projects)) {
      if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
      if (asObject(p.ipAvatar).assetId === assetId) {
        references.push(`项目「${p.title || p.productName || p.id || ''}」`);
      }
    }
    for (const b of asArray(batches)) {
      if (!b || typeof b !== 'object' || Array.isArray(b)) continue;
      if (b.ipAvatarAssetId === assetId || b.brandAssetId === assetId) {
        references.push(`批量任务「${b.name || b.id || ''}」`);
      }
    }
    return references;
  }

  async function deleteAsset(assetId) {
    const targetId = String(assetId ?? '').trim();
    if (!targetId) return false;
    if (typeof store.getAsset === 'function') {
      const existing = await store.getAsset(targetId);
      if (!existing) return false;
    }
    // 先收集受保护引用并确认资产未被直接引用，任何一步失败都不删除 store 记录。
    let protectedIds;
    let references;
    try {
      protectedIds = await collectProtectedMediaIds({ excludeAssetId: targetId });
      references = await collectAssetIdReferences(targetId);
    } catch (err) {
      throw Object.assign(new Error(`无法确认资产引用关系，已取消删除：${err?.message ?? err}`), {
        code: 'INTERNAL_ERROR',
        status: 500,
      });
    }
    if (references.length) {
      throw Object.assign(new Error(`该资产仍被${references[0]}引用，无法删除`), {
        code: 'CONFLICT',
        status: 409,
      });
    }
    const ok = await store.deleteAsset(targetId);
    if (ok) {
      await mediaStore.deleteByProject(`asset:${targetId}`, protectedIds).catch(() => {});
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
      const primaryImg = p.avatarMedia ?? p.lockFrame ?? p.posePack?.talking_head ?? null;
      if (primaryImg) patch.lockFrame = primaryImg;
      const isDigitalHumanAsset = p.isDigitalHuman === true || (
        p.isDigitalHuman === undefined && Boolean(
          p.avatarMedia?.id
          || (Array.isArray(p.sourcePhotos) && p.sourcePhotos.length > 0)
          || (p.posePack && Object.keys(p.posePack).length > 0),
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
    updateAsset,
    deleteAsset,
    applyAssetToProject,
  };
}
