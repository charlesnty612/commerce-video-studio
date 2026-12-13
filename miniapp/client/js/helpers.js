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

export function jobOf(project) {
  if (!project?.latestJobId) return null;
  return state.jobs.find((j) => j.id === project.latestJobId) ?? null;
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

export function estimatePacing(voiceover, seconds) {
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

export function pacingOf(shot) {
  const saved = shot?.pacing;
  if (saved && typeof saved === 'object' && saved.status) return saved;
  return estimatePacing(shot?.voiceover, shot?.seconds);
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
