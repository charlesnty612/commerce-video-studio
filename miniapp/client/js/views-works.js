import { render, state } from './state.js';
import { apiFetch, openProject, startNewProject } from './api.js';
import {
  currentProductionMode,
  esc,
  formatBytes,
  jobOf,
  labelOfMode,
  sceneOf,
  setActiveTab,
  toast,
  updateWorksBadge,
  upsertProject,
} from './helpers.js';

export function renderWorks(root) {
  const modelAssets = (state.assets || []).filter((a) => a.type === 'model');
  const brandAssets = (state.assets || []).filter((a) => a.type === 'brand');

  root.innerHTML = `
    <div class="page-wrap">
      <div class="section-head" style="margin-top:0">
        <h2 class="section-title">📁 我的带货作品</h2>
        <div style="display:flex;gap:8px;">
          ${state.projects.length ? `<button class="btn btn-sm" id="quickBatchBtn" ${state.busyAction === 'batch' ? 'disabled' : ''}>⚡ 一键多场景矩阵裂变</button>` : ''}
          <button class="btn btn-primary btn-sm" id="newWorkBtn">+ 新建带货视频</button>
        </div>
      </div>

      <div class="card" style="margin-bottom:16px;" id="ipAssetsHubCard">
        <div class="card-title">
          <span>🧑‍🎤 我的数字人 IP 资产中心（v2.8）</span>
          <span class="mini-chip">共 ${modelAssets.length} 个 IP 档案</span>
        </div>
        ${modelAssets.length ? `
          <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:12px;">
            ${modelAssets.map((a) => {
              const pl = a.payload || {};
              const imgUrl = pl.avatarMedia?.url || pl.lockFrame?.url || '';
              const poseCount = pl.posePack ? Object.keys(pl.posePack).length : (imgUrl ? 1 : 0);
              const isEditing = state.editingIpAssetId === a.id;
              return `
                <div class="clip-row" style="flex-direction:column;align-items:stretch;gap:8px;padding:12px;border:1px solid rgba(0,0,0,0.08);border-radius:12px;">
                  <div style="display:flex;gap:10px;align-items:center;">
                    ${imgUrl
                      ? `<img src="${esc(imgUrl)}" alt="" style="width:48px;height:64px;object-fit:cover;border-radius:8px;border:1px solid rgba(0,0,0,0.1);flex-shrink:0;" />`
                      : `<div style="width:48px;height:64px;border-radius:8px;background:rgba(255,90,54,0.12);display:flex;align-items:center;justify-content:center;font-size:20px;flex-shrink:0;">🧑‍🎤</div>`}
                    <div style="min-width:0;flex:1;">
                      <div class="clip-name">${esc(a.name || pl.name || '未命名数字人 IP')}</div>
                      <div class="clip-sub">
                        ${esc(pl.styleLabel || pl.style || '网感定妆')} · 📸 ${poseCount} 机位
                        ${pl.voiceSampleMedia ? ' · 🎙️ 原声样本' : ''}
                      </div>
                      ${(pl.catchphrases || []).length ? `<div class="clip-sub" style="margin-top:2px;">口头禅：${esc((pl.catchphrases || []).join(' / '))}</div>` : ''}
                    </div>
                  </div>
                  ${isEditing ? `
                    <div style="display:flex;flex-direction:column;gap:6px;padding-top:6px;border-top:1px dashed rgba(0,0,0,0.1);">
                      <input class="input" id="editIpNameInput" placeholder="IP 名称" value="${esc(a.name || pl.name || '')}" />
                      <input class="input" id="editIpPersonaInput" placeholder="人设口吻" value="${esc(pl.personaNotes || '')}" />
                      <input class="input" id="editIpCatchInput" placeholder="口头禅（逗号分隔）" value="${esc((pl.catchphrases || []).join('，'))}" />
                      <div style="display:flex;gap:6px;">
                        <button class="btn btn-primary btn-sm" data-save-ip-asset="${esc(a.id)}" ${state.busyAction === 'ip_asset_save' ? 'disabled' : ''}>保存修改</button>
                        <button class="btn btn-sm" data-cancel-ip-edit="${esc(a.id)}">取消</button>
                      </div>
                    </div>
                  ` : `
                    <div style="display:flex;gap:6px;flex-wrap:wrap;">
                      <button class="btn btn-primary btn-sm" data-launch-ip-asset="${esc(a.id)}" ${state.busyAction === 'ip_launch' ? 'disabled' : ''}>🎬 一键用此 IP 拍口播</button>
                      <button class="btn btn-sm" data-edit-ip-asset="${esc(a.id)}">✏️ 编辑档案</button>
                      <button class="btn btn-sm" data-del-ip-asset="${esc(a.id)}">删</button>
                    </div>
                  `}
                </div>
              `;
            }).join('')}
          </div>
        ` : `
          <div class="section-sub" style="margin:0;">还没有保存数字人 IP 档案。新建任意带货项目 → 第 1 步展开「创建/管理我的数字人 IP」，上传 1-3 张本人照片即可生成并归档。</div>
        `}
      </div>

      <div class="card" style="margin-bottom:16px;" id="analyticsPanelCard">
        <div class="card-title">
          <span>📊 爆款复盘排行榜与转化洞察（v2.9）</span>
          <button class="btn btn-sm" id="refreshAnalyticsBtn" ${state.busyAction === 'analytics' ? 'disabled' : ''}>
            ${state.busyAction === 'analytics' ? '分析中...' : '🔄 刷新复盘看板'}
          </button>
        </div>
        ${state.analyticsSummary ? `
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px;margin-bottom:10px;">
            <div class="clip-row" style="flex-direction:column;align-items:flex-start;padding:8px 10px;">
              <div class="clip-sub">已回填 / 总作品</div>
              <div class="clip-name">${esc(state.analyticsSummary.trackedCount)} / ${esc(state.analyticsSummary.totalProjects)}</div>
            </div>
            <div class="clip-row" style="flex-direction:column;align-items:flex-start;padding:8px 10px;">
              <div class="clip-sub">平均 3 秒留存</div>
              <div class="clip-name">${esc(state.analyticsSummary.avgRetention3s)}%</div>
            </div>
            <div class="clip-row" style="flex-direction:column;align-items:flex-start;padding:8px 10px;">
              <div class="clip-sub">平均 CTR</div>
              <div class="clip-name">${esc(state.analyticsSummary.avgCtr)}%</div>
            </div>
            <div class="clip-row" style="flex-direction:column;align-items:flex-start;padding:8px 10px;">
              <div class="clip-sub">累计成交单量</div>
              <div class="clip-name">${esc(state.analyticsSummary.totalOrders)}</div>
            </div>
          </div>
          ${(state.analyticsSummary.leaderboard || []).length ? `
            <div style="display:flex;flex-direction:column;gap:6px;margin-bottom:10px;">
              ${state.analyticsSummary.leaderboard.slice(0, 5).map((item, i) => `
                <div class="clip-row" style="justify-content:space-between;align-items:center;gap:8px;">
                  <div style="min-width:0;flex:1;">
                    <div class="clip-name">#${i + 1} ${esc(item.title)} <span class="mini-chip">${esc(item.score)} 分</span></div>
                    <div class="clip-sub">${esc(item.sceneName)} · 3秒留存 ${esc(item.retention3s)}% · CTR ${esc(item.ctr)}% · 成交 ${esc(item.orders)}</div>
                  </div>
                  <button class="btn btn-sm" data-open-proj="${esc(item.projectId)}">查看</button>
                </div>
              `).join('')}
            </div>
          ` : ''}
          <div style="display:flex;flex-direction:column;gap:4px;">
            ${(state.analyticsSummary.insights || []).map((tip) => `<div class="section-sub" style="margin:0;font-size:12px;">💡 ${esc(tip)}</div>`).join('')}
          </div>
        ` : `
          <div class="section-sub" style="margin:0;">点击「刷新复盘看板」汇总全作品库的投流综合分排行榜、分场景转化表现与爆款复刻建议。</div>
        `}
      </div>

      <div class="card" style="margin-bottom:16px;" id="storagePanelCard">
        <div class="card-title">
          <span>🧹 本地媒体存储管理（v2.7）</span>
          <span class="mini-chip">${state.storageStats ? `${state.storageStats.totalFiles} 个文件 · ${formatBytes(state.storageStats.totalBytes)}` : '待检测'}</span>
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">
          <div class="section-sub" style="margin:0;">
            ${state.storageStats
              ? `受保护资产 ${state.storageStats.protectedFiles} 个（${formatBytes(state.storageStats.protectedBytes)}） · 可安全清理孤儿缓存 ${state.storageStats.orphanFiles} 个（${formatBytes(state.storageStats.orphanBytes)}）`
              : '统计本地素材与成片占用，一键清理未被任何项目或资产引用的孤儿媒体文件。'}
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button class="btn btn-sm" id="refreshStorageBtn" ${state.busyAction === 'storage_stats' ? 'disabled' : ''}>
              ${state.busyAction === 'storage_stats' ? '刷新中...' : '🔄 刷新占用'}
            </button>
            <button class="btn btn-sm" id="pruneStorageBtn" ${state.busyAction === 'storage_prune' ? 'disabled' : ''}>
              ${state.busyAction === 'storage_prune' ? '清理中...' : '🗑️ 一键清理孤儿媒体'}
            </button>
          </div>
        </div>
      </div>

      <div class="card" style="margin-bottom:16px;">
        <div class="card-title">
          <span>📋 CSV / 表格粘贴批量导入 SKU（v2.5 · 支持绑定 IP/品牌）</span>
          <span class="mini-chip">最多 12 款 / 批</span>
        </div>
        <div class="section-sub" style="margin-bottom:8px;">直接从 Excel / 飞书复制粘贴（表头：商品名,卖点,受众,价格），一键生成多 SKU 批量矩阵项目并自动绑定数字人 IP 与品牌视觉规范。</div>
        <textarea class="input" id="batchCsvInput" rows="3" style="width:100%;font-family:monospace;font-size:12px;" placeholder="商品名,卖点,受众,价格&#10;冰丝防晒衣,UPF50+、冰感透气,通勤女生,¥99&#10;燕麦蛋白奶昔,0蔗糖、高饱腹,健身减脂人群,¥69">${esc(state.batchCsvDraft || '')}</textarea>
        <div style="display:flex;gap:8px;align-items:center;margin-top:8px;flex-wrap:wrap;">
          <select class="select" id="batchCsvScene" style="max-width:170px;">
            ${(state.scenes || []).map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('')}
          </select>
          <select class="select" id="batchCsvIpAsset" style="max-width:190px;">
            <option value="">不自动绑定数字人 IP</option>
            ${modelAssets.map((a) => `<option value="${esc(a.id)}">🧑‍🎤 ${esc(a.name)}</option>`).join('')}
          </select>
          <select class="select" id="batchCsvBrandAsset" style="max-width:190px;">
            <option value="">不自动绑定品牌规范</option>
            ${brandAssets.map((a) => `<option value="${esc(a.id)}">🏷️ ${esc(a.name)}</option>`).join('')}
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
                    ${b.ipAvatarAssetId ? ' · 🧑‍🎤 已绑 IP' : ''}
                    ${b.brandAssetId ? ' · 🏷️ 已绑品牌' : ''}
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
  root.querySelectorAll('[data-edit-ip-asset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.editingIpAssetId = btn.dataset.editIpAsset;
      render();
    });
  });
  root.querySelectorAll('[data-cancel-ip-edit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.editingIpAssetId = '';
      render();
    });
  });
  root.querySelectorAll('[data-save-ip-asset]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const assetId = btn.dataset.saveIpAsset;
      if (!assetId || state.busyAction) return;
      const name = document.getElementById('editIpNameInput')?.value?.trim() || '';
      const personaNotes = document.getElementById('editIpPersonaInput')?.value?.trim() || '';
      const catchText = document.getElementById('editIpCatchInput')?.value || '';
      const catchphrases = catchText.split(/[、，,\n]+/).map((s) => s.trim()).filter(Boolean);
      state.busyAction = 'ip_asset_save';
      render();
      try {
        const res = await apiFetch(`/api/assets/${assetId}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name, personaNotes, catchphrases }),
        });
        if (res?.asset) {
          state.assets = (state.assets || []).map((x) => (x.id === assetId ? res.asset : x));
        }
        state.editingIpAssetId = '';
        toast('已更新数字人 IP 档案');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        state.busyAction = '';
        render();
      }
    });
  });
  root.querySelectorAll('[data-launch-ip-asset]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const assetId = btn.dataset.launchIpAsset;
      if (!assetId || state.busyAction) return;
      state.busyAction = 'ip_launch';
      render();
      try {
        const created = await startNewProject({ sceneId: 'talking_head', tier: 'flagship_h3' });
        if (created?.id) {
          const bound = await apiFetch(`/api/projects/${created.id}/bind-ip-avatar`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ assetId, applyAbRoll: true }),
          });
          if (bound?.project) {
            upsertProject(bound.project);
            state.currentProject = bound.project;
          }
          toast('已用该数字人 IP 发起口播带货项目！');
        }
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        state.busyAction = '';
        render();
      }
    });
  });
  root.querySelectorAll('[data-del-ip-asset]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const assetId = btn.dataset.delIpAsset;
      if (!assetId || state.busyAction) return;
      try {
        await apiFetch(`/api/assets/${assetId}`, { method: 'DELETE' });
        state.assets = (state.assets || []).filter((x) => x.id !== assetId);
        if (state.editingIpAssetId === assetId) state.editingIpAssetId = '';
        toast('已删除数字人 IP 档案');
        render();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });

  document.getElementById('batchCsvInput')?.addEventListener('input', (e) => {
    state.batchCsvDraft = e.target.value;
  });
  document.getElementById('importCsvBatchBtn')?.addEventListener('click', async () => {
    const csvText = document.getElementById('batchCsvInput')?.value || '';
    const sceneId = document.getElementById('batchCsvScene')?.value || '';
    const ipAvatarAssetId = document.getElementById('batchCsvIpAsset')?.value || '';
    const brandAssetId = document.getElementById('batchCsvBrandAsset')?.value || '';
    state.batchCsvDraft = csvText;
    if (!csvText.trim()) return toast('请先粘贴 CSV 或表格内容', 'error');
    if (state.busyAction) return;
    state.busyAction = 'batch_csv';
    render();
    try {
      const data = await apiFetch('/api/batches/import-csv', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          csvText,
          sceneId,
          ipAvatarAssetId: ipAvatarAssetId || undefined,
          brandAssetId: brandAssetId || undefined,
          autoGenerate: false,
        }),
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
        const delId = btn.dataset.delProj;
        await apiFetch(`/api/projects/${delId}`, { method: 'DELETE' });
        state.projects = state.projects.filter((p) => p.id !== delId);
        state.analyticsSummary = null;
        if (state.platformCopyCache?.[delId]) {
          state.platformCopyCache = { ...state.platformCopyCache };
          delete state.platformCopyCache[delId];
        }
        updateWorksBadge();
        toast('已删除作品');
        render();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });

  document.getElementById('refreshAnalyticsBtn')?.addEventListener('click', async () => {
    if (state.busyAction) return;
    state.busyAction = 'analytics';
    render();
    try {
      const data = await apiFetch('/api/analytics/summary');
      state.analyticsSummary = data.summary || null;
      toast('爆款复盘看板已更新', 'success');
    } catch (err) {
      toast('读取复盘数据失败：' + err.message, 'error');
    } finally {
      state.busyAction = '';
      render();
    }
  });

  document.getElementById('refreshStorageBtn')?.addEventListener('click', async () => {
    if (state.busyAction) return;
    state.busyAction = 'storage_stats';
    render();
    try {
      const data = await apiFetch('/api/storage/stats');
      state.storageStats = data.stats || null;
      toast('本地存储统计已更新', 'success');
    } catch (err) {
      toast('读取存储统计失败：' + err.message, 'error');
    } finally {
      state.busyAction = '';
      render();
    }
  });

  document.getElementById('pruneStorageBtn')?.addEventListener('click', async () => {
    if (state.busyAction) return;
    state.busyAction = 'storage_prune';
    render();
    try {
      const data = await apiFetch('/api/storage/prune', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) });
      const statsRes = await apiFetch('/api/storage/stats').catch(() => null);
      if (statsRes?.stats) state.storageStats = statsRes.stats;
      toast(
        data.removedFiles > 0
          ? `已清理 ${data.removedFiles} 个孤儿文件，释放 ${formatBytes(data.freedBytes)}`
          : '当前没有可清理的孤儿媒体文件',
        'success',
      );
    } catch (err) {
      toast('清理失败：' + err.message, 'error');
    } finally {
      state.busyAction = '';
      render();
    }
  });
}
