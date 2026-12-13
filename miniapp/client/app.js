const hostApi = window.miniapp ?? window.mcode?.miniapp ?? null;

const state = {
  tab: 'home', // 'home' | 'templates' | 'works' | 'workspace'
  step: 1, // 1 | 2 | 3
  templateFilter: '全部',
  scenes: [],
  presets: [],
  customTemplates: [],
  projects: [],
  jobs: [],
  batches: [],
  ipAvatarStyles: [],
  ipStudio: { open: false, sourcePhotos: [], voiceSample: null, candidates: [], selectedIndex: 0, styleId: 'studio_founder', name: '', personaNotes: '' },
  tiers: [],
  postProductionOptions: null,
  capabilities: null,
  currentProject: null,
  showSafeZone: true,
  busyAction: '',
  batchCsvDraft: '',
  projectPrefs: {}, // 本地已确认、但后端可能尚未落库的字段（productionMode / workflowChoice / selectedPitchId 等）
  shotHints: {}, // 按项目保存的分镜运镜指引，避免后端裁剪字段后编辑内容丢失
};

/** 这些字段以本地最新操作为准，其余字段只在后端缺失时补位。 */
const LOCAL_FIRST_KEYS = ['selectedPitchId', 'productionMode', 'workflowChoice'];

const SPEAKING_CHARS_PER_SEC = 4.5;

const SCENE_SVGS = {
  drama: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="5" width="18" height="14" rx="3"/><path d="M10 9.5l5 2.5-5 2.5v-5z" fill="currentColor"/></svg>',
  template: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 8h12l-1 12H7L6 8z"/><path d="M9 8V6a3 3 0 0 1 6 0v2"/></svg>',
  apparel: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 4l3 2 3-2 4 3-2 4-2-1v10H9V10l-2 1-2-4 4-3z"/></svg>',
  store: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 9l2-4h12l2 4v2a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V9z"/><path d="M6 13v7h12v-7"/></svg>',
  mic: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>',
  leaf: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 5c-7 0-12 4-12 11 4 0 10-2 12-11z"/><path d="M7 16c-1 2-2 3-3 4"/></svg>',
  snack: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="6" y="4" width="12" height="16" rx="2"/><path d="M9 9h6M9 13h6"/></svg>',
  beauty: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="8" y="8" width="8" height="12" rx="2"/><path d="M10 4h4v4h-4z"/></svg>',
};

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function toast(msg, type = 'info') {
  const stack = document.getElementById('toastStack');
  if (!stack) return;
  const el = document.createElement('div');
  el.className = `toast ${type === 'error' ? 'error' : ''}`;
  el.textContent = msg;
  stack.appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

async function apiFetch(url, options = {}) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `请求失败 (${res.status})`);
  }
  return data;
}

async function uploadFile(file, kind, projectId = '') {
  const params = new URLSearchParams({
    filename: file.name || 'file.bin',
    kind,
    projectId,
  });
  const res = await fetch(`/api/media/upload?${params.toString()}`, {
    method: 'POST',
    body: file,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || '上传失败');
  return data.media;
}

function sceneOf(sceneId) {
  return state.scenes.find((s) => s.id === sceneId) ?? state.scenes[0] ?? { id: 'template', name: '带货模板', accent: '#ff5a36' };
}

function jobOf(project) {
  if (!project?.latestJobId) return null;
  return state.jobs.find((j) => j.id === project.latestJobId) ?? null;
}

function upsertProject(proj) {
  if (!proj) return;
  const idx = state.projects.findIndex((p) => p.id === proj.id);
  if (idx >= 0) state.projects[idx] = proj;
  else state.projects.unshift(proj);
  if (state.currentProject?.id === proj.id) {
    state.currentProject = proj;
  }
  updateWorksBadge();
}

function upsertJob(job) {
  if (!job) return;
  const idx = state.jobs.findIndex((j) => j.id === job.id);
  if (idx >= 0) state.jobs[idx] = job;
  else state.jobs.unshift(job);
}

function updateWorksBadge() {
  const badge = document.getElementById('worksCountBadge');
  if (!badge) return;
  if (state.projects.length > 0) {
    badge.textContent = String(state.projects.length);
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }
}

function renderEnvStatus() {
  const pill = document.getElementById('envStatusPill');
  if (!pill) return;
  const caps = state.capabilities;
  if (!caps) return;
  if (caps.connectorAvailable && caps.ffmpegAvailable) {
    pill.textContent = '内置生视频 + FFmpeg 已就绪';
    pill.classList.add('ready');
  } else if (caps.connectorAvailable) {
    pill.textContent = '内置视频已就绪（未检出 FFmpeg）';
    pill.classList.remove('ready');
  } else {
    pill.textContent = '本地预览模式（请在 M Code 中使用模型）';
    pill.classList.remove('ready');
  }
}

function setActiveTab(tab) {
  state.tab = tab;
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tab);
  });
  render();
}

/* ------------------------------------------------------------------ */
/* v2.0 创意工作流：场景默认值 / 本地状态补位 / 节奏估算 / 分镜状态      */
/* ------------------------------------------------------------------ */

function sceneDefaults(scene) {
  const list = Array.isArray(scene?.workflowOptions) ? scene.workflowOptions : [];
  const option = list[0] ?? null;
  return {
    workflowOptionId: option?.id || '',
    workflowOptionLabel: option?.label || '',
    productionMode: scene?.recommendedProductionMode === 'multi_shot' ? 'multi_shot' : 'single',
  };
}

function workflowOptionsOf(scene) {
  return Array.isArray(scene?.workflowOptions) ? scene.workflowOptions : [];
}

function rememberPref(projectId, patch) {
  if (!projectId || !patch) return;
  state.projectPrefs[projectId] = { ...(state.projectPrefs[projectId] || {}), ...patch };
}

function rememberShotHints(projectId, shots) {
  if (!projectId) return;
  const bucket = state.shotHints[projectId] || (state.shotHints[projectId] = {});
  (shots || []).forEach((shot) => {
    if (shot?.id) bucket[shot.id] = String(shot.cameraHint ?? '');
  });
}

function prunePrefs(projectId, saved) {
  const prefs = state.projectPrefs[projectId];
  if (!prefs || !saved) return;
  Object.keys(prefs).forEach((key) => {
    const serverValue = saved[key];
    if (serverValue === null || serverValue === undefined) return;
    try {
      if (JSON.stringify(serverValue) === JSON.stringify(prefs[key])) delete prefs[key];
    } catch {
      /* 序列化失败时保留本地值，避免误删用户刚做的选择 */
    }
  });
}

function effectiveProject(project) {
  if (!project) return null;
  const prefs = state.projectPrefs[project.id] || {};
  const merged = { ...project };
  Object.keys(prefs).forEach((key) => {
    const value = prefs[key];
    if (value === null || value === undefined) return;
    const current = merged[key];
    if (LOCAL_FIRST_KEYS.includes(key) || current === null || current === undefined) {
      merged[key] = value;
    }
  });
  const hints = state.shotHints[project.id] || {};
  merged.shots = (project.shots || []).map((shot) => {
    if (shot?.cameraHint) return shot;
    const hint = hints[shot?.id];
    return hint === undefined ? shot : { ...shot, cameraHint: hint };
  });
  return merged;
}

function currentProductionMode(proj, scene) {
  const mode = proj?.productionMode;
  if (mode === 'multi_shot' || mode === 'single') return mode;
  return sceneDefaults(scene).productionMode;
}

function currentWorkflowOptionId(proj, scene) {
  const wf = proj?.workflowChoice;
  const raw = typeof wf === 'string' ? wf : (wf?.optionId ?? wf?.id ?? proj?.workflowOptionId ?? '');
  return raw || sceneDefaults(scene).workflowOptionId;
}

function labelOfMode(mode) {
  return mode === 'multi_shot' ? '🎬 完整多镜' : '⚡ 极速单镜';
}

function speakableChars(text) {
  return Array.from(String(text ?? '').replace(/[\s\p{P}\p{S}]/gu, '')).length;
}

function estimatePacing(voiceover, seconds) {
  const charCount = speakableChars(voiceover);
  const sec = Math.max(1, Number(seconds) || 3);
  const recommendedMin = Math.max(4, Math.round(sec * 3.0));
  const recommendedMax = Math.max(8, Math.round(sec * SPEAKING_CHARS_PER_SEC));
  const estimatedSeconds = Number((charCount / SPEAKING_CHARS_PER_SEC).toFixed(1));

  let status = 'ok';
  if (charCount > recommendedMax) status = 'overflow';
  else if (charCount > recommendedMax * 0.88) status = 'tight';

  let tip = `节奏刚好（约 ${estimatedSeconds}s）`;
  if (status === 'overflow') {
    tip = `约需 ${estimatedSeconds}s，超出 ${sec}s 镜头约 ${charCount - recommendedMax} 字，建议精简`;
  } else if (status === 'tight') {
    tip = '节奏略满，注意语速';
  }

  return { charCount, recommendedMin, recommendedMax, estimatedSeconds, status, tip };
}

function pacingOf(shot) {
  const saved = shot?.pacing;
  if (saved && typeof saved === 'object' && saved.status) return saved;
  return estimatePacing(shot?.voiceover, shot?.seconds);
}

function pacingBadgeHtml(pacing) {
  const status = pacing?.status === 'overflow' ? 'overflow' : pacing?.status === 'tight' ? 'tight' : 'ok';
  if (status === 'overflow') {
    return `<span class="pacing-badge overflow" data-pacing>⚠️ ${esc(pacing?.tip || '口播偏长，建议精简')}</span>`;
  }
  if (status === 'tight') {
    return `<span class="pacing-badge tight" data-pacing>⚡ 略紧凑</span>`;
  }
  return `<span class="pacing-badge ok" data-pacing>✅ 节奏刚好</span>`;
}

function clipStatusOf(shot) {
  const raw = String(shot?.clipStatus || '').toLowerCase();
  if (raw === 'done' || raw === 'running' || raw === 'failed' || raw === 'idle') return raw;
  if (raw === 'queued' || raw === 'polling' || raw === 'pending' || raw === 'generating') return 'running';
  if (shot?.clipMedia?.url) return 'done';
  return 'idle';
}

function clipLabelOf(status) {
  if (status === 'running') return '生成中';
  if (status === 'done') return '已完成';
  if (status === 'failed') return '失败';
  return '空闲';
}

/* ------------------------------------------------------------------ */
/* 项目流转                                                            */
/* ------------------------------------------------------------------ */

function presetSceneId(presetId) {
  const found = [...state.customTemplates, ...state.presets].find((p) => p.id === presetId);
  return found?.sceneId || '';
}

async function startNewProject(payload = {}) {
  const sceneId = payload.sceneId || presetSceneId(payload.presetId) || 'template';
  const scene = sceneOf(sceneId);
  const defaults = sceneDefaults(scene);
  const body = {
    ...payload,
    sceneId: scene.id,
    tier: payload.tier || scene.defaultTier || 'token_plan',
    // 后端创建时读取 workflowOptionId，这里同时带上完整 workflowChoice 以便本地立即高亮
    workflowOptionId: defaults.workflowOptionId,
    workflowChoice: {
      optionId: defaults.workflowOptionId,
      label: defaults.workflowOptionLabel,
    },
    productionMode: defaults.productionMode,
  };
  // 从模板进入时优先沿用模板自带的时长与画幅
  if (!payload.presetId) {
    body.duration = Number(payload.duration) || Number(scene.defaultDuration) || 6;
    body.ratio = payload.ratio || scene.defaultRatio || '9:16';
  }

  try {
    const data = await apiFetch('/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    upsertProject(data.project);
    rememberPref(data.project.id, {
      workflowChoice: data.project.workflowChoice || body.workflowChoice,
      productionMode: data.project.productionMode || body.productionMode,
    });
    state.currentProject = data.project;
    state.tab = 'workspace';
    state.step = payload.presetId ? 2 : 1;
    render();
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function openProject(projectId) {
  try {
    const data = await apiFetch(`/api/projects/${projectId}`);
    upsertProject(data.project);
    if (data.job) upsertJob(data.job);
    state.currentProject = data.project;
    state.tab = 'workspace';
    const job = data.job;
    if (data.project.outputVideo || job?.status === 'running' || job?.status === 'polling') {
      state.step = 3;
    } else if (data.project.productName && data.project.shots?.length) {
      state.step = 2;
    } else {
      state.step = 1;
    }
    render();
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function persistCurrentProject(patch) {
  const proj = state.currentProject;
  if (!proj) return null;
  const data = await apiFetch(`/api/projects/${proj.id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  });
  upsertProject(data.project);
  prunePrefs(proj.id, data.project);
  return data.project;
}

/* ------------------------------------------------------------------ */
/* 首页                                                                */
/* ------------------------------------------------------------------ */

function renderHome(root) {
  const sceneCards = state.scenes.map((s) => `
    <div class="scene-card" data-scene="${esc(s.id)}">
      ${s.badge ? `<span class="scene-badge">${esc(s.badge)}</span>` : ''}
      <div class="scene-icon-box" style="background:${esc(s.accent || '#ff5a36')}">
        ${SCENE_SVGS[s.icon] || SCENE_SVGS.template}
      </div>
      <div class="scene-name">${esc(s.name)}</div>
      <p class="scene-tagline">${esc(s.tagline)}</p>
    </div>
  `).join('');

  const presetCards = state.presets.slice(0, 8).map((p) => `
    <div class="preset-card">
      <div class="preset-cover" style="background:${esc(p.coverGradient)}">
        <div class="preset-cover-top">
          <span class="preset-tag">${esc(p.badge || p.category)}</span>
          <span class="preset-tag">${esc(p.duration)}s</span>
        </div>
        <div class="preset-emoji">${esc(p.coverEmoji || '🎬')}</div>
      </div>
      <div class="preset-body">
        <h4 class="preset-title">${esc(p.title)}</h4>
        <div class="preset-tags">
          ${(p.rhythmTags || []).map((t) => `<span class="mini-chip">${esc(t)}</span>`).join('')}
        </div>
        <div class="preset-actions">
          <button class="btn btn-soft btn-sm btn-full" data-preset="${esc(p.id)}">✨ 做同款</button>
        </div>
      </div>
    </div>
  `).join('');

  root.innerHTML = `
    <div class="page-wrap">
      <section class="hero-banner">
        <div>
          <div class="hero-badge">🔥 2026 短剧带货 &amp; 爆款复刻工作台</div>
          <h1 class="hero-title">不用懂提示词，选好场景 3 步出带货视频</h1>
          <p class="hero-desc">直接复用 MiniMax Code 内置图像、H3 有声视频与语音合成能力，先锁住商品外观不变形，再批量测试黄金 3 秒开头。</p>
        </div>
        <button class="hero-cta" id="heroTryBtn">试试短剧带货 &gt;</button>
      </section>

      <section class="entry-grid">
        <div class="entry-card mint" id="entryProduct">
          <div class="entry-left">
            <div class="entry-icon">🛍️</div>
            <div>
              <h2 class="entry-title">带货视频</h2>
              <p class="entry-sub">上传 1-3 张商品图，AI 读图出产品 DNA 与创意方向</p>
            </div>
          </div>
          <div class="entry-arrow">→</div>
        </div>
        <div class="entry-card warm" id="entryRemix">
          <div class="entry-left">
            <div class="entry-icon">🎬</div>
            <div>
              <h2 class="entry-title">爆款复刻</h2>
              <p class="entry-sub">丢入同行爆款视频，自动拆解节奏换品复刻</p>
            </div>
          </div>
          <div class="entry-arrow">→</div>
        </div>
      </section>

      <div class="section-head">
        <h3 class="section-title">按带货场景快速开始</h3>
        <span class="section-sub">每个场景内置专属脚本结构、玩法与防违禁词模板</span>
      </div>
      <section class="scene-grid">${sceneCards}</section>

      <div class="section-head">
        <h3 class="section-title">🔥 爆款参考模板</h3>
        <button class="btn btn-sm" id="seeAllTemplatesBtn">查看全部 &gt;</button>
      </div>
      <section class="preset-grid">${presetCards}</section>
    </div>
  `;

  document.getElementById('heroTryBtn')?.addEventListener('click', () => startNewProject({ sceneId: 'drama', mode: 'product' }));
  document.getElementById('entryProduct')?.addEventListener('click', () => startNewProject({ sceneId: 'template', mode: 'product' }));
  document.getElementById('entryRemix')?.addEventListener('click', () => startNewProject({ sceneId: 'template', mode: 'remix' }));
  document.getElementById('seeAllTemplatesBtn')?.addEventListener('click', () => setActiveTab('templates'));

  root.querySelectorAll('[data-scene]').forEach((el) => {
    el.addEventListener('click', () => startNewProject({ sceneId: el.dataset.scene, mode: 'product' }));
  });
  root.querySelectorAll('[data-preset]').forEach((el) => {
    el.addEventListener('click', () => startNewProject({ presetId: el.dataset.preset, mode: 'product' }));
  });
}

/* ------------------------------------------------------------------ */
/* 灵感模板                                                            */
/* ------------------------------------------------------------------ */

function renderTemplates(root) {
  const categories = ['全部', ...state.scenes.map((s) => s.name), '我的模板'];
  const all = [...state.customTemplates, ...state.presets];
  const filtered = all.filter((item) => {
    if (state.templateFilter === '全部') return true;
    if (state.templateFilter === '我的模板') return Boolean(item.own);
    return item.category === state.templateFilter || sceneOf(item.sceneId)?.name === state.templateFilter;
  });

  root.innerHTML = `
    <div class="page-wrap">
      <div class="section-head" style="margin-top:0">
        <h2 class="section-title">✨ 灵感与复刻模板库</h2>
        <span class="section-sub">共 ${all.length} 套模板（支持把你的成片存为私藏模板）</span>
      </div>

      <div class="filter-bar">
        ${categories.map((c) => `
          <button class="filter-chip ${state.templateFilter === c ? 'active' : ''}" data-cat="${esc(c)}">${esc(c)}</button>
        `).join('')}
      </div>

      ${filtered.length ? `
        <div class="preset-grid">
          ${filtered.map((p) => `
            <div class="preset-card">
              <div class="preset-cover" style="background:${esc(p.coverGradient || 'linear-gradient(135deg,#ff7a2f,#ffb067)')}">
                <div class="preset-cover-top">
                  <span class="preset-tag">${esc(p.badge || p.category)}</span>
                  <span class="preset-tag">${esc(p.duration || 6)}s</span>
                </div>
                <div class="preset-emoji">${esc(p.coverEmoji || '🎬')}</div>
              </div>
              <div class="preset-body">
                <h4 class="preset-title">${esc(p.title)}</h4>
                <div class="preset-tags">
                  ${(p.rhythmTags || []).map((t) => `<span class="mini-chip">${esc(t)}</span>`).join('')}
                </div>
                <div class="preset-actions">
                  <button class="btn btn-primary btn-sm btn-full" data-preset="${esc(p.id)}">做同款</button>
                  ${p.own ? `<button class="btn btn-sm" data-del-tpl="${esc(p.id)}">删</button>` : ''}
                </div>
              </div>
            </div>
          `).join('')}
        </div>
      ` : '<div class="card">当前分类下还没有模板，在成片页点击「存为我的复刻模板」即可沉淀在这里。</div>'}
    </div>
  `;

  root.querySelectorAll('[data-cat]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.templateFilter = btn.dataset.cat;
      render();
    });
  });
  root.querySelectorAll('[data-preset]').forEach((btn) => {
    btn.addEventListener('click', () => startNewProject({ presetId: btn.dataset.preset, mode: 'product' }));
  });
  root.querySelectorAll('[data-del-tpl]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await apiFetch(`/api/templates/${btn.dataset.delTpl}`, { method: 'DELETE' });
        state.customTemplates = state.customTemplates.filter((t) => t.id !== btn.dataset.delTpl);
        toast('已删除自定义模板');
        render();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });
}

/* ------------------------------------------------------------------ */
/* 我的作品                                                            */
/* ------------------------------------------------------------------ */

function renderWorks(root) {
  root.innerHTML = `
    <div class="page-wrap">
      <div class="section-head" style="margin-top:0">
        <h2 class="section-title">📁 我的带货作品</h2>
        <div style="display:flex;gap:8px;">
          ${state.projects.length ? `<button class="btn btn-sm" id="quickBatchBtn" ${state.busyAction === 'batch' ? 'disabled' : ''}>⚡ 一键多场景矩阵裂变</button>` : ''}
          <button class="btn btn-primary btn-sm" id="newWorkBtn">+ 新建带货视频</button>
        </div>
      </div>

      <div class="card" style="margin-bottom:16px;">
        <div class="card-title">
          <span>📋 CSV / 表格粘贴批量导入 SKU（v2.5）</span>
          <span class="mini-chip">最多 12 款 / 批</span>
        </div>
        <div class="section-sub" style="margin-bottom:8px;">直接从 Excel / 飞书复制粘贴（表头：商品名,卖点,受众,价格），一键生成多 SKU 批量矩阵项目。</div>
        <textarea class="input" id="batchCsvInput" rows="3" style="width:100%;font-family:monospace;font-size:12px;" placeholder="商品名,卖点,受众,价格&#10;冰丝防晒衣,UPF50+、冰感透气,通勤女生,¥99&#10;燕麦蛋白奶昔,0蔗糖、高饱腹,健身减脂人群,¥69">${esc(state.batchCsvDraft || '')}</textarea>
        <div style="display:flex;gap:8px;align-items:center;margin-top:8px;flex-wrap:wrap;">
          <select class="select" id="batchCsvScene" style="max-width:180px;">
            ${(state.scenes || []).map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('')}
          </select>
          <button class="btn btn-primary btn-sm" id="importCsvBatchBtn" ${state.busyAction === 'batch_csv' ? 'disabled' : ''}>
            ${state.busyAction === 'batch_csv' ? '导入中...' : '📥 一键批量导入草稿'}
          </button>
        </div>
      </div>

      ${(state.batches || []).length ? `
        <div class="card" style="margin-bottom:16px;">
          <div class="card-title">
            <span>🚀 批量矩阵任务队列</span>
            <span class="mini-chip">共 ${state.batches.length} 批</span>
          </div>
          <div style="display:flex;flex-direction:column;gap:8px;">
            ${state.batches.slice(0, 6).map((b) => `
              <div class="clip-row" style="justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                <div style="min-width:0;flex:1;">
                  <div class="clip-name">${esc(b.title || '批量矩阵任务')}</div>
                  <div class="clip-sub">
                    状态：${esc(b.status)} · 完成 ${b.completedCount || 0}/${b.totalCount || 0}
                    ${b.failedCount ? ` · 失败 ${b.failedCount}` : ''}
                    · 预估视频额度 ${b.estimate?.estimatedCredits ?? 0} 次
                  </div>
                </div>
                <div style="display:flex;gap:6px;">
                  <a class="btn btn-sm" href="/api/batches/${esc(b.id)}/export-bundle" download>📦 整批 ZIP</a>
                  ${b.failedCount ? `<button class="btn btn-sm" data-retry-batch="${esc(b.id)}">🔁 重试失败项</button>` : ''}
                </div>
              </div>
            `).join('')}
          </div>
        </div>
      ` : ''}

      ${state.projects.length ? `
        <div class="preset-grid">
          ${state.projects.map((p) => {
            const scene = sceneOf(p.sceneId);
            const job = jobOf(p);
            const statusText = p.outputVideo
              ? '已完成'
              : job?.status === 'running' || job?.status === 'polling'
                ? `生成中 ${job.progress || 0}%`
                : job?.status === 'failed'
                  ? '需处理'
                  : '草稿';
            const thumb = p.outputThumbnail?.url || p.lockFrame?.url || p.productMedia?.[0]?.url || '';
            return `
              <div class="preset-card">
                <div class="preset-cover" style="background:${thumb ? '#111' : `linear-gradient(135deg, ${scene.accent || '#ff5a36'}, #ffb067)`};padding:0;">
                  ${thumb ? `<img src="${esc(thumb)}" alt="" style="width:100%;height:100%;object-fit:cover;">` : `<div style="padding:14px;color:#fff;font-weight:700">${esc(scene.name)}</div>`}
                  <span class="preset-tag" style="position:absolute;top:10px;left:10px;">${esc(scene.name)}</span>
                  <span class="preset-tag" style="position:absolute;top:10px;right:10px;">${esc(statusText)}</span>
                </div>
                <div class="preset-body">
                  <h4 class="preset-title">${esc(p.title || p.productName || '未命名带货项目')}</h4>
                  <div class="section-sub">${esc(p.productName || '尚未填写商品')} · ${esc(p.duration || 6)}s · ${esc(labelOfMode(currentProductionMode(p, scene)))}</div>
                  <div class="preset-actions">
                    <button class="btn btn-primary btn-sm btn-full" data-open-proj="${esc(p.id)}">${p.outputVideo ? '查看成片' : '继续制作'}</button>
                    <button class="btn btn-sm" data-del-proj="${esc(p.id)}">删</button>
                  </div>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      ` : `
        <div class="card" style="text-align:center;padding:48px 20px;">
          <div style="font-size:36px;margin-bottom:10px;">🛍️</div>
          <h3 style="margin:0 0 8px;">还没有带货作品</h3>
          <p class="section-sub" style="margin-bottom:16px;">回到首页选一个带货场景，3 步就能做出第一条带货短视频</p>
          <button class="btn btn-primary" id="emptyGoHomeBtn">去挑个场景</button>
        </div>
      `}
    </div>
  `;

  document.getElementById('newWorkBtn')?.addEventListener('click', () => setActiveTab('home'));
  document.getElementById('batchCsvInput')?.addEventListener('input', (e) => {
    state.batchCsvDraft = e.target.value;
  });
  document.getElementById('importCsvBatchBtn')?.addEventListener('click', async () => {
    const csvText = document.getElementById('batchCsvInput')?.value || '';
    const sceneId = document.getElementById('batchCsvScene')?.value || '';
    state.batchCsvDraft = csvText;
    if (!csvText.trim()) return toast('请先粘贴 CSV 或表格内容', 'error');
    if (state.busyAction) return;
    state.busyAction = 'batch_csv';
    render();
    try {
      const data = await apiFetch('/api/batches/import-csv', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ csvText, sceneId, autoGenerate: false }),
      });
      if (data?.batch) {
        state.batches = [data.batch, ...(state.batches || []).filter((x) => x.id !== data.batch.id)];
      }
      state.batchCsvDraft = '';
      const boot = await apiFetch('/api/bootstrap');
      state.projects = boot.projects || state.projects;
      state.batches = boot.batches || state.batches;
      updateWorksBadge();
      toast(`已成功导入 ${data?.parsed?.skus?.length || 0} 款 SKU 批量矩阵草稿！`);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      state.busyAction = '';
      render();
    }
  });
  document.getElementById('quickBatchBtn')?.addEventListener('click', async () => {
    const src = state.projects[0];
    if (!src || state.busyAction) return;
    state.busyAction = 'batch';
    render();
    try {
      const sceneIds = (state.scenes || []).slice(0, 3).map((s) => s.id);
      const data = await apiFetch('/api/batches', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          mode: 'single_product_multi_scene',
          sourceProjectId: src.id,
          sceneIds: sceneIds.length ? sceneIds : ['drama', 'template', 'beauty'],
          autoGenerate: false,
        }),
      });
      if (data?.batch) {
        state.batches = [data.batch, ...(state.batches || []).filter((x) => x.id !== data.batch.id)];
      }
      const boot = await apiFetch('/api/bootstrap');
      state.projects = boot.projects || state.projects;
      state.batches = boot.batches || state.batches;
      updateWorksBadge();
      toast('已基于最新商品一键裂变 3 个场景矩阵草稿！');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      state.busyAction = '';
      render();
    }
  });
  root.querySelectorAll('[data-retry-batch]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const data = await apiFetch(`/api/batches/${btn.dataset.retryBatch}/retry`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        });
        if (data?.batch) {
          state.batches = [data.batch, ...(state.batches || []).filter((x) => x.id !== data.batch.id)];
        }
        toast('已重新投递失败子项目');
        render();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });
  document.getElementById('emptyGoHomeBtn')?.addEventListener('click', () => setActiveTab('home'));
  root.querySelectorAll('[data-open-proj]').forEach((btn) => {
    btn.addEventListener('click', () => openProject(btn.dataset.openProj));
  });
  root.querySelectorAll('[data-del-proj]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await apiFetch(`/api/projects/${btn.dataset.delProj}`, { method: 'DELETE' });
        state.projects = state.projects.filter((p) => p.id !== btn.dataset.delProj);
        updateWorksBadge();
        toast('已删除作品');
        render();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });
}

/* ------------------------------------------------------------------ */
/* 工作台外壳                                                          */
/* ------------------------------------------------------------------ */

function renderWorkspace(root) {
  const proj = effectiveProject(state.currentProject);
  if (!proj) return setActiveTab('home');
  const scene = sceneOf(proj.sceneId);
  const mode = currentProductionMode(proj, scene);

  root.innerHTML = `
    <div class="page-wrap">
      <div class="workspace-header">
        <div style="display:flex;align-items:center;gap:12px;">
          <button class="btn btn-sm" id="backHomeBtn">← 返回首页</button>
          <div>
            <div style="font-weight:800;font-size:15px;display:flex;align-items:center;gap:8px;">
              <span>${esc(scene.name)} · ${esc(proj.mode === 'remix' ? '爆款复刻' : '带货视频')}</span>
              <span class="mini-chip">${esc(labelOfMode(mode))}</span>
            </div>
            <div class="section-sub">${esc(proj.productName || '第一步：放商品图与卖点')}</div>
          </div>
        </div>
        <div class="stepper">
          <div class="step-item ${state.step === 1 ? 'active' : state.step > 1 ? 'done' : ''}" data-step="1">
            <span class="step-num">1</span> 放商品
          </div>
          <span class="step-sep">›</span>
          <div class="step-item ${state.step === 2 ? 'active' : state.step > 2 ? 'done' : ''}" data-step="2">
            <span class="step-num">2</span> 确认方案
          </div>
          <span class="step-sep">›</span>
          <div class="step-item ${state.step === 3 ? 'active' : ''}" data-step="3">
            <span class="step-num">3</span> 生成成片
          </div>
        </div>
      </div>
      <div id="stepBody"></div>
    </div>
  `;

  document.getElementById('backHomeBtn')?.addEventListener('click', () => setActiveTab('home'));
  root.querySelectorAll('[data-step]').forEach((el) => {
    el.addEventListener('click', () => {
      state.step = Number(el.dataset.step);
      render();
    });
  });

  const stepBody = document.getElementById('stepBody');
  if (state.step === 1) renderStep1(stepBody, proj);
  else if (state.step === 2) renderStep2(stepBody, proj);
  else renderStep3(stepBody, proj);
}

/* ------------------------------------------------------------------ */
/* Step 1：放商品 & 选创意方向                                          */
/* ------------------------------------------------------------------ */

function dnaCardHtml(proj) {
  const dna = proj?.productDna;
  if (!dna || typeof dna !== 'object') {
    return `
      <div class="card">
        <div class="card-title">
          <span>🧬 产品 DNA（锁品锚点）</span>
          <span class="mini-chip">待解读</span>
        </div>
        <p class="section-sub" style="margin:0;">
          还没解读商品图。点上方的「✨ AI 解读商品图 &amp; 推荐创意方向」，AI 会锁定外观锚点、痛点场景与吸睛特写，出片更不容易变形跑偏。
        </p>
      </div>
    `;
  }

  return `
    <div class="card dna-card">
      <div class="card-title">
        <span>🧬 产品 DNA（AI 已锁定的拍摄锚点）</span>
        ${dna.category ? `<span class="mini-chip">${esc(dna.category)}</span>` : ''}
      </div>
      <div class="dna-row">
        <div class="dna-label">🔒 外观锁品锚点</div>
        <div class="dna-value">${esc(dna.visualAnchor || '—')}</div>
      </div>
      <div class="dna-row">
        <div class="dna-label">😖 痛点场景</div>
        <div class="dna-value">${esc(dna.painScene || '—')}</div>
      </div>
      <div class="dna-row">
        <div class="dna-label">🎯 吸睛特写镜头</div>
        <div class="dna-value">${esc(dna.moneyShot || '—')}</div>
      </div>
    </div>
  `;
}

function pitchGridHtml(proj) {
  const pitches = Array.isArray(proj?.creativePitches) ? proj.creativePitches : [];
  if (!pitches.length) {
    return `
      <div class="card">
        <div class="card-title">
          <span>💡 为你量身定制的 4 个创意方向</span>
          <span class="mini-chip">待生成</span>
        </div>
        <p class="section-sub" style="margin:0;">
          解读商品图后，这里会出现 4 张可直接开拍的企划卡（不同切入角度 + 不同玩法 + 单镜/多镜建议），点一张就切换整套方案。
        </p>
      </div>
    `;
  }

  const selectedId = proj.selectedPitchId || '';
  const cards = pitches.map((pitch, idx) => {
    const id = pitch?.id || `pitch_${idx + 1}`;
    const active = selectedId === id;
    const mode = pitch?.productionMode === 'multi_shot' ? 'multi_shot' : 'single';
    return `
      <button class="pitch-card ${active ? 'active' : ''}" data-pitch="${esc(id)}" ${state.busyAction === 'pitch' ? 'disabled' : ''}>
        <span class="pitch-top">
          <span class="pitch-title">${esc(pitch?.title || `创意方向 ${idx + 1}`)}</span>
          ${active ? '<span class="pitch-check">✓ 已选</span>' : ''}
        </span>
        <span class="pitch-angle">${esc(pitch?.angle || '')}</span>
        <span class="pitch-summary">${esc(pitch?.summary || '')}</span>
        <span class="pitch-hook">🗣 ${esc(pitch?.hookPreview || '')}</span>
        <span class="pitch-meta">
          <span class="mini-chip">${mode === 'multi_shot' ? '🎬 多镜' : '⚡ 单镜'}</span>
          ${pitch?.workflowOptionLabel ? `<span class="mini-chip">${esc(pitch.workflowOptionLabel)}</span>` : ''}
        </span>
      </button>
    `;
  }).join('');

  return `
    <div class="card">
      <div class="card-title">
        <span>💡 为你量身定制的 4 个创意方向</span>
        <span class="mini-chip">${selectedId ? '已选 1 个' : '点一张开拍'}</span>
      </div>
      <div class="pitch-grid">${cards}</div>
    </div>
  `;
}

function workflowSelectorHtml(scene, activeId) {
  const options = workflowOptionsOf(scene);
  if (!options.length) return '';
  return `
    <div class="field">
      <label>${esc(scene?.workflowPromptLabel || '选择本场景的专属玩法')}</label>
      <div class="wf-option-grid">
        ${options.map((o) => `
          <button class="wf-option ${activeId === o.id ? 'active' : ''}" data-wf="${esc(o.id)}">
            <span class="wf-option-label">${esc(o.label)}</span>
            <span class="wf-option-desc">${esc(o.desc || '')}</span>
            ${o.supportsFirstLast ? '<span class="mini-chip">支持首尾帧</span>' : ''}
          </button>
        `).join('')}
      </div>
    </div>
  `;
}

function productionModeHtml(mode) {
  return `
    <div class="field" style="margin-bottom:0;">
      <label>成片结构模式</label>
      <div class="mode-switch">
        <button class="mode-pill ${mode === 'single' ? 'active' : ''}" data-mode="single">
          <span class="mode-pill-title">⚡ 极速单镜 (6-10s)</span>
          <span class="mode-pill-sub">一条提示词直出，最快出片，适合批量测黄金 3 秒</span>
        </button>
        <button class="mode-pill ${mode === 'multi_shot' ? 'active' : ''}" data-mode="multi_shot">
          <span class="mode-pill-title">🎬 完整多镜 (15-20s · 可单镜重抽)</span>
          <span class="mode-pill-sub">逐镜生成再拼接混音，哪一镜不满意只重抽那一镜</span>
        </button>
      </div>
    </div>
  `;
}

function renderStep1(container, proj) {
  const scene = sceneOf(proj.sceneId);
  const isRealCut = proj.tier === 'real_cut';
  const showRefBox = proj.mode === 'remix' || Boolean(proj.referenceVideo);
  const mode = currentProductionMode(proj, scene);
  const wfId = currentWorkflowOptionId(proj, scene);

  container.innerHTML = `
    <div class="two-col">
      <div>
        <div class="card">
          <div class="card-title">
            <span>① 上传商品图片（1–4 张）</span>
            <button class="btn btn-soft btn-sm" id="aiExtractBtn" ${state.busyAction === 'analyze' ? 'disabled' : ''}>
              ${state.busyAction === 'analyze' ? '解读中...' : '✨ AI 解读商品图 & 推荐创意方向'}
            </button>
          </div>
          <div class="dropzone" id="productDrop">
            <input type="file" id="productFileInput" accept="image/*" multiple class="hidden" />
            <div>📷 点击上传商品白底图、实物图或细节图</div>
            <div class="section-sub">图越多越不容易变形，支持 PNG / JPG / WebP</div>
          </div>
          ${proj.productMedia?.length ? `
            <div class="thumb-row">
              ${proj.productMedia.map((m, idx) => `
                <div class="thumb-item">
                  <img src="${esc(m.url)}" alt="" />
                  <button class="thumb-del" data-del-img="${idx}">×</button>
                </div>
              `).join('')}
            </div>
          ` : ''}
        </div>

        ${dnaCardHtml(proj)}

        ${pitchGridHtml(proj)}

        ${showRefBox ? `
          <div class="card">
            <div class="card-title">
              <span>🎬 爆款参考视频（同行怎么拍，我们就怎么复刻）</span>
              ${proj.referenceVideo ? `
                <button class="btn btn-soft btn-sm" id="analyzeRefBtn" ${state.busyAction === 'remix' ? 'disabled' : ''}>
                  ${state.busyAction === 'remix' ? '拆解中...' : '⚡ 自动拆解并换品复刻'}
                </button>
              ` : ''}
            </div>
            <div class="dropzone" id="refDrop">
              <input type="file" id="refFileInput" accept="video/*" class="hidden" />
              <div>${proj.referenceVideo ? `已上传：${esc(proj.referenceVideo.filename)}（点击可替换）` : '📥 拖入或选择 1 条爆款参考短视频（MP4 / MOV）'}</div>
              <div class="section-sub">会自动压缩成轻量副本送模型拉片，不卡顿不超时</div>
            </div>
            ${proj.referenceBreakdown?.summary ? `
              <div class="compliance-box ok" style="margin-top:12px;margin-bottom:0;">
                <div><strong>已拆解爆款节奏：</strong>${esc(proj.referenceBreakdown.summary)}</div>
              </div>
            ` : ''}
          </div>
        ` : ''}

        ${isRealCut || proj.sceneId === 'store_visit' ? `
          <div class="card">
            <div class="card-title"><span>📱 手机实拍视频片段（探店 / 实拍快剪专用）</span></div>
            <div class="dropzone" id="realClipDrop">
              <input type="file" id="realClipInput" accept="video/*" multiple class="hidden" />
              <div>🎥 选择 1–5 段门店、开箱或实拍小视频</div>
              <div class="section-sub">选「实拍快剪版」时零视频额度消耗，自动拼接配音</div>
            </div>
            ${proj.realClips?.length ? `
              <div class="thumb-row">
                ${proj.realClips.map((c, idx) => `
                  <div class="thumb-item">
                    <video src="${esc(c.url)}" muted></video>
                    <button class="thumb-del" data-del-clip="${idx}">×</button>
                  </div>
                `).join('')}
              </div>
            ` : ''}
          </div>
        ` : ''}
      </div>

      <div>
        <div class="card">
          <div class="card-title"><span>② 写几句大白话商品信息</span></div>
          <div class="field">
            <label>商品名称</label>
            <input id="inpProductName" class="input" placeholder="例如：烟台红富士脆甜苹果 / 氨基酸洁面慕斯" value="${esc(proj.productName)}" />
          </div>
          <div class="field">
            <label>核心卖点（用逗号或换行隔开，最多 3-4 条）</label>
            <textarea id="inpSellingPoints" class="textarea" placeholder="例如：果园现摘不打蜡，皮薄肉脆汁水足">${esc((proj.sellingPoints || []).join('，'))}</textarea>
          </div>
          <div class="field">
            <label>主要卖给谁（目标人群）</label>
            <input id="inpAudience" class="input" placeholder="例如：宝妈 / 租房党 / 熬夜上班族" value="${esc(proj.targetAudience)}" />
          </div>

          <div class="field">
            <label>视频时长与画幅</label>
            <div class="pill-group" style="margin-bottom:8px;">
              ${[6, 10, 15].map((d) => `<button class="pill-btn ${Number(proj.duration) === d ? 'active' : ''}" data-dur="${d}">${d} 秒</button>`).join('')}
            </div>
            <div class="pill-group">
              ${['9:16', '3:4', '16:9'].map((r) => `<button class="pill-btn ${proj.ratio === r ? 'active' : ''}" data-ratio="${r}">${r === '9:16' ? '9:16 抖音/视频号' : r === '3:4' ? '3:4 小红书' : '16:9 横屏'}</button>`).join('')}
            </div>
          </div>

          <div class="field">
            <label>目标发布平台（按平台规则扫描违禁词与导流词）</label>
            <div class="pill-group">
              ${(state.compliancePlatforms || [{ id: 'douyin', label: '抖音' }, { id: 'xiaohongshu', label: '小红书' }, { id: 'channels', label: '微信视频号' }, { id: 'all', label: '全平台严格' }]).map((p) => `<button class="pill-btn ${(proj.targetPlatform || 'douyin') === p.id ? 'active' : ''}" data-platform="${esc(p.id)}">${esc(p.label)}</button>`).join('')}
            </div>
          </div>

          <div class="field">
            <label>📦 资产库一键复用（商品 / 出镜人设 / 品牌包装）</label>
            <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
              <select class="select" id="assetApplySelect" style="flex:1;min-width:180px;">
                <option value="">选择已有资产一键填入...</option>
                ${(state.assets || []).map((a) => `<option value="${esc(a.id)}">[${a.type === 'product' ? '商品' : a.type === 'model' ? '人设' : '品牌'}] ${esc(a.name)}</option>`).join('')}
              </select>
              <button class="btn btn-sm" id="applyAssetBtn">套用资产</button>
              <button class="btn btn-sm" id="deleteAssetBtn" title="删除当前选中资产">🗑️</button>
              <button class="btn btn-sm" id="saveProductAssetBtn">💾 存为商品</button>
              <button class="btn btn-sm" id="saveModelAssetBtn">👤 存为人设</button>
              <button class="btn btn-sm" id="saveBrandAssetBtn">🎨 存为品牌</button>
            </div>
          </div>

          <div class="field" style="background:rgba(255,90,54,0.06);padding:12px;border-radius:12px;border:1px solid rgba(255,90,54,0.18);">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;">
              <label style="margin:0;">🧑‍🎤 本人数字人 IP 口播（H3 Image 网感优化）</label>
              <button class="btn btn-soft btn-sm" id="toggleIpStudioBtn" type="button">${state.ipStudio.open ? '收起工坊' : '✨ 创建/管理我的数字人 IP'}</button>
            </div>
            ${proj.ipAvatar?.avatarMedia?.url ? `
              <div style="display:flex;align-items:center;gap:10px;margin-bottom:6px;">
                <img src="${esc(proj.ipAvatar.avatarMedia.url)}" alt="" style="width:44px;height:58px;object-fit:cover;border-radius:8px;border:1px solid rgba(0,0,0,0.1);" />
                <div style="font-size:12px;line-height:1.5;">
                  <div><strong>已绑定 IP：${esc(proj.ipAvatar.name || '我的数字人')}</strong>（${esc(proj.ipAvatar.styleLabel || '网感定妆')}）</div>
                  <div class="section-sub">${proj.ipAvatar.voiceSampleMedia ? '🎙️ 已绑定本人原声样本 · ' : ''}选择「有声旗舰版 H3」即可直出口型同步 IP 口播</div>
                </div>
              </div>
            ` : '<div class="section-sub" style="margin-bottom:6px;">上传 1-3 张本人照片，用 H3 Image 保留五官神态并提升网感，出片时自动锁定 @图片1 做 IP 口播。</div>'}
            ${state.ipStudio.open ? `
              <div id="ipStudioPanel" style="margin-top:8px;padding-top:8px;border-top:1px dashed rgba(0,0,0,0.12);display:flex;flex-direction:column;gap:8px;">
                <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
                  <input class="input" id="ipNameInput" placeholder="IP 名称（如：老陈选品主理人）" value="${esc(state.ipStudio.name)}" />
                  <select class="select" id="ipStyleSelect">
                    ${(state.ipAvatarStyles.length ? state.ipAvatarStyles : [
                      { id: 'studio_founder', label: '质感主理人棚拍' },
                      { id: 'cozy_lifestyle', label: '自然居家松弛感' },
                      { id: 'pro_educator', label: '轻职场干货博主' },
                      { id: 'outdoor_vlog', label: '户外随拍网感' },
                    ]).map((st) => `<option value="${esc(st.id)}" ${state.ipStudio.styleId === st.id ? 'selected' : ''}>${esc(st.label)}</option>`).join('')}
                  </select>
                </div>
                <input class="input" id="ipPersonaInput" placeholder="人设口吻（如：真诚接地气、犀利成分党）" value="${esc(state.ipStudio.personaNotes)}" />
                <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
                  <input type="file" id="ipPhotoFileInput" accept="image/*" multiple class="hidden" />
                  <button class="btn btn-sm" id="ipUploadPhotoBtn" type="button">📷 上传本人照片 (${state.ipStudio.sourcePhotos.length}/3)</button>
                  <input type="file" id="ipVoiceFileInput" accept="audio/*" class="hidden" />
                  <button class="btn btn-sm" id="ipUploadVoiceBtn" type="button">${state.ipStudio.voiceSample ? '🎙️ 已传原声样本' : '🎙️ 可选：传本人原声 (10-30s)'}</button>
                  <button class="btn btn-primary btn-sm" id="ipGenerateBtn" type="button" ${state.busyAction === 'ip_gen' ? 'disabled' : ''}>
                    ${state.busyAction === 'ip_gen' ? 'H3 Image 精修中...' : '✨ 生成网感数字人并绑定'}
                  </button>
                </div>
                ${state.ipStudio.candidates.length ? `
                  <div style="display:flex;gap:8px;flex-wrap:wrap;">
                    ${state.ipStudio.candidates.map((c, idx) => `
                      <img src="${esc(c.url)}" data-ip-cand="${idx}" alt="" style="width:68px;height:96px;object-fit:cover;border-radius:8px;cursor:pointer;border:2px solid ${state.ipStudio.selectedIndex === idx ? '#ff5a36' : 'transparent'};" />
                    `).join('')}
                  </div>
                ` : ''}
              </div>
            ` : ''}
          </div>

          <div class="field" style="margin-bottom:0;">
            <label>选择出片方式</label>
            <div class="tier-grid">
              ${state.tiers.map((t) => `
                <div class="tier-card ${proj.tier === t.id ? 'active' : ''}" data-tier="${esc(t.id)}">
                  <div class="tier-top">
                    <span>${esc(t.label)}</span>
                    <span class="tier-badge">${esc(t.badge)}</span>
                  </div>
                  <div class="tier-desc">${esc(t.description)}</div>
                </div>
              `).join('')}
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-title">
            <span>③ 场景专属玩法 &amp; 成片结构</span>
            <span class="mini-chip">${esc(scene.name)}</span>
          </div>
          ${workflowSelectorHtml(scene, wfId)}
          ${productionModeHtml(mode)}

          <button class="btn btn-primary btn-full" style="margin-top:16px;" id="toStep2Btn" ${state.busyAction === 'script' ? 'disabled' : ''}>
            ${state.busyAction === 'script' ? '正在生成大白话方案...' : '下一步：生成黄金3秒方案 →'}
          </button>
        </div>
      </div>
    </div>
  `;

  const bindDrop = (zoneId, inputId, handler) => {
    const zone = document.getElementById(zoneId);
    const input = document.getElementById(inputId);
    zone?.addEventListener('click', () => input?.click());
    input?.addEventListener('change', async (e) => {
      const files = [...(e.target.files || [])];
      if (files.length) await handler(files);
    });
  };

  bindDrop('productDrop', 'productFileInput', async (files) => {
    try {
      const uploaded = [];
      for (const f of files.slice(0, 4)) uploaded.push(await uploadFile(f, 'image', proj.id));
      await persistCurrentProject({ productMedia: [...(proj.productMedia || []), ...uploaded].slice(0, 4) });
      toast(`已上传 ${uploaded.length} 张商品图`);
      render();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  bindDrop('refDrop', 'refFileInput', async (files) => {
    try {
      const media = await uploadFile(files[0], 'video', proj.id);
      await persistCurrentProject({ referenceVideo: media, mode: 'remix' });
      toast('参考视频已上传，可点击「自动拆解并换品复刻」');
      render();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  bindDrop('realClipDrop', 'realClipInput', async (files) => {
    try {
      const uploaded = [];
      for (const f of files.slice(0, 5)) uploaded.push(await uploadFile(f, 'video', proj.id));
      await persistCurrentProject({ realClips: [...(proj.realClips || []), ...uploaded].slice(0, 5) });
      toast(`已添加 ${uploaded.length} 段实拍视频`);
      render();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  container.querySelectorAll('[data-del-img]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const next = (proj.productMedia || []).filter((_, i) => i !== Number(btn.dataset.delImg));
        await persistCurrentProject({ productMedia: next });
        render();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });

  container.querySelectorAll('[data-del-clip]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const next = (proj.realClips || []).filter((_, i) => i !== Number(btn.dataset.delClip));
        await persistCurrentProject({ realClips: next });
        render();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });

  const collectInputs = () => ({
    productName: document.getElementById('inpProductName')?.value.trim() || '',
    sellingPoints: (document.getElementById('inpSellingPoints')?.value || '').split(/[，,\n]/).map((s) => s.trim()).filter(Boolean),
    targetAudience: document.getElementById('inpAudience')?.value.trim() || '',
  });

  container.querySelectorAll('[data-dur]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await persistCurrentProject({ ...collectInputs(), duration: Number(btn.dataset.dur) });
        render();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });
  container.querySelectorAll('[data-ratio]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await persistCurrentProject({ ...collectInputs(), ratio: btn.dataset.ratio });
        render();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });
  container.querySelectorAll('[data-platform]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await persistCurrentProject({ ...collectInputs(), targetPlatform: btn.dataset.platform });
        toast('已切换目标平台合规规则');
        render();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });
  document.getElementById('applyAssetBtn')?.addEventListener('click', async () => {
    const assetId = document.getElementById('assetApplySelect')?.value;
    if (!assetId) return toast('请先选择一条资产', 'error');
    try {
      const data = await apiFetch(`/api/projects/${proj.id}/apply-asset`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ assetId }),
      });
      if (data?.project) upsertProject(data.project);
      toast(`已套用资产「${data?.asset?.name || ''}」`);
      render();
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  document.getElementById('deleteAssetBtn')?.addEventListener('click', async () => {
    const assetId = document.getElementById('assetApplySelect')?.value;
    if (!assetId) return toast('请先选择要删除的资产', 'error');
    try {
      await apiFetch(`/api/assets/${assetId}`, { method: 'DELETE' });
      state.assets = (state.assets || []).filter((a) => a.id !== assetId);
      toast('已从资产库移除');
      render();
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  const saveQuickAsset = async (type, label) => {
    try {
      const inputs = collectInputs();
      await persistCurrentProject(inputs);
      const pName = inputs.productName || proj.productName || '';
      const name = type === 'brand'
        ? `${pName ? `${pName} · ` : ''}品牌规范`
        : type === 'model'
          ? `${proj.style || '自然种草'} · 出镜人设`
          : (pName || '未命名商品资产');
      const data = await apiFetch('/api/assets', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type, name, projectId: proj.id }),
      });
      if (data?.asset) {
        state.assets = [data.asset, ...(state.assets || []).filter((a) => a.id !== data.asset.id)];
      }
      toast(`已保存${label}「${data?.asset?.name || ''}」到资产库`);
      render();
    } catch (err) {
      toast(err.message, 'error');
    }
  };
  document.getElementById('saveProductAssetBtn')?.addEventListener('click', () => saveQuickAsset('product', '商品资产'));
  document.getElementById('saveModelAssetBtn')?.addEventListener('click', () => saveQuickAsset('model', '出镜人设'));
  document.getElementById('saveBrandAssetBtn')?.addEventListener('click', () => saveQuickAsset('brand', '品牌规范'));
  document.getElementById('toggleIpStudioBtn')?.addEventListener('click', () => {
    state.ipStudio.open = !state.ipStudio.open;
    render();
  });
  document.getElementById('ipNameInput')?.addEventListener('input', (e) => { state.ipStudio.name = e.target.value; });
  document.getElementById('ipPersonaInput')?.addEventListener('input', (e) => { state.ipStudio.personaNotes = e.target.value; });
  document.getElementById('ipStyleSelect')?.addEventListener('change', (e) => { state.ipStudio.styleId = e.target.value; });
  document.getElementById('ipUploadPhotoBtn')?.addEventListener('click', () => document.getElementById('ipPhotoFileInput')?.click());
  document.getElementById('ipPhotoFileInput')?.addEventListener('change', async (e) => {
    const files = [...(e.target.files || [])].slice(0, 3);
    if (!files.length) return;
    try {
      const uploaded = [];
      for (const f of files) uploaded.push(await uploadFile(f, 'image', 'ip_avatars'));
      state.ipStudio.sourcePhotos = [...state.ipStudio.sourcePhotos, ...uploaded].slice(0, 3);
      toast(`已上传 ${uploaded.length} 张本人参考照`);
      render();
    } catch (err) { toast(err.message, 'error'); }
  });
  document.getElementById('ipUploadVoiceBtn')?.addEventListener('click', () => document.getElementById('ipVoiceFileInput')?.click());
  document.getElementById('ipVoiceFileInput')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      state.ipStudio.voiceSample = await uploadFile(file, 'audio', 'ip_avatars');
      toast('已上传本人原声样本，H3 旗舰口播将参考此声线');
      render();
    } catch (err) { toast(err.message, 'error'); }
  });
  document.getElementById('ipGenerateBtn')?.addEventListener('click', async () => {
    if (state.busyAction) return;
    if (!state.ipStudio.sourcePhotos.length) return toast('请先上传 1-3 张本人照片', 'error');
    state.busyAction = 'ip_gen';
    render();
    try {
      const gen = await apiFetch('/api/ip-avatars/generate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: state.ipStudio.name || '我的数字人IP',
          styleId: state.ipStudio.styleId,
          personaNotes: state.ipStudio.personaNotes,
          sourceMediaIds: state.ipStudio.sourcePhotos.map((m) => m.id),
          voiceSampleMediaId: state.ipStudio.voiceSample?.id || '',
          count: 2,
          saveAsAsset: true,
        }),
      });
      state.ipStudio.candidates = gen.candidates || [];
      state.ipStudio.selectedIndex = 0;
      if (gen.asset) {
        state.assets = [gen.asset, ...(state.assets || []).filter((a) => a.id !== gen.asset.id)];
        const bound = await apiFetch(`/api/projects/${proj.id}/bind-ip-avatar`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ assetId: gen.asset.id, applyAbRoll: true }),
        });
        if (bound?.project) upsertProject(bound.project);
      }
      toast('已生成网感数字人 IP 并自动绑定到当前项目！');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      state.busyAction = '';
      render();
    }
  });
  container.querySelectorAll('[data-tier]').forEach((card) => {
    card.addEventListener('click', async () => {
      try {
        await persistCurrentProject({ ...collectInputs(), tier: card.dataset.tier });
        render();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });

  // 创意方向卡：切换整套方案（场景 + 玩法 + 脚本）
  container.querySelectorAll('[data-pitch]').forEach((card) => {
    card.addEventListener('click', async () => {
      const pitchId = card.dataset.pitch;
      const pitch = (proj.creativePitches || []).find((p) => (p?.id || '') === pitchId);
      if (!pitch || state.busyAction === 'pitch') return;
      const form = collectInputs();
      state.busyAction = 'pitch';
      rememberPref(proj.id, { selectedPitchId: pitchId });
      if (pitch.productionMode === 'multi_shot' || pitch.productionMode === 'single') {
        rememberPref(proj.id, { productionMode: pitch.productionMode });
      }
      render();
      try {
        await persistCurrentProject(form).catch(() => {});
        const data = await apiFetch(`/api/projects/${proj.id}/apply-pitch`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ pitchId }),
        });
        if (data?.project) {
          upsertProject(data.project);
          prunePrefs(proj.id, data.project);
        }
        toast('已切换创意方案');
      } catch (err) {
        toast(`已高亮该创意方向，但同步失败：${err.message}`, 'error');
      } finally {
        state.busyAction = '';
        render();
      }
    });
  });

  // 场景专属玩法标签
  container.querySelectorAll('[data-wf]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const workflowOptionId = btn.dataset.wf;
      if (workflowOptionId === wfId || state.busyAction === 'workflow') return;
      const form = collectInputs();
      const option = workflowOptionsOf(scene).find((o) => o.id === workflowOptionId);
      state.busyAction = 'workflow';
      rememberPref(proj.id, { workflowChoice: { optionId: workflowOptionId, label: option?.label || '' } });
      render();
      try {
        await persistCurrentProject(form).catch(() => {});
        const data = await apiFetch(`/api/projects/${proj.id}/apply-pitch`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sceneId: proj.sceneId, workflowOptionId }),
        });
        if (data?.project) {
          upsertProject(data.project);
          prunePrefs(proj.id, data.project);
        }
        toast(`已切换到「${option?.label || workflowOptionId}」玩法`);
      } catch (err) {
        toast(`已本地切换玩法，但同步失败：${err.message}`, 'error');
      } finally {
        state.busyAction = '';
        render();
      }
    });
  });

  // 成片结构模式：极速单镜 / 完整多镜
  container.querySelectorAll('[data-mode]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const nextMode = btn.dataset.mode;
      if (nextMode === mode || state.busyAction === 'mode') return;
      const form = collectInputs();
      state.busyAction = 'mode';
      rememberPref(proj.id, { productionMode: nextMode });
      render();
      try {
        const saved = await persistCurrentProject({ ...form, productionMode: nextMode });
        if (!saved) throw new Error('未返回项目数据');
        toast(nextMode === 'multi_shot' ? '已切换为完整多镜（可单镜重抽）' : '已切换为极速单镜');
      } catch (err) {
        toast(`已本地切换为「${nextMode === 'multi_shot' ? '完整多镜' : '极速单镜'}」，同步失败：${err.message}`, 'error');
      } finally {
        state.busyAction = '';
        render();
      }
    });
  });

  document.getElementById('aiExtractBtn')?.addEventListener('click', async () => {
    try {
      await persistCurrentProject(collectInputs());
      state.busyAction = 'analyze';
      render();
      const data = await apiFetch(`/api/projects/${proj.id}/analyze-product`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      if (data?.project) upsertProject(data.project);
      const nextDna = data?.project?.productDna || data?.productDna;
      const nextPitches = data?.project?.creativePitches || data?.creativePitches;
      if (nextDna) rememberPref(proj.id, { productDna: nextDna });
      if (Array.isArray(nextPitches) && nextPitches.length) rememberPref(proj.id, { creativePitches: nextPitches });
      const suggested = data?.suggestedSceneId;
      if (nextDna && nextPitches) {
        toast('已解读商品图，并生成 4 个创意方向');
      } else if (suggested && suggested !== proj.sceneId) {
        toast(`卖点已提炼，AI 建议试试「${sceneOf(suggested).name}」场景`);
      } else {
        toast(data?.project?.aiAnalysisNote || '卖点提炼完成');
      }
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      state.busyAction = '';
      render();
    }
  });

  document.getElementById('analyzeRefBtn')?.addEventListener('click', async () => {
    try {
      await persistCurrentProject(collectInputs());
      state.busyAction = 'remix';
      render();
      const data = await apiFetch(`/api/projects/${proj.id}/analyze-reference`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mediaId: proj.referenceVideo?.id }),
      });
      upsertProject(data.project);
      state.step = 2;
      toast('已完成爆款拆解并换品复刻！');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      state.busyAction = '';
      render();
    }
  });

  document.getElementById('toStep2Btn')?.addEventListener('click', async () => {
    try {
      const form = collectInputs();
      state.busyAction = 'script';
      render();
      const data = await apiFetch(`/api/projects/${proj.id}/generate-script`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(form),
      });
      upsertProject(data.project);
      state.step = 2;
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      state.busyAction = '';
      render();
    }
  });
}

/* ------------------------------------------------------------------ */
/* Step 2：确认方案 & 锁品预览                                          */
/* ------------------------------------------------------------------ */

function strategyBarHtml(proj, scene, mode, wfId) {
  const option = workflowOptionsOf(scene).find((o) => o.id === wfId);
  const pitch = (proj.creativePitches || []).find((p) => (p?.id || '') === (proj.selectedPitchId || ''));
  return `
    <div class="strategy-bar">
      <span class="mini-chip">${esc(labelOfMode(mode))}</span>
      ${option ? `<span class="mini-chip">${esc(option.label)}</span>` : ''}
      <span class="strategy-pitch">${esc(pitch?.title || '当前使用默认脚本结构')}</span>
    </div>
  `;
}

function lockFrameCardHtml(proj, scene) {
  const dual = scene?.supportsDualLockFrame === true;
  const firstImg = proj.lockFrame?.url || proj.productMedia?.[0]?.url || '';
  const lastImg = proj.endLockFrame?.url || '';

  if (!dual) {
    return `
      <div class="card">
        <div class="card-title">
          <span>🎯 商品锁品定妆首帧（防变形）</span>
          <button class="btn btn-soft btn-sm" data-lock-slot="first" ${state.busyAction === 'lock:first' ? 'disabled' : ''}>
            ${state.busyAction === 'lock:first' ? '出图中...' : '✨ 生成锁品首帧'}
          </button>
        </div>
        <div class="phone-frame" style="width:220px;">
          ${firstImg
            ? `<img src="${esc(firstImg)}" alt="锁品首帧" />`
            : '<div style="color:#9ca3af;font-size:12px;padding:16px;text-align:center;">点击上方「生成锁品首帧」，先用 2K 锁品生图确认商品外观不走样再出视频</div>'}
        </div>
        <p class="section-sub" style="text-align:center;margin-top:10px;">
          ${proj.lockFrame ? '✅ 已锁定首帧画面，出视频时商品将沿用此造型' : '未生成锁品图时，将直接使用你上传的商品原图作参考'}
        </p>
      </div>
    `;
  }

  return `
    <div class="card">
      <div class="card-title">
        <span>🎯 商品锁品定妆首帧（防变形）</span>
        <span class="mini-chip">双图锁品</span>
      </div>
      <div class="lock-dual">
        <div class="lock-slot">
          <div class="lock-slot-head">① 首帧定妆图</div>
          <div class="phone-frame compact">
            ${firstImg
              ? `<img src="${esc(firstImg)}" alt="首帧定妆图" />`
              : '<div class="lock-empty">待生成</div>'}
          </div>
          <button class="btn btn-soft btn-sm btn-full" data-lock-slot="first" ${state.busyAction === 'lock:first' ? 'disabled' : ''}>
            ${state.busyAction === 'lock:first' ? '出图中...' : '✨ 生成首帧'}
          </button>
          <p class="section-sub">开场第一帧沿用此造型，锁住外观细节</p>
        </div>
        <div class="lock-slot">
          <div class="lock-slot-head">② 尾帧 / 转身对比图</div>
          <div class="phone-frame compact">
            ${lastImg
              ? `<img src="${esc(lastImg)}" alt="尾帧对比图" />`
              : '<div class="lock-empty">待生成</div>'}
          </div>
          <button class="btn btn-soft btn-sm btn-full" data-lock-slot="last" ${state.busyAction === 'lock:last' ? 'disabled' : ''}>
            ${state.busyAction === 'lock:last' ? '出图中...' : '✨ 生成尾帧(首尾帧联动)'}
          </button>
          <p class="section-sub">转身/换角度对比同一件商品，防止中途变形</p>
        </div>
      </div>
      <p class="section-sub" style="text-align:center;margin:10px 0 0;">
        ${proj.lockFrame && proj.endLockFrame
          ? '✅ 首尾双帧已锁定，多镜拼接时商品外观会更稳'
          : '建议首帧与尾帧都生成后再出多镜成片，锁品更稳'}
      </p>
    </div>
  `;
}

function postProductionCardHtml(proj) {
  const pp = {
    subtitlesEnabled: true,
    subtitleStyle: 'commerce_pop',
    badgeEnabled: true,
    badgeText: '',
    priceTag: '',
    transition: 'fade',
    bgmDucking: true,
    normalizeLoudness: true,
    voiceSpeed: 1.0,
    coverCardEnabled: true,
    coverTitle: '',
    ...(proj?.postProduction || {}),
  };
  const styles = state.postProductionOptions?.subtitleStyles || [
    { id: 'commerce_pop', label: '带货爆款（白字黑边+金词高亮）' },
    { id: 'yellow_stroke', label: '抖音经典（亮黄粗描边）' },
    { id: 'clean_white', label: '极简种草（半透明黑底白字）' },
  ];
  const transitions = state.postProductionOptions?.transitions || [
    { id: 'fade', label: '淡入淡出（推荐）' },
    { id: 'wipeleft', label: '向左擦除' },
    { id: 'slideleft', label: '流畅左滑' },
    { id: 'smoothleft', label: '柔光切换' },
    { id: 'none', label: '硬切（无转场）' },
  ];
  return `
    <div class="card" id="postProductionCard">
      <div class="card-title">
        <span>✨ 商业后期包装</span>
        <span class="mini-chip">字幕 · 角标 · 转场 · 闪避</span>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:10px;font-size:13px;">
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
          <input type="checkbox" id="ppSubtitles" ${pp.subtitlesEnabled ? 'checked' : ''} />
          动态口播字幕
        </label>
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
          <input type="checkbox" id="ppBadge" ${pp.badgeEnabled ? 'checked' : ''} />
          卖点/价格角标
        </label>
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
          <input type="checkbox" id="ppDucking" ${pp.bgmDucking ? 'checked' : ''} />
          BGM 人声闪避
        </label>
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
          <input type="checkbox" id="ppCover" ${pp.coverCardEnabled ? 'checked' : ''} />
          爆款大字封面
        </label>
      </div>
      <div class="field">
        <label>字幕花字风格</label>
        <select class="select" id="ppSubtitleStyle">
          ${styles.map((s) => `<option value="${esc(s.id)}" ${pp.subtitleStyle === s.id ? 'selected' : ''}>${esc(s.label)}</option>`).join('')}
        </select>
      </div>
      <div class="field">
        <label>多镜转场特效</label>
        <select class="select" id="ppTransition">
          ${transitions.map((t) => `<option value="${esc(t.id)}" ${pp.transition === t.id ? 'selected' : ''}>${esc(t.label)}</option>`).join('')}
        </select>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
        <div class="field" style="margin-bottom:8px;">
          <label>左上角卖点角标（留空自动取首条卖点）</label>
          <input class="input" id="ppBadgeText" maxlength="28" placeholder="例如：买一送一 / 锁水保湿" value="${esc(pp.badgeText || '')}" />
        </div>
        <div class="field" style="margin-bottom:8px;">
          <label>右上角价格签（留空自动识别）</label>
          <input class="input" id="ppPriceTag" maxlength="18" placeholder="例如：¥99 / 限时5折" value="${esc(pp.priceTag || '')}" />
        </div>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:8px;">
        <div class="field" style="margin-bottom:0;">
          <label>口播语速</label>
          <select class="select" id="ppVoiceSpeed">
            ${[
              [0.85, '0.85x 舒缓种草'],
              [1.0, '1.0x 标准语速'],
              [1.1, '1.1x 紧凑节奏'],
              [1.2, '1.2x 强促快口播'],
              [1.3, '1.3x 极速信息流'],
            ].map(([val, lbl]) => `<option value="${val}" ${Math.abs((Number(pp.voiceSpeed) || 1.0) - val) < 0.03 ? 'selected' : ''}>${lbl}</option>`).join('')}
          </select>
        </div>
        <div class="field" style="margin-bottom:0;display:flex;align-items:flex-end;">
          <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-size:13px;padding-bottom:8px;">
            <input type="checkbox" id="ppLoudnorm" ${pp.normalizeLoudness !== false ? 'checked' : ''} />
            广播级响度均衡 (-16 LUFS)
          </label>
        </div>
      </div>
      <div class="field" style="margin-bottom:8px;">
        <label>封面大字标题（留空自动取黄金 3 秒开头）</label>
        <input class="input" id="ppCoverTitle" maxlength="32" placeholder="例如：29块拿下专柜同款质感" value="${esc(pp.coverTitle || '')}" />
      </div>
      <div style="border-top:1px dashed var(--border);padding-top:10px;margin:10px 0;">
        <div style="font-size:12px;font-weight:700;margin-bottom:6px;">🎨 品牌后期增强（自定义 BGM · PNG 水印 · 封面抽帧）</div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:8px;">
          <div class="field" style="margin-bottom:0;">
            <label>品牌自定义 BGM（MP3/WAV）</label>
            <input type="file" id="ppCustomBgmInput" accept="audio/*" style="font-size:12px;" />
            <div class="section-sub">${pp.customBgmMedia ? `已选：${esc(pp.customBgmMedia.filename || pp.customBgmMedia.id)}` : '未上传（默认 AI 免版权 BGM）'}</div>
          </div>
          <div class="field" style="margin-bottom:0;">
            <label>品牌透明 PNG 水印</label>
            <input type="file" id="ppWatermarkInput" accept="image/png,image/webp" style="font-size:12px;" />
            <div class="section-sub">${pp.watermarkMedia ? `已选：${esc(pp.watermarkMedia.filename || pp.watermarkMedia.id)}` : '未上传'}</div>
          </div>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;margin-bottom:8px;">
          <div class="field" style="margin-bottom:0;">
            <label>水印位置</label>
            <select class="select" id="ppWatermarkPos">
              ${[
                ['top_right', '右上角'],
                ['top_left', '左上角'],
                ['bottom_right', '右下角'],
                ['bottom_left', '左下角'],
              ].map(([v, l]) => `<option value="${v}" ${(pp.watermarkPosition || 'top_right') === v ? 'selected' : ''}>${l}</option>`).join('')}
            </select>
          </div>
          <div class="field" style="margin-bottom:0;">
            <label>水印透明度</label>
            <input class="input" id="ppWatermarkOpacity" type="number" min="0.15" max="1" step="0.05" value="${esc(pp.watermarkOpacity ?? 0.85)}" />
          </div>
          <div class="field" style="margin-bottom:0;">
            <label>封面抽帧秒数</label>
            <input class="input" id="ppCoverTimestamp" type="number" min="0" max="600" step="0.1" placeholder="自动 0.5s" value="${pp.coverTimestamp !== null && pp.coverTimestamp !== undefined ? esc(pp.coverTimestamp) : ''}" />
          </div>
        </div>
      </div>
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
        ${proj?.outputVideo ? `<button class="btn btn-sm" id="extractCoverFrameBtn" type="button">🖼️ 按指定秒数重抽封面</button>` : ''}
        <button class="btn btn-sm" id="previewVoiceBtn" type="button" ${state.busyAction === 'tts_preview' ? 'disabled' : ''}>
          ${state.busyAction === 'tts_preview' ? '正在合成试听...' : '🔊 试听当前口播音色'}
        </button>
        <audio id="voicePreviewAudio" controls style="display:none;height:30px;max-width:220px;"></audio>
      </div>
    </div>
  `;
}

function renderStep2(container, proj) {
  const scene = sceneOf(proj.sceneId);
  const comp = proj.compliance ?? { passed: true, score: 100, hits: [] };
  const shots = proj.shots || [];
  const mode = currentProductionMode(proj, scene);
  const wfId = currentWorkflowOptionId(proj, scene);

  const pacingList = shots.map((s) => pacingOf(s));
  const totalSeconds = shots.reduce((acc, s) => acc + Math.max(1, Number(s.seconds) || 3), 0);
  const totalChars = pacingList.reduce((acc, p) => acc + (Number(p?.charCount) || 0), 0);
  const overflowCount = pacingList.filter((p) => p?.status === 'overflow').length;

  container.innerHTML = `
    <div class="two-col">
      <div>
        ${strategyBarHtml(proj, scene, mode, wfId)}

        <div class="compliance-box ${comp.passed ? 'ok' : 'warn'}">
          <div>
            <strong>${comp.passed ? `✅ [${esc((state.compliancePlatforms || []).find((p) => p.id === (proj.targetPlatform || 'douyin'))?.label || '抖音')}] 违禁词预检通过（100 分安全）` : `⚠️ [${esc((state.compliancePlatforms || []).find((p) => p.id === (proj.targetPlatform || 'douyin'))?.label || '抖音')}] 发现 ${comp.hits.length} 处限流/违规风险词`}</strong>
            <div class="section-sub">
              ${comp.passed ? '未检测到广告法极限词、医疗功效红线或站外导流词' : comp.hits.map((h) => `「${esc(h.word)}」(${esc(h.category)}) → 建议改：${esc(h.suggestion)}`).join('；')}
            </div>
          </div>
          ${!comp.passed ? `<button class="btn btn-primary btn-sm" id="fixComplianceBtn">一键改安全</button>` : ''}
        </div>

        <div class="card">
          <div class="card-title">
            <span>🎲 选一个最抓人的「黄金 3 秒」开头</span>
            <button class="btn btn-sm" id="regenScriptBtn" ${state.busyAction === 'script' ? 'disabled' : ''}>
              ${state.busyAction === 'script' ? '重写中...' : '换一批灵感'}
            </button>
          </div>
          ${(proj.hooks || []).map((h, i) => `
            <div class="hook-card ${Number(proj.selectedHookIndex) === i ? 'active' : ''}" data-hook="${i}">
              <input type="radio" name="hookPick" ${Number(proj.selectedHookIndex) === i ? 'checked' : ''} />
              <span>${esc(h)}</span>
            </div>
          `).join('')}
        </div>

        <div class="card">
          <div class="card-title">
            <span>📝 分镜与口播台词（大白话可直接改）</span>
            <span class="mini-chip">合计 ${totalSeconds}s · ${totalChars} 字${overflowCount ? ` · ${overflowCount} 镜偏长` : ''}</span>
          </div>
          ${shots.map((s, idx) => {
            const pacing = pacingList[idx];
            return `
            <div class="shot-card" data-shot-idx="${idx}">
              <div class="shot-head">
                <span>第 ${idx + 1} 镜 · ${esc(s.role)}</span>
                <span class="shot-head-right">
                  ${pacingBadgeHtml(pacing)}
                  <span class="mini-chip">${esc(s.seconds)} 秒</span>
                </span>
              </div>
              <div class="field">
                <label>画面拍什么</label>
                <input class="input shot-visual" value="${esc(s.visualCn)}" />
              </div>
              <div class="field">
                <label>口播说什么</label>
                <textarea class="textarea shot-voice">${esc(s.voiceover)}</textarea>
              </div>
              <div class="field">
                <label>镜头怎么拍（运镜指引）</label>
                <input class="input shot-camera" placeholder="例如：手持怼脸近景，快速轻推，轻微晃动" value="${esc(s.cameraHint || '')}" />
              </div>
              <div class="field" style="margin-bottom:0;">
                <label>屏幕花字</label>
                <input class="input shot-text" value="${esc(s.onScreenText)}" />
              </div>
            </div>
          `;
          }).join('')}
          <button class="btn btn-sm" id="saveShotsBtn">保存当前文字修改</button>
        </div>
      </div>

      <div>
        ${lockFrameCardHtml(proj, scene)}
        ${postProductionCardHtml(proj)}

        <div class="card">
          <div class="card-title"><span>💬 让右侧 AI 助手帮你精修</span></div>
          <p class="section-sub" style="margin-top:0;">不满意台词口吻？一键把当前方案发给右侧 MiniMax Code 助手，直接改写同步回工作台。</p>
          <button class="btn btn-full" id="askAgentBtn" style="margin-bottom:10px;">发给右侧 AI 帮我润色台词</button>
          <button class="btn btn-primary btn-full" id="startVideoBtn">
            ${mode === 'multi_shot' ? '🚀 确认方案，逐镜生成 15-20s 成片 →' : '🚀 确认方案，立即生成成片 →'}
          </button>
          <p class="section-sub" style="text-align:center;margin:10px 0 0;">
            当前模式：${esc(labelOfMode(mode))}${mode === 'multi_shot' ? '（生成后可单镜重抽再拼接）' : '（一条直出，最快看到效果）'}
          </p>
        </div>
      </div>
    </div>
  `;

  const collectShots = () => {
    const cards = [...container.querySelectorAll('[data-shot-idx]')];
    return shots.map((s, idx) => {
      const card = cards[idx];
      if (!card) return s;
      return {
        ...s,
        visualCn: card.querySelector('.shot-visual')?.value ?? s.visualCn,
        voiceover: card.querySelector('.shot-voice')?.value ?? s.voiceover,
        cameraHint: card.querySelector('.shot-camera')?.value ?? s.cameraHint ?? '',
        onScreenText: card.querySelector('.shot-text')?.value ?? s.onScreenText,
      };
    });
  };

  const collectPostProduction = () => {
    const curPp = proj.postProduction || {};
    const tsRaw = document.getElementById('ppCoverTimestamp')?.value;
    const coverTimestamp = tsRaw !== undefined && tsRaw !== '' ? Number(tsRaw) : null;
    return {
      subtitlesEnabled: Boolean(document.getElementById('ppSubtitles')?.checked),
      subtitleStyle: document.getElementById('ppSubtitleStyle')?.value || 'commerce_pop',
      badgeEnabled: Boolean(document.getElementById('ppBadge')?.checked),
      badgeText: (document.getElementById('ppBadgeText')?.value || '').trim(),
      priceTag: (document.getElementById('ppPriceTag')?.value || '').trim(),
      transition: document.getElementById('ppTransition')?.value || 'fade',
      bgmDucking: Boolean(document.getElementById('ppDucking')?.checked),
      normalizeLoudness: Boolean(document.getElementById('ppLoudnorm')?.checked),
      voiceSpeed: Number(document.getElementById('ppVoiceSpeed')?.value || 1.0),
      coverCardEnabled: Boolean(document.getElementById('ppCover')?.checked),
      coverTitle: (document.getElementById('ppCoverTitle')?.value || '').trim(),
      coverTimestamp: Number.isFinite(coverTimestamp) ? coverTimestamp : null,
      customBgmMedia: curPp.customBgmMedia ?? null,
      watermarkMedia: curPp.watermarkMedia ?? null,
      watermarkPosition: document.getElementById('ppWatermarkPos')?.value || curPp.watermarkPosition || 'top_right',
      watermarkOpacity: Number(document.getElementById('ppWatermarkOpacity')?.value || curPp.watermarkOpacity || 0.85),
    };
  };

  document.getElementById('ppCustomBgmInput')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const uploaded = await uploadFile(file, 'audio', proj.id);
      await persistCurrentProject({ postProduction: { ...collectPostProduction(), customBgmMedia: uploaded } });
      toast('品牌自定义 BGM 已上传并绑定');
      render();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  document.getElementById('ppWatermarkInput')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const uploaded = await uploadFile(file, 'image', proj.id);
      await persistCurrentProject({ postProduction: { ...collectPostProduction(), watermarkMedia: uploaded } });
      toast('品牌 PNG 水印已上传并绑定');
      render();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  document.getElementById('extractCoverFrameBtn')?.addEventListener('click', async () => {
    const tsVal = Number(document.getElementById('ppCoverTimestamp')?.value || 0.5);
    try {
      const data = await apiFetch(`/api/projects/${proj.id}/cover-frame`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          timestampSec: Number.isFinite(tsVal) ? tsVal : 0.5,
          coverTitle: document.getElementById('ppCoverTitle')?.value || '',
          coverCardEnabled: Boolean(document.getElementById('ppCover')?.checked),
        }),
      });
      if (data?.project) upsertProject(data.project);
      toast(`已从第 ${data?.timestampSec ?? tsVal}s 重新抽取封面卡！`);
      render();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  document.getElementById('previewVoiceBtn')?.addEventListener('click', async () => {
    if (state.busyAction) return;
    const previewBtn = document.getElementById('previewVoiceBtn');
    const sampleText = (collectShots()[0]?.voiceover || proj.productName || '欢迎试听当前带货配音效果').slice(0, 80);
    const voiceSpeed = Number(document.getElementById('ppVoiceSpeed')?.value || 1.0);
    state.busyAction = 'tts_preview';
    if (previewBtn) {
      previewBtn.disabled = true;
      previewBtn.textContent = '正在合成试听...';
    }
    try {
      const data = await apiFetch('/api/tts/preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          projectId: proj.id,
          text: sampleText,
          voiceId: proj.voiceId,
          voiceEmotion: proj.voiceEmotion,
          emotion: proj.voiceEmotion,
          voiceSpeed,
        }),
      });
      const audioEl = document.getElementById('voicePreviewAudio');
      if (audioEl && data?.audio?.url) {
        audioEl.src = data.audio.url;
        audioEl.style.display = 'inline-block';
        audioEl.play().catch(() => {});
      }
      toast('音色试听已生成');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      state.busyAction = '';
      if (previewBtn) {
        previewBtn.disabled = false;
        previewBtn.textContent = '🔊 试听当前口播音色';
      }
    }
  });

  // 口播字数改动时，节奏徽章实时跟着变
  container.querySelectorAll('.shot-voice').forEach((el) => {
    el.addEventListener('input', () => {
      const card = el.closest('[data-shot-idx]');
      if (!card) return;
      const idx = Number(card.dataset.shotIdx);
      const seconds = Number(shots[idx]?.seconds) || 3;
      const badge = card.querySelector('[data-pacing]');
      if (badge) badge.outerHTML = pacingBadgeHtml(estimatePacing(el.value, seconds));
    });
  });

  container.querySelectorAll('[data-hook]').forEach((el) => {
    el.addEventListener('click', async () => {
      try {
        const idx = Number(el.dataset.hook);
        const nextShots = collectShots();
        if (nextShots[0] && proj.hooks?.[idx]) {
          nextShots[0].voiceover = proj.hooks[idx].replace(/^[^：]+：\s*"?|"?$/g, '');
        }
        rememberShotHints(proj.id, nextShots);
        await persistCurrentProject({ selectedHookIndex: idx, shots: nextShots });
        render();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });

  document.getElementById('saveShotsBtn')?.addEventListener('click', async () => {
    const nextShots = collectShots();
    rememberShotHints(proj.id, nextShots);
    try {
      await persistCurrentProject({ shots: nextShots, postProduction: collectPostProduction() });
      toast('分镜、运镜指引与后期包装配置已更新');
    } catch (err) {
      toast(`已保留本地修改，同步失败：${err.message}`, 'error');
    }
    render();
  });

  document.getElementById('fixComplianceBtn')?.addEventListener('click', async () => {
    try {
      await persistCurrentProject({ shots: collectShots() });
      const data = await apiFetch(`/api/projects/${proj.id}/compliance-fix`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      upsertProject(data.project);
      toast('已自动替换全部风险词！');
      render();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  document.getElementById('regenScriptBtn')?.addEventListener('click', async () => {
    state.busyAction = 'script';
    render();
    try {
      const data = await apiFetch(`/api/projects/${proj.id}/generate-script`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      upsertProject(data.project);
      toast('已换一组新灵感');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      state.busyAction = '';
      render();
    }
  });

  container.querySelectorAll('[data-lock-slot]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const slot = btn.dataset.lockSlot === 'last' ? 'last' : 'first';
      state.busyAction = `lock:${slot}`;
      render();
      try {
        const nextShots = collectShots();
        rememberShotHints(proj.id, nextShots);
        await persistCurrentProject({ shots: nextShots });
        const data = await apiFetch(`/api/projects/${proj.id}/lock-frame`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ slot }),
        });
        if (data?.project) {
          upsertProject(data.project);
          if (slot === 'last' && data.project.endLockFrame) rememberPref(proj.id, { endLockFrame: data.project.endLockFrame });
          if (slot === 'first' && data.project.lockFrame) rememberPref(proj.id, { lockFrame: data.project.lockFrame });
        }
        toast(slot === 'last' ? '尾帧对比图已生成！' : '锁品首帧已生成！');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        state.busyAction = '';
        render();
      }
    });
  });

  document.getElementById('askAgentBtn')?.addEventListener('click', async () => {
    const composer = hostApi?.host?.composer;
    const text = `请用带货快拍 MCP 工具查看项目 ${proj.id}（商品名：${proj.productName || '未命名'}），帮我把黄金3秒和口播台词改得更像真人口吻、更有下单冲动，顺便检查违禁词并调用 commerce_update_script 写回工作台。`;
    if (!composer?.append) {
      await navigator.clipboard?.writeText(text).catch(() => {});
      toast('当前为独立浏览器预览，已复制指令到剪贴板');
      return;
    }
    try {
      await composer.append(text);
      toast('已填入右侧输入框，点击发送即可让 AI 帮你改稿');
    } catch (err) {
      toast('填入失败：' + (err?.message || err?.code || '已取消'), 'error');
    }
  });

  document.getElementById('startVideoBtn')?.addEventListener('click', async () => {
    try {
      const nextShots = collectShots();
      rememberShotHints(proj.id, nextShots);
      await persistCurrentProject({ shots: nextShots, postProduction: collectPostProduction() });
      const data = await apiFetch(`/api/projects/${proj.id}/generate-video`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tier: proj.tier, productionMode: mode }),
      });
      upsertJob(data.job);
      if (state.currentProject) state.currentProject.latestJobId = data.job.id;
      state.step = 3;
      render();
    } catch (err) {
      toast(err.message, 'error');
    }
  });
}

/* ------------------------------------------------------------------ */
/* Step 3：生成成片 & 多镜单抽重拼                                      */
/* ------------------------------------------------------------------ */

function clipTrackHtml(proj) {
  const shots = proj.shots || [];
  const statuses = shots.map((s) => clipStatusOf(s));
  const allDone = shots.length > 0 && statuses.every((s) => s === 'done');
  const rows = shots.map((shot, idx) => {
    const status = statuses[idx];
    const clipUrl = shot?.clipMedia?.url || shot?.clipVideoUrl || '';
    const busy = state.busyAction === `regen:${shot.id}`;
    const trimStart = Number(shot.trimStart || 0);
    const trimEnd = shot.trimEnd !== null && shot.trimEnd !== undefined && shot.trimEnd !== '' ? Number(shot.trimEnd) : '';
    const hasTrim = trimStart > 0 || trimEnd !== '';
    return `
      <div class="clip-row" data-clip-shot="${esc(shot.id)}" style="flex-wrap:wrap;">
        <div class="clip-thumb">
          ${clipUrl
            ? `<video src="${esc(clipUrl)}" muted playsinline preload="metadata"></video>`
            : `<span class="clip-thumb-num">${idx + 1}</span>`}
        </div>
        <div class="clip-info">
          <div class="clip-name">第 ${idx + 1} 镜 · ${esc(shot.role)}</div>
          <div class="clip-sub">
            <span class="clip-status ${status}">${clipLabelOf(status)}</span>
            ${shot.clipSource === 'real' ? '<span class="mini-chip" style="background:#dcfce7;color:#166534;">📹 实拍</span>' : (clipUrl ? '<span class="mini-chip">🤖 AI</span>' : '')}
            <span>${esc(shot.seconds)}s${hasTrim ? ` · 裁剪 ${trimStart}s~${trimEnd === '' ? '尾' : `${trimEnd}s`}` : ''}</span>
            ${shot.clipError ? `<span class="clip-error">${esc(shot.clipError)}</span>` : ''}
          </div>
          <div style="display:flex;align-items:center;gap:6px;margin-top:6px;flex-wrap:wrap;">
            <input class="input trim-start-input" type="number" step="0.1" min="0" value="${esc(trimStart)}" placeholder="入点(s)" style="width:74px;padding:4px 6px;font-size:12px;" />
            <span class="section-sub">~</span>
            <input class="input trim-end-input" type="number" step="0.1" min="0" value="${esc(trimEnd)}" placeholder="出点(s)" style="width:74px;padding:4px 6px;font-size:12px;" />
            <button class="btn btn-sm" data-trim-shot="${esc(shot.id)}" ${state.busyAction ? 'disabled' : ''}>✂️ 裁剪</button>
          </div>
        </div>
        <div style="display:flex;align-items:center;gap:4px;">
          <button class="btn btn-sm" data-move-shot="${esc(shot.id)}" data-move-dir="up" ${idx === 0 || state.busyAction ? 'disabled' : ''} title="上移">↑</button>
          <button class="btn btn-sm" data-move-shot="${esc(shot.id)}" data-move-dir="down" ${idx === shots.length - 1 || state.busyAction ? 'disabled' : ''} title="下移">↓</button>
<input type="file" accept="video/*" data-attach-real-input="${esc(shot.id)}" style="display:none;" />
          <button class="btn btn-sm" data-attach-real-btn="${esc(shot.id)}" ${state.busyAction ? 'disabled' : ''} title="为该分镜挂载本地实拍视频，混剪时跳过 AI 生成">📹 挂实拍</button>
          <button class="btn btn-sm" data-regen-shot="${esc(shot.id)}" ${status === 'running' || busy ? 'disabled' : ''}>
            ${busy ? '重抽中...' : '🔄 重抽'}
          </button>
        </div>
      </div>
    `;
  }).join('');

  return `
    <div class="card">
      <div class="card-title">
        <span>🎞️ 分镜剪辑轨道（AI+实拍混剪 / 重排 / 裁剪 / 重抽）</span>
        <span class="mini-chip">${statuses.filter((s) => s === 'done').length}/${shots.length} 完成</span>
      </div>
      <div class="clip-track">${rows}</div>
      ${allDone ? `
        <button class="btn btn-primary btn-full" id="reassembleBtn" style="margin-top:12px;" ${state.busyAction === 'reassemble' ? 'disabled' : ''}>
          ${state.busyAction === 'reassemble' ? '拼接中...' : '🧩 应用顺序与裁剪，重新拼接混音成片'}
        </button>
        <p class="section-sub" style="text-align:center;margin:8px 0 0;">把当前分镜按最新顺序与入出点裁剪重新拼接、混音并覆盖成片</p>
      ` : `
        <p class="section-sub" style="margin:10px 0 0;">
          ${shots.some((s) => clipStatusOf(s) === 'running')
            ? '正在逐镜生成中，完成后即可一键拼接；某一镜不满意可以只重抽那一镜。'
            : '逐镜生成完成后，这里会出现「重新拼接混音成片」按钮。'}
        </p>
      `}
    </div>
  `;
}

function abVariantsCardHtml(proj) {
  const variants = Array.isArray(proj?.abVariants) ? proj.abVariants : [];
  if (!variants.length) return '';
  return `
    <div class="card">
      <div class="card-title">
        <span>🧪 黄金 3 秒 Hook A/B 测款成片</span>
        <span class="mini-chip">共 ${variants.length} 版</span>
      </div>
      <div style="display:flex;flex-direction:column;gap:10px;">
        ${variants.map((v) => `
          <div class="clip-row" style="align-items:center;justify-content:space-between;gap:10px;">
            <div style="min-width:0;flex:1;">
              <div class="clip-name">版本 ${esc(v.variantTag || 'A')} · ${esc(v.hookText || '')}</div>
              <div class="clip-sub">
                ${v.video?.url ? `<a href="${esc(v.video.url)}?download=${encodeURIComponent((proj.productName || '带货成片') + '_Hook' + (v.variantTag || 'A') + '.mp4')}" download style="color:var(--brand);font-weight:700;">⬇️ 下载 MP4</a>` : ''}
                ${v.thumbnail?.url ? `<a href="${esc(v.thumbnail.url)}?download=${encodeURIComponent((proj.productName || '爆款封面') + '_Hook' + (v.variantTag || 'A') + '.jpg')}" download style="margin-left:10px;color:var(--muted);">🖼️ 封面 JPG</a>` : ''}
              </div>
            </div>
            ${v.video?.url ? `<video src="${esc(v.video.url)}" controls muted playsinline style="width:72px;height:120px;border-radius:8px;object-fit:cover;background:#111;"></video>` : ''}
          </div>
        `).join('')}
      </div>
    </div>
  `;
}

function localizeCardHtml(proj) {
  const locales = state.supportedLocales && state.supportedLocales.length
    ? state.supportedLocales
    : [
        { code: 'en', label: '英语 (English)' },
        { code: 'ja', label: '日语 (日本語)' },
        { code: 'ko', label: '韩语 (한국어)' },
        { code: 'es', label: '西班牙语 (Español)' },
        { code: 'th', label: '泰语 (ไทย)' },
      ];
  const exportsList = proj.localizedExports || [];
  const hasVideo = Boolean(proj.outputVideo?.url || proj.rawOutputVideo?.url);
  return `
    <div class="card">
      <div class="card-title">
        <span>🌍 一键多语种出海转译（零视频积分）</span>
        <span class="mini-chip">复用原片底片</span>
      </div>
      <div class="muted" style="font-size:12px;margin-bottom:10px;">直接复用当前成品画面，翻译脚本与发布文案，自动切换外语音色与按词换行字幕，无需重跑云端视频。</div>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
        <select class="select" id="localizeLangSelect" style="flex:1;min-width:150px;">
          ${locales.map((l) => `<option value="${esc(l.code)}">${esc(l.label)}</option>`).join('')}
        </select>
        <button class="btn btn-primary btn-sm" id="runLocalizeBtn" ${!hasVideo || state.busyAction === 'localize' ? 'disabled' : ''}>
          ${state.busyAction === 'localize' ? '正在转译重渲...' : '🚀 一键生成外语成片'}
        </button>
      </div>
      ${exportsList.length ? `
        <div style="display:flex;flex-direction:column;gap:8px;margin-top:12px;">
          ${exportsList.map((item) => `
            <div style="padding:10px;border:1px solid var(--border);border-radius:10px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
              <div>
                <div style="font-weight:700;font-size:13px;">${esc(item.label || item.lang)} <span class="mini-chip">${esc(item.translationSource === 'agent' ? 'AI 翻译' : '本地转译')}</span></div>
                <div class="muted" style="font-size:12px;">${esc(item.publishCopy?.title || '')}</div>
              </div>
              ${item.video?.url ? `<a class="btn btn-sm" href="${esc(item.video.url)}?download=${encodeURIComponent((proj.productName || '成片') + '_' + item.lang + '.mp4')}" download>⬇️ 下载成片</a>` : ''}
            </div>
          `).join('')}
        </div>
      ` : ''}
    </div>
  `;
}

function metricsCardHtml(proj) {
  const m = proj.metrics || {};
  const variants = proj.abVariants || [];
  const winnerTag = m.winningVariantTag || '';
  return `
    <div class="card">
      <div class="card-title">
        <span>📈 投流效果回填与爆款复刻</span>
        ${m.score != null ? `<span class="mini-chip" style="color:var(--brand);font-weight:700;">综合分 ${esc(m.score)}</span>` : ''}
      </div>
      <div style="display:grid;grid-template-columns:repeat(2,1fr);gap:8px;margin-bottom:10px;">
        <div class="field" style="margin:0;">
          <label>曝光量</label>
          <input class="input" id="metricsImpressions" type="number" min="0" value="${esc(m.impressions ?? '')}" placeholder="如 12000" />
        </div>
        <div class="field" style="margin:0;">
          <label>3秒完播率（%）</label>
          <input class="input" id="metricsRetention3s" type="number" min="0" max="100" step="0.1" value="${esc(m.retention3s ?? '')}" placeholder="如 48.5" />
        </div>
        <div class="field" style="margin:0;">
          <label>点击率 CTR（%）</label>
          <input class="input" id="metricsCtr" type="number" min="0" max="100" step="0.1" value="${esc(m.ctr ?? '')}" placeholder="如 6.2" />
        </div>
        <div class="field" style="margin:0;">
          <label>成交订单数</label>
          <input class="input" id="metricsOrders" type="number" min="0" value="${esc(m.orders ?? '')}" placeholder="如 35" />
        </div>
      </div>
      ${variants.length ? `
        <div class="field" style="margin-bottom:10px;">
          <label>胜出 Hook 变体（可选）</label>
          <select class="select" id="metricsWinnerVariant">
            <option value="">默认主成片</option>
            ${variants.map((v) => `<option value="${esc(v.variantTag)}" ${winnerTag === v.variantTag ? 'selected' : ''}>变体 ${esc(v.variantTag)}：${esc((v.hookText || '').slice(0, 24))}</option>`).join('')}
          </select>
        </div>
      ` : ''}
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button class="btn btn-sm btn-primary" id="saveMetricsBtn" ${state.busyAction === 'metrics' ? 'disabled' : ''}>
          ${state.busyAction === 'metrics' ? '正在保存...' : '💾 保存投流数据'}
        </button>
        <button class="btn btn-sm btn-soft" id="cloneWinnerBtn" ${state.busyAction === 'clone_winner' ? 'disabled' : ''}>
          ${state.busyAction === 'clone_winner' ? '正在复刻...' : '🏆 按胜出配方复刻新项目'}
        </button>
      </div>
    </div>
  `;
}

function renderStep3(container, proj) {
  const scene = sceneOf(proj.sceneId);
  const job = jobOf(proj);
  const videoUrl = proj.outputVideo?.url || job?.outputVideo?.url || '';
  const isRunning = job && (job.status === 'running' || job.status === 'polling');
  const mode = currentProductionMode(proj, scene);
  const shots = proj.shots || [];
  const showClipTrack = mode === 'multi_shot' || shots.some((s) => clipStatusOf(s) !== 'idle' || s?.clipMedia?.url);

  container.innerHTML = `
    <div class="two-col">
      <div>
        <div class="card">
          <div class="card-title">
            <span>📱 竖屏成品预览与平台安全区校验</span>
            <label style="font-size:12px;font-weight:600;display:flex;align-items:center;gap:6px;cursor:pointer;">
              <input type="checkbox" id="safeZoneToggle" ${state.showSafeZone ? 'checked' : ''} />
              显示抖音/小红书遮挡安全区
            </label>
          </div>
          <div class="phone-frame">
            ${videoUrl
              ? `<video src="${esc(videoUrl)}" controls playsinline loop></video>`
              : `<div style="color:#d1d5db;padding:24px;text-align:center;">
                  <div style="font-size:32px;margin-bottom:10px;">${job?.status === 'failed' ? '⚠️' : '⏳'}</div>
                  <div>${esc(job?.stageLabel || '等待生成视频')}</div>
                </div>`}
            ${state.showSafeZone ? `
              <div class="safezone-overlay">
                <div class="safezone-top">顶部状态栏遮挡区</div>
                <div class="safezone-right">点赞<br/>评论<br/>收藏</div>
                <div class="safezone-bottom">底部标题 &amp; 小黄车挂车遮挡区</div>
              </div>
            ` : ''}
          </div>
        </div>
      </div>

      <div>
        <div class="card">
          <div class="card-title">
            <span>⚡ 生成进度与导出交付</span>
            <span class="mini-chip">${esc(labelOfMode(mode))}</span>
          </div>
          ${job ? `
            <div>
              <div style="display:flex;justify-content:space-between;font-weight:700;">
                <span id="jobStageLabel">${esc(job.stageLabel)}</span>
                <span id="jobProgressText">${esc(job.progress || 0)}%</span>
              </div>
              <div class="progress-track">
                <div class="progress-fill" id="jobProgressFill" style="width:${Number(job.progress || 0)}%"></div>
              </div>
              ${job.error ? `
                <div class="compliance-box warn" style="margin-top:10px;">
                  <div>
                    <strong>生成遇阻：</strong>${esc(job.error)}
                  </div>
                  ${job.fallbackSuggested ? `<button class="btn btn-primary btn-sm" id="fallbackTokenBtn">一键切到省额度套餐版</button>` : ''}
                </div>
              ` : ''}
            </div>
          ` : '<p class="section-sub">点击下方按钮立即生成短视频成片。</p>'}

          ${videoUrl && proj.qcReport ? `
            <div class="compliance-box ${proj.qcReport.status === 'pass' ? 'ok' : 'warn'}" style="margin-top:12px;">
              <div>
                <strong>成片质检：${proj.qcReport.status === 'pass' ? '✅ 通过' : '⚠️ 建议复核'}（${esc(proj.qcReport.score ?? 100)} 分）</strong>
                <div style="font-size:12px;margin-top:2px;">${esc(proj.qcReport.summary || '')}</div>
              </div>
              <button class="btn btn-sm" id="rerunQcBtn" ${state.busyAction === 'qc' ? 'disabled' : ''}>重新质检</button>
            </div>
          ` : videoUrl ? `
            <div style="margin-top:12px;display:flex;justify-content:flex-end;">
              <button class="btn btn-sm" id="rerunQcBtn" ${state.busyAction === 'qc' ? 'disabled' : ''}>🔍 运行成片质检</button>
            </div>
          ` : ''}

          ${videoUrl ? `
            <div style="display:flex;flex-direction:column;gap:10px;margin-top:14px;">
              <a class="btn btn-primary btn-full" href="${esc(videoUrl)}?download=${encodeURIComponent((proj.productName || '带货成片') + '.mp4')}" download>⬇️ 保存成品视频（MP4）</a>
              <a class="btn btn-full" href="/api/projects/${esc(proj.id)}/export-bundle" download>📦 一键打包下载全套交付包（ZIP：成片+封面+SRT+文案）</a>
              ${proj.outputThumbnail?.url ? `<a class="btn btn-full" href="${esc(proj.outputThumbnail.url)}?download=${encodeURIComponent((proj.productName || '爆款封面') + '.jpg')}" download>🖼️ 保存爆款封面图（JPG）</a>` : ''}
              <button class="btn btn-full" id="rerenderPostBtn" ${state.busyAction === 'rerender_post' || isRunning ? 'disabled' : ''}>
                ${state.busyAction === 'rerender_post' ? '正在快速重渲后期...' : '🎛️ 仅重渲后期（免重跑 AI 视频，省额度）'}
              </button>
              <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
                <button class="btn btn-sm" data-transcode-ratio="1:1" ${state.busyAction === 'transcode' || isRunning ? 'disabled' : ''}>📐 导出 1:1 方屏版</button>
                <button class="btn btn-sm" data-transcode-ratio="16:9" ${state.busyAction === 'transcode' || isRunning ? 'disabled' : ''}>🖥️ 导出 16:9 横屏版</button>
              </div>
              ${(proj.ratioExports || []).length ? `
                <div style="display:flex;flex-wrap:wrap;gap:8px;font-size:12px;">
                  ${(proj.ratioExports || []).map((r) => r.video?.url ? `<a class="mini-chip" href="${esc(r.video.url)}?download=${encodeURIComponent((proj.productName || '成片') + '_' + r.ratio.replace(':', 'x') + '.mp4')}" download style="text-decoration:none;color:var(--brand);font-weight:700;">⬇️ ${esc(r.ratio)} (${esc(r.fitMode || 'blur_pad')})</a>` : '').join('')}
                </div>
              ` : ''}
              <button class="btn btn-full" id="copyPublishBtn">📋 一键复制标题 / 话题 / 口播全稿</button>
              <button class="btn btn-full" id="genAbVariantsBtn" ${state.busyAction === 'ab' || isRunning ? 'disabled' : ''}>
                ${state.busyAction === 'ab' ? '正在批量合成 A/B 测款成片...' : '🧪 一键生成多版 Hook A/B 测款成片'}
              </button>
              <button class="btn btn-full" id="saveTemplateBtn">💾 存为我的复刻模板</button>
              <button class="btn btn-soft btn-full" id="retryHookBtn">🔄 换个黄金 3 秒开头再出一条</button>
            </div>
          ` : `
            <div style="display:flex;gap:10px;margin-top:14px;">
              <button class="btn btn-primary btn-full" id="regenVideoNowBtn" ${isRunning ? 'disabled' : ''}>
                ${isRunning ? '正在生成中...' : '🚀 重新开始生成视频'}
              </button>
              <button class="btn" id="backToStep2Btn">返回改脚本</button>
            </div>
          `}
        </div>

        ${showClipTrack ? clipTrackHtml(proj) : ''}
        ${abVariantsCardHtml(proj)}
        ${localizeCardHtml(proj)}
        ${metricsCardHtml(proj)}

        <div class="card">
          <div class="card-title"><span>✍️ 配套发布文案</span></div>
          <div class="field">
            <label>推荐标题</label>
            <input class="input" readonly value="${esc(proj.publishCopy?.title || '')}" />
          </div>
          <div class="field" style="margin-bottom:0;">
            <label>推荐话题</label>
            <div class="pill-group">${(proj.publishCopy?.hashtags || []).map((t) => `<span class="mini-chip">${esc(t)}</span>`).join('')}</div>
          </div>
        </div>
      </div>
    </div>
  `;

  document.getElementById('safeZoneToggle')?.addEventListener('change', (e) => {
    state.showSafeZone = Boolean(e.target.checked);
    render();
  });

  document.getElementById('backToStep2Btn')?.addEventListener('click', () => {
    state.step = 2;
    render();
  });

  document.getElementById('retryHookBtn')?.addEventListener('click', () => {
    state.step = 2;
    render();
  });

  document.getElementById('rerunQcBtn')?.addEventListener('click', async () => {
    if (state.busyAction) return;
    state.busyAction = 'qc';
    render();
    try {
      const data = await apiFetch(`/api/projects/${proj.id}/qc`, { method: 'POST' });
      if (data?.project) upsertProject(data.project);
      toast(`质检完成：${data?.qcReport?.score ?? 100} 分`);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      state.busyAction = '';
      render();
    }
  });

  document.getElementById('rerenderPostBtn')?.addEventListener('click', async () => {
    if (state.busyAction) return;
    state.busyAction = 'rerender_post';
    render();
    try {
      const data = await apiFetch(`/api/projects/${proj.id}/rerender-post`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reSynthesizeVoice: false }),
      });
      if (data?.project) upsertProject(data.project);
      if (data?.job) upsertJob(data.job);
      toast('已启动本地秒级重渲，完成后自动刷新！');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      state.busyAction = '';
      render();
    }
  });

  container.querySelectorAll('[data-transcode-ratio]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const ratio = btn.dataset.transcodeRatio;
      if (!ratio || state.busyAction) return;
      state.busyAction = 'transcode';
      render();
      try {
        const data = await apiFetch(`/api/projects/${proj.id}/transcode-ratio`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ratio, fitMode: 'blur_pad' }),
        });
        if (data?.project) upsertProject(data.project);
        toast(`已导出 ${ratio} 适配版本！`);
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        state.busyAction = '';
        render();
      }
    });
  });

  document.getElementById('copyPublishBtn')?.addEventListener('click', async () => {
    try {
      const data = await apiFetch(`/api/projects/${proj.id}/export-copy`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      await navigator.clipboard?.writeText(data.copyText).catch(() => {});
      toast('发布标题、话题和口播全稿已复制！');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  document.getElementById('saveTemplateBtn')?.addEventListener('click', async () => {
    try {
      const data = await apiFetch('/api/templates', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projectId: proj.id }),
      });
      state.customTemplates.unshift(data.template);
      toast('已保存到「灵感模板 → 我的模板」');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  container.querySelectorAll('[data-attach-real-btn]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const shotId = btn.dataset.attachRealBtn;
      const input = container.querySelector(`[data-attach-real-input="${shotId}"]`);
      input?.click();
    });
  });

  container.querySelectorAll('[data-attach-real-input]').forEach((input) => {
    input.addEventListener('change', async () => {
      const shotId = input.dataset.attachRealInput;
      const file = input.files?.[0];
      input.value = '';
      if (!shotId || !file || state.busyAction) return;
      state.busyAction = `attach:${shotId}`;
      render();
      try {
        const upRes = await fetch(`/api/media/upload?filename=${encodeURIComponent(file.name)}&kind=video&projectId=${encodeURIComponent(proj.id)}`, {
          method: 'POST',
          headers: { 'content-type': file.type || 'video/mp4' },
          body: file,
        });
        const upData = await upRes.json();
        if (!upRes.ok || !upData?.media?.id) throw new Error(upData?.error || '上传实拍素材失败');
        const data = await apiFetch(`/api/projects/${proj.id}/shots/${shotId}/clip`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mediaId: upData.media.id }),
        });
        if (data?.project) upsertProject(data.project);
        toast('已挂载实拍片段！多镜生成时将自动保留实拍并混剪拼接');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        state.busyAction = '';
        render();
      }
    });
  });

  container.querySelectorAll('[data-regen-shot]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const shotId = btn.dataset.regenShot;
      if (!shotId || state.busyAction) return;
      state.busyAction = `regen:${shotId}`;
      render();
      try {
        const data = await apiFetch(`/api/projects/${proj.id}/shots/${shotId}/regenerate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        if (data?.project) upsertProject(data.project);
        if (data?.job) upsertJob(data.job);
        toast('已开始重抽这一镜');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        state.busyAction = '';
        render();
      }
    });
  });

  container.querySelectorAll('[data-move-shot]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const shotId = btn.dataset.moveShot;
      const dir = btn.dataset.moveDir;
      if (!shotId || state.busyAction) return;
      const ids = (proj.shots || []).map((s) => s.id);
      const idx = ids.indexOf(shotId);
      const target = dir === 'up' ? idx - 1 : idx + 1;
      if (idx < 0 || target < 0 || target >= ids.length) return;
      [ids[idx], ids[target]] = [ids[target], ids[idx]];
      state.busyAction = 'reorder';
      render();
      try {
        const data = await apiFetch(`/api/projects/${proj.id}/shots/reorder`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ shotIds: ids }),
        });
        if (data?.project) upsertProject(data.project);
        toast('已调整分镜顺序，点击「重新拼接」即可生效');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        state.busyAction = '';
        render();
      }
    });
  });

  container.querySelectorAll('[data-trim-shot]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const shotId = btn.dataset.trimShot;
      if (!shotId || state.busyAction) return;
      const row = btn.closest('[data-clip-shot]');
      const startVal = Number(row?.querySelector('.trim-start-input')?.value || 0);
      const endRaw = (row?.querySelector('.trim-end-input')?.value || '').trim();
      const endVal = endRaw === '' ? null : Number(endRaw);
      state.busyAction = `trim:${shotId}`;
      render();
      try {
        const data = await apiFetch(`/api/projects/${proj.id}/shots/${shotId}/trim`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ trimStart: startVal, trimEnd: endVal }),
        });
        if (data?.project) upsertProject(data.project);
        toast('已保存该镜入出点裁剪，点击「重新拼接」即可生效');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        state.busyAction = '';
        render();
      }
    });
  });

  document.getElementById('genAbVariantsBtn')?.addEventListener('click', async () => {
    if (state.busyAction) return;
    state.busyAction = 'ab';
    render();
    try {
      const data = await apiFetch(`/api/projects/${proj.id}/ab-variants`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      if (data?.project) upsertProject(data.project);
      if (data?.job) upsertJob(data.job);
      toast('已开始批量生成多版 Hook A/B 测款成片！');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      state.busyAction = '';
      render();
    }
  });

  document.getElementById('reassembleBtn')?.addEventListener('click', async () => {
    if (state.busyAction) return;
    state.busyAction = 'reassemble';
    render();
    try {
      const data = await apiFetch(`/api/projects/${proj.id}/reassemble`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      if (data?.project) upsertProject(data.project);
      if (data?.job) upsertJob(data.job);
      toast('已开始重新拼接混音');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      state.busyAction = '';
      render();
    }
  });

  const triggerGenerate = async (tierId) => {
    try {
      const data = await apiFetch(`/api/projects/${proj.id}/generate-video`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tier: tierId, productionMode: mode }),
      });
      upsertJob(data.job);
      if (state.currentProject) state.currentProject.latestJobId = data.job.id;
    } catch (err) {
      toast(err.message, 'error');
    }
    render();
  };

  document.getElementById('runLocalizeBtn')?.addEventListener('click', async () => {
    if (state.busyAction) return;
    const targetLang = document.getElementById('localizeLangSelect')?.value || 'en';
    state.busyAction = 'localize';
    render();
    try {
      const data = await apiFetch(`/api/projects/${proj.id}/localize`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ targetLang }),
      });
      if (data?.project) upsertProject(data.project);
      toast(`已生成 ${data?.localizedExport?.label || targetLang} 出海成片`);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      state.busyAction = '';
      render();
    }
  });

  document.getElementById('saveMetricsBtn')?.addEventListener('click', async () => {
    if (state.busyAction) return;
    state.busyAction = 'metrics';
    render();
    try {
      const body = {
        impressions: Number(document.getElementById('metricsImpressions')?.value || 0),
        retention3s: Number(document.getElementById('metricsRetention3s')?.value || 0),
        ctr: Number(document.getElementById('metricsCtr')?.value || 0),
        orders: Number(document.getElementById('metricsOrders')?.value || 0),
        winningVariantTag: document.getElementById('metricsWinnerVariant')?.value || '',
      };
      const data = await apiFetch(`/api/projects/${proj.id}/metrics`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (data?.project) upsertProject(data.project);
      toast(`投流数据已保存（综合分 ${data?.metrics?.score ?? 0}）`);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      state.busyAction = '';
      render();
    }
  });

  document.getElementById('cloneWinnerBtn')?.addEventListener('click', async () => {
    if (state.busyAction) return;
    state.busyAction = 'clone_winner';
    render();
    try {
      const variantTag = document.getElementById('metricsWinnerVariant')?.value || proj.metrics?.winningVariantTag || '';
      const data = await apiFetch(`/api/projects/${proj.id}/clone-winner`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ variantTag }),
      });
      if (data?.project) {
        upsertProject(data.project);
        state.currentProject = data.project;
        state.step = 2;
        toast('已按胜出配方复刻新项目，可直接微调脚本');
      }
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      state.busyAction = '';
      render();
    }
  });

  document.getElementById('fallbackTokenBtn')?.addEventListener('click', () => triggerGenerate('token_plan'));
  document.getElementById('regenVideoNowBtn')?.addEventListener('click', () => triggerGenerate(proj.tier));
}

/* ------------------------------------------------------------------ */
/* 渲染调度与实时事件                                                   */
/* ------------------------------------------------------------------ */

function render() {
  const root = document.getElementById('mainContent');
  if (!root) return;
  if (state.tab === 'home') renderHome(root);
  else if (state.tab === 'templates') renderTemplates(root);
  else if (state.tab === 'works') renderWorks(root);
  else if (state.tab === 'workspace') renderWorkspace(root);
}

function isEditingWorkspaceForm() {
  const active = document.activeElement;
  if (!active) return false;
  const tag = active.tagName;
  if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') return false;
  return Boolean(active.closest?.('#stepBody'));
}

function patchStep3JobProgress(job) {
  const stageEl = document.getElementById('jobStageLabel');
  const pctEl = document.getElementById('jobProgressText');
  const fillEl = document.getElementById('jobProgressFill');
  if (!stageEl || !pctEl || !fillEl) return false;
  stageEl.textContent = String(job?.stageLabel || '');
  pctEl.textContent = `${Number(job?.progress || 0)}%`;
  fillEl.style.width = `${Number(job?.progress || 0)}%`;
  return true;
}

function connectEvents() {
  const es = new EventSource('/api/events');
  es.addEventListener('job.updated', (e) => {
    const payload = JSON.parse(e.data);
    const prevJob = state.jobs.find((j) => j.id === payload.job?.id);
    upsertJob(payload.job);
    if (state.tab === 'workspace' && state.step === 3 && state.currentProject?.id === payload.job?.projectId) {
      const stillInFlight = payload.job?.status === 'running' || payload.job?.status === 'polling';
      const sameVideo = (prevJob?.outputVideo?.url || '') === (payload.job?.outputVideo?.url || '');
      if (stillInFlight && sameVideo && patchStep3JobProgress(payload.job)) {
        return;
      }
      render();
    }
  });
  es.addEventListener('project.updated', (e) => {
    const payload = JSON.parse(e.data);
    const prevVideoUrl = state.currentProject?.outputVideo?.url || '';
    upsertProject(payload.project);
    updateWorksBadge();
    if (state.tab === 'workspace' && state.currentProject?.id === payload.project?.id) {
      if ((state.step === 1 || state.step === 2 || state.step === 3) && isEditingWorkspaceForm()) {
        return;
      }
      if (state.step === 3) {
        const nextVideoUrl = payload.project?.outputVideo?.url || '';
        const videoEl = document.querySelector('#stepBody .phone-frame video');
        if (videoEl && !videoEl.paused && prevVideoUrl === nextVideoUrl) {
          return;
        }
      }
      render();
    } else if (state.tab === 'works') {
      render();
    }
  });
  es.addEventListener('batch.updated', (e) => {
    const payload = JSON.parse(e.data);
    if (payload?.batch?.id) {
      const idx = (state.batches || []).findIndex((b) => b.id === payload.batch.id);
      if (idx >= 0) state.batches[idx] = payload.batch;
      else state.batches.unshift(payload.batch);
      if (state.tab === 'works') render();
    }
  });
  es.addEventListener('assets.updated', (e) => {
    const payload = JSON.parse(e.data);
    if (Array.isArray(payload.assets)) {
      state.assets = payload.assets;
      if (state.tab === 'workspace' && state.step === 1 && !isEditingWorkspaceForm()) {
        render();
      }
    }
  });
}

function setupHostUi() {
  const ui = hostApi?.host?.ui;
  if (!ui?.subscribe) return;
  const sub = ui.subscribe(
    ({ theme }) => {
      if (theme === 'dark' || theme === 'light') {
        document.documentElement.dataset.theme = theme;
      }
    },
    { onError: () => {} },
  );
  addEventListener('pagehide', () => sub?.dispose?.(), { once: true });
}

async function init() {
  setupHostUi();
  document.getElementById('brandBtn')?.addEventListener('click', () => setActiveTab('home'));
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => setActiveTab(btn.dataset.tab));
  });

  try {
    const boot = await apiFetch('/api/bootstrap');
    state.scenes = boot.scenes || [];
    state.presets = boot.presets || [];
    state.customTemplates = boot.customTemplates || [];
    state.assets = boot.assets || [];
    state.compliancePlatforms = boot.compliancePlatforms || [
      { id: 'douyin', label: '抖音' },
      { id: 'xiaohongshu', label: '小红书' },
      { id: 'channels', label: '微信视频号' },
      { id: 'all', label: '全平台严格' },
    ];
    state.projects = boot.projects || [];
    state.jobs = boot.jobs || [];
    state.batches = boot.batches || [];
    state.ipAvatarStyles = boot.ipAvatarStyles || [];
    state.supportedLocales = boot.supportedLocales || [];
    state.tiers = boot.tiers || [];
    state.postProductionOptions = boot.postProductionOptions || null;
    state.capabilities = boot.capabilities || null;
    updateWorksBadge();
    renderEnvStatus();
    connectEvents();
    render();
  } catch (err) {
    toast('初始化失败：' + err.message, 'error');
  }
}

void init();
