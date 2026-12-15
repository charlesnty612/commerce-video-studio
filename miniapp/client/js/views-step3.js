import { render, state } from './state.js';
import { apiFetch, openProject, persistCurrentProject, startNewProject, uploadFile } from './api.js';
import {
  clipLabelOf,
  clipStatusOf,
  currentProductionMode,
  effectiveProject,
  esc,
  jobOf,
  labelOfMode,
  sceneOf,
  setActiveTab,
  toast,
  updateWorksBadge,
  upsertJob,
  upsertProject,
} from './helpers.js';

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
                <div style="font-weight:700;font-size:13px;">${esc(item.label || item.lang)} <span class="mini-chip">${esc(item.usedAgent ? 'AI 翻译' : '本地转译')}</span></div>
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
        <div class="field" style="margin:0;grid-column:1 / -1;">
          <label>GMV（元）</label>
          <input class="input" id="metricsGmv" type="number" min="0" step="0.01" value="${esc(m.gmv ?? '')}" placeholder="如 2999.5" />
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

function carouselCardsCardHtml(proj) {
  const cards = Array.isArray(proj.carouselCards) ? proj.carouselCards : [];
  return `
    <div class="card" id="carouselCardsPanel">
      <div class="card-title">
        <span>🖼️ 零积分生成小红书 3:4 图文轮播卡（v2.9）</span>
        <span class="mini-chip">${cards.length ? `已生成 ${cards.length} 张` : '零云端额度'}</span>
      </div>
      <div class="section-sub" style="margin-bottom:10px;">复用商品图、封面与卖点脚本，本地 FFmpeg 秒级输出 900×1200（3:4）小红书高转化图文种草卡，并自动打入投放 ZIP 包。</div>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:${cards.length ? '12px' : '0'};">
        <select class="select" id="carouselThemeSelect" style="max-width:160px;">
          ${[
            { id: 'warm', label: '暖橙种草' },
            { id: 'minimal', label: '极简白卡' },
            { id: 'dark', label: '暗夜高级' },
          ].map((opt) => `<option value="${opt.id}" ${(state.carouselTheme || 'warm') === opt.id ? 'selected' : ''}>${opt.label}</option>`).join('')}
        </select>
        <button class="btn btn-primary btn-sm" id="genCarouselCardsBtn" ${state.busyAction === 'carousel' ? 'disabled' : ''}>
          ${state.busyAction === 'carousel' ? '正在渲染 3:4 图文卡...' : '✨ 一键生成 4 张小红书图文卡'}
        </button>
      </div>
      ${cards.length ? `
        <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(120px,1fr));gap:10px;">
          ${cards.map((c) => `
            <div style="border:1px solid rgba(0,0,0,0.08);border-radius:10px;overflow:hidden;background:#fafafa;">
              ${c.media?.url ? `<img src="${esc(c.media.url)}" alt="" style="width:100%;aspect-ratio:3/4;object-fit:cover;display:block;" />` : ''}
              <div style="padding:6px 8px;display:flex;justify-content:space-between;align-items:center;gap:4px;">
                <span style="font-size:11px;font-weight:700;">卡 0${esc(c.index)}</span>
                ${c.media?.url ? `<a class="mini-chip" href="${esc(c.media.url)}?download=${encodeURIComponent((proj.productName || '图文卡') + '_0' + c.index + '.jpg')}" download style="text-decoration:none;font-size:11px;">⬇️</a>` : ''}
              </div>
            </div>
          `).join('')}
        </div>
      ` : ''}
    </div>
  `;
}

function platformCopyCardHtml(proj) {
  const pack = state.platformCopyCache?.[proj.id] || null;
  const activePlat = state.platformCopyTab || 'douyin';
  const tabs = [
    { id: 'douyin', label: '抖音' },
    { id: 'xiaohongshu', label: '小红书' },
    { id: 'channels', label: '视频号' },
    { id: 'tiktok', label: 'TikTok' },
  ];
  const activeItem = pack?.platforms?.[activePlat] || null;
  return `
    <div class="card" id="platformCopyPanel">
      <div class="card-title">
        <span>🌍 四平台差异化发布文案包（v2.9）</span>
        <button class="btn btn-sm" id="loadPlatformCopyBtn" ${state.busyAction === 'platform_copy' ? 'disabled' : ''}>
          ${state.busyAction === 'platform_copy' ? '生成中...' : (pack ? '🔄 刷新文案包' : '✨ 生成四平台文案包')}
        </button>
      </div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;">
        ${tabs.map((t) => `<button class="btn btn-sm ${activePlat === t.id ? 'btn-primary' : ''}" data-platform-copy-tab="${esc(t.id)}">${esc(t.label)}</button>`).join('')}
      </div>
      ${activeItem ? `
        <div class="field" style="margin-bottom:8px;">
          <label>${esc(activeItem.label)} 推荐标题</label>
          <input class="input" readonly value="${esc(activeItem.title || '')}" />
        </div>
        <div class="field" style="margin-bottom:8px;">
          <label>正文与转化引导</label>
          <textarea class="input" rows="5" readonly style="font-size:12px;">${esc(activeItem.fullText || '')}</textarea>
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
          <span class="section-sub" style="margin:0;font-size:11px;">💡 ${esc(activeItem.complianceHint || '')}</span>
          <button class="btn btn-sm btn-soft" id="copyActivePlatformBtn">📋 复制当前平台文案</button>
        </div>
      ` : `
        <div class="section-sub" style="margin:0;">点击「生成四平台文案包」即可按抖音、小红书、视频号、TikTok 各自平台语境输出差异化标题、正文、话题与挂车引导。</div>
      `}
    </div>
  `;
}

export function renderStep3(container, proj) {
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
        ${carouselCardsCardHtml(proj)}
        ${platformCopyCardHtml(proj)}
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
      state.platformCopyCache = { ...(state.platformCopyCache || {}) };
      delete state.platformCopyCache[proj.id];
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
    const gmvRaw = String(document.getElementById('metricsGmv')?.value ?? '').trim();
    const body = {
      impressions: Number(document.getElementById('metricsImpressions')?.value || 0),
      retention3s: Number(document.getElementById('metricsRetention3s')?.value || 0),
      ctr: Number(document.getElementById('metricsCtr')?.value || 0),
      orders: Number(document.getElementById('metricsOrders')?.value || 0),
      winningVariantTag: document.getElementById('metricsWinnerVariant')?.value || '',
    };
    if (gmvRaw !== '') {
      const gmvVal = Number(gmvRaw);
      if (Number.isFinite(gmvVal)) body.gmv = gmvVal;
    }
    state.busyAction = 'metrics';
    render();
    try {
      const data = await apiFetch(`/api/projects/${proj.id}/metrics`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (data?.project) upsertProject(data.project);
      state.analyticsSummary = null;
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
    const variantTag = document.getElementById('metricsWinnerVariant')?.value || proj.metrics?.winningVariantTag || '';
    state.busyAction = 'clone_winner';
    render();
    try {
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

  document.getElementById('carouselThemeSelect')?.addEventListener('change', (e) => {
    state.carouselTheme = e.target.value || 'warm';
  });

  document.getElementById('genCarouselCardsBtn')?.addEventListener('click', async () => {
    if (state.busyAction) return;
    const theme = document.getElementById('carouselThemeSelect')?.value || state.carouselTheme || 'warm';
    state.carouselTheme = theme;
    state.busyAction = 'carousel';
    render();
    try {
      const data = await apiFetch(`/api/projects/${proj.id}/carousel-cards`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ count: 4, theme }),
      });
      if (data?.project) upsertProject(data.project);
      toast(`已零积分生成 ${data?.carouselCards?.length || 4} 张小红书 3:4 图文卡！`);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      state.busyAction = '';
      render();
    }
  });

  document.getElementById('loadPlatformCopyBtn')?.addEventListener('click', async () => {
    if (state.busyAction) return;
    const reqProjId = proj.id;
    state.busyAction = 'platform_copy';
    render();
    try {
      const data = await apiFetch(`/api/projects/${reqProjId}/platform-copy`);
      if (data?.pack) {
        state.platformCopyCache = { ...(state.platformCopyCache || {}), [reqProjId]: data.pack };
      }
      toast('已生成四平台差异化发布文案包！');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      state.busyAction = '';
      render();
    }
  });

  container.querySelectorAll('[data-platform-copy-tab]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      state.platformCopyTab = btn.dataset.platformCopyTab || 'douyin';
      if (!state.platformCopyCache?.[proj.id] && !state.busyAction) {
        const reqProjId = proj.id;
        state.busyAction = 'platform_copy';
        render();
        try {
          const data = await apiFetch(`/api/projects/${reqProjId}/platform-copy`);
          if (data?.pack) {
            state.platformCopyCache = { ...(state.platformCopyCache || {}), [reqProjId]: data.pack };
          }
        } catch (err) {
          toast(err.message, 'error');
        } finally {
          state.busyAction = '';
        }
      }
      if (state.currentProject?.id === proj.id) render();
    });
  });

  async function copyToClipboard(text) {
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {}
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {}
    document.body.removeChild(ta);
    return ok;
  }

  document.getElementById('copyActivePlatformBtn')?.addEventListener('click', async () => {
    const pack = state.platformCopyCache?.[proj.id];
    const item = pack?.platforms?.[state.platformCopyTab || 'douyin'];
    if (!item?.fullText) return toast('请先生成多平台文案包', 'error');
    const copied = await copyToClipboard(item.fullText);
    if (copied) {
      toast(`已复制「${item.label}」平台发布文案！`);
    } else {
      toast('自动复制失败，请手动选中文本复制', 'error');
    }
  });

  document.getElementById('fallbackTokenBtn')?.addEventListener('click', () => triggerGenerate('token_plan'));
  document.getElementById('regenVideoNowBtn')?.addEventListener('click', () => triggerGenerate(proj.tier));
}

/* ------------------------------------------------------------------ */
/* 渲染调度与实时事件                                                   */
/* ------------------------------------------------------------------ */

