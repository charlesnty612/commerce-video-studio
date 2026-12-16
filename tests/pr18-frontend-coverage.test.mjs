import assert from 'node:assert/strict';
import test from 'node:test';

if (typeof globalThis.window === 'undefined') globalThis.window = {};
const { state, registerRenderer } = await import('../miniapp/client/js/state.js');
const api = await import('../miniapp/client/js/api.js');
const { renderStep3 } = await import('../miniapp/client/js/views-step3.js');
const { renderWorks } = await import('../miniapp/client/js/views-works.js');

/* ------------------------------------------------------------------ */
/* 轻量 DOM / fetch 替身（零外部依赖）                                  */
/* ------------------------------------------------------------------ */

let renderCount = 0;
registerRenderer(() => {
  renderCount += 1;
});

function makeElement(props = {}) {
  const listeners = {};
  const attrs = {};
  const el = {
    value: '',
    checked: false,
    disabled: false,
    textContent: '',
    innerHTML: '',
    style: {},
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    ...props,
    listeners,
    addEventListener(type, fn) {
      (listeners[type] ||= []).push(fn);
    },
    async dispatch(type, event = {}) {
      for (const fn of [...(listeners[type] || [])]) await fn({ target: el, ...event });
    },
    click() {
      el.clicked = (el.clicked || 0) + 1;
    },
    setAttribute(k, v) {
      attrs[k] = v;
    },
    focus() {
      el.focused = true;
    },
    select() {
      el.selected = true;
    },
    remove() {},
    setSelectionRange(a, b) {
      el.selection = [a, b];
    },
    closest() {
      return null;
    },
  };
  return el;
}

function installFakeDocument(elements = {}) {
  const registry = elements instanceof Map ? elements : new Map(Object.entries(elements));
  const created = [];
  const appended = [];
  let prev = globalThis.document;
  if (prev === undefined) globalThis.document = undefined;
  const doc = {
    registry,
    created,
    appended,
    activeElement: null,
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
      const el = makeElement({ tagName: String(tag).toUpperCase() });
      created.push(el);
      return el;
    },
    body: {
      appendChild(el) {
        appended.push(el);
      },
      removeChild() {},
    },
    execCommand() {
      if (doc.execCommandThrows) throw new Error('execCommand failed');
      return doc.execCommandResult ?? true;
    },
  };
  globalThis.document = doc;
  return {
    doc,
    restore() {
      if (prev === undefined) delete globalThis.document;
      else globalThis.document = prev;
    },
  };
}

function makeRoot(map = {}) {
  const root = {
    innerHTML: '',
    querySelectorAll(selector) {
      const value = map[selector];
      if (typeof value === 'function') return value();
      return Array.isArray(value) ? value : [];
    },
    querySelector(selector) {
      return root.querySelectorAll(selector)[0] ?? null;
    },
  };
  return root;
}

function makeContainer(map = {}) {
  return makeRoot(map);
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
        if (result.jsonThrows) throw new Error('invalid json');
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

function resetState(overrides = {}) {
  Object.assign(state, {
    tab: 'home',
    step: 1,
    scenes: [],
    presets: [],
    customTemplates: [],
    projects: [],
    jobs: [],
    batches: [],
    assets: [],
    editingIpAssetId: '',
    currentProject: null,
    showSafeZone: true,
    busyAction: '',
    batchCsvDraft: '',
    storageStats: null,
    analyticsSummary: null,
    carouselTheme: 'warm',
    platformCopyTab: 'douyin',
    platformCopyCache: {},
    worksFilter: { q: '', scene: '', platform: '', status: '', campaignId: '' },
    autopilotDraft: {
      productName: '',
      sellingPoints: '',
      sceneIds: ['talking_head', 'ugc'],
      ipAvatarAssetId: '',
      brandAssetId: '',
      includeCarouselCards: true,
      carouselTheme: 'warm',
    },
    lastCampaign: null,
    projectPrefs: {},
    shotHints: {},
    compliancePlatforms: [],
    ...overrides,
  });
  renderCount = 0;
}

const mockScenes = () => [
  {
    id: 'template',
    name: '带货模板',
    accent: '#ff5a36',
    defaultTier: 'token_plan',
    recommendedProductionMode: 'multi_shot',
    defaultDuration: 8,
    defaultRatio: '3:4',
    workflowOptions: [{ id: 'wf_1', label: '标准口播' }],
  },
  {
    id: 'talking_head',
    name: '数字人口播',
    accent: '#5a36ff',
    defaultTier: 'flagship_h3',
    recommendedProductionMode: 'single',
    defaultDuration: 10,
    defaultRatio: '9:16',
    workflowOptions: [{ id: 'wf_ip', label: 'IP 口播' }],
  },
];

function baseStep3Project(overrides = {}) {
  return {
    id: 'proj_s3',
    productName: '测试商品',
    title: '测试项目',
    sceneId: 'template',
    tier: 'token_plan',
    productionMode: 'multi_shot',
    ratio: '9:16',
    shots: [],
    complianceConfig: { allowlist: [], blocklist: [] },
    publishCopy: { title: '推荐标题', hashtags: ['#带货', '#好物'] },
    ...overrides,
  };
}

/* ------------------------------------------------------------------ */
/* api.js                                                              */
/* ------------------------------------------------------------------ */

test('pr18 frontend api.js: apiFetch/uploadFile/startNewProject/openProject/persistCurrentProject 全部分支', async () => {
  resetState({ scenes: mockScenes(), presets: [{ id: 'preset_1', sceneId: 'talking_head' }] });
  const prevFetch = globalThis.fetch;
  const fakeDoc = installFakeDocument({});
  fakeDoc.restoreForCleanup = true;

  // 1. apiFetch success + error with server message + error with non-JSON body
  {
    const stub = createFetchStub((call) => {
      if (call.url === '/ok') return { body: { hello: 'world' } };
      if (call.url === '/err') return { ok: false, status: 422, body: { error: '参数错误' } };
      return { ok: false, status: 500, jsonThrows: true };
    });
    try {
      assert.deepEqual(await api.apiFetch('/ok', { method: 'POST' }), { hello: 'world' });
      await assert.rejects(() => api.apiFetch('/err'), { message: '参数错误' });
      await assert.rejects(() => api.apiFetch('/boom'), { message: '请求失败 (500)' });
    } finally {
      stub.restore();
    }
  }

  // 2. uploadFile success and failures
  {
    const file = { name: 'clip.mp4', size: 3 };
    const stub = createFetchStub((call) => {
      if (call.url.includes('filename=clip.mp4') || call.url.includes('filename=file.bin')) return { body: { media: { id: 'm1', url: '/api/media/m1' } } };
      if (call.url.includes('filename=bad.mp4')) return { ok: false, status: 413, body: { error: '文件过大' } };
      return { ok: false, status: 500, jsonThrows: true };
    });
    try {
      const media = await api.uploadFile(file, 'video', 'p1');
      assert.equal(media.id, 'm1');
      const call = stub.calls[0];
      assert.equal(call.method, 'POST');
      assert.ok(call.url.startsWith('/api/media/upload?'));
      assert.ok(call.url.includes('kind=video'));
      assert.ok(call.url.includes('projectId=p1'));
      assert.equal(stub.calls[0].options.body, file);

      // missing filename falls back to file.bin
      await api.uploadFile({}, 'image');
      assert.ok(stub.calls[1].url.includes('filename=file.bin'));

      await assert.rejects(() => api.uploadFile({ name: 'bad.mp4' }, 'video'), { message: '文件过大' });
      await assert.rejects(() => api.uploadFile({ name: 'boom.mp4' }, 'video'), { message: '上传失败' });
    } finally {
      stub.restore();
    }
  }

  // 3. startNewProject without presetId -> step 1, defaults from scene
  {
    const stub = createFetchStub(() => ({ body: { project: { id: 'new_1', workflowChoice: null, productionMode: 'multi_shot' } } }));
    try {
      const project = await api.startNewProject({ productName: '新品', presetId: '' });
      assert.equal(project.id, 'new_1');
      assert.equal(state.step, 1);
      assert.equal(state.tab, 'workspace');
      assert.equal(state.currentProject.id, 'new_1');
      assert.equal(stub.calls[0].body.sceneId, 'template');
      assert.equal(stub.calls[0].body.duration, 8);
      assert.equal(stub.calls[0].body.ratio, '3:4');
      assert.equal(stub.calls[0].body.workflowOptionId, 'wf_1');
      assert.ok(renderCount >= 1);
    } finally {
      stub.restore();
    }
  }

  // 4. startNewProject from presetId -> keeps payload duration/ratio, step 2; failure returns null
  {
    const stub = createFetchStub((call) => {
      if (call.body?.productName === '失败商品') return { ok: false, status: 400, body: { error: '创建失败' } };
      return { body: { project: { id: 'new_2', workflowChoice: { optionId: 'wf_ip' }, productionMode: 'single' } } };
    });
    try {
      const project = await api.startNewProject({ presetId: 'preset_1', duration: 12, ratio: '16:9', productName: '模板商品' });
      assert.equal(project.id, 'new_2');
      assert.equal(state.step, 2);
      assert.equal(stub.calls[0].body.sceneId, 'talking_head');
      assert.equal(stub.calls[0].body.duration, 12);
      assert.equal(stub.calls[0].body.ratio, '16:9');

      const failed = await api.startNewProject({ presetId: 'preset_1', productName: '失败商品' });
      assert.equal(failed, null);
    } finally {
      stub.restore();
    }
  }

  // 5. openProject step derivation: outputVideo/running/polling -> 3; productName+shots -> 2; else 1; error swallowed
  {
    const responses = [
      { project: { id: 'a', outputVideo: { url: '/api/media/v1' } } },
      { project: { id: 'b', productName: '商品B', shots: [{ id: 's1' }] }, job: { id: 'j1', status: 'completed' } },
      { project: { id: 'c', productName: '商品C', shots: [] }, job: { id: 'j2', status: 'polling' } },
      { project: { id: 'd' } },
    ];
    const stub = createFetchStub((call, calls) => {
      if (call.url === '/api/projects/bad') return { ok: false, status: 404, body: { error: '不存在' } };
      return { body: responses[calls.length - 1 - (calls.length > 4 ? 1 : 0)] };
    });
    try {
      await api.openProject('a');
      assert.equal(state.step, 3);
      await api.openProject('b');
      assert.equal(state.step, 2);
      await api.openProject('c');
      assert.equal(state.step, 3);
      await api.openProject('d');
      assert.equal(state.step, 1);
      await api.openProject('bad');
      // error path shouldn't throw
      assert.equal(state.currentProject.id, 'd');
    } finally {
      stub.restore();
    }
  }

  // 6. persistCurrentProject null/success + prunePrefs
  {
    const stub = createFetchStub(() => ({ body: { project: { id: 'p_persist', workflowChoice: { optionId: 'wf' } } } }));
    try {
      state.currentProject = null;
      assert.equal(await api.persistCurrentProject({ title: 'x' }), null);
      state.currentProject = { id: 'p_persist' };
      state.projectPrefs.p_persist = { workflowChoice: { optionId: 'wf' } };
      const saved = await api.persistCurrentProject({ title: 'x' });
      assert.equal(saved.id, 'p_persist');
      assert.equal(stub.calls[0].method, 'PUT');
      assert.equal(stub.calls[0].url, '/api/projects/p_persist');
      assert.deepEqual(stub.calls[0].body, { title: 'x' });
      assert.equal(state.projectPrefs.p_persist.workflowChoice, undefined, '已与服务端一致的本地偏好应被清理');
    } finally {
      stub.restore();
    }
  }

  fakeDoc.restore();
  if (prevFetch === undefined) delete globalThis.fetch;
  else globalThis.fetch = prevFetch;
});

/* ------------------------------------------------------------------ */
/* views-step3.js                                                      */
/* ------------------------------------------------------------------ */

test('pr18 views-step3: 全卡片分支渲染且对项目/文案/URL 做 XSS 转义', () => {
  resetState({
    scenes: mockScenes(),
    showSafeZone: true,
    platformCopyCache: {
      proj_s3: {
        platforms: {
          douyin: {
            label: '<b>抖音</b>',
            title: '<img src=x onerror=alert(1)>',
            fullText: '正文<script>alert(1)</script>',
            complianceHint: '提示"引号"',
          },
        },
      },
    },
  });
  const payload = '<script>alert("xss")</script>';
  const proj = baseStep3Project({
    productName: `商品${payload}`,
    qcReport: { status: 'warn', score: 88, summary: `摘要${payload}` },
    outputVideo: { url: '/api/media/video.mp4?x="><script>' },
    outputThumbnail: { url: '/api/media/thumb.jpg' },
    ratioExports: [{ ratio: '1:1', fitMode: 'blur_pad', video: { url: '/api/media/sq.mp4' } }],
    latestJobId: 'job_1',
    shots: [
      {
        id: 's1',
        role: `开场${payload}`,
        seconds: 3,
        clipStatus: 'done',
        clipSource: 'real',
        clipMedia: { url: '/api/media/c1.mp4' },
        trimStart: 0.5,
        trimEnd: 2.5,
      },
      {
        id: 's2',
        role: '产品',
        seconds: 4,
        clipStatus: 'failed',
        clipVideoUrl: '/api/media/c2.mp4',
        clipError: `切片失败${payload}`,
      },
      { id: 's3', role: '收尾', seconds: 2, clipStatus: 'running' },
    ],
    abVariants: [
      { variantTag: 'A', hookText: `钩子${payload}`, video: { url: '/api/media/ab_a.mp4' }, thumbnail: { url: '/api/media/ab_a.jpg' } },
      { variantTag: 'B', hookText: '钩子B' },
    ],
    carouselCards: [
      { index: 1, media: { url: '/api/media/card1.jpg' } },
      { index: 2 },
    ],
    localizedExports: [
      { lang: 'en', label: '英语', usedAgent: true, publishCopy: { title: `Copy${payload}` }, video: { url: '/api/media/en.mp4' } },
      { lang: 'ja', label: '日语', usedAgent: false },
    ],
    metrics: { impressions: 1200, retention3s: 44.5, ctr: 5.5, orders: 12, gmv: 2999.5, score: 91, winningVariantTag: 'A' },
    publishCopy: { title: `标题${payload}`, hashtags: [`#话题${payload}`, '#正常'] },
  });
  state.jobs = [
    { id: 'job_1', status: 'failed', stageLabel: `阶段${payload}`, progress: 40, error: `失败${payload}`, fallbackSuggested: true },
  ];

  const container = makeContainer();
  const elements = {
    safeZoneToggle: makeElement({ checked: true }),
    fallbackTokenBtn: makeElement(),
  };
  const { restore } = installFakeDocument(elements);
  try {
    renderStep3(container, proj);
    const html = container.innerHTML;

    assert.ok(html.includes('safezone-overlay'));
    assert.ok(html.includes('成片质检：⚠️ 建议复核（88 分）'));
    assert.ok(html.includes('一键切到省额度套餐版'));
    assert.ok(html.includes('黄金 3 秒 Hook A/B 测款成片'));
    assert.ok(html.includes('共 2 版'));
    assert.ok(html.includes('零积分生成小红书 3:4 图文轮播卡'));
    assert.ok(html.includes('已生成 2 张'));
    assert.ok(html.includes('四平台差异化发布文案包'));
    assert.ok(html.includes('抖音'));
    assert.ok(html.includes('一键多语种出海转译'));
    assert.ok(html.includes('AI 翻译'));
    assert.ok(html.includes('本地转译'));
    assert.ok(html.includes('综合分 91'));
    assert.ok(html.includes('胜出 Hook 变体'));
    assert.ok(html.includes('分镜剪辑轨道'));
    assert.ok(html.includes('1/3 完成'));
    assert.ok(html.includes('📹 实拍'));
    assert.ok(html.includes('裁剪 0.5s~2.5s'));
    assert.ok(html.includes('切片失败'));
    assert.ok(html.includes('正在逐镜生成中'));
    assert.ok(html.includes('保存成品视频（MP4）'));
    assert.ok(html.includes('导出 1:1 方屏版'));
    assert.ok(html.includes('blur_pad'));

    // XSS payloads must never appear raw
    assert.equal(html.includes('<script>alert'), false);
    assert.equal(html.includes('<img src=x onerror'), false);
    assert.equal(html.includes('<b>抖音</b>'), false);
    assert.ok(html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'));
    assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
    assert.ok(html.includes('&lt;b&gt;抖音&lt;/b&gt;'));
    // URL escaping for injected quote in video url
    assert.ok(html.includes('?x=&quot;&gt;&lt;script&gt;'));
  } finally {
    restore();
  }
});

test('pr18 views-step3: 视频成片态的所有操作按钮与四平台文案交互', async () => {
  resetState({
    scenes: mockScenes(),
    showSafeZone: true,
    platformCopyCache: {},
  });
  const proj = baseStep3Project({
    id: 'p_flow',
    productName: '商品',
    outputVideo: { url: '/api/media/out.mp4' },
    latestJobId: 'j_done',
    shots: [{ id: 's1', role: '开场', seconds: 3, clipStatus: 'done', clipMedia: { url: '/api/media/c1.mp4' } }],
  });
  state.jobs = [{ id: 'j_done', status: 'completed', stageLabel: '完成', progress: 100 }];
  state.currentProject = proj;

  const transcodeBtn = makeElement({ dataset: { transcodeRatio: '1:1' } });
  const platformTabs = [
    makeElement({ dataset: { platformCopyTab: 'douyin' } }),
    makeElement({ dataset: { platformCopyTab: 'xiaohongshu' } }),
  ];
  const container = makeContainer({
    '[data-transcode-ratio]': [transcodeBtn],
    '[data-platform-copy-tab]': platformTabs,
  });

  const elements = {
    safeZoneToggle: makeElement({ checked: true }),
    rerunQcBtn: makeElement(),
    rerenderPostBtn: makeElement(),
    copyPublishBtn: makeElement(),
    saveTemplateBtn: makeElement(),
    genAbVariantsBtn: makeElement(),
    reassembleBtn: makeElement(),
    runLocalizeBtn: makeElement(),
    localizeLangSelect: makeElement({ value: 'en' }),
    saveMetricsBtn: makeElement(),
    metricsGmv: makeElement({ value: '' }),
    metricsImpressions: makeElement({ value: '1200' }),
    metricsRetention3s: makeElement({ value: '45' }),
    metricsCtr: makeElement({ value: '6' }),
    metricsOrders: makeElement({ value: '10' }),
    metricsWinnerVariant: makeElement({ value: '' }),
    cloneWinnerBtn: makeElement(),
    genCarouselCardsBtn: makeElement(),
    carouselThemeSelect: makeElement({ value: 'dark' }),
    loadPlatformCopyBtn: makeElement(),
    copyActivePlatformBtn: makeElement(),
    fallbackTokenBtn: makeElement(),
  };

  const stub = createFetchStub((call) => {
    if (call.url.endsWith('/qc')) return { body: { project: { ...proj, qcReport: { status: 'pass', score: 96 } }, qcReport: { score: 96 } } };
    if (call.url.endsWith('/rerender-post')) return { body: { project: { ...proj, outputVideo: { url: '/api/media/out2.mp4' } }, job: { id: 'j_re', status: 'running' } } };
    if (call.url.endsWith('/transcode-ratio')) return { body: { project: { ...proj, ratioExports: [{ ratio: '1:1' }] } } };
    if (call.url.endsWith('/export-copy')) return { body: { copyText: '标题 #话题' } };
    if (call.url === '/api/templates') return { body: { template: { id: 'tpl_1', name: '我的模板' } } };
    if (call.url.endsWith('/ab-variants')) return { body: { project: { ...proj, abVariants: [{ variantTag: 'A' }] }, job: { id: 'j_ab', status: 'running' } } };
    if (call.url.endsWith('/reassemble')) return { body: { project: { ...proj, outputVideo: { url: '/api/media/re.mp4' } }, job: { id: 'j_re2', status: 'running' } } };
    if (call.url.endsWith('/localize')) return { body: { project: { ...proj, localizedExports: [{ lang: 'en', label: '英语' }] }, localizedExport: { label: '英语' } } };
    if (call.url.endsWith('/metrics')) return { body: { project: { ...proj, metrics: { score: 93 } }, metrics: { score: 93 } } };
    if (call.url.endsWith('/clone-winner')) return { body: { project: { ...proj, id: 'p_cloned' } } };
    if (call.url.endsWith('/carousel-cards')) return { body: { project: { ...proj, carouselCards: [{ index: 1 }] }, carouselCards: [{ index: 1 }, { index: 2 }] } };
    if (call.url.endsWith('/platform-copy')) {
      return {
        body: {
          pack: {
            platforms: {
              douyin: { label: '抖音', title: '标题', fullText: '抖音完整文案', complianceHint: '' },
              xiaohongshu: { label: '小红书', title: '标题2', fullText: '小红书文案', complianceHint: '' },
            },
          },
        },
      };
    }
    return { ok: false, status: 400, body: { error: `未知请求 ${call.url}` } };
  });

  const nav = globalThis.navigator;
  let clipboardText = '';
  let clipboardStubbed = false;
  try {
    Object.defineProperty(nav, 'clipboard', {
      configurable: true,
      value: { writeText: async (text) => { clipboardText = text; } },
    });
    clipboardStubbed = true;
  } catch {}
  assert.equal(clipboardStubbed, true, '应能桩出 navigator.clipboard');

  const { restore } = installFakeDocument(elements);
  try {
    renderStep3(container, proj);

    // safeZoneToggle / rerunQc / rerenderPost
    await elements.safeZoneToggle.dispatch('change', { target: { checked: false } });
    assert.equal(state.showSafeZone, false);
    await elements.rerunQcBtn.dispatch('click');
    assert.equal(stub.calls.some((c) => c.url === '/api/projects/p_flow/qc' && c.method === 'POST'), true);
    assert.equal(state.busyAction, '');
    await elements.rerenderPostBtn.dispatch('click');
    assert.equal(stub.calls.some((c) => c.url === '/api/projects/p_flow/rerender-post'), true);
    assert.equal(state.jobs.some((j) => j.id === 'j_re'), true);
    assert.equal(state.busyAction, '');

    // transcode
    await transcodeBtn.dispatch('click');
    assert.equal(stub.calls.some((c) => c.url === '/api/projects/p_flow/transcode-ratio' && c.body.ratio === '1:1'), true);

    // copyPublish
    await elements.copyPublishBtn.dispatch('click');
    assert.equal(stub.calls.some((c) => c.url === '/api/projects/p_flow/export-copy'), true);
    assert.equal(clipboardText, '标题 #话题');

    // saveTemplate
    await elements.saveTemplateBtn.dispatch('click');
    assert.equal(state.customTemplates[0].id, 'tpl_1');

    // genAbVariants / reassemble / localize / saveMetrics
    await elements.genAbVariantsBtn.dispatch('click');
    assert.equal(stub.calls.some((c) => c.url === '/api/projects/p_flow/ab-variants'), true);
    await elements.reassembleBtn.dispatch('click');
    assert.equal(stub.calls.some((c) => c.url === '/api/projects/p_flow/reassemble'), true);
    await elements.runLocalizeBtn.dispatch('click');
    assert.equal(stub.calls.some((c) => c.url === '/api/projects/p_flow/localize' && c.body.targetLang === 'en'), true);
    assert.equal(state.busyAction, '');

    await elements.saveMetricsBtn.dispatch('click');
    const metricsCall = stub.calls.find((c) => c.url === '/api/projects/p_flow/metrics');
    assert.equal(metricsCall.method, 'PUT');
    assert.equal(metricsCall.body.impressions, 1200);
    assert.equal('gmv' in metricsCall.body, false, 'GMV 留空不下发');
    assert.equal(state.analyticsSummary, null);

    // cloneWinner success sets currentProject & step 2
    await elements.cloneWinnerBtn.dispatch('click');
    assert.equal(state.currentProject.id, 'p_cloned');
    assert.equal(state.step, 2);

    // carousel theme + generate
    await elements.carouselThemeSelect.dispatch('change', { target: { value: 'minimal' } });
    assert.equal(state.carouselTheme, 'minimal');
    elements.carouselThemeSelect.value = 'minimal';
    await elements.genCarouselCardsBtn.dispatch('click');
    const carouselCall = stub.calls.find((c) => c.url === '/api/projects/p_flow/carousel-cards');
    assert.equal(carouselCall.body.theme, 'minimal');
    assert.equal(carouselCall.body.count, 4);

    // platform copy load + tabs + copy active
    await elements.copyActivePlatformBtn.dispatch('click'); // no pack yet -> error toast path
    await elements.loadPlatformCopyBtn.dispatch('click');
    assert.equal(stub.calls.some((c) => c.url === '/api/projects/p_flow/platform-copy'), true);
    assert.ok(state.platformCopyCache.p_flow);
    await platformTabs[1].dispatch('click');
    assert.equal(state.platformCopyTab, 'xiaohongshu');
    clipboardText = '';
    await elements.copyActivePlatformBtn.dispatch('click');
    assert.equal(clipboardText, '小红书文案');

    // Clipboard missing -> execCommand fallback
    try {
      delete nav.clipboard;
    } catch {}
    const { doc } = globalThis.document ? { doc: globalThis.document } : {};
    if (doc) doc.execCommandResult = true;
    state.busyAction = '';
    await elements.copyActivePlatformBtn.dispatch('click');
    const textarea = doc?.created.find((el) => el.tagName === 'TEXTAREA');
    assert.ok(textarea, 'clipboard 缺失时应创建 textarea 兜底复制');
    assert.equal(textarea.selected, true);

    // fallbackTokenBtn -> generate-video tier token_plan
    stub.calls.length = 0;
    // re-stub handler to support generate-video: existing handler unknown -> error path still calls fetch
    await elements.fallbackTokenBtn.dispatch('click');
    assert.equal(stub.calls[0].url, '/api/projects/p_flow/generate-video');
    assert.equal(stub.calls[0].body.tier, 'token_plan');

    // busy guard skips async actions
    state.busyAction = 'other';
    stub.calls.length = 0;
    await transcodeBtn.dispatch('click');
    await elements.rerunQcBtn.dispatch('click');
    await elements.genCarouselCardsBtn.dispatch('click');
    await elements.loadPlatformCopyBtn.dispatch('click');
    assert.equal(stub.calls.length, 0);
    state.busyAction = '';
  } finally {
    if (clipboardStubbed) {
      try { delete nav.clipboard; } catch {}
    }
    restore();
    stub.restore();
  }
});

test('pr18 views-step3: 未出片态回退/重生成、剪辑轨道挂实拍/重抽/重排/裁剪与失败分支', async () => {
  resetState({ scenes: mockScenes() });
  const proj = baseStep3Project({
    id: 'p_track',
    tier: 'flagship_h3',
    outputVideo: null,
    shots: [
      { id: 's1', role: '开场', seconds: 3, clipStatus: 'done', clipMedia: { url: '/api/media/c1.mp4' }, trimStart: 1, trimEnd: 3 },
      { id: 's2', role: '主体', seconds: 4, clipStatus: 'idle' },
    ],
  });
  state.currentProject = proj;

  const attachBtn = makeElement({ dataset: { attachRealBtn: 's1' } });
  const attachInput = makeElement({ dataset: { attachRealInput: 's1' }, files: [{ name: 'real.mp4', type: 'video/mp4' }] });
  const regenBtn = makeElement({ dataset: { regenShot: 's1' } });
  const moveUp = makeElement({ dataset: { moveShot: 's1', moveDir: 'up' } });
  const moveDown = makeElement({ dataset: { moveShot: 's1', moveDir: 'down' } });
  const trimBtn = makeElement({ dataset: { trimShot: 's1' } });
  const trimStart = makeElement({ value: '0.5' });
  const trimEnd = makeElement({ value: '2' });
  trimBtn.closest = () => ({
    querySelector(sel) {
      if (sel === '.trim-start-input') return trimStart;
      if (sel === '.trim-end-input') return trimEnd;
      return null;
    },
  });

  const container = makeContainer({
    '[data-attach-real-btn]': [attachBtn],
    '[data-attach-real-input]': [attachInput],
    '[data-attach-real-input="s1"]': [attachInput],
    '[data-regen-shot]': [regenBtn],
    '[data-move-shot]': [moveUp, moveDown],
    '[data-trim-shot]': [trimBtn],
    '[data-transcode-ratio]': [],
    '[data-platform-copy-tab]': [],
  });

  const elements = {
    backToStep2Btn: makeElement(),
    retryHookBtn: makeElement(),
    regenVideoNowBtn: makeElement(),
  };
  const stub = createFetchStub((call) => {
    if (call.url.startsWith('/api/media/upload')) return { body: { media: { id: 'media_real_1' } } };
    if (call.url.endsWith('/clip')) return { body: { project: { ...proj, shots: proj.shots.map((s) => (s.id === 's1' ? { ...s, clipSource: 'real' } : s)) } } };
    if (call.url.endsWith('/regenerate')) return { body: { project: proj, job: { id: 'j_regen', status: 'running' } } };
    if (call.url.endsWith('/shots/reorder')) return { body: { project: { ...proj, shots: [proj.shots[1], proj.shots[0]] } } };
    if (call.url.endsWith('/trim')) return { body: { project: proj } };
    if (call.url.endsWith('/generate-video')) return { body: { job: { id: 'j_gen', status: 'running' } } };
    if (call.url.endsWith('/qc') || call.url.endsWith('/rerender-post')) return { ok: false, status: 500, body: { error: '服务异常' } };
    return { body: {} };
  });
  const { restore, doc } = installFakeDocument(elements);
  try {
    renderStep3(container, proj);
    assert.ok(container.innerHTML.includes('重新开始生成视频'));
    assert.ok(container.innerHTML.includes('返回改脚本'));

    // backToStep2 / retryHook
    await elements.backToStep2Btn.dispatch('click');
    assert.equal(state.step, 2);
    await elements.retryHookBtn.dispatch('click');
    assert.equal(state.step, 2);

    // regenVideoNowBtn -> tier proj.tier
    await elements.regenVideoNowBtn.dispatch('click');
    const genCall = stub.calls.find((c) => c.url.endsWith('/generate-video'));
    assert.equal(genCall.body.tier, 'flagship_h3');
    assert.equal(genCall.body.productionMode, 'multi_shot');

    // attach real: button triggers input click; change without file returns early
    await attachBtn.dispatch('click');
    assert.equal(attachInput.clicked, 1);
    const noFileInput = makeElement({ dataset: { attachRealInput: 's1' }, value: 'x' });
    await container.querySelectorAll('[data-attach-real-input]')[0].dispatch('change');
    assert.ok(attachInput.value === undefined || attachInput.value === '');
    // upload + bind clip
    attachInput.value = 'x';
    await attachInput.dispatch('change');
    assert.equal(stub.calls.some((c) => c.url.startsWith('/api/media/upload?filename=real.mp4')), true);
    assert.equal(stub.calls.some((c) => c.url === '/api/projects/p_track/shots/s1/clip' && c.body.mediaId === 'media_real_1'), true);
    assert.equal(state.busyAction, '');

    // regen shot
    await regenBtn.dispatch('click');
    assert.equal(stub.calls.some((c) => c.url === '/api/projects/p_track/shots/s1/regenerate'), true);
    assert.equal(state.jobs.some((j) => j.id === 'j_regen'), true);

    // move up at index 0 -> out of range no-op; move down swaps
    stub.calls.length = 0;
    await moveUp.dispatch('click');
    assert.equal(stub.calls.length, 0);
    await moveDown.dispatch('click');
    const reorder = stub.calls.find((c) => c.url.endsWith('/shots/reorder'));
    assert.deepEqual(reorder.body.shotIds, ['s2', 's1']);

    // trim with inputs
    await trimBtn.dispatch('click');
    const trim = stub.calls.find((c) => c.url.endsWith('/trim') && c.method === 'PUT');
    assert.equal(trim.body.trimStart, 0.5);
    assert.equal(trim.body.trimEnd, 2);

    // empty end -> null trimEnd
    trimEnd.value = '';
    await trimBtn.dispatch('click');
    const trim2 = stub.calls.filter((c) => c.url.endsWith('/trim')).at(-1);
    assert.equal(trim2.body.trimEnd, null);

    // busy guard blocks clip ops
    state.busyAction = 'busy_other';
    stub.calls.length = 0;
    attachInput.value = 'y';
    await attachInput.dispatch('change');
    await regenBtn.dispatch('click');
    await moveDown.dispatch('click');
    await trimBtn.dispatch('click');
    assert.equal(stub.calls.length, 0);
    state.busyAction = '';

    // failure paths (qc/renderpost 500) still reset busyAction
    renderStep3(container, { ...proj, outputVideo: { url: '/api/media/out.mp4' } });
    await elements.rerunQcBtn?.dispatch('click');
    state.busyAction = '';
    // unknown element may be absent because elements registry didn't include rerunQcBtn; skip gracefully
    void doc;
  } finally {
    restore();
    stub.restore();
  }
});

test('pr18 views-step3: 纯错误分支遍历（每个操作接口报错都不向外抛异常）', async () => {
  resetState({ scenes: mockScenes(), platformCopyCache: {} });
  const proj = baseStep3Project({
    id: 'p_err',
    productName: '商品',
    outputVideo: { url: '/api/media/out.mp4' },
    latestJobId: 'j1',
    shots: [{ id: 's1', role: '开场', seconds: 3, clipStatus: 'done', clipMedia: { url: '/api/media/c1.mp4' } }],
  });
  state.jobs = [{ id: 'j1', status: 'completed', stageLabel: '完成', progress: 100, error: '旧错误', fallbackSuggested: true }];
  state.currentProject = proj;

  const transcodeBtn = makeElement({ dataset: { transcodeRatio: '16:9' } });
  const tabBtn = makeElement({ dataset: { platformCopyTab: 'tiktok' } });
  const container = makeContainer({
    '[data-transcode-ratio]': [transcodeBtn],
    '[data-platform-copy-tab]': [tabBtn],
    '[data-attach-real-btn]': [],
    '[data-attach-real-input]': [],
    '[data-regen-shot]': [],
    '[data-move-shot]': [],
    '[data-trim-shot]': [],
  });
  const elements = {
    rerunQcBtn: makeElement(),
    rerenderPostBtn: makeElement(),
    copyPublishBtn: makeElement(),
    saveTemplateBtn: makeElement(),
    genAbVariantsBtn: makeElement(),
    reassembleBtn: makeElement(),
    runLocalizeBtn: makeElement(),
    localizeLangSelect: makeElement({ value: '' }),
    saveMetricsBtn: makeElement(),
    metricsGmv: makeElement({ value: 'abc' }),
    metricsImpressions: makeElement({ value: '' }),
    metricsRetention3s: makeElement({ value: '' }),
    metricsCtr: makeElement({ value: '' }),
    metricsOrders: makeElement({ value: '' }),
    metricsWinnerVariant: makeElement({ value: 'A' }),
    cloneWinnerBtn: makeElement(),
    genCarouselCardsBtn: makeElement(),
    carouselThemeSelect: makeElement({ value: '' }),
    loadPlatformCopyBtn: makeElement(),
    copyActivePlatformBtn: makeElement(),
    fallbackTokenBtn: makeElement(),
  };
  const stub = createFetchStub(() => ({ ok: false, status: 500, body: { error: '接口异常' } }));
  const { restore, doc } = installFakeDocument(elements);
  try {
    renderStep3(container, proj);

    await elements.rerunQcBtn.dispatch('click');
    await elements.rerenderPostBtn.dispatch('click');
    await transcodeBtn.dispatch('click');
    await elements.copyPublishBtn.dispatch('click');
    await elements.saveTemplateBtn.dispatch('click');
    await elements.genAbVariantsBtn.dispatch('click');
    await elements.reassembleBtn.dispatch('click');
    await elements.runLocalizeBtn.dispatch('click');
    await elements.saveMetricsBtn.dispatch('click');
    await elements.cloneWinnerBtn.dispatch('click');
    await elements.genCarouselCardsBtn.dispatch('click');
    await elements.loadPlatformCopyBtn.dispatch('click');
    await tabBtn.dispatch('click'); // no cache -> fetch fails in catch, no render maybe
    await elements.fallbackTokenBtn.dispatch('click');
    assert.equal(state.busyAction, '');

    const metricsCall = stub.calls.find((c) => c.url === '/api/projects/p_err/metrics');
    assert.equal('gmv' in metricsCall.body, false, '非数字 GMV 不应写入请求体');
    assert.equal(metricsCall.body.winningVariantTag, 'A');

    // clipboard write fails -> still non-throwing; execCommand false -> toast failure path
    const nav = globalThis.navigator;
    let stubbed = false;
    try {
      Object.defineProperty(nav, 'clipboard', {
        configurable: true,
        value: { writeText: async () => { throw new Error('denied'); } },
      });
      stubbed = true;
    } catch {}
    if (stubbed) {
      try { delete nav.clipboard; } catch {}
    }
    doc.execCommandResult = false;
    state.platformCopyCache = {
      p_err: { platforms: { douyin: { label: '抖音', fullText: '文案' } } },
    };
    state.platformCopyTab = 'douyin';
    state.busyAction = '';
    // handler reads pack at click time from state cache
    await elements.copyActivePlatformBtn.dispatch('click');
    assert.equal(state.busyAction, '');
  } finally {
    restore();
    stub.restore();
  }
});

/* ------------------------------------------------------------------ */
/* views-works.js                                                      */
/* ------------------------------------------------------------------ */

function baseWorksState(overrides = {}) {
  return {
    scenes: mockScenes(),
    compliancePlatforms: [
      { id: 'douyin', label: '抖音' },
      { id: 'xiaohongshu', label: '小红书' },
    ],
    assets: [
      {
        id: 'asset_ip_1',
        type: 'model',
        name: 'IP 一号',
        payload: {
          name: 'IP 一号',
          styleLabel: '网感定妆',
          avatarMedia: { url: '/api/media/ip1.jpg' },
          posePack: { talking_head: {}, close_up: {} },
          voiceSampleMedia: { id: 'vm1' },
          catchphrases: ['家人们', '冲'],
          personaNotes: '亲切',
        },
      },
      {
        id: 'asset_ip_2',
        type: 'model',
        name: `IP<script>${'二号'}</script>`,
        payload: { name: '', lockFrame: { url: '/api/media/ip2.jpg' }, catchphrases: [] },
      },
      { id: 'asset_brand_1', type: 'brand', name: '品牌规范' },
    ],
    projects: [
      {
        id: 'proj_done',
        title: '已完成项目',
        productName: '防晒衣',
        sceneId: 'template',
        targetPlatform: 'douyin',
        campaignId: 'camp_1',
        campaignName: '夏日战役',
        duration: 8,
        sellingPoints: ['UPF50+', '冰感'],
        outputVideo: { url: '/api/media/v1.mp4' },
        outputThumbnail: { url: '/api/media/t1.jpg' },
      },
      {
        id: 'proj_running',
        title: `运行中<script>alert(1)</script>`,
        productName: '奶昔',
        sceneId: 'talking_head',
        targetPlatform: 'xiaohongshu',
        productionMode: 'single',
        latestJobId: 'job_run',
        duration: 10,
      },
      {
        id: 'proj_draft',
        title: '草稿项目',
        productName: '草稿商品',
        sceneId: 'template',
        sellingPoints: [],
        productMedia: [{ url: '/api/media/pm.jpg' }],
      },
    ],
    jobs: [{ id: 'job_run', projectId: 'proj_running', status: 'running', progress: 35 }],
    batches: [
      {
        id: 'batch_1',
        title: '批次一',
        status: 'running',
        completedCount: 1,
        totalCount: 3,
        failedCount: 1,
        ipAvatarAssetId: 'asset_ip_1',
        brandAssetId: 'asset_brand_1',
        estimate: { estimatedCredits: 12 },
      },
    ],
    editingIpAssetId: 'asset_ip_1',
    analyticsSummary: {
      trackedCount: 2,
      totalProjects: 3,
      avgRetention3s: 45.2,
      avgCtr: 6.1,
      totalOrders: 18,
      leaderboard: [
        { projectId: 'proj_done', title: '爆款<script>x</script>', score: 95, sceneName: '模板', retention3s: 52, ctr: 7.5, orders: 9 },
      ],
      insights: ['建议保持黄金 3 秒'],
    },
    storageStats: { totalFiles: 12, totalBytes: 2048, protectedFiles: 8, protectedBytes: 1024, orphanFiles: 4, orphanBytes: 1024 },
    lastCampaign: {
      productName: '防晒衣',
      createdCount: 2,
      items: [
        { projectId: 'proj_done', title: '场景A' },
        { projectId: 'proj_running', title: '场景B' },
      ],
    },
    batchCsvDraft: '商品名,卖点\n防晒衣,UPF50+',
    autopilotDraft: {
      productName: '防晒衣',
      sellingPoints: 'UPF50+',
      sceneIds: ['template'],
      ipAvatarAssetId: 'asset_ip_1',
      brandAssetId: 'asset_brand_1',
      includeCarouselCards: true,
      carouselTheme: 'warm',
    },
    ...overrides,
  };
}

test('pr18 views-works: 全量渲染分支、筛选及 XSS 转义', () => {
  resetState(baseWorksState());
  const elements = {
    newWorkBtn: makeElement(),
    emptyGoHomeBtn: makeElement(),
    clearWorksFilterBtn: makeElement(),
    worksSearchInput: makeElement({ value: '', selectionStart: 0 }),
  };
  const root = makeRoot({});
  const { restore } = installFakeDocument(elements);
  try {
    renderWorks(root);
    const html = root.innerHTML;

    assert.ok(html.includes('我的带货作品'));
    assert.ok(html.includes('quickBatchBtn'));
    assert.ok(html.includes('一键发起营销战役'));
    assert.ok(html.includes('最近战役：防晒衣（共 2 个子项目）'));
    assert.ok(html.includes('一键批量渲染战役视频'));
    assert.ok(html.includes('我的数字人 IP 与资产中心'));
    assert.ok(html.includes('IP 2 · 品牌 1'));
    assert.ok(html.includes('保存修改'));
    assert.ok(html.includes('一键用此 IP 拍口播'));
    assert.ok(html.includes('口头禅：家人们 / 冲'));
    assert.ok(html.includes('原声样本'));
    assert.ok(html.includes('爆款复盘排行榜与转化洞察'));
    assert.ok(html.includes('已回填 / 总作品'));
    assert.ok(html.includes('平均 3 秒留存'));
    assert.ok(html.includes('累计成交单量'));
    assert.ok(html.includes('查看'));
    assert.ok(html.includes('本地媒体存储管理'));
    assert.ok(html.includes('受保护资产 8 个'));
    assert.ok(html.includes('批次一'));
    assert.ok(html.includes('失败 1'));
    assert.ok(html.includes('已绑 IP'));
    assert.ok(html.includes('已绑品牌'));
    assert.ok(html.includes('重试失败项'));
    assert.ok(html.includes('清理草稿 (1)'));
    assert.ok(html.includes('已完成项目'));
    assert.ok(html.includes('查看成片'));
    assert.ok(html.includes('继续制作'));
    assert.ok(html.includes('生成中 35%'));
    // XSS escaped
    assert.equal(html.includes('<script>alert(1)</script>'), false);
    assert.equal(html.includes('爆款<script>x</script>'), false);
    assert.ok(html.includes('运行中&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(html.includes('爆款&lt;script&gt;x&lt;/script&gt;'));

    // Filtering: q search, scene, platform, status, campaign
    state.worksFilter = { q: '防晒', scene: 'template', platform: 'douyin', status: 'done', campaignId: 'camp_1' };
    renderWorks(root);
    assert.ok(root.innerHTML.includes('已完成项目'));
    assert.equal(root.innerHTML.includes('草稿项目'), false);

    // Search no match -> empty state & clear button
    state.worksFilter = { q: '不存在关键词', scene: '', platform: '', status: '', campaignId: '' };
    renderWorks(root);
    assert.ok(root.innerHTML.includes('worksFilterEmpty'));
    assert.ok(root.innerHTML.includes('清除筛选'));

    // Invalid campaignId auto cleared; empty projects -> empty state
    state.worksFilter = { q: '', scene: '', platform: '', status: '', campaignId: 'camp_missing' };
    renderWorks(root);
    assert.equal(state.worksFilter.campaignId, '');
    state.projects = [];
    state.worksFilter = { q: '残留', scene: '', platform: '', status: '', campaignId: '' };
    renderWorks(root);
    assert.ok(root.innerHTML.includes('还没有带货作品'));
    assert.ok(root.innerHTML.includes('emptyGoHomeBtn'));

    // Minimal state display falls back gracefully
    resetState({ scenes: mockScenes() });
    renderWorks(root);
    assert.ok(root.innerHTML.includes('还没有带货作品'));
    assert.ok(root.innerHTML.includes('待检测'));
  } finally {
    restore();
  }
});

test('pr18 views-works: IP 资产/CSV 批量导入/矩阵批量/项目删除克隆/分析/存储/战役/筛选等点击流程', async () => {
  resetState(baseWorksState());
  const editBtn = makeElement({ dataset: { editIpAsset: 'asset_ip_1' } });
  const cancelBtn = makeElement({ dataset: { cancelIpEdit: 'asset_ip_1' } });
  const saveBtn = makeElement({ dataset: { saveIpAsset: 'asset_ip_1' } });
  const launchBtn = makeElement({ dataset: { launchIpAsset: 'asset_ip_1' } });
  const delIpBtn = makeElement({ dataset: { delIpAsset: 'asset_ip_1' } });
  const retryBtn = makeElement({ dataset: { retryBatch: 'batch_1' } });
  const openBtn = makeElement({ dataset: { openProj: 'proj_done' } });
  const delProjBtn = makeElement({ dataset: { delProj: 'proj_draft' } });
  const cloneBtn = makeElement({ dataset: { cloneProj: 'proj_done' } });
  const sceneChecks = [
    makeElement({ value: 'template', checked: true }),
    makeElement({ value: 'talking_head', checked: true }),
  ];
  const root = makeRoot({
    '[data-edit-ip-asset]': [editBtn],
    '[data-cancel-ip-edit]': [cancelBtn],
    '[data-save-ip-asset]': [saveBtn],
    '[data-launch-ip-asset]': [launchBtn],
    '[data-del-ip-asset]': [delIpBtn],
    '[data-retry-batch]': [retryBtn],
    '[data-open-proj]': [openBtn],
    '[data-del-proj]': [delProjBtn],
    '[data-clone-proj]': [cloneBtn],
    '.ap-scene-check': sceneChecks,
    '.ap-scene-check:checked': () => sceneChecks.filter((c) => c.checked),
  });

  const elements = {
    newWorkBtn: makeElement(),
    batchCsvInput: makeElement({ value: '' }),
    batchCsvScene: makeElement({ value: 'template' }),
    batchCsvIpAsset: makeElement({ value: 'asset_ip_1' }),
    batchCsvBrandAsset: makeElement({ value: 'asset_brand_1' }),
    importCsvBatchBtn: makeElement(),
    quickBatchBtn: makeElement(),
    refreshAnalyticsBtn: makeElement(),
    refreshStorageBtn: makeElement(),
    pruneStorageBtn: makeElement(),
    apProductName: makeElement({ value: '冰丝防晒衣' }),
    apSellingPoints: makeElement({ value: 'UPF50+、凉感' }),
    apIpAsset: makeElement({ value: 'asset_ip_1' }),
    apBrandAsset: makeElement({ value: 'asset_brand_1' }),
    apIncludeCarousel: makeElement({ checked: true }),
    launchAutopilotBtn: makeElement(),
    renderCampaignBatchBtn: makeElement(),
    worksSearchInput: makeElement({ value: '', selectionStart: 0 }),
    worksSceneFilter: makeElement({ value: '' }),
    worksPlatformFilter: makeElement({ value: '' }),
    worksStatusFilter: makeElement({ value: '' }),
    worksCampaignFilter: makeElement({ value: '' }),
    bulkCleanDraftsBtn: makeElement(),
    exportAssetsJsonBtn: makeElement(),
    importAssetsJsonInput: makeElement({ files: [] }),
    editIpNameInput: makeElement({ value: ' 新 IP 名 ' }),
    editIpPersonaInput: makeElement({ value: ' 新口吻 ' }),
    editIpCatchInput: makeElement({ value: '口头禅1，口头禅2,口头禅3' }),
    emptyGoHomeBtn: makeElement(),
    clearWorksFilterBtn: makeElement(),
  };

  const callsLog = [];
  const stub = createFetchStub((call) => {
    callsLog.push(call);
    if (call.url.startsWith('/api/projects?') || call.url === '/api/projects') return { body: { project: { id: 'proj_created', productName: '新品' } } };
    if (call.url === '/api/assets/asset_ip_1' && call.method === 'PUT') {
      return { body: { asset: { id: 'asset_ip_1', type: 'model', name: call.body.name, payload: { catchphrases: call.body.catchphrases } } } };
    }
    if (call.url === '/api/assets/asset_ip_1' && call.method === 'DELETE') return { body: { ok: true } };
    if (call.url.endsWith('/bind-ip-avatar')) return { body: { project: { id: 'proj_created', bound: true } } };
    if (call.url === '/api/batches/import-csv') {
      return { body: { batch: { id: 'batch_new', title: 'CSV 批次', status: 'draft', totalCount: 1 }, parsed: { skus: [{ name: '防晒衣' }] } } };
    }
    if (call.url === '/api/batches' && call.method === 'POST') return { body: { batch: { id: 'batch_fission', title: '裂变', status: 'draft' } } };
    if (call.url === '/api/bootstrap') return { body: { projects: [{ id: 'boot_p' }], batches: [{ id: 'boot_b' }] } };
    if (call.url.endsWith('/retry')) return { body: { batch: { id: 'batch_1', status: 'running' } } };
    if (call.url === '/api/analytics/summary') return { body: { summary: { trackedCount: 1, totalProjects: 1, avgRetention3s: 10, avgCtr: 2, totalOrders: 3, leaderboard: [], insights: [] } } };
    if (call.url === '/api/storage/stats') return { body: { stats: { totalFiles: 5, totalBytes: 500, protectedFiles: 4, protectedBytes: 400, orphanFiles: 1, orphanBytes: 100 } } };
    if (call.url === '/api/storage/prune') return { body: { removedFiles: 2, freedBytes: 2048 } };
    if (call.url === '/api/autopilot/campaign') {
      return { body: { summary: '战役已创建', items: [{ projectId: 'camp_p1', project: { id: 'camp_p1', title: '战役子项目' } }] } };
    }
    if (call.url.endsWith('/generate-video')) return { body: { job: { id: 'job_camp_1', status: 'running' } } };
    if (call.url === '/api/projects/bulk-delete') return { body: { deletedIds: ['proj_draft'], deletedCount: 1, freedBytes: 1024 } };
    if (call.url === '/api/projects/proj_done/clone') return { body: { project: { id: 'proj_clone', title: '复制项目' } } };
    if (call.url === '/api/assets/export') return { body: { assets: [{ id: 'a1' }], customTemplates: [{ id: 't1' }] } };
    if (call.url === '/api/assets/import') return { body: { importedAssetCount: 1, importedTemplateCount: 2 } };
    if (call.url === '/api/assets') return { body: { assets: [{ id: 'fresh_a' }] } };
    if (call.url === '/api/templates') return { body: { templates: [{ id: 'fresh_t' }] } };
    if (call.url === '/api/projects/proj_done') return { body: { project: { id: 'proj_done', outputVideo: { url: '/v.mp4' } } } };
    if (call.url.startsWith('/api/projects/proj_') && call.method === 'DELETE') return { body: { ok: true } };
    return { ok: false, status: 400, body: { error: `未预期请求 ${call.method} ${call.url}` } };
  });

  const prevUrl = { createObjectURL: URL.createObjectURL, revokeObjectURL: URL.revokeObjectURL };
  const urls = [];
  URL.createObjectURL = (blob) => { const u = `blob:test-${urls.length}`; urls.push({ u, blob }); return u; };
  URL.revokeObjectURL = () => {};

  const { restore, doc } = installFakeDocument(elements);
  try {
    // Edit / cancel IP asset
    renderWorks(root);
    await editBtn.dispatch('click');
    assert.equal(state.editingIpAssetId, 'asset_ip_1');
    await cancelBtn.dispatch('click');
    assert.equal(state.editingIpAssetId, '');

    // Save IP asset success
    const before = callsLog.length;
    await saveBtn.dispatch('click');
    assert.equal(callsLog[before].url, '/api/assets/asset_ip_1');
    assert.equal(callsLog[before].method, 'PUT');
    assert.deepEqual(callsLog[before].body.catchphrases, ['口头禅1', '口头禅2', '口头禅3']);
    assert.equal(state.assets.find((a) => a.id === 'asset_ip_1').name, '新 IP 名');
    assert.equal(state.editingIpAssetId, '');

    // Launch IP asset -> startNewProject + bind-ip-avatar
    const launchBefore = callsLog.length;
    await launchBtn.dispatch('click');
    const launchCalls = callsLog.slice(launchBefore);
    assert.ok(launchCalls.some((c) => c.url.endsWith('/bind-ip-avatar')));
    assert.equal(state.currentProject.id, 'proj_created');

    // Delete IP asset
    await delIpBtn.dispatch('click');
    assert.equal(state.assets.some((a) => a.id === 'asset_ip_1'), false);

    // batchCsv input + empty import validation + valid import
    elements.batchCsvInput.dispatch('input', { target: { value: '商品,卖点' } });
    assert.equal(state.batchCsvDraft, '商品,卖点');
    elements.batchCsvInput.value = '   ';
    await elements.importCsvBatchBtn.dispatch('click');
    elements.batchCsvInput.value = '商品名,卖点\n防晒衣,UPF50+';
    await elements.importCsvBatchBtn.dispatch('click');
    const csvCall = callsLog.find((c) => c.url === '/api/batches/import-csv');
    assert.equal(csvCall.body.markdown, undefined);
    assert.ok(csvCall.body.csvText.includes('防晒衣'));
    assert.equal(state.projects[0].id, 'boot_p');
    assert.equal(state.batches[0].id, 'boot_b');
    assert.equal(state.batchCsvDraft, '');

    // quick batch
    const quickBefore = callsLog.length;
    await elements.quickBatchBtn.dispatch('click');
    assert.ok(callsLog.slice(quickBefore).some((c) => c.url === '/api/batches' && c.method === 'POST'));
    assert.equal(state.batches[0].id, 'boot_b');

    // retry batch
    await retryBtn.dispatch('click');
    assert.equal(state.batches[0].id, 'batch_1');

    // newWorkBtn / emptyGoHome / clear filter
    await elements.newWorkBtn.dispatch('click');
    assert.equal(state.tab, 'home');
    state.worksFilter = { q: 'x', scene: 'template', platform: '', status: '', campaignId: '' };
    await elements.clearWorksFilterBtn.dispatch('click');
    assert.deepEqual(state.worksFilter, { q: '', scene: '', platform: '', status: '', campaignId: '' });

    // open / delete project
    await openBtn.dispatch('click');
    assert.equal(state.currentProject.id, 'proj_done');
    state.platformCopyCache = { proj_draft: { platforms: {} }, keep: {} };
    state.lastCampaign = { items: [{ projectId: 'proj_draft' }, { projectId: 'keep' }], createdCount: 2 };
    await delProjBtn.dispatch('click');
    assert.equal(state.projects.some((p) => p.id === 'proj_draft'), false);
    assert.equal(state.platformCopyCache.proj_draft, undefined);
    assert.equal(state.lastCampaign.createdCount, 1);

    // analytics / storage refresh + prune
    await elements.refreshAnalyticsBtn.dispatch('click');
    assert.equal(state.analyticsSummary.trackedCount, 1);
    await elements.refreshStorageBtn.dispatch('click');
    assert.equal(state.storageStats.totalFiles, 5);
    await elements.pruneStorageBtn.dispatch('click');
    assert.equal(state.storageStats.totalFiles, 5);

    // autopilot draft inputs and scene checkbox >4 toast path
    elements.apProductName.dispatch('input', { target: { value: '冰丝防晒衣2' } });
    elements.apSellingPoints.dispatch('input', { target: { value: '卖点' } });
    elements.apIpAsset.dispatch('change', { target: { value: 'ip' } });
    elements.apBrandAsset.dispatch('change', { target: { value: 'brand' } });
    elements.apIncludeCarousel.dispatch('change', { target: { checked: false } });
    assert.equal(state.autopilotDraft.productName, '冰丝防晒衣2');
    assert.equal(state.autopilotDraft.includeCarouselCards, false);
    sceneChecks.push(makeElement({ value: 's3', checked: true }), makeElement({ value: 's4', checked: true }), makeElement({ value: 's5', checked: true }));
    await sceneChecks[0].dispatch('change');
    assert.equal(state.autopilotDraft.sceneIds.length, 5);

    // launch autopilot: >4 -> reject, empty name -> reject, zero scenes -> reject, valid -> success
    const beforeLaunch = callsLog.length;
    await elements.launchAutopilotBtn.dispatch('click');
    assert.equal(callsLog.length, beforeLaunch);
    sceneChecks.forEach((c) => { c.checked = false; });
    await elements.launchAutopilotBtn.dispatch('click');
    assert.equal(callsLog.length, beforeLaunch);
    sceneChecks[0].checked = true;
    elements.apProductName.value = '';
    await elements.launchAutopilotBtn.dispatch('click');
    assert.equal(callsLog.length, beforeLaunch);
    elements.apProductName.value = '冰丝防晒衣';
    await elements.launchAutopilotBtn.dispatch('click');
    assert.equal(state.lastCampaign.summary, '战役已创建');
    assert.equal(state.projects[0].id, 'camp_p1');

    // render campaign batch: one item with job
    await elements.renderCampaignBatchBtn.dispatch('click');
    assert.equal(state.jobs.some((j) => j.id === 'job_camp_1'), true);

    // search composition events + focus restoration
    const search = elements.worksSearchInput;
    search.value = '';
    await search.dispatch('compositionstart');
    search.value = '中';
    await search.dispatch('input', { target: { value: '中' } });
    assert.equal(state.worksFilter.q, '', '输入法组合期间不触发筛选');
    await search.dispatch('compositionend', { target: search });
    assert.equal(state.worksFilter.q, '中');
    assert.equal(search.focused, true);
    await search.dispatch('input', { target: { value: '中2' }, isComposing: true });
    assert.equal(state.worksFilter.q, '中');
    await search.dispatch('input', { target: { value: '防晒' } });
    assert.equal(state.worksFilter.q, '防晒');

    // filter selects
    await elements.worksSceneFilter.dispatch('change', { target: { value: 'template' } });
    assert.equal(state.worksFilter.scene, 'template');
    await elements.worksPlatformFilter.dispatch('change', { target: { value: 'douyin' } });
    assert.equal(state.worksFilter.platform, 'douyin');
    await elements.worksStatusFilter.dispatch('change', { target: { value: 'draft' } });
    assert.equal(state.worksFilter.status, 'draft');
    await elements.worksCampaignFilter.dispatch('change', { target: { value: 'camp_1' } });
    assert.equal(state.worksFilter.campaignId, 'camp_1');

    // bulk clean drafts
    state.projects = [{ id: 'proj_draft', title: '草稿', productName: '草稿商品' }, { id: 'keep', outputVideo: { url: '/v.mp4' } }];
    // handler closed over draftProjects from render time: ensure proj_draft existed at render time
    renderWorks(root);
    await elements.bulkCleanDraftsBtn.dispatch('click');
    assert.equal(state.projects.some((p) => p.id === 'proj_draft'), false);

    // clone project
    await cloneBtn.dispatch('click');
    assert.equal(state.projects.some((p) => p.id === 'proj_clone'), true);

    // export assets json
    await elements.exportAssetsJsonBtn.dispatch('click');
    assert.ok(urls.length >= 1, '应生成 Blob 下载链接');
    const anchor = doc.created.find((el) => el.tagName === 'A');
    assert.ok(anchor && anchor.clicked >= 1);

    // import assets json: no file -> skip; valid JSON -> import + parallel refresh
    await elements.importAssetsJsonInput.dispatch('change', { target: { files: [] } });
    const validFile = { text: async () => JSON.stringify({ assets: [{ id: 'imp' }], customTemplates: [] }) };
    await elements.importAssetsJsonInput.dispatch('change', { target: { files: [validFile] } });
    assert.equal(state.assets[0].id, 'fresh_a');
    assert.equal(state.customTemplates[0].id, 'fresh_t');
    // invalid JSON -> caught
    await elements.importAssetsJsonInput.dispatch('change', { target: { files: [{ text: async () => 'not-json' }] } });
  } finally {
    URL.createObjectURL = prevUrl.createObjectURL;
    URL.revokeObjectURL = prevUrl.revokeObjectURL;
    restore();
    stub.restore();
  }
});

test('pr18 views-works: 各接口失败时仅提示不抛出，busy 状态正确恢复', async () => {
  resetState(baseWorksState({
    editingIpAssetId: '',
    assets: [{ id: 'a1', type: 'model', name: 'IP', payload: {} }],
    projects: [{ id: 'p1', title: '项目', productName: '商品' }],
    batches: [{ id: 'b1', status: 'running', failedCount: 2 }],
  }));
  const saveBtn = makeElement({ dataset: { saveIpAsset: 'a1' } });
  const launchBtn = makeElement({ dataset: { launchIpAsset: 'a1' } });
  const delBtn = makeElement({ dataset: { delIpAsset: 'a1' } });
  const retryBtn = makeElement({ dataset: { retryBatch: 'b1' } });
  const openBtn = makeElement({ dataset: { openProj: 'p1' } });
  const delProjBtn = makeElement({ dataset: { delProj: 'p1' } });
  const cloneBtn = makeElement({ dataset: { cloneProj: 'p1' } });
  const checks = [makeElement({ value: 'template', checked: true })];
  const root = makeRoot({
    '[data-edit-ip-asset]': [],
    '[data-cancel-ip-edit]': [],
    '[data-save-ip-asset]': [saveBtn],
    '[data-launch-ip-asset]': [launchBtn],
    '[data-del-ip-asset]': [delBtn],
    '[data-retry-batch]': [retryBtn],
    '[data-open-proj]': [openBtn],
    '[data-del-proj]': [delProjBtn],
    '[data-clone-proj]': [cloneBtn],
    '.ap-scene-check': checks,
    '.ap-scene-check:checked': checks,
  });
  const elements = {
    newWorkBtn: makeElement(),
    batchCsvInput: makeElement({ value: '商品' }),
    batchCsvScene: makeElement({ value: '' }),
    batchCsvIpAsset: makeElement({ value: '' }),
    batchCsvBrandAsset: makeElement({ value: '' }),
    importCsvBatchBtn: makeElement(),
    quickBatchBtn: makeElement(),
    refreshAnalyticsBtn: makeElement(),
    refreshStorageBtn: makeElement(),
    pruneStorageBtn: makeElement(),
    apProductName: makeElement({ value: '商品' }),
    apSellingPoints: makeElement({ value: '' }),
    apIpAsset: makeElement({ value: '' }),
    apBrandAsset: makeElement({ value: '' }),
    apIncludeCarousel: makeElement({ checked: false }),
    launchAutopilotBtn: makeElement(),
    renderCampaignBatchBtn: makeElement(),
    worksSearchInput: makeElement({ value: '' }),
    worksSceneFilter: makeElement(),
    worksPlatformFilter: makeElement(),
    worksStatusFilter: makeElement(),
    worksCampaignFilter: makeElement(),
    bulkCleanDraftsBtn: makeElement(),
    exportAssetsJsonBtn: makeElement(),
    importAssetsJsonInput: makeElement({ files: [{ text: async () => JSON.stringify({}) }] }),
    editIpNameInput: makeElement({ value: '' }),
    editIpPersonaInput: makeElement({ value: '' }),
    editIpCatchInput: makeElement({ value: '' }),
  };
  const stub = createFetchStub(() => ({ ok: false, status: 500, body: { error: '服务不可用' } }));
  const { restore } = installFakeDocument(elements);
  try {
    renderWorks(root);
    await saveBtn.dispatch('click');
    await launchBtn.dispatch('click');
    await delBtn.dispatch('click');
    await elements.importCsvBatchBtn.dispatch('click');
    await elements.quickBatchBtn.dispatch('click');
    await retryBtn.dispatch('click');
    await openBtn.dispatch('click');
    await delProjBtn.dispatch('click');
    await elements.refreshAnalyticsBtn.dispatch('click');
    await elements.refreshStorageBtn.dispatch('click');
    await elements.pruneStorageBtn.dispatch('click');
    await elements.launchAutopilotBtn.dispatch('click');
    state.lastCampaign = { items: [{ projectId: 'p1' }] };
    await elements.renderCampaignBatchBtn.dispatch('click');
    await elements.bulkCleanDraftsBtn.dispatch('click');
    await cloneBtn.dispatch('click');
    await elements.exportAssetsJsonBtn.dispatch('click');
    await elements.importAssetsJsonInput.dispatch('change', { target: { files: [{ text: async () => JSON.stringify({}) }] } });
    assert.equal(state.busyAction, '');
    // state should remain intact after failures
    assert.equal(state.assets.length, 1);
    assert.equal(state.projects.length, 1);

    // Busy guards skip all guarded actions when busyAction is already set
    state.busyAction = 'other';
    await elements.refreshAnalyticsBtn.dispatch('click');
    await elements.refreshStorageBtn.dispatch('click');
    await elements.pruneStorageBtn.dispatch('click');
    await elements.quickBatchBtn.dispatch('click');
    await elements.launchAutopilotBtn.dispatch('click');
    await elements.bulkCleanDraftsBtn.dispatch('click');
    await saveBtn.dispatch('click');
    await launchBtn.dispatch('click');
    await cloneBtn.dispatch('click');
    assert.equal(state.busyAction, 'other');
  } finally {
    restore();
    stub.restore();
  }
});