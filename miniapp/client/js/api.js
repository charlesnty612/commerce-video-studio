import { render, state } from './state.js';
import {
  presetSceneId,
  prunePrefs,
  rememberPref,
  rememberShotHints,
  sceneDefaults,
  sceneOf,
  toast,
  updateWorksBadge,
  upsertJob,
  upsertProject,
} from './helpers.js';

export async function apiFetch(url, options = {}) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `请求失败 (${res.status})`);
  }
  return data;
}

export async function uploadFile(file, kind, projectId = '') {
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


export async function startNewProject(payload = {}) {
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
    return data.project;
  } catch (err) {
    toast(err.message, 'error');
    return null;
  }
}

export async function openProject(projectId) {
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

export async function persistCurrentProject(patch) {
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

