import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * v3.2 额度账本与素材 ROI 成本核算模块。
 *
 * 追踪每个项目、批次、单镜重抽与本地渲染消耗的估算积分和耗时，
 * 并结合回填 GMV 自动计算单条素材制作成本、投产比（ROI）与档位升级建议。
 */

export const TIER_CREDIT_COST = Object.freeze({
  token_plan: 1,
  fast_h3_max: 2,
  fast_hd: 2,
  flagship_h3: 5,
  real_cut: 0,
  real_only: 0,
});

export const DEFAULT_CREDIT_PRICE_CNY = 1.5;

export function estimateEventCredits({ type = 'video_gen', tier = 'token_plan', shotCount = 1 } = {}) {
  if (type === 'local_render' || type === 'ab_variants' || type === 'localize' || type === 'carousel') {
    return 0;
  }
  if (type === 'lock_frame' || type === 'ip_avatar') {
    return 0.5;
  }
  const perUnit = TIER_CREDIT_COST[tier] ?? 1;
  return Number((perUnit * Math.max(1, Number(shotCount) || 1)).toFixed(2));
}

async function atomicWriteJson(filePath, data) {
  const tmp = `${filePath}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await rename(tmp, filePath);
}

export function createLedger(dataDir, { creditPriceCny = DEFAULT_CREDIT_PRICE_CNY } = {}) {
  const ledgerPath = join(dataDir, 'ledger.json');
  let writeLock = Promise.resolve();

  function serialized(fn) {
    const next = writeLock.then(fn, fn);
    writeLock = next.then(() => {}, () => {});
    return next;
  }

  async function listEntries(filter = {}) {
    let entries = [];
    try {
      const raw = await readFile(ledgerPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) entries = parsed;
    } catch {
      entries = [];
    }
    if (filter.projectId) {
      entries = entries.filter((e) => e.projectId === filter.projectId);
    }
    if (filter.batchId) {
      entries = entries.filter((e) => e.batchId === filter.batchId);
    }
    return entries;
  }

  async function record(input = {}) {
    return serialized(async () => {
      await mkdir(dataDir, { recursive: true });
      const entries = await listEntries();
      const type = String(input.type || 'video_gen').trim();
      const tier = String(input.tier || 'token_plan').trim();
      const estimatedCredits = input.estimatedCredits !== undefined && Number.isFinite(Number(input.estimatedCredits))
        ? Math.max(0, Number(input.estimatedCredits))
        : estimateEventCredits({ type, tier, shotCount: input.shotCount || 1 });
      const renderDurationMs = Math.max(0, Math.round(Number(input.renderDurationMs) || 0));
      const unitPrice = Number.isFinite(Number(input.creditPriceCny)) ? Number(input.creditPriceCny) : creditPriceCny;
      const estimatedCostCny = Number((estimatedCredits * unitPrice).toFixed(2));

      const entry = {
        id: `ldg_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`,
        projectId: String(input.projectId || '').trim() || null,
        batchId: String(input.batchId || '').trim() || null,
        type,
        tier,
        estimatedCredits,
        estimatedCostCny,
        renderDurationMs,
        note: String(input.note || '').trim().slice(0, 160),
        createdAt: new Date().toISOString(),
      };
      entries.unshift(entry);
      await atomicWriteJson(ledgerPath, entries.slice(0, 500));
      return entry;
    });
  }

  function computeProjectCost(project, entries = []) {
    const mine = entries.filter((e) => e.projectId === project.id);
    const totalCredits = Number(mine.reduce((a, b) => a + (Number(b.estimatedCredits) || 0), 0).toFixed(2));
    const totalCostCny = Number(mine.reduce((a, b) => a + (Number(b.estimatedCostCny) || 0), 0).toFixed(2));
    const totalRenderMs = mine.reduce((a, b) => a + (Number(b.renderDurationMs) || 0), 0);
    const gmv = Math.max(0, Number(project.metrics?.gmv) || 0);
    const orders = Math.max(0, Number(project.metrics?.orders) || 0);
    const roi = totalCostCny > 0 && gmv > 0 ? Number((gmv / totalCostCny).toFixed(2)) : (gmv > 0 ? 999 : null);

    let tierAdvice = '当前成本可控，可继续按现有档位稳定产片。';
    if (roi !== null && roi >= 10) {
      tierAdvice = `素材投产比高达 ${roi}x（GMV ¥${gmv}），强烈建议升级旗舰 H3 档位精制放量！`;
    } else if (orders >= 5 && project.tier !== 'flagship_h3') {
      tierAdvice = `已产生 ${orders} 笔成交，建议切换旗舰 H3 档位放大主力 SKU 转化。`;
    } else if (totalCredits >= 6 && orders === 0 && gmv === 0) {
      tierAdvice = '累计消耗积分偏高但尚无成交，建议先用零积分 A/B 测款换开头或切省预算测款版。';
    }

    return {
      projectId: project.id,
      title: project.title || project.productName || '未命名项目',
      tier: project.tier || 'token_plan',
      eventCount: mine.length,
      totalCredits,
      totalCostCny,
      totalRenderMs,
      gmv,
      orders,
      roi,
      tierAdvice,
    };
  }

  async function getSummary(projects = []) {
    const entries = await listEntries();
    const list = Array.isArray(projects) ? projects : [];
    const byProject = list.map((p) => computeProjectCost(p, entries));
    const totalCredits = Number(entries.reduce((a, b) => a + (Number(b.estimatedCredits) || 0), 0).toFixed(2));
    const totalCostCny = Number(entries.reduce((a, b) => a + (Number(b.estimatedCostCny) || 0), 0).toFixed(2));
    const totalRenderMs = entries.reduce((a, b) => a + (Number(b.renderDurationMs) || 0), 0);
    const totalGmv = Number(list.reduce((a, p) => a + Math.max(0, Number(p.metrics?.gmv) || 0), 0).toFixed(2));
    const overallRoi = totalCostCny > 0 && totalGmv > 0 ? Number((totalGmv / totalCostCny).toFixed(2)) : null;

    return {
      ok: true,
      creditPriceCny,
      eventCount: entries.length,
      totalCredits,
      totalCostCny,
      totalRenderMs,
      totalGmv,
      overallRoi,
      topRoiProjects: byProject
        .filter((x) => x.eventCount > 0 || x.gmv > 0 || x.orders > 0)
        .sort((a, b) => (b.roi ?? -1) - (a.roi ?? -1) || b.gmv - a.gmv)
        .slice(0, 10),
      recentEntries: entries.slice(0, 20),
    };
  }

  return {
    listEntries,
    record,
    computeProjectCost,
    getSummary,
  };
}
