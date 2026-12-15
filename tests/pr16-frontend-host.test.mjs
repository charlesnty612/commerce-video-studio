import assert from 'node:assert/strict';
import test from 'node:test';

/* 必须在 import state.js 之前注入宿主 window.miniapp，使 hostApi 非空。 */
const appended = [];
globalThis.window = {
  miniapp: {
    host: {
      composer: {
        async append(text) {
          appended.push(text);
        },
      },
    },
  },
};

const { hostApi, registerRenderer, state } = await import('../miniapp/client/js/state.js');
const { renderStep2 } = await import('../miniapp/client/js/views-step2.js');

/* ------------------------------------------------------------------ */
/* 轻量 DOM / 渲染计数替身：与 pr16-frontend.test.mjs 保持一致但独立运行 */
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

function setupStep2Dom(proj) {
  const cards = (proj.shots || []).map((shot) => makeShotCard({
    seconds: shot.seconds,
    visualCn: shot.visualCn ?? '',
    voiceover: shot.voiceover ?? '',
    cameraHint: shot.cameraHint ?? '',
    onScreenText: shot.onScreenText ?? '',
  }));
  const delShotIds = (proj.shots || []).slice(1).map((s) => s.id);
  const delButtons = delShotIds.map((shotId) => makeElement({ dataset: { delShot: shotId } }));
  const hookButtons = (proj.hooks || []).map((_, idx) => makeElement({ dataset: { hook: String(idx) } }));
  const lockButtons = [];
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
    complianceAllowlistInput: makeElement({ value: (proj.complianceConfig?.allowlist || []).join('，') }),
    complianceBlocklistInput: makeElement({ value: (proj.complianceConfig?.blocklist || []).join('，') }),
  };
  const doc = installFakeDocument(elements);
  return { container, cards, delButtons, hookButtons, lockButtons, elements, doc };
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
  state.projectPrefs = {};
  state.shotHints = {};
}

test('pr16 U11 host: hostApi.composer.append 成功路径填入指令且不重渲染/不写剪贴板', async () => {
  assert.ok(hostApi, '测试环境应在 import 前捕获 window.miniapp 宿主');
  assert.equal(typeof hostApi?.host?.composer?.append, 'function');

  resetClientState();
  const proj = baseProject({ id: 'p1', productName: '测试商品' });
  state.currentProject = proj;
  state.projects = [proj];
  const { container, cards, elements, doc } = setupStep2Dom(proj);
  const renderCounter = installRenderCounter();
  const nav = globalThis.navigator;
  let clipboardWrites = 0;
  let clipboardStubbed = false;
  try {
    Object.defineProperty(nav, 'clipboard', {
      value: {
        async writeText() {
          clipboardWrites += 1;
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

    await elements.askAgentBtn.listeners.click[0]({ target: elements.askAgentBtn });

    assert.equal(appended.length, 1, '宿主可用时应通过 composer.append 填入一次');
    assert.ok(appended[0].includes('p1'), '填入文本应包含项目 id');
    assert.ok(appended[0].includes('测试商品'), '填入文本应包含商品名');
    assert.equal(clipboardWrites, 0, '宿主可用时不应写入剪贴板');
    assert.equal(renderCounter.count, 0, 'AI 润色生成指令后不应重渲染丢弃未保存编辑');
    assert.equal(cards[0].fields['.shot-voice'].value, '未保存的口播改动', '未保存的口播输入应保留');
    assert.equal(container.inert, false, '完成后容器应解锁');
    assert.equal(state.busyAction, '');
  } finally {
    if (clipboardStubbed) {
      try {
        delete nav.clipboard;
      } catch {}
    }
    renderCounter.restore();
    doc.restore();
    resetClientState();
  }
});
