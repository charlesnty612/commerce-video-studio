import { SCENE_SVGS, render, state } from './state.js';
import { apiFetch, openProject, startNewProject } from './api.js';
import { esc, presetSceneId, sceneOf, setActiveTab, toast } from './helpers.js';

export function renderHome(root) {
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

export function renderTemplates(root) {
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

