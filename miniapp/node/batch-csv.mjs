import { readFile } from 'node:fs/promises';
import { buildSubtitleCues, generateSrtDocument } from './post-production.mjs';
import { buildPublishCopyText } from './zip-bundle.mjs';

const HEADER_ALIASES = {
  productName: ['productname', 'name', 'sku', 'title', '商品名', '商品名称', '产品名', '产品名称', '品名', '款名'],
  sellingPoints: ['sellingpoints', 'selling_points', 'points', 'highlights', '卖点', '核心卖点', '产品卖点'],
  targetAudience: ['targetaudience', 'target_audience', 'audience', '受众', '目标人群', '人群', '适用人群'],
  priceInfo: ['priceinfo', 'price', '价格', '到手价', '活动价', '售价'],
  sceneId: ['sceneid', 'scene', '场景', '场景id', '模板场景'],
};

function normalizeHeader(cell) {
  const key = String(cell ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '');
  for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
    if (aliases.some((a) => a.replace(/[\s_-]+/g, '') === key)) {
      return field;
    }
  }
  return null;
}

/** 轻量 RFC4180 CSV / TSV 全文解析器（支持带引号的多行单元格与字段内引号）。 */
function parseDelimitedRows(text, delimiter) {
  const rows = [];
  let row = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"' && cur.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cur.trim());
      cur = '';
    } else if (ch === '\n') {
      row.push(cur.trim());
      if (row.some((cell) => cell !== '')) rows.push(row);
      row = [];
      cur = '';
    } else {
      cur += ch;
    }
  }
  row.push(cur.trim());
  if (row.some((cell) => cell !== '')) rows.push(row);
  return rows;
}

/**
 * 解析 CSV 或 TSV（支持从 Excel / 飞书 / 钉钉表格直接粘贴）为批量 SKU 列表。
 * 最多保留 12 条 SKU（与批量矩阵上限一致）。
 */
export function parseSkuCsvText(rawText, { maxRows = 12 } = {}) {
  const text = String(rawText ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  if (!text) {
    return { skus: [], columns: [], warnings: ['输入内容为空'] };
  }

  // 自动嗅探分隔符：优先 Tab（表格粘贴），否则逗号
  const firstBreak = text.indexOf('\n');
  const firstSlice = firstBreak >= 0 ? text.slice(0, firstBreak) : text;
  const tabCount = (firstSlice.match(/\t/g) || []).length;
  const commaCount = (firstSlice.match(/,/g) || []).length;
  const delimiter = tabCount >= commaCount && tabCount > 0 ? '\t' : ',';

  const allRows = parseDelimitedRows(text, delimiter);
  if (!allRows.length) {
    return { skus: [], columns: [], warnings: ['未检测到有效数据行'] };
  }

  const firstCells = allRows[0];
  const mappedHeaders = firstCells.map(normalizeHeader);
  const hasHeader = mappedHeaders.some(Boolean);
  const hasProductHeader = hasHeader && mappedHeaders.includes('productName');

  const columns = hasHeader
    ? mappedHeaders
    : ['productName', 'sellingPoints', 'targetAudience', 'priceInfo', 'sceneId'];
  const dataRows = hasHeader ? allRows.slice(1) : allRows;

  const warnings = [];
  const skus = [];
  for (let idx = 0; idx < dataRows.length; idx += 1) {
    if (skus.length >= maxRows) {
      warnings.push(`单批次最多导入 ${maxRows} 条 SKU，已自动截断后续 ${dataRows.length - idx} 行`);
      break;
    }
    const cells = dataRows[idx];
    const row = {};
    for (let c = 0; c < cells.length; c += 1) {
      const field = columns[c];
      if (!field) continue;
      row[field] = cells[c];
    }
    const productName = String(
      hasProductHeader ? (row.productName || '') : (row.productName || cells[0] || ''),
    ).trim();
    if (!productName) continue;

    const sellingPoints = String(row.sellingPoints || '')
      .split(/[、；;|/\r\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const priceInfo = String(row.priceInfo || '').trim();
    if (priceInfo && !sellingPoints.some((s) => s.includes(priceInfo))) {
      sellingPoints.push(priceInfo);
    }

    skus.push({
      productName: productName.slice(0, 60),
      sellingPoints: sellingPoints.slice(0, 6),
      targetAudience: String(row.targetAudience || '').trim().slice(0, 40),
      priceInfo: priceInfo.slice(0, 24),
      sceneId: String(row.sceneId || '').trim(),
    });
  }

  return {
    skus,
    columns: columns.filter(Boolean),
    delimiter: delimiter === '\t' ? 'tsv' : 'csv',
    warnings,
  };
}

function sanitizePathSegment(name, fallback = 'item') {
  const cleaned = String(name ?? '')
    .replace(/[\\/:*?"<>|\r\n]+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/[. ]+$/g, '')
    .trim()
    .slice(0, 36)
    .replace(/[. ]+$/g, '');
  return cleaned || fallback;
}

/**
 * 组装整批矩阵任务的总 ZIP 条目（按 `01_<商品名>/` 目录组织成片、封面、字幕与发布文案）。
 */
export async function buildBatchZipEntries({ batch, store, mediaStore }) {
  const entries = [];
  const summaryItems = [];
  const copySections = [`=== 批量矩阵汇总：${batch.title || batch.id} ===\n`];
  const items = Array.isArray(batch.items) ? batch.items : [];
  let includedCount = 0;

  async function appendMedia(mediaId, zipPath) {
    if (!mediaId) return false;
    const meta = await mediaStore.getMeta(mediaId);
    if (!meta?.filePath) return false;
    try {
      const data = await readFile(meta.filePath);
      entries.push({ name: zipPath, data, compress: false });
      return true;
    } catch {
      return false;
    }
  }

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const prefix = `${String(i + 1).padStart(2, '0')}_${sanitizePathSegment(item.productName || item.label, `sku_${i + 1}`)}`;
    const project = item.projectId ? await store.getProject(item.projectId) : null;
    const files = [];

    if (project) {
      const vidId = project.outputVideo?.id || item.outputVideo?.id;
      if (await appendMedia(vidId, `${prefix}/成片.mp4`)) {
        files.push(`${prefix}/成片.mp4`);
        includedCount += 1;
      }
      if (await appendMedia(project.outputThumbnail?.id, `${prefix}/封面卡.jpg`)) {
        files.push(`${prefix}/封面卡.jpg`);
      }
      const cues = buildSubtitleCues(project, { totalDuration: Number(project.duration) || 8 });
      const srtText = generateSrtDocument(cues);
      if (srtText) {
        entries.push({ name: `${prefix}/subtitles.srt`, data: srtText, compress: true });
        files.push(`${prefix}/subtitles.srt`);
      }
      const copyText = buildPublishCopyText(project);
      entries.push({ name: `${prefix}/publish-copy.txt`, data: copyText, compress: true });
      files.push(`${prefix}/publish-copy.txt`);
      copySections.push(`\n--- [${i + 1}] ${project.productName || item.label} (${project.sceneId}) ---\n${copyText}\n`);
    }

    summaryItems.push({
      index: i + 1,
      itemId: item.itemId,
      label: item.label,
      productName: item.productName,
      sceneId: item.sceneId,
      projectId: item.projectId ?? null,
      status: item.status,
      qcStatus: item.qcStatus ?? project?.qcReport?.status ?? null,
      files,
      error: item.error ?? null,
    });
  }

  entries.push({
    name: 'batch-copy.txt',
    data: copySections.join('\n'),
    compress: true,
  });
  entries.push({
    name: 'batch-summary.json',
    data: JSON.stringify({
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      batchId: batch.id,
      title: batch.title,
      mode: batch.mode,
      status: batch.status,
      totalCount: items.length,
      includedVideoCount: includedCount,
      items: summaryItems,
    }, null, 2),
    compress: true,
  });

  const safeBatchName = sanitizePathSegment(batch.title || batch.id, 'commerce_batch');
  return {
    filename: `${safeBatchName}_整批交付包.zip`,
    entries,
    entryNames: entries.map((e) => e.name),
    includedCount,
  };
}
