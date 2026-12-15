import { evaluateProjectPacing } from '../creative-engine.mjs';

export const VIDEO_POLL_MS = 10_000;
/** 单个项目最多允许的分镜数，脚本编辑与多镜生成共用这一个上限。 */
export const MAX_PROJECT_SHOTS = 8;
/** 多镜模式一次最多提交的分镜数量；与项目分镜上限保持一致，避免出现「有分镜却没被提交」。 */
export const MAX_MULTI_SHOT_CLIPS = MAX_PROJECT_SHOTS;
/** 轮询查询遇到非厂商错误的连续重试上限，超过才判定失败，避免临时抖动毁掉任务。 */
export const MAX_TRANSIENT_QUERY_ATTEMPTS = 5;
/** 单个异步渲染任务的最长轮询时长（30 分钟），防止云端任务卡死导致永久轮询。 */
export const MAX_JOB_POLL_AGE_MS = 30 * 60 * 1000;
/** 多镜任务轮询的基础时长（60 分钟）；实际时长按每镜 15 分钟随分镜数放大，且不低于该值。 */
export const MAX_MULTI_SHOT_POLL_AGE_MS = 60 * 60 * 1000;
/** 多镜任务每增加 1 个分镜追加的轮询时长（15 分钟）。 */
export const MULTI_SHOT_POLL_AGE_PER_CLIP_MS = 15 * 60 * 1000;
/** 旧多镜任务缺少 shotCount 字段时，按历史最多 4 镜的口径计算轮询时长。 */
const LEGACY_MULTI_SHOT_CLIP_COUNT = 4;

export const PRODUCTION_MODES = new Set(['single', 'multi_shot']);

/** 计算任务的轮询超时阈值：多镜按实际提交片段数放大（每镜 15 分钟，至少 60 分钟），单镜固定 30 分钟。 */
export function getJobPollAgeLimitMs(job) {
  if (job?.mode !== 'multi_shot') return MAX_JOB_POLL_AGE_MS;
  const rawCount = Number(job?.shotCount);
  const clipCount = Number.isFinite(rawCount) && rawCount > 0 ? Math.ceil(rawCount) : LEGACY_MULTI_SHOT_CLIP_COUNT;
  return Math.max(MAX_MULTI_SHOT_POLL_AGE_MS, clipCount * MULTI_SHOT_POLL_AGE_PER_CLIP_MS);
}

export function isJobPollExpired(job, now = Date.now()) {
  const created = Date.parse(job?.createdAt || '');
  const resumed = Date.parse(job?.pollResumedAt || '');
  const baseline = Math.max(Number.isFinite(created) ? created : 0, Number.isFinite(resumed) ? resumed : 0);
  if (!baseline) return false;
  const limit = getJobPollAgeLimitMs(job);
  return now - baseline > limit;
}

/**
 * 成片完成后把渲染耗时回写到该次任务对应的账本条目。
 * 无 ledgerEntryId 或账本异常时仅记录日志并返回 null，不影响成片主流程。
 */
export async function patchJobRenderDuration({ ledger, job, logger } = {}) {
  const entryId = job?.ledgerEntryId ? String(job.ledgerEntryId).trim() : '';
  if (!entryId || !ledger || typeof ledger.patchEntry !== 'function') return null;
  const created = Date.parse(job?.createdAt || '');
  if (!Number.isFinite(created)) return null;
  const renderDurationMs = Math.max(0, Date.now() - created);
  try {
    return await ledger.patchEntry(entryId, { renderDurationMs });
  } catch (err) {
    logger?.warn?.('ledger_patch_render_duration_failed', {
      jobId: job?.id ?? null,
      ledgerEntryId: entryId,
      message: err?.message,
    });
    return null;
  }
}

export function extractJsonObject(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const candidate = fenced ? fenced[1].trim() : raw;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

export function buildCombinedScriptText(project) {
  const parts = [];
  if (Array.isArray(project.sellingPoints)) {
    for (const pt of project.sellingPoints) {
      if (pt) parts.push(String(pt));
    }
  } else if (project.sellingPoints) {
    parts.push(String(project.sellingPoints));
  }
  const selectedHook = project.hooks?.[project.selectedHookIndex ?? 0] ?? '';
  if (selectedHook) parts.push(selectedHook);
  for (const shot of project.shots ?? []) {
    if (shot.voiceover) parts.push(shot.voiceover);
    if (shot.onScreenText) parts.push(shot.onScreenText);
  }
  if (project.publishCopy?.title) parts.push(project.publishCopy.title);
  if (project.publishCopy?.cta) parts.push(project.publishCopy.cta);
  return parts.join('\n');
}

export function describeMatrixText(value) {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value?.results) && value.results[0]) {
    return value.results[0].description ?? value.results[0].text ?? JSON.stringify(value.results[0]);
  }
  if (Array.isArray(value?.items) && value.items[0]) {
    return value.items[0].description ?? value.items[0].text ?? JSON.stringify(value.items[0]);
  }
  return value.description ?? value.text ?? value.summary ?? JSON.stringify(value);
}

/** 只接受引擎认识的两种生产模式，其余返回空串交给上层兜底。 */
export function normalizeProductionMode(value) {
  const mode = String(value ?? '').trim();
  return PRODUCTION_MODES.has(mode) ? mode : '';
}

/**
 * 把 scenes.json 里的 workflowOptions 条目归一化成项目持久化结构，
 * 同时保留 `id`，便于 creative-engine 依据玩法 id 命中对应剧情变体。
 */
export function normalizeWorkflowOption(option, fallbackLabel = '') {
  if (!option || typeof option !== 'object') return null;
  const optionId = String(option.id ?? option.optionId ?? '').trim();
  return {
    id: optionId,
    optionId: optionId || null,
    label: String(option.label ?? option.name ?? '').trim() || fallbackLabel,
    visualStyle: String(option.visualStyle ?? '').trim(),
    toneHint: String(option.toneHint ?? '').trim(),
    cameraStyle: String(option.cameraStyle ?? '').trim(),
    supportsFirstLast: Boolean(option.supportsFirstLast),
  };
}

/** 找不到指定玩法时回落到该场景的第一套玩法。 */
export function pickWorkflowOption(scene, optionId) {
  const options = Array.isArray(scene?.workflowOptions) ? scene.workflowOptions : [];
  const wanted = String(optionId ?? '').trim();
  const hit = wanted
    ? options.find((item) => String(item?.id ?? item?.optionId ?? '') === wanted)
    : null;
  return normalizeWorkflowOption(hit ?? options[0] ?? null, String(scene?.name ?? ''));
}

/** 统一分镜结构，保证 cameraHint / pacing / clip* 字段始终存在。 */
export function normalizeShot(shot, index) {
  const rawStart = Number(shot?.trimStart);
  const trimStart = Number.isFinite(rawStart) && rawStart > 0 ? Number(rawStart.toFixed(2)) : 0;
  const rawEnd = shot?.trimEnd === null || shot?.trimEnd === undefined || shot?.trimEnd === ''
    ? Number.NaN
    : Number(shot.trimEnd);
  const trimEnd = Number.isFinite(rawEnd) && rawEnd > trimStart ? Number(rawEnd.toFixed(2)) : null;
  const clipSource = shot?.clipSource === 'real' ? 'real' : (shot?.clipSource === 'ai' ? 'ai' : null);
  return {
    ...shot,
    id: String(shot?.id || `shot_${index + 1}`),
    order: index + 1,
    role: String(shot?.role || `第 ${index + 1} 镜`),
    seconds: Math.max(1, Number(shot?.seconds) || 3),
    trimStart,
    trimEnd,
    visualCn: String(shot?.visualCn || ''),
    cameraHint: String(shot?.cameraHint || ''),
    voiceover: String(shot?.voiceover || ''),
    onScreenText: String(shot?.onScreenText || ''),
    clipMedia: shot?.clipMedia ?? null,
    clipSource,
    clipStatus: shot?.clipStatus ?? 'idle',
    clipTaskId: shot?.clipTaskId ?? null,
    clipError: shot?.clipError ?? null,
  };
}

export function effectiveShotDuration(shot) {
  const start = Math.max(0, Number(shot?.trimStart) || 0);
  const end = Number(shot?.trimEnd);
  if (Number.isFinite(end) && end > start) {
    return Math.max(0.2, Number((end - start).toFixed(2)));
  }
  const base = Math.max(1, Number(shot?.seconds) || 3);
  if (start > 0) {
    return base > start ? Math.max(0.2, Number((base - start).toFixed(2))) : base;
  }
  return base;
}

export function buildVoiceoverText(shots) {
  return [...(Array.isArray(shots) ? shots : [])]
    .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0))
    .map((s) => String(s?.voiceover || '').trim())
    .filter(Boolean)
    .join('，');
}

/** 重算口播节奏并返回汇总，shots 与 pacing 一起使用，避免只更新一半。 */
export function applyPacing(shots) {
  const { shotsWithPacing, summary } = evaluateProjectPacing(shots);
  return { shots: shotsWithPacing, pacing: summary };
}

/** 对齐厂商支持的时长档位，避免传 4 秒这类不被接受的取值。 */
export function shotSubmitDuration(seconds, tier) {
  const allowed = Array.isArray(tier?.durations) && tier.durations.length ? tier.durations : [5, 6, 8, 10];
  const target = Math.max(4, Math.min(15, Number(seconds) || 5));
  let best = allowed[0];
  let bestDiff = Number.POSITIVE_INFINITY;
  for (const value of allowed) {
    const diff = Math.abs(Number(value) - target);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = Number(value);
    }
  }
  return best;
}
