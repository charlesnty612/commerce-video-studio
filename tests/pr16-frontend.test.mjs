import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluateShotPacing } from '../miniapp/node/creative/dna.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const clientPath = (name) => join(ROOT, 'miniapp', 'client', 'js', name);

if (typeof globalThis.window === 'undefined') globalThis.window = {};
const {
  MAX_AUTOPILOT_SCENES,
  activeJobOf,
  autopilotSceneError,
  buildMetricsPayload,
  campaignOptionsOf,
  collectPendingPatch,
  deriveProjectStatus,
  estimatePacing,
  isDraftProject,
  isInFlightJob,
  jobOf,
  normalizeShotSeconds,
  parseComplianceList,
  projectStatusText,
  pruneLastCampaign,
  resolveComplianceConfig,
  round1,
  sellingPointsText,
  sumShotSeconds,
} = await import('../miniapp/client/js/helpers.js');
const { state, registerRenderer } = await import('../miniapp/client/js/state.js');
const { isStep2Pending, renderStep2, shouldBlockStepSwitch } = await import('../miniapp/client/js/views-step2.js');
const { renderWorks } = await import('../miniapp/client/js/views-works.js');
const { renderStep3 } = await import('../miniapp/client/js/views-step3.js');

function sliceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `源码中找不到起始标记：${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `源码中找不到结束标记：${endMarker}`);
  return source.slice(start, end);
}

/* ------------------------------------------------------------------ */
/* 轻量 DOM / fetch 替身：用于运行期执行视图 handler                     */
/* ------------------------------------------------------------------ */

function makeElement(props = {}) {
  const listeners = {};
  const el = {
    value: '',
    checked: false,
    disabled: false,
    textContent: '',
    style: {},
    dataset: {},
    ...props,
    listeners,
    addEventListener(type, fn) {
      (listeners[type] ||= []).push(fn);
    },
    async click(event = {}) {
      for (const fn of [...(listeners.click || [])]) await fn({ target: el, ...event });
    },
    async input(event = {}) {
      for (const fn of [...(listeners.input || [])]) await fn({ target: el, ...event });
    },
  };
  return el;
}

function installFakeDocument(elements = {}) {
  const registry = elements instanceof Map ? elements : new Map(Object.entries(elements));
  const doc = {
    activeElement: null,
    registry,
    getElementById(id) {
      return registry.get(id) ?? null;
    },
    querySelectorAll() {
      return [];
    },
    querySelector() {
      return null;
    },
    createElement(tag = 'div') {
      return { tagName: String(tag).toUpperCase(), style: {}, click() {} };
    },
    body: { appendChild() {}, removeChild() {} },
    execCommand() {
      return true;
    },
  };
  const prevDocument = globalThis.document;
  globalThis.document = doc;
  return {
    document: doc,
    restore() {
      if (prevDocument === undefined) delete globalThis.document;
      else globalThis.document = prevDocument;
    },
  };
}

function createFetchStub(handler) {
  const calls = [];
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    let parsedBody = null;
    if (typeof options.body === 'string') {
      try {
        parsedBody = JSON.parse(options.body);
      } catch {
        parsedBody = options.body;
      }
    }
    const call = { url: String(url), method: options.method || 'GET', options, body: parsedBody };
    calls.push(call);
    const result = (await handler(call, calls)) ?? {};
    return {
      ok: result.ok !== false,
      status: result.status ?? (result.ok === false ? 400 : 200),
      async json() {
        return result.body !== undefined ? result.body : result;
      },
    };
  };
  return {
    calls,
    restore() {
      if (prevFetch === undefined) delete globalThis.fetch;
      else globalThis.fetch = prevFetch;
    },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flushAsync = () => new Promise((r) => setImmediate(r));

function installRenderCounter() {
  let count = 0;
  registerRenderer(() => {
    count += 1;
  });
  return {
    get count() {
      return count;
    },
    reset() {
      count = 0;
    },
    restore() {
      registerRenderer(null);
    },
  };
}

function makeShotCard(shot = {}) {
  const fields = {
    '.shot-seconds': makeElement({ value: String(shot.seconds ?? '') }),
    '.shot-visual': makeElement({ value: shot.visualCn ?? '' }),
    '.shot-voice': makeElement({ value: shot.voiceover ?? '' }),
    '.shot-camera': makeElement({ value: shot.cameraHint ?? '' }),
    '.shot-text': makeElement({ value: shot.onScreenText ?? '' }),
  };
  const badge = { outerHTML: '' };
  return {
    fields,
    badge,
    querySelector(selector) {
      if (selector === '[data-pacing]') return badge;
      return fields[selector] ?? null;
    },
  };
}

function makeClassList() {
  const set = new Set();
  return {
    add(...names) {
      names.forEach((n) => set.add(n));
    },
    remove(...names) {
      names.forEach((n) => set.delete(n));
    },
    contains(name) {
      return set.has(name);
    },
  };
}

function makeStep2Container(options = {}) {
  const cards = options.cards ?? [];
  const delButtons = options.delButtons ?? [];
  const shotInputs = options.shotInputs ?? [];
  const hookButtons = options.hookButtons ?? [];
  const lockButtons = options.lockButtons ?? [];
  return {
    innerHTML: '',
    inert: false,
    classList: makeClassList(),
    querySelectorAll(selector) {
      if (selector === '[data-shot-idx]') return cards;
      if (selector === '[data-hook]') return hookButtons;
      if (selector === '[data-lock-slot]') return lockButtons;
      if (selector === '.shot-voice, .shot-seconds') return shotInputs;
      if (selector === '[data-del-shot]') return delButtons;
      return [];
    },
    querySelector() {
      return null;
    },
    contains(el) {
      return shotInputs.includes(el) || cards.includes(el);
    },
  };
}

function setupStep2Dom(proj, options = {}) {
  const cards = (proj.shots || []).map((shot) => makeShotCard({
    seconds: options.secondsValues?.[shot.id] ?? shot.seconds,
    visualCn: shot.visualCn ?? '',
    voiceover: shot.voiceover ?? '',
    cameraHint: shot.cameraHint ?? '',
    onScreenText: shot.onScreenText ?? '',
  }));
  const delShotIds = options.delShotIds ?? (proj.shots || []).slice(1).map((s) => s.id);
  const delButtons = delShotIds.map((shotId) => makeElement({ dataset: { delShot: shotId } }));
  const hookButtons = options.hookButtons ?? (proj.hooks || []).map((_, idx) => makeElement({ dataset: { hook: String(idx) } }));
  const lockButtons = options.lockButtons ?? [];
  const shotInputs = cards.flatMap((card) => [card.fields['.shot-voice'], card.fields['.shot-seconds']]);
  const container = makeStep2Container({ cards, delButtons, shotInputs, hookButtons, lockButtons });
  const elements = {
    saveShotsBtn: makeElement(),
    fixComplianceBtn: makeElement(),
    addShotBtn: makeElement(),
    saveComplianceListsBtn: makeElement(),
    startVideoBtn: makeElement(),
    regenScriptBtn: makeElement(),
    previewVoiceBtn: makeElement(),
    askAgentBtn: makeElement(),
    extractCoverFrameBtn: makeElement(),
    shotsSummaryChip: makeElement(),
  };
  if (!options.missingComplianceInputs) {
    elements.complianceAllowlistInput = makeElement({
      value: options.allowlistText ?? (proj.complianceConfig?.allowlist || []).join('，'),
    });
    elements.complianceBlocklistInput = makeElement({
      value: options.blocklistText ?? (proj.complianceConfig?.blocklist || []).join('，'),
    });
  }
  Object.assign(elements, options.elements || {});
  const doc = installFakeDocument(elements);
  return { container, cards, delButtons, hookButtons, lockButtons, elements, doc };
}

function makePostProductionElements(overrides = {}) {
  return {
    ppSubtitles: makeElement({ checked: true }),
    ppSubtitleStyle: makeElement({ value: 'commerce_pop' }),
    ppBadge: makeElement({ checked: true }),
    ppBadgeText: makeElement({ value: '' }),
    ppPriceTag: makeElement({ value: '' }),
    ppTransition: makeElement({ value: 'fade' }),
    ppDucking: makeElement({ checked: true }),
    ppLoudnorm: makeElement({ checked: true }),
    ppVoiceSpeed: makeElement({ value: '1.0' }),
    ppCover: makeElement({ checked: true }),
    ppCoverTitle: makeElement({ value: '' }),
    ppCoverTimestamp: makeElement({ value: '' }),
    ppWatermarkPos: makeElement({ value: 'top_right' }),
    ppWatermarkOpacity: makeElement({ value: '0.85' }),
    ppSafeZone: makeElement({ value: 'douyin' }),
    ppSfxPreset: makeElement({ value: 'none' }),
    ...overrides,
  };
}

function baseProject(overrides = {}) {
  return {
    id: 'p1',
    productName: '测试商品',
    sceneId: 'template',
    shots: [
      { id: 'shot_1', role: '开场', seconds: 3, visualCn: '画面', voiceover: '口播', cameraHint: '', onScreenText: '花字' },
    ],
    compliance: { passed: true, score: 100, hits: [] },
    complianceConfig: { allowlist: [], blocklist: [] },
    postProduction: {},
    hooks: [],
    ...overrides,
  };
}

function makeWorksRoot() {
  return {
    innerHTML: '',
    querySelectorAll() {
      return [];
    },
    querySelector() {
      return null;
    },
  };
}

function resetClientState() {
  state.tab = 'workspace';
  state.step = 2;
  state.projects = [];
  state.jobs = [];
  state.batches = [];
  state.assets = [];
  state.scenes = [];
  state.presets = [];
  state.customTemplates = [];
  state.compliancePlatforms = [];
  state.postProductionOptions = null;
  state.currentProject = null;
  state.busyAction = '';
  state.worksFilter = { q: '', scene: '', platform: '', status: '', campaignId: '' };
  state.autopilotDraft = {
    productName: '',
    sellingPoints: '',
    sceneIds: ['talking_head', 'ugc'],
    ipAvatarAssetId: '',
    brandAssetId: '',
    includeCarouselCards: true,
    carouselTheme: 'warm',
  };
  state.lastCampaign = null;
  state.projectPrefs = {};
  state.shotHints = {};
  state.editingIpAssetId = '';
  state.batchCsvDraft = '';
  state.analyticsSummary = null;
  state.storageStats = null;
  state.showSafeZone = true;
  state.platformCopyCache = {};
}

test('pr16 M6: 卖点拼接对字符串/数组/空值安全，视图中不再直接 .join', async () => {
  assert.equal(sellingPointsText(['a', 'b']), 'a b');
  assert.equal(sellingPointsText(['a', 'b'], '，'), 'a，b');
  assert.equal(sellingPointsText('a,b'), 'a,b');
  assert.equal(sellingPointsText('单条卖点', '，'), '单条卖点');
  assert.equal(sellingPointsText(null), '');
  assert.equal(sellingPointsText(undefined, '，'), '');
  assert.equal(sellingPointsText(123), '');

  const worksSrc = await readFile(clientPath('views-works.js'), 'utf8');
  const step1Src = await readFile(clientPath('views-step1.js'), 'utf8');
  assert.ok(worksSrc.includes('sellingPointsText(p.sellingPoints)'));
  assert.ok(!worksSrc.includes('(p.sellingPoints || []).join'));
  assert.ok(step1Src.includes("sellingPointsText(proj.sellingPoints, '，')"));
  assert.ok(!step1Src.includes('(proj.sellingPoints || []).join'));
});

test('pr16 H5: 草稿判断会排除 state.jobs 中该项目的在飞作业', async () => {
  const jobs = [
    { id: 'j_run', projectId: 'p_run', status: 'running' },
    { id: 'j_poll', projectId: 'p_poll', status: 'polling' },
    { id: 'j_queue', projectId: 'p_queue', status: 'queued' },
    { id: 'j_fail', projectId: 'p_fail', status: 'failed' },
    { id: 'j_done', projectId: 'p_done', status: 'completed' },
  ];
  assert.equal(isInFlightJob(jobs[0]), true);
  assert.equal(isInFlightJob(jobs[1]), true);
  assert.equal(isInFlightJob(jobs[2]), true);
  assert.equal(isInFlightJob(jobs[3]), false);
  assert.equal(isInFlightJob(jobs[4]), false);
  assert.equal(isInFlightJob(null), false);

  // latestJobId 未同步，但 state.jobs 里已有正在运行的作业 → 非草稿
  const runProj = { id: 'p_run' };
  assert.equal(activeJobOf(runProj, jobs)?.id, 'j_run');
  assert.equal(isDraftProject(runProj, jobs), false);

  assert.equal(isDraftProject({ id: 'p_poll', latestJobId: 'j_poll' }, jobs), false);
  assert.equal(isDraftProject({ id: 'p_queue', latestJobId: 'j_queue' }, jobs), false);
  assert.equal(isDraftProject({ id: 'p_fail', latestJobId: 'j_fail' }, jobs), true);
  assert.equal(isDraftProject({ id: 'p_done', latestJobId: 'j_done', outputVideo: { url: '/a.mp4' } }, jobs), false);
  assert.equal(isDraftProject({ id: 'p_blank' }, jobs), true);
  assert.equal(jobOf({ id: 'p_fail', latestJobId: 'j_fail' }, jobs)?.id, 'j_fail');

  const worksSrc = await readFile(clientPath('views-works.js'), 'utf8');
  assert.ok(worksSrc.includes('const draftProjects = (state.projects || []).filter((p) => isDraftProject(p));'));
  const batchBlock = sliceBetween(worksSrc, "document.getElementById('renderCampaignBatchBtn')", 'const searchInputEl');
  assert.ok(batchBlock.includes('const res = await apiFetch'));
  assert.ok(batchBlock.includes('upsertJob(res.job)'));
  assert.ok(batchBlock.includes('latestJobId: res.job.id'));

  // main.js 已处理 project.updated：更新 state.projects 对应项且不改动当前筛选
  const mainSrc = await readFile(clientPath('main.js'), 'utf8');
  const projectEvtBlock = sliceBetween(mainSrc, "es.addEventListener('project.updated'", "es.addEventListener('batch.updated'");
  assert.ok(projectEvtBlock.includes('upsertProject(payload.project)'));
  assert.ok(!projectEvtBlock.includes('worksFilter'));
});

test('pr16 D4: latestJobId 对应作业缺失时按非草稿保守处理', async () => {
  const truncatedJobs = [{ id: 'j_recent', projectId: 'p_other', status: 'completed' }];
  assert.equal(jobOf({ id: 'p1', latestJobId: 'j_old' }, truncatedJobs), null);
  assert.equal(isDraftProject({ id: 'p1', latestJobId: 'j_old' }, truncatedJobs), false);
  assert.equal(isDraftProject({ id: 'p1', latestJobId: 'j_old' }, []), false);
  assert.equal(isDraftProject({ id: 'p1', latestJobId: 'j_fail' }, [{ id: 'j_fail', projectId: 'p1', status: 'failed' }]), true);
  assert.equal(isDraftProject({ id: 'p_blank' }, truncatedJobs), true);
  assert.equal(isDraftProject({ id: 'p_done', outputVideo: { url: '/a.mp4' } }, []), false);

  // 作品页清理草稿数量也不再纳入未知作业状态的项目
  resetClientState();
  const doc = installFakeDocument({});
  try {
    state.projects = [
      { id: 'p_unknown', title: '未知作业', latestJobId: 'j_truncated', productName: 'A', sceneId: 'template' },
      { id: 'p_draft', title: '真草稿', productName: 'B', sceneId: 'template' },
    ];
    state.jobs = [];
    const root = makeWorksRoot();
    renderWorks(root);
    assert.ok(root.innerHTML.includes('清理草稿 (1)'));
  } finally {
    doc.restore();
    resetClientState();
  }
});

test('pr16 M8: 战役筛选选项、失效筛选清理、空态与清理草稿后 lastCampaign 同步', async () => {
  const projects = [
    { id: 'p1', campaignId: 'c1', campaignName: '战役一' },
    { id: 'p2', campaignId: 'c1', campaignName: '战役二' },
    { id: 'p3' },
    { id: 'p4', campaignId: 'c2' },
  ];
  assert.deepEqual(campaignOptionsOf(projects), [['c1', '战役二'], ['c2', 'c2']]);
  assert.deepEqual(campaignOptionsOf(null), []);
  assert.deepEqual(campaignOptionsOf([{ id: 'p5', campaignId: '' }]), []);

  const camp = {
    productName: '冰丝防晒衣',
    createdCount: 2,
    items: [
      { projectId: 'p1', title: 'A' },
      { projectId: 'p2', title: 'B' },
    ],
  };
  assert.equal(pruneLastCampaign(camp, []), camp);
  assert.equal(pruneLastCampaign(camp, ['p_other']), camp);
  const partial = pruneLastCampaign(camp, ['p1']);
  assert.equal(partial.createdCount, 1);
  assert.deepEqual(partial.items.map((it) => it.projectId), ['p2']);
  assert.equal(pruneLastCampaign(camp, ['p1', 'p2']), null);
  assert.equal(pruneLastCampaign(null, ['p1']), null);

  const worksSrc = await readFile(clientPath('views-works.js'), 'utf8');
  const renderHead = sliceBetween(worksSrc, 'export function renderWorks', 'root.innerHTML');
  assert.ok(renderHead.includes('campaignOptionsOf(state.projects)'));
  assert.ok(renderHead.includes('!campaignOptions.some(([cid]) => cid === wf.campaignId)'));
  assert.ok(renderHead.indexOf("wf.campaignId = ''") > 0);
  assert.ok(renderHead.indexOf("wf.campaignId = ''") < renderHead.indexOf('const filteredProjects'));
  assert.ok(worksSrc.includes('const hasActiveFilter = Boolean('));
  const filterFlagPos = worksSrc.indexOf('hasActiveFilter ?');
  const filteredEmptyPos = worksSrc.indexOf('当前筛选条件下没有作品');
  const noWorksPos = worksSrc.indexOf('还没有带货作品');
  assert.ok(filterFlagPos > 0 && filteredEmptyPos > filterFlagPos && noWorksPos > filteredEmptyPos);

  const clearBlock = sliceBetween(worksSrc, "document.getElementById('clearWorksFilterBtn')", "root.querySelectorAll('[data-open-proj]')");
  assert.ok(clearBlock.includes("state.worksFilter = { q: '', scene: '', platform: '', status: '', campaignId: '' };"));
  assert.ok(clearBlock.includes('render();'));
  assert.ok(worksSrc.includes('state.lastCampaign = pruneLastCampaign(state.lastCampaign, deletedSet);'));
  assert.ok(worksSrc.includes('state.lastCampaign = pruneLastCampaign(state.lastCampaign, [delId]);'));
});

test('pr16 H4: views-step2 在新增/删除分镜、一键改安全、保存词库前持久化未提交编辑', async () => {
  const step2Src = await readFile(clientPath('views-step2.js'), 'utf8');
  const helperBlock = sliceBetween(
    step2Src,
    'const persistPendingEdits = async',
    'const persistPendingEditsOrAbort = async',
  );
  assert.ok(helperBlock.includes('collectShots()'));
  assert.ok(helperBlock.includes('rememberShotHints(proj.id, nextShots)'));
  assert.ok(helperBlock.includes('collectPostProduction()'));
  assert.ok(helperBlock.includes('collectComplianceConfig()'));
  assert.ok(helperBlock.includes('collectPendingPatch('));
  assert.ok(helperBlock.includes('extraPatch'));
  assert.ok(helperBlock.indexOf('collectShots()') < helperBlock.indexOf('persistCurrentProject('));
  const abortBlock = sliceBetween(
    step2Src,
    'const persistPendingEditsOrAbort = async',
    'const bindMediaUpload =',
  );
  assert.ok(abortBlock.includes('await persistPendingEdits(extraPatch)'));
  assert.ok(abortBlock.includes("toast(`保存当前修改失败，已中止${actionLabel}：${err.message}`, 'error')"));
  assert.ok(abortBlock.includes('return null;'));
  assert.ok(abortBlock.indexOf('catch (err)') < abortBlock.indexOf('return null;'));

  const wrapperBlock = sliceBetween(step2Src, 'async function runStep2Action(', 'function strategyBarHtml');
  assert.ok(wrapperBlock.includes('if (step2PendingByProject.has(projectId) || state.busyAction) return false;'));
  assert.ok(wrapperBlock.includes('step2PendingByProject.set(projectId, { action, token });'));
  assert.ok(wrapperBlock.includes('if (step2PendingByProject.get(projectId)?.token === token) step2PendingByProject.delete(projectId);'));
  assert.ok(wrapperBlock.includes('setStep2Locked(container, true)'));
  assert.ok(wrapperBlock.includes('const startEpoch = activeStep2.epoch;'));
  assert.ok(wrapperBlock.includes('ctx.markChanged') || wrapperBlock.includes('markChanged()'));
  assert.ok(wrapperBlock.includes('await fn(ctx)'));
  assert.ok(wrapperBlock.includes('} finally {'));
  assert.ok(wrapperBlock.includes('setStep2Locked(container, false)'));
  assert.ok(wrapperBlock.includes('const stillHere = stillOn(projectId);'));
  assert.ok(wrapperBlock.includes('const domRebuilt = activeStep2.epoch !== startEpoch;'));
  assert.ok(wrapperBlock.includes('leftStep2Intentionally'));
  assert.ok(wrapperBlock.includes('if (stillHere) {'));
  assert.ok(wrapperBlock.includes('if (domRebuilt || ctx.changed) render();'));
  assert.ok(wrapperBlock.includes('render();'));
  assert.ok(step2Src.includes("return state.step === 2 && state.currentProject?.id === projectId && state.tab === 'workspace';"));

  const fixBlock = sliceBetween(step2Src, "document.getElementById('fixComplianceBtn')", "document.getElementById('regenScriptBtn')");
  const addBlock = sliceBetween(step2Src, "document.getElementById('addShotBtn')", "container.querySelectorAll('[data-del-shot]')");
  const delBlock = sliceBetween(step2Src, "container.querySelectorAll('[data-del-shot]')", "document.getElementById('saveComplianceListsBtn')");
  for (const [label, block] of [['一键改安全', fixBlock], ['新增分镜', addBlock], ['删除分镜', delBlock]]) {
    assert.ok(block.includes('runStep2Action(container, projectId'), `${label} 必须接入统一包装器`);
    assert.ok(block.includes('await persistPendingEditsOrAbort'), `${label} 必须真正 await 预保存`);
    assert.ok(!/=\s*persistPendingEditsOrAbort\(/.test(block), `${label} 不能遗漏 await`);
    assert.ok(block.indexOf('await persistPendingEditsOrAbort') < block.indexOf('apiFetch'), `${label} 持久化必须早于业务请求`);
    assert.ok(block.includes('if (!saved) return;'), `${label} 持久化失败时必须中止`);
    assert.equal((block.match(/stillOn\(projectId\)/g) || []).length >= 2, true, `${label} 每个 await 后都必须用 stillOn 校验当前页`);
  }

  const complianceBlock = step2Src.slice(step2Src.indexOf("document.getElementById('saveComplianceListsBtn')"));
  assert.ok(complianceBlock.includes('collectComplianceConfig()'));
  assert.ok(complianceBlock.includes('runStep2Action(container, projectId'));
  assert.ok(complianceBlock.includes('await persistPendingEditsOrAbort'), '保存词库必须真正 await 预保存');
  assert.ok(complianceBlock.includes("persistPendingEditsOrAbort('保存词库', { complianceConfig: { allowlist, blocklist } })"));
  assert.ok(complianceBlock.includes('stillOn(projectId)'));
  assert.ok(complianceBlock.indexOf('persistPendingEditsOrAbort') < complianceBlock.indexOf('stillOn(projectId)'));
  assert.ok(!step2Src.includes('persistCurrentProject({'));
  assert.ok(!step2Src.includes('persistCurrentProject({ complianceConfig:'));
  assert.ok(!step2Src.includes('persistCurrentProject({ shots: collectShots() })'));
  assert.equal((step2Src.match(/persistCurrentProject\(/g) || []).length, 2, '所有持久化都应经 collectPendingPatch');
  for (const m of step2Src.matchAll(/persistCurrentProject\(([\s\S]{0,40})/g)) {
    assert.equal(m[1].startsWith('collectPendingPatch('), true, 'persistCurrentProject 必须提交 collectPendingPatch 组装结果');
  }

  const saveShotsBlock = sliceBetween(step2Src, "document.getElementById('saveShotsBtn')", "document.getElementById('fixComplianceBtn')");
  assert.ok(saveShotsBlock.includes('runStep2Action(container, projectId'));
  assert.ok(saveShotsBlock.includes('async (ctx) =>'));
  assert.ok(saveShotsBlock.includes('await persistPendingEdits()'));
  assert.ok(saveShotsBlock.includes('stillOn(projectId)'));
  assert.ok(saveShotsBlock.includes('ctx.markChanged()'));
  assert.ok(saveShotsBlock.indexOf('stillOn(projectId)') < saveShotsBlock.indexOf('ctx.markChanged()'), '仅在确认仍停留 Step2 后才标记状态已变更');
  const catchIdx = saveShotsBlock.indexOf('catch (err)');
  assert.ok(catchIdx > 0 && !saveShotsBlock.slice(catchIdx).includes('render();'), '保存失败时不应在 handler 内重渲染覆盖用户输入');
  assert.ok(!saveShotsBlock.slice(catchIdx).includes('ctx.markChanged'), '保存失败时不应标记状态已变更');
});

test('pr16 H4: 保存失败不重渲染以保留本地修改，预保存失败时中止后续业务请求', async () => {
  resetClientState();
  const proj = baseProject({ id: 'p1' });
  state.currentProject = proj;
  state.projects = [proj];
  const { container, cards, elements, doc } = setupStep2Dom(proj);
  const renderCounter = installRenderCounter();
  let failPut = true;
  const fetchStub = createFetchStub((call) => {
    if (call.method === 'PUT' && call.url === '/api/projects/p1') {
      if (failPut) return { ok: false, status: 500, body: { error: '网络保存失败' } };
      return { project: { ...proj, ...call.body } };
    }
    if (call.method === 'POST' && call.url === '/api/projects/p1/shots') {
      return { project: { ...proj, shots: [...proj.shots, { id: 's2', role: '新增', seconds: 4 }] } };
    }
    return { ok: false, status: 404, body: { error: 'unexpected' } };
  });
  try {
    renderStep2(container, proj);
    cards[0].fields['.shot-voice'].value = '未保存的口播修改';
    await elements.addShotBtn.click();
    assert.equal(fetchStub.calls.length, 1, '预保存失败后不应继续 POST');
    assert.equal(fetchStub.calls[0].method, 'PUT');
    assert.equal(renderCounter.count, 0, '保存失败不重渲染以保留本地修改');
    assert.equal(cards[0].fields['.shot-voice'].value, '未保存的口播修改', '失败后 DOM 中用户输入应保留');
    assert.equal(container.inert, false, '失败后容器解除 inert');
    assert.equal(state.currentProject.id, 'p1');

    // 失败后 finally 已释放忙状态，可重新操作
    failPut = false;
    await elements.addShotBtn.click();
    assert.equal(fetchStub.calls.filter((c) => c.method === 'PUT').length, 2);
    assert.equal(fetchStub.calls.filter((c) => c.method === 'POST').length, 1);
    assert.equal(fetchStub.calls.filter((c) => c.method === 'PUT')[1].body.shots[0].voiceover, '未保存的口播修改');
    assert.equal(renderCounter.count, 1, '重试成功后状态变更才渲染一次');
    assert.equal(container.inert, false);
  } finally {
    fetchStub.restore();
    renderCounter.restore();
    doc.restore();
    resetClientState();
  }
});

test('pr16 D1: 预保存收集 complianceConfig，输入解析与回退及 extraPatch 覆盖', async () => {
  assert.deepEqual(parseComplianceList(' 甲、乙,丙，丁\n戊 '), ['甲', '乙', '丙', '丁', '戊']);
  assert.deepEqual(parseComplianceList(''), []);
  const savedCfg = { allowlist: ['旧白'], blocklist: ['旧黑'] };
  const projWithCfg = { complianceConfig: savedCfg };
  assert.deepEqual(resolveComplianceConfig({}, projWithCfg), { allowlist: ['旧白'], blocklist: ['旧黑'] });
  assert.deepEqual(resolveComplianceConfig({ allowlistText: '新白、', blocklistText: '' }, projWithCfg), { allowlist: ['新白'], blocklist: [] });
  assert.deepEqual(resolveComplianceConfig({ allowlistText: undefined, blocklistText: '' }, projWithCfg), { allowlist: ['旧白'], blocklist: [] });
  assert.notEqual(resolveComplianceConfig({}, projWithCfg).allowlist, savedCfg.allowlist);

  const basePatch = collectPendingPatch({
    shots: [{ id: 's1', seconds: 2.4 }],
    postProduction: { subtitlesEnabled: true },
    complianceConfig: savedCfg,
  });
  assert.deepEqual(basePatch.shots, [{ id: 's1', seconds: 2.4 }]);
  assert.deepEqual(basePatch.postProduction, { subtitlesEnabled: true });
  assert.deepEqual(basePatch.complianceConfig, savedCfg);
  const overrideCfg = { allowlist: [], blocklist: ['覆盖'] };
  const overridden = collectPendingPatch(
    { shots: [], postProduction: {}, complianceConfig: savedCfg },
    { complianceConfig: overrideCfg },
  );
  assert.deepEqual(overridden.complianceConfig, overrideCfg);
  assert.notEqual(overridden.complianceConfig, savedCfg);

  resetClientState();
  const proj = baseProject({
    id: 'p1',
    complianceConfig: { allowlist: ['旧白'], blocklist: ['旧黑'] },
    shots: [
      { id: 's1', role: '开场', seconds: 2.4, visualCn: '画面1', voiceover: '口播1', cameraHint: '', onScreenText: '' },
      { id: 's2', role: '收尾', seconds: 20, visualCn: '画面2', voiceover: '口播2', cameraHint: '', onScreenText: '' },
    ],
  });
  state.currentProject = proj;
  state.projects = [proj];
  const { container, elements, doc } = setupStep2Dom(proj, {
    allowlistText: '新白、白二',
    blocklistText: 'badword, 违禁\n词',
  });
  const fetchStub = createFetchStub((call) => {
    if (call.method === 'PUT' && call.url === '/api/projects/p1') {
      return { project: { ...proj, ...call.body } };
    }
    if (call.method === 'POST' && call.url === '/api/projects/p1/shots') {
      const savedProject = state.currentProject || proj;
      return {
        project: {
          ...savedProject,
          shots: [...(savedProject.shots || []), { id: 's3', role: '新增分镜 3', seconds: 4, visualCn: '', voiceover: '', cameraHint: '', onScreenText: '' }],
        },
      };
    }
    return { ok: false, status: 404, body: { error: 'unexpected' } };
  });
  try {
    renderStep2(container, proj);
    await elements.addShotBtn.click();
    const put = fetchStub.calls.find((c) => c.method === 'PUT');
    assert.ok(put, '新增分镜前应先预保存');
    assert.deepEqual(put.body.complianceConfig, { allowlist: ['新白', '白二'], blocklist: ['badword', '违禁', '词'] });
    assert.equal(put.body.shots[0].seconds, 2.4);
    assert.equal(put.body.shots[1].seconds, 20);
    const post = fetchStub.calls.find((c) => c.method === 'POST');
    assert.ok(post, '预保存成功后应继续新增分镜');
    assert.ok(fetchStub.calls.indexOf(put) < fetchStub.calls.indexOf(post));
    assert.equal((state.currentProject?.shots || []).length, 3);

    // 「保存词库」与预保存使用同一解析规则
    const before = fetchStub.calls.length;
    elements.complianceAllowlistInput.value = '甲,乙';
    elements.complianceBlocklistInput.value = '丙、丁';
    await elements.saveComplianceListsBtn.click();
    const savePut = fetchStub.calls.slice(before).find((c) => c.method === 'PUT');
    assert.ok(savePut);
    assert.deepEqual(savePut.body.complianceConfig, { allowlist: ['甲', '乙'], blocklist: ['丙', '丁'] });
  } finally {
    fetchStub.restore();
    doc.restore();
    resetClientState();
  }
});

test('pr16 D1: 词库输入框缺失时预保存回退 proj.complianceConfig', async () => {
  resetClientState();
  const proj = baseProject({
    id: 'p1',
    complianceConfig: { allowlist: ['白名单A'], blocklist: ['黑名单B'] },
  });
  state.currentProject = proj;
  state.projects = [proj];
  const { container, elements, doc } = setupStep2Dom(proj, { missingComplianceInputs: true });
  const fetchStub = createFetchStub((call) => {
    if (call.method === 'PUT' && call.url === '/api/projects/p1') {
      return { project: { ...proj, ...call.body } };
    }
    return { ok: false, status: 404, body: { error: 'unexpected' } };
  });
  try {
    renderStep2(container, proj);
    await elements.saveShotsBtn.click();
    const put = fetchStub.calls.find((c) => c.method === 'PUT');
    assert.ok(put);
    assert.deepEqual(put.body.complianceConfig, { allowlist: ['白名单A'], blocklist: ['黑名单B'] });
  } finally {
    fetchStub.restore();
    doc.restore();
    resetClientState();
  }
});

test('pr16 D2: 预保存返回前已切换项目时只更新缓存且不继续后续请求', async () => {
  resetClientState();
  const projA = baseProject({
    id: 'pA',
    shots: [{ id: 's1', role: '开场', seconds: 3, visualCn: '画面', voiceover: '口播', cameraHint: '', onScreenText: '' }],
  });
  const projB = baseProject({ id: 'pB', productName: '项目B' });
  state.projects = [projA, projB];
  state.currentProject = projA;
  const { container, elements, doc } = setupStep2Dom(projA);
  const renderCounter = installRenderCounter();
  const putDeferred = deferred();
  let putSent = false;
  const fetchStub = createFetchStub(async (call) => {
    if (call.method === 'PUT' && call.url === '/api/projects/pA') {
      putSent = true;
      await putDeferred.promise;
      return { project: { ...projA, ...call.body, title: 'A-预保存后' } };
    }
    if (call.method === 'POST' && call.url === '/api/projects/pA/shots') {
      return { project: { ...projA, shots: [...projA.shots, { id: 'new', role: '新增', seconds: 4 }] } };
    }
    return { ok: false, status: 404, body: { error: 'unexpected' } };
  });
  try {
    renderStep2(container, projA);
    const promise = elements.addShotBtn.listeners.click[0]({ target: elements.addShotBtn });
    await flushAsync();
    assert.equal(putSent, true, '应已发出预保存');
    state.currentProject = projB;
    putDeferred.resolve();
    await promise;
    assert.equal(fetchStub.calls.length, 1, '切走后不应继续 POST 新增分镜');
    assert.equal(state.currentProject.id, 'pB', '不应把 currentProject 改回 A');
    assert.equal(renderCounter.count, 0, '切走后不应 render 覆盖 B 的未保存输入');
    assert.equal(state.projects.find((p) => p.id === 'pA').title, 'A-预保存后', '返回的项目应 upsert 进列表缓存');
  } finally {
    fetchStub.restore();
    renderCounter.restore();
    doc.restore();
    resetClientState();
  }
});

test('pr16 D2: 业务请求返回前已切换项目时只更新缓存不跳回旧项目', async () => {
  resetClientState();
  const projA = baseProject({
    id: 'pA',
    compliance: { passed: false, score: 50, hits: [{ word: '第一', category: '极限词', suggestion: '好物' }] },
  });
  const projB = baseProject({ id: 'pB', productName: '项目B' });
  state.projects = [projA, projB];
  state.currentProject = projA;
  const { container, elements, doc } = setupStep2Dom(projA);
  const renderCounter = installRenderCounter();
  const fixDeferred = deferred();
  const fixedProject = { ...projA, title: 'A-已改写', compliance: { passed: true, score: 100, hits: [] } };
  const fetchStub = createFetchStub(async (call) => {
    if (call.method === 'PUT' && call.url === '/api/projects/pA') {
      return { project: { ...projA, ...call.body, title: 'A-已保存' } };
    }
    if (call.method === 'POST' && call.url === '/api/projects/pA/compliance-fix') {
      await fixDeferred.promise;
      return { project: fixedProject };
    }
    return { ok: false, status: 404, body: { error: 'unexpected' } };
  });
  try {
    renderStep2(container, projA);
    const promise = elements.fixComplianceBtn.listeners.click[0]({ target: elements.fixComplianceBtn });
    await flushAsync();
    assert.equal(fetchStub.calls.length, 2, '预保存后应发出 compliance-fix');
    state.currentProject = projB;
    fixDeferred.resolve();
    await promise;
    assert.equal(state.currentProject.id, 'pB');
    assert.equal(renderCounter.count, 0);
    const cachedA = state.projects.find((p) => p.id === 'pA');
    assert.equal(cachedA.title, 'A-已改写');
    assert.equal(cachedA.compliance.passed, true);
  } finally {
    fetchStub.restore();
    renderCounter.restore();
    doc.restore();
    resetClientState();
  }
});

test('pr16 D3: Step2 写操作进行中阻止重复触发并禁用相关按钮', async () => {
  resetClientState();
  const proj = baseProject({
    id: 'p1',
    shots: [
      { id: 's1', role: '开场', seconds: 3, visualCn: '画面1', voiceover: '口播1', cameraHint: '', onScreenText: '' },
      { id: 's2', role: '收尾', seconds: 4, visualCn: '画面2', voiceover: '口播2', cameraHint: '', onScreenText: '' },
    ],
  });
  state.currentProject = proj;
  state.projects = [proj];
  const { container, elements, doc } = setupStep2Dom(proj);
  let putCount = 0;
  let postCount = 0;
  const firstPut = deferred();
  const fetchStub = createFetchStub(async (call) => {
    if (call.method === 'PUT' && call.url === '/api/projects/p1') {
      putCount += 1;
      if (putCount === 1) await firstPut.promise;
      return { project: { ...proj, ...call.body } };
    }
    if (call.method === 'POST' && call.url === '/api/projects/p1/shots') {
      postCount += 1;
      const savedProject = state.currentProject || proj;
      return {
        project: {
          ...savedProject,
          shots: [...(savedProject.shots || []), { id: `new_${postCount}`, role: '新增', seconds: 4 }],
        },
      };
    }
    return { ok: false, status: 404, body: { error: 'unexpected' } };
  });
  try {
    renderStep2(container, proj);
    const click = elements.addShotBtn.listeners.click[0];
    const first = click({ target: elements.addShotBtn });
    const second = click({ target: elements.addShotBtn });
    await flushAsync();
    assert.equal(putCount, 1, '双击只应发出一次预保存');
    assert.equal(postCount, 0, '预保存未完成前不应发出新增请求');

    // 进行中渲染应禁用相关按钮
    const pendingContainer = makeStep2Container({ cards: [], delButtons: [], shotInputs: [] });
    renderStep2(pendingContainer, proj);
    assert.match(pendingContainer.innerHTML, /id="addShotBtn" disabled/);
    assert.match(pendingContainer.innerHTML, /id="saveShotsBtn" disabled/);
    assert.match(pendingContainer.innerHTML, /id="saveComplianceListsBtn" disabled/);
    assert.match(pendingContainer.innerHTML, /data-del-shot="s2"[^>]* disabled/);

    firstPut.resolve();
    await Promise.all([first, second]);
    assert.equal(putCount, 1);
    assert.equal(postCount, 1);

    // finally 释放后可以再次操作
    await click({ target: elements.addShotBtn });
    assert.equal(putCount, 2);
    assert.equal(postCount, 2);
  } finally {
    fetchStub.restore();
    doc.restore();
    resetClientState();
  }
});

test('pr16 D5: 作品筛选与卡片状态统一使用非终态在飞判定', async () => {
  assert.equal(deriveProjectStatus({ id: 'p1', latestJobId: 'j1' }, [{ id: 'j1', projectId: 'p1', status: 'queued' }]), 'running');
  assert.equal(deriveProjectStatus({ id: 'p1', latestJobId: 'j1' }, [{ id: 'j1', projectId: 'p1', status: 'pending' }]), 'running');
  assert.equal(projectStatusText({ id: 'p1', latestJobId: 'j1' }, [{ id: 'j1', projectId: 'p1', status: 'queued', progress: 37 }]), '生成中 37%');
  assert.equal(deriveProjectStatus({ id: 'p1', outputVideo: { url: '/a.mp4' } }, []), 'done');
  assert.equal(projectStatusText({ id: 'p1', outputVideo: { url: '/a.mp4' } }, []), '已完成');
  assert.equal(deriveProjectStatus({ id: 'p1', latestJobId: 'jf' }, [{ id: 'jf', projectId: 'p1', status: 'failed' }]), 'failed');
  assert.equal(projectStatusText({ id: 'p1', latestJobId: 'jf' }, [{ id: 'jf', projectId: 'p1', status: 'failed' }]), '需处理');
  assert.equal(deriveProjectStatus({ id: 'p_empty' }, []), 'draft');
  assert.equal(projectStatusText({ id: 'p_empty' }, []), '草稿');

  resetClientState();
  const proj = { id: 'p1', title: '待定项目', productName: '商品', sceneId: 'template', latestJobId: 'j1' };
  state.projects = [proj];
  state.jobs = [{ id: 'j1', projectId: 'p1', status: 'queued', progress: 37 }];
  const doc = installFakeDocument({});
  try {
    state.worksFilter = { q: '', scene: '', platform: '', status: 'draft', campaignId: '' };
    const draftRoot = makeWorksRoot();
    renderWorks(draftRoot);
    assert.ok(!draftRoot.innerHTML.includes('待定项目'), 'queued 项目不应命中草稿筛选');
    assert.ok(draftRoot.innerHTML.includes('当前筛选条件下没有作品'));

    state.worksFilter = { q: '', scene: '', platform: '', status: 'running', campaignId: '' };
    const runningRoot = makeWorksRoot();
    renderWorks(runningRoot);
    assert.ok(runningRoot.innerHTML.includes('待定项目'));
    assert.ok(runningRoot.innerHTML.includes('生成中 37%'));
  } finally {
    doc.restore();
    resetClientState();
  }
});

test('pr16 D6: 项目列表为空时即使残留筛选也显示无作品空态', async () => {
  resetClientState();
  const doc = installFakeDocument({});
  try {
    state.projects = [];
    state.worksFilter = { q: '', scene: '', platform: '', status: 'draft', campaignId: '' };
    const emptyRoot = makeWorksRoot();
    renderWorks(emptyRoot);
    assert.ok(emptyRoot.innerHTML.includes('还没有带货作品'));
    assert.ok(!emptyRoot.innerHTML.includes('当前筛选条件下没有作品'));

    state.projects = [{ id: 'p1', title: '项目一', productName: '商品', sceneId: 'template' }];
    state.worksFilter = { q: '不存在的关键词', scene: '', platform: '', status: '', campaignId: '' };
    const filteredRoot = makeWorksRoot();
    renderWorks(filteredRoot);
    assert.ok(filteredRoot.innerHTML.includes('当前筛选条件下没有作品'));
    assert.ok(!filteredRoot.innerHTML.includes('还没有带货作品'));
  } finally {
    doc.restore();
    resetClientState();
  }
});

test('pr16 D7: 小数秒与超过 15 秒在预览和保存中不被取整或封顶', async () => {
  assert.equal(normalizeShotSeconds(2.4), 2.4);
  assert.equal(normalizeShotSeconds('2.5'), 2.5);
  assert.equal(normalizeShotSeconds(20), 20);
  assert.equal(normalizeShotSeconds(''), 3);
  assert.equal(normalizeShotSeconds('', 2.4), 2.4);
  assert.equal(normalizeShotSeconds('abc', 20), 20);
  assert.equal(normalizeShotSeconds(0.5), 1);
  for (const seconds of [2.4, 20]) {
    assert.deepEqual(estimatePacing('好'.repeat(10), seconds), evaluateShotPacing('好'.repeat(10), seconds));
  }
  assert.equal(estimatePacing('好'.repeat(10), 2.4).status, 'tight');
  assert.equal(estimatePacing('好'.repeat(10), 20).status, 'ok');

  resetClientState();
  const proj = baseProject({
    id: 'p1',
    shots: [
      { id: 'shot_1', role: '开场', seconds: 2.4, visualCn: '画面1', voiceover: '好'.repeat(10), cameraHint: '', onScreenText: '' },
      { id: 'shot_2', role: '收尾', seconds: 20, visualCn: '画面2', voiceover: '好'.repeat(10), cameraHint: '', onScreenText: '' },
    ],
  });
  state.currentProject = proj;
  state.projects = [proj];
  const { container, cards, elements, doc } = setupStep2Dom(proj);
  const fetchStub = createFetchStub((call) => {
    if (call.method === 'PUT' && call.url === '/api/projects/p1') {
      return { project: { ...proj, ...call.body } };
    }
    return { ok: false, status: 404, body: { error: 'unexpected' } };
  });
  try {
    renderStep2(container, proj);
    assert.ok(container.innerHTML.includes('合计 22.4s · 20 字'), '初始合计应保留小数秒且不封顶');
    assert.ok(container.innerHTML.includes('pacing-badge tight'), '初始 2.4s 镜徽章应为 tight');
    await cards[0].fields['.shot-voice'].input();
    assert.ok(cards[0].badge.outerHTML.includes('pacing-badge tight'), '2.4s 预览应保持 tight，不被取整为 2s');
    assert.equal(elements.shotsSummaryChip.textContent, '合计 22.4s · 20 字');
    await elements.saveShotsBtn.click();
    const put = fetchStub.calls.find((c) => c.method === 'PUT');
    assert.ok(put, '应发出预保存 PUT');
    assert.equal(put.body.shots[0].seconds, 2.4);
    assert.equal(put.body.shots[1].seconds, 20);
  } finally {
    fetchStub.restore();
    doc.restore();
    resetClientState();
  }
});

test('pr16 D8: 批量渲染仅补充缺失作业，不覆盖已到达的 SSE 作业状态', async () => {
  resetClientState();
  const btn = makeElement();
  const doc = installFakeDocument({ renderCampaignBatchBtn: btn });
  const p1 = { id: 'p1', title: '项目一', productName: '商品', sceneId: 'template', latestJobId: 'j1' };
  const p2 = { id: 'p2', title: '项目二', productName: '商品', sceneId: 'template' };
  state.projects = [p1, p2];
  state.jobs = [{ id: 'j1', projectId: 'p1', status: 'failed', progress: 100, error: '失败原因' }];
  state.lastCampaign = {
    productName: '战役',
    createdCount: 2,
    items: [{ projectId: 'p1', title: '项目一' }, { projectId: 'p2', title: '项目二' }],
  };
  const fetchStub = createFetchStub((call) => {
    if (call.method === 'POST' && call.url === '/api/projects/p1/generate-video') {
      return { job: { id: 'j1', projectId: 'p1', status: 'running', progress: 10 } };
    }
    if (call.method === 'POST' && call.url === '/api/projects/p2/generate-video') {
      return { job: { id: 'j2', projectId: 'p2', status: 'running', progress: 10 } };
    }
    return { ok: false, status: 404, body: { error: 'unexpected' } };
  });
  try {
    const root = makeWorksRoot();
    renderWorks(root);
    const handler = btn.listeners.click[0];
    await handler({ target: btn });
    const j1 = state.jobs.find((j) => j.id === 'j1');
    assert.equal(j1.status, 'failed', '已存在作业（SSE 已更新为 failed）不应被 HTTP 初始快照覆盖');
    assert.equal(j1.progress, 100);
    assert.equal(state.jobs.find((j) => j.id === 'j2')?.status, 'running', '缺失作业应加入缓存');
    assert.equal(state.projects.find((p) => p.id === 'p1').latestJobId, 'j1');
    assert.equal(state.projects.find((p) => p.id === 'p2').latestJobId, 'j2');
    assert.equal(state.busyAction, '');
    assert.equal(fetchStub.calls.length, 2);
  } finally {
    fetchStub.restore();
    doc.restore();
    resetClientState();
  }
});

test('pr16 B10: 空字符串合规建议渲染为「建议删除该词」', async () => {
  resetClientState();
  const proj = baseProject({
    id: 'p1',
    compliance: {
      passed: false,
      score: 60,
      hits: [
        { word: 'badword', category: '自定义黑名单', suggestion: '' },
        { word: '第一', category: '极限词', suggestion: '好物' },
        { word: '顶级', category: '极限词', suggestion: null },
      ],
    },
  });
  state.currentProject = proj;
  const { container, doc } = setupStep2Dom(proj);
  try {
    renderStep2(container, proj);
    assert.ok(container.innerHTML.includes('「badword」(自定义黑名单) → 建议删除该词'));
    assert.ok(container.innerHTML.includes('「顶级」(极限词) → 建议删除该词'));
    assert.ok(container.innerHTML.includes('「第一」(极限词) → 建议改：好物'));
    assert.ok(!/「(?:badword|顶级)」\([^)]*\) → 建议改：/.test(container.innerHTML));
  } finally {
    doc.restore();
    resetClientState();
  }
});

test('pr16 M9: 指标回填表单包含 GMV，留空不传旧值保留，填 0 传 0', async () => {
  const step3Src = await readFile(clientPath('views-step3.js'), 'utf8');
  assert.ok(step3Src.includes('id="metricsGmv"'));
  assert.ok(step3Src.includes('GMV（元）'));
  assert.match(step3Src, /<input[^>]*id="metricsGmv"[^>]*value="\$\{esc\(m\.gmv \?\? ''\)\}"/);
  const saveMetricsBlock = sliceBetween(step3Src, "document.getElementById('saveMetricsBtn')", "document.getElementById('cloneWinnerBtn')");
  assert.ok(saveMetricsBlock.includes("const gmvRaw = String(document.getElementById('metricsGmv')?.value ?? '').trim();"));
  assert.ok(saveMetricsBlock.includes("if (gmvRaw !== '')"));
  assert.ok(saveMetricsBlock.includes('body.gmv = gmvVal;'));
  assert.ok(saveMetricsBlock.indexOf("if (gmvRaw !== '')") < saveMetricsBlock.indexOf("apiFetch(`/api/projects/${proj.id}/metrics`"));

  const { normalizeMetrics } = await import('../miniapp/node/metrics.mjs');
  const prev = normalizeMetrics({ impressions: 1000, retention3s: 30, ctr: 2, orders: 5, gmv: 500 }, null);
  assert.equal(prev.gmv, 500);
  assert.equal(normalizeMetrics({ impressions: 1000, retention3s: 30, ctr: 2, orders: 5 }, prev).gmv, 500);
  assert.equal(normalizeMetrics({ impressions: 1000, retention3s: 30, ctr: 2, orders: 5, gmv: 0 }, prev).gmv, 0);
});

test('pr16 D9: buildMetricsPayload 与 Step3 保存请求体运行期验证 GMV 0 与空串', async () => {
  const empty = buildMetricsPayload({ impressions: '100', retention3s: '30', ctr: '2', orders: '5', gmv: '', winningVariantTag: '' });
  assert.equal('gmv' in empty, false);
  assert.equal(empty.impressions, 100);
  assert.equal(empty.retention3s, 30);
  assert.equal(empty.ctr, 2);
  assert.equal(empty.orders, 5);

  const zero = buildMetricsPayload({ impressions: '100', gmv: '0' });
  assert.equal(zero.gmv, 0);
  assert.equal(typeof zero.gmv, 'number');
  assert.equal(buildMetricsPayload({ gmv: '2999.5' }).gmv, 2999.5);
  const invalid = buildMetricsPayload({ gmv: 'abc' });
  assert.equal('gmv' in invalid, false);
  const whitespace = buildMetricsPayload({ gmv: '   ' });
  assert.equal('gmv' in whitespace, false);
  assert.equal(buildMetricsPayload({ gmv: '-5' }).gmv, -5);

  resetClientState();
  const proj = baseProject({ id: 'p1', metrics: null });
  const elements = {
    saveMetricsBtn: makeElement(),
    metricsGmv: makeElement({ value: '' }),
    metricsImpressions: makeElement({ value: '1000' }),
    metricsRetention3s: makeElement({ value: '30' }),
    metricsCtr: makeElement({ value: '2' }),
    metricsOrders: makeElement({ value: '5' }),
    metricsWinnerVariant: makeElement({ value: 'A' }),
  };
  const doc = installFakeDocument(elements);
  const fetchStub = createFetchStub((call) => {
    if (call.method === 'PUT' && call.url === '/api/projects/p1/metrics') {
      return { project: { ...proj }, metrics: { score: 80 } };
    }
    return { ok: false, status: 404, body: { error: 'unexpected' } };
  });
  try {
    const container = { innerHTML: '', querySelectorAll() { return []; }, querySelector() { return null; } };
    renderStep3(container, proj);
    const click = elements.saveMetricsBtn.listeners.click[0];
    await click({ target: elements.saveMetricsBtn });
    let body = fetchStub.calls.at(-1).body;
    assert.equal('gmv' in body, false, 'GMV 留空时请求体不应带 gmv');
    elements.metricsGmv.value = '0';
    await click({ target: elements.saveMetricsBtn });
    body = fetchStub.calls.at(-1).body;
    assert.equal(body.gmv, 0);
    assert.equal(typeof body.gmv, 'number');
    elements.metricsGmv.value = 'abc';
    await click({ target: elements.saveMetricsBtn });
    body = fetchStub.calls.at(-1).body;
    assert.equal('gmv' in body, false, '非法 GMV 不应下发，以保留旧值');
  } finally {
    fetchStub.restore();
    doc.restore();
    resetClientState();
  }
});

test('pr16 L4: Autopilot 勾选超过 4 个场景会提示并阻止提交', async () => {
  assert.equal(MAX_AUTOPILOT_SCENES, 4);
  assert.equal(autopilotSceneError(['a', 'b', 'c', 'd']), '');
  assert.equal(autopilotSceneError(['a', 'b', 'c', 'd', 'e']), '最多选择 4 个场景');
  assert.equal(autopilotSceneError([]), '请至少勾选 1 个带货场景');
  assert.equal(autopilotSceneError(null), '请至少勾选 1 个带货场景');

  const worksSrc = await readFile(clientPath('views-works.js'), 'utf8');
  assert.ok(!worksSrc.includes('.slice(0, 4)'));
  const changeBlock = sliceBetween(worksSrc, "root.querySelectorAll('.ap-scene-check')", "document.getElementById('launchAutopilotBtn')");
  assert.ok(changeBlock.includes('MAX_AUTOPILOT_SCENES'));
  assert.ok(changeBlock.includes('toast(autopilotSceneError(checked)'));
  assert.ok(changeBlock.indexOf('state.autopilotDraft.sceneIds = checked;') < changeBlock.indexOf('MAX_AUTOPILOT_SCENES'));

  const launchBlock = sliceBetween(worksSrc, "document.getElementById('launchAutopilotBtn')", "document.getElementById('renderCampaignBatchBtn')");
  const guardIdx = launchBlock.indexOf('sceneIds.length > MAX_AUTOPILOT_SCENES');
  const requestIdx = launchBlock.indexOf('/api/autopilot/campaign');
  assert.ok(guardIdx > 0 && guardIdx < requestIdx);
  assert.ok(launchBlock.slice(guardIdx, requestIdx).includes('autopilotSceneError(sceneIds)'));
  assert.ok(!launchBlock.includes('.slice(0, 4)'));
});

test('pr16 L4: 镜头秒数输入实时更新节奏徽章与合计时长', async () => {
  const step2Src = await readFile(clientPath('views-step2.js'), 'utf8');
  assert.ok(step2Src.includes('id="shotsSummaryChip"'));
  assert.ok(step2Src.includes('.shot-voice, .shot-seconds'));
  assert.ok(step2Src.includes('const refreshPacingPreview = () => {'));
  assert.ok(step2Src.includes('const seconds = secondsOfCard(card, idx);'));
  assert.ok(step2Src.includes('const pacing = estimatePacing(voiceover, seconds);'));
  assert.ok(step2Src.includes('summaryChip.textContent ='));
  assert.ok(!step2Src.includes('const seconds = Number(shots[idx]?.seconds) || 3;'));
  assert.ok(!step2Src.includes("container.querySelectorAll('.shot-voice')"));
  assert.ok(!step2Src.includes('Math.min(15, Math.round(secVal))'));
  assert.ok(step2Src.includes('const secondsOfCard = (card, idx) => normalizeShotSeconds('));

  const text = '好'.repeat(20);
  assert.equal(estimatePacing(text, 3).status, 'overflow');
  assert.equal(estimatePacing(text, 6).status, 'ok');
});

/* ------------------------------------------------------------------ */
/* 第三轮复审 U1-U10 回归                                              */
/* ------------------------------------------------------------------ */

test('pr16 U1: 开始生成接入包装器，双击只发一次请求，切项目不污染 latestJobId', async () => {
  resetClientState();
  const projA = baseProject({
    id: 'pA',
    tier: 'token_plan',
    shots: [
      { id: 's1', role: '开场', seconds: 3, visualCn: '画面A', voiceover: '口播A', cameraHint: '', onScreenText: '' },
      { id: 's2', role: '收尾', seconds: 4, visualCn: '画面B', voiceover: '口播B', cameraHint: '', onScreenText: '' },
    ],
  });
  const projB = baseProject({ id: 'pB', productName: '项目B' });
  state.projects = [projA, projB];
  state.currentProject = projA;
  const { container, elements, doc } = setupStep2Dom(projA, { blocklistText: '新黑词' });
  const renderCounter = installRenderCounter();
  const generateDeferred = deferred();
  const putBodies = [];
  let postCount = 0;
  const fetchStub = createFetchStub(async (call) => {
    if (call.method === 'PUT' && call.url === '/api/projects/pA') {
      putBodies.push(call.body);
      return { project: { ...projA, ...call.body } };
    }
    if (call.method === 'POST' && call.url === '/api/projects/pA/generate-video') {
      postCount += 1;
      await generateDeferred.promise;
      return { job: { id: 'job_A', projectId: 'pA', status: 'queued' } };
    }
    return { ok: false, status: 404, body: { error: 'unexpected' } };
  });
  try {
    renderStep2(container, projA);
    const click = elements.startVideoBtn.listeners.click[0];
    const first = click({ target: elements.startVideoBtn });
    const second = click({ target: elements.startVideoBtn });
    await flushAsync();
    assert.equal(putBodies.length, 1, '双击只应预保存一次');
    assert.equal(postCount, 1, '双击只应发起一次生成请求');
    assert.ok(Array.isArray(putBodies[0].shots) && putBodies[0].postProduction, '预保存应包含分镜与后期配置');
    assert.deepEqual(putBodies[0].complianceConfig, { allowlist: [], blocklist: ['新黑词'] });

    // 进行中渲染应禁用开始生成按钮并锁定容器
    const pendingContainer = makeStep2Container();
    renderStep2(pendingContainer, projA);
    assert.match(pendingContainer.innerHTML, /id="startVideoBtn" disabled/);
    assert.equal(pendingContainer.inert, true);
    assert.equal(pendingContainer.classList.contains('step2-locked'), true);

    state.currentProject = projB;
    generateDeferred.resolve();
    await Promise.all([first, second]);
    assert.equal(state.currentProject.id, 'pB');
    assert.equal(state.currentProject.latestJobId, undefined, '不应把 A 的作业写入当前项目 B');
    assert.equal(state.step, 2, '切项目后不应跳转步骤');
    assert.equal(renderCounter.count, 0, '切项目后不应 render');
    assert.equal(state.jobs.find((j) => j.id === 'job_A')?.projectId, 'pA', '返回的作业应写入缓存');
    assert.equal(state.projects.find((p) => p.id === 'pB').latestJobId, undefined);
    assert.equal(container.inert, false, '结束后解除容器锁定');
  } finally {
    fetchStub.restore();
    renderCounter.restore();
    doc.restore();
    resetClientState();
  }
});

test('pr16 U1: 开始生成成功后写入 latestJobId 并跳转步骤 3', async () => {
  resetClientState();
  const proj = baseProject({ id: 'p1', tier: 'token_plan' });
  state.currentProject = proj;
  state.projects = [proj];
  const { container, elements, doc } = setupStep2Dom(proj);
  const renderCounter = installRenderCounter();
  const fetchStub = createFetchStub((call) => {
    if (call.method === 'PUT' && call.url === '/api/projects/p1') {
      return { project: { ...proj, ...call.body } };
    }
    if (call.method === 'POST' && call.url === '/api/projects/p1/generate-video') {
      return { job: { id: 'job_1', projectId: 'p1', status: 'queued' } };
    }
    return { ok: false, status: 404, body: { error: 'unexpected' } };
  });
  try {
    renderStep2(container, proj);
    await elements.startVideoBtn.click();
    assert.equal(state.step, 3);
    assert.equal(state.currentProject.latestJobId, 'job_1');
    assert.equal(state.jobs.find((j) => j.id === 'job_1')?.projectId, 'p1');
    assert.equal(renderCounter.count, 1, '跳转后由包装器统一渲染一次');
    assert.equal(container.inert, false);
  } finally {
    fetchStub.restore();
    renderCounter.restore();
    doc.restore();
    resetClientState();
  }
});

test('pr16 U2: 编辑态不再跳过渲染，新增分镜后页面与服务端一致', async () => {
  resetClientState();
  const proj = baseProject({
    id: 'p1',
    shots: [
      { id: 's1', role: '开场', seconds: 3, visualCn: '画面1', voiceover: '口播1', cameraHint: '', onScreenText: '' },
      { id: 's2', role: '收尾', seconds: 4, visualCn: '画面2', voiceover: '口播2', cameraHint: '', onScreenText: '' },
    ],
  });
  state.currentProject = proj;
  state.projects = [proj];
  const { container, cards, elements, doc } = setupStep2Dom(proj);
  let renders = 0;
  registerRenderer(() => {
    renders += 1;
    if (state.currentProject) renderStep2(container, state.currentProject);
  });
  const fetchStub = createFetchStub((call) => {
    if (call.method === 'PUT' && call.url === '/api/projects/p1') {
      return { project: { ...state.currentProject, ...call.body } };
    }
    if (call.method === 'POST' && call.url === '/api/projects/p1/shots') {
      const base = state.currentProject;
      return {
        project: {
          ...base,
          shots: [...(base.shots || []), { id: 's3', role: '新增分镜', seconds: 4, visualCn: '', voiceover: '', cameraHint: '', onScreenText: '' }],
        },
      };
    }
    return { ok: false, status: 404, body: { error: 'unexpected' } };
  });
  try {
    renderStep2(container, proj);
    const activeTextarea = cards[0].fields['.shot-voice'];
    activeTextarea.tagName = 'TEXTAREA';
    doc.document.activeElement = activeTextarea;
    await elements.addShotBtn.click();
    assert.ok(renders >= 1, '焦点在输入框时结构变更也必须渲染');
    assert.equal((container.innerHTML.match(/data-shot-idx=/g) || []).length, 3, '渲染后应显示 3 张分镜卡片');
    assert.ok(container.innerHTML.includes('第 3 镜'));
    assert.equal(state.currentProject.shots.length, 3);

    // 后续保存基于最新 3 镜，而不是旧 DOM 的 2 镜
    const beforeCalls = fetchStub.calls.length;
    const freshSave = elements.saveShotsBtn.listeners.click.at(-1);
    await freshSave({ target: elements.saveShotsBtn });
    const lastPut = fetchStub.calls.slice(beforeCalls).find((c) => c.method === 'PUT');
    assert.ok(lastPut);
    assert.equal(lastPut.body.shots.length, 3, '后续保存不应把新增的分镜覆盖删除');
  } finally {
    registerRenderer(null);
    fetchStub.restore();
    doc.restore();
    resetClientState();
  }
});

test('pr16 U3: pending 期间渲染的 disabled 按钮在完成后恢复可用', async () => {
  resetClientState();
  const proj = baseProject({ id: 'p1' });
  state.currentProject = proj;
  state.projects = [proj];
  const { container, cards, elements, doc } = setupStep2Dom(proj);
  const saveDeferred = deferred();
  const fetchStub = createFetchStub(async (call) => {
    if (call.method === 'PUT' && call.url === '/api/projects/p1') {
      await saveDeferred.promise;
      return { project: { ...proj, ...call.body } };
    }
    return { ok: false, status: 404, body: { error: 'unexpected' } };
  });
  let renders = 0;
  registerRenderer(() => {
    renders += 1;
    renderStep2(container, state.currentProject || proj);
  });
  try {
    renderStep2(container, proj);
    const click = elements.saveShotsBtn.listeners.click[0];
    const promise = click({ target: elements.saveShotsBtn });
    await flushAsync();
    assert.equal(container.inert, true);
    assert.equal(container.classList.contains('step2-locked'), true);

    // 模拟 pending 期间 SSE 触发重渲染：按钮呈 disabled
    renderStep2(container, proj);
    assert.match(container.innerHTML, /id="saveShotsBtn" disabled/);
    assert.match(container.innerHTML, /id="startVideoBtn" disabled/);

    // 用户焦点仍停留在输入框（旧实现会跳过 render 导致按钮永久禁用）
    const activeTextarea = cards[0].fields['.shot-voice'];
    activeTextarea.tagName = 'TEXTAREA';
    doc.document.activeElement = activeTextarea;
    saveDeferred.resolve();
    await promise;

    assert.ok(renders >= 1, 'DOM 在 pending 期间被重建，完成后应渲染同步按钮状态');
    assert.equal(container.inert, false, '容器解除 inert');
    assert.ok(!/id="saveShotsBtn" disabled/.test(container.innerHTML), '保存按钮应恢复可用');
    assert.ok(!/id="startVideoBtn" disabled/.test(container.innerHTML), '开始生成按钮应恢复可用');
    assert.ok(!/id="regenScriptBtn" disabled/.test(container.innerHTML), '换一批灵感按钮应恢复可用');
    assert.ok(!/id="previewVoiceBtn" disabled/.test(container.innerHTML), '试听按钮应恢复可用');
    assert.equal(state.busyAction, '');
  } finally {
    registerRenderer(null);
    fetchStub.restore();
    doc.restore();
    resetClientState();
  }
});

test('pr16 U4: Step2 全局写保护覆盖其余异步操作，pending 期间全部渲染禁用', async () => {
  resetClientState();
  const proj = baseProject({
    id: 'p1',
    hooks: ['黄金开头：太值了', '第二开头'],
    outputVideo: { url: '/api/media/v.mp4' },
  });
  state.currentProject = proj;
  state.projects = [proj];
  const lockButtons = [makeElement({ dataset: { lockSlot: 'first' } })];
  const uploadEl = makeElement({ files: [] });
  const { container, hookButtons, elements, doc } = setupStep2Dom(proj, {
    lockButtons,
    elements: {
      ...makePostProductionElements(),
      regenScriptBtn: makeElement(),
      startVideoBtn: makeElement(),
      extractCoverFrameBtn: makeElement(),
      previewVoiceBtn: makeElement(),
      askAgentBtn: makeElement(),
      ppCustomBgmInput: uploadEl,
      ppWatermarkInput: makeElement({ files: [] }),
    },
  });
  const firstPut = deferred();
  const fetchStub = createFetchStub(async (call) => {
    if (call.method === 'PUT' && call.url === '/api/projects/p1') {
      await firstPut.promise;
      return { project: { ...proj, ...call.body } };
    }
    if (call.method === 'POST' && call.url === '/api/projects/p1/shots') {
      const base = state.currentProject;
      return { project: { ...base, shots: [...(base.shots || []), { id: 's2', role: '新增', seconds: 4 }] } };
    }
    return { ok: false, status: 404, body: { error: 'unexpected' } };
  });
  try {
    renderStep2(container, proj);
    const addPromise = elements.addShotBtn.listeners.click[0]({ target: elements.addShotBtn });
    await flushAsync();
    assert.equal(fetchStub.calls.length, 1, '只有首个新增分镜请求的预保存');

    // pending 期间所有可写控件在渲染结果中应为禁用/不可点击
    const pendingContainer = makeStep2Container({ hookButtons, lockButtons });
    renderStep2(pendingContainer, proj);
    assert.match(pendingContainer.innerHTML, /id="startVideoBtn" disabled/);
    assert.match(pendingContainer.innerHTML, /id="regenScriptBtn" disabled/);
    assert.match(pendingContainer.innerHTML, /id="extractCoverFrameBtn"[^>]*disabled/);
    assert.match(pendingContainer.innerHTML, /id="previewVoiceBtn"[^>]*disabled/);
    assert.match(pendingContainer.innerHTML, /id="askAgentBtn"[^>]*disabled/);
    assert.match(pendingContainer.innerHTML, /data-lock-slot="first" disabled/);
    assert.match(pendingContainer.innerHTML, /data-hook="0" aria-disabled="true"/);

    uploadEl.files = [{ name: 'bgm.mp3' }];
    const blockedCalls = [
      elements.startVideoBtn.listeners.click[0]({ target: elements.startVideoBtn }),
      elements.regenScriptBtn.listeners.click[0]({ target: elements.regenScriptBtn }),
      hookButtons[0].listeners.click[0]({ target: hookButtons[0] }),
      lockButtons[0].listeners.click[0]({ target: lockButtons[0] }),
      elements.extractCoverFrameBtn.listeners.click[0]({ target: elements.extractCoverFrameBtn }),
      elements.previewVoiceBtn.listeners.click[0]({ target: elements.previewVoiceBtn }),
      elements.askAgentBtn.listeners.click[0]({ target: elements.askAgentBtn }),
      uploadEl.listeners.change[0]({ target: uploadEl }),
    ];
    await Promise.all(blockedCalls);
    assert.equal(fetchStub.calls.length, 1, 'pending 期间所有后续操作都必须被全局写保护拦截');

    firstPut.resolve();
    await addPromise;
    assert.equal(fetchStub.calls.filter((c) => c.method === 'POST').length, 1);
    assert.equal(container.inert, false);
  } finally {
    fetchStub.restore();
    doc.restore();
    resetClientState();
  }
});

test('pr16 U5: 上传持久化使用 await 前捕获的后期快照，不受 DOM 卸载影响', async () => {
  resetClientState();
  const proj = baseProject({
    id: 'pA',
    postProduction: {
      subtitlesEnabled: true,
      subtitleStyle: 'yellow_stroke',
      badgeEnabled: true,
      bgmDucking: true,
      normalizeLoudness: true,
      coverCardEnabled: true,
    },
  });
  state.currentProject = proj;
  state.projects = [proj];
  const pp = makePostProductionElements({ ppSubtitleStyle: makeElement({ value: 'yellow_stroke' }) });
  const uploadEl = makeElement({ files: [] });
  const { container, elements, doc } = setupStep2Dom(proj, {
    elements: { ...pp, ppCustomBgmInput: uploadEl },
  });
  const renderCounter = installRenderCounter();
  const uploadDeferred = deferred();
  const fetchStub = createFetchStub(async (call) => {
    if (call.url.startsWith('/api/media/upload')) {
      await uploadDeferred.promise;
      return { media: { id: 'media_A_bgm', filename: 'bgm.mp3' } };
    }
    if (call.method === 'PUT' && call.url === '/api/projects/pA') {
      return { project: { ...proj, ...call.body } };
    }
    return { ok: false, status: 404, body: { error: 'unexpected' } };
  });
  try {
    renderStep2(container, proj);
    uploadEl.files = [{ name: 'bgm.mp3' }];
    const promise = uploadEl.listeners.change[0]({ target: uploadEl });
    await flushAsync();
    assert.equal(fetchStub.calls.length, 1, '应先行上传媒体');

    // 上传期间 DOM 被改动/卸载：后期复选框被清空，部分元素不存在
    pp.ppSubtitles.checked = false;
    pp.ppBadge.checked = false;
    pp.ppDucking.checked = false;
    pp.ppLoudnorm.checked = false;
    pp.ppCover.checked = false;
    doc.document.registry.delete('ppSubtitleStyle');
    uploadDeferred.resolve();
    await promise;

    const put = fetchStub.calls.find((c) => c.method === 'PUT');
    assert.ok(put, '上传完成后应持久化到发起上传的项目');
    assert.ok(put.url === '/api/projects/pA');
    assert.equal(put.body.postProduction.subtitlesEnabled, true, '应保留捕获时的后期开关');
    assert.equal(put.body.postProduction.badgeEnabled, true);
    assert.equal(put.body.postProduction.bgmDucking, true);
    assert.equal(put.body.postProduction.normalizeLoudness, true);
    assert.equal(put.body.postProduction.coverCardEnabled, true);
    assert.equal(put.body.postProduction.subtitleStyle, 'yellow_stroke');
    assert.equal(put.body.postProduction.customBgmMedia.id, 'media_A_bgm');
    assert.ok(put.body.complianceConfig, '上传持久化也必须携带 complianceConfig');
    assert.ok(Array.isArray(put.body.shots));
    assert.equal(renderCounter.count, 1);
    assert.equal(container.inert, false);
  } finally {
    fetchStub.restore();
    renderCounter.restore();
    doc.restore();
    resetClientState();
  }
});

test('pr16 U5: 上传返回前切换项目或离开 Step2 不写入目标项目也不渲染', async () => {
  resetClientState();
  const projA = baseProject({ id: 'pA' });
  const projB = baseProject({ id: 'pB', productName: '项目B' });
  state.projects = [projA, projB];
  state.currentProject = projA;
  const pp = makePostProductionElements();
  const uploadEl = makeElement({ files: [] });
  const { container, elements, doc } = setupStep2Dom(projA, {
    elements: { ...pp, ppCustomBgmInput: uploadEl },
  });
  const renderCounter = installRenderCounter();
  let uploadGate = deferred();
  let uploadCount = 0;
  const fetchStub = createFetchStub(async (call) => {
    if (call.url.startsWith('/api/media/upload')) {
      uploadCount += 1;
      await uploadGate.promise;
      return { media: { id: `media_${uploadCount}`, filename: 'bgm.mp3' } };
    }
    if (call.method === 'PUT') return { project: { ...state.currentProject, ...call.body } };
    return { ok: false, status: 404, body: { error: 'unexpected' } };
  });
  try {
    renderStep2(container, projA);
    uploadEl.files = [{ name: 'bgm.mp3' }];
    const first = uploadEl.listeners.change[0]({ target: uploadEl });
    await flushAsync();
    state.currentProject = projB;
    uploadGate.resolve();
    await first;
    assert.equal(fetchStub.calls.filter((c) => c.method === 'PUT').length, 0, '切项目后不应发起 PUT');
    assert.equal(state.currentProject.id, 'pB');
    assert.equal(renderCounter.count, 0, '切项目后不 render');
    assert.equal(container.inert, false);

    // 回到 A 后切到「我的作品」再让上传返回
    state.currentProject = projA;
    state.tab = 'workspace';
    uploadGate = deferred();
    uploadEl.files = [{ name: 'bgm2.mp3' }];
    const second = uploadEl.listeners.change[0]({ target: uploadEl });
    await flushAsync();
    state.tab = 'works';
    uploadGate.resolve();
    await second;
    assert.equal(fetchStub.calls.filter((c) => c.method === 'PUT').length, 0, '离开 Step2 后不应发起 PUT');
    assert.equal(state.currentProject, projA, '不应改动当前项目对象');
    assert.equal(renderCounter.count, 0, '离开 Step2 后不 render');
    assert.equal(container.inert, false);
  } finally {
    fetchStub.restore();
    renderCounter.restore();
    doc.restore();
    resetClientState();
  }
});

test('pr16 U6: await 返回前切到作品页不 render、不改 currentProject 与 step', async () => {
  resetClientState();
  const proj = baseProject({ id: 'pA' });
  state.currentProject = proj;
  state.projects = [proj];
  const { container, elements, doc } = setupStep2Dom(proj);
  const renderCounter = installRenderCounter();
  const saveDeferred = deferred();
  const fetchStub = createFetchStub(async (call) => {
    if (call.method === 'PUT' && call.url === '/api/projects/pA') {
      await saveDeferred.promise;
      return { project: { ...proj, ...call.body, title: '保存后标题' } };
    }
    return { ok: false, status: 404, body: { error: 'unexpected' } };
  });
  try {
    renderStep2(container, proj);
    const promise = elements.saveShotsBtn.listeners.click[0]({ target: elements.saveShotsBtn });
    await flushAsync();
    state.tab = 'works';
    const worksInput = makeElement({ tagName: 'INPUT' });
    worksInput.closest = () => null;
    doc.document.activeElement = worksInput;
    saveDeferred.resolve();
    await promise;

    assert.equal(renderCounter.count, 0, '切到作品页后不应重建作品页');
    assert.equal(state.currentProject, proj, '不应替换当前打开的项目引用');
    assert.equal(state.currentProject.title, undefined);
    assert.equal(state.step, 2);
    assert.equal(state.projects.find((p) => p.id === 'pA').title, '保存后标题', '返回项目应进入列表缓存');
  } finally {
    fetchStub.restore();
    renderCounter.restore();
    doc.restore();
    resetClientState();
  }
});

test('pr16 U6: 封面抽帧返回前切换项目只更新缓存不污染当前项目', async () => {
  resetClientState();
  const projA = baseProject({ id: 'pA', outputVideo: { url: '/api/media/v.mp4' } });
  const projB = baseProject({ id: 'pB', productName: '项目B' });
  state.projects = [projA, projB];
  state.currentProject = projA;
  const { container, elements, doc } = setupStep2Dom(projA, {
    elements: { ...makePostProductionElements(), extractCoverFrameBtn: makeElement() },
  });
  const renderCounter = installRenderCounter();
  const coverDeferred = deferred();
  const fetchStub = createFetchStub(async (call) => {
    if (call.method === 'POST' && call.url === '/api/projects/pA/cover-frame') {
      await coverDeferred.promise;
      return { project: { ...projA, coverTitle: '新封面' }, timestampSec: 1.2 };
    }
    return { ok: false, status: 404, body: { error: 'unexpected' } };
  });
  try {
    renderStep2(container, projA);
    const promise = elements.extractCoverFrameBtn.listeners.click[0]({ target: elements.extractCoverFrameBtn });
    await flushAsync();
    state.currentProject = projB;
    coverDeferred.resolve();
    await promise;
    assert.equal(state.currentProject.id, 'pB');
    assert.equal(renderCounter.count, 0);
    assert.equal(state.projects.find((p) => p.id === 'pA').coverTitle, '新封面', '返回的项目应更新列表缓存');
  } finally {
    fetchStub.restore();
    renderCounter.restore();
    doc.restore();
    resetClientState();
  }
});

test('pr16 U7: 试听禁用状态按当前项目推导，切项目不写入 A 的音频', async () => {
  resetClientState();
  const projA = baseProject({ id: 'pA' });
  const projB = baseProject({ id: 'pB', productName: '项目B' });
  state.projects = [projA, projB];
  state.currentProject = projA;
  const audioEl = makeElement({ src: '', style: {}, play() { return Promise.resolve(); } });
  const { container, elements, doc } = setupStep2Dom(projA, {
    elements: {
      ...makePostProductionElements(),
      previewVoiceBtn: makeElement(),
      voicePreviewAudio: audioEl,
    },
  });
  const renderCounter = installRenderCounter();
  const previewDeferred = deferred();
  const fetchStub = createFetchStub(async (call) => {
    if (call.method === 'POST' && call.url === '/api/tts/preview') {
      await previewDeferred.promise;
      return { audio: { url: '/api/media/a.mp3' } };
    }
    return { ok: false, status: 404, body: { error: 'unexpected' } };
  });
  try {
    renderStep2(container, projA);
    const promise = elements.previewVoiceBtn.listeners.click[0]({ target: elements.previewVoiceBtn });
    await flushAsync();
    assert.equal(container.inert, true);

    // pending 期间重渲染 A：按钮禁用且为合成中文案
    const pendingA = makeStep2Container();
    renderStep2(pendingA, projA);
    assert.match(pendingA.innerHTML, /id="previewVoiceBtn" type="button" disabled/);
    assert.ok(pendingA.innerHTML.includes('正在合成试听...'));

    // 切到 B 渲染：B 的试听按钮不受 A 的 pending 影响
    state.currentProject = projB;
    const containerB = makeStep2Container();
    renderStep2(containerB, projB);
    assert.ok(!/id="previewVoiceBtn"[^>]*disabled/.test(containerB.innerHTML), 'B 的试听按钮不应被 A 的 pending 禁用');
    assert.ok(containerB.innerHTML.includes('🔊 试听当前口播音色'));
    assert.equal(containerB.inert, false);

    previewDeferred.resolve();
    await promise;
    assert.equal(state.currentProject.id, 'pB');
    assert.equal(renderCounter.count, 0, '切项目后不 render');
    assert.equal(audioEl.src, '', 'A 的试听音频不应写入当前页试听控件');
    assert.equal(state.busyAction, '');

    const containerB2 = makeStep2Container();
    renderStep2(containerB2, projB);
    assert.ok(!/id="previewVoiceBtn"[^>]*disabled/.test(containerB2.innerHTML), 'pending 清理后试听按钮恢复可用');
  } finally {
    fetchStub.restore();
    renderCounter.restore();
    doc.restore();
    resetClientState();
  }
});

test('pr16 U7: 同项目 pending 重渲染后试听按钮恢复并把音频绑定到当前控件', async () => {
  resetClientState();
  const proj = baseProject({ id: 'pA' });
  state.currentProject = proj;
  state.projects = [proj];
  const audioEl = makeElement({ src: '', style: {}, play() { return Promise.resolve(); } });
  const { container, elements, doc } = setupStep2Dom(proj, {
    elements: {
      ...makePostProductionElements(),
      previewVoiceBtn: makeElement(),
      voicePreviewAudio: audioEl,
    },
  });
  let renders = 0;
  registerRenderer(() => {
    renders += 1;
    renderStep2(container, state.currentProject || proj);
  });
  const previewDeferred = deferred();
  const fetchStub = createFetchStub(async (call) => {
    if (call.method === 'POST' && call.url === '/api/tts/preview') {
      await previewDeferred.promise;
      return { audio: { url: '/api/media/a.mp3' } };
    }
    return { ok: false, status: 404, body: { error: 'unexpected' } };
  });
  try {
    renderStep2(container, proj);
    const promise = elements.previewVoiceBtn.listeners.click[0]({ target: elements.previewVoiceBtn });
    await flushAsync();
    renderStep2(container, proj);
    assert.match(container.innerHTML, /id="previewVoiceBtn" type="button" disabled/);
    previewDeferred.resolve();
    await promise;
    assert.ok(renders >= 1, '完成后应渲染一次恢复按钮');
    assert.ok(!/id="previewVoiceBtn"[^>]*disabled/.test(container.innerHTML));
    assert.equal(audioEl.src, '/api/media/a.mp3');
    assert.equal(container.inert, false);
    assert.equal(state.busyAction, '');
  } finally {
    registerRenderer(null);
    fetchStub.restore();
    doc.restore();
    resetClientState();
  }
});

test('pr16 U8: 开头卡片与锁品出图路径的 PUT 携带 shots/postProduction/complianceConfig', async () => {
  resetClientState();
  const proj = baseProject({
    id: 'p1',
    hooks: ['黄金开头：真的太好用了', '第二开头'],
  });
  state.currentProject = proj;
  state.projects = [proj];
  const lockButtons = [makeElement({ dataset: { lockSlot: 'first' } })];
  const { container, hookButtons, elements, doc } = setupStep2Dom(proj, {
    lockButtons,
    allowlistText: '旧白',
    blocklistText: '新黑',
    elements: { ...makePostProductionElements(), extractCoverFrameBtn: makeElement() },
  });
  const fetchStub = createFetchStub((call) => {
    if (call.method === 'PUT' && call.url === '/api/projects/p1') {
      return { project: { ...state.currentProject, ...call.body } };
    }
    if (call.method === 'POST' && call.url === '/api/projects/p1/lock-frame') {
      return { project: { ...state.currentProject, lockFrame: { url: '/api/media/lock.png' } } };
    }
    return { ok: false, status: 404, body: { error: 'unexpected' } };
  });
  try {
    renderStep2(container, proj);
    await hookButtons[0].listeners.click[0]({ target: hookButtons[0] });
    const hookPut = fetchStub.calls.find((c) => c.method === 'PUT');
    assert.ok(hookPut);
    assert.deepEqual(hookPut.body.complianceConfig, { allowlist: ['旧白'], blocklist: ['新黑'] });
    assert.ok(hookPut.body.postProduction, '开头卡片路径也应携带 postProduction');
    assert.equal(hookPut.body.selectedHookIndex, 0);
    assert.equal(hookPut.body.shots[0].voiceover, '真的太好用了');

    const beforeLock = fetchStub.calls.length;
    await lockButtons[0].listeners.click[0]({ target: lockButtons[0] });
    const lockPut = fetchStub.calls.slice(beforeLock).find((c) => c.method === 'PUT');
    assert.ok(lockPut);
    assert.deepEqual(lockPut.body.complianceConfig, { allowlist: ['旧白'], blocklist: ['新黑'] });
    assert.ok(lockPut.body.postProduction, '锁品路径也应携带 postProduction');
    assert.equal(lockPut.body.shots.length, 1);
    const lockPost = fetchStub.calls.slice(beforeLock).find((c) => c.method === 'POST');
    assert.ok(lockPost && lockPost.url === '/api/projects/p1/lock-frame');
  } finally {
    fetchStub.restore();
    doc.restore();
    resetClientState();
  }
});

test('pr16 U9: latestJobId 缺失作业时卡片文案、筛选与清理草稿三处一致', async () => {
  assert.equal(deriveProjectStatus({ id: 'p1', latestJobId: 'j_old' }, []), 'unknown');
  assert.equal(projectStatusText({ id: 'p1', latestJobId: 'j_old' }, []), '状态未知');
  assert.equal(isDraftProject({ id: 'p1', latestJobId: 'j_old' }, []), false);
  assert.equal(
    deriveProjectStatus({ id: 'p1', latestJobId: 'j_old' }, [{ id: 'j_other', projectId: 'p2', status: 'running' }]),
    'unknown',
  );

  resetClientState();
  const doc = installFakeDocument({});
  try {
    state.projects = [
      { id: 'p_unknown', title: '未知作业项目', productName: 'A', sceneId: 'template', latestJobId: 'j_truncated' },
      { id: 'p_draft', title: '真草稿项目', productName: 'B', sceneId: 'template' },
    ];
    state.jobs = [];
    const allRoot = makeWorksRoot();
    renderWorks(allRoot);
    assert.ok(allRoot.innerHTML.includes('未知作业项目'));
    assert.ok(allRoot.innerHTML.includes('状态未知'), '卡片应显示状态未知');
    assert.ok(!allRoot.innerHTML.includes('清理草稿 (2)'), '未知作业项目不应计入清理草稿');
    assert.ok(allRoot.innerHTML.includes('清理草稿 (1)'));

    state.worksFilter = { q: '', scene: '', platform: '', status: 'draft', campaignId: '' };
    const draftRoot = makeWorksRoot();
    renderWorks(draftRoot);
    assert.ok(draftRoot.innerHTML.includes('真草稿项目'));
    assert.ok(!draftRoot.innerHTML.includes('未知作业项目'), '草稿筛选不应命中 unknown 状态');
  } finally {
    doc.restore();
    resetClientState();
  }
});

test('pr16 U10: 小数秒合计统一 round1（2.1 + 2.2 显示 4.3s）', async () => {
  assert.equal(round1(2.1 + 2.2), 4.3);
  assert.equal(sumShotSeconds([2.1, 2.2]), 4.3);
  assert.equal(sumShotSeconds([2.4, 20]), 22.4);

  resetClientState();
  const proj = baseProject({
    id: 'p1',
    shots: [
      { id: 's1', role: '开场', seconds: 2.1, visualCn: '画面1', voiceover: '好', cameraHint: '', onScreenText: '' },
      { id: 's2', role: '收尾', seconds: 2.2, visualCn: '画面2', voiceover: '好', cameraHint: '', onScreenText: '' },
    ],
  });
  state.currentProject = proj;
  state.projects = [proj];
  const { container, cards, elements, doc } = setupStep2Dom(proj);
  const fetchStub = createFetchStub((call) => {
    if (call.method === 'PUT' && call.url === '/api/projects/p1') {
      return { project: { ...proj, ...call.body } };
    }
    return { ok: false, status: 404, body: { error: 'unexpected' } };
  });
  try {
    renderStep2(container, proj);
    assert.ok(container.innerHTML.includes('合计 4.3s · 2 字'), '初始渲染应显示 4.3s');
    assert.ok(!container.innerHTML.includes('4.300000000000001'));
    await cards[0].fields['.shot-voice'].input();
    assert.equal(elements.shotsSummaryChip.textContent, '合计 4.3s · 2 字');
    cards[0].fields['.shot-seconds'].value = '2.1';
    cards[1].fields['.shot-seconds'].value = '2.2';
    await cards[1].fields['.shot-seconds'].input();
    assert.equal(elements.shotsSummaryChip.textContent, '合计 4.3s · 2 字', '实时预览合计同样保留 1 位小数');

    await elements.saveShotsBtn.click();
    const put = fetchStub.calls.find((c) => c.method === 'PUT');
    assert.ok(put);
    assert.equal(put.body.shots[0].seconds, 2.1);
    assert.equal(put.body.shots[1].seconds, 2.2);
  } finally {
    fetchStub.restore();
    doc.restore();
    resetClientState();
  }
});

test('pr16 U5: 水印上传同样按捕获快照合并并写入 watermarkMedia', async () => {
  resetClientState();
  const proj = baseProject({
    id: 'pA',
    postProduction: { subtitlesEnabled: true, bgmDucking: true },
  });
  state.currentProject = proj;
  state.projects = [proj];
  const pp = makePostProductionElements();
  const wmEl = makeElement({ files: [] });
  const { container, elements, doc } = setupStep2Dom(proj, {
    elements: { ...pp, ppWatermarkInput: wmEl },
  });
  const renderCounter = installRenderCounter();
  const fetchStub = createFetchStub((call) => {
    if (call.url.startsWith('/api/media/upload')) {
      return { media: { id: 'wm_1', filename: 'logo.png' } };
    }
    if (call.method === 'PUT' && call.url === '/api/projects/pA') {
      return { project: { ...proj, ...call.body } };
    }
    return { ok: false, status: 404, body: { error: 'unexpected' } };
  });
  try {
    renderStep2(container, proj);
    wmEl.files = [{ name: 'logo.png' }];
    await wmEl.listeners.change[0]({ target: wmEl });
    const put = fetchStub.calls.find((c) => c.method === 'PUT');
    assert.ok(put);
    assert.equal(put.body.postProduction.watermarkMedia.id, 'wm_1');
    assert.equal(put.body.postProduction.customBgmMedia, null);
    assert.equal(put.body.postProduction.subtitlesEnabled, true);
    assert.ok(put.body.complianceConfig);
    assert.equal(renderCounter.count, 1);
  } finally {
    fetchStub.restore();
    renderCounter.restore();
    doc.restore();
    resetClientState();
  }
});

/* ------------------------------------------------------------------ */
/* 第四轮复审 U11 / U12 / U13 / I2 / I5 回归                           */
/* ------------------------------------------------------------------ */

test('pr16 U11: 试听与 AI 润色成功后不重渲染，保留 Step2 未保存输入', async () => {
  resetClientState();
  const proj = baseProject({ id: 'p1' });
  state.currentProject = proj;
  state.projects = [proj];
  const audioEl = makeElement({ src: '', style: {}, play() { return Promise.resolve(); } });
  const { container, cards, elements, doc } = setupStep2Dom(proj, {
    elements: { ...makePostProductionElements(), voicePreviewAudio: audioEl },
  });
  const renderCounter = installRenderCounter();
  const previewDeferred = deferred();
  const fetchStub = createFetchStub(async (call) => {
    if (call.method === 'POST' && call.url === '/api/tts/preview') {
      await previewDeferred.promise;
      return { audio: { url: '/api/media/voice.mp3' } };
    }
    return { ok: false, status: 404, body: { error: 'unexpected' } };
  });
  const nav = globalThis.navigator;
  let copiedText = '';
  let clipboardStubbed = false;
  try {
    Object.defineProperty(nav, 'clipboard', {
      value: {
        async writeText(text) {
          copiedText = text;
        },
      },
      configurable: true,
    });
    clipboardStubbed = true;
  } catch {}
  try {
    assert.equal(clipboardStubbed, true, '测试环境应能桩出 navigator.clipboard');
    renderStep2(container, proj);
    cards[0].fields['.shot-voice'].value = '未保存的口播改动';

    const previewPromise = elements.previewVoiceBtn.listeners.click[0]({ target: elements.previewVoiceBtn });
    await flushAsync();
    assert.equal(fetchStub.calls.length, 1, '试听应发送 /api/tts/preview');
    assert.equal(fetchStub.calls[0].url, '/api/tts/preview');
    assert.equal(container.inert, true);
    previewDeferred.resolve();
    await previewPromise;
    assert.equal(renderCounter.count, 0, '试听成功后不应重渲染丢弃未保存编辑');
    assert.equal(cards[0].fields['.shot-voice'].value, '未保存的口播改动', '试听后口头编辑应保留');
    assert.equal(audioEl.src, '/api/media/voice.mp3', '试听音频仍应绑定到试听控件');
    assert.equal(container.inert, false);

    const askPromise = elements.askAgentBtn.listeners.click[0]({ target: elements.askAgentBtn });
    await askPromise;
    assert.equal(renderCounter.count, 0, 'AI 润色成功后不应重渲染丢弃未保存编辑');
    assert.equal(cards[0].fields['.shot-voice'].value, '未保存的口播改动', 'AI 润色后口播编辑应保留');
    assert.equal(container.inert, false);
    assert.ok(copiedText.includes('p1'), '独立预览下应复制包含项目 id 的指令');
  } finally {
    if (clipboardStubbed) {
      try {
        delete nav.clipboard;
      } catch {}
    }
    fetchStub.restore();
    renderCounter.restore();
    doc.restore();
    resetClientState();
  }
});

test('pr16 U12: 保存分镜失败不重渲染以保留本地修改，重试成功后才渲染一次', async () => {
  resetClientState();
  const proj = baseProject({ id: 'p1' });
  state.currentProject = proj;
  state.projects = [proj];
  const { container, cards, elements, doc } = setupStep2Dom(proj);
  const renderCounter = installRenderCounter();
  let failPut = true;
  const fetchStub = createFetchStub((call) => {
    if (call.method === 'PUT' && call.url === '/api/projects/p1') {
      if (failPut) return { ok: false, status: 500, body: { error: '网络保存失败' } };
      return { project: { ...proj, ...call.body } };
    }
    return { ok: false, status: 404, body: { error: 'unexpected' } };
  });
  try {
    renderStep2(container, proj);
    cards[0].fields['.shot-voice'].value = '未保存的口播修改';
    await elements.saveShotsBtn.click();
    assert.equal(fetchStub.calls.length, 1);
    assert.equal(fetchStub.calls[0].method, 'PUT');
    assert.equal(renderCounter.count, 0, '保存失败不重渲染以保留本地修改');
    assert.equal(cards[0].fields['.shot-voice'].value, '未保存的口播修改', '失败后卡片输入值应保留');
    assert.equal(container.inert, false, '失败后容器解除 inert');
    assert.equal(state.currentProject.id, 'p1');

    failPut = false;
    await elements.saveShotsBtn.click();
    assert.equal(renderCounter.count, 1, '重试成功后状态变更渲染一次');
    const puts = fetchStub.calls.filter((c) => c.method === 'PUT');
    assert.equal(puts.length, 2);
    assert.equal(puts[1].body.shots[0].voiceover, '未保存的口播修改');
    assert.equal(container.inert, false);
  } finally {
    fetchStub.restore();
    renderCounter.restore();
    doc.restore();
    resetClientState();
  }
});

test('pr16 U13/I2: A 项目 pending 期间 B 可独立操作，A 完成后不重建 B', async () => {
  resetClientState();
  const projA = baseProject({ id: 'pA', productName: '项目A' });
  const projB = baseProject({ id: 'pB', productName: '项目B', hooks: ['黄金3秒开头', '第二开头'] });
  state.projects = [projA, projB];
  state.currentProject = projA;
  const setupA = setupStep2Dom(projA);
  let setupB = null;
  let promiseA = null;
  const renderCounter = installRenderCounter();
  const saveDeferred = deferred();
  const fetchStub = createFetchStub(async (call) => {
    if (call.method === 'PUT' && call.url === '/api/projects/pA') {
      await saveDeferred.promise;
      return { project: { ...projA, ...call.body, title: 'A-保存后' } };
    }
    if (call.method === 'PUT' && call.url === '/api/projects/pB') {
      return { project: { ...projB, ...call.body, title: 'B-保存后' } };
    }
    return { ok: false, status: 404, body: { error: 'unexpected' } };
  });
  try {
    renderStep2(setupA.container, projA);
    promiseA = setupA.elements.saveShotsBtn.listeners.click[0]({ target: setupA.elements.saveShotsBtn });
    await flushAsync();
    assert.equal(fetchStub.calls.length, 1);
    assert.equal(isStep2Pending(), true);
    assert.equal(isStep2Pending('pA'), true, 'A 项目应有在途操作');
    assert.equal(isStep2Pending('pB'), false, 'A pending 不应波及 B 项目');
    assert.equal(setupA.container.inert, true, 'A 在途时其容器应保持锁定');

    // A 仍在途时渲染 A：A 的控件仍应保持禁用/锁定态
    const pendingContainerA = makeStep2Container();
    renderStep2(pendingContainerA, projA);
    assert.equal(pendingContainerA.inert, true, 'A 的渲染结果应保持 inert');
    assert.match(pendingContainerA.innerHTML, /id="saveShotsBtn" disabled/);
    assert.match(pendingContainerA.innerHTML, /id="startVideoBtn" disabled/);
    assert.match(pendingContainerA.innerHTML, /id="askAgentBtn"[^>]*disabled/);
    assert.match(pendingContainerA.innerHTML, /id="regenScriptBtn" disabled/);

    // A 的 PUT 仍在途时打开项目 B（切换到 B 的 DOM 环境并渲染 B）
    setupB = setupStep2Dom(projB);
    state.currentProject = projB;
    const containerB = setupB.container;
    renderStep2(containerB, projB);
    assert.equal(containerB.inert, false, 'B 容器不应被 A 的 pending 锁定');
    assert.ok(containerB.innerHTML.includes('data-hook="0"'));
    assert.ok(!/id="saveShotsBtn"[^>]*disabled/.test(containerB.innerHTML), 'B 的保存按钮不应被禁用');
    assert.ok(!/id="addShotBtn"[^>]*disabled/.test(containerB.innerHTML), 'B 的新增分镜按钮不应被禁用');
    assert.ok(!/id="startVideoBtn"[^>]*disabled/.test(containerB.innerHTML), 'B 的开始生成按钮不应被禁用');
    assert.ok(!/id="askAgentBtn"[^>]*disabled/.test(containerB.innerHTML), 'B 的 AI 润色按钮不应被禁用');
    assert.ok(!/data-hook="0"[^>]*aria-disabled="true"/.test(containerB.innerHTML), 'B 的开头卡片不应被禁用');
    assert.ok(!/data-hook="0"[^>]*pointer-events:none/.test(containerB.innerHTML));

    // 真正点击 B 的保存按钮：A 挂起期间 B 应立即发出自己的请求并成功完成
    setupB.cards[0].fields['.shot-voice'].value = 'B 的新口播';
    const promiseB = setupB.elements.saveShotsBtn.listeners.click[0]({ target: setupB.elements.saveShotsBtn });
    assert.equal(containerB.inert, true, 'B 自身操作在途时 B 容器应先锁定');
    assert.ok(
      fetchStub.calls.some((c) => c.method === 'PUT' && c.url === '/api/projects/pB'),
      'A 挂起期间点击 B 保存应立即发出 PUT /api/projects/pB',
    );
    await promiseB;
    const putB = fetchStub.calls.find((c) => c.method === 'PUT' && c.url === '/api/projects/pB');
    assert.equal(putB.body.shots[0].voiceover, 'B 的新口播', 'B 的保存应携带 B 的未保存修改');
    assert.equal(containerB.inert, false, 'B 完成后容器应解锁');
    assert.equal(renderCounter.count, 1, '仅 B 完成后的状态变更触发一次渲染');
    assert.equal(state.currentProject.id, 'pB');
    assert.equal(state.currentProject.title, 'B-保存后', 'B 的保存结果应写回当前项目');
    assert.equal(state.projects.find((p) => p.id === 'pB').title, 'B-保存后');
    assert.equal(isStep2Pending('pA'), true, 'B 完成后 A 仍应保持 pending');
    assert.equal(isStep2Pending('pB'), false, 'B 完成后 B 的 pending 应清理');
    assert.equal(isStep2Pending(), true);

    // 随后 A 完成：当前已在 B，不应重建 B，A 的结果只写入列表缓存
    saveDeferred.resolve();
    await promiseA;
    assert.equal(renderCounter.count, 1, 'A 完成后当前已在 B，不应重建 B');
    assert.equal(state.currentProject.id, 'pB');
    assert.equal(state.currentProject.title, 'B-保存后', 'A 完成不得覆盖当前打开的 B');
    assert.equal(state.projects.find((p) => p.id === 'pA').title, 'A-保存后', 'A 的结果应只写入列表缓存');
    assert.equal(isStep2Pending('pA'), false);
    assert.equal(isStep2Pending('pB'), false);
    assert.equal(isStep2Pending(), false);
    assert.equal(setupA.container.inert, false, 'A 完成后原容器应解锁');
    assert.equal(containerB.inert, false, 'B 完成后应保持解锁');
    assert.ok(!/id="saveShotsBtn"[^>]*disabled/.test(containerB.innerHTML), 'A 完成后 B 仍应保持可用');
  } finally {
    // 即使中途断言失败也要放行 A，避免 pending 条目泄漏到后续用例
    saveDeferred.resolve();
    if (promiseA) await promiseA;
    fetchStub.restore();
    renderCounter.restore();
    if (setupB) setupB.doc.restore();
    setupA.doc.restore();
    resetClientState();
  }
});

test('pr16 I5: 顶部 stepper 通过 shouldBlockStepSwitch 守卫切换步骤', async () => {
  const mainSrc = await readFile(clientPath('main.js'), 'utf8');
  assert.ok(mainSrc.includes("import { renderStep2, shouldBlockStepSwitch } from './views-step2.js';"));
  const stepBlock = sliceBetween(mainSrc, "root.querySelectorAll('[data-step]')", "const stepBody = document.getElementById('stepBody');");
  assert.ok(stepBlock.includes('const nextStep = Number(el.dataset.step);'));
  assert.ok(stepBlock.includes('if (shouldBlockStepSwitch(state.step, nextStep, state.currentProject?.id)) return;'));
  assert.ok(!stepBlock.includes('isStep2Pending('), 'stepper 不应再自行按全局 pending 判断');
  assert.ok(!stepBlock.includes('nextStep !== 2'), '不应再用排除当前步骤的旧写法');
  const guardIdx = stepBlock.indexOf('shouldBlockStepSwitch(');
  const setIdx = stepBlock.indexOf('state.step = nextStep;');
  assert.ok(guardIdx > 0 && setIdx > guardIdx, '守卫判断必须早于 state.step 修改');
  assert.ok(stepBlock.slice(guardIdx, setIdx).includes('return;'), '守卫命中时必须在修改 state.step 前直接返回');
  assert.ok(stepBlock.indexOf('state.step = nextStep;') < stepBlock.indexOf('render();'));

  const step2Src = await readFile(clientPath('views-step2.js'), 'utf8');
  assert.ok(step2Src.includes('export function isStep2Pending(projectId) {'));
  assert.ok(step2Src.includes('export function shouldBlockStepSwitch(currentStep, nextStep, projectId) {'));
  assert.ok(step2Src.includes('if (currentStep === 2 && isStep2Pending(projectId)) {'));
  assert.ok(step2Src.includes("toast('当前操作进行中，请稍候再切换步骤');"));
  assert.ok(step2Src.includes('const step2PendingByProject = new Map();'));
  assert.ok(!step2Src.includes('step2PendingProjectId'));
  assert.ok(!step2Src.includes('step2PendingAction'));
  assert.ok(step2Src.includes("return state.step === 2 && state.currentProject?.id === projectId && state.tab === 'workspace';"));
  assert.ok(step2Src.includes('const step2Busy = pendingHere || Boolean(state.busyAction);'));
  assert.ok(!step2Src.includes('const step2Busy = Boolean(step2PendingProjectId) || Boolean(state.busyAction);'));
});

test('pr16 I5: shouldBlockStepSwitch 运行期守卫（同步骤 no-op 与按项目 pending）', async () => {
  resetClientState();
  const proj = baseProject({ id: 'pA' });
  state.currentProject = proj;
  state.projects = [proj];
  const { container, elements, doc } = setupStep2Dom(proj);
  const renderCounter = installRenderCounter();
  const saveDeferred = deferred();
  let promise = null;
  const fetchStub = createFetchStub(async (call) => {
    if (call.method === 'PUT' && call.url === '/api/projects/pA') {
      await saveDeferred.promise;
      return { project: { ...proj, ...call.body } };
    }
    return { ok: false, status: 404, body: { error: 'unexpected' } };
  });
  try {
    // 非 pending：点当前步骤应直接 no-op；切到其它步骤放行
    assert.equal(shouldBlockStepSwitch(2, 2, 'pA'), true, '非 pending 时点击当前步骤 2 也应 no-op');
    assert.equal(shouldBlockStepSwitch(2, 1, 'pA'), false);
    assert.equal(shouldBlockStepSwitch(2, 3, 'pA'), false);
    assert.equal(shouldBlockStepSwitch(1, 2, 'pA'), false);
    assert.equal(shouldBlockStepSwitch(3, 2, 'pA'), false);
    assert.equal(shouldBlockStepSwitch(2, Number.NaN, 'pA'), true, '非法步骤号不应允许切换');
    assert.equal(state.step, 2, '守卫本身不应修改 state.step');
    assert.equal(renderCounter.count, 0, '守卫本身不应触发 render');

    renderStep2(container, proj);
    promise = elements.saveShotsBtn.listeners.click[0]({ target: elements.saveShotsBtn });
    await flushAsync();
    assert.equal(isStep2Pending('pA'), true);
    assert.equal(isStep2Pending('pB'), false);
    assert.equal(shouldBlockStepSwitch(2, 1, 'pA'), true, 'A pending 期间当前项目不可切步骤');
    assert.equal(shouldBlockStepSwitch(2, 3, 'pA'), true, 'A pending 期间当前项目不可切步骤');
    assert.equal(shouldBlockStepSwitch(2, 2, 'pA'), true, 'pending 期间点击当前步骤仍应 no-op');
    assert.equal(shouldBlockStepSwitch(2, 1, 'pB'), false, 'A pending 不应拦截无在途操作的 B 切换步骤');
    assert.equal(shouldBlockStepSwitch(2, 3, 'pB'), false);
    assert.equal(shouldBlockStepSwitch(1, 2, 'pA'), false, '非 Step2 不受 Step2 pending 影响');
    assert.equal(shouldBlockStepSwitch(3, 1, 'pA'), false, '非 Step2 不受 Step2 pending 影响');
    assert.equal(state.step, 2, '守卫调用不得改动 state.step');

    saveDeferred.resolve();
    await promise;
    assert.equal(isStep2Pending('pA'), false);
    assert.equal(isStep2Pending(), false);
    assert.equal(shouldBlockStepSwitch(2, 1, 'pA'), false);
    assert.equal(shouldBlockStepSwitch(2, 2, 'pA'), true);
    assert.equal(renderCounter.count, 1, '仅保存成功后的状态变更渲染一次（点击步骤本身不触发 render）');
  } finally {
    saveDeferred.resolve();
    if (promise) await promise;
    fetchStub.restore();
    renderCounter.restore();
    doc.restore();
    resetClientState();
  }
});

test('pr16 I5: 保存挂起期间切到 Step1 后响应不重渲染且不覆盖 Step1 输入', async () => {
  resetClientState();
  const proj = baseProject({ id: 'pA' });
  state.currentProject = proj;
  state.projects = [proj];
  const { container, cards, elements, doc } = setupStep2Dom(proj);
  const step1Input = makeElement({ value: 'Step1 未保存商品名' });
  doc.document.registry.set('step1ProductName', step1Input);
  const renderCounter = installRenderCounter();
  const saveDeferred = deferred();
  const fetchStub = createFetchStub(async (call) => {
    if (call.method === 'PUT' && call.url === '/api/projects/pA') {
      await saveDeferred.promise;
      return { project: { ...proj, ...call.body } };
    }
    return { ok: false, status: 404, body: { error: 'unexpected' } };
  });
  try {
    renderStep2(container, proj);
    cards[0].fields['.shot-voice'].value = 'Step2 未保存的口播';
    const promise = elements.saveShotsBtn.listeners.click[0]({ target: elements.saveShotsBtn });
    await flushAsync();
    assert.equal(fetchStub.calls.length, 1);
    assert.equal(isStep2Pending(), true);

    // 模拟 pending 期间通过顶部 stepper 切到 Step1
    state.step = 1;
    saveDeferred.resolve();
    await promise;
    assert.equal(renderCounter.count, 0, '已离开 Step2 不应重渲染覆盖 Step1');
    assert.equal(state.step, 1, '不应把用户强制改回 Step2');
    assert.equal(step1Input.value, 'Step1 未保存商品名', 'Step1 未保存输入应保留');
    assert.equal(fetchStub.calls.length, 1, '离开 Step2 后不应继续发出额外请求');
    assert.equal(container.inert, false);
    assert.equal(isStep2Pending(), false);
  } finally {
    fetchStub.restore();
    renderCounter.restore();
    doc.restore();
    resetClientState();
  }
});

test('pr16 I5: 开始生成挂起期间切到 Step1 后不强制跳回 Step3 也不写入 latestJobId', async () => {
  resetClientState();
  const proj = baseProject({ id: 'pA', tier: 'token_plan' });
  state.currentProject = proj;
  state.projects = [proj];
  const { container, elements, doc } = setupStep2Dom(proj);
  const renderCounter = installRenderCounter();
  const videoDeferred = deferred();
  const fetchStub = createFetchStub(async (call) => {
    if (call.method === 'PUT' && call.url === '/api/projects/pA') {
      return { project: { ...proj, ...call.body } };
    }
    if (call.method === 'POST' && call.url === '/api/projects/pA/generate-video') {
      await videoDeferred.promise;
      return { job: { id: 'job_1', projectId: 'pA', status: 'queued' } };
    }
    return { ok: false, status: 404, body: { error: 'unexpected' } };
  });
  try {
    renderStep2(container, proj);
    const promise = elements.startVideoBtn.listeners.click[0]({ target: elements.startVideoBtn });
    await flushAsync();
    assert.ok(fetchStub.calls.some((c) => c.method === 'POST' && c.url === '/api/projects/pA/generate-video'));
    assert.equal(isStep2Pending(), true);

    state.step = 1;
    videoDeferred.resolve();
    await promise;
    assert.equal(state.step, 1, '不应把已切到 Step1 的用户强制拉回 Step3');
    assert.equal(state.currentProject?.latestJobId, undefined, '离开 Step2 后不应写入 latestJobId');
    assert.equal(renderCounter.count, 0, '离开 Step2 后不应重渲染');
    assert.equal(container.inert, false);
    assert.equal(isStep2Pending(), false);
  } finally {
    fetchStub.restore();
    renderCounter.restore();
    doc.restore();
    resetClientState();
  }
});
