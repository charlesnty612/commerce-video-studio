import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { runAutopilotCampaign } from '../miniapp/node/autopilot.mjs';
import {
  checkComplianceText,
  loadComplianceRules,
  normalizeComplianceConfig,
  normalizePlatform,
} from '../miniapp/node/compliance.mjs';
import { createMediaStore } from '../miniapp/node/media-store.mjs';
import { createAssetHandlers, normalizeImportedAsset } from '../miniapp/node/pipeline/assets.mjs';
import { MAX_PROJECT_SHOTS, buildCombinedScriptText } from '../miniapp/node/pipeline/helpers.mjs';
import { createScriptHandlers } from '../miniapp/node/pipeline/scripts.mjs';
import { createStore } from '../miniapp/node/store.mjs';
import { buildViralDnaPromptLines } from '../miniapp/node/viral-dna.mjs';

const PLUGIN_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

async function loadRealScenes() {
  const raw = await readFile(join(PLUGIN_ROOT, 'miniapp', 'templates', 'scenes.json'), 'utf8');
  return JSON.parse(raw);
}

function makeProject(overrides = {}) {
  return {
    id: 'proj_test_1',
    title: '测试项目',
    mode: 'product',
    sceneId: 'talking_head',
    productName: '冰丝防晒衣',
    sellingPoints: ['UPF50+', '冰感透气'],
    targetAudience: '通勤女生',
    duration: 10,
    ratio: '9:16',
    targetPlatform: 'douyin',
    complianceConfig: {},
    style: '真实种草',
    tier: 'token_plan',
    includeBgm: true,
    postProduction: {},
    shots: [{
      id: 'shot_1',
      order: 1,
      role: '开场钩子',
      seconds: 4,
      visualCn: '展示商品',
      cameraHint: '中近景推进',
      voiceover: '夏天出门怕晒黑？',
      onScreenText: '防晒必备',
    }],
    hooks: ['夏天出门怕晒黑？'],
    selectedHookIndex: 0,
    publishCopy: { title: '标题', hashtags: ['#好物'], cta: '点击左下角' },
    pacing: { totalSeconds: 4, totalChars: 0, overflowCount: 0, status: 'ok' },
    ...overrides,
  };
}

/** 恒返回 passed:true 的旧 evaluateCompliance stub：用于验证写入口已不再依赖旧快照合规结果。 */
async function alwaysPassCompliance() {
  return { passed: true, highCount: 0, mediumCount: 0, score: 100, hits: [] };
}

/** 按真实合规规则计算项目应有的 compliance（与 scripts.mjs 的 withCompliance 同源）。 */
function expectedCompliance(project, rules) {
  return checkComplianceText(buildCombinedScriptText(project), rules, {
    platform: normalizePlatform(project.targetPlatform || 'douyin'),
    ...normalizeComplianceConfig(project.complianceConfig),
  });
}

/** 挂起 harness 的下一次 updateProject（在真实 updater 之前），用于模拟写队列等待期间的并发写入。 */
function gateNextUpdateProject(harness) {
  const orig = harness.store.updateProject;
  let release;
  let enteredResolve;
  const gate = new Promise((resolve) => { release = resolve; });
  const entered = new Promise((resolve) => { enteredResolve = resolve; });
  let first = true;
  harness.store.updateProject = async (id, updater) => {
    if (first) {
      first = false;
      enteredResolve();
      await gate;
    }
    return orig(id, updater);
  };
  return {
    entered,
    release,
    restore() { harness.store.updateProject = orig; },
  };
}

function makeShots(count, mutate = () => ({})) {
  return Array.from({ length: count }, (_, idx) => ({
    id: `shot_${idx + 1}`,
    order: idx + 1,
    role: `分镜${idx + 1}`,
    seconds: 3,
    visualCn: `画面${idx + 1}`,
    cameraHint: '中近景推进',
    voiceover: `口播${idx + 1}`,
    onScreenText: `花字${idx + 1}`,
    ...mutate(idx),
  }));
}

function createScriptHarness({
  project,
  agentResponse = null,
  evaluateCompliance,
  mediaStore = {},
  matrix = {},
  uploader = {},
  ffmpeg = {},
} = {}) {
  const saved = [];
  let lastPrompt = '';
  let current = project;
  const store = {
    async getProject(id) {
      return id === project.id ? current : null;
    },
    async saveProject(next) {
      saved.push(next);
      if (next.id === project.id) current = next;
      return next;
    },
    async updateProject(id, updater) {
      if (id !== project.id) return null;
      const next = { ...updater(current), id, updatedAt: new Date().toISOString() };
      current = next;
      saved.push(next);
      return next;
    },
    async listCustomTemplates() {
      return [];
    },
  };
  const handlers = createScriptHandlers({
    context: { pluginRoot: PLUGIN_ROOT },
    store,
    mediaStore,
    matrix,
    uploader,
    ffmpeg,
    loadScenes: loadRealScenes,
    loadPresets: async () => [],
    evaluateCompliance: evaluateCompliance ?? (async () => ({
      passed: true, highCount: 0, mediumCount: 0, score: 100, hits: [],
    })),
    runAgentJson: async (prompt) => {
      lastPrompt = prompt;
      return typeof agentResponse === 'function' ? agentResponse(prompt) : agentResponse;
    },
    emit: () => {},
  });
  return { handlers, saved, store, getCurrent: () => current, getLastPrompt: () => lastPrompt };
}

test('H2: addShot 上限来自 MAX_PROJECT_SHOTS 常量', async () => {
  assert.equal(MAX_PROJECT_SHOTS, 8);
  const baseShots = Array.from({ length: MAX_PROJECT_SHOTS - 1 }, (_, idx) => ({
    id: `shot_${idx + 1}`,
    order: idx + 1,
    role: `分镜${idx + 1}`,
    seconds: 3,
    visualCn: '画面',
    cameraHint: '运镜',
    voiceover: '口播',
    onScreenText: '花字',
  }));
  const fullShots = Array.from({ length: MAX_PROJECT_SHOTS }, (_, idx) => ({
    ...baseShots[0],
    id: `shot_${idx + 1}`,
    order: idx + 1,
  }));

  const full = createScriptHarness({ project: makeProject({ id: 'proj_full', shots: fullShots }) });
  await assert.rejects(
    full.handlers.addShot('proj_full', { role: '溢出分镜' }),
    (err) => {
      assert.equal(err.status, 400);
      assert.equal(err.code, 'INVALID_ARGUMENTS');
      assert.equal(err.message, '单个项目最多支持 8 个分镜');
      return true;
    },
  );
  assert.equal(full.saved.length, 0);

  const almost = createScriptHarness({ project: makeProject({ id: 'proj_almost', shots: baseShots }) });
  const updated = await almost.handlers.addShot('proj_almost', { role: '新增分镜', seconds: 5, voiceover: '再看下细节' });
  assert.equal(updated.shots.length, MAX_PROJECT_SHOTS);
  assert.equal(almost.saved.length, 1);
});

test('M5: 畸形字段下 collectProtectedMediaIds / storage / 资产删除均正常', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cvs-pr16-assets-'));
  try {
    const store = createStore(dataDir);
    const mediaStore = createMediaStore(dataDir);
    const handlers = createAssetHandlers({
      store,
      mediaStore,
      loadScenes: async () => [],
      updateScript: async () => {},
      emit: () => {},
    });

    await store.saveAsset({
      id: 'asset_malformed',
      type: 'product',
      name: '畸形资产',
      payload: { productName: 'x', productMedia: 5, sellingPoints: 8, lockFrame: 'bad', postProduction: 7 },
    });
    await store.saveProject({
      id: 'proj_malformed',
      title: '畸形项目',
      productMedia: 5,
      realClips: 'bad',
      shots: { broken: true },
      abVariants: 12,
      ratioExports: false,
      localizedExports: 'bad',
      carouselCards: 7,
      ipAvatar: 5,
      postProduction: 'bad',
      lockFrame: 3,
      endLockFrame: [],
      referenceVideo: {},
      latestJobId: null,
    });
    await store.saveBatch({
      id: 'batch_malformed',
      name: '畸形批次',
      items: [
        { itemId: 'i1', projectInput: { productMedia: 5, realClips: 'bad', postProduction: 9, ipAvatar: 3 } },
        5,
      ],
    });
    await store.saveJob({
      id: 'job_malformed',
      projectId: 'proj_malformed',
      status: 'running',
      shotTasks: 5,
      outputVideo: 3,
      outputThumbnail: 'x',
    });

    const goodMedia = await mediaStore.saveBuffer(Buffer.from('good-image'), {
      filename: 'good.png',
      kind: 'image',
      projectId: 'asset:asset_good',
    });
    await store.saveAsset({
      id: 'asset_good',
      type: 'product',
      name: '正常资产',
      payload: { productName: '防晒衣', productMedia: [{ id: goodMedia.id, filename: goodMedia.filename }] },
    });
    const orphanMedia = await mediaStore.saveBuffer(Buffer.from('orphan-image'), {
      filename: 'orphan.png',
      kind: 'image',
      projectId: 'asset:asset_orphan',
    });

    const protectedIds = await handlers.collectProtectedMediaIds();
    assert.ok(protectedIds.has(goodMedia.id));

    const stats = await mediaStore.getStorageStats(protectedIds, { minAgeMs: 0 });
    assert.ok(stats.totalFiles >= 2);
    const pruneResult = await mediaStore.pruneOrphanMedia(protectedIds, { minAgeMs: 0 });
    assert.ok(pruneResult.removedFiles >= 1);
    assert.equal(await mediaStore.getMeta(orphanMedia.id), null);
    assert.ok(await mediaStore.getMeta(goodMedia.id));

    const deleted = await handlers.deleteAsset('asset_good');
    assert.equal(deleted, true);
    assert.equal(await store.getAsset('asset_good'), null);
    assert.equal(await mediaStore.getMeta(goodMedia.id), null);
    assert.ok(await store.getAsset('asset_malformed'), '其他资产不应受畸形资产影响');

    const afterProtected = await handlers.collectProtectedMediaIds();
    const afterStats = await mediaStore.getStorageStats(afterProtected, { minAgeMs: 0 });
    assert.ok(afterStats.totalFiles >= 0);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('M5: deleteAsset 被引用或引用收集失败时不删除资产记录', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cvs-pr16-delete-'));
  try {
    const store = createStore(dataDir);
    const mediaStore = createMediaStore(dataDir);
    const handlers = createAssetHandlers({
      store,
      mediaStore,
      loadScenes: async () => [],
      updateScript: async () => {},
      emit: () => {},
    });

    await store.saveAsset({
      id: 'asset_ref_model',
      type: 'model',
      name: '引用中模型',
      payload: { avatarMedia: { id: 'm_avatar_1' } },
    });
    await store.saveProject({
      id: 'proj_ref_model',
      title: '引用模型的项目',
      ipAvatar: { assetId: 'asset_ref_model', avatarMedia: { id: 'm_avatar_1' } },
      productMedia: [],
      shots: [],
    });
    await assert.rejects(
      handlers.deleteAsset('asset_ref_model'),
      (err) => {
        assert.equal(err.status, 409);
        assert.equal(err.code, 'CONFLICT');
        assert.match(err.message, /引用/);
        return true;
      },
    );
    assert.ok(await store.getAsset('asset_ref_model'), '被项目引用的资产记录不应被删除');

    await store.saveAsset({
      id: 'asset_ref_brand',
      type: 'brand',
      name: '引用中品牌',
      payload: {},
    });
    await store.saveBatch({
      id: 'batch_ref_brand',
      name: '引用品牌批次',
      brandAssetId: 'asset_ref_brand',
      items: [],
    });
    await assert.rejects(
      handlers.deleteAsset('asset_ref_brand'),
      (err) => {
        assert.equal(err.status, 409);
        return true;
      },
    );
    assert.ok(await store.getAsset('asset_ref_brand'), '被批量任务引用的资产记录不应被删除');

    let deleted = false;
    let mediaDeleted = false;
    const failingHandlers = createAssetHandlers({
      store: {
        async getAsset(id) {
          return { id, type: 'brand', name: 'x', payload: {} };
        },
        async listProjects() {
          throw new Error('模拟引用收集失败');
        },
        async listAssets() {
          return [];
        },
        async deleteAsset() {
          deleted = true;
          return true;
        },
      },
      mediaStore: {
        async deleteByProject() {
          mediaDeleted = true;
          return 0;
        },
      },
      loadScenes: async () => [],
      updateScript: async () => {},
      emit: () => {},
    });
    await assert.rejects(
      failingHandlers.deleteAsset('asset_fail'),
      (err) => {
        assert.equal(err.status, 500);
        assert.match(err.message, /已取消删除/);
        return true;
      },
    );
    assert.equal(deleted, false, '收集失败时不应调用 store.deleteAsset');
    assert.equal(mediaDeleted, false, '收集失败时不应清理媒体');
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('C5: updateScript 拒绝超过 MAX_PROJECT_SHOTS 的分镜数组，且只按 id 编辑已有分镜', async () => {
  const base = makeProject({
    id: 'proj_limit',
    shots: [{ ...makeProject().shots[0], id: 'shot_1', voiceover: '旧口播' }],
  });
  const tooMany = Array.from({ length: MAX_PROJECT_SHOTS + 1 }, (_, idx) => ({
    id: `shot_${idx + 1}`,
    seconds: 3,
    role: `分镜${idx + 1}`,
    visualCn: '画面',
    cameraHint: '运镜',
    voiceover: '口播',
    onScreenText: '花字',
  }));
  const { handlers, saved } = createScriptHarness({ project: base });
  await assert.rejects(
    handlers.updateScript('proj_limit', { shots: tooMany }),
    (err) => {
      assert.equal(err.status, 400);
      assert.equal(err.code, 'INVALID_ARGUMENTS');
      assert.equal(err.message, '单个项目最多支持 8 个分镜');
      return true;
    },
  );
  assert.equal(saved.length, 0, '超过上限时不应保存项目');

  // 1 镜项目提交 8 镜列表：只按 id 编辑已有分镜，未知 id 被忽略且不新增分镜。
  const eight = Array.from({ length: MAX_PROJECT_SHOTS }, (_, idx) => ({
    id: idx === 0 ? 'shot_1' : `shot_unknown_${idx + 1}`,
    seconds: 3,
    role: `新分镜${idx + 1}`,
    visualCn: '画面',
    cameraHint: '运镜',
    voiceover: `新口播${idx + 1}`,
    onScreenText: `新花字${idx + 1}`,
  }));
  const updated = await handlers.updateScript('proj_limit', { shots: eight });
  assert.equal(updated.shots.length, 1, '未知 id 不新增分镜');
  assert.equal(updated.shots[0].id, 'shot_1');
  assert.equal(updated.shots[0].voiceover, '新口播1');
  assert.equal(updated.shots[0].role, '新分镜1');
  assert.equal(saved.length, 1);
  assert.equal(saved[0].shots.length, 1, '保存的项目也只剩 1 个已有分镜');
});

test('C6: generateScript 规范化 sellingPoints 为字符串数组后再保存', async () => {
  const project = makeProject({ id: 'proj_gen_points', sellingPoints: ['旧卖点A', '旧卖点B'] });
  const fromString = createScriptHarness({ project, agentResponse: null });
  const savedString = await fromString.handlers.generateScript('proj_gen_points', {
    sellingPoints: '保湿,控油，¥99',
  });
  assert.deepEqual(savedString.sellingPoints, ['保湿', '控油', '¥99']);
  assert.ok(fromString.saved.every((item) => Array.isArray(item.sellingPoints)));
  assert.ok(fromString.getLastPrompt().includes('保湿、控油、¥99'));

  const fromLegacy = createScriptHarness({
    project: makeProject({ id: 'proj_gen_legacy', sellingPoints: '旧A、旧B' }),
    agentResponse: null,
  });
  const savedLegacy = await fromLegacy.handlers.generateScript('proj_gen_legacy', {});
  assert.deepEqual(savedLegacy.sellingPoints, ['旧A', '旧B']);

  const ignoredInvalid = createScriptHarness({
    project: makeProject({ id: 'proj_gen_invalid', sellingPoints: '原A\n原B' }),
    agentResponse: null,
  });
  const savedFallback = await ignoredInvalid.handlers.generateScript('proj_gen_invalid', { sellingPoints: 42 });
  assert.deepEqual(savedFallback.sellingPoints, ['原A', '原B']);
  assert.ok(ignoredInvalid.saved.every((item) => Array.isArray(item.sellingPoints)));

  const emptyPoints = createScriptHarness({
    project: makeProject({ id: 'proj_gen_empty', sellingPoints: { bad: true } }),
    agentResponse: null,
  });
  const savedEmpty = await emptyPoints.handlers.generateScript('proj_gen_empty', { sellingPoints: { bad: 1 } });
  assert.deepEqual(savedEmpty.sellingPoints, []);
  assert.ok(emptyPoints.saved.every((item) => Array.isArray(item.sellingPoints)));
});

test('M5: normalizeImportedAsset 清洗导入资产的畸形字段', () => {
  assert.equal(normalizeImportedAsset(null), null);
  assert.equal(normalizeImportedAsset([]), null);
  assert.equal(normalizeImportedAsset('x'), null);

  const product = normalizeImportedAsset({
    id: '  ',
    type: 'product',
    name: ' 导入防晒衣 ',
    payload: {
      productName: '冰丝防晒衣',
      sellingPoints: 'UPF50+、冰感透气，防晒\n开车不晒',
      productMedia: [{ id: ' m1 ' }, 5, { id: '' }, null],
      lockFrame: 'bad',
      productDna: 'bad',
      customField: 'keep',
    },
  }, { fallbackId: 'asset_import_product' });
  assert.equal(product.id, 'asset_import_product');
  assert.equal(product.name, '导入防晒衣');
  assert.deepEqual(product.payload.sellingPoints, ['UPF50+', '冰感透气', '防晒', '开车不晒']);
  assert.deepEqual(product.payload.productMedia.map((m) => m.id), ['m1']);
  assert.equal(product.payload.lockFrame, null);
  assert.equal(product.payload.productDna, null);
  assert.equal(product.payload.customField, 'keep');

  const model = normalizeImportedAsset({
    type: 'model',
    name: '导入 IP',
    payload: {
      avatarMedia: { id: 'm_avatar' },
      secondaryPoseMedia: 5,
      posePack: { talking_head: { id: 'm_avatar' }, broken: 'x' },
      sourcePhotos: 'oops',
      lockFrame: 7,
    },
  }, { fallbackId: 'asset_import_model' });
  assert.equal(model.payload.avatarMedia.id, 'm_avatar');
  assert.equal(model.payload.posePack.talking_head.id, 'm_avatar');
  assert.equal(model.payload.posePack.broken, undefined);
  assert.deepEqual(model.payload.sourcePhotos, []);

  const brand = normalizeImportedAsset({
    type: 'unknown',
    name: '',
    payload: {
      targetPlatform: 'xiaohongshu',
      postProduction: 7,
      hashtags: [1, ' #x ', ''],
    },
  }, { fallbackId: 'asset_import_brand' });
  assert.equal(brand.type, 'brand');
  assert.equal(brand.name, '导入资产');
  assert.equal(brand.payload.targetPlatform, 'xiaohongshu');
  assert.ok(brand.payload.postProduction && typeof brand.payload.postProduction === 'object');
  assert.deepEqual(brand.payload.hashtags, ['1', '#x']);

  const normalized = normalizeImportedAsset({
    type: 'product',
    name: '规范化商品',
    payload: { productMedia: 5, sellingPoints: 8 },
  }, { fallbackId: 'asset_normalized' });
  assert.deepEqual(normalized.payload.productMedia, []);
  assert.deepEqual(normalized.payload.sellingPoints, []);

  const defaultBrand = normalizeImportedAsset({
    name: '缺省类型品牌',
    payload: { targetPlatform: 'douyin' },
  }, { fallbackId: 'asset_default_brand' });
  assert.equal(defaultBrand.type, 'brand');

  const noTypeProductFields = normalizeImportedAsset({
    name: '缺省类型商品字段',
    payload: { productName: '冰丝防晒衣', productMedia: [{ id: 'm1' }] },
  }, { fallbackId: 'asset_default_product_fields' });
  assert.equal(noTypeProductFields.type, 'brand', 'normalizeImportedAsset 缺省 type 默认回落 brand');
});

test('L3: generateScript 将 viralDnaApplied 的 promptHint 与 hookPatterns 注入提示词', async () => {
  const promptHint = '账号历史高转化配方：优先采用「达人口播」结构（历史均分 88，平均 CTR 6.5%）';
  const hookPatterns = ['别划走！这件防晒衣太凉快了', '开箱看看这个杯子'];
  const project = makeProject({
    id: 'proj_viral',
    viralDnaApplied: {
      sceneId: 'talking_head',
      subtitleStyle: 'yellow_stroke',
      durationSec: 12,
      promptHint,
      hookPatterns,
    },
  });
  const { handlers, getLastPrompt } = createScriptHarness({ project, agentResponse: null });
  await handlers.generateScript('proj_viral');
  const prompt = getLastPrompt();
  assert.ok(prompt.includes(promptHint), '提示词应包含 promptHint');
  assert.ok(prompt.includes(hookPatterns[0]) && prompt.includes(hookPatterns[1]), '提示词应包含 hookPatterns');
  assert.ok(prompt.includes('爆款结构参考'));
  assert.ok(prompt.includes('开场分镜钩子必须采用'));

  const baseline = createScriptHarness({ project: makeProject({ id: 'proj_base' }), agentResponse: null });
  await baseline.handlers.generateScript('proj_base');
  const baselinePrompt = baseline.getLastPrompt();
  assert.ok(!baselinePrompt.includes('爆款结构参考'));
  assert.ok(!baselinePrompt.includes('开场分镜钩子必须'));

  const emptyDna = createScriptHarness({
    project: makeProject({ id: 'proj_empty', viralDnaApplied: {} }),
    agentResponse: null,
  });
  await emptyDna.handlers.generateScript('proj_empty');
  assert.equal(emptyDna.getLastPrompt(), baselinePrompt, 'viralDnaApplied 字段缺失时提示词应保持不变');

  const partialDna = createScriptHarness({
    project: makeProject({ id: 'proj_partial', viralDnaApplied: { promptHint } }),
    agentResponse: null,
  });
  await partialDna.handlers.generateScript('proj_partial');
  const partialPrompt = partialDna.getLastPrompt();
  assert.ok(partialPrompt.includes(promptHint));
  assert.ok(!partialPrompt.includes('开场分镜钩子必须'));

  assert.deepEqual(buildViralDnaPromptLines(null), []);
  assert.deepEqual(buildViralDnaPromptLines({}), []);
  assert.equal(buildViralDnaPromptLines({ promptHint, hookPatterns }).length, 2);
});

test('M6: createProject / updateScript 将 sellingPoints 规范化为字符串数组', async () => {
  const createHarness = createScriptHarness({ project: makeProject({ id: 'proj_unused' }) });
  const created = await createHarness.handlers.createProject({
    sceneId: 'talking_head',
    productName: '冰丝防晒衣',
    sellingPoints: 'UPF50+\n冰感透气、防晒,开车不晒',
  });
  assert.deepEqual(created.sellingPoints, ['UPF50+', '冰感透气', '防晒', '开车不晒']);

  const project = makeProject({ id: 'proj_points', sellingPoints: '旧卖点A、旧卖点B' });
  const { handlers, saved } = createScriptHarness({ project });
  const fromString = await handlers.updateScript('proj_points', {
    sellingPoints: '防晒一、防晒二\n透气三，轻薄四',
  });
  assert.deepEqual(fromString.sellingPoints, ['防晒一', '防晒二', '透气三', '轻薄四']);

  const fromArray = await handlers.updateScript('proj_points', {
    sellingPoints: [' UPF50+ ', 123, null, ''],
  });
  assert.deepEqual(fromArray.sellingPoints, ['UPF50+', '123']);

  // 非法卖点补丁被忽略时保留“当前最新已保存值”，而不是回退到更早的旧快照。
  const ignoredNumber = await handlers.updateScript('proj_points', { sellingPoints: 42 });
  assert.deepEqual(ignoredNumber.sellingPoints, ['UPF50+', '123']);
  assert.ok(Array.isArray(ignoredNumber.sellingPoints));

  const ignoredObject = await handlers.updateScript('proj_points', { sellingPoints: { a: 1 } });
  assert.deepEqual(ignoredObject.sellingPoints, ['UPF50+', '123']);
  assert.ok(saved.every((item) => Array.isArray(item.sellingPoints)));
});

test('L4: Autopilot 超过 4 个场景时返回 400 而不是静默截断', async () => {
  const scenes = Array.from({ length: 5 }, (_, idx) => ({
    id: `scene_${idx + 1}`,
    name: `场景${idx + 1}`,
  }));
  await assert.rejects(
    runAutopilotCampaign({
      pipeline: { loadScenes: async () => scenes },
      store: {},
      input: { productName: '测试商品', sceneIds: scenes.map((s) => s.id) },
    }),
    (err) => {
      assert.equal(err.status, 400);
      assert.equal(err.code, 'INVALID_ARGUMENTS');
      assert.match(err.message, /最多支持 4 个场景/);
      return true;
    },
  );

  let reachedCreate = false;
  await assert.rejects(
    runAutopilotCampaign({
      pipeline: {
        loadScenes: async () => scenes,
        async createProject() {
          reachedCreate = true;
          throw new Error('reached-create');
        },
      },
      store: {},
      input: {
        productName: '测试商品',
        sceneIds: ['scene_1', 'scene_1', 'scene_2', 'scene_3', 'scene_4'],
      },
    }),
    (err) => {
      assert.equal(err.message, 'reached-create');
      return true;
    },
  );
  assert.equal(reachedCreate, true);
});

test('P3: 超限项目可通过 removeShot / updateScript 删减到 8 镜，继续增加仍被 400 拒绝', async () => {
  const tenShots = Array.from({ length: 10 }, (_, idx) => ({
    id: `shot_${idx + 1}`,
    order: idx + 1,
    role: `分镜${idx + 1}`,
    seconds: 3,
    visualCn: '画面',
    cameraHint: '运镜',
    voiceover: `口播${idx + 1}`,
    onScreenText: '花字',
  }));
  const { handlers, saved } = createScriptHarness({
    project: makeProject({ id: 'proj_ten', shots: tenShots }),
  });

  const removed = await handlers.removeShot('proj_ten', 'shot_10');
  assert.equal(removed.shots.length, 9);
  assert.equal(removed.shots.some((s) => s.id === 'shot_10'), false);

  const edited = await handlers.updateScript('proj_ten', {
    shots: removed.shots.map((s, idx) => ({ ...s, voiceover: `改口播${idx}` })),
  });
  assert.equal(edited.shots.length, 9);
  assert.equal(edited.shots[0].voiceover, '改口播0');

  const removedAgain = await handlers.removeShot('proj_ten', 'shot_9');
  assert.equal(removedAgain.shots.length, 8);

  const nineShots = [...removedAgain.shots, { ...removedAgain.shots[0], id: 'shot_extra' }];
  await assert.rejects(
    handlers.updateScript('proj_ten', { shots: nineShots }),
    (err) => {
      assert.equal(err.status, 400);
      assert.equal(err.code, 'INVALID_ARGUMENTS');
      assert.equal(err.message, '单个项目最多支持 8 个分镜');
      return true;
    },
  );
  assert.equal(saved.length, 3);

  const direct = createScriptHarness({
    project: makeProject({ id: 'proj_ten_direct', shots: tenShots }),
  });
  const shorter = await direct.handlers.updateScript('proj_ten_direct', { shots: tenShots.slice(0, 9) });
  assert.equal(shorter.shots.length, 10, '仅传较短的 shots 列表不会删除分镜（仍 10 镜）');

  const reduced = await direct.handlers.updateScript('proj_ten_direct', { deletedShotIds: ['shot_10'] });
  assert.equal(reduced.shots.length, 9, '10 镜项目应允许通过 deletedShotIds 删减到 9 镜');
  assert.equal(reduced.shots.some((s) => s.id === 'shot_10'), false);
  assert.equal('deletedShotIds' in reduced, false, 'deletedShotIds 不应残留在项目对象中');
});

test('P3: analyzeReferenceVideo 对 Agent 返回的 10 镜强制截断为 8 镜并返回 warnings', async () => {
  const refMedia = { id: 'vid_ref', filePath: 'ref.mp4', kind: 'video' };
  const agentShots = Array.from({ length: 10 }, (_, idx) => ({
    role: `参考镜${idx + 1}`,
    seconds: 3,
    visualCn: `参考画面${idx + 1}`,
    cameraHint: '稳定推进',
    voiceover: `参考口播${idx + 1}`,
    onScreenText: `参考花字${idx + 1}`,
  }));
  const makeRefProject = (id) => makeProject({
    id,
    shots: [makeProject().shots[0]],
    referenceVideo: { id: refMedia.id },
  });
  const { handlers, getCurrent } = createScriptHarness({
    project: makeRefProject('proj_ref_trunc'),
    agentResponse: { summary: '参考视频结构总结', hooks: ['钩子一', '钩子二'], shots: agentShots },
    mediaStore: { async getMeta(id) { return id === refMedia.id ? refMedia : null; } },
    ffmpeg: { async checkAvailable() { return { available: false }; } },
    uploader: { async available() { return false; } },
  });

  const result = await handlers.analyzeReferenceVideo('proj_ref_trunc', refMedia.id);
  assert.equal(result.shots.length, MAX_PROJECT_SHOTS);
  assert.equal(result.shots[0].role, '参考镜1');
  assert.equal(result.shots[7].role, '参考镜8');
  assert.ok(Array.isArray(result.warnings));
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /10/);
  assert.match(result.warnings[0], /8/);
  const stored = getCurrent();
  assert.equal(stored.shots.length, MAX_PROJECT_SHOTS);
  assert.equal(stored.referenceBreakdown.summary, '参考视频结构总结');

  const small = createScriptHarness({
    project: makeRefProject('proj_ref_small'),
    agentResponse: { summary: '短参考视频', hooks: ['钩子一', '钩子二'], shots: agentShots.slice(0, 3) },
    mediaStore: { async getMeta(id) { return id === refMedia.id ? refMedia : null; } },
    ffmpeg: { async checkAvailable() { return { available: false }; } },
    uploader: { async available() { return false; } },
  });
  const smallResult = await small.handlers.analyzeReferenceVideo('proj_ref_small', refMedia.id);
  assert.equal(smallResult.shots.length, 3);
  assert.deepEqual(smallResult.warnings, []);
});

test('P1: fixProjectCompliance 与 addShot 并发时新增分镜不丢失且合规按真实规则重算', async () => {
  const rules = await loadComplianceRules(PLUGIN_ROOT);
  const base = makeProject({
    id: 'proj_fix_race',
    sellingPoints: ['全网第一凉感'],
    shots: [
      {
        id: 'shot_1', order: 1, role: '镜一', seconds: 3, visualCn: '画面', cameraHint: '运镜',
        voiceover: '全网第一好物', onScreenText: '最便宜',
      },
      {
        id: 'shot_2', order: 2, role: '镜二', seconds: 3, visualCn: '画面', cameraHint: '运镜',
        voiceover: '透气好用', onScreenText: '实用花字',
      },
    ],
    hooks: ['全网第一钩子'],
    publishCopy: { title: '全网第一标题', hashtags: ['#好物'], cta: '点击左下角' },
  });
  const harness = createScriptHarness({ project: base, evaluateCompliance: alwaysPassCompliance });
  const gate = gateNextUpdateProject(harness);

  const fixPromise = harness.handlers.fixProjectCompliance('proj_fix_race');
  await gate.entered;
  const added = await harness.handlers.addShot('proj_fix_race', {
    role: '并发新增镜',
    seconds: 2,
    voiceover: '并发新增口播',
    onScreenText: '并发花字',
  });
  assert.equal(added.shots.length, 3);
  assert.equal(added.compliance.passed, false, '并发新增时项目仍含违规文案，合规必须为 false');
  assert.deepEqual(added.compliance, expectedCompliance(added, rules));
  gate.release();
  const fixed = await fixPromise;
  gate.restore();

  assert.equal(fixed.shots.length, 3);
  const final = harness.getCurrent();
  assert.equal(final.shots.length, 3);
  assert.ok(final.shots.some((s) => s.role === '并发新增镜'));
  assert.ok(final.shots.some((s) => s.voiceover.includes('并发新增口播')));
  assert.ok(!JSON.stringify(final.shots).includes('全网第一'));
  assert.equal(harness.saved[harness.saved.length - 1].shots.length, 3);
  assert.equal(final.compliance.passed, true, '修复后应按真实规则通过');
  assert.deepEqual(final.compliance, expectedCompliance(final, rules), 'compliance 应与最终文案一致');
});

test('P1/I1: applyCreativePitch 与 updateScript 并发时保留并发字段且 compliance 与真实规则一致', async () => {
  const rules = await loadComplianceRules(PLUGIN_ROOT);
  const harness = createScriptHarness({
    project: makeProject({ id: 'proj_pitch_race', productName: '旧商品名' }),
    evaluateCompliance: alwaysPassCompliance,
  });
  const gate = gateNextUpdateProject(harness);

  const pitchPromise = harness.handlers.applyCreativePitch('proj_pitch_race', { sceneId: 'talking_head' });
  await gate.entered;
  const edited = await harness.handlers.updateScript('proj_pitch_race', {
    productName: '并发商品名',
    targetAudience: '并发人群',
    sellingPoints: ['全网第一神器'],
  });
  assert.equal(edited.productName, '并发商品名');
  assert.equal(edited.compliance.passed, false);
  assert.deepEqual(edited.compliance, expectedCompliance(edited, rules));
  gate.release();
  const pitched = await pitchPromise;
  gate.restore();

  assert.equal(pitched.productName, '并发商品名');
  assert.equal(pitched.targetAudience, '并发人群');
  assert.deepEqual(pitched.sellingPoints, ['全网第一神器'], '剧本生成不应覆盖并发修改的卖点');
  assert.ok(pitched.workflowChoice && pitched.workflowChoice.optionId);
  assert.ok(pitched.shots.length > 0);
  const final = harness.getCurrent();
  assert.equal(final.productName, '并发商品名');
  assert.equal(final.compliance.passed, false, '违规卖点保留时 compliance 不能是 passed=true');
  assert.deepEqual(final.compliance, expectedCompliance(final, rules), 'compliance 应与最终落库文案一致');
});

test('P1/I1: updateScript 并发写入后 compliance 与最终文案一致（不依赖旧快照结果）', async () => {
  const rules = await loadComplianceRules(PLUGIN_ROOT);
  const harness = createScriptHarness({
    project: makeProject({ id: 'proj_update_race' }),
    evaluateCompliance: alwaysPassCompliance,
  });
  const gate = gateNextUpdateProject(harness);

  const pendingB = harness.handlers.updateScript('proj_update_race', { targetAudience: '并发人群B' });
  await gate.entered;
  const writtenA = await harness.handlers.updateScript('proj_update_race', { sellingPoints: ['全网第一凉感'] });
  assert.equal(writtenA.compliance.passed, false);
  assert.deepEqual(writtenA.compliance, expectedCompliance(writtenA, rules));
  gate.release();
  const writtenB = await pendingB;
  gate.restore();

  assert.equal(writtenB.targetAudience, '并发人群B');
  const final = harness.getCurrent();
  assert.deepEqual(final.sellingPoints, ['全网第一凉感']);
  assert.equal(final.targetAudience, '并发人群B');
  assert.equal(final.compliance.passed, false, '违规文案落库后 compliance 必须为 false');
  assert.deepEqual(final.compliance, expectedCompliance(final, rules));
});

test('P1/I1: addShot 并发写入后 compliance 按最终文案重算，违规文本触发 passed=false', async () => {
  const rules = await loadComplianceRules(PLUGIN_ROOT);
  const harness = createScriptHarness({
    project: makeProject({ id: 'proj_add_race', shots: makeShots(2) }),
    evaluateCompliance: alwaysPassCompliance,
  });
  const gate = gateNextUpdateProject(harness);

  const addPromise = harness.handlers.addShot('proj_add_race', {
    role: '并发新增镜',
    seconds: 3,
    voiceover: '并发新增口播',
    onScreenText: '并发花字',
  });
  await gate.entered;
  const concurrent = await harness.handlers.updateScript('proj_add_race', { sellingPoints: ['全网第一神器'] });
  assert.equal(concurrent.compliance.passed, false);
  gate.release();
  const added = await addPromise;
  gate.restore();

  assert.equal(added.shots.length, 3);
  const final = harness.getCurrent();
  assert.equal(final.shots.length, 3);
  assert.deepEqual(final.sellingPoints, ['全网第一神器']);
  assert.equal(final.compliance.passed, false);
  assert.deepEqual(added.compliance, expectedCompliance(added, rules));
  assert.deepEqual(final.compliance, expectedCompliance(final, rules));

  // 非并发：新增分镜本身含违禁口播也按真实规则识别（旧 evaluateCompliance stub 恒 passed=true）
  const direct = createScriptHarness({
    project: makeProject({ id: 'proj_add_viol', shots: makeShots(2) }),
    evaluateCompliance: alwaysPassCompliance,
  });
  const violating = await direct.handlers.addShot('proj_add_viol', {
    role: '违规新增',
    voiceover: '全网最低价，错过等一年',
    onScreenText: '第一品牌',
  });
  assert.equal(violating.compliance.passed, false);
  assert.deepEqual(violating.compliance, expectedCompliance(violating, rules));
});

test('P1/I1: removeShot 并发写入后 compliance 按最终文案重算，违规文本触发 passed=false', async () => {
  const rules = await loadComplianceRules(PLUGIN_ROOT);
  const harness = createScriptHarness({
    project: makeProject({ id: 'proj_remove_race', shots: makeShots(3) }),
    evaluateCompliance: alwaysPassCompliance,
  });
  const gate = gateNextUpdateProject(harness);

  const removePromise = harness.handlers.removeShot('proj_remove_race', 'shot_3');
  await gate.entered;
  const concurrent = await harness.handlers.updateScript('proj_remove_race', { sellingPoints: ['全网第一神器'] });
  assert.equal(concurrent.compliance.passed, false);
  gate.release();
  const removed = await removePromise;
  gate.restore();

  assert.equal(removed.shots.length, 2);
  assert.equal(removed.shots.some((s) => s.id === 'shot_3'), false);
  const final = harness.getCurrent();
  assert.deepEqual(final.sellingPoints, ['全网第一神器']);
  assert.equal(final.compliance.passed, false);
  assert.deepEqual(removed.compliance, expectedCompliance(removed, rules));
  assert.deepEqual(final.compliance, expectedCompliance(final, rules));

  const single = createScriptHarness({
    project: makeProject({ id: 'proj_remove_single', shots: makeShots(1) }),
  });
  await assert.rejects(single.handlers.removeShot('proj_remove_single', 'shot_1'), (err) => {
    assert.equal(err.status, 400);
    assert.equal(err.code, 'INVALID_ARGUMENTS');
    return true;
  });
  assert.equal(single.saved.length, 0);
});

test('P1/I1: analyzeReferenceVideo 并发写入后 compliance 按真实规则重算', async () => {
  const rules = await loadComplianceRules(PLUGIN_ROOT);
  const refMedia = { id: 'vid_ref_race', filePath: 'ref.mp4', kind: 'video' };
  const harness = createScriptHarness({
    project: makeProject({
      id: 'proj_ref_race',
      shots: makeShots(2),
      referenceVideo: { id: refMedia.id },
    }),
    evaluateCompliance: alwaysPassCompliance,
    agentResponse: {
      summary: '参考结构总结',
      hooks: ['钩子一', '钩子二'],
      shots: [
        { role: '参考镜一', seconds: 3, visualCn: '参考画面一', cameraHint: '推进', voiceover: '参考口播一', onScreenText: '参考花字一' },
        { role: '参考镜二', seconds: 3, visualCn: '参考画面二', cameraHint: '推进', voiceover: '参考口播二', onScreenText: '参考花字二' },
      ],
    },
    mediaStore: { async getMeta(id) { return id === refMedia.id ? refMedia : null; } },
    ffmpeg: { async checkAvailable() { return { available: false }; } },
    uploader: { async available() { return false; } },
  });
  const gate = gateNextUpdateProject(harness);

  const refPromise = harness.handlers.analyzeReferenceVideo('proj_ref_race', refMedia.id);
  await gate.entered;
  await harness.handlers.updateScript('proj_ref_race', { sellingPoints: ['全网第一神器'] });
  gate.release();
  const remixed = await refPromise;
  gate.restore();

  assert.equal(remixed.mode, 'remix');
  assert.equal(remixed.shots.length, 2);
  const final = harness.getCurrent();
  assert.deepEqual(final.sellingPoints, ['全网第一神器']);
  assert.equal(final.compliance.passed, false);
  assert.deepEqual(remixed.compliance, expectedCompliance(remixed, rules));
  assert.deepEqual(final.compliance, expectedCompliance(final, rules));
});

test('P2: updateScript({ shots }) 与 addShot 并发时保留新增分镜并按 id 编辑已有分镜', async () => {
  const harness = createScriptHarness({
    project: makeProject({ id: 'proj_p2_add', shots: makeShots(3) }),
  });
  const staleShots = makeShots(3).map((s) => ({ ...s, voiceover: `${s.voiceover}-旧快照编辑` }));
  const gate = gateNextUpdateProject(harness);
  const updatePromise = harness.handlers.updateScript('proj_p2_add', { shots: staleShots });
  await gate.entered;
  const added = await harness.handlers.addShot('proj_p2_add', { role: '并发新增镜', seconds: 2, voiceover: '新增口播' });
  assert.equal(added.shots.length, 4);
  gate.release();
  const updated = await updatePromise;
  gate.restore();

  assert.equal(updated.shots.length, 4, '并发新增的分镜不应被旧列表覆盖');
  const final = harness.getCurrent();
  assert.equal(final.shots.length, 4);
  assert.ok(final.shots.some((s) => s.role === '并发新增镜'));
  assert.equal(final.shots.find((s) => s.id === 'shot_1').voiceover, '口播1-旧快照编辑');
  assert.equal(final.shots.find((s) => s.id === 'shot_2').voiceover, '口播2-旧快照编辑');
  assert.equal(final.shots.find((s) => s.id === 'shot_3').voiceover, '口播3-旧快照编辑');
});

test('P2: updateScript 旧快照列表不会复活并发 removeShot 已删分镜', async () => {
  const harness = createScriptHarness({
    project: makeProject({ id: 'proj_p2_remove', shots: makeShots(3) }),
  });
  const staleShots = makeShots(3).map((s) => ({ ...s, voiceover: `${s.voiceover}-旧编辑` }));
  const gate = gateNextUpdateProject(harness);
  const updatePromise = harness.handlers.updateScript('proj_p2_remove', { shots: staleShots });
  await gate.entered;
  const removed = await harness.handlers.removeShot('proj_p2_remove', 'shot_3');
  assert.equal(removed.shots.length, 2);
  gate.release();
  const updated = await updatePromise;
  gate.restore();

  assert.equal(updated.shots.length, 2, '已删除的 shot_3 不应被旧列表复活');
  const final = harness.getCurrent();
  assert.deepEqual(final.shots.map((s) => s.id), ['shot_1', 'shot_2']);
  assert.equal(final.shots[0].voiceover, '口播1-旧编辑');
  assert.equal(final.shots[1].voiceover, '口播2-旧编辑');
});

test('P2: updateScript 旧列表不覆盖并发裁剪与排序', async () => {
  const harness = createScriptHarness({
    project: makeProject({ id: 'proj_p2_trim', shots: makeShots(3) }),
  });
  const staleShots = makeShots(3).map((s) => ({
    ...s,
    voiceover: `${s.voiceover}-旧编辑`,
    trimStart: 0,
    trimEnd: null,
  }));
  const gate = gateNextUpdateProject(harness);
  const updatePromise = harness.handlers.updateScript('proj_p2_trim', { shots: staleShots });
  await gate.entered;
  // 模拟并发 trimShot + reorderShots：裁剪 shot_1，并把顺序调整为 [shot_3, shot_1, shot_2]
  await harness.store.updateProject('proj_p2_trim', (cur) => {
    const byId = new Map(cur.shots.map((s) => [s.id, s]));
    byId.set('shot_1', { ...byId.get('shot_1'), trimStart: 1.5, trimEnd: 4 });
    const reordered = ['shot_3', 'shot_1', 'shot_2'].map((id, idx) => ({ ...byId.get(id), order: idx + 1 }));
    return { ...cur, shots: reordered };
  });
  gate.release();
  const updated = await updatePromise;
  gate.restore();

  const final = harness.getCurrent();
  assert.deepEqual(final.shots.map((s) => s.id), ['shot_3', 'shot_1', 'shot_2'], '并发排序结果不应被旧列表顺序覆盖');
  assert.deepEqual(final.shots.map((s) => s.order), [1, 2, 3], 'order 应与数组下标保持一致');
  const shot1 = final.shots.find((s) => s.id === 'shot_1');
  assert.equal(shot1.trimStart, 1.5, '并发裁剪入点不应被旧列表覆盖');
  assert.equal(shot1.trimEnd, 4, '并发裁剪出点不应被旧列表覆盖');
  assert.equal(shot1.voiceover, '口播1-旧编辑');
  assert.equal(final.shots.find((s) => s.id === 'shot_2').voiceover, '口播2-旧编辑');
  assert.equal(final.shots.find((s) => s.id === 'shot_3').voiceover, '口播3-旧编辑');
});

test('P2: updateScript 通过 deletedShotIds 删除，未知 id 不新增，无 id 项按位置编辑', async () => {
  const harness = createScriptHarness({
    project: makeProject({ id: 'proj_p2_delete', shots: makeShots(3) }),
  });

  // 仅提交较短 shots 列表不会删除任何分镜
  const shorter = await harness.handlers.updateScript('proj_p2_delete', { shots: makeShots(2) });
  assert.equal(shorter.shots.length, 3, '只传较短 shots 不会删除分镜');

  // 显式 deletedShotIds 生效且不残留在项目对象中
  const deleted = await harness.handlers.updateScript('proj_p2_delete', { deletedShotIds: ['shot_2'] });
  assert.deepEqual(deleted.shots.map((s) => s.id), ['shot_1', 'shot_3']);
  assert.deepEqual(deleted.shots.map((s) => s.order), [1, 2]);
  assert.equal('deletedShotIds' in deleted, false, 'deletedShotIds 不应写入项目对象');
  assert.equal('deletedShotIds' in harness.getCurrent(), false);

  // 编辑 + 删除同时提交；未知 id 被忽略（不新增不复活）
  const mixed = await harness.handlers.updateScript('proj_p2_delete', {
    deletedShotIds: ['shot_3'],
    shots: [
      { id: 'shot_1', voiceover: '按id编辑' },
      { id: 'unknown_shot', voiceover: '未知镜' },
    ],
  });
  assert.deepEqual(mixed.shots.map((s) => s.id), ['shot_1']);
  assert.equal(mixed.shots[0].voiceover, '按id编辑');

  // 无 id 项按位置对应 cur.shots[idx]
  const positioned = createScriptHarness({
    project: makeProject({ id: 'proj_p2_pos', shots: makeShots(3) }),
  });
  const posUpdated = await positioned.handlers.updateScript('proj_p2_pos', {
    shots: [{ voiceover: '无id第一镜口播' }, { id: 'shot_3', voiceover: '按id第三镜口播' }],
  });
  assert.equal(posUpdated.shots.length, 3);
  assert.equal(posUpdated.shots[0].voiceover, '无id第一镜口播');
  assert.equal(posUpdated.shots[1].voiceover, '口播2');
  assert.equal(posUpdated.shots[2].voiceover, '按id第三镜口播');

  // 删除全部分镜 → 400 且不落库
  const savedBefore = positioned.saved.length;
  await assert.rejects(
    positioned.handlers.updateScript('proj_p2_pos', { deletedShotIds: ['shot_1', 'shot_2', 'shot_3'] }),
    (err) => {
      assert.equal(err.status, 400);
      assert.equal(err.code, 'INVALID_ARGUMENTS');
      assert.equal(err.message, '至少保留 1 个分镜，无法继续删除');
      return true;
    },
  );
  assert.equal(positioned.saved.length, savedBefore, '删除全部失败时不应落库');
  assert.equal(positioned.getCurrent().shots.length, 3);
});

test('P3: generateScript 期间关键字段被并发修改时返回 409 并保留并发修改', async () => {
  const harness = createScriptHarness({
    project: makeProject({
      id: 'proj_gen_conflict',
      productName: '旧商品名',
      sellingPoints: ['旧卖点'],
      targetAudience: '旧人群',
    }),
    evaluateCompliance: alwaysPassCompliance,
  });
  const gate = gateNextUpdateProject(harness);
  const genPromise = harness.handlers.generateScript('proj_gen_conflict', {});
  await gate.entered;
  const concurrent = await harness.handlers.updateScript('proj_gen_conflict', {
    productName: '并发新商品名',
    sellingPoints: ['并发新卖点'],
    targetAudience: '并发新人群',
    duration: 18,
    style: '并发新风格',
  });
  assert.equal(concurrent.productName, '并发新商品名');
  gate.release();
  await assert.rejects(genPromise, (err) => {
    assert.equal(err.code, 'CONFLICT');
    assert.equal(err.status, 409);
    assert.match(err.message, /已被修改/);
    return true;
  });
  gate.restore();

  const final = harness.getCurrent();
  assert.equal(final.productName, '并发新商品名');
  assert.deepEqual(final.sellingPoints, ['并发新卖点']);
  assert.equal(final.targetAudience, '并发新人群');
  assert.equal(final.duration, 18);
  assert.equal(final.style, '并发新风格');
  assert.equal(harness.saved.length, 1, 'generateScript 冲突时不应写入项目');
});

test('P3: generateScript overrides 固定字段可成功，并发无关字段修改被保留', async () => {
  const rules = await loadComplianceRules(PLUGIN_ROOT);
  const harness = createScriptHarness({
    project: makeProject({ id: 'proj_gen_override', productName: '旧商品名' }),
    evaluateCompliance: alwaysPassCompliance,
  });
  const gate = gateNextUpdateProject(harness);
  const genPromise = harness.handlers.generateScript('proj_gen_override', { productName: '指定商品名' });
  await gate.entered;
  await harness.handlers.updateScript('proj_gen_override', {
    productName: '并发新商品名',
    postProduction: { subtitleStyle: 'yellow_stroke' },
  });
  gate.release();
  const generated = await genPromise;
  gate.restore();

  assert.equal(generated.productName, '指定商品名', 'overrides 显式字段应覆盖并发修改');
  const final = harness.getCurrent();
  assert.equal(final.productName, '指定商品名');
  assert.equal(final.postProduction.subtitleStyle, 'yellow_stroke', '并发无关字段修改应被保留');
  assert.equal(final.compliance.passed, true);
  assert.deepEqual(final.compliance, expectedCompliance(final, rules));
});

test('R5: generateScript 等待期间并发编辑分镜口播触发 409 并保留并发修改', async () => {
  const harness = createScriptHarness({
    project: makeProject({ id: 'proj_gen_shot_conflict', duration: 6, shots: makeShots(2) }),
    evaluateCompliance: alwaysPassCompliance,
  });
  const gate = gateNextUpdateProject(harness);
  const genPromise = harness.handlers.generateScript('proj_gen_shot_conflict', {});
  await gate.entered;
  const concurrent = await harness.handlers.updateScript('proj_gen_shot_conflict', {
    shots: [{ id: 'shot_1', voiceover: '并发改的口播XYZ' }],
  });
  assert.equal(concurrent.shots.find((s) => s.id === 'shot_1').voiceover, '并发改的口播XYZ');
  assert.equal(concurrent.duration, 6, '仅改口播不改秒数时 duration 应保持 6');
  gate.release();
  await assert.rejects(genPromise, (err) => {
    assert.equal(err.code, 'CONFLICT');
    assert.equal(err.status, 409);
    assert.match(err.message, /已被修改/);
    return true;
  });
  gate.restore();

  const final = harness.getCurrent();
  assert.equal(final.shots.find((s) => s.id === 'shot_1').voiceover, '并发改的口播XYZ', '并发修改不应被生成结果覆盖');
  assert.equal(final.shots.find((s) => s.id === 'shot_2').voiceover, '口播2');
  assert.equal(final.duration, 6);
  assert.equal(harness.saved.length, 1, '只应有并发 updateScript 的 1 次写入');
});

test('R5: generateScript 等待期间并发修改 hooks / publishCopy 触发 409 并保留并发值', async () => {
  const cases = [
    {
      label: 'hooks',
      patch: { hooks: ['并发钩子A', '并发钩子B', '并发钩子C'] },
      read: (project) => project.hooks,
      expected: ['并发钩子A', '并发钩子B', '并发钩子C'],
    },
    {
      label: 'publishCopy',
      patch: { publishCopy: { title: '并发标题', hashtags: ['#并发'], cta: '并发引导语' } },
      read: (project) => project.publishCopy,
      expected: { title: '并发标题', hashtags: ['#并发'], cta: '并发引导语' },
    },
  ];
  for (const { label, patch, read, expected } of cases) {
    const id = `proj_gen_${label}_conflict`;
    const harness = createScriptHarness({
      project: makeProject({ id, duration: 6, shots: makeShots(2) }),
      evaluateCompliance: alwaysPassCompliance,
    });
    const gate = gateNextUpdateProject(harness);
    const genPromise = harness.handlers.generateScript(id, {});
    await gate.entered;
    const concurrent = await harness.handlers.updateScript(id, patch);
    assert.deepEqual(read(concurrent), expected);
    gate.release();
    await assert.rejects(genPromise, (err) => {
      assert.equal(err.code, 'CONFLICT', `${label}: 应返回 CONFLICT`);
      assert.equal(err.status, 409, `${label}: 应返回 409`);
      assert.match(err.message, /已被修改/);
      return true;
    });
    gate.restore();
    const final = harness.getCurrent();
    assert.deepEqual(read(final), expected, `${label}: 并发值应被保留`);
    assert.equal(harness.saved.length, 1, `${label}: 只应有并发 updateScript 的 1 次写入`);
  }
});

test('R5: generateScript 等待期间并发写回分镜 clip 状态触发 409 并保留素材状态', async () => {
  const id = 'proj_gen_clip_conflict';
  const harness = createScriptHarness({
    project: makeProject({ id, duration: 6, shots: makeShots(2) }),
    evaluateCompliance: alwaysPassCompliance,
  });
  const gate = gateNextUpdateProject(harness);
  const genPromise = harness.handlers.generateScript(id, {});
  await gate.entered;
  // 挂起期间直接写入后台分镜生成任务的回写结果（gate 只拦截第一次 updateProject）。
  const written = await harness.store.updateProject(id, (cur) => ({
    ...cur,
    shots: cur.shots.map((s) => (s.id === 'shot_1' ? { ...s, clipStatus: 'ready', clipMedia: { id: 'm1' } } : s)),
  }));
  assert.equal(written.shots.find((s) => s.id === 'shot_1').clipStatus, 'ready');
  gate.release();
  await assert.rejects(genPromise, (err) => {
    assert.equal(err.code, 'CONFLICT');
    assert.equal(err.status, 409);
    assert.match(err.message, /已被修改/);
    return true;
  });
  gate.restore();

  const final = harness.getCurrent();
  const shot1 = final.shots.find((s) => s.id === 'shot_1');
  assert.equal(shot1.clipStatus, 'ready', '并发写回的 clipStatus 不应被生成结果覆盖');
  assert.deepEqual(shot1.clipMedia, { id: 'm1' });
  assert.equal(final.shots.find((s) => s.id === 'shot_2').clipStatus, undefined);
  assert.equal(harness.saved.length, 1, '只应有并发 clip 写回的 1 次写入');
});

test('R5: updateScript 增量合并中无 id 分镜项与 deletedShotIds 同时提交时按剩余列表对齐', async () => {
  const harness = createScriptHarness({
    project: makeProject({ id: 'proj_p2_remaining', shots: makeShots(3) }),
  });
  const merged = await harness.handlers.updateScript('proj_p2_remaining', {
    deletedShotIds: ['shot_1'],
    shots: [{ voiceover: '改后的口播A' }, { voiceover: '改后的口播B' }],
  });
  assert.deepEqual(merged.shots.map((s) => s.id), ['shot_2', 'shot_3']);
  assert.equal(merged.shots[0].voiceover, '改后的口播A');
  assert.equal(merged.shots[1].voiceover, '改后的口播B');
  assert.deepEqual(merged.shots.map((s) => s.order), [1, 2]);
  assert.equal(merged.duration, 6, '删除 shot_1 后按剩余 3+3 秒重算 duration');

  // 显式 id 指向已删除分镜时仍被忽略（删除优先），不会复活该分镜。
  const deletedPriority = createScriptHarness({
    project: makeProject({ id: 'proj_p2_deleted_priority', shots: makeShots(3) }),
  });
  const priority = await deletedPriority.handlers.updateScript('proj_p2_deleted_priority', {
    deletedShotIds: ['shot_1'],
    shots: [{ id: 'shot_1', voiceover: '试图编辑已删分镜' }],
  });
  assert.deepEqual(priority.shots.map((s) => s.id), ['shot_2', 'shot_3']);
  assert.equal(priority.shots.find((s) => s.id === 'shot_2').voiceover, '口播2');
  assert.equal(priority.shots.find((s) => s.id === 'shot_3').voiceover, '口播3');

  // 2 镜项目删除 shot_1 + 1 个无 id 编辑：编辑落到删除后剩余的 shot_2。
  const twoShot = createScriptHarness({
    project: makeProject({ id: 'proj_p2_remaining_two', shots: makeShots(2) }),
  });
  const single = await twoShot.handlers.updateScript('proj_p2_remaining_two', {
    deletedShotIds: ['shot_1'],
    shots: [{ voiceover: '改后的口播唯一' }],
  });
  assert.deepEqual(single.shots.map((s) => s.id), ['shot_2']);
  assert.equal(single.shots[0].voiceover, '改后的口播唯一');
  assert.equal(single.shots[0].order, 1);
  assert.equal(single.duration, 3);
});

test('R5: updateScript 无操作删除/未知 id 分镜补丁不重算 duration，真实分镜变更仍重算', async () => {
  const harness = createScriptHarness({
    project: makeProject({ id: 'proj_p4_noop', duration: 9, shots: makeShots(2) }),
  });

  const emptied = await harness.handlers.updateScript('proj_p4_noop', { deletedShotIds: [] });
  assert.equal(emptied.duration, 9, '空 deletedShotIds 不应重算 duration');
  assert.deepEqual(emptied.shots.map((s) => s.id), ['shot_1', 'shot_2']);
  assert.deepEqual(emptied.shots.map((s) => s.voiceover), ['口播1', '口播2']);
  assert.deepEqual(emptied.shots.map((s) => s.order), [1, 2]);
  assert.equal('deletedShotIds' in emptied, false, 'deletedShotIds 不应写入项目对象');

  const unknownShotPatch = await harness.handlers.updateScript('proj_p4_noop', {
    shots: [{ id: 'unknown_shot', voiceover: '未知镜' }],
  });
  assert.equal(unknownShotPatch.duration, 9, '仅含未知 id 的 shots 补丁不应重算 duration');
  assert.equal(unknownShotPatch.shots.length, 2, '未知 id 不应新增分镜');
  assert.deepEqual(unknownShotPatch.shots.map((s) => s.id), ['shot_1', 'shot_2']);
  assert.equal(unknownShotPatch.shots[0].voiceover, '口播1');

  const unknownDelete = await harness.handlers.updateScript('proj_p4_noop', {
    deletedShotIds: ['shot_unknown'],
  });
  assert.equal(unknownDelete.duration, 9, '仅含未知 id 的 deletedShotIds 不应重算 duration');
  assert.equal(unknownDelete.shots.length, 2);

  // 命中已有分镜但没有任何可编辑字段变化（id-only / 仅被忽略字段 / 空对象 / 同值）也不应重算 duration。
  const idOnly = await harness.handlers.updateScript('proj_p4_noop', {
    shots: [{ id: 'shot_1' }, { id: 'shot_2', order: 5, trimStart: 1.5 }],
  });
  assert.equal(idOnly.duration, 9, 'id-only 与仅含被忽略字段的分镜补丁不应重算 duration');
  assert.equal(idOnly.shots[0].order, 1, '被忽略字段 order 不应生效');
  assert.equal(idOnly.shots[0].trimStart, 0, '被忽略字段 trimStart 不应生效');
  const sameValue = await harness.handlers.updateScript('proj_p4_noop', {
    shots: [{ id: 'shot_1', voiceover: '口播1' }, {}],
  });
  assert.equal(sameValue.duration, 9, '同值编辑与空对象位置项不应重算 duration');

  const edited = await harness.handlers.updateScript('proj_p4_noop', {
    shots: [{ id: 'shot_1', voiceover: '新口播' }],
  });
  assert.equal(edited.shots.find((s) => s.id === 'shot_1').voiceover, '新口播');
  assert.equal(edited.duration, 6, '真实编辑分镜后应按 3+3 秒重算 duration');

  const deleted = await harness.handlers.updateScript('proj_p4_noop', {
    deletedShotIds: ['shot_2'],
  });
  assert.deepEqual(deleted.shots.map((s) => s.id), ['shot_1']);
  assert.equal(deleted.duration, 3, '真实删除分镜后应按剩余 3 秒重算 duration');

  // 无操作补丁若显式传了 duration，仍按普通字段补丁生效。
  const explicitDuration = createScriptHarness({
    project: makeProject({ id: 'proj_p4_explicit_duration', duration: 9, shots: makeShots(2) }),
  });
  const overridden = await explicitDuration.handlers.updateScript('proj_p4_explicit_duration', {
    deletedShotIds: [],
    duration: 12,
  });
  assert.equal(overridden.duration, 12, '显式传入的 duration 应正常生效');
  const noopShotsWithDuration = await explicitDuration.handlers.updateScript('proj_p4_explicit_duration', {
    shots: [{ id: 'shot_1' }],
    duration: 12,
  });
  assert.equal(noopShotsWithDuration.duration, 12, '无操作 shots 不应覆盖显式传入的 duration');
});
