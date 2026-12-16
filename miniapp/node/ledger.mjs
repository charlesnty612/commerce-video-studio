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
/** 账本最多保留的历史条目数；超出时丢弃最旧条目，并在 getSummary 里报告截断数量。 */
export const MAX_LEDGER_ENTRIES = 2000;

export function estimateEventCredits({ type = 'video_gen', tier = 'token_plan', shotCount = 1 } = {}) {
  // A/B 测款变体与本地重渲同理：仅复用已有素材做本地合成，不消耗视频生成积分。
  if (type === 'local_render' || type === 'ab_variants' || type === 'ab_variant' || type === 'localize' || type === 'carousel') {
    return 0;
  }
  if (type === 'lock_frame' || type === 'ip_avatar') {
    return 0.5;
  }
  const perUnit = TIER_CREDIT_COST[tier] ?? 1;
  return Number((perUnit * Math.max(1, Number(shotCount) || 1)).toFixed(2));
}

function invalidCreditPriceError() {
  return Object.assign(new Error('creditPriceCny 必须为非负有限数字'), {
    code: 'INVALID_ARGUMENTS',
    status: 400,
  });
}

/** 严格校验单价：仅接受非负有限数字（或可转为数字的非空字符串），否则抛 400 错误。 */
function parseCreditPrice(value) {
  const num = typeof value === 'number'
    ? value
    : (typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN);
  if (!Number.isFinite(num) || num < 0) throw invalidCreditPriceError();
  return num;
}

const RETRYABLE_FS_CODES = ['EPERM', 'EBUSY', 'EACCES'];

async function waitForFsRetry(err, attempt) {
  if (attempt >= 5 || !RETRYABLE_FS_CODES.includes(err?.code)) return false;
  await new Promise((resolve) => { setTimeout(resolve, 20 * (attempt + 1)); });
  return true;
}

async function readTextFile(filePath, readFileFn = readFile) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await readFileFn(filePath, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') return null;
      if (!(await waitForFsRetry(err, attempt))) throw err;
    }
  }
}

async function atomicWriteJson(filePath, data) {
  const tmp = `${filePath}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(tmp, filePath);
      return;
    } catch (err) {
      if (!(await waitForFsRetry(err, attempt))) throw err;
    }
  }
}

export function createLedger(dataDir, { creditPriceCny = DEFAULT_CREDIT_PRICE_CNY, readFileImpl = readFile } = {}) {
  const configuredPrice = parseCreditPrice(creditPriceCny);
  const ledgerPath = join(dataDir, 'ledger.json');
  let writeLock = Promise.resolve();

  function serialized(fn) {
    const next = writeLock.then(fn, fn);
    writeLock = next.then(() => {}, () => {});
    return next;
  }

  /** 兼容读取旧版数组格式与新版本对象格式（含截断计数）。 */
  async function readLedgerState() {
    const raw = await readTextFile(ledgerPath, readFileImpl);
    if (raw === null) return { entries: [], truncatedCount: 0 };

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      const orphanPath = join(dataDir, `ledger.orphan.${Date.now()}.json`);
      await rename(ledgerPath, orphanPath).catch(() => {});
      console.warn(`[ledger] 账本文件损坏，已归档至 ${orphanPath}: ${err?.message || err}`);
      return { entries: [], truncatedCount: 0 };
    }

    let rawEntries = [];
    let baseTruncated = 0;
    if (Array.isArray(parsed)) {
      rawEntries = parsed;
    } else if (parsed && Array.isArray(parsed.entries)) {
      rawEntries = parsed.entries;
      const truncated = Number(parsed.truncatedCount);
      baseTruncated = Number.isFinite(truncated) && truncated > 0 ? Math.floor(truncated) : 0;
    }
    const overflow = Math.max(0, rawEntries.length - MAX_LEDGER_ENTRIES);
    return {
      entries: overflow > 0 ? rawEntries.slice(0, MAX_LEDGER_ENTRIES) : rawEntries,
      truncatedCount: baseTruncated + overflow,
    };
  }

  /** 写入账本并保留最近 MAX_LEDGER_ENTRIES 条，累计被丢弃的历史条数。 */
  async function writeLedgerState({ entries = [], truncatedCount = 0 }) {
    await mkdir(dataDir, { recursive: true });
    const overflow = Math.max(0, entries.length - MAX_LEDGER_ENTRIES);
    const kept = overflow > 0 ? entries.slice(0, MAX_LEDGER_ENTRIES) : entries;
    const nextTruncated = Math.max(0, Number(truncatedCount) || 0) + overflow;
    await atomicWriteJson(ledgerPath, {
      version: 2,
      entries: kept,
      truncatedCount: nextTruncated,
    });
    return { entries: kept, truncatedCount: nextTruncated };
  }

  async function listEntries(filter = {}) {
    const { entries: allEntries } = await readLedgerState();
    let entries = allEntries;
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
      const state = await readLedgerState();
      const type = String(input.type || 'video_gen').trim();
      const tier = String(input.tier || 'token_plan').trim();
      const estimatedCredits = input.estimatedCredits !== undefined && Number.isFinite(Number(input.estimatedCredits))
        ? Math.max(0, Number(input.estimatedCredits))
        : estimateEventCredits({ type, tier, shotCount: input.shotCount || 1 });
      const renderDurationMs = Math.max(0, Math.round(Number(input.renderDurationMs) || 0));
      const unitPrice = input.creditPriceCny === undefined ? configuredPrice : parseCreditPrice(input.creditPriceCny);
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
      await writeLedgerState({
        entries: [entry, ...state.entries],
        truncatedCount: state.truncatedCount,
      });
      return entry;
    });
  }

  /** 只允许更新 renderDurationMs 与 note，其余字段一律忽略；返回更新后的条目或 null。 */
  async function patchEntry(id, patch = {}) {
    const targetId = String(id ?? '').trim();
    if (!targetId) return null;
    const changes = patch && typeof patch === 'object' ? patch : {};
    return serialized(async () => {
      const state = await readLedgerState();
      const idx = state.entries.findIndex((e) => e && e.id === targetId);
      if (idx < 0) return null;
      const next = { ...state.entries[idx] };
      let changed = false;
      if (Object.prototype.hasOwnProperty.call(changes, 'renderDurationMs')) {
        const ms = Number(changes.renderDurationMs);
        if (Number.isFinite(ms)) {
          next.renderDurationMs = Math.max(0, Math.round(ms));
          changed = true;
        }
      }
      if (Object.prototype.hasOwnProperty.call(changes, 'note')) {
        next.note = String(changes.note ?? '').trim().slice(0, 160);
        changed = true;
      }
      if (!changed) return next;
      const entries = state.entries.slice();
      entries[idx] = next;
      await writeLedgerState({ entries, truncatedCount: state.truncatedCount });
      return next;
    });
  }

  function computeProjectCost(project, entries = []) {
    const mine = entries.filter((e) => e.projectId === project.id);
    const totalCredits = Number(mine.reduce((a, b) => a + (Number(b.estimatedCredits) || 0), 0).toFixed(2));
    const totalCostCny = Number(mine.reduce((a, b) => a + (Number(b.estimatedCostCny) || 0), 0).toFixed(2));
    const totalRenderMs = mine.reduce((a, b) => a + (Number(b.renderDurationMs) || 0), 0);
    const gmv = Math.max(0, Number(project.metrics?.gmv) || 0);
    const orders = Math.max(0, Number(project.metrics?.orders) || 0);
    // 零成本且有 GMV 时 ROI 数学上无上限：返回 null 并用 roiInfinite 标记，避免哨兵值 999 混入展示与排序。
    const roi = totalCostCny > 0 && gmv > 0 ? Number((gmv / totalCostCny).toFixed(2)) : null;
    const roiInfinite = totalCostCny <= 0 && gmv > 0;

    let tierAdvice = '当前成本可控，可继续按现有档位稳定产片。';
    if (roiInfinite) {
      tierAdvice = `当前素材零成本产出已带来 GMV ¥${gmv}，投产比不可估量，建议复制爆款结构放量投放。`;
    } else if (roi !== null && roi >= 10) {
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
      roiInfinite,
      tierAdvice,
    };
  }

  async function getSummary(projects = []) {
    const state = await readLedgerState();
    const entries = state.entries;
    const list = Array.isArray(projects) ? projects : [];
    const byProject = list.map((p) => computeProjectCost(p, entries));
    const totalCredits = Number(entries.reduce((a, b) => a + (Number(b.estimatedCredits) || 0), 0).toFixed(2));
    const totalCostCny = Number(entries.reduce((a, b) => a + (Number(b.estimatedCostCny) || 0), 0).toFixed(2));
    const totalRenderMs = entries.reduce((a, b) => a + (Number(b.renderDurationMs) || 0), 0);
    const totalGmv = Number(list.reduce((a, p) => a + Math.max(0, Number(p.metrics?.gmv) || 0), 0).toFixed(2));
    const overallRoi = totalCostCny > 0 && totalGmv > 0 ? Number((totalGmv / totalCostCny).toFixed(2)) : null;
    const overallRoiInfinite = totalCostCny <= 0 && totalGmv > 0;

    return {
      ok: true,
      creditPriceCny: configuredPrice,
      eventCount: entries.length,
      truncatedCount: state.truncatedCount,
      totalCredits,
      totalCostCny,
      totalRenderMs,
      totalGmv,
      overallRoi,
      overallRoiInfinite,
      topRoiProjects: byProject
        .filter((x) => x.eventCount > 0 || x.gmv > 0 || x.orders > 0)
        .sort((a, b) => {
          const ra = a.roiInfinite ? Number.MAX_SAFE_INTEGER : (a.roi ?? -1);
          const rb = b.roiInfinite ? Number.MAX_SAFE_INTEGER : (b.roi ?? -1);
          return rb - ra || b.gmv - a.gmv;
        })
        .slice(0, 10),
      recentEntries: entries.slice(0, 20),
    };
  }

  return {
    listEntries,
    record,
    patchEntry,
    computeProjectCost,
    getSummary,
  };
}
