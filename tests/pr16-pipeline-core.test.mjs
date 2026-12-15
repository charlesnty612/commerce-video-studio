import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createMediaStore } from '../miniapp/node/media-store.mjs';
import { createPipeline } from '../miniapp/node/pipeline.mjs';
import { MAX_PROJECT_SHOTS, normalizeShot } from '../miniapp/node/pipeline/helpers.mjs';
import { createStore } from '../miniapp/node/store.mjs';

const PLUGIN_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function createFakeMatrix() {
  let taskSeq = 0;
  return {
    async synthesizeSpeech() {
      return null;
    },
    async generateMusic() {
      return null;
    },
    async submitVideo(input) {
      taskSeq += 1;
      return { taskId: `task_fake_${taskSeq}`, model: input?.model || 'fake-model' };
    },
    async queryVideo() {
      return { state: 'processing' };
    },
    async listTools() {
      return [];
    },
    async generateImage() {
      return null;
    },
    async understandImage() {
      return '';
    },
  };
}

function createFakeUploader() {
  return {
    async available() {
      return false;
    },
    async upload() {
      return { url: '' };
    },
  };
}

function createFakeFfmpeg() {
  return {
    async checkAvailable() {
      return { available: false, reason: 'test' };
    },
    async checkCapabilities() {
      return { xfade: false };
    },
    async probe() {
      return { duration: 0, width: 0, height: 0 };
    },
    dispose() {},
  };
}

async function setupPipeline() {
  const dataDir = await mkdtemp(join(tmpdir(), 'cvs-pr16-pipeline-'));
  const store = createStore(dataDir);
  const mediaStore = createMediaStore(dataDir);
  const matrix = createFakeMatrix();
  const pipeline = createPipeline({
    context: {
      pluginRoot: PLUGIN_ROOT,
      dataDir,
      logger: { warn() {}, error() {} },
    },
    store,
    mediaStore,
    matrix,
    uploader: createFakeUploader(),
    ffmpeg: createFakeFfmpeg(),
  });
  return {
    dataDir,
    store,
    mediaStore,
    matrix,
    pipeline,
    async cleanup() {
      pipeline.dispose();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

function subscribeEvents(pipeline) {
  const events = [];
  const res = {
    write(chunk) {
      const text = String(chunk);
      for (const block of text.split('\n\n')) {
        if (!block.trim()) continue;
        const eventMatch = /^event: (.+)$/m.exec(block);
        const dataMatch = /^data: (.+)$/m.exec(block);
        if (!eventMatch || !dataMatch) continue;
        events.push({ event: eventMatch[1], data: JSON.parse(dataMatch[1]) });
      }
    },
    end() {},
  };
  const unsubscribe = pipeline.subscribeSse(res);
  return { events, unsubscribe };
}

async function waitFor(predicate, { timeoutMs = 4000, intervalMs = 20, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolveSleep) => setTimeout(resolveSleep, intervalMs));
  }
  throw new Error(`timeout waiting for ${label}`);
}

test('H5/H2: 启动生成立即广播 project.updated，并把账本条目 id 写入任务', async () => {
  const ctx = await setupPipeline();
  try {
    const project = await ctx.pipeline.createProject({
      productName: '单镜测试',
      sceneId: 'apparel',
      productionMode: 'single',
    });
    const { events, unsubscribe } = subscribeEvents(ctx.pipeline);
    const cursor = events.length;
    const job = await ctx.pipeline.startVideoGeneration(project.id, {
      tier: 'token_plan',
      productionMode: 'single',
    });
    const emitted = events.slice(cursor);
    const projectEvent = emitted.find(
      (e) => e.event === 'project.updated'
        && e.data?.project?.id === project.id
        && e.data.project.latestJobId === job.id,
    );
    assert.ok(projectEvent, '启动生成后应立即广播携带 latestJobId 的 project.updated');
    assert.ok(emitted.some((e) => e.event === 'job.updated' && e.data?.job?.id === job.id));
    assert.equal(typeof job.ledgerEntryId, 'string');
    assert.ok(job.ledgerEntryId.startsWith('ldg_'));
    const entries = await ctx.pipeline.ledger.listEntries({ projectId: project.id });
    assert.equal(entries.length, 1);
    assert.equal(entries[0].id, job.ledgerEntryId);
    assert.equal(entries[0].estimatedCredits, 1);
    unsubscribe();
    await waitFor(async () => {
      const saved = await ctx.store.getJob(job.id);
      return saved && saved.status === 'polling' ? saved : null;
    }, { label: 'single job polling' });
  } finally {
    await ctx.cleanup();
  }
});

test('H2/C3: 多镜启动分镜数超限或为空时同步抛 400，不记账也不建任务', async () => {
  const ctx = await setupPipeline();
  try {
    const project = await ctx.pipeline.createProject({
      productName: '多镜上限',
      sceneId: 'drama',
      productionMode: 'multi_shot',
    });
    const shots = Array.from({ length: MAX_PROJECT_SHOTS + 2 }, (_, idx) => normalizeShot({
      id: `shot_${idx + 1}`,
      seconds: 2,
      role: `镜头${idx + 1}`,
      visualCn: '画面',
      cameraHint: '稳定推进',
      voiceover: `口播${idx + 1}`,
      onScreenText: '花字',
      clipSource: 'ai',
    }, idx));
    await ctx.store.updateProject(project.id, (cur) => ({ ...cur, shots }));
    await assert.rejects(
      ctx.pipeline.startVideoGeneration(project.id, {
        tier: 'token_plan',
        productionMode: 'multi_shot',
      }),
      (err) => {
        assert.equal(err.code, 'INVALID_ARGUMENTS');
        assert.equal(err.status, 400);
        assert.match(err.message, /超过多镜生成上限 8 镜/);
        return true;
      },
    );
    assert.equal(
      (await ctx.pipeline.ledger.listEntries({ projectId: project.id })).length,
      0,
      '超过分镜上限被拒绝后不应写入账本',
    );
    assert.equal(
      (await ctx.store.listJobs()).filter((j) => j.projectId === project.id).length,
      0,
      '超过分镜上限被拒绝后不应创建 job',
    );
    assert.equal((await ctx.store.getProject(project.id)).latestJobId, null);

    for (const badShots of [[], { broken: true }]) {
      await ctx.store.updateProject(project.id, (cur) => ({ ...cur, shots: badShots }));
      await assert.rejects(
        ctx.pipeline.startVideoGeneration(project.id, {
          tier: 'token_plan',
          productionMode: 'multi_shot',
        }),
        (err) => {
          assert.equal(err.code, 'INVALID_ARGUMENTS');
          assert.equal(err.status, 400);
          return true;
        },
      );
    }
    assert.equal((await ctx.pipeline.ledger.listEntries({ projectId: project.id })).length, 0);
    assert.equal((await ctx.store.listJobs()).filter((j) => j.projectId === project.id).length, 0);

    // 边界值 8 镜仍可正常启动，记账 shotCount 为 8。
    await ctx.store.updateProject(project.id, (cur) => ({ ...cur, shots: shots.slice(0, MAX_PROJECT_SHOTS) }));
    const job = await ctx.pipeline.startVideoGeneration(project.id, {
      tier: 'token_plan',
      productionMode: 'multi_shot',
    });
    assert.equal(typeof job.ledgerEntryId, 'string');
    const entries = await ctx.pipeline.ledger.listEntries({ projectId: project.id });
    assert.equal(entries.length, 1);
    assert.equal(entries[0].id, job.ledgerEntryId);
    assert.equal(entries[0].estimatedCredits, MAX_PROJECT_SHOTS);
    await waitFor(async () => {
      const saved = await ctx.store.getJob(job.id);
      return saved && saved.status === 'polling' ? saved : null;
    }, { label: 'eight-shot job polling' });
  } finally {
    await ctx.cleanup();
  }
});

test('H5-2/L4: bulkDeleteProjects 跳过进行中任务且不再传 minAgeMs: 0', async () => {
  const ctx = await setupPipeline();
  try {
    const draft = await ctx.pipeline.createProject({ productName: '可删草稿', sceneId: 'apparel' });
    const running = await ctx.pipeline.createProject({ productName: '渲染中', sceneId: 'apparel' });
    const polling = await ctx.pipeline.createProject({ productName: '排队中', sceneId: 'apparel' });
    await ctx.store.saveJob({ id: 'job_running_1', projectId: running.id, status: 'running', mode: 'single' });
    await ctx.store.saveJob({ id: 'job_polling_1', projectId: polling.id, status: 'polling', mode: 'single' });

    const freshOrphan = await ctx.mediaStore.saveBuffer(Buffer.from('fresh-orphan'), {
      filename: 'fresh.png',
      kind: 'image',
      projectId: 'orphan:test',
    });
    const pruneCalls = [];
    const originalPrune = ctx.mediaStore.pruneOrphanMedia.bind(ctx.mediaStore);
    ctx.mediaStore.pruneOrphanMedia = async (protectedIds, opts = {}) => {
      pruneCalls.push({ minAgeMs: opts.minAgeMs });
      return originalPrune(protectedIds, opts);
    };

    const result = await ctx.pipeline.bulkDeleteProjects([draft.id, running.id, polling.id, 'proj_already_gone']);
    assert.equal(result.ok, true);
    assert.equal(result.deletedCount, 2);
    assert.ok(result.deletedIds.includes(draft.id));
    assert.ok(result.deletedIds.includes('proj_already_gone'));
    assert.ok(result.skippedIds.includes(running.id));
    assert.ok(result.skippedIds.includes(polling.id));
    assert.ok(!result.deletedIds.includes(running.id));
    assert.ok(!result.deletedIds.includes(polling.id));
    const runningSkip = result.skipped.find((s) => s.id === running.id);
    assert.ok(runningSkip && runningSkip.reason.includes('有进行中的生成任务'));
    assert.equal(result.skippedReasons?.[polling.id], '有进行中的生成任务');
    assert.equal(await ctx.store.getProject(draft.id), null);
    assert.ok(await ctx.store.getProject(running.id));
    assert.ok(await ctx.store.getProject(polling.id));
    assert.equal(pruneCalls.length, 1);
    assert.equal(pruneCalls[0].minAgeMs, 60_000);
    assert.notEqual(pruneCalls[0].minAgeMs, 0);
    assert.ok(await ctx.mediaStore.getMeta(freshOrphan.id), '默认 60 秒保护期应保留刚上传的孤儿文件');
  } finally {
    await ctx.cleanup();
  }
});

test('M5: importAssetsBundle 跳过畸形资产、丢弃缺失媒体引用且不写入坏数据', async () => {
  const ctx = await setupPipeline();
  try {
    const existingMedia = await ctx.mediaStore.saveBuffer(Buffer.from('existing-media'), {
      filename: 'existing.png',
      kind: 'image',
      projectId: 'test:existing',
    });
    const bundle = {
      assets: [
        { type: 'product', name: '畸形商品', payload: { productName: '畸形商品', productMedia: 5 } },
        {
          id: 'asset_import_good',
          type: 'product',
          name: ' 导入好物 ',
          payload: {
            productName: '好物',
            sellingPoints: '卖点A、卖点B',
            productMedia: [{ id: existingMedia.id, filename: 'existing.png' }],
            lockFrame: { id: 'm_missing_lock', filename: 'missing.png' },
          },
        },
        {
          id: 'asset_import_brand',
          type: 'brand',
          name: '导入品牌',
          payload: {
            targetPlatform: 'xiaohongshu',
            postProduction: {
              customBgmMedia: { id: 'm_missing_bgm' },
              watermarkMedia: { id: 'm_missing_wm' },
            },
            hashtags: ['#好物', '#测试'],
          },
        },
        { type: 'model', name: '畸形模型', payload: { avatarMedia: { id: existingMedia.id }, sourcePhotos: 'bad' } },
        { type: 'unknown', name: '未知类型', payload: {} },
      ],
      customTemplates: [{ title: '导入模板', sceneId: 'ugc' }],
    };
    const result = await ctx.pipeline.importAssetsBundle(bundle);
    assert.equal(result.ok, true);
    assert.equal(result.importedAssetCount, 2);
    assert.equal(result.importedTemplateCount, 1);
    assert.equal(result.skippedCount, 3);
    assert.deepEqual(result.skipped.map((s) => s.index), [0, 3, 4]);
    assert.ok(result.skipped.every((s) => typeof s.reason === 'string' && s.reason.length > 0));
    assert.ok(result.skipped[0].reason.includes('productMedia'));
    assert.ok(result.skipped[1].reason.includes('sourcePhotos'));
    assert.equal(result.droppedMediaCount, 3);
    assert.equal(result.droppedMediaRefs, 3);

    const assets = await ctx.store.listAssets();
    assert.equal(assets.length, 2);
    assert.ok(assets.every((a) => !(a.payload && a.payload.productMedia === 5)));
    const productAsset = assets.find((a) => a.id === 'asset_import_good');
    const brandAsset = assets.find((a) => a.id === 'asset_import_brand');
    assert.ok(productAsset && brandAsset);
    assert.equal(productAsset.name, '导入好物');
    assert.equal(productAsset.payload.productName, '好物');
    assert.deepEqual(productAsset.payload.sellingPoints, ['卖点A', '卖点B']);
    assert.equal(productAsset.payload.productMedia.length, 1);
    assert.notEqual(productAsset.payload.productMedia[0].id, existingMedia.id, '正常保存会克隆媒体');
    assert.ok(await ctx.mediaStore.getMeta(productAsset.payload.productMedia[0].id));
    assert.equal(productAsset.payload.lockFrame, null);
    assert.equal(brandAsset.payload.targetPlatform, 'xiaohongshu');
    assert.equal(brandAsset.payload.postProduction.customBgmMedia, null);
    assert.equal(brandAsset.payload.postProduction.watermarkMedia, null);

    const protectedIds = await ctx.pipeline.collectProtectedMediaIds();
    assert.ok(protectedIds.has(productAsset.payload.productMedia[0].id));
    const stats = await ctx.mediaStore.getStorageStats(protectedIds, { minAgeMs: 0 });
    assert.ok(stats.totalFiles >= 2);
    const prune = await ctx.mediaStore.pruneOrphanMedia(protectedIds, { minAgeMs: 0 });
    assert.equal(typeof prune.removedFiles, 'number');

    const project = await ctx.pipeline.createProject({ productName: '删除测试', sceneId: 'apparel' });
    const del = await ctx.pipeline.bulkDeleteProjects([project.id]);
    assert.equal(del.ok, true);
    assert.equal(del.deletedCount, 1);
    assert.ok(del.deletedIds.includes(project.id));
    assert.deepEqual(del.skippedIds, []);
    assert.equal(await ctx.store.getProject(project.id), null);

    const assetDeleted = await ctx.pipeline.deleteAsset('asset_import_good');
    assert.equal(assetDeleted, true);
    assert.equal(await ctx.store.getAsset('asset_import_good'), null);
  } finally {
    await ctx.cleanup();
  }
});

test('C4: importAssetsBundle 缺省 type 按最终类型校验、过滤缺失媒体并保留商品字段', async () => {
  const ctx = await setupPipeline();
  try {
    const existingMedia = await ctx.mediaStore.saveBuffer(Buffer.from('notype-media'), {
      filename: 'notype.png',
      kind: 'image',
      projectId: 'test:notype',
    });
    const bundle = {
      assets: [
        {
          id: 'asset_notype_product',
          name: '无类型商品',
          payload: {
            productName: '无类型好物',
            sellingPoints: '卖点A、卖点B',
            productMedia: [{ id: existingMedia.id, filename: 'notype.png' }],
            lockFrame: { id: 'm_missing_lock' },
          },
        },
        {
          id: 'asset_notype_brand',
          name: '无类型品牌',
          payload: {
            targetPlatform: 'xiaohongshu',
            postProduction: {
              customBgmMedia: { id: 'm_missing_bgm' },
              watermarkMedia: { id: 'm_missing_wm' },
            },
            hashtags: ['#无类型'],
          },
        },
        {
          id: 'asset_notype_bad_post',
          name: '无类型畸形品牌',
          payload: { postProduction: 7 },
        },
        {
          id: 'asset_notype_bad_media',
          name: '无类型畸形商品',
          payload: { productMedia: 5 },
        },
      ],
    };
    const result = await ctx.pipeline.importAssetsBundle(bundle);
    assert.equal(result.ok, true);
    assert.equal(result.importedAssetCount, 2);
    assert.equal(result.skippedCount, 2);
    assert.deepEqual(result.skipped.map((s) => s.index), [2, 3]);
    assert.ok(result.skipped[0].reason.includes('postProduction'));
    assert.ok(result.skipped[1].reason.includes('productMedia'));
    assert.equal(result.droppedMediaRefs, 3);

    const productAsset = await ctx.store.getAsset('asset_notype_product');
    assert.ok(productAsset, '缺省 type 的商品条目应落库');
    assert.equal(productAsset.type, 'product', '缺省 type 且携带商品字段时应推断为 product');
    assert.equal(productAsset.payload.productName, '无类型好物');
    assert.deepEqual(productAsset.payload.sellingPoints, ['卖点A', '卖点B']);
    assert.equal(productAsset.payload.productMedia.length, 1);
    assert.ok(await ctx.mediaStore.getMeta(productAsset.payload.productMedia[0].id));
    assert.equal(productAsset.payload.lockFrame, null);

    const brandAsset = await ctx.store.getAsset('asset_notype_brand');
    assert.ok(brandAsset, '缺省 type 的品牌条目应落库');
    assert.equal(brandAsset.type, 'brand');
    assert.equal(brandAsset.payload.targetPlatform, 'xiaohongshu');
    assert.equal(brandAsset.payload.postProduction.customBgmMedia, null);
    assert.equal(brandAsset.payload.postProduction.watermarkMedia, null);
    assert.deepEqual(brandAsset.payload.hashtags, ['#无类型']);
    assert.equal(await ctx.store.getAsset('asset_notype_bad_post'), null);
    assert.equal(await ctx.store.getAsset('asset_notype_bad_media'), null);
  } finally {
    await ctx.cleanup();
  }
});

test('M5: bulkDeleteProjects 将已删除项目计入 deleted，媒体清理失败单独报告', async () => {
  const ctx = await setupPipeline();
  try {
    const project = await ctx.pipeline.createProject({ productName: '媒体清理失败', sceneId: 'apparel' });
    await ctx.mediaStore.saveBuffer(Buffer.from('project-media'), {
      filename: 'proj.png',
      kind: 'image',
      projectId: project.id,
    });
    ctx.mediaStore.deleteByProject = async () => {
      throw new Error('模拟媒体清理失败');
    };
    const result = await ctx.pipeline.bulkDeleteProjects([project.id, 'proj_never_existed']);
    assert.equal(result.ok, true);
    assert.equal(result.deletedCount, 2);
    assert.ok(result.deletedIds.includes(project.id));
    assert.ok(result.deletedIds.includes('proj_never_existed'));
    assert.ok(!result.skippedIds.includes(project.id));
    assert.deepEqual(result.skippedIds, []);
    assert.equal(await ctx.store.getProject(project.id), null);
    assert.ok(Array.isArray(result.warnings));
    assert.ok(result.warnings.some((w) => String(w).includes('媒体清理失败')));
    assert.equal(result.pruneError, null);

    const project2 = await ctx.pipeline.createProject({ productName: '孤儿清理失败', sceneId: 'apparel' });
    ctx.mediaStore.pruneOrphanMedia = async () => {
      throw new Error('模拟孤儿清理失败');
    };
    const result2 = await ctx.pipeline.bulkDeleteProjects([project2.id]);
    assert.equal(result2.deletedCount, 1);
    assert.ok(result2.deletedIds.includes(project2.id));
    assert.deepEqual(result2.skippedIds, []);
    assert.ok(result2.pruneError && result2.pruneError.includes('模拟孤儿清理失败'));
    assert.ok(result2.warnings.some((w) => String(w).includes('孤儿清理失败')));
  } finally {
    await ctx.cleanup();
  }
});

test('M10: cloneProject 重置 AI 分镜裁剪区间并保留实拍分镜裁剪', async () => {
  const ctx = await setupPipeline();
  try {
    const realMedia = await ctx.mediaStore.saveBuffer(Buffer.from('real-clip'), {
      filename: 'real.mp4',
      kind: 'video',
      projectId: 'test:real',
    });
    const project = await ctx.pipeline.createProject({
      productName: '克隆裁剪',
      sceneId: 'drama',
      productionMode: 'multi_shot',
    });
    await ctx.store.updateProject(project.id, (cur) => ({
      ...cur,
      campaignId: 'camp_keep',
      campaignName: '保留战役',
      shots: [
        normalizeShot({
          id: 'shot_ai_trim',
          seconds: 6,
          role: 'AI 镜',
          voiceover: 'AI 口播',
          clipSource: 'ai',
          clipMedia: { id: 'm_ai_old', url: '/api/media/m_ai_old' },
          clipStatus: 'done',
          trimStart: 1.5,
          trimEnd: 4,
        }, 0),
        normalizeShot({
          id: 'shot_real_trim',
          seconds: 6,
          role: '实拍镜',
          voiceover: '实拍口播',
          clipSource: 'real',
          clipMedia: { id: realMedia.id, url: realMedia.url },
          clipStatus: 'done',
          trimStart: 0.5,
          trimEnd: 3,
        }, 1),
      ],
    }));
    const cloned = await ctx.pipeline.cloneProject(project.id, { title: '克隆副本' });
    assert.equal(cloned.ok, true);
    assert.equal(cloned.project.title, '克隆副本');
    assert.notEqual(cloned.project.id, project.id);
    assert.equal(cloned.project.campaignId, 'camp_keep');
    assert.equal(cloned.project.campaignName, '保留战役');
    const aiShot = cloned.project.shots.find((s) => s.id === 'shot_ai_trim');
    const realShot = cloned.project.shots.find((s) => s.id === 'shot_real_trim');
    assert.ok(aiShot && realShot);
    assert.equal(aiShot.trimStart, 0);
    assert.equal(aiShot.trimEnd, null);
    assert.equal(aiShot.clipMedia, null);
    assert.equal(aiShot.clipStatus, 'idle');
    assert.equal(aiShot.clipSource, 'ai');
    assert.equal(realShot.trimStart, 0.5);
    assert.equal(realShot.trimEnd, 3);
    assert.equal(realShot.clipMedia.id, realMedia.id);
    assert.equal(realShot.clipStatus, 'done');
    assert.equal(realShot.clipSource, 'real');
    const original = await ctx.store.getProject(project.id);
    assert.equal(original.shots.find((s) => s.id === 'shot_ai_trim').trimStart, 1.5);
    assert.equal(original.shots.find((s) => s.id === 'shot_ai_trim').trimEnd, 4);
  } finally {
    await ctx.cleanup();
  }
});

test('D3: 并发 addShot 串行执行，最终分镜数增加 2', async () => {
  const ctx = await setupPipeline();
  try {
    const project = await ctx.pipeline.createProject({
      productName: '并发新增分镜',
      sceneId: 'drama',
      productionMode: 'multi_shot',
    });
    const initialCount = project.shots.length;
    assert.ok(initialCount + 2 <= MAX_PROJECT_SHOTS, `初始分镜数 ${initialCount} 不足以验证并发新增`);
    const [first, second] = await Promise.all([
      ctx.pipeline.addShot(project.id, { role: '并发分镜一', seconds: 2 }),
      ctx.pipeline.addShot(project.id, { role: '并发分镜二', seconds: 2 }),
    ]);
    assert.ok(first && second);
    const saved = await ctx.store.getProject(project.id);
    assert.equal(saved.shots.length, initialCount + 2, '两个并发 addShot 应各自保留新增分镜');
    assert.equal(new Set(saved.shots.map((s) => s.id)).size, initialCount + 2);

    const [updatedA, updatedB] = await Promise.all([
      ctx.pipeline.updateScript(project.id, { productName: '并发商品A' }),
      ctx.pipeline.updateScript(project.id, { targetAudience: '并发人群B' }),
    ]);
    assert.ok(updatedA && updatedB);
    const afterUpdates = await ctx.store.getProject(project.id);
    assert.equal(afterUpdates.productName, '并发商品A');
    assert.equal(afterUpdates.targetAudience, '并发人群B');
    assert.equal(afterUpdates.shots.length, initialCount + 2);
  } finally {
    await ctx.cleanup();
  }
});

test('L3: createProjectWithViralDna 广播携带 viralDnaApplied 的 project.updated', async () => {
  const ctx = await setupPipeline();
  try {
    const winner = await ctx.pipeline.createProject({
      productName: '胶原蛋白面膜',
      sceneId: 'beauty',
      duration: 14,
      postProduction: { subtitleStyle: 'yellow_stroke' },
    });
    await ctx.pipeline.updateProjectMetrics(winner.id, {
      impressions: 12000,
      retention3s: 55,
      ctr: 6.5,
      orders: 22,
      gmv: 2178,
    });
    const { events, unsubscribe } = subscribeEvents(ctx.pipeline);
    const created = await ctx.pipeline.createProjectWithViralDna({
      productName: '补水精华液',
      useViralDna: true,
    });
    assert.ok(created.viralDnaApplied && created.viralDnaApplied.sceneId === 'beauty');
    const projectEvents = events.filter(
      (e) => e.event === 'project.updated' && e.data?.project?.id === created.id,
    );
    const appliedEvent = projectEvents.find((e) => e.data.project.viralDnaApplied);
    assert.ok(appliedEvent, '更新 viralDnaApplied 后应广播 project.updated');
    assert.equal(appliedEvent.data.project.viralDnaApplied.sceneId, 'beauty');
    const persisted = await ctx.store.getProject(created.id);
    assert.ok(persisted.viralDnaApplied);
    unsubscribe();
  } finally {
    await ctx.cleanup();
  }
});

test('P5: updateScript 与 startVideoGeneration 并发时不回退 latestJobId / tier / productionMode / clipMedia', async () => {
  const ctx = await setupPipeline();
  const origUpdate = ctx.store.updateProject.bind(ctx.store);
  try {
    const project = await ctx.pipeline.createProject({
      productName: '并发原名',
      sceneId: 'apparel',
      productionMode: 'single',
    });
    assert.ok(project.shots.length >= 1);

    // 预置一条旧素材，模拟客户端基于旧快照提交分镜编辑。
    await origUpdate(project.id, (cur) => ({
      ...cur,
      shots: (cur.shots || []).map((s, idx) => (
        idx === 0
          ? { ...s, clipMedia: { id: 'clip_stale', url: '/api/media/clip_stale' }, clipSource: 'ai', clipStatus: 'done' }
          : s
      )),
    }));
    const beforePatch = await ctx.store.getProject(project.id);

    let releaseHold;
    let interceptedResolve;
    const holdGate = new Promise((resolve) => { releaseHold = resolve; });
    const intercepted = new Promise((resolve) => { interceptedResolve = resolve; });
    let holdNext = true;
    ctx.store.updateProject = async (id, updater) => {
      if (holdNext && id === project.id) {
        holdNext = false;
        interceptedResolve();
        await holdGate;
      }
      return origUpdate(id, updater);
    };

    const shotsPatch = beforePatch.shots.map((s) => ({ ...s, voiceover: '并发口播修改' }));
    const updatePromise = ctx.pipeline.updateScript(project.id, {
      productName: '并发改名',
      shots: shotsPatch,
    });
    await intercepted;

    await origUpdate(project.id, (cur) => ({
      ...cur,
      shots: (cur.shots || []).map((s, idx) => (
        idx === 0
          ? { ...s, clipMedia: { id: 'clip_concurrent', url: '/api/media/clip_concurrent' }, clipSource: 'ai', clipStatus: 'done' }
          : s
      )),
    }));
    const job = await ctx.pipeline.startVideoGeneration(project.id, {
      tier: 'fast_h3_max',
      productionMode: 'single',
    });
    releaseHold();
    const updated = await updatePromise;

    assert.equal(updated.productName, '并发改名');
    assert.equal(updated.shots[0].voiceover, '并发口播修改');
    assert.equal(updated.shots[0].clipMedia?.id, 'clip_concurrent');
    const saved = await ctx.store.getProject(project.id);
    assert.equal(saved.latestJobId, job.id, 'updateScript 不应回退 latestJobId');
    assert.equal(saved.tier, 'fast_h3_max', 'updateScript 不应回退 tier');
    assert.equal(saved.productionMode, 'single', 'updateScript 不应回退 productionMode');
    assert.equal(saved.productName, '并发改名');
    assert.equal(saved.shots.length, project.shots.length);
    assert.equal(saved.shots[0].clipMedia?.id, 'clip_concurrent', 'updateScript 不应回退并发写入的 clipMedia');
    assert.equal(saved.shots[0].voiceover, '并发口播修改');

    await waitFor(async () => {
      const savedJob = await ctx.store.getJob(job.id);
      return savedJob && savedJob.status === 'polling' ? savedJob : null;
    }, { label: 'single job polling after concurrent updateScript' });
  } finally {
    ctx.store.updateProject = origUpdate;
    await ctx.cleanup();
  }
});

test('P2: attachRealClipToShot 与 addShot 并发时新增分镜不丢失且实拍片段正确挂载', async () => {
  const ctx = await setupPipeline();
  const origGetMeta = ctx.mediaStore.getMeta.bind(ctx.mediaStore);
  try {
    const project = await ctx.pipeline.createProject({
      productName: '挂载并发',
      sceneId: 'drama',
      productionMode: 'multi_shot',
    });
    const initialCount = project.shots.length;
    assert.ok(initialCount >= 1);
    const targetShotId = project.shots[0].id;
    const clip = await ctx.mediaStore.saveBuffer(Buffer.from('video-bytes'), {
      filename: 'clip.mp4',
      kind: 'video',
      projectId: project.id,
    });

    let releaseMeta;
    let reachedResolve;
    const metaGate = new Promise((resolve) => { releaseMeta = resolve; });
    const reached = new Promise((resolve) => { reachedResolve = resolve; });
    let intercepted = false;
    ctx.mediaStore.getMeta = async (id) => {
      if (!intercepted && id === clip.id) {
        intercepted = true;
        reachedResolve();
        await metaGate;
      }
      return origGetMeta(id);
    };

    const attachPromise = ctx.pipeline.attachRealClipToShot(project.id, targetShotId, { mediaId: clip.id });
    await reached;
    const added = await ctx.pipeline.addShot(project.id, { role: '挂载并发新增', seconds: 2 });
    assert.equal(added.shots.length, initialCount + 1);
    releaseMeta();
    const attached = await attachPromise;
    ctx.mediaStore.getMeta = origGetMeta;

    assert.equal(attached.ok, true);
    assert.equal(attached.project.shots.length, initialCount + 1);
    assert.equal(attached.shot.clipMedia?.id, clip.id);
    const saved = await ctx.store.getProject(project.id);
    assert.equal(saved.shots.length, initialCount + 1);
    assert.ok(saved.shots.some((s) => s.role === '挂载并发新增'));
    assert.equal(saved.shots.find((s) => s.id === targetShotId)?.clipMedia?.id, clip.id);
  } finally {
    ctx.mediaStore.getMeta = origGetMeta;
    await ctx.cleanup();
  }
});

test('P2: trimShot 与 addShot 并发时新增分镜不丢失且裁剪生效', async () => {
  const ctx = await setupPipeline();
  const origUpdate = ctx.store.updateProject.bind(ctx.store);
  try {
    const project = await ctx.pipeline.createProject({
      productName: '裁剪并发',
      sceneId: 'drama',
      productionMode: 'multi_shot',
    });
    const initialCount = project.shots.length;
    const targetShotId = project.shots[0].id;

    let releaseHold;
    let interceptedResolve;
    const holdGate = new Promise((resolve) => { releaseHold = resolve; });
    const intercepted = new Promise((resolve) => { interceptedResolve = resolve; });
    let holdNext = true;
    ctx.store.updateProject = async (id, updater) => {
      if (holdNext && id === project.id) {
        holdNext = false;
        interceptedResolve();
        await holdGate;
      }
      return origUpdate(id, updater);
    };

    const trimPromise = ctx.pipeline.trimShot(project.id, targetShotId, { trimStart: 0.5, trimEnd: 2.5 });
    await intercepted;
    const added = await ctx.pipeline.addShot(project.id, { role: '裁剪并发新增', seconds: 2 });
    assert.equal(added.shots.length, initialCount + 1);
    releaseHold();
    const trimmed = await trimPromise;
    ctx.store.updateProject = origUpdate;

    assert.equal(trimmed.shots.length, initialCount + 1);
    const saved = await ctx.store.getProject(project.id);
    assert.equal(saved.shots.length, initialCount + 1);
    assert.ok(saved.shots.some((s) => s.role === '裁剪并发新增'));
    const target = saved.shots.find((s) => s.id === targetShotId);
    assert.equal(target.trimStart, 0.5);
    assert.equal(target.trimEnd, 2.5);
  } finally {
    ctx.store.updateProject = origUpdate;
    await ctx.cleanup();
  }
});

test('P2: reorderShots 与 addShot 并发时不覆盖新增分镜，后续完整列表排序正常', async () => {
  const ctx = await setupPipeline();
  const origUpdate = ctx.store.updateProject.bind(ctx.store);
  try {
    const project = await ctx.pipeline.createProject({
      productName: '排序并发',
      sceneId: 'drama',
      productionMode: 'multi_shot',
    });
    const initialCount = project.shots.length;
    assert.ok(initialCount >= 2);
    const reversedIds = project.shots.map((s) => s.id).reverse();

    let releaseHold;
    let interceptedResolve;
    const holdGate = new Promise((resolve) => { releaseHold = resolve; });
    const intercepted = new Promise((resolve) => { interceptedResolve = resolve; });
    let holdNext = true;
    ctx.store.updateProject = async (id, updater) => {
      if (holdNext && id === project.id) {
        holdNext = false;
        interceptedResolve();
        await holdGate;
      }
      return origUpdate(id, updater);
    };

    const reorderPromise = ctx.pipeline.reorderShots(project.id, reversedIds);
    await intercepted;
    await ctx.pipeline.addShot(project.id, { role: '排序并发新增', seconds: 2 });
    releaseHold();
    const [reorderOutcome] = await Promise.allSettled([reorderPromise]);
    ctx.store.updateProject = origUpdate;

    const saved = await ctx.store.getProject(project.id);
    assert.equal(saved.shots.length, initialCount + 1, '并发新增的分镜不应被旧分镜快照覆盖');
    assert.ok(saved.shots.some((s) => s.role === '排序并发新增'));
    for (const shot of project.shots) {
      assert.ok(saved.shots.some((s) => s.id === shot.id), `原分镜 ${shot.id} 不应丢失`);
    }
    if (reorderOutcome.status === 'fulfilled') {
      assert.equal(reorderOutcome.value.shots.length, initialCount + 1);
    } else {
      assert.equal(reorderOutcome.reason.status, 400);
    }

    const currentIds = saved.shots.map((s) => s.id).reverse();
    const reordered = await ctx.pipeline.reorderShots(project.id, currentIds);
    assert.deepEqual(reordered.shots.map((s) => s.id), currentIds);
  } finally {
    ctx.store.updateProject = origUpdate;
    await ctx.cleanup();
  }
});

test('P4: importAssetsBundle 对 model 在别名归一化前过滤缺失媒体、回退 lockFrame 并按媒体 id 去重计数', async () => {
  const ctx = await setupPipeline();
  try {
    const existing = await ctx.mediaStore.saveBuffer(Buffer.from('model-image'), {
      filename: 'model.png',
      kind: 'image',
      projectId: 'test:model',
    });
    const bundle = {
      assets: [
        {
          id: 'asset_model_missing_lock',
          type: 'model',
          name: '缺 lockFrame 模型',
          payload: {
            avatarMedia: { id: existing.id, filename: 'model.png' },
            lockFrame: { id: 'm_missing_lock' },
          },
        },
        {
          id: 'asset_model_missing_avatar',
          type: 'model',
          name: '缺 avatar 回退 lockFrame 模型',
          payload: {
            avatarMedia: { id: 'm_missing_avatar' },
            lockFrame: { id: existing.id, filename: 'model.png' },
          },
        },
        {
          id: 'asset_model_alias_dedupe',
          type: 'model',
          name: '同一缺失媒体多别名模型',
          payload: {
            avatarMedia: { id: 'm_same_missing' },
            lockFrame: { id: 'm_same_missing' },
            posePack: { talking_head: { id: 'm_same_missing' } },
          },
        },
        {
          id: 'asset_model_missing_pose',
          type: 'model',
          name: '缺 posePack 媒体模型',
          payload: {
            posePack: { talking_head: { id: 'm_missing_pose' } },
          },
        },
      ],
    };
    const result = await ctx.pipeline.importAssetsBundle(bundle);
    assert.equal(result.ok, true);
    assert.equal(result.importedAssetCount, 4);
    assert.equal(result.skippedCount, 0);
    assert.equal(result.droppedMediaRefs, 4, '缺失媒体按媒体 id 去重后每个 model 各计 1');
    assert.equal(result.droppedMediaCount, 4);

    const missingLock = await ctx.store.getAsset('asset_model_missing_lock');
    assert.ok(missingLock);
    assert.ok(missingLock.payload.avatarMedia?.id);
    assert.equal(missingLock.payload.lockFrame?.id, missingLock.payload.avatarMedia.id);
    assert.equal(missingLock.payload.posePack?.talking_head?.id, missingLock.payload.avatarMedia.id);
    assert.equal(missingLock.payload.isDigitalHuman, true);
    assert.ok(await ctx.mediaStore.getMeta(missingLock.payload.avatarMedia.id));

    const fallbackLock = await ctx.store.getAsset('asset_model_missing_avatar');
    assert.ok(fallbackLock);
    assert.ok(fallbackLock.payload.avatarMedia?.id, 'avatarMedia 缺失时应回退使用仍存在的 lockFrame');
    assert.equal(fallbackLock.payload.lockFrame?.id, fallbackLock.payload.avatarMedia.id);
    assert.equal(fallbackLock.payload.posePack?.talking_head?.id, fallbackLock.payload.avatarMedia.id);
    assert.equal(fallbackLock.payload.isDigitalHuman, true);
    assert.ok(await ctx.mediaStore.getMeta(fallbackLock.payload.avatarMedia.id));

    const deduped = await ctx.store.getAsset('asset_model_alias_dedupe');
    assert.ok(deduped);
    assert.equal(deduped.payload.avatarMedia, null);
    assert.equal(deduped.payload.lockFrame, null);
    assert.deepEqual(deduped.payload.posePack, {});
    assert.equal(deduped.payload.isDigitalHuman, false, '过滤后无媒体时应重算 isDigitalHuman 为 false');

    const missingPose = await ctx.store.getAsset('asset_model_missing_pose');
    assert.ok(missingPose);
    assert.deepEqual(missingPose.payload.posePack, {});
    assert.equal(missingPose.payload.avatarMedia, null);
    assert.equal(missingPose.payload.lockFrame, null);
    assert.equal(missingPose.payload.isDigitalHuman, false);
  } finally {
    await ctx.cleanup();
  }
});

test('P2: updateScript 旧快照分镜列表不覆盖并发 trimShot / reorderShots 结果', async () => {
  const ctx = await setupPipeline();
  const origUpdate = ctx.store.updateProject.bind(ctx.store);
  try {
    const project = await ctx.pipeline.createProject({
      productName: '并发裁剪排序',
      sceneId: 'drama',
      productionMode: 'multi_shot',
    });
    const initialCount = project.shots.length;
    assert.ok(initialCount >= 3);
    const staleShots = project.shots.map((s) => ({ ...s, trimStart: 0, trimEnd: null }));
    const targetId = project.shots[0].id;
    const reversedIds = project.shots.map((s) => s.id).reverse();

    let releaseHold;
    let interceptedResolve;
    const holdGate = new Promise((resolve) => { releaseHold = resolve; });
    const intercepted = new Promise((resolve) => { interceptedResolve = resolve; });
    let holdNext = true;
    ctx.store.updateProject = async (id, updater) => {
      if (holdNext && id === project.id) {
        holdNext = false;
        interceptedResolve();
        await holdGate;
      }
      return origUpdate(id, updater);
    };

    const updatePromise = ctx.pipeline.updateScript(project.id, {
      shots: staleShots.map((s) => ({ ...s, voiceover: `${s.voiceover}-旧编辑` })),
    });
    await intercepted;
    await ctx.pipeline.trimShot(project.id, targetId, { trimStart: 1, trimEnd: 2.5 });
    await ctx.pipeline.reorderShots(project.id, reversedIds);
    releaseHold();
    const updated = await updatePromise;
    ctx.store.updateProject = origUpdate;

    const saved = await ctx.store.getProject(project.id);
    assert.deepEqual(saved.shots.map((s) => s.id), reversedIds, '并发排序结果不应被旧列表覆盖');
    assert.deepEqual(saved.shots.map((s) => s.order), reversedIds.map((_, idx) => idx + 1));
    const target = saved.shots.find((s) => s.id === targetId);
    assert.equal(target.trimStart, 1, '并发裁剪入点不应被旧列表覆盖');
    assert.equal(target.trimEnd, 2.5, '并发裁剪出点不应被旧列表覆盖');
    assert.equal(target.voiceover, `${project.shots[0].voiceover}-旧编辑`);
    assert.equal(updated.shots.length, initialCount);
  } finally {
    ctx.store.updateProject = origUpdate;
    await ctx.cleanup();
  }
});

test('P2: cloneWinnerProject 整体替换源项目爆款分镜（不是 createProject 默认脚本）', async () => {
  const ctx = await setupPipeline();
  try {
    const source = await ctx.pipeline.createProject({
      productName: '爆款复刻源',
      sceneId: 'talking_head',
      productionMode: 'multi_shot',
    });
    assert.ok(source.shots.length >= 2, '源项目应有多个分镜');
    const customShots = source.shots.map((s, idx) => ({
      ...s,
      id: `src_shot_${idx + 1}`,
      role: `源镜角色${idx + 1}`,
      visualCn: `源镜画面${idx + 1}`,
      cameraHint: `源镜运镜${idx + 1}`,
      voiceover: `源镜口播${idx + 1}`,
      onScreenText: `源镜花字${idx + 1}`,
    }));
    await ctx.store.updateProject(source.id, (cur) => ({
      ...cur,
      hooks: ['源项目开场钩子', '源项目备选钩子'],
      selectedHookIndex: 0,
      shots: customShots,
    }));

    const cloned = await ctx.pipeline.cloneWinnerProject(source.id, {});
    assert.equal(cloned.ok, true);
    assert.notEqual(cloned.project.id, source.id);
    assert.equal(cloned.project.clonedFromProjectId, source.id);
    assert.equal(cloned.project.shots.length, customShots.length, '克隆分镜数应与源项目一致');
    assert.equal(cloned.project.shots[0].id, 'src_shot_1');
    assert.equal(cloned.project.shots[0].voiceover, '源项目开场钩子', '首镜口播应使用源项目胜出钩子');
    for (let idx = 1; idx < customShots.length; idx += 1) {
      assert.equal(cloned.project.shots[idx].voiceover, customShots[idx].voiceover, `第 ${idx + 1} 镜口播应与源项目一致`);
      assert.equal(cloned.project.shots[idx].role, customShots[idx].role);
      assert.equal(cloned.project.shots[idx].visualCn, customShots[idx].visualCn);
      assert.equal(cloned.project.shots[idx].cameraHint, customShots[idx].cameraHint);
      assert.equal(cloned.project.shots[idx].onScreenText, customShots[idx].onScreenText);
    }
    assert.equal(cloned.project.hooks[0], '源项目开场钩子');
  } finally {
    await ctx.cleanup();
  }
});
