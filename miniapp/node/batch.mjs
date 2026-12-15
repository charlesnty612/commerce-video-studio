import { randomUUID } from 'node:crypto';
import { buildBatchZipEntries, parseSkuCsvText } from './batch-csv.mjs';
import { getJobPollAgeLimitMs } from './pipeline/helpers.mjs';
import { createZipBuffer } from './zip-bundle.mjs';

const BATCH_MODES = new Set(['single_product_multi_scene', 'multi_sku_template']);
const TIER_CREDIT_WEIGHT = {
  real_cut: 0,
  token_plan: 1,
  fast_h3_max: 3,
  flagship_h3: 5,
};
const ITEM_POLL_MS = 250;
const SINGLE_ITEM_TIMEOUT_MS = 30 * 60 * 1000;
const MULTI_ITEM_TIMEOUT_MS = 60 * 60 * 1000;
/** 作业自身轮询上限之外的余量：多镜任务上限更长时，等待时间跟着放宽。 */
const JOB_TIMEOUT_MARGIN_MS = 5 * 60 * 1000;

function normalizeSellingPoints(value) {
  if (Array.isArray(value)) {
    return value.map((s) => String(s ?? '').trim()).filter(Boolean);
  }
  if (typeof value === 'string') {
    return value.split(/[、，,\n]+/).map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

export function estimateBatchQuota({ itemCount = 0, tier = 'token_plan', productionMode = 'single', autoGenerate = true } = {}) {
  const count = Math.max(0, Number(itemCount) || 0);
  const weight = TIER_CREDIT_WEIGHT[tier] ?? 1;
  const shotFactor = productionMode === 'multi_shot' && tier !== 'real_cut' ? 3 : 1;
  const estimatedCredits = autoGenerate ? count * weight * shotFactor : 0;
  const estimatedSeconds = autoGenerate ? count * (tier === 'real_cut' ? 12 : 45 * shotFactor) : count * 2;
  return {
    itemCount: count,
    tier,
    productionMode,
    autoGenerate: Boolean(autoGenerate),
    estimatedCredits,
    estimatedSeconds,
  };
}

function summarizeBatchStatus(items) {
  const total = items.length;
  const completed = items.filter((i) => i.status === 'completed').length;
  const failed = items.filter((i) => i.status === 'failed').length;
  const active = items.filter((i) => i.status === 'pending' || i.status === 'creating' || i.status === 'running').length;
  if (active > 0) return 'running';
  if (total === 0) return 'completed';
  if (failed === 0) return 'completed';
  if (completed > 0) return 'partial_failed';
  return 'failed';
}

export function createBatchManager({ store, pipeline, emit }) {
  let disposed = false;
  const activeTimers = new Set();
  const activeWaiters = new Set();
  const activeItemKeys = new Set();

  function sleepInterruptible(ms) {
    return new Promise((resolve) => {
      if (disposed) return resolve();
      let timer = null;
      const finish = () => {
        if (timer) activeTimers.delete(timer);
        activeWaiters.delete(finish);
        resolve();
      };
      timer = setTimeout(finish, ms);
      timer.unref?.();
      activeTimers.add(timer);
      activeWaiters.add(finish);
    });
  }

  async function waitForJobTerminal(jobId, optionsOrMode = 'single') {
    const options = typeof optionsOrMode === 'function'
      ? { shouldCancel: optionsOrMode }
      : (typeof optionsOrMode === 'string' ? { productionMode: optionsOrMode } : (optionsOrMode || {}));
    const productionMode = options.productionMode === 'multi_shot' ? 'multi_shot' : 'single';
    const defaultTimeoutMs = productionMode === 'multi_shot' ? MULTI_ITEM_TIMEOUT_MS : SINGLE_ITEM_TIMEOUT_MS;
    const customTimeoutMs = Number(options.timeoutMs);
    const hasCustomTimeout = Number.isFinite(customTimeoutMs) && customTimeoutMs > 0;
    const timeoutMs = hasCustomTimeout ? customTimeoutMs : defaultTimeoutMs;
    const customPollMs = Number(options.pollMs);
    const pollMs = Number.isFinite(customPollMs) && customPollMs > 0 ? Math.max(10, customPollMs) : ITEM_POLL_MS;
    const shouldCancel = typeof options.shouldCancel === 'function' ? options.shouldCancel : null;
    const timeoutMessage = String(options.timeoutMessage || '批量子任务等待超时');
    const start = Date.now();
    while (!disposed) {
      if (shouldCancel) {
        const cancelled = await shouldCancel();
        if (cancelled) return { status: 'cancelled', cancelled: true, error: '任务已取消' };
        if (disposed) break;
      }
      const job = await store.getJob(jobId);
      if (!job) return { status: 'failed', error: '找不到生成任务' };
      if (job.status === 'completed' || job.status === 'failed') return job;
      // 8 镜等多镜作业的轮询上限更长（见 getJobPollAgeLimitMs），默认等待时间要跟着放宽，避免作业还在跑就判超时；
      // 调用方显式传入的 timeoutMs 优先，不被覆盖。
      const jobLimitMs = Number(getJobPollAgeLimitMs(job));
      const effectiveTimeoutMs = !hasCustomTimeout && Number.isFinite(jobLimitMs) && jobLimitMs > 0
        ? Math.max(timeoutMs, jobLimitMs + JOB_TIMEOUT_MARGIN_MS)
        : timeoutMs;
      if (Date.now() - start >= effectiveTimeoutMs) {
        return { status: 'failed', timedOut: true, error: timeoutMessage };
      }
      await sleepInterruptible(pollMs);
    }
    return {
      status: 'failed',
      disposed,
      error: disposed ? '服务已关闭' : timeoutMessage,
    };
  }

  async function updateBatchItem(batchId, itemId, patch) {
    const updated = await store.updateBatch(batchId, (cur) => {
      const nextItems = (cur.items || []).map((item) => (
        item.itemId === itemId ? { ...item, ...patch, updatedAt: new Date().toISOString() } : item
      ));
      return {
        ...cur,
        items: nextItems,
        status: summarizeBatchStatus(nextItems),
        completedCount: nextItems.filter((i) => i.status === 'completed').length,
        failedCount: nextItems.filter((i) => i.status === 'failed').length,
      };
    });
    if (updated) emit('batch.updated', { batch: updated });
    return updated;
  }

  async function runSingleItem(batch, item) {
    if (disposed) return;
    const lockKey = `${batch.id}:${item.itemId}`;
    if (activeItemKeys.has(lockKey)) return;
    activeItemKeys.add(lockKey);
    await updateBatchItem(batch.id, item.itemId, { status: 'creating', error: null });
    try {
      let projectId = item.projectId;
      if (!projectId) {
        const created = await pipeline.createProject(item.projectInput);
        projectId = created.id;
        await updateBatchItem(batch.id, item.itemId, { projectId });
      }
      if (batch.ipAvatarAssetId && typeof pipeline.bindIpAvatar === 'function' && !item.ipAvatarBound) {
        await pipeline.bindIpAvatar(projectId, { assetId: batch.ipAvatarAssetId, applyAbRoll: true });
        await updateBatchItem(batch.id, item.itemId, { ipAvatarBound: true });
      }
      if (batch.brandAssetId && typeof pipeline.applyAssetToProject === 'function' && !item.brandAssetApplied) {
        await pipeline.applyAssetToProject(projectId, batch.brandAssetId);
        await updateBatchItem(batch.id, item.itemId, { brandAssetApplied: true });
      }

      if (!batch.autoGenerate) {
        await updateBatchItem(batch.id, item.itemId, { status: 'completed', error: null });
        return;
      }

      await updateBatchItem(batch.id, item.itemId, { status: 'running', error: null });
      const job = await pipeline.startVideoGeneration(projectId, {
        tier: batch.tier,
        productionMode: batch.productionMode,
      });
      await updateBatchItem(batch.id, item.itemId, { jobId: job.id });

      const terminal = await waitForJobTerminal(job.id, { productionMode: batch.productionMode });
      if (disposed) return;
      if (terminal.status === 'completed') {
        const proj = await store.getProject(projectId);
        await updateBatchItem(batch.id, item.itemId, {
          status: 'completed',
          outputVideo: proj?.outputVideo ?? terminal.outputVideo ?? null,
          qcStatus: proj?.qcReport?.status ?? null,
          error: null,
        });
      } else {
        await updateBatchItem(batch.id, item.itemId, {
          status: 'failed',
          error: terminal.error || '子任务生成失败',
        });
      }
    } catch (err) {
      await updateBatchItem(batch.id, item.itemId, {
        status: 'failed',
        error: String(err?.message ?? err),
      });
    } finally {
      activeItemKeys.delete(lockKey);
    }
  }

  function scheduleBatchItems(batchId, targetItemIds = null) {
    void (async () => {
      const batch = await store.getBatch(batchId);
      if (!batch || disposed) return;
      const concurrency = Math.max(1, Math.min(4, Number(batch.concurrency) || 2));
      const queue = (batch.items || []).filter((item) => (
        targetItemIds ? targetItemIds.includes(item.itemId) : item.status === 'pending'
      ));
      let cursor = 0;

      async function worker() {
        while (!disposed) {
          const idx = cursor;
          cursor += 1;
          if (idx >= queue.length) break;
          const latestBatch = await store.getBatch(batchId);
          if (!latestBatch || disposed) break;
          await runSingleItem(latestBatch, queue[idx]);
        }
      }

      const workers = Array.from({ length: Math.min(concurrency, Math.max(1, queue.length)) }, () => worker());
      await Promise.all(workers);
    })().catch(() => {});
  }

  async function createBatch(input = {}) {
    const mode = BATCH_MODES.has(input.mode) ? input.mode : 'single_product_multi_scene';
    const scenes = await pipeline.loadScenes();
    const validSceneIds = new Set(scenes.map((s) => s.id));
    const tier = String(input.tier || 'token_plan').trim();
    const productionMode = input.productionMode === 'multi_shot' ? 'multi_shot' : 'single';
    const concurrency = Math.max(1, Math.min(4, Number(input.concurrency) || 2));
    const autoGenerate = input.autoGenerate !== false;

    const cleanSourceId = String(input.sourceProjectId ?? '').trim();
    const sourceProject = cleanSourceId ? await store.getProject(cleanSourceId) : null;
    if (cleanSourceId && !sourceProject) {
      throw Object.assign(new Error('源项目不存在'), { code: 'NOT_FOUND', status: 404 });
    }
    const baseFields = {
      productName: String(input.productName || '').trim() || String(sourceProject?.productName || '').trim(),
      sellingPoints: (() => {
        const pts = normalizeSellingPoints(input.sellingPoints);
        return pts.length ? pts : (sourceProject?.sellingPoints || []);
      })(),
      targetAudience: String(input.targetAudience ?? sourceProject?.targetAudience ?? '').trim(),
      productMedia: Array.isArray(input.productMedia) && input.productMedia.length
        ? input.productMedia
        : (sourceProject?.productMedia || []),
      realClips: Array.isArray(input.realClips) && input.realClips.length
        ? input.realClips
        : (sourceProject?.realClips || []),
      ratio: input.ratio || sourceProject?.ratio || '9:16',
      targetPlatform: input.targetPlatform || sourceProject?.targetPlatform || 'douyin',
      voiceId: input.voiceId || sourceProject?.voiceId || 'male-qn-qingse',
      voiceEmotion: input.voiceEmotion || sourceProject?.voiceEmotion || 'happy',
      postProduction: input.postProduction || sourceProject?.postProduction || undefined,
      tier,
      productionMode,
    };

    const items = [];
    if (mode === 'single_product_multi_scene') {
      const requestedScenes = Array.isArray(input.sceneIds) && input.sceneIds.length
        ? input.sceneIds.filter((sid) => validSceneIds.has(sid))
        : ['apparel', 'ugc', 'drama'].filter((sid) => validSceneIds.has(sid));
      const uniqueScenes = [...new Set(requestedScenes)].slice(0, 8);
      if (!uniqueScenes.length) {
        throw Object.assign(new Error('请至少指定 1 个有效场景 ID（sceneIds）'), { code: 'INVALID_ARGUMENTS', status: 400 });
      }
      for (const sid of uniqueScenes) {
        const scene = scenes.find((s) => s.id === sid);
        items.push({
          itemId: `item_${randomUUID().slice(0, 8)}`,
          label: `${baseFields.productName || '同款商品'} · ${scene?.name || sid}`,
          sceneId: sid,
          productName: baseFields.productName || '精选好物',
          projectId: null,
          jobId: null,
          status: 'pending',
          outputVideo: null,
          qcStatus: null,
          error: null,
          projectInput: {
            ...baseFields,
            sceneId: sid,
          },
        });
      }
    } else {
      const skus = Array.isArray(input.skus) ? input.skus.filter((s) => s && typeof s === 'object').slice(0, 12) : [];
      if (!skus.length) {
        throw Object.assign(new Error('多 SKU 套模板模式需要至少提供 1 条 skus 列表'), { code: 'INVALID_ARGUMENTS', status: 400 });
      }
      const templateSceneId = validSceneIds.has(input.sceneId)
        ? input.sceneId
        : (sourceProject?.sceneId || scenes[0]?.id || 'template');
      for (let i = 0; i < skus.length; i += 1) {
        const sku = skus[i];
        const skuName = String(sku.productName || `SKU ${i + 1}`).trim();
        const itemSceneId = sku.sceneId && validSceneIds.has(sku.sceneId) ? sku.sceneId : templateSceneId;
        items.push({
          itemId: `item_${randomUUID().slice(0, 8)}`,
          label: skuName,
          sceneId: itemSceneId,
          productName: skuName,
          projectId: null,
          jobId: null,
          status: 'pending',
          outputVideo: null,
          qcStatus: null,
          error: null,
          projectInput: {
            ...baseFields,
            sceneId: itemSceneId,
            presetId: input.presetId || sourceProject?.presetId || undefined,
            productName: skuName,
            sellingPoints: (() => {
              const pts = normalizeSellingPoints(sku.sellingPoints);
              return pts.length ? pts : baseFields.sellingPoints;
            })(),
            targetAudience: String(sku.targetAudience || baseFields.targetAudience || '').trim(),
            productMedia: Array.isArray(sku.productMedia) && sku.productMedia.length ? sku.productMedia : baseFields.productMedia,
            realClips: Array.isArray(sku.realClips) && sku.realClips.length ? sku.realClips : baseFields.realClips,
          },
        });
      }
    }

    const batchId = `batch_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    const estimate = estimateBatchQuota({
      itemCount: items.length,
      tier,
      productionMode,
      autoGenerate,
    });
    const title = String(input.title || '').trim()
      || (mode === 'single_product_multi_scene'
        ? `${baseFields.productName || '单品'} · ${items.length} 场景矩阵`
        : `多 SKU 批量矩阵（${items.length} 款）`);

    const ipAvatarAssetId = String(input.ipAvatarAssetId || '').trim() || null;
    const brandAssetId = String(input.brandAssetId || '').trim() || null;
    if (ipAvatarAssetId && typeof store.getAsset === 'function') {
      const ipAsset = await store.getAsset(ipAvatarAssetId);
      const ipPayload = ipAsset?.payload || {};
      const hasIpMedia = Boolean(
        ipPayload.avatarMedia?.id
        || ipPayload.posePack?.talking_head?.id
        || ipPayload.posePack?.holding_product?.id
        || ipPayload.posePack?.side_interact?.id,
      );
      if (!ipAsset || ipAsset.type !== 'model' || ipPayload.isDigitalHuman === false || !hasIpMedia) {
        throw Object.assign(new Error('指定的数字人 IP 资产不存在或缺少数字人定妆照'), {
          code: 'INVALID_ARGUMENTS',
          status: 400,
        });
      }
    }
    if (brandAssetId && typeof store.getAsset === 'function') {
      const brandAsset = await store.getAsset(brandAssetId);
      if (!brandAsset || brandAsset.type !== 'brand') {
        throw Object.assign(new Error('指定的品牌资产不存在或类型不是 brand'), {
          code: 'INVALID_ARGUMENTS',
          status: 400,
        });
      }
    }

    const batch = await store.saveBatch({
      id: batchId,
      title,
      mode,
      sourceProjectId: sourceProject?.id ?? null,
      ipAvatarAssetId,
      brandAssetId,
      tier,
      productionMode,
      concurrency,
      autoGenerate,
      estimate,
      status: 'running',
      totalCount: items.length,
      completedCount: 0,
      failedCount: 0,
      items,
    });
    emit('batch.updated', { batch });
    scheduleBatchItems(batchId);
    return batch;
  }

  async function retryBatch(batchId, { itemId = '' } = {}) {
    const batch = await store.getBatch(batchId);
    if (!batch) throw Object.assign(new Error('批量任务不存在'), { code: 'NOT_FOUND', status: 404 });

    const targets = itemId
      ? (batch.items || []).filter((i) => i.itemId === itemId)
      : (batch.items || []).filter((i) => i.status === 'failed');
    if (!targets.length) {
      throw Object.assign(new Error(itemId ? `子项 ${itemId} 不存在` : '当前批次没有可重试的失败项'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    if (itemId) {
      const active = targets.find((t) => (
        t.status === 'creating' || t.status === 'running' || activeItemKeys.has(`${batchId}:${t.itemId}`)
      ));
      if (active) {
        throw Object.assign(new Error('该子项正在运行中，无法重复重试'), { code: 'CONFLICT', status: 409 });
      }
    }
    const targetIds = targets.map((t) => t.itemId);
    const updated = await store.updateBatch(batchId, (cur) => {
      const nextItems = (cur.items || []).map((item) => (
        targetIds.includes(item.itemId) ? { ...item, status: 'pending', error: null } : item
      ));
      return {
        ...cur,
        status: summarizeBatchStatus(nextItems),
        completedCount: nextItems.filter((i) => i.status === 'completed').length,
        failedCount: nextItems.filter((i) => i.status === 'failed').length,
        items: nextItems,
      };
    });
    emit('batch.updated', { batch: updated });
    scheduleBatchItems(batchId, targetIds);
    return updated;
  }

  /** 服务重启恢复：将重启中断的 running / pending 批量子项标为失败以便一键重试。 */
  async function restore() {
    disposed = false;
    const batches = await store.listBatches();
    const now = new Date().toISOString();
    for (const b of batches) {
      const items = Array.isArray(b.items) ? b.items : [];
      const hasUnfinished = b.status === 'running'
        || items.some((i) => i.status === 'pending' || i.status === 'creating' || i.status === 'running');
      if (!hasUnfinished) continue;
      const updated = await store.updateBatch(b.id, (cur) => {
        const nextItems = (cur.items || []).map((item) => (
          item.status === 'pending' || item.status === 'creating' || item.status === 'running'
            ? { ...item, status: 'failed', error: '服务重启导致批量子任务中断，请点击重试失败项', updatedAt: now }
            : item
        ));
        return {
          ...cur,
          items: nextItems,
          status: summarizeBatchStatus(nextItems),
          completedCount: nextItems.filter((i) => i.status === 'completed').length,
          failedCount: nextItems.filter((i) => i.status === 'failed').length,
        };
      });
      if (updated) emit('batch.updated', { batch: updated });
    }
  }

  function dispose() {
    disposed = true;
    for (const t of activeTimers) clearTimeout(t);
    activeTimers.clear();
    for (const finish of activeWaiters) finish();
    activeWaiters.clear();
  }

  async function importBatchFromCsv(input = {}) {
    const parsed = parseSkuCsvText(input.csvText || '');
    if (!parsed.skus.length) {
      throw Object.assign(new Error(parsed.warnings[0] || '未能解析出有效 SKU 行，请检查 CSV/表格内容'), {
        code: 'INVALID_ARGUMENTS',
        status: 400,
      });
    }
    if (input.previewOnly) {
      return { previewOnly: true, ...parsed };
    }
    const batch = await createBatch({
      ...input,
      mode: 'multi_sku_template',
      skus: parsed.skus,
    });
    return { batch, parsed };
  }

  async function exportBatchBundle(batchId, { mediaStore } = {}) {
    const batch = await store.getBatch(batchId);
    if (!batch) {
      throw Object.assign(new Error('批量任务不存在'), { code: 'NOT_FOUND', status: 404 });
    }
    if (!mediaStore) {
      throw Object.assign(new Error('媒体存储未初始化'), { code: 'INTERNAL_ERROR', status: 500 });
    }
    const built = await buildBatchZipEntries({ batch, store, mediaStore });
    const buffer = createZipBuffer(built.entries);
    return {
      filename: built.filename,
      buffer,
      entryNames: built.entryNames,
      includedCount: built.includedCount,
      batch,
    };
  }

  return {
    createBatch,
    importBatchFromCsv,
    exportBatchBundle,
    retryBatch,
    restore,
    listBatches: () => store.listBatches(),
    getBatch: (id) => store.getBatch(id),
    waitForJobTerminal,
    estimateBatchQuota,
    dispose,
  };
}
