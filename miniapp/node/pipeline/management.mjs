import { randomUUID } from 'node:crypto';

import { buildWinnerClonePayload, normalizeMetrics, summarizeAnalytics } from '../metrics.mjs';
import { normalizePostProduction } from '../post-production.mjs';
import { extractViralDna } from '../viral-dna.mjs';
import { normalizeImportedAsset } from './assets.mjs';
import { normalizeShot } from './helpers.mjs';

/** 项目克隆/批量删除、资产包导入导出、数据复盘与账本统计（从 pipeline.mjs 抽离）。 */
export function createManagementHandlers({
  store,
  mediaStore,
  ledger,
  loadScenes,
  assetHandlers,
  startingProjects,
  createProject,
  updateScript,
  emit,
}) {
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

  return {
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
  };
}
