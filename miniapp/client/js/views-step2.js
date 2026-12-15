import { hostApi, render, state } from './state.js';
import { apiFetch, persistCurrentProject, uploadFile } from './api.js';
import {
  clipLabelOf,
  clipStatusOf,
  collectPendingPatch,
  currentProductionMode,
  currentWorkflowOptionId,
  effectiveProject,
  esc,
  estimatePacing,
  labelOfMode,
  normalizeShotSeconds,
  pacingBadgeHtml,
  pacingOf,
  rememberPref,
  rememberShotHints,
  resolveComplianceConfig,
  sceneOf,
  sumShotSeconds,
  toast,
  updateWorksBadge,
  upsertJob,
  upsertProject,
  workflowOptionsOf,
} from './helpers.js';

const step2PendingByProject = new Map();
let step2PendingTokenSeq = 0;
/** 记录最近一次渲染的 Step2 页面（项目 / 容器 / 渲染代次），用于识别 pending 期间 DOM 是否被重建。 */
const activeStep2 = { projectId: '', container: null, epoch: 0 };

/** 判定异步操作返回时用户是否仍停留在发起操作的项目 Step2 页。 */
function stillOn(projectId) {
  return state.step === 2 && state.currentProject?.id === projectId && state.tab === 'workspace';
}

/** 取指定项目当前在途的 Step2 操作（无则在途为 null）。 */
function pendingOf(projectId) {
  return step2PendingByProject.get(projectId) || null;
}

/** 是否有 Step2 异步操作在途；传入 projectId 时按该项目判断，无参调用兼容旧语义（任一项目在途）。 */
export function isStep2Pending(projectId) {
  if (projectId !== undefined && projectId !== null && projectId !== '') {
    return step2PendingByProject.has(projectId);
  }
  return step2PendingByProject.size > 0;
}

/** 顶部 stepper 点击守卫：同一步直接忽略；Step2 当前项目有在途操作时阻止切换并提示。返回 true 表示调用方不应继续切换。 */
export function shouldBlockStepSwitch(currentStep, nextStep, projectId) {
  if (!Number.isFinite(nextStep) || nextStep === currentStep) return true;
  if (currentStep === 2 && isStep2Pending(projectId)) {
    toast('当前操作进行中，请稍候再切换步骤');
    return true;
  }
  return false;
}

function setStep2Locked(container, locked) {
  if (!container) return;
  container.inert = locked;
  if (container.classList) {
    if (locked) container.classList.add('step2-locked');
    else container.classList.remove('step2-locked');
  }
  if (container.style) container.style.pointerEvents = locked ? 'none' : '';
}

/** 仅更新项目列表缓存，不改动当前打开的项目或步骤。 */
function upsertProjectCache(project) {
  if (!project) return;
  const idx = state.projects.findIndex((p) => p.id === project.id);
  if (idx >= 0) state.projects[idx] = project;
  else state.projects.unshift(project);
  updateWorksBadge();
}

/** persistCurrentProject 内部会通过 upsertProject 同步 currentProject，离开 workspace 后要还原。 */
function restoreCurrentIfLeft(projectId, prevCurrent, saved) {
  if (!saved) return;
  if (prevCurrent?.id === projectId && state.currentProject === saved && state.tab !== 'workspace') {
    state.currentProject = prevCurrent;
  }
}

/**
 * Step2 全部异步操作的统一包装器：全局写保护 + 容器 inert 锁定 +
 * await 完成后的 stillOn 校验与按需收口渲染（仅状态变更或 DOM 被重建时重渲染）。
 */
async function runStep2Action(container, projectId, action, fn, options = {}) {
  if (step2PendingByProject.has(projectId) || state.busyAction) return false;
  if (state.currentProject?.id !== projectId) return false;
  step2PendingTokenSeq += 1;
  const token = step2PendingTokenSeq;
  step2PendingByProject.set(projectId, { action, token });
  setStep2Locked(container, true);
  const startEpoch = activeStep2.epoch;
  const ctx = {
    changed: false,
    markChanged() {
      this.changed = true;
    },
  };
  let afterRender = null;
  try {
    afterRender = await fn(ctx);
  } catch (err) {
    if (typeof options.onError === 'function') options.onError(err);
    else toast(err?.message || String(err), 'error');
  } finally {
    if (step2PendingByProject.get(projectId)?.token === token) step2PendingByProject.delete(projectId);
    setStep2Locked(container, false);
    const stillHere = stillOn(projectId);
    const domRebuilt = activeStep2.epoch !== startEpoch;
    const leftStep2Intentionally = !stillHere && ctx.changed && state.currentProject?.id === projectId && state.tab === 'workspace';
    if (stillHere) {
      if (domRebuilt || ctx.changed) render();
      if (typeof afterRender === 'function') afterRender();
    } else if (leftStep2Intentionally) {
      render();
      if (typeof afterRender === 'function') afterRender();
    }
  }
  return true;
}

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
  const pending = pendingOf(proj.id);
  const pendingHere = Boolean(pending);
  const step2Busy = pendingHere || Boolean(state.busyAction);
  const firstBusy = pendingHere && pending.action === 'lock:first';
  const lastBusy = pendingHere && pending.action === 'lock:last';

  if (!dual) {
    return `
      <div class="card">
        <div class="card-title">
          <span>🎯 商品锁品定妆首帧（防变形）</span>
          <button class="btn btn-soft btn-sm" data-lock-slot="first"${step2Busy ? ' disabled' : ''}>
            ${firstBusy ? '出图中...' : '✨ 生成锁品首帧'}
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
          <button class="btn btn-soft btn-sm btn-full" data-lock-slot="first"${step2Busy ? ' disabled' : ''}>
            ${firstBusy ? '出图中...' : '✨ 生成首帧'}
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
          <button class="btn btn-soft btn-sm btn-full" data-lock-slot="last"${step2Busy ? ' disabled' : ''}>
            ${lastBusy ? '出图中...' : '✨ 生成尾帧(首尾帧联动)'}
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
  const pending = pendingOf(proj.id);
  const pendingHere = Boolean(pending);
  const step2Busy = pendingHere || Boolean(state.busyAction);
  const previewBusy = pendingHere && pending.action === 'tts_preview';
  const previewDisabled = pendingHere;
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
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:8px;">
        <div class="field" style="margin-bottom:0;">
          <label>平台防遮挡安全区（v3.2）</label>
          <select class="select" id="ppSafeZone">
            ${(state.postProductionOptions?.safeZonePresets || [
              { id: 'douyin', label: '抖音安全区' },
              { id: 'xiaohongshu', label: '小红书安全区' },
              { id: 'channels', label: '视频号安全区' },
              { id: 'default', label: '通用居中' },
            ]).map((z) => `<option value="${esc(z.id)}" ${(pp.safeZonePreset || 'douyin') === z.id ? 'selected' : ''}>${esc(z.label)}</option>`).join('')}
          </select>
        </div>
        <div class="field" style="margin-bottom:0;">
          <label>本地提示音效（v3.2）</label>
          <select class="select" id="ppSfxPreset">
            ${(state.postProductionOptions?.sfxPresets || [
              { id: 'none', label: '无音效' },
              { id: 'whoosh', label: '开场转场 Whoosh' },
              { id: 'ding', label: '价格弹出 Ding' },
              { id: 'countdown', label: '倒计时提示音' },
            ]).map((fx) => `<option value="${esc(fx.id)}" ${(pp.sfxPreset || 'none') === fx.id ? 'selected' : ''}>${esc(fx.label)}</option>`).join('')}
          </select>
        </div>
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
            <input type="file" id="ppCustomBgmInput" accept="audio/*" style="font-size:12px;"${step2Busy ? ' disabled' : ''} />
            <div class="section-sub">${pp.customBgmMedia ? `已选：${esc(pp.customBgmMedia.filename || pp.customBgmMedia.id)}` : '未上传（默认 AI 免版权 BGM）'}</div>
          </div>
          <div class="field" style="margin-bottom:0;">
            <label>品牌透明 PNG 水印</label>
            <input type="file" id="ppWatermarkInput" accept="image/png,image/webp" style="font-size:12px;"${step2Busy ? ' disabled' : ''} />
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
        ${proj?.outputVideo ? `<button class="btn btn-sm" id="extractCoverFrameBtn" type="button"${step2Busy ? ' disabled' : ''}>🖼️ 按指定秒数重抽封面</button>` : ''}
        <button class="btn btn-sm" id="previewVoiceBtn" type="button"${previewDisabled ? ' disabled' : ''}>
          ${previewBusy ? '正在合成试听...' : '🔊 试听当前口播音色'}
        </button>
        <audio id="voicePreviewAudio" controls style="display:none;height:30px;max-width:220px;"></audio>
      </div>
    </div>
  `;
}

export function renderStep2(container, proj) {
  const scene = sceneOf(proj.sceneId);
  const comp = proj.compliance ?? { passed: true, score: 100, hits: [] };
  const shots = proj.shots || [];
  const mode = currentProductionMode(proj, scene);
  const wfId = currentWorkflowOptionId(proj, scene);
  const pending = pendingOf(proj.id);
  const pendingHere = Boolean(pending);
  const step2Busy = pendingHere || Boolean(state.busyAction);
  const scriptBusy = pendingHere && pending.action === 'script';

  const pacingList = shots.map((s) => pacingOf(s));
  const totalSeconds = sumShotSeconds(shots.map((s) => s.seconds));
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
              ${comp.passed ? '未检测到广告法极限词、医疗功效红线或站外导流词' : comp.hits.map((h) => {
                const suggestion = String(h.suggestion ?? '').trim();
                return `「${esc(h.word)}」(${esc(h.category)}) → ${suggestion ? `建议改：${esc(suggestion)}` : '建议删除该词'}`;
              }).join('；')}
            </div>
          </div>
          ${!comp.passed ? `<button class="btn btn-primary btn-sm" id="fixComplianceBtn"${step2Busy ? ' disabled' : ''}>一键改安全</button>` : ''}
        </div>
        <div class="card" style="padding:10px 12px;margin-bottom:12px;">
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
            <input class="input" id="complianceAllowlistInput" style="flex:1;min-width:140px;font-size:12px;" placeholder="行业白名单（逗号分隔，豁免误报）" value="${esc((proj.complianceConfig?.allowlist || []).join('，'))}" />
            <input class="input" id="complianceBlocklistInput" style="flex:1;min-width:140px;font-size:12px;" placeholder="自定义黑名单（逗号分隔，额外拦截）" value="${esc((proj.complianceConfig?.blocklist || []).join('，'))}" />
            <button class="btn btn-sm" id="saveComplianceListsBtn"${step2Busy ? ' disabled' : ''}>保存词库</button>
          </div>
        </div>

        <div class="card">
          <div class="card-title">
            <span>🎲 选一个最抓人的「黄金 3 秒」开头</span>
            <button class="btn btn-sm" id="regenScriptBtn"${step2Busy ? ' disabled' : ''}>
              ${scriptBusy ? '重写中...' : '换一批灵感'}
            </button>
          </div>
          ${(proj.hooks || []).map((h, i) => `
            <div class="hook-card ${Number(proj.selectedHookIndex) === i ? 'active' : ''}" data-hook="${i}"${step2Busy ? ' aria-disabled="true" style="pointer-events:none;opacity:0.65;"' : ''}>
              <input type="radio" name="hookPick" ${Number(proj.selectedHookIndex) === i ? 'checked' : ''} />
              <span>${esc(h)}</span>
            </div>
          `).join('')}
        </div>

        <div class="card">
          <div class="card-title">
            <span>📝 分镜与口播台词（大白话可直接改）</span>
            <span class="mini-chip" id="shotsSummaryChip">合计 ${totalSeconds}s · ${totalChars} 字${overflowCount ? ` · ${overflowCount} 镜偏长` : ''}</span>
          </div>
          ${shots.map((s, idx) => {
            const pacing = pacingList[idx];
            return `
            <div class="shot-card" data-shot-idx="${idx}">
              <div class="shot-head">
                <span>第 ${idx + 1} 镜 · ${esc(s.role)}</span>
                <span class="shot-head-right" style="display:inline-flex;align-items:center;gap:6px;">
                  ${pacingBadgeHtml(pacing)}
                  <input type="number" class="input shot-seconds" min="1" step="0.1" value="${esc(s.seconds)}" style="width:58px;padding:2px 6px;font-size:12px;" title="本镜时长(秒)" />
                  <span style="font-size:12px;">秒</span>
                  ${shots.length > 1 ? `<button class="btn btn-sm" data-del-shot="${esc(s.id)}" style="padding:2px 6px;font-size:11px;"${step2Busy ? ' disabled' : ''}>删</button>` : ''}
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
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button class="btn btn-sm" id="saveShotsBtn"${step2Busy ? ' disabled' : ''}>保存当前文字与时长</button>
            ${shots.length < 8 ? `<button class="btn btn-sm" id="addShotBtn"${step2Busy ? ' disabled' : ''}>+ 新增分镜</button>` : ''}
          </div>
        </div>
      </div>

      <div>
        ${lockFrameCardHtml(proj, scene)}
        ${postProductionCardHtml(proj)}

        <div class="card">
          <div class="card-title"><span>💬 让右侧 AI 助手帮你精修</span></div>
          <p class="section-sub" style="margin-top:0;">不满意台词口吻？一键把当前方案发给右侧 MiniMax Code 助手，直接改写同步回工作台。</p>
          <button class="btn btn-full" id="askAgentBtn" style="margin-bottom:10px;"${step2Busy ? ' disabled' : ''}>发给右侧 AI 帮我润色台词</button>
          <button class="btn btn-primary btn-full" id="startVideoBtn"${step2Busy ? ' disabled' : ''}>
            ${mode === 'multi_shot' ? '🚀 确认方案，逐镜生成 15-20s 成片 →' : '🚀 确认方案，立即生成成片 →'}
          </button>
          <p class="section-sub" style="text-align:center;margin:10px 0 0;">
            当前模式：${esc(labelOfMode(mode))}${mode === 'multi_shot' ? '（生成后可单镜重抽再拼接）' : '（一条直出，最快看到效果）'}
          </p>
        </div>
      </div>
    </div>
  `;
  setStep2Locked(container, pendingHere);

  const secondsOfCard = (card, idx) => normalizeShotSeconds(card?.querySelector('.shot-seconds')?.value, shots[idx]?.seconds);

  const collectShots = () => {
    const cards = [...container.querySelectorAll('[data-shot-idx]')];
    return shots.map((s, idx) => {
      const card = cards[idx];
      if (!card) return s;
      return {
        ...s,
        seconds: secondsOfCard(card, idx),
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
      safeZonePreset: document.getElementById('ppSafeZone')?.value || curPp.safeZonePreset || 'douyin',
      sfxPreset: document.getElementById('ppSfxPreset')?.value || curPp.sfxPreset || 'none',
    };
  };

  const collectComplianceConfig = () => {
    const allowEl = document.getElementById('complianceAllowlistInput');
    const blockEl = document.getElementById('complianceBlocklistInput');
    return resolveComplianceConfig({
      allowlistText: allowEl ? allowEl.value : undefined,
      blocklistText: blockEl ? blockEl.value : undefined,
    }, proj);
  };

  const persistPendingEdits = async (extraPatch = {}) => {
    const nextShots = collectShots();
    rememberShotHints(proj.id, nextShots);
    const prevCurrent = state.currentProject;
    const saved = await persistCurrentProject(collectPendingPatch({
      shots: nextShots,
      postProduction: collectPostProduction(),
      complianceConfig: collectComplianceConfig(),
    }, extraPatch));
    restoreCurrentIfLeft(proj.id, prevCurrent, saved);
    return saved;
  };

  const persistPendingEditsOrAbort = async (actionLabel, extraPatch = {}) => {
    try {
      const saved = await persistPendingEdits(extraPatch);
      if (!saved) throw new Error('未返回项目数据');
      return saved;
    } catch (err) {
      toast(`保存当前修改失败，已中止${actionLabel}：${err.message}`, 'error');
      return null;
    }
  };

  const bindMediaUpload = (inputId, kind, mediaKey, successText) => {
    document.getElementById(inputId)?.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const projectId = proj.id;
      await runStep2Action(container, projectId, `upload:${mediaKey}`, async (ctx) => {
        const snapshot = {
          shots: collectShots(),
          postProduction: collectPostProduction(),
          complianceConfig: collectComplianceConfig(),
        };
        rememberShotHints(projectId, snapshot.shots);
        const uploaded = await uploadFile(file, kind, projectId);
        if (!stillOn(projectId)) return;
        if (!uploaded) throw new Error('上传失败，未返回媒体信息');
        const prevCurrent = state.currentProject;
        const saved = await persistCurrentProject(collectPendingPatch(snapshot, {
          postProduction: { ...snapshot.postProduction, [mediaKey]: uploaded },
        }));
        restoreCurrentIfLeft(projectId, prevCurrent, saved);
        if (!saved) throw new Error('未返回项目数据');
        if (!stillOn(projectId)) return;
        toast(successText);
        ctx.markChanged();
      });
    });
  };
  bindMediaUpload('ppCustomBgmInput', 'audio', 'customBgmMedia', '品牌自定义 BGM 已上传并绑定');
  bindMediaUpload('ppWatermarkInput', 'image', 'watermarkMedia', '品牌 PNG 水印已上传并绑定');

  document.getElementById('extractCoverFrameBtn')?.addEventListener('click', async () => {
    const projectId = proj.id;
    await runStep2Action(container, projectId, 'coverFrame', async (ctx) => {
      const tsVal = Number(document.getElementById('ppCoverTimestamp')?.value || 0.5);
      const data = await apiFetch(`/api/projects/${projectId}/cover-frame`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          timestampSec: Number.isFinite(tsVal) ? tsVal : 0.5,
          coverTitle: document.getElementById('ppCoverTitle')?.value || '',
          coverCardEnabled: Boolean(document.getElementById('ppCover')?.checked),
        }),
      });
      if (!stillOn(projectId)) {
        if (data?.project) upsertProjectCache(data.project);
        return;
      }
      if (data?.project) {
        upsertProject(data.project);
        ctx.markChanged();
      }
      toast(`已从第 ${data?.timestampSec ?? tsVal}s 重新抽取封面卡！`);
    });
  });

  document.getElementById('previewVoiceBtn')?.addEventListener('click', async () => {
    const projectId = proj.id;
    await runStep2Action(container, projectId, 'tts_preview', async () => {
      const sampleText = (collectShots()[0]?.voiceover || proj.productName || '欢迎试听当前带货配音效果').slice(0, 80);
      const voiceSpeed = Number(document.getElementById('ppVoiceSpeed')?.value || 1.0);
      const data = await apiFetch('/api/tts/preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          projectId,
          text: sampleText,
          voiceId: proj.voiceId,
          voiceEmotion: proj.voiceEmotion,
          emotion: proj.voiceEmotion,
          voiceSpeed,
        }),
      });
      if (!stillOn(projectId)) return null;
      toast('音色试听已生成');
      return () => {
        const audioEl = document.getElementById('voicePreviewAudio');
        if (audioEl && data?.audio?.url) {
          audioEl.src = data.audio.url;
          audioEl.style.display = 'inline-block';
          if (typeof audioEl.play === 'function') audioEl.play().catch(() => {});
        }
      };
    });
  });

  // 口播字数 / 镜头秒数改动时，节奏徽章与合计时长实时跟着变
  const refreshPacingPreview = () => {
    const cards = [...container.querySelectorAll('[data-shot-idx]')];
    const secondsList = [];
    let totalChars = 0;
    let overflowCount = 0;
    cards.forEach((card, idx) => {
      const saved = shots[idx] || {};
      const seconds = secondsOfCard(card, idx);
      const voiceover = card.querySelector('.shot-voice')?.value ?? saved.voiceover ?? '';
      const pacing = estimatePacing(voiceover, seconds);
      secondsList.push(seconds);
      totalChars += Number(pacing.charCount) || 0;
      if (pacing.status === 'overflow') overflowCount += 1;
      const badge = card.querySelector('[data-pacing]');
      if (badge) badge.outerHTML = pacingBadgeHtml(pacing);
    });
    const totalSeconds = sumShotSeconds(secondsList);
    const summaryChip = document.getElementById('shotsSummaryChip');
    if (summaryChip) {
      summaryChip.textContent = `合计 ${totalSeconds}s · ${totalChars} 字${overflowCount ? ` · ${overflowCount} 镜偏长` : ''}`;
    }
  };
  container.querySelectorAll('.shot-voice, .shot-seconds').forEach((el) => {
    el.addEventListener('input', refreshPacingPreview);
  });

  container.querySelectorAll('[data-hook]').forEach((el) => {
    el.addEventListener('click', async () => {
      const projectId = proj.id;
      await runStep2Action(container, projectId, 'selectHook', async (ctx) => {
        const idx = Number(el.dataset.hook);
        const nextShots = collectShots();
        if (nextShots[0] && proj.hooks?.[idx]) {
          nextShots[0].voiceover = proj.hooks[idx].replace(/^[^：]+：\s*"?|"?$/g, '');
        }
        rememberShotHints(projectId, nextShots);
        const saved = await persistPendingEditsOrAbort('选择开头', { selectedHookIndex: idx, shots: nextShots });
        if (!saved) return;
        if (!stillOn(projectId)) return;
        ctx.markChanged();
      });
    });
  });

  document.getElementById('saveShotsBtn')?.addEventListener('click', async () => {
    const projectId = proj.id;
    await runStep2Action(container, projectId, 'saveShots', async (ctx) => {
      try {
        const saved = await persistPendingEdits();
        if (!saved) throw new Error('未返回项目数据');
        if (!stillOn(projectId)) return;
        toast('分镜、运镜指引与后期包装配置已更新');
        ctx.markChanged();
      } catch (err) {
        throw new Error(`已保留本地修改，同步失败：${err.message}`);
      }
    });
  });

  document.getElementById('fixComplianceBtn')?.addEventListener('click', async () => {
    const projectId = proj.id;
    await runStep2Action(container, projectId, 'fixCompliance', async (ctx) => {
      const saved = await persistPendingEditsOrAbort('一键改安全');
      if (!saved) return;
      if (!stillOn(projectId)) return;
      const data = await apiFetch(`/api/projects/${projectId}/compliance-fix`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      if (!data?.project) return;
      if (!stillOn(projectId)) {
        upsertProjectCache(data.project);
        return;
      }
      upsertProject(data.project);
      toast('已自动替换全部风险词！');
      ctx.markChanged();
    });
  });

  document.getElementById('regenScriptBtn')?.addEventListener('click', async () => {
    const projectId = proj.id;
    await runStep2Action(container, projectId, 'script', async (ctx) => {
      const data = await apiFetch(`/api/projects/${projectId}/generate-script`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      if (!data?.project) return;
      if (!stillOn(projectId)) {
        upsertProjectCache(data.project);
        return;
      }
      upsertProject(data.project);
      toast('已换一组新灵感');
      ctx.markChanged();
    });
  });

  container.querySelectorAll('[data-lock-slot]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const slot = btn.dataset.lockSlot === 'last' ? 'last' : 'first';
      const projectId = proj.id;
      await runStep2Action(container, projectId, `lock:${slot}`, async (ctx) => {
        const saved = await persistPendingEditsOrAbort(slot === 'last' ? '生成尾帧' : '生成锁品首帧');
        if (!saved) return;
        if (!stillOn(projectId)) return;
        const data = await apiFetch(`/api/projects/${projectId}/lock-frame`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ slot }),
        });
        if (!stillOn(projectId)) {
          if (data?.project) upsertProjectCache(data.project);
          return;
        }
        if (data?.project) {
          upsertProject(data.project);
          if (slot === 'last' && data.project.endLockFrame) rememberPref(projectId, { endLockFrame: data.project.endLockFrame });
          if (slot === 'first' && data.project.lockFrame) rememberPref(projectId, { lockFrame: data.project.lockFrame });
          ctx.markChanged();
        }
        toast(slot === 'last' ? '尾帧对比图已生成！' : '锁品首帧已生成！');
      });
    });
  });

  document.getElementById('askAgentBtn')?.addEventListener('click', async () => {
    const projectId = proj.id;
    await runStep2Action(container, projectId, 'askAgent', async () => {
      const composer = hostApi?.host?.composer;
      const text = `请用带货快拍 MCP 工具查看项目 ${projectId}（商品名：${proj.productName || '未命名'}），帮我把黄金3秒和口播台词改得更像真人口吻、更有下单冲动，顺便检查违禁词并调用 commerce_update_script 写回工作台。`;
      if (!composer?.append) {
        await navigator.clipboard?.writeText(text).catch(() => {});
        if (!stillOn(projectId)) return;
        toast('当前为独立浏览器预览，已复制指令到剪贴板');
        return;
      }
      try {
        await composer.append(text);
      } catch (err) {
        throw new Error('填入失败：' + (err?.message || err?.code || '已取消'));
      }
      if (!stillOn(projectId)) return;
      toast('已填入右侧输入框，点击发送即可让 AI 帮你改稿');
    });
  });

  document.getElementById('startVideoBtn')?.addEventListener('click', async () => {
    const projectId = proj.id;
    await runStep2Action(container, projectId, 'startVideo', async (ctx) => {
      const saved = await persistPendingEditsOrAbort('开始生成');
      if (!saved) return;
      if (!stillOn(projectId)) return;
      const data = await apiFetch(`/api/projects/${projectId}/generate-video`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tier: proj.tier, productionMode: mode }),
      });
      if (!data?.job) return;
      upsertJob(data.job);
      if (!stillOn(projectId)) return;
      if (state.currentProject) state.currentProject.latestJobId = data.job.id;
      state.step = 3;
      ctx.markChanged();
    });
  });

  document.getElementById('addShotBtn')?.addEventListener('click', async () => {
    const projectId = proj.id;
    await runStep2Action(container, projectId, 'addShot', async (ctx) => {
      const saved = await persistPendingEditsOrAbort('新增分镜');
      if (!saved) return;
      if (!stillOn(projectId)) return;
      const data = await apiFetch(`/api/projects/${projectId}/shots`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ seconds: 4 }),
      });
      if (!data?.project) return;
      if (!stillOn(projectId)) {
        upsertProjectCache(data.project);
        return;
      }
      upsertProject(data.project);
      state.currentProject = data.project;
      toast('已新增分镜并重算总时长');
      ctx.markChanged();
    });
  });
  container.querySelectorAll('[data-del-shot]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const shotId = btn.dataset.delShot;
      if (!shotId) return;
      const projectId = proj.id;
      await runStep2Action(container, projectId, `delShot:${shotId}`, async (ctx) => {
        const saved = await persistPendingEditsOrAbort('删除分镜');
        if (!saved) return;
        if (!stillOn(projectId)) return;
        const data = await apiFetch(`/api/projects/${projectId}/shots/${shotId}`, { method: 'DELETE' });
        if (!data?.project) return;
        if (!stillOn(projectId)) {
          upsertProjectCache(data.project);
          return;
        }
        upsertProject(data.project);
        state.currentProject = data.project;
        toast('已删除分镜并重算总时长');
        ctx.markChanged();
      });
    });
  });
  document.getElementById('saveComplianceListsBtn')?.addEventListener('click', async () => {
    const projectId = proj.id;
    await runStep2Action(container, projectId, 'saveCompliance', async (ctx) => {
      const { allowlist, blocklist } = collectComplianceConfig();
      const updated = await persistPendingEditsOrAbort('保存词库', { complianceConfig: { allowlist, blocklist } });
      if (!updated) return;
      if (!stillOn(projectId)) return;
      state.currentProject = updated;
      toast('已保存自定义违禁词库并重新体检');
      ctx.markChanged();
    });
  });

  activeStep2.projectId = proj.id;
  activeStep2.container = container;
  activeStep2.epoch += 1;
}
