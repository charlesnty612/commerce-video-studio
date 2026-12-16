import {
  VOICEOVER_TARGET_CPS,
  CLAUSE_SPLIT_RE,
  TERMINAL_RE,
  toText,
  dedupe,
  speakableChars,
  fill,
  normalizeSceneId,
  SCENE_META,
  MULTI_SECONDS,
  GENERIC_HOOKS,
  FALLBACK_HOOKS,
  buildContext,
  cleanHook,
  evaluateShotPacing,
  evaluateProjectPacing,
  buildDeterministicProductDna,
} from './dna.mjs';
import { SCRIPT_VARIANTS } from './script-variants/index.mjs';

/* ------------------------------------------------------------------ */
/* 4. 场景与玩法差异化脚本                                             */
/* ------------------------------------------------------------------ */

/**
 * 每个场景下的玩法变体：人物关系、冲突点、镜头结构与话术全部不同，
 * 而不是同一套模板换几个名词。
 */

/** 把总时长按权重拆分到各镜，且保证每镜至少 1 秒、总和精确等于总时长。 */
function allocateSeconds(totalSeconds, weights) {
  const total = Math.max(3, Math.round(Number(totalSeconds) || 6));
  const safe = (Array.isArray(weights) && weights.length ? weights : [1, 1, 1])
    .map((weight) => (Number(weight) > 0 ? Number(weight) : 1));
  const weightSum = safe.reduce((acc, value) => acc + value, 0) || 1;
  const raw = safe.map((weight) => (weight / weightSum) * total);
  const seconds = raw.map((value) => Math.max(1, Math.round(value)));

  let diff = total - seconds.reduce((acc, value) => acc + value, 0);
  let guard = 0;
  while (diff !== 0 && guard < 60) {
    guard += 1;
    const order = raw
      .map((value, index) => ({ index, frac: value - Math.floor(value) }))
      .sort((a, b) => (diff > 0 ? b.frac - a.frac : a.frac - b.frac) || a.index - b.index);
    for (const { index } of order) {
      if (diff === 0) break;
      if (diff < 0 && seconds[index] <= 1) continue;
      seconds[index] += diff > 0 ? 1 : -1;
      diff += diff > 0 ? -1 : 1;
    }
  }
  return seconds;
}

function normalizeMultiSeconds(list) {
  const fallback = [5, 5, 5];
  const source = Array.isArray(list) && list.length === 3 ? list : fallback;
  const seconds = source.map((value) => Math.max(1, Math.round(Number(value) || 5)));
  const sum = seconds.reduce((acc, value) => acc + value, 0);
  if (sum !== 15) {
    const scaled = allocateSeconds(15, seconds);
    return scaled.length === 3 ? scaled : fallback;
  }
  return seconds;
}

/** 在分句边界压缩口播，超出预算时挑选最贴近预算、语义完整的一段话。 */
function compressToBudget(text, budget) {
  const clean = toText(text);
  if (!clean) return '';
  if (speakableChars(clean) <= budget) return clean;

  const clauses = clean.split(CLAUSE_SPLIT_RE).filter((clause) => toText(clause));
  if (clauses.length <= 1) {
    return Array.from(clean).slice(0, budget).join('').replace(/[，、；,;]+$/, '');
  }

  // 滑动窗口：允许丢掉铺垫句，保留信息量最大且不超预算的连续分句。
  let best = '';
  for (let start = 0; start < clauses.length; start += 1) {
    let acc = '';
    for (let end = start; end < clauses.length; end += 1) {
      const next = acc + clauses[end];
      if (speakableChars(next) > budget) break;
      acc = next;
    }
    if (speakableChars(acc) > speakableChars(best)) best = acc;
  }

  const result = best || Array.from(clean).slice(0, budget).join('');
  return result.replace(/[，、；,;]+$/, '');
}

function finalizeLine(text) {
  const clean = toText(text).replace(/[，、；,;\s]+$/, '');
  if (!clean) return '';
  return TERMINAL_RE.test(clean) ? clean : `${clean}。`;
}

/**
 * 把一句话塞进镜头的口播预算里：先按分句压缩，再用补充短句填到接近 preset * 4.2 字。
 * @param {string} text 原始台词
 * @param {number} seconds 镜头秒数
 * @param {string[]} [extras] 可用于补足的短句
 */
function fitVoiceover(text, seconds, extras = []) {
  const sec = Math.max(1, Number(seconds) || 1);
  const budget = Math.max(4, Math.round(sec * VOICEOVER_TARGET_CPS));
  let line = compressToBudget(text, budget);

  if (Array.isArray(extras) && extras.length && speakableChars(line) < budget * 0.7) {
    for (const extra of extras) {
      const head = line.replace(/[，、；,;。！？!?…\s]+$/, '');
      const candidate = `${head}。${toText(extra).replace(/^[，、；,;。]+/, '')}`;
      if (speakableChars(candidate) <= budget) line = candidate;
    }
  }
  return finalizeLine(line);
}

function pickVariant(variants, workflowOption, style, hookIndex) {
  const list = Array.isArray(variants) && variants.length ? variants : SCRIPT_VARIANTS.template;
  const hint = [
    workflowOption?.id,
    workflowOption?.label,
    workflowOption?.name,
    workflowOption?.variant,
    workflowOption?.variantId,
    style,
  ].filter(Boolean).map((item) => String(item)).join(' ');

  const byId = list.find((variant) => variant.id && hint.includes(variant.id));
  if (byId) return byId;
  const byKeyword = list.find((variant) => (variant.keywords || []).some((keyword) => hint.includes(keyword)));
  if (byKeyword) return byKeyword;

  const index = Math.abs(Math.trunc(Number(hookIndex) || 0)) % list.length;
  return list[index];
}

function buildHooks({ scene, sceneId, ctx, variant, hookIndex }) {
  const formulas = [
    ...(variant?.hook ? [variant.hook] : []),
    ...(Array.isArray(scene?.hookFormulas) ? scene.hookFormulas : []),
    ...(FALLBACK_HOOKS[sceneId] || []),
    ...GENERIC_HOOKS,
  ];

  const hooks = [];
  for (const formula of formulas) {
    const line = cleanHook(fill(formula, ctx));
    if (line && !hooks.includes(line)) hooks.push(line);
    if (hooks.length >= 3) break;
  }
  while (hooks.length < 3) {
    hooks.push(`第 ${hooks.length + 1} 个开头：${ctx.product}真的可以试试。`);
  }

  const shift = Math.abs(Math.trunc(Number(hookIndex) || 0)) % hooks.length;
  return hooks.slice(shift).concat(hooks.slice(0, shift));
}

/**
 * 生成场景 / 玩法差异化的分镜脚本，并按 4.2 字/秒自动控制每镜口播字数。
 * 传入 project.shots 时会沿用对应序号的 clip* 字段，避免重新生成脚本后丢失已生成的素材。
 * @param {{project?:object,scene?:object,productDna?:object|null,workflowOption?:object|null,productionMode?:'single'|'multi_shot',hookIndex?:number}} [input]
 * @returns {{hooks:string[],shots:Array<object>,publishCopy:{title:string,hashtags:string[],cta:string},pacing:{totalSeconds:number,totalChars:number,overflowCount:number,status:string}}}
 */
export function buildSceneWorkflowScript({
  project = {},
  scene = {},
  productDna = null,
  workflowOption = null,
  productionMode = 'single',
  hookIndex = 0,
} = {}) {
  const p = project && typeof project === 'object' ? project : {};
  const s = scene && typeof scene === 'object' ? scene : {};
  const sceneId = normalizeSceneId(s.id || p.sceneId || productDna?.recommendedSceneId);
  const meta = SCENE_META[sceneId];
  const dna = productDna && typeof productDna === 'object' ? productDna : buildDeterministicProductDna({
    productName: p.productName,
    filename: p.filename || p.productFilename || '',
    visionDescription: p.visionDescription || p.aiAnalysisNote || '',
    sellingPoints: p.sellingPoints,
    targetAudience: p.targetAudience,
    sceneId,
  });

  const ctx = buildContext({ project: p, dna, scene: s });
  const variants = SCRIPT_VARIANTS[sceneId] || SCRIPT_VARIANTS.template;
  const variant = pickVariant(variants, workflowOption, p.style, hookIndex);
  const beats = variant.beats;

  const mode = productionMode === 'multi_shot' ? 'multi_shot' : 'single';
  const totalSeconds = mode === 'multi_shot'
    ? 15
    : Math.max(3, Math.round(Number(p.duration) || Number(s.defaultDuration) || meta.defaultDuration || 6));

  const secondsList = mode === 'multi_shot'
    ? normalizeMultiSeconds(variant.multiSeconds || MULTI_SECONDS[sceneId])
    : allocateSeconds(totalSeconds, variant.weights || meta.weights);

  const existing = Array.isArray(p.shots) ? p.shots : [];
  const shots = beats.map((beat, index) => {
    const seconds = secondsList[index] ?? secondsList[secondsList.length - 1] ?? 3;
    const extras = (beat.extras || []).map((extra) => fill(extra, ctx));
    const voiceover = fitVoiceover(fill(beat.voice, ctx), seconds, extras);
    const previous = existing[index] || {};
    return {
      id: `shot_${index + 1}`,
      order: index + 1,
      role: fill(beat.role, ctx),
      seconds,
      visualCn: fill(beat.visual, ctx),
      cameraHint: fill(beat.camera, ctx),
      voiceover,
      onScreenText: fill(beat.onScreen, ctx),
      pacing: evaluateShotPacing(voiceover, seconds),
      clipMedia: previous.clipMedia ?? null,
      clipStatus: previous.clipStatus ?? 'idle',
      clipTaskId: previous.clipTaskId ?? null,
      clipError: previous.clipError ?? null,
    };
  });

  const hooks = buildHooks({ scene: s, sceneId, ctx, variant, hookIndex });
  const publishCopy = {
    title: fill(variant.publishTitle || `${ctx.product}｜${variant.label}实测，${ctx.point1}是真的`, ctx),
    hashtags: dedupe([`#${meta.hashtag}`, `#${toText(s.name) || meta.name}`, '#短视频带货', '#真实测评']).slice(0, 4),
    cta: fill(variant.cta || meta.cta, ctx),
  };

  return {
    hooks,
    shots,
    publishCopy,
    pacing: evaluateProjectPacing(shots).summary,
  };
}
