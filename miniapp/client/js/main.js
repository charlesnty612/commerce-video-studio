import { hostApi, registerRenderer, state } from './state.js';
import { apiFetch } from './api.js';
import {
  currentProductionMode,
  effectiveProject,
  esc,
  labelOfMode,
  renderEnvStatus,
  sceneOf,
  setActiveTab,
  toast,
  updateWorksBadge,
  upsertJob,
  upsertProject,
} from './helpers.js';
import { renderHome, renderTemplates } from './views-home.js';
import { renderDramaStudio } from './views-drama.js';
import { renderWorks } from './views-works.js';
import { renderStep1 } from './views-step1.js';
import { renderStep2, shouldBlockStepSwitch } from './views-step2.js';
import { renderStep3 } from './views-step3.js';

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
      const nextStep = Number(el.dataset.step);
      if (shouldBlockStepSwitch(state.step, nextStep, state.currentProject?.id)) return;
      state.step = nextStep;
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


function render() {
  const root = document.getElementById('mainContent');
  if (!root) return;
  if (state.tab === 'home') renderHome(root);
  else if (state.tab === 'drama') renderDramaStudio(root);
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

function isEditingWorksForm() {
  if (state.editingIpAssetId) return true;
  const active = document.activeElement;
  if (!active) return false;
  const tag = active.tagName;
  if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') return false;
  return Boolean(active.closest('#mainContent'));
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
    } else if (state.tab === 'works' && !isEditingWorksForm()) {
      render();
    }
  });
  es.addEventListener('batch.updated', (e) => {
    const payload = JSON.parse(e.data);
    if (payload?.batch?.id) {
      const idx = (state.batches || []).findIndex((b) => b.id === payload.batch.id);
      if (idx >= 0) state.batches[idx] = payload.batch;
      else state.batches.unshift(payload.batch);
      if (state.tab === 'works' && !isEditingWorksForm()) render();
    }
  });
  es.addEventListener('assets.updated', (e) => {
    const payload = JSON.parse(e.data);
    if (Array.isArray(payload.assets)) {
      state.assets = payload.assets;
      if (state.tab === 'workspace' && state.step === 1 && !isEditingWorkspaceForm()) {
        render();
      } else if (state.tab === 'works' && !isEditingWorksForm()) {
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
    const [boot, dramaMeta] = await Promise.all([
      apiFetch('/api/bootstrap'),
      apiFetch('/api/drama/templates').catch(() => ({ templates: [], voices: [], sfxPresets: [] })),
    ]);
    state.dramaTemplates = dramaMeta.templates || [];
    state.dramaVoices = dramaMeta.voices || [];
    state.dramaSfxPresets = dramaMeta.sfxPresets || [];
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

registerRenderer(render);
void init();
