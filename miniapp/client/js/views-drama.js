import { render, state } from './state.js';
import { apiFetch, uploadFile } from './api.js';
import { esc, toast, upsertProject } from './helpers.js';

/**
 * v3.4 小白友好 3 步短剧带货工作台：
 * Step 1: 选爆款套路 + 填商品一句话卖点（10秒开局）
 * Step 2: 演员定妆换脸 + 微信气泡改台词（语速红绿灯 + 一键精简 + 折叠导演高级模式）
 * Step 3: 大白话 3 步进度 + 单段重拍 + 一键换 3 个开头测爆款
 */

function getDramaDraft() {
  if (!state.dramaStudio) {
    state.dramaStudio = {
      step: 1,
      selectedTemplateId: 'bestie_twist',
      productName: '',
      sellingPoint: '',
      priceHook: '今天直播间同款直降，左下角直接抢',
      seriesTitle: '',
      episodeNumber: 1,
      totalEpisodes: 3,
      productImages: [],
      activeActIndex: 0,
      projectId: '',
      busyLabel: '',
      lastRemixVariants: [],
    };
  }
  return state.dramaStudio;
}

function getActiveDramaProject() {
  const ds = getDramaDraft();
  if (!ds.projectId) return null;
  return (state.projects || []).find((p) => p.id === ds.projectId) || state.currentProject || null;
}

function renderStep1(container) {
  const ds = getDramaDraft();
  const templates = state.dramaTemplates || [];

  const tplHtml = templates.map((tpl) => {
    const selected = ds.selectedTemplateId === tpl.id;
    return `
      <div class="drama-tpl-card ${selected ? 'selected' : ''}" data-drama-tpl="${esc(tpl.id)}">
        <div class="drama-tpl-cover" style="background:${esc(tpl.coverGradient)}">
          <div>
            <span class="preset-tag">${esc(tpl.badge)}</span>
            <div style="margin-top:6px;font-size:12px;opacity:0.92;">${esc(tpl.totalDuration)}秒 · ${esc((tpl.segmentPlan || [8, 12, 10]).join('+'))}s 分段</div>
          </div>
          <div class="drama-tpl-emoji">${esc(tpl.coverEmoji || '🎬')}</div>
        </div>
        <div class="drama-tpl-body">
          <h4 class="drama-tpl-title">${esc(tpl.title)}</h4>
          <p class="drama-tpl-desc">${esc(tpl.tagline)}</p>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            ${(tpl.categories || []).slice(0, 3).map((c) => `<span class="mini-chip">${esc(c)}</span>`).join('')}
          </div>
        </div>
      </div>
    `;
  }).join('');

  container.innerHTML = `
    <div class="section-head">
      <h3 class="section-title">① 选一个爆款短剧套路</h3>
      <span class="section-sub">已默认配好 2 人演员、音色与 8s+12s+10s 黄金节奏，直接套用即可</span>
    </div>
    <div class="drama-tpl-grid">${tplHtml}</div>

    <div class="section-head" style="margin-top:8px;">
      <h3 class="section-title">② 填商品信息（越简单越好）</h3>
      <span class="section-sub">商品会在第 2 段以“剧情反转道具”自然入画，不硬广更易爆单</span>
    </div>
    <div class="drama-form-card">
      <div>
        <label class="field-label">商品名称 *</label>
        <input id="dramaProductName" class="input" placeholder="例如：小分子胶原素颜霜" value="${esc(ds.productName)}" />
      </div>
      <div>
        <label class="field-label">一句话核心卖点 *</label>
        <input id="dramaSellingPoint" class="input" placeholder="例如：一抹提亮不假白，早八出门省10分钟" value="${esc(ds.sellingPoint)}" />
      </div>
      <div>
        <label class="field-label">尾段挂车福利钩子</label>
        <input id="dramaPriceHook" class="input" placeholder="例如：今天拍一发二还送试用装" value="${esc(ds.priceHook)}" />
      </div>
      <div>
        <label class="field-label">剧名与集数角标（可选）</label>
        <div style="display:flex;gap:8px;">
          <input id="dramaSeriesTitle" class="input" style="flex:1;" placeholder="不填自动生成剧名" value="${esc(ds.seriesTitle)}" />
          <input id="dramaEpNum" class="input" type="number" min="1" max="99" style="width:76px;" value="${esc(ds.episodeNumber)}" title="当前第几集" />
        </div>
      </div>
      <div>
        <label class="field-label">上传商品实拍图（供 H3 锁品不形变）</label>
        <input id="dramaProductFile" type="file" accept="image/*" class="input" />
        ${ds.productImages.length ? `<div class="section-sub" style="margin-top:4px;">已上传 ${ds.productImages.length} 张商品参考图</div>` : ''}
      </div>
      <div style="display:flex;align-items:flex-end;">
        <button id="dramaCreateBtn" class="btn btn-primary btn-full" ${ds.busyLabel ? 'disabled' : ''}>
          ${ds.busyLabel ? esc(ds.busyLabel) : '✨ 一键生成 30 秒短剧剧本 →'}
        </button>
      </div>
    </div>
  `;

  container.querySelectorAll('[data-drama-tpl]').forEach((el) => {
    el.addEventListener('click', () => {
      ds.selectedTemplateId = el.dataset.dramaTpl;
      render();
    });
  });

  document.getElementById('dramaProductFile')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const media = await uploadFile(file, 'image');
      ds.productImages = [{ id: media.id, url: media.url, filename: media.filename }];
      toast('商品参考图已上传，将在第 2/3 段自动锁品入画', 'success');
      render();
    } catch (err) {
      toast(`上传失败：${err.message}`, 'error');
    }
  });

  document.getElementById('dramaCreateBtn')?.addEventListener('click', async () => {
    ds.productName = document.getElementById('dramaProductName')?.value?.trim() || '';
    ds.sellingPoint = document.getElementById('dramaSellingPoint')?.value?.trim() || '';
    ds.priceHook = document.getElementById('dramaPriceHook')?.value?.trim() || '';
    ds.seriesTitle = document.getElementById('dramaSeriesTitle')?.value?.trim() || '';
    ds.episodeNumber = Number(document.getElementById('dramaEpNum')?.value || 1);
    if (!ds.productName) {
      toast('请先填写商品名称', 'error');
      return;
    }
    ds.busyLabel = '正在生成短剧剧本...';
    render();
    try {
      const res = await apiFetch('/api/drama/projects', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          templateId: ds.selectedTemplateId,
          productName: ds.productName,
          sellingPoint: ds.sellingPoint,
          priceHook: ds.priceHook,
          seriesTitle: ds.seriesTitle,
          episodeNumber: ds.episodeNumber,
          totalEpisodes: ds.totalEpisodes,
          productImages: ds.productImages,
        }),
      });
      upsertProject(res.project);
      ds.projectId = res.project.id;
      ds.activeActIndex = 0;
      ds.step = 2;
      toast('30 秒短剧剧本已生成，可以直接改台词或点「换张脸」', 'success');
    } catch (err) {
      toast(`创建失败：${err.message}`, 'error');
    } finally {
      ds.busyLabel = '';
      render();
    }
  });
}

function renderStep2(container, proj) {
  const ds = getDramaDraft();
  const cfg = proj.dramaConfig;
  const voices = state.dramaVoices || [];
  const activeIdx = Math.max(0, Math.min((cfg.segments?.length || 1) - 1, ds.activeActIndex || 0));
  const activeSeg = cfg.segments[activeIdx];
  const castMap = new Map((cfg.cast || []).map((c) => [c.id, c]));

  const castHtml = (cfg.cast || []).map((c) => `
    <div class="drama-cast-card">
      <div class="drama-avatar-box">
        ${c.avatarUrl ? `<img src="${esc(c.avatarUrl)}" alt="${esc(c.name)}" />` : (c.role === 'protagonist' ? '👩' : '🧑')}
      </div>
      <div style="flex:1;min-width:0;">
        <div style="font-weight:800;font-size:14px;">${esc(c.name)}</div>
        <div class="section-sub" style="margin:2px 0 8px;">${esc(c.outfitAnchor || c.persona)}</div>
        <select class="input" style="font-size:12px;padding:5px 8px;margin-bottom:8px;" data-cast-voice="${esc(c.id)}">
          ${voices.map((v) => `<option value="${esc(v.id)}" ${v.id === c.voiceId ? 'selected' : ''}>🎙️ ${esc(v.label)}</option>`).join('')}
        </select>
        <button class="btn btn-sm" data-reroll-cast="${esc(c.id)}" ${ds.busyLabel ? 'disabled' : ''}>🎨 换张脸（定妆照）</button>
      </div>
    </div>
  `).join('');

  const actTabsHtml = (cfg.segments || []).map((seg, i) => {
    const p = seg.pacing || { status: 'green', label: '语速舒适' };
    return `
      <button class="drama-act-tab ${i === activeIdx ? 'active' : ''}" data-act-idx="${i}">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <span style="font-weight:800;font-size:13.5px;">第 ${i + 1} 段 · ${esc(seg.durationSec)}s</span>
          <span class="pacing-pill ${esc(p.status)}">${esc(p.label)}</span>
        </div>
        <div class="section-sub" style="margin-top:4px;">${esc(seg.title)} ${seg.productVisible ? '· 🛍️ 道具入画' : '· 🔥 纯冲突保完播'}</div>
      </button>
    `;
  }).join('');

  const bubblesHtml = (activeSeg?.dialogue || []).map((line, lIdx) => {
    const speaker = castMap.get(line.speakerId);
    const isRival = speaker?.role !== 'protagonist';
    const shortName = (speaker?.name || '角色').slice(0, 2);
    return `
      <div class="drama-bubble-row ${isRival ? 'rival' : 'lead'}">
        <div class="drama-bubble-avatar" title="${esc(speaker?.name || '')}">${esc(shortName)}</div>
        <div class="drama-bubble-body">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
            <span style="font-size:12px;font-weight:700;">${esc(speaker?.name || '角色')} ${line.type === 'os' ? '（内心OS）' : ''}</span>
            <span class="mini-chip">${esc(line.emotion || '自然')}</span>
          </div>
          <textarea data-dlg-idx="${lIdx}">${esc(line.text)}</textarea>
        </div>
      </div>
    `;
  }).join('');

  const rhythmOk = cfg.implantRhythm?.ok !== false;

  container.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
      <div>
        <h3 class="section-title" style="margin:0;">演员定妆与声音（全剧 3 段共享不换脸）</h3>
        <div class="section-sub">固定场景：${esc(cfg.scene?.name || '')} · ${rhythmOk ? '✅ 植入节奏健康（前段不硬广）' : esc((cfg.implantRhythm?.issues || []).join('；'))}</div>
      </div>
      <button id="dramaGenAllAnchorsBtn" class="btn btn-soft btn-sm" ${ds.busyLabel ? 'disabled' : ''}>
        ${ds.busyLabel ? esc(ds.busyLabel) : '✨ 一键生成定妆照与主场景'}
      </button>
    </div>

    <div class="drama-cast-strip">${castHtml}</div>

    <div class="section-head" style="margin-top:6px;">
      <h3 class="section-title">像聊微信一样改台词（点文字直接编辑）</h3>
      <div style="display:flex;gap:8px;">
        <button id="dramaTrimBtn" class="btn btn-sm">✂️ 超长一键精简</button>
        <button id="dramaSaveScriptBtn" class="btn btn-sm">💾 保存改动</button>
      </div>
    </div>

    <div class="drama-act-bar">${actTabsHtml}</div>
    <div class="drama-chat-list">${bubblesHtml}</div>

    <details class="drama-advanced-drawer">
      <summary>🎬 导演高级设置（小白可不点，默认已自动开启 H3 分段一致性）</summary>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px;margin-top:12px;">
        <div>
          <label class="field-label">当前段 H3 衔接策略</label>
          <select id="dramaAdvStrategy" class="input">
            <option value="opening_collection" ${activeSeg.transitionStrategy === 'opening_collection' ? 'selected' : ''}>首段多参考锚定（最多9图）</option>
            <option value="cut_collection" ${activeSeg.transitionStrategy === 'cut_collection' ? 'selected' : ''}>正反打多参考锚定（图+上段视频光影）</option>
            <option value="chain_last_frame" ${activeSeg.transitionStrategy === 'chain_last_frame' ? 'selected' : ''}>链式尾帧接力（FL2VA 首帧连贯）</option>
          </select>
        </div>
        <div>
          <label class="field-label">本段切点情绪音效</label>
          <select id="dramaAdvSfx" class="input">
            ${(state.dramaSfxPresets || []).map((s) => `<option value="${esc(s.id)}" ${s.id === activeSeg.sfxCue ? 'selected' : ''}>${esc(s.label)}</option>`).join('')}
          </select>
        </div>
        <div>
          <label class="field-label">J-Cut 对白跨段提前进声（秒）</label>
          <input id="dramaAdvJcut" class="input" type="number" step="0.1" min="0" max="0.8" value="${esc(cfg.jCutLeadSec ?? 0.3)}" />
        </div>
      </div>
    </details>

    <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;">
      <button id="dramaBackStep1Btn" class="btn">← 重新选套路</button>
      <button id="dramaGoStep3Btn" class="btn btn-primary">下一步：一键拍成片 →</button>
    </div>
  `;

  container.querySelectorAll('[data-act-idx]').forEach((el) => {
    el.addEventListener('click', () => {
      ds.activeActIndex = Number(el.dataset.actIdx);
      render();
    });
  });

  const collectAndSave = async (silent = false) => {
    const nextCfg = JSON.parse(JSON.stringify(cfg));
    container.querySelectorAll('[data-cast-voice]').forEach((sel) => {
      const member = nextCfg.cast.find((c) => c.id === sel.dataset.castVoice);
      if (member) member.voiceId = sel.value;
    });
    container.querySelectorAll('[data-dlg-idx]').forEach((ta) => {
      const idx = Number(ta.dataset.dlgIdx);
      if (nextCfg.segments[activeIdx]?.dialogue?.[idx]) {
        nextCfg.segments[activeIdx].dialogue[idx].text = ta.value.trim();
      }
    });
    const advStrat = document.getElementById('dramaAdvStrategy')?.value;
    const advSfx = document.getElementById('dramaAdvSfx')?.value;
    const advJcut = document.getElementById('dramaAdvJcut')?.value;
    if (advStrat) nextCfg.segments[activeIdx].transitionStrategy = advStrat;
    if (advSfx) nextCfg.segments[activeIdx].sfxCue = advSfx;
    if (advJcut !== undefined) nextCfg.jCutLeadSec = Number(advJcut);

    const res = await apiFetch(`/api/drama/projects/${proj.id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dramaConfig: nextCfg }),
    });
    upsertProject(res.project);
    if (!silent) toast('台词与设置已保存', 'success');
    return res.project;
  };

  document.getElementById('dramaSaveScriptBtn')?.addEventListener('click', async () => {
    try { await collectAndSave(false); render(); } catch (err) { toast(err.message, 'error'); }
  });

  document.getElementById('dramaTrimBtn')?.addEventListener('click', async () => {
    try {
      const updated = await collectAndSave(true);
      const seg = updated.dramaConfig.segments[activeIdx];
      const res = await apiFetch('/api/drama/dialogue/trim', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dialogue: seg.dialogue, durationSec: seg.durationSec }),
      });
      updated.dramaConfig.segments[activeIdx].dialogue = res.dialogue;
      await apiFetch(`/api/drama/projects/${proj.id}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dramaConfig: updated.dramaConfig }),
      }).then((r) => upsertProject(r.project));
      toast('已按 4.5 字/秒自动精简本段台词', 'success');
      render();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  document.getElementById('dramaGenAllAnchorsBtn')?.addEventListener('click', async () => {
    ds.busyLabel = '正在生成定妆照与主场景...';
    render();
    try {
      const res = await apiFetch(`/api/drama/projects/${proj.id}/anchors`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ target: 'all' }),
      });
      upsertProject(res.project);
      toast('演员定妆照与固定场景已锁定', 'success');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      ds.busyLabel = '';
      render();
    }
  });

  container.querySelectorAll('[data-reroll-cast]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const castId = btn.dataset.rerollCast;
      ds.busyLabel = '正在重绘角色定妆...';
      render();
      try {
        const res = await apiFetch(`/api/drama/projects/${proj.id}/anchors`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ target: 'cast', castId }),
        });
        upsertProject(res.project);
        toast('已为该角色更换新定妆照', 'success');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        ds.busyLabel = '';
        render();
      }
    });
  });

  document.getElementById('dramaBackStep1Btn')?.addEventListener('click', () => {
    ds.step = 1;
    render();
  });

  document.getElementById('dramaGoStep3Btn')?.addEventListener('click', async () => {
    try {
      await collectAndSave(true);
      ds.step = 3;
      render();
    } catch (err) {
      toast(err.message, 'error');
    }
  });
}

function renderStep3(container, proj) {
  const ds = getDramaDraft();
  const cfg = proj.dramaConfig;
  const doneCount = (cfg.segments || []).filter((s) => Boolean(s.videoMedia?.url)).length;
  const totalCount = (cfg.segments || []).length;

  const segCardsHtml = (cfg.segments || []).map((seg, i) => `
    <div class="drama-seg-card">
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <strong>第 ${i + 1} 段 · ${esc(seg.title)}（${esc(seg.durationSec)}s）</strong>
        <span class="mini-chip">${seg.videoMedia?.url ? '✅ 已成片' : '⏳ 待拍摄'}</span>
      </div>
      <div class="section-sub">${esc(seg.qcReport?.summary || (seg.transitionStrategy === 'chain_last_frame' ? '链式尾帧接力' : 'H3 多参考资产锚定'))}</div>
      ${seg.videoMedia?.url
        ? `<video controls playsinline src="${esc(seg.videoMedia.url)}"></video>`
        : `<div style="height:120px;border-radius:10px;background:var(--bg-soft,#f1f5f9);display:flex;align-items:center;justify-content:center;color:var(--muted,#64748b);font-size:13px;">点击下方「拍这一段」或「一键全自动拍成片」</div>`
      }
      <button class="btn btn-sm" data-reshoot-seg="${i}" ${ds.busyLabel ? 'disabled' : ''}>
        🔄 ${seg.videoMedia?.url ? '只重拍这一段' : '拍摄这一段'}
      </button>
    </div>
  `).join('');

  const remixHtml = (ds.lastRemixVariants || []).length
    ? `<div class="drama-form-card" style="grid-template-columns:1fr;">
        <strong>🔥 已裂变 3 条不同开头版本（后两段素材已直接复用，省 60%+ 额度）：</strong>
        <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:8px;">
          ${ds.lastRemixVariants.map((v) => `<span class="mini-chip">${esc(v.label)} · 复用 ${esc(v.reusedSegments)} 段</span>`).join('')}
        </div>
      </div>`
    : '';

  container.innerHTML = `
    <div class="drama-form-card" style="grid-template-columns:1fr;">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;">
        <div>
          <h3 class="section-title" style="margin:0;">① 演员定妆搭景 → ② 分段拍摄（${doneCount}/${totalCount}） → ③ 自动配音加字幕</h3>
          <div class="section-sub" style="margin-top:4px;">${esc(proj.stageLabel || '系统自动处理 H3 尾帧接力、多参考防换脸与 J-Cut 混音')}</div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button id="dramaProduceAllBtn" class="btn btn-primary" ${ds.busyLabel ? 'disabled' : ''}>
            ${ds.busyLabel ? esc(ds.busyLabel) : '🚀 一键全自动拍成片'}
          </button>
          <button id="dramaRemixHooksBtn" class="btn btn-soft" ${ds.busyLabel ? 'disabled' : ''}>
            🔥 一键换 3 个开头测爆款
          </button>
        </div>
      </div>
      ${proj.outputVideo?.url ? `<video controls playsinline style="width:100%;max-height:380px;border-radius:12px;background:#0f172a;margin-top:12px;" src="${esc(proj.outputVideo.url)}"></video>` : ''}
    </div>

    ${remixHtml}
    <div class="drama-seg-grid">${segCardsHtml}</div>

    <div style="display:flex;justify-content:space-between;">
      <button id="dramaBackStep2Btn" class="btn">← 返回改台词/演员</button>
    </div>
  `;

  document.getElementById('dramaProduceAllBtn')?.addEventListener('click', async () => {
    ds.busyLabel = '正在全自动拍片并合成...';
    render();
    try {
      const res = await apiFetch(`/api/drama/projects/${proj.id}/produce`, { method: 'POST' });
      upsertProject(res.project);
      toast('30 秒带货短剧已合成完成！', 'success');
    } catch (err) {
      toast(`生成提示：${err.message}`, 'error');
    } finally {
      ds.busyLabel = '';
      render();
    }
  });

  container.querySelectorAll('[data-reshoot-seg]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.dataset.reshootSeg);
      ds.busyLabel = `正在拍摄第 ${idx + 1} 段...`;
      render();
      try {
        const res = await apiFetch(`/api/drama/projects/${proj.id}/segments/${idx}/generate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ force: true }),
        });
        upsertProject(res.project);
        toast(`第 ${idx + 1} 段已更新（${res.routing?.summary || 'H3 一致性路由'}）`, 'success');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        ds.busyLabel = '';
        render();
      }
    });
  });

  document.getElementById('dramaRemixHooksBtn')?.addEventListener('click', async () => {
    ds.busyLabel = '正在裂变 3 个爆款开头...';
    render();
    try {
      const res = await apiFetch(`/api/drama/projects/${proj.id}/remix-hooks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      ds.lastRemixVariants = res.variants || [];
      (res.variants || []).forEach((v) => v.project && upsertProject(v.project));
      toast('已裂变 3 条不同开头版本并保存到「我的作品」', 'success');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      ds.busyLabel = '';
      render();
    }
  });

  document.getElementById('dramaBackStep2Btn')?.addEventListener('click', () => {
    ds.step = 2;
    render();
  });
}

export function renderDramaStudio(root) {
  const ds = getDramaDraft();
  const proj = getActiveDramaProject();
  if ((ds.step === 2 || ds.step === 3) && !proj?.dramaConfig) {
    ds.step = 1;
  }

  root.innerHTML = `
    <div class="page-wrap drama-shell">
      <section class="drama-hero">
        <div>
          <div class="hero-badge">🎬 短剧带货专属工作台 · H3 分段防换脸</div>
          <h2 style="margin:6px 0 4px;font-size:20px;font-weight:800;">小白 3 步拍出 30 秒反转带货短剧</h2>
          <div class="section-sub">自动锁死多角色长相与场景光影，支持像聊微信一样改台词、哪段不满意只重拍哪段</div>
        </div>
        <div class="drama-steps">
          <button class="drama-step-pill ${ds.step === 1 ? 'active' : ds.step > 1 ? 'done' : ''}" data-drama-step="1">1 选套路填商品</button>
          <button class="drama-step-pill ${ds.step === 2 ? 'active' : ds.step > 2 ? 'done' : ''}" data-drama-step="2">2 改台词与演员</button>
          <button class="drama-step-pill ${ds.step === 3 ? 'active' : ''}" data-drama-step="3">3 一键拍成片</button>
        </div>
      </section>
      <div id="dramaStepBody"></div>
    </div>
  `;

  root.querySelectorAll('[data-drama-step]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = Number(btn.dataset.dramaStep);
      if (target > 1 && !getActiveDramaProject()?.dramaConfig) {
        toast('请先在第 1 步选套路并生成短剧剧本', 'error');
        return;
      }
      ds.step = target;
      render();
    });
  });

  const body = document.getElementById('dramaStepBody');
  if (ds.step === 1) renderStep1(body);
  else if (ds.step === 2) renderStep2(body, proj);
  else renderStep3(body, proj);
}
