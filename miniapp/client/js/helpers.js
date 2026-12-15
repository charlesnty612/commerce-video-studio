import {
  LOCAL_FIRST_KEYS,
  SPEAKING_CHARS_PER_SEC,
  render,
  state,
} from './state.js';

export function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function toast(msg, type = 'info') {
  const stack = document.getElementById('toastStack');
  if (!stack) return;
  const el = document.createElement('div');
  el.className = `toast ${type === 'error' ? 'error' : ''}`;
  el.textContent = msg;
  stack.appendChild(el);
  setTimeout(() => el.remove(), 3500);
}


export function sceneOf(sceneId) {
  return state.scenes.find((s) => s.id === sceneId) ?? state.scenes[0] ?? { id: 'template', name: '带货模板', accent: '#ff5a36' };
}

export function jobOf(project, jobs = state.jobs) {
  if (!project?.latestJobId) return null;
  return (jobs || []).find((j) => j.id === project.latestJobId) ?? null;
}

const TERMINAL_JOB_STATUSES = new Set(['completed', 'failed', 'cancelled', 'canceled', 'done', 'error', 'succeeded', 'success']);

export function isInFlightJob(job) {
  if (!job) return false;
  const status = String(job.status ?? '').trim().toLowerCase();
  if (!status) return false;
  return !TERMINAL_JOB_STATUSES.has(status);
}

export function activeJobOf(project, jobs = state.jobs) {
  if (!project) return null;
  const latest = jobOf(project, jobs);
  if (isInFlightJob(latest)) return latest;
  return (jobs || []).find((j) => j?.projectId === project.id && isInFlightJob(j)) ?? null;
}

function projectJobState(project, jobs = state.jobs) {
  const job = activeJobOf(project, jobs) || jobOf(project, jobs);
  if (isInFlightJob(job)) return { status: 'running', job };
  const status = String(job?.status ?? '').trim().toLowerCase();
  if (status === 'failed') return { status: 'failed', job };
  // latestJobId 对应作业不在本地缓存（如被 120 条上限截断）时状态未知
  if (!job && project?.latestJobId) return { status: 'unknown', job: null };
  return { status: 'draft', job: job || null };
}

export function isDraftProject(project, jobs = state.jobs) {
  if (!project) return false;
  if (project.outputVideo) return false;
  const { status } = projectJobState(project, jobs);
  return status === 'draft' || status === 'failed';
}

/** 与后端 round1 对齐：保留 1 位小数，避免浮点尾差。 */
export function round1(value) {
  return Math.round((Number(value) || 0) * 10) / 10;
}

/** 合计分镜秒数：与后端 evaluateProjectPacing 一致，结果保留 1 位小数。 */
export function sumShotSeconds(values = []) {
  const total = (Array.isArray(values) ? values : []).reduce(
    (acc, value) => acc + normalizeShotSeconds(value),
    0,
  );
  return round1(total);
}

export function deriveProjectStatus(project, jobs = state.jobs) {
  if (!project) return 'draft';
  if (project.outputVideo) return 'done';
  return projectJobState(project, jobs).status;
}

export function projectStatusText(project, jobs = state.jobs) {
  if (!project) return '草稿';
  if (project.outputVideo) return '已完成';
  const { status, job } = projectJobState(project, jobs);
  if (status === 'running') return `生成中 ${Number(job.progress) || 0}%`;
  if (status === 'failed') return '需处理';
  if (status === 'unknown') return '状态未知';
  return '草稿';
}

export function upsertProject(proj) {
  if (!proj) return;
  const idx = state.projects.findIndex((p) => p.id === proj.id);
  if (idx >= 0) state.projects[idx] = proj;
  else state.projects.unshift(proj);
  if (state.currentProject?.id === proj.id) {
    state.currentProject = proj;
  }
  updateWorksBadge();
}

export function upsertJob(job) {
  if (!job) return;
  const idx = state.jobs.findIndex((j) => j.id === job.id);
  if (idx >= 0) state.jobs[idx] = job;
  else state.jobs.unshift(job);
}

export function updateWorksBadge() {
  const badge = document.getElementById('worksCountBadge');
  if (!badge) return;
  if (state.projects.length > 0) {
    badge.textContent = String(state.projects.length);
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }
}

export function renderEnvStatus() {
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

export function setActiveTab(tab) {
  state.tab = tab;
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tab);
  });
  render();
}

/* ------------------------------------------------------------------ */
/* v2.0 创意工作流：场景默认值 / 本地状态补位 / 节奏估算 / 分镜状态      */
/* ------------------------------------------------------------------ */

export function sceneDefaults(scene) {
  const list = Array.isArray(scene?.workflowOptions) ? scene.workflowOptions : [];
  const option = list[0] ?? null;
  return {
    workflowOptionId: option?.id || '',
    workflowOptionLabel: option?.label || '',
    productionMode: scene?.recommendedProductionMode === 'multi_shot' ? 'multi_shot' : 'single',
  };
}

export function workflowOptionsOf(scene) {
  return Array.isArray(scene?.workflowOptions) ? scene.workflowOptions : [];
}

export function rememberPref(projectId, patch) {
  if (!projectId || !patch) return;
  state.projectPrefs[projectId] = { ...(state.projectPrefs[projectId] || {}), ...patch };
}

export function rememberShotHints(projectId, shots) {
  if (!projectId) return;
  const bucket = state.shotHints[projectId] || (state.shotHints[projectId] = {});
  (shots || []).forEach((shot) => {
    if (shot?.id) bucket[shot.id] = String(shot.cameraHint ?? '');
  });
}

export function prunePrefs(projectId, saved) {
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

export function effectiveProject(project) {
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

export function currentProductionMode(proj, scene) {
  const mode = proj?.productionMode;
  if (mode === 'multi_shot' || mode === 'single') return mode;
  return sceneDefaults(scene).productionMode;
}

export function currentWorkflowOptionId(proj, scene) {
  const wf = proj?.workflowChoice;
  const raw = typeof wf === 'string' ? wf : (wf?.optionId ?? wf?.id ?? proj?.workflowOptionId ?? '');
  return raw || sceneDefaults(scene).workflowOptionId;
}

export function labelOfMode(mode) {
  return mode === 'multi_shot' ? '🎬 完整多镜' : '⚡ 极速单镜';
}

export function speakableChars(text) {
  return Array.from(String(text ?? '').replace(/[\s\p{P}\p{S}]/gu, '')).length;
}

/** 解析镜头秒数：与后端 normalizeShot 一致，只做范围校验，不取整也不封顶。 */
export function normalizeShotSeconds(value, fallback) {
  const n = Number(value);
  if (value === '' || value === null || value === undefined || !Number.isFinite(n) || n < 1) {
    if (fallback !== undefined && fallback !== null && fallback !== '') {
      return normalizeShotSeconds(fallback);
    }
  }
  return Math.max(1, n || 3);
}

export function estimatePacing(voiceover, seconds) {
  const charCount = speakableChars(voiceover);
  const sec = normalizeShotSeconds(seconds);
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

export function pacingOf(shot) {
  const saved = shot?.pacing;
  if (saved && typeof saved === 'object' && saved.status) return saved;
  return estimatePacing(shot?.voiceover, normalizeShotSeconds(shot?.seconds));
}

export function pacingBadgeHtml(pacing) {
  const status = pacing?.status === 'overflow' ? 'overflow' : pacing?.status === 'tight' ? 'tight' : 'ok';
  if (status === 'overflow') {
    return `<span class="pacing-badge overflow" data-pacing>⚠️ ${esc(pacing?.tip || '口播偏长，建议精简')}</span>`;
  }
  if (status === 'tight') {
    return `<span class="pacing-badge tight" data-pacing>⚡ 略紧凑</span>`;
  }
  return `<span class="pacing-badge ok" data-pacing>✅ 节奏刚好</span>`;
}

export function clipStatusOf(shot) {
  const raw = String(shot?.clipStatus || '').toLowerCase();
  if (raw === 'done' || raw === 'running' || raw === 'failed' || raw === 'idle') return raw;
  if (raw === 'queued' || raw === 'polling' || raw === 'pending' || raw === 'generating') return 'running';
  if (shot?.clipMedia?.url) return 'done';
  return 'idle';
}

export function clipLabelOf(status) {
  if (status === 'running') return '生成中';
  if (status === 'done') return '已完成';
  if (status === 'failed') return '失败';
  return '空闲';
}

/* ------------------------------------------------------------------ */
/* 项目流转                                                            */
/* ------------------------------------------------------------------ */

export function presetSceneId(presetId) {
  const found = [...state.customTemplates, ...state.presets].find((p) => p.id === presetId);
  return found?.sceneId || '';
}


export function formatBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export const MAX_AUTOPILOT_SCENES = 4;

export function autopilotSceneError(sceneIds) {
  const list = Array.isArray(sceneIds) ? sceneIds.filter(Boolean) : [];
  if (list.length > MAX_AUTOPILOT_SCENES) return '最多选择 4 个场景';
  if (!list.length) return '请至少勾选 1 个带货场景';
  return '';
}

export function sellingPointsText(sellingPoints, sep = ' ') {
  if (Array.isArray(sellingPoints)) return sellingPoints.join(sep);
  if (typeof sellingPoints === 'string') return sellingPoints;
  return '';
}

export function campaignOptionsOf(projects = []) {
  const list = Array.isArray(projects) ? projects : [];
  return [...new Map(
    list
      .filter((p) => p?.campaignId)
      .map((p) => [p.campaignId, p.campaignName || p.campaignId]),
  ).entries()];
}

export function pruneLastCampaign(campaign, deletedIds) {
  if (!campaign) return null;
  if (!Array.isArray(campaign.items) || !campaign.items.length) return campaign;
  const deleted = deletedIds instanceof Set ? deletedIds : new Set(deletedIds || []);
  if (!deleted.size) return campaign;
  const remaining = campaign.items.filter((it) => !deleted.has(it?.projectId));
  if (remaining.length === campaign.items.length) return campaign;
  if (!remaining.length) return null;
  return { ...campaign, items: remaining, createdCount: remaining.length };
}

/* ------------------------------------------------------------------ */
/* 纯函数：合规词库 / 预保存补丁 / 投流请求体                            */
/* ------------------------------------------------------------------ */

/** 解析自定义违禁词输入框内容：支持顿号、中英文逗号与换行分隔。 */
export function parseComplianceList(text) {
  return String(text ?? '').split(/[、，,\n]+/).map((s) => s.trim()).filter(Boolean);
}

/** 收集 Step2 合规词库配置；对应输入框缺失时回退到项目已保存配置。 */
export function resolveComplianceConfig(inputs = {}, project = null) {
  const fallback = project?.complianceConfig || {};
  const fallbackList = (key) => (Array.isArray(fallback[key]) ? [...fallback[key]] : []);
  const allowlistText = inputs?.allowlistText;
  const blocklistText = inputs?.blocklistText;
  return {
    allowlist: allowlistText === undefined || allowlistText === null ? fallbackList('allowlist') : parseComplianceList(allowlistText),
    blocklist: blocklistText === undefined || blocklistText === null ? fallbackList('blocklist') : parseComplianceList(blocklistText),
  };
}

/** 组装 Step2 预保存补丁：固定携带 shots / postProduction / complianceConfig，extraPatch 可覆盖。 */
export function collectPendingPatch(pending = {}, extraPatch = {}) {
  const { shots, postProduction, complianceConfig } = pending || {};
  return {
    shots,
    postProduction,
    complianceConfig,
    ...(extraPatch || {}),
  };
}

/** 组装投流数据保存请求体：GMV 留空时不下发，字符串 "0" 按数字 0 下发。 */
export function buildMetricsPayload(values = {}) {
  const src = values || {};
  const num = (v) => Number(v || 0);
  const body = {
    impressions: num(src.impressions),
    retention3s: num(src.retention3s),
    ctr: num(src.ctr),
    orders: num(src.orders),
    winningVariantTag: src.winningVariantTag ?? '',
  };
  const gmvRaw = String(src.gmv ?? '').trim();
  if (gmvRaw !== '') {
    const gmvVal = Number(gmvRaw);
    if (Number.isFinite(gmvVal)) body.gmv = gmvVal;
  }
  return body;
}
