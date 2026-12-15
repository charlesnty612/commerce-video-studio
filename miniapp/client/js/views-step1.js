import { render, state } from './state.js';
import { apiFetch, persistCurrentProject, uploadFile } from './api.js';
import {
  currentProductionMode,
  currentWorkflowOptionId,
  effectiveProject,
  esc,
  prunePrefs,
  rememberPref,
  sceneOf,
  sellingPointsText,
  toast,
  upsertProject,
  workflowOptionsOf,
} from './helpers.js';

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

export function renderStep1(container, proj) {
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
            <textarea id="inpSellingPoints" class="textarea" placeholder="例如：果园现摘不打蜡，皮薄肉脆汁水足">${esc(sellingPointsText(proj.sellingPoints, '，'))}</textarea>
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
                  <div><strong>已绑定 IP：${esc(proj.ipAvatar.name || '我的数字人')}</strong>（${esc(proj.ipAvatar.styleLabel || '网感定妆')}${proj.ipAvatar.posePack && Object.keys(proj.ipAvatar.posePack).length >= 3 ? ' · 📸 3 机位防站桩包' : ''}）</div>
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
                  <label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;margin:0;cursor:pointer;">
                    <input type="checkbox" id="ipPosePackCheck" ${state.ipStudio.generatePosePack ? 'checked' : ''} />
                    <span>📸 3 机位定妆包</span>
                  </label>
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
  document.getElementById('ipPosePackCheck')?.addEventListener('change', (e) => { state.ipStudio.generatePosePack = e.target.checked; });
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
          generatePosePack: Boolean(state.ipStudio.generatePosePack),
          count: state.ipStudio.generatePosePack ? 3 : 2,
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
  container.querySelectorAll('[data-ip-cand]').forEach((img) => {
    img.addEventListener('click', async () => {
      const idx = Number(img.dataset.ipCand);
      const cand = state.ipStudio.candidates?.[idx];
      if (!cand || state.busyAction || idx === state.ipStudio.selectedIndex) return;
      const prevIdx = state.ipStudio.selectedIndex;
      state.ipStudio.selectedIndex = idx;
      state.busyAction = 'ip_bind';
      render();
      try {
        const other = state.ipStudio.candidates.find((_, i) => i !== idx) || null;
        const bound = await apiFetch(`/api/projects/${proj.id}/bind-ip-avatar`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ipAvatar: {
              ...(proj.ipAvatar || {}),
              name: state.ipStudio.name || proj.ipAvatar?.name || '我的数字人IP',
              styleId: cand.styleId || state.ipStudio.styleId,
              styleLabel: cand.styleLabel || proj.ipAvatar?.styleLabel || '',
              personaNotes: state.ipStudio.personaNotes || proj.ipAvatar?.personaNotes || '',
              avatarMedia: cand,
              secondaryPoseMedia: other,
              sourcePhotos: state.ipStudio.sourcePhotos.length ? state.ipStudio.sourcePhotos : (proj.ipAvatar?.sourcePhotos || []),
              voiceSampleMedia: state.ipStudio.voiceSample || proj.ipAvatar?.voiceSampleMedia || null,
            },
            applyAbRoll: true,
          }),
        });
        if (bound?.project) upsertProject(bound.project);
        toast(`已切换至候选形象 #${idx + 1} 并绑定到当前项目`);
      } catch (err) {
        state.ipStudio.selectedIndex = prevIdx;
        toast(err.message, 'error');
      } finally {
        state.busyAction = '';
        render();
      }
    });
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
      const warnings = Array.isArray(data?.warnings) ? data.warnings : [];
      upsertProject(data.project);
      state.step = 2;
      toast(`已完成爆款拆解并换品复刻！${warnings.length ? `（${warnings.join('；')}）` : ''}`);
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

