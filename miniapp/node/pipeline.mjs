import { randomUUID } from 'node:crypto';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { autoFixComplianceText, checkComplianceText, loadComplianceRules, normalizePlatform } from './compliance.mjs';
import {
  buildCreativePitches,
  buildDeterministicProductDna,
  buildSceneWorkflowScript,
  compileImagePrompt,
  compileVideoPrompt,
  evaluateProjectPacing,
} from './creative-engine.mjs';
import { RATIO_DIMENSIONS, canApplyXfade, isUnderstandTimeout } from './ffmpeg.mjs';
import { VIDEO_TIERS } from './matrix-client.mjs';
import {
  buildSubtitleCues,
  generateAssDocument,
  generateCoverCardAss,
  generateSrtDocument,
  normalizePostProduction,
} from './post-production.mjs';
import { buildPublishCopyText, createZipBuffer } from './zip-bundle.mjs';
import { runVideoQc } from './qc.mjs';

const VIDEO_POLL_MS = 10_000;
/** 多镜模式一次最多提交的分镜数量，控制额度消耗与排队时长。 */
const MAX_MULTI_SHOT_CLIPS = 4;
/** 轮询查询遇到非厂商错误的连续重试上限，超过才判定失败，避免临时抖动毁掉任务。 */
const MAX_TRANSIENT_QUERY_ATTEMPTS = 5;
/** 单个异步渲染任务的最长轮询时长（30 分钟），防止云端任务卡死导致永久轮询。 */
const MAX_JOB_POLL_AGE_MS = 30 * 60 * 1000;
/** 多镜任务最多 4 镜排队，给更宽裕的轮询时长（60 分钟）。 */
const MAX_MULTI_SHOT_POLL_AGE_MS = 60 * 60 * 1000;

export function isJobPollExpired(job, now = Date.now()) {
  const created = Date.parse(job?.createdAt || '');
  const resumed = Date.parse(job?.pollResumedAt || '');
  const baseline = Math.max(Number.isFinite(created) ? created : 0, Number.isFinite(resumed) ? resumed : 0);
  if (!baseline) return false;
  const limit = job?.mode === 'multi_shot' ? MAX_MULTI_SHOT_POLL_AGE_MS : MAX_JOB_POLL_AGE_MS;
  return now - baseline > limit;
}

const PRODUCTION_MODES = new Set(['single', 'multi_shot']);

function extractJsonObject(text) {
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

function buildCombinedScriptText(project) {
  const parts = [];
  const selectedHook = project.hooks?.[project.selectedHookIndex ?? 0] ?? '';
  if (selectedHook) parts.push(selectedHook);
  for (const shot of project.shots ?? []) {
    if (shot.voiceover) parts.push(shot.voiceover);
    if (shot.onScreenText) parts.push(shot.onScreenText);
  }
  if (project.publishCopy?.title) parts.push(project.publishCopy.title);
  return parts.join('\n');
}

function describeMatrixText(value) {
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
function normalizeProductionMode(value) {
  const mode = String(value ?? '').trim();
  return PRODUCTION_MODES.has(mode) ? mode : '';
}

/**
 * 把 scenes.json 里的 workflowOptions 条目归一化成项目持久化结构，
 * 同时保留 `id`，便于 creative-engine 依据玩法 id 命中对应剧情变体。
 */
function normalizeWorkflowOption(option, fallbackLabel = '') {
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
function pickWorkflowOption(scene, optionId) {
  const options = Array.isArray(scene?.workflowOptions) ? scene.workflowOptions : [];
  const wanted = String(optionId ?? '').trim();
  const hit = wanted
    ? options.find((item) => String(item?.id ?? item?.optionId ?? '') === wanted)
    : null;
  return normalizeWorkflowOption(hit ?? options[0] ?? null, String(scene?.name ?? ''));
}

/** 统一分镜结构，保证 cameraHint / pacing / clip* 字段始终存在。 */
function normalizeShot(shot, index) {
  const rawStart = Number(shot?.trimStart);
  const trimStart = Number.isFinite(rawStart) && rawStart > 0 ? Number(rawStart.toFixed(2)) : 0;
  const rawEnd = shot?.trimEnd === null || shot?.trimEnd === undefined || shot?.trimEnd === ''
    ? Number.NaN
    : Number(shot.trimEnd);
  const trimEnd = Number.isFinite(rawEnd) && rawEnd > trimStart ? Number(rawEnd.toFixed(2)) : null;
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
    clipStatus: shot?.clipStatus ?? 'idle',
    clipTaskId: shot?.clipTaskId ?? null,
    clipError: shot?.clipError ?? null,
  };
}

function effectiveShotDuration(shot) {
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

function buildVoiceoverText(shots) {
  return [...(Array.isArray(shots) ? shots : [])]
    .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0))
    .map((s) => String(s?.voiceover || '').trim())
    .filter(Boolean)
    .join('，');
}

/** 重算口播节奏并返回汇总，shots 与 pacing 一起使用，避免只更新一半。 */
function applyPacing(shots) {
  const { shotsWithPacing, summary } = evaluateProjectPacing(shots);
  return { shots: shotsWithPacing, pacing: summary };
}

/** 对齐厂商支持的时长档位，避免传 4 秒这类不被接受的取值。 */
function shotSubmitDuration(seconds, tier) {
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

/**
 * Orchestrates product analysis, reference video remixing, beginner script generation,
 * SKU lock-frame generation, and persistent async video generation + local ffmpeg muxing.
 *
 * v2.0: 脚本 / 提示词统一由 creative-engine 生成，支持单镜成片与多镜逐镜渲染拼接。
 */
export function createPipeline({ context, store, mediaStore, matrix, uploader, ffmpeg }) {
  const sseClients = new Set();
  let scenesCache = null;
  let presetsCache = null;
  let pollTimer = null;
  let bootTimer = null;
  let pollingBusy = false;
  let disposed = false;

  const startingProjects = new Set();

  async function assertNoActiveJob(projectId) {
    const jobs = await store.listJobs();
    const active = jobs.find((j) => j.projectId === projectId && (j.status === 'running' || j.status === 'polling'));
    if (active) {
      throw Object.assign(
        new Error('该项目已有正在进行的生成任务，请等待当前任务完成后再操作'),
        { code: 'CONFLICT', status: 409 },
      );
    }
  }

  async function withProjectStartLock(projectId, fn) {
    const key = String(projectId ?? '');
    if (startingProjects.has(key)) {
      throw Object.assign(
        new Error('该项目已有正在进行的生成任务，请等待当前任务完成后再操作'),
        { code: 'CONFLICT', status: 409 },
      );
    }
    startingProjects.add(key);
    try {
      await assertNoActiveJob(projectId);
      return await fn();
    } finally {
      startingProjects.delete(key);
    }
  }

  async function loadScenes() {
    if (scenesCache) return scenesCache;
    const raw = await readFile(join(context.pluginRoot, 'miniapp', 'templates', 'scenes.json'), 'utf8');
    scenesCache = JSON.parse(raw);
    return scenesCache;
  }

  async function loadPresets() {
    if (presetsCache) return presetsCache;
    const raw = await readFile(join(context.pluginRoot, 'miniapp', 'templates', 'presets.json'), 'utf8');
    presetsCache = JSON.parse(raw);
    return presetsCache;
  }

  function emit(event, payload) {
    const line = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(line);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function subscribeSse(res) {
    sseClients.add(res);
    return () => {
      sseClients.delete(res);
    };
  }

  async function runAgentJson(promptText) {
    if (!context.agent?.run) return null;
    try {
      const result = await context.agent.run({ text: promptText }, {
        onEvent(evt) {
          if (evt?.type === 'permission.requested' && context.agent?.reply) {
            // Do not auto-approve unexpected tools; deny safely so structured JSON turn finishes cleanly.
            void context.agent.reply({
              sessionId: evt.sessionId,
              requestId: evt.requestId,
              decision: 'deny',
            }).catch(() => {});
          }
        },
      });
      if (result?.status === 'finished' && result.text) {
        return extractJsonObject(result.text);
      }
      return null;
    } catch {
      return null;
    }
  }

  async function evaluateCompliance(project) {
    const rules = await loadComplianceRules(context.pluginRoot);
    const platform = normalizePlatform(project?.targetPlatform || 'douyin');
    return checkComplianceText(buildCombinedScriptText(project), rules, { platform });
  }

  async function createProject(input = {}) {
    const scenes = await loadScenes();
    const presets = await loadPresets();
    const customTemplates = await store.listCustomTemplates();
    const allPresets = [...customTemplates, ...presets];

    const preset = input.presetId ? allPresets.find((p) => p.id === input.presetId) : null;
    const sceneId = input.sceneId || preset?.sceneId || 'template';
    const scene = scenes.find((s) => s.id === sceneId) ?? scenes[0];

    const mode = input.mode === 'remix' ? 'remix' : 'product';
    const id = `proj_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    const productName = String(input.productName ?? '').trim() || preset?.sampleProduct || '';
    const sellingPoints = Array.isArray(input.sellingPoints) && input.sellingPoints.length
      ? input.sellingPoints
      : (preset?.sampleSellingPoints ?? []);
    const targetAudience = String(input.targetAudience ?? '').trim() || preset?.sampleAudience || '';

    const workflowChoice = pickWorkflowOption(scene, input.workflowOptionId ?? preset?.workflowOptionId);
    const productionMode = normalizeProductionMode(input.productionMode)
      || normalizeProductionMode(scene.recommendedProductionMode)
      || 'single';

    const draft = {
      id,
      title: String(input.title ?? '').trim() || (productName ? `${productName} · ${scene.name}` : `新建${scene.name}`),
      mode,
      sceneId: scene.id,
      presetId: preset?.id ?? null,
      productName,
      sellingPoints,
      targetAudience,
      duration: Number(input.duration) || preset?.duration || scene.defaultDuration || 6,
      ratio: input.ratio || scene.defaultRatio || '9:16',
      targetPlatform: normalizePlatform(input.targetPlatform || 'douyin'),
      style: input.style || scene.defaultStyle || '真实种草',
      tier: input.tier || scene.defaultTier || 'token_plan',
      voiceId: input.voiceId || 'male-qn-qingse',
      voiceEmotion: input.voiceEmotion || scene.defaultVoiceEmotion || 'happy',
      includeBgm: input.includeBgm !== false,
      postProduction: normalizePostProduction(input.postProduction),
      productMedia: Array.isArray(input.productMedia) ? input.productMedia : [],
      referenceVideo: input.referenceVideo ?? null,
      realClips: Array.isArray(input.realClips) ? input.realClips : [],
      referenceBreakdown: null,
      lockFrame: null,
      endLockFrame: null,
      productDna: null,
      creativePitches: [],
      selectedPitchId: null,
      workflowChoice,
      productionMode,
      pacing: { totalSeconds: 0, totalChars: 0, overflowCount: 0, status: 'ok' },
      hooks: [],
      shots: [],
      publishCopy: {
        title: productName ? `${productName}真的太香了！新手闭眼冲的${scene.name}分享` : '',
        hashtags: ['#好物推荐', `#${scene.name}`, '#真实测评'],
        cta: '同款好物点击左下角小黄车查看',
      },
      compliance: { passed: true, highCount: 0, mediumCount: 0, score: 100, hits: [] },
      latestJobId: null,
      outputVideo: null,
      rawOutputVideo: null,
      outputThumbnail: null,
      abVariants: [],
      ratioExports: [],
    };

    const script = buildSceneWorkflowScript({
      project: draft,
      scene,
      productDna: null,
      workflowOption: workflowChoice,
      productionMode,
      hookIndex: 0,
    });

    draft.hooks = script.hooks;
    draft.shots = script.shots.map(normalizeShot);
    const paced = applyPacing(draft.shots);
    draft.shots = paced.shots;
    draft.pacing = paced.pacing;
    draft.publishCopy = script.publishCopy;
    if (productionMode === 'multi_shot') {
      draft.duration = Math.max(Number(draft.duration) || 0, Math.round(paced.pacing.totalSeconds) || 0);
    }
    draft.compliance = await evaluateCompliance(draft);

    const saved = await store.saveProject(draft);
    emit('project.updated', { project: saved });
    return saved;
  }

  /** 只把 Agent 润色过的口播/花字合并回分镜，秒数与运镜始终以底盘脚本为准。 */
  function mergeShotCopy(shots, polishedShots) {
    const byOrder = new Map();
    polishedShots.forEach((item, idx) => {
      const order = Math.max(1, Math.round(Number(item?.order) || idx + 1));
      byOrder.set(order, item);
    });
    return shots.map((shot) => {
      const patch = byOrder.get(Math.max(1, Math.round(Number(shot.order) || 1)));
      if (!patch) return shot;
      const voiceover = String(patch.voiceover ?? '').trim();
      const onScreenText = String(patch.onScreenText ?? '').trim();
      return {
        ...shot,
        voiceover: voiceover || shot.voiceover,
        onScreenText: onScreenText || shot.onScreenText,
      };
    });
  }

  /** 润色分镜台词：只允许改口播与花字，禁止改动每镜秒数与运镜描述。 */
  async function polishShotCopyWithAgent(project, scene, productionMode) {
    const shots = Array.isArray(project.shots) ? project.shots : [];
    if (!context.agent?.run || !shots.length) return null;
    const shotLines = shots
      .map((s) => `第${s.order}镜（${s.seconds}秒，${s.role}）：画面=${s.visualCn}；口播=${s.voiceover}；花字=${s.onScreenText}`)
      .join('\n');
    const prompt = [
      `你是抖音带货口播编剧，请润色下面这套「${scene.name}」场景分镜（${productionMode === 'multi_shot' ? '多镜逐镜生成' : '单镜成片'}）。`,
      `商品：${project.productName || '精选好物'}；卖点：${(project.sellingPoints || []).join('、') || '实用高性价比'}；人群：${project.targetAudience || '普通消费者'}`,
      shotLines,
      '硬性要求：1) 每镜秒数与运镜一律不许改；2) 口播按 4.2 字/秒控制，不要超字数；3) 严禁极限词、医疗功效与站外导流词；4) 全程大白话。',
      '严格返回 JSON：{"shots":[{"order":1,"voiceover":"润色后的口播","onScreenText":"屏幕花字"}]}',
    ].join('\n');
    const parsed = await runAgentJson(prompt);
    if (!Array.isArray(parsed?.shots) || !parsed.shots.length) return null;
    return parsed.shots;
  }

  async function analyzeProduct(projectId) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });

    const mediaList = (project.productMedia || []).slice(0, 3);
    const media = mediaList[0];
    if (!media) throw Object.assign(new Error('请先上传至少 1 张商品图片'), { code: 'INVALID_ARGUMENTS' });

    const resolvedMetas = [];
    for (const item of mediaList) {
      const localMeta = await mediaStore.getMeta(item.id);
      if (localMeta) resolvedMetas.push({ item, localMeta });
    }
    if (!resolvedMetas.length) throw Object.assign(new Error('找不到商品图片文件'), { code: 'NOT_FOUND' });

    let visionNotes = [];
    const canRemoteUnderstand = await uploader.available();
    if (canRemoteUnderstand) {
      const settled = await Promise.allSettled(
        resolvedMetas.map(async ({ item, localMeta }, idx) => {
          const uploaded = await uploader.upload(localMeta.filePath);
          if (!uploaded?.url) return null;
          const prompt = idx === 0
            ? '请识别这是什么商品，并用中文简述商品名称、外观颜色/材质、3个最核心的卖点以及适合什么人群购买。'
            : `这是同一商品的第 ${idx + 1} 张细节/多角度图片，请补充说明材质质感、包装/Logo 细节、使用场景或与主图互补的卖点。`;
          const val = await matrix.understandImage({ url: uploaded.url, prompt });
          const desc = describeMatrixText(val);
          return desc ? { idx, mediaId: item.id, filename: item.filename, description: desc } : null;
        }),
      );
      visionNotes = settled
        .map((r, idx) => {
          if (r.status === 'rejected') {
            context.logger?.warn?.('analyze_product_vision_fallback', { index: idx, message: r.reason?.message });
            return null;
          }
          return r.value;
        })
        .filter(Boolean)
        .sort((a, b) => a.idx - b.idx)
        .map(({ mediaId, filename, description }) => ({ mediaId, filename, description }));
    }
    const visionDescription = visionNotes.length > 1
      ? visionNotes.map((n, i) => `图${i + 1}(${n.filename})：${n.description}`).join('\n')
      : (visionNotes[0]?.description || '');

    const scenes = await loadScenes();
    const sceneListHint = scenes.map((s) => `${s.id}(${s.name})`).join('、');
    const fallbackDna = buildDeterministicProductDna({
      productName: project.productName,
      filename: media.filename,
      visionDescription,
      sellingPoints: project.sellingPoints,
      targetAudience: project.targetAudience,
      sceneId: project.sceneId,
    });

    const agentPrompt = [
      '你是经验丰富的短视频带货选品与视觉编导，请基于下面的多图商品线索输出「Product DNA」，严格返回 JSON 对象，不要任何 markdown 解释：',
      `商品图列表（共 ${resolvedMetas.length} 张）：${resolvedMetas.map((x) => x.item.filename).join('、')}`,
      visionDescription ? `多图视觉识别结果：\n${visionDescription}` : '暂未获取云端识图，请结合已有线索合理推断。',
      project.productName ? `用户已填商品名：${project.productName}` : '',
      `可选场景 ID：${sceneListHint}`,
      '输出 JSON 字段：'
        + '{"productDna":{"productName":"简短商品名","category":"品类（如 服装穿搭/美妆个护/零食生鲜/家居百货）",'
        + '"visualAnchor":"锁品外观锚点：颜色、材质、结构，以及绝不能改变的领口/Logo/包装文字等细节",'
        + '"painScene":"目标人群最真实的痛点场景","moneyShot":"最抓人的商品特写瞬间",'
        + '"sellingPoints":["卖点1（8-16字）","卖点2","卖点3"],"targetAudience":"目标人群",'
        + '"recommendedSceneId":"场景ID"},'
        + '"suggestedSceneId":"同 recommendedSceneId（兼容字段，可省略）"}',
    ].filter(Boolean).join('\n');

    const parsed = await runAgentJson(agentPrompt);
    const source = parsed?.productDna && typeof parsed.productDna === 'object' ? parsed.productDna : (parsed ?? {});

    const pickText = (key) => String(source?.[key] ?? '').trim();
    const rawPoints = Array.isArray(source?.sellingPoints)
      ? source.sellingPoints.map((x) => String(x).trim()).filter(Boolean).slice(0, 4)
      : [];
    const sceneIdCandidate = pickText('recommendedSceneId') || pickText('suggestedSceneId');
    const recommendedSceneId = scenes.some((s) => s.id === sceneIdCandidate)
      ? sceneIdCandidate
      : (scenes.some((s) => s.id === fallbackDna.recommendedSceneId) ? fallbackDna.recommendedSceneId : project.sceneId);

    const productDna = {
      productName: pickText('productName')
        || String(project.productName ?? '').trim()
        || fallbackDna.productName
        || media.filename.replace(/\.[^.]+$/, ''),
      category: pickText('category') || fallbackDna.category,
      visualAnchor: pickText('visualAnchor') || fallbackDna.visualAnchor,
      painScene: pickText('painScene') || fallbackDna.painScene,
      moneyShot: pickText('moneyShot') || fallbackDna.moneyShot,
      sellingPoints: rawPoints.length ? rawPoints : (fallbackDna.sellingPoints || []),
      targetAudience: pickText('targetAudience') || fallbackDna.targetAudience,
      recommendedSceneId,
    };

    const creativePitches = buildCreativePitches(productDna, scenes);
    const currentScene = scenes.find((s) => s.id === project.sceneId) ?? scenes[0];
    const complianceRules = await loadComplianceRules(context.pluginRoot);

    const updated = await store.updateProject(projectId, (cur) => {
      const sceneForCur = scenes.find((s) => s.id === cur.sceneId) ?? currentScene;
      const hasGeneratedClips = (cur.shots || []).some((s) => Boolean(s.clipMedia?.id));
      let dynamicScriptPatch = {};
      if (!hasGeneratedClips) {
        const workflowChoice = pickWorkflowOption(sceneForCur, cur.workflowChoice?.optionId);
        const productionMode = normalizeProductionMode(cur.productionMode)
          || normalizeProductionMode(sceneForCur.recommendedProductionMode)
          || 'single';
        const dynamicBuilt = buildSceneWorkflowScript({
          project: {
            ...cur,
            productName: productDna.productName,
            sellingPoints: productDna.sellingPoints,
            targetAudience: productDna.targetAudience,
            workflowChoice,
            productionMode,
          },
          scene: sceneForCur,
          productDna,
          workflowOption: workflowChoice,
          productionMode,
          hookIndex: cur.selectedHookIndex ?? 0,
        });
        const paced = applyPacing(dynamicBuilt.shots.map(normalizeShot));
        dynamicScriptPatch = {
          hooks: dynamicBuilt.hooks,
          shots: paced.shots,
          pacing: paced.pacing,
          publishCopy: dynamicBuilt.publishCopy,
        };
      }

      const next = {
        ...cur,
        ...dynamicScriptPatch,
        productName: productDna.productName,
        sellingPoints: productDna.sellingPoints,
        targetAudience: productDna.targetAudience,
        productDna,
        creativePitches,
        visionNotes,
        title: `${productDna.productName} · ${sceneForCur.name}`,
        aiAnalysisNote: visionNotes.length
          ? `已通过内置视觉模型解读 ${visionNotes.length} 张商品图并同步动态脚本`
          : '已根据商品线索推断 Product DNA（可随时手动修改）',
      };
      next.compliance = checkComplianceText(
        buildCombinedScriptText(next),
        complianceRules,
        { platform: normalizePlatform(cur.targetPlatform || 'douyin') },
      );
      return next;
    });
    if (!updated) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });

    emit('project.updated', { project: updated });
    return {
      project: updated,
      productDna,
      creativePitches,
      suggestedSceneId: productDna.recommendedSceneId,
      visionDescription,
      visionNotes,
      analyzedImageCount: visionNotes.length,
      imageCount: resolvedMetas.length,
    };
  }

  async function applyCreativePitch(projectId, {
    pitchId,
    sceneId,
    workflowOptionId,
    productionMode,
  } = {}) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });

    const scenes = await loadScenes();
    const pitches = Array.isArray(project.creativePitches) ? project.creativePitches : [];
    const pitch = pitchId
      ? pitches.find((item) => String(item?.id) === String(pitchId))
      : null;
    if (pitchId && !pitch) {
      throw Object.assign(new Error(`企划卡 ${pitchId} 不存在，请先执行商品解读生成创意企划`), { code: 'NOT_FOUND' });
    }

    const targetSceneId = sceneId || pitch?.sceneId || project.sceneId;
    const scene = scenes.find((s) => s.id === targetSceneId) ?? scenes[0];
    const workflowChoice = pickWorkflowOption(
      scene,
      workflowOptionId || pitch?.workflowOptionId || project.workflowChoice?.optionId,
    );
    const mode = normalizeProductionMode(productionMode)
      || normalizeProductionMode(pitch?.productionMode)
      || normalizeProductionMode(project.productionMode)
      || normalizeProductionMode(scene.recommendedProductionMode)
      || 'single';

    const draft = {
      ...project,
      sceneId: scene.id,
      workflowChoice,
      productionMode: mode,
      selectedPitchId: pitch?.id ?? project.selectedPitchId ?? null,
    };

    const script = buildSceneWorkflowScript({
      project: draft,
      scene,
      productDna: project.productDna ?? null,
      workflowOption: workflowChoice,
      productionMode: mode,
      hookIndex: draft.selectedHookIndex ?? 0,
    });

    let shots = script.shots.map(normalizeShot);
    const polished = await polishShotCopyWithAgent({ ...draft, shots }, scene, mode);
    if (polished) shots = mergeShotCopy(shots, polished);

    const paced = applyPacing(shots);
    draft.hooks = script.hooks;
    draft.shots = paced.shots;
    draft.pacing = paced.pacing;
    draft.publishCopy = script.publishCopy;
    draft.duration = mode === 'multi_shot'
      ? Math.max(1, Math.round(paced.pacing.totalSeconds))
      : draft.duration;
    draft.compliance = await evaluateCompliance(draft);

    const saved = await store.saveProject(draft);
    emit('project.updated', { project: saved });
    return saved;
  }

  async function analyzeReferenceVideo(projectId, mediaId) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });
    const targetId = mediaId || project.referenceVideo?.id;
    if (!targetId) throw Object.assign(new Error('请先上传 1 条爆款参考视频'), { code: 'INVALID_ARGUMENTS' });

    const localMeta = await mediaStore.getMeta(targetId);
    if (!localMeta) throw Object.assign(new Error('找不到参考视频文件'), { code: 'NOT_FOUND' });

    let breakdownText = '';
    const ffStatus = await ffmpeg.checkAvailable();
    const tempFiles = [];

    try {
      const canUpload = await uploader.available();
      if (canUpload) {
        let lastErr = null;
        for (let tierIdx = 0; tierIdx < 2; tierIdx += 1) {
          let work = { path: localMeta.filePath, temp: false };
          if (ffStatus.available) {
            work = await ffmpeg.shrinkForUnderstanding(localMeta.filePath, mediaStore.mediaDirPath(), tierIdx);
            if (work.temp) tempFiles.push(work.cleanup);
          }
          try {
            const uploaded = await uploader.upload(work.path);
            if (uploaded?.url) {
              const res = await matrix.understandVideo({
                url: uploaded.url,
                prompt: '请以带货拉片角度用中文分析这条参考视频：1) 黄金前3秒用了什么钩子；2) 全片分成哪几镜、每镜画面与节奏；3) 为什么能促进成交。',
              });
              breakdownText = describeMatrixText(res);
              break;
            }
          } catch (err) {
            lastErr = err;
            if (!isUnderstandTimeout(err)) break;
          }
        }
        if (!breakdownText && lastErr) {
          breakdownText = `参考视频自动拆解已切换为本地节奏模式（${lastErr.message}）`;
        }
      }
    } finally {
      for (const cleanup of tempFiles) {
        await cleanup().catch(() => {});
      }
    }

    const product = project.productName || '自家商品';
    const point1 = project.sellingPoints?.[0] || '核心卖点';
    const agentPrompt = [
      '请把下面这条爆款参考视频的节奏结构，改写成适合用户自家商品的「爆款复刻分镜方案」（纯中文大白话 JSON）：',
      `自家商品：${product}`,
      `核心卖点：${(project.sellingPoints || []).join('、') || point1}`,
      breakdownText ? `参考视频拉片分析：\n${breakdownText}` : '参考结构：黄金3秒强吸睛 -> 产品实证展示 -> 痛点反差 -> 行动召唤',
      '严格返回 JSON：{"summary":"一句话说明参考视频为什么火及如何换品复刻","hooks":["钩子1","钩子2","钩子3"],"shots":[{"role":"镜头角色","seconds":3,"visualCn":"大白话画面描述","cameraHint":"运镜方式","voiceover":"中文口播台词","onScreenText":"屏幕大字"}]}',
    ].join('\n');

    const parsed = await runAgentJson(agentPrompt);
    const summary = parsed?.summary || breakdownText || `已提取参考视频的「黄金3秒强抓手 + 实景卖点验证 + 逼单收尾」节奏并替换为「${product}」`;
    const hooks = Array.isArray(parsed?.hooks) && parsed.hooks.length >= 2
      ? parsed.hooks.slice(0, 3)
      : [
          `别划走！同行都在偷偷用这招推荐${product}，真的绝！`,
          `实测对比之后才明白，为什么大家最后都选${product}！`,
          `看完这几秒展示，你肯定会直接把${product}加入购物车！`,
        ];
    const previousShots = Array.isArray(project.shots) ? project.shots : [];
    const rawShots = Array.isArray(parsed?.shots) && parsed.shots.length >= 2
      ? parsed.shots.map((s, idx) => ({
          role: String(s.role || `第 ${idx + 1} 镜`),
          seconds: Math.max(2, Number(s.seconds) || 3),
          visualCn: String(s.visualCn || `展示${product}`),
          cameraHint: String(s.cameraHint || '中近景稳定推进'),
          voiceover: String(s.voiceover || ''),
          onScreenText: String(s.onScreenText || ''),
        }))
      : [
          {
            role: '复刻黄金3秒钩子',
            seconds: 3,
            visualCn: `复刻高对比开场，第一眼聚焦${product}核心使用痛点`,
            cameraHint: '手持怼脸近景快速轻推',
            voiceover: hooks[0],
            onScreenText: `${product} · 爆款同款节奏`,
          },
          {
            role: '换品卖点验证',
            seconds: 4,
            visualCn: `近景特写展示${product}，突出${point1}`,
            cameraHint: '中近景跟随手部动作缓慢推进',
            voiceover: `重点就是它的${point1}，亲测好用不踩雷！`,
            onScreenText: point1.slice(0, 12),
          },
          {
            role: '复刻转化收尾',
            seconds: 3,
            visualCn: `完整展示${product}包装与优惠提示`,
            cameraHint: '中景缓慢后拉收尾',
            voiceover: '同款链接就在左下角，趁有活动抓紧入手！',
            onScreenText: '点击左下角同款',
          },
        ];

    const shots = rawShots.map((shot, idx) => normalizeShot({
      ...shot,
      id: previousShots[idx]?.id || `shot_${idx + 1}`,
      clipMedia: previousShots[idx]?.clipMedia ?? null,
      clipStatus: previousShots[idx]?.clipStatus ?? 'idle',
      clipTaskId: previousShots[idx]?.clipTaskId ?? null,
      clipError: previousShots[idx]?.clipError ?? null,
    }, idx));
    const paced = applyPacing(shots);

    const draft = {
      ...project,
      mode: 'remix',
      referenceBreakdown: { summary, rawVision: breakdownText },
      hooks,
      selectedHookIndex: 0,
      shots: paced.shots,
      pacing: paced.pacing,
    };
    draft.compliance = await evaluateCompliance(draft);
    const updated = await store.saveProject(draft);
    emit('project.updated', { project: updated });
    return updated;
  }

  async function generateScript(projectId, overrides = {}) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });

    const scenes = await loadScenes();
    const sceneId = overrides.sceneId || project.sceneId;
    const scene = scenes.find((s) => s.id === sceneId) ?? scenes[0];

    const workflowChoice = pickWorkflowOption(scene, overrides.workflowOptionId || project.workflowChoice?.optionId);
    const productionMode = normalizeProductionMode(overrides.productionMode)
      || normalizeProductionMode(project.productionMode)
      || normalizeProductionMode(scene.recommendedProductionMode)
      || 'single';

    const merged = {
      ...project,
      sceneId: scene.id,
      productName: overrides.productName ?? project.productName,
      sellingPoints: overrides.sellingPoints ?? project.sellingPoints,
      targetAudience: overrides.targetAudience ?? project.targetAudience,
      duration: Number(overrides.duration ?? project.duration) || scene.defaultDuration || 6,
      style: overrides.style ?? project.style,
      selectedHookIndex: Number(overrides.hookIndex ?? project.selectedHookIndex ?? 0),
      workflowChoice,
      productionMode,
    };

    // 引擎底盘：保证不同场景 / 玩法出来的是真正差异化的分镜，并自动按 4.2 字/秒控字数。
    const script = buildSceneWorkflowScript({
      project: merged,
      scene,
      productDna: project.productDna ?? null,
      workflowOption: workflowChoice,
      productionMode,
      hookIndex: merged.selectedHookIndex,
    });

    const agentPrompt = [
      `请为抖音/小红书/视频号带货新手策划一个「${scene.name}」场景短视频方案（${merged.duration}秒，风格：${merged.style}）。`,
      `商品名称：${merged.productName || '精选好物'}`,
      `核心卖点：${(merged.sellingPoints || []).join('、') || '实用高性价比'}`,
      `目标人群：${merged.targetAudience || '普通消费者'}`,
      `玩法参考：${workflowChoice?.label || scene.name}（${workflowChoice?.toneHint || '自然口语'}，${workflowChoice?.cameraStyle || '常规运镜'}）`,
      `现有分镜数：${script.shots.length}，每镜秒数依次为 ${script.shots.map((s) => s.seconds).join('/')} 秒，秒数与运镜不允许改动。`,
      '要求：1) 全程用接地气的大白话；2) 严禁使用“最、第一、根治、100%、加微信”等违禁词；3) 给出3版差异化的“黄金3秒开头”；4) 逐镜润色口播与花字，口播按 4.2 字/秒控制字数。',
      '严格返回 JSON：{"hooks":["开头1","开头2","开头3"],"shots":[{"order":1,"role":"镜头角色","visualCn":"画面描述","voiceover":"口播台词","onScreenText":"花字"}],"publishCopy":{"title":"发布标题","hashtags":["#标签1","#标签2","#标签3"],"cta":"引导语"}}',
    ].join('\n');

    const parsed = await runAgentJson(agentPrompt);
    const hooks = Array.isArray(parsed?.hooks) && parsed.hooks.length >= 2
      ? parsed.hooks.slice(0, 4).map((h) => String(h).trim()).filter(Boolean)
      : script.hooks;

    let shots = script.shots.map(normalizeShot);
    if (Array.isArray(parsed?.shots) && parsed.shots.length === shots.length) {
      // 秒数 / 运镜 / clip* 一律保留引擎底盘，Agent 只贡献文案。
      shots = shots.map((shot, idx) => {
        const item = parsed.shots[idx] ?? {};
        return normalizeShot({
          ...shot,
          role: String(item.role || shot.role),
          visualCn: String(item.visualCn || shot.visualCn),
          voiceover: String(item.voiceover || shot.voiceover),
          onScreenText: String(item.onScreenText || shot.onScreenText),
        }, idx);
      });
    }

    const paced = applyPacing(shots);
    const publishCopy = parsed?.publishCopy?.title
      ? {
          title: String(parsed.publishCopy.title),
          hashtags: Array.isArray(parsed.publishCopy.hashtags) && parsed.publishCopy.hashtags.length
            ? parsed.publishCopy.hashtags
            : script.publishCopy.hashtags,
          cta: String(parsed.publishCopy.cta || script.publishCopy.cta),
        }
      : script.publishCopy;

    const next = {
      ...merged,
      hooks,
      shots: paced.shots,
      publishCopy,
      pacing: paced.pacing,
    };
    if (productionMode === 'multi_shot') {
      next.duration = Math.max(1, Math.round(paced.pacing.totalSeconds));
    }
    next.compliance = await evaluateCompliance(next);
    const saved = await store.saveProject(next);
    emit('project.updated', { project: saved });
    return saved;
  }

  async function updateScript(projectId, patch = {}) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });

    const next = {
      ...project,
      ...patch,
      id: projectId,
      targetPlatform: normalizePlatform(patch.targetPlatform || project.targetPlatform || 'douyin'),
      postProduction: normalizePostProduction({
        ...(project.postProduction || {}),
        ...(patch.postProduction && typeof patch.postProduction === 'object' ? patch.postProduction : {}),
      }),
    };
    if (Array.isArray(patch.shots)) {
      const previousById = new Map((project.shots ?? []).map((s) => [s.id, s]));
      next.shots = patch.shots.map((s, idx) => {
        const previous = (s.id && previousById.get(s.id)) || project.shots?.[idx] || {};
        return normalizeShot({
          id: s.id || previous.id,
          role: s.role || previous.role,
          seconds: Number(s.seconds) || Number(previous.seconds) || 3,
          trimStart: s.trimStart !== undefined ? s.trimStart : (previous.trimStart ?? 0),
          trimEnd: s.trimEnd !== undefined ? s.trimEnd : (previous.trimEnd ?? null),
          visualCn: s.visualCn ?? previous.visualCn ?? '',
          // 运镜与已生成素材必须原样保留，避免编辑台词时丢掉分镜视频。
          cameraHint: s.cameraHint ?? s.camera ?? previous.cameraHint ?? '',
          voiceover: s.voiceover ?? previous.voiceover ?? '',
          onScreenText: s.onScreenText ?? previous.onScreenText ?? '',
          clipMedia: s.clipMedia ?? previous.clipMedia ?? null,
          clipStatus: s.clipStatus ?? previous.clipStatus ?? 'idle',
          clipTaskId: s.clipTaskId ?? previous.clipTaskId ?? null,
          clipError: s.clipError ?? previous.clipError ?? null,
        }, idx);
      });
    }

    const paced = applyPacing(next.shots ?? []);
    next.shots = paced.shots;
    next.pacing = paced.pacing;
    next.compliance = await evaluateCompliance(next);
    const saved = await store.saveProject(next);
    emit('project.updated', { project: saved });
    return saved;
  }

  async function fixProjectCompliance(projectId) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });
    const rules = await loadComplianceRules(context.pluginRoot);
    const platform = normalizePlatform(project.targetPlatform || 'douyin');

    const next = {
      ...project,
      hooks: (project.hooks || []).map((h) => autoFixComplianceText(h, rules, { platform })),
      shots: (project.shots || []).map((s) => ({
        ...s,
        voiceover: autoFixComplianceText(s.voiceover, rules, { platform }),
        onScreenText: autoFixComplianceText(s.onScreenText, rules, { platform }),
      })),
      publishCopy: {
        ...project.publishCopy,
        title: autoFixComplianceText(project.publishCopy?.title || '', rules, { platform }),
      },
    };
    const paced = applyPacing(next.shots);
    next.shots = paced.shots;
    next.pacing = paced.pacing;
    next.compliance = await evaluateCompliance(next);
    const saved = await store.saveProject(next);
    emit('project.updated', { project: saved });
    return saved;
  }

  async function uploadProjectImagesToProvider(project) {
    const urls = [];
    for (const item of (project.productMedia || []).slice(0, 9)) {
      const meta = await mediaStore.getMeta(item.id);
      if (!meta) continue;
      const uploaded = await uploader.upload(meta.filePath);
      if (uploaded?.url) urls.push(uploaded.url);
    }
    return urls;
  }

  /** 上传一张本地图片并返回可给厂商使用的 URL，失败返回空串。 */
  async function uploadFrameUrl(mediaId) {
    if (!mediaId) return '';
    const meta = await mediaStore.getMeta(mediaId);
    if (!meta) return '';
    const uploaded = await uploader.upload(meta.filePath);
    return uploaded?.url ?? '';
  }

  async function generateLockFrame(projectId, { slot = 'first' } = {}) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });

    const scenes = await loadScenes();
    const scene = scenes.find((s) => s.id === project.sceneId) ?? scenes[0];
    const targetSlot = slot === 'last' ? 'last' : 'first';
    const prompt = compileImagePrompt({
      project,
      scene,
      productDna: project.productDna ?? null,
      workflowOption: project.workflowChoice ?? null,
      slot: targetSlot,
    });

    const refUrls = await uploadProjectImagesToProvider(project);
    let savedImage;
    try {
      savedImage = await matrix.generateImage({
        prompt,
        ratio: project.ratio || '9:16',
        resolution: '2K',
        referenceImageUrls: refUrls,
        projectId,
      });
    } catch (err) {
      const isTimeout = err?.code === 'CONNECTOR_TIMEOUT' || err?.code === 'CONNECTOR_OUTCOME_UNKNOWN';
      if (!isTimeout) throw err;
      // Graceful fallback to 1K & at most 4 references so connector 30s window completes reliably.
      savedImage = await matrix.generateImage({
        prompt,
        ratio: project.ratio || '9:16',
        resolution: '1K',
        referenceImageUrls: refUrls.slice(0, 4),
        projectId,
      });
    }

    const frame = {
      id: savedImage.id,
      url: savedImage.url,
      prompt,
      createdAt: new Date().toISOString(),
    };
    const updated = await store.updateProject(projectId, (cur) => ({
      ...cur,
      ...(targetSlot === 'last' ? { endLockFrame: frame } : { lockFrame: frame }),
    }));
    emit('project.updated', { project: updated });
    return updated;
  }

  async function startVideoGenerationUnlocked(projectId, options = {}) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });

    const tierId = options.tier || project.tier || 'token_plan';
    const tier = VIDEO_TIERS.find((t) => t.id === tierId) ?? VIDEO_TIERS[0];
    const scenes = await loadScenes();
    const scene = scenes.find((s) => s.id === project.sceneId) ?? scenes[0];
    const productionMode = normalizeProductionMode(options.productionMode)
      || normalizeProductionMode(project.productionMode)
      || normalizeProductionMode(scene.recommendedProductionMode)
      || 'single';
    const jobMode = tier.id === 'real_cut' ? 'real_cut' : productionMode;

    const jobId = `job_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    const job = await store.saveJob({
      id: jobId,
      projectId,
      tier: tier.id,
      model: tier.model,
      mode: jobMode,
      productionMode,
      status: 'running',
      progress: 10,
      stageLabel: tier.id === 'real_cut' ? '正在准备实拍素材与配音...' : '正在准备素材并提交视频生成任务...',
      providerTaskId: null,
      error: null,
      fallbackSuggested: false,
      shotTasks: [],
      voiceMediaId: null,
      bgmMediaId: null,
      outputVideo: null,
      outputThumbnail: null,
    });

    await store.updateProject(projectId, (cur) => ({
      ...cur,
      tier: tier.id,
      productionMode,
      latestJobId: jobId,
    }));
    emit('job.updated', { job });

    // Execute submission asynchronously so HTTP/MCP calls return immediately.
    void executeJobSubmission(jobId, { ...project, productionMode }, scene, tier, productionMode).catch(async (err) => {
      const rawMsg = String(err?.message ?? err);
      const isCreditIssue = /402|balance|quota|额度|余额|credit/i.test(rawMsg);
      const friendlyMsg = isCreditIssue && tier.id !== 'token_plan'
        ? `当前账号的余额/高阶视频额度不足（${rawMsg}），建议一键切换为「省额度套餐版（Hailuo-2.3）」或「实拍快剪版」继续出片。`
        : rawMsg;
      const failedJob = await store.updateJob(jobId, {
        status: 'failed',
        progress: 100,
        stageLabel: '生成失败',
        error: friendlyMsg,
        fallbackSuggested: isCreditIssue && tier.id !== 'token_plan',
      });
      emit('job.updated', { job: failedJob });
      if (productionMode === 'multi_shot' && tier.id !== 'real_cut') {
        const updated = await store.updateProject(projectId, (cur) => ({
          ...cur,
          shots: (cur.shots || []).map((s) => (
            s.clipStatus === 'polling'
              ? { ...s, clipStatus: 'failed', clipError: friendlyMsg }
              : s
          )),
        }));
        if (updated) emit('project.updated', { project: updated });
      }
    });

    return job;
  }

  async function synthesizeProjectAudio(project, scene, jobId, { skipVoice = false, skipBgm = false } = {}) {
    const voiceText = buildVoiceoverText(project.shots);

    let voiceMedia = null;
    let bgmMedia = null;

    if (!skipVoice && voiceText) {
      try {
        await updateJobProgress(jobId, 40, '正在合成自然中文口播配音...');
        voiceMedia = await matrix.synthesizeSpeech({
          text: voiceText,
          voiceId: project.voiceId || 'male-qn-qingse',
          emotion: project.voiceEmotion || scene.defaultVoiceEmotion || 'happy',
          projectId: project.id,
        });
      } catch (err) {
        context.logger?.warn?.('tts_optional_skip', { message: err?.message });
      }
    }

    if (!skipBgm && project.includeBgm !== false && scene.bgmMood) {
      try {
        await updateJobProgress(jobId, 52, '正在生成免版权电商背景音乐...');
        bgmMedia = await matrix.generateMusic({
          prompt: scene.bgmMood,
          projectId: project.id,
        });
      } catch (err) {
        context.logger?.warn?.('bgm_optional_skip', { message: err?.message });
      }
    }

    return { voiceMedia, bgmMedia, voiceText };
  }

  async function updateJobProgress(jobId, progress, stageLabel, extra = {}) {
    const updated = await store.updateJob(jobId, { progress, stageLabel, ...extra });
    emit('job.updated', { job: updated });
    return updated;
  }

  async function preparePostProductionAss(
    project,
    { totalDuration = 0, shotDurations = [], transitionDuration = null, width = 720, height = 1280 } = {},
  ) {
    const cfg = normalizePostProduction(project?.postProduction);
    if (!cfg.subtitlesEnabled && !cfg.badgeEnabled) {
      return { cfg, assPath: null, cleanup: async () => {} };
    }
    const td = transitionDuration !== null && transitionDuration !== undefined
      ? Math.max(0, Number(transitionDuration) || 0)
      : (cfg.transition !== 'none' && shotDurations.length > 1 ? cfg.transitionDuration : 0);
    const cues = cfg.subtitlesEnabled
      ? buildSubtitleCues(project, { totalDuration, shotDurations, transitionDuration: td })
      : [];
    const assText = generateAssDocument({
      project,
      postProduction: cfg,
      cues,
      width,
      height,
      totalDuration: Math.max(2, Number(totalDuration) || Number(project?.duration) || 8),
    });
    if (!assText) return { cfg, assPath: null, cleanup: async () => {} };
    const assPath = join(mediaStore.mediaDirPath(), `post_${randomUUID().slice(0, 8)}.ass`);
    await writeFile(assPath, assText, 'utf8');
    return {
      cfg,
      assPath,
      cleanup: () => unlink(assPath).catch(() => {}),
    };
  }

  async function renderProjectThumbnail(project, videoFilePath) {
    const cfg = normalizePostProduction(project?.postProduction);
    const dims = RATIO_DIMENSIONS[project?.ratio || '9:16'] ?? RATIO_DIMENSIONS['9:16'];
    const tempThumb = join(mediaStore.mediaDirPath(), `thumb_${randomUUID().slice(0, 8)}.jpg`);
    let coverAssPath = null;
    try {
      if (cfg.coverCardEnabled) {
        const assText = generateCoverCardAss({
          project,
          postProduction: cfg,
          width: dims.width,
          height: dims.height,
        });
        coverAssPath = join(mediaStore.mediaDirPath(), `cover_${randomUUID().slice(0, 8)}.ass`);
        await writeFile(coverAssPath, assText, 'utf8');
        await ffmpeg.renderCoverCard({
          videoPath: videoFilePath,
          outputPath: tempThumb,
          assPath: coverAssPath,
          ratio: project?.ratio || '9:16',
        });
      } else {
        await ffmpeg.extractThumbnail(videoFilePath, tempThumb);
      }
      return await mediaStore.saveFromLocalPath(tempThumb, {
        filename: `${project?.productName || 'cover'}.jpg`,
        kind: 'image',
        projectId: project?.id ?? null,
      });
    } catch {
      return null;
    } finally {
      if (coverAssPath) await unlink(coverAssPath).catch(() => {});
      await unlink(tempThumb).catch(() => {});
    }
  }

  async function finalizeJobWithVideo(
    job,
    project,
    rawVideoMeta,
    { voiceMedia = null, bgmMedia = null, skipVisualPost = false, coverSourcePath = null } = {},
  ) {
    let finalVideo = rawVideoMeta;
    const ffStatus = await ffmpeg.checkAvailable();
    const postCfg = normalizePostProduction(project?.postProduction);
    const needsVisualPost = !skipVisualPost && (postCfg.subtitlesEnabled || postCfg.badgeEnabled);
    const rawMeta = await mediaStore.getMeta(rawVideoMeta.id);

    if (ffStatus.available && rawMeta && (voiceMedia || bgmMedia || needsVisualPost)) {
      await updateJobProgress(
        job.id,
        85,
        needsVisualPost ? '正在烧录动态字幕、卖点角标并合成配音音乐...' : '正在用本地 FFmpeg 合成口播配音与背景音乐...',
      );
      const voiceMeta = voiceMedia ? await mediaStore.getMeta(voiceMedia.id) : null;
      const bgmMeta = bgmMedia ? await mediaStore.getMeta(bgmMedia.id) : null;
      let post = { cfg: postCfg, assPath: null, cleanup: async () => {} };
      if (needsVisualPost) {
        const rawProbe = await ffmpeg.probe(rawMeta.filePath).catch(() => ({ width: 0, height: 0, duration: 0 }));
        const dims = RATIO_DIMENSIONS[project.ratio || '9:16'] ?? RATIO_DIMENSIONS['9:16'];
        post = await preparePostProductionAss(project, {
          totalDuration: rawProbe.duration || Number(project.duration) || 8,
          width: rawProbe.width || dims.width,
          height: rawProbe.height || dims.height,
        });
      }
      const tempOut = join(mediaStore.mediaDirPath(), `mux_${randomUUID().slice(0, 8)}.mp4`);
      try {
        await ffmpeg.muxVideoWithAudio({
          videoPath: rawMeta.filePath,
          voicePath: voiceMeta?.filePath ?? null,
          bgmPath: bgmMeta?.filePath ?? null,
          outputPath: tempOut,
          assPath: post.assPath,
          bgmDucking: post.cfg.bgmDucking,
          voiceSpeed: post.cfg.voiceSpeed,
          normalizeLoudness: post.cfg.normalizeLoudness,
        });
        finalVideo = await mediaStore.saveFromLocalPath(tempOut, {
          filename: `${project.productName || '带货成片'}.mp4`,
          kind: 'video',
          projectId: project.id,
        });
      } finally {
        await post.cleanup();
        await unlink(tempOut).catch(() => {});
      }
    }

    let thumbMeta = null;
    if (ffStatus.available) {
      const finalFile = await mediaStore.getMeta(finalVideo.id);
      const cleanCoverSource = coverSourcePath || (!skipVisualPost ? rawMeta?.filePath : null) || finalFile?.filePath;
      if (cleanCoverSource) {
        thumbMeta = await renderProjectThumbnail(project, cleanCoverSource);
      }
    }

    let qcReport = null;
    try {
      const finalFile = await mediaStore.getMeta(finalVideo.id);
      if (finalFile?.filePath) {
        qcReport = await runVideoQc({ videoPath: finalFile.filePath, project, ffmpeg });
      }
    } catch {
      qcReport = null;
    }

    const completedJob = await store.updateJob(job.id, {
      status: 'completed',
      progress: 100,
      stageLabel: '成片已就绪，可预览与导出',
      outputVideo: { id: finalVideo.id, url: finalVideo.url },
      outputThumbnail: thumbMeta ? { id: thumbMeta.id, url: thumbMeta.url } : null,
      qcReport,
    });

    const updatedProject = await store.updateProject(project.id, (cur) => ({
      ...cur,
      outputVideo: { id: finalVideo.id, url: finalVideo.url, updatedAt: new Date().toISOString() },
      ...(skipVisualPost ? {} : { rawOutputVideo: { id: rawVideoMeta.id, url: rawVideoMeta.url } }),
      outputThumbnail: thumbMeta ? { id: thumbMeta.id, url: thumbMeta.url } : cur.outputThumbnail,
      qcReport,
    }));

    emit('job.updated', { job: completedJob });
    emit('project.updated', { project: updatedProject });
    return completedJob;
  }

  /** 多镜拼接成片后的收尾：抽缩略图、写 job / project、广播 SSE。 */
  async function finalizeAssembledJob(
    job,
    project,
    finalVideo,
    { stageLabel = '多镜成片已拼接完成，可预览与导出', coverSourcePath = null } = {},
  ) {
    const ffStatus = await ffmpeg.checkAvailable();
    let thumbMeta = null;
    if (ffStatus.available) {
      let cleanCoverSource = coverSourcePath;
      if (!cleanCoverSource) {
        const firstShot = [...(project.shots || [])]
          .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0))
          .find((s) => s.clipMedia?.id);
        if (firstShot?.clipMedia?.id) {
          const shotMeta = await mediaStore.getMeta(firstShot.clipMedia.id);
          if (shotMeta?.filePath) cleanCoverSource = shotMeta.filePath;
        }
      }
      const finalFile = cleanCoverSource ? null : await mediaStore.getMeta(finalVideo.id);
      const sourcePath = cleanCoverSource || finalFile?.filePath;
      if (sourcePath) {
        thumbMeta = await renderProjectThumbnail(project, sourcePath);
      }
    }

    let qcReport = null;
    try {
      const finalFile = await mediaStore.getMeta(finalVideo.id);
      if (finalFile?.filePath) {
        qcReport = await runVideoQc({ videoPath: finalFile.filePath, project, ffmpeg });
      }
    } catch {
      qcReport = null;
    }

    const completedJob = await store.updateJob(job.id, {
      status: 'completed',
      progress: 100,
      stageLabel,
      error: null,
      outputVideo: { id: finalVideo.id, url: finalVideo.url },
      outputThumbnail: thumbMeta ? { id: thumbMeta.id, url: thumbMeta.url } : null,
      qcReport,
    });

    const updatedProject = await store.updateProject(project.id, (cur) => ({
      ...cur,
      outputVideo: { id: finalVideo.id, url: finalVideo.url, updatedAt: new Date().toISOString() },
      outputThumbnail: thumbMeta ? { id: thumbMeta.id, url: thumbMeta.url } : cur.outputThumbnail,
      qcReport,
      shots: (cur.shots || []).map((s) => (
        s.clipMedia?.id && s.clipStatus !== 'done' ? { ...s, clipStatus: 'done', clipError: null } : s
      )),
    }));

    emit('job.updated', { job: completedJob });
    emit('project.updated', { project: updatedProject });
    return completedJob;
  }

  /** 按分镜顺序取出本地素材，调用 ffmpeg 拼成一条成片并入库。 */
  async function assembleShotsToVideo(job, project, { silentProgress = false, filenamePrefix = '' } = {}) {
    const ffStatus = await ffmpeg.checkAvailable();
    if (!ffStatus.available) {
      throw new Error('本机未检测到 ffmpeg，无法拼接多镜成片，请安装 ffmpeg 或改用单镜模式');
    }
    const ordered = [...(project.shots || [])]
      .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
    const activeShots = [];
    const clipPaths = [];
    const shotDurations = [];
    const shotTrims = [];
    for (const shot of ordered) {
      if (!shot.clipMedia?.id) continue;
      const meta = await mediaStore.getMeta(shot.clipMedia.id);
      if (!meta) continue;
      activeShots.push(shot);
      clipPaths.push(meta.filePath);
      shotDurations.push(effectiveShotDuration(shot));
      shotTrims.push({ start: Number(shot.trimStart) || 0, end: shot.trimEnd ?? null });
    }
    if (!clipPaths.length) throw new Error('没有可用的分镜视频素材，无法拼接成片');

    const [caps, probes, voiceMeta, bgmMeta] = await Promise.all([
      ffmpeg.checkCapabilities(),
      Promise.all(clipPaths.map((p) => ffmpeg.probe(p).catch(() => ({ duration: 0 })))),
      job.voiceMediaId ? mediaStore.getMeta(job.voiceMediaId) : Promise.resolve(null),
      job.bgmMediaId ? mediaStore.getMeta(job.bgmMediaId) : Promise.resolve(null),
    ]);
    const effectiveDurations = shotDurations.map((sec, idx) => {
      const actual = Number(probes[idx]?.duration) || 0;
      const trim = shotTrims[idx];
      const trimStart = Math.max(0, Number(trim?.start) || 0);
      const rawEnd = trim?.end !== undefined && trim?.end !== null && trim?.end !== '' ? Number(trim.end) : 0;
      const trimEnd = Number.isFinite(rawEnd) && rawEnd > trimStart ? rawEnd : 0;
      if (trimEnd > trimStart) {
        const clampedEnd = actual > 0 ? Math.min(trimEnd, actual) : trimEnd;
        const clampedStart = Math.min(trimStart, Math.max(0, clampedEnd - 0.2));
        return Math.max(0.2, clampedEnd - clampedStart);
      }
      if (trimStart > 0) {
        const clampedStart = actual > 0 ? Math.min(trimStart, Math.max(0, actual - 0.2)) : trimStart;
        const availAfterStart = actual > 0 ? Math.max(0.2, actual - clampedStart) : 0;
        if (sec > 0) return availAfterStart > 0 ? Math.min(sec, availAfterStart) : sec;
        return availAfterStart;
      }
      return sec > 0 && actual > 0 ? Math.min(sec, actual) : (sec > 0 ? sec : actual);
    });
    const postCfg = normalizePostProduction(project?.postProduction);
    const xfadeApplied = canApplyXfade({
      clipDurations: effectiveDurations,
      transition: postCfg.transition,
      transitionDuration: postCfg.transitionDuration,
      hasXfade: caps.xfade,
    });
    const effectiveTd = xfadeApplied ? postCfg.transitionDuration : 0;
    const estTotal = Math.max(
      1,
      effectiveDurations.reduce((sum, sec) => sum + sec, 0) - effectiveTd * Math.max(0, effectiveDurations.length - 1),
    );
    const dims = RATIO_DIMENSIONS[project.ratio || '9:16'] ?? RATIO_DIMENSIONS['9:16'];
    const post = await preparePostProductionAss(
      { ...project, shots: activeShots },
      {
        totalDuration: estTotal,
        shotDurations: effectiveDurations,
        transitionDuration: effectiveTd,
        width: dims.width,
        height: dims.height,
      },
    );
    const tempOut = join(mediaStore.mediaDirPath(), `multi_${randomUUID().slice(0, 8)}.mp4`);
    let finalVideo;
    try {
      if (!silentProgress) {
        await updateJobProgress(job.id, 90, `正在把 ${clipPaths.length} 段分镜转场拼接并烧录字幕角标...`);
      }
      await ffmpeg.assembleMultiShotVideo({
        clipPaths,
        voicePath: voiceMeta?.filePath ?? null,
        bgmPath: bgmMeta?.filePath ?? null,
        outputPath: tempOut,
        ratio: project.ratio || '9:16',
        shotDurations,
        shotTrims,
        assPath: post.assPath,
        transition: post.cfg.transition,
        transitionDuration: post.cfg.transitionDuration,
        bgmDucking: post.cfg.bgmDucking,
          voiceSpeed: post.cfg.voiceSpeed,
          normalizeLoudness: post.cfg.normalizeLoudness,
      });
      finalVideo = await mediaStore.saveFromLocalPath(tempOut, {
        filename: `${filenamePrefix || project.productName || '带货成片'}.mp4`,
        kind: 'video',
        projectId: project.id,
      });
    } finally {
      await post.cleanup();
      await unlink(tempOut).catch(() => {});
    }
    return finalVideo;
  }

  async function executeJobSubmission(jobId, project, scene, tier, productionMode) {
    if (tier.id === 'real_cut') {
      const clips = project.realClips || [];
      if (!clips.length) {
        throw new Error('「实拍快剪版」需要至少上传 1 段手机实拍视频片段');
      }
      const ffStatus = await ffmpeg.checkAvailable();
      if (!ffStatus.available) {
        throw new Error('本机未检测到 ffmpeg，无法运行「实拍快剪版」，请安装 ffmpeg 或切换 AI 生成档位');
      }
      const clipPaths = [];
      for (const item of clips) {
        const meta = await mediaStore.getMeta(item.id);
        if (meta) clipPaths.push(meta.filePath);
      }
      if (!clipPaths.length) throw new Error('未找到有效的实拍视频文件');

      const { voiceMedia, bgmMedia, voiceText } = await synthesizeProjectAudio(project, scene, jobId);
      const voiceSignature = `${project.voiceId || ''}|${project.voiceEmotion || ''}|${voiceText}`;
      await updateJobProgress(jobId, 75, '正在快速剪辑拼接实拍片段...', {
        voiceMediaId: voiceMedia?.id ?? null,
        voiceText,
        voiceSignature,
        bgmMediaId: bgmMedia?.id ?? null,
      });
      const [caps, clipProbes, voiceMeta, bgmMeta] = await Promise.all([
        ffmpeg.checkCapabilities(),
        Promise.all(clipPaths.map((p) => ffmpeg.probe(p).catch(() => ({ duration: 0 })))),
        voiceMedia ? mediaStore.getMeta(voiceMedia.id) : Promise.resolve(null),
        bgmMedia ? mediaStore.getMeta(bgmMedia.id) : Promise.resolve(null),
      ]);
      const maxDuration = Number(project.duration) || 10;
      const perClipSec = Math.max(2, Math.min(5, maxDuration / clipPaths.length));
      const effectiveDurations = clipProbes.map((pr) => {
        const actual = Number(pr?.duration) || perClipSec;
        return Math.min(perClipSec, actual);
      });
      const postCfg = normalizePostProduction(project?.postProduction);
      const xfadeApplied = canApplyXfade({
        clipDurations: effectiveDurations,
        transition: postCfg.transition,
        transitionDuration: postCfg.transitionDuration,
        hasXfade: caps.xfade,
      });
      const effectiveTd = xfadeApplied ? postCfg.transitionDuration : 0;
      const estRealTotal = Math.max(
        2,
        effectiveDurations.reduce((sum, sec) => sum + sec, 0) - effectiveTd * Math.max(0, effectiveDurations.length - 1),
      );
      const dims = RATIO_DIMENSIONS[project.ratio || '9:16'] ?? RATIO_DIMENSIONS['9:16'];
      const post = await preparePostProductionAss(project, {
        totalDuration: estRealTotal,
        transitionDuration: effectiveTd,
        width: dims.width,
        height: dims.height,
      });
      const tempOut = join(mediaStore.mediaDirPath(), `realcut_${randomUUID().slice(0, 8)}.mp4`);
      let finalVideo;
      try {
        await ffmpeg.concatRealClips({
          clipPaths,
          voicePath: voiceMeta?.filePath ?? null,
          bgmPath: bgmMeta?.filePath ?? null,
          outputPath: tempOut,
          ratio: project.ratio || '9:16',
          maxDuration,
          assPath: post.assPath,
          transition: post.cfg.transition,
          transitionDuration: post.cfg.transitionDuration,
          bgmDucking: post.cfg.bgmDucking,
          voiceSpeed: post.cfg.voiceSpeed,
          normalizeLoudness: post.cfg.normalizeLoudness,
        });
        finalVideo = await mediaStore.saveFromLocalPath(tempOut, {
          filename: `${project.productName || '实拍带货'}.mp4`,
          kind: 'video',
          projectId: project.id,
        });
      } finally {
        await post.cleanup();
        await unlink(tempOut).catch(() => {});
      }
      const job = await store.getJob(jobId);
      await finalizeJobWithVideo(job, project, finalVideo, {
        skipVisualPost: true,
        coverSourcePath: clipPaths[0],
      });
      return;
    }

    if (productionMode === 'multi_shot') {
      await executeMultiShotSubmission(jobId, project, scene, tier);
      return;
    }

    await executeSingleShotSubmission(jobId, project, scene, tier);
  }

  async function executeSingleShotSubmission(jobId, project, scene, tier) {
    await updateJobProgress(jobId, 20, '正在上传商品锁定参考图...');
    const productUrls = await uploadProjectImagesToProvider(project);
    let firstFrameUrl = productUrls[0] || '';
    if (project.lockFrame?.id) {
      const lockUrl = await uploadFrameUrl(project.lockFrame.id);
      if (lockUrl) firstFrameUrl = lockUrl;
    }

    // 仅极速高清版 / 有声旗舰版支持首尾帧；需要首帧存在才能真正走 FL2VA。
    let lastFrameUrl = '';
    let useFirstLast = false;
    const supportsLastFrame = tier.id === 'fast_h3_max' || tier.id === 'flagship_h3';
    if (supportsLastFrame && project.endLockFrame?.id) {
      lastFrameUrl = await uploadFrameUrl(project.endLockFrame.id);
      useFirstLast = Boolean(lastFrameUrl && firstFrameUrl);
    }

    let audioAssets = { voiceMedia: null, bgmMedia: null };
    if (!tier.nativeAudio) {
      audioAssets = await synthesizeProjectAudio(project, scene, jobId);
    }

    await updateJobProgress(jobId, 60, `正在向 ${tier.label} 提交视频生成任务...`);
    const prompt = compileVideoPrompt({
      project,
      scene,
      productDna: project.productDna ?? null,
      workflowOption: project.workflowChoice ?? null,
      tierId: tier.id,
      refCount: productUrls.length,
      useFirstLast,
    });
    const refImgs = firstFrameUrl
      ? [firstFrameUrl, ...productUrls.filter((u) => u !== firstFrameUrl)]
      : productUrls;
    const submitMode = useFirstLast
      ? 'firstLast'
      : (tier.id === 'flagship_h3' && refImgs.length ? 'collection' : 'keyframe');

    const submitted = await matrix.submitVideo({
      model: tier.model,
      prompt,
      duration: Math.min(15, Math.max(4, Number(project.duration) || tier.defaultDuration)),
      resolution: tier.defaultResolution,
      ratio: project.ratio || '9:16',
      mode: submitMode,
      firstFrameUrl,
      lastFrameUrl: useFirstLast ? lastFrameUrl : '',
      referenceImageUrls: refImgs,
    });

    await updateJobProgress(jobId, 68, '云端视频渲染排队中，可关闭弹窗稍后回来查看...', {
      status: 'polling',
      mode: 'single',
      providerTaskId: submitted.taskId,
      providerModel: submitted.model,
      useFirstLast,
      voiceMediaId: audioAssets.voiceMedia?.id ?? null,
      voiceText: audioAssets.voiceText ?? buildVoiceoverText(project.shots),
      voiceSignature: `${project.voiceId || ''}|${project.voiceEmotion || ''}|${audioAssets.voiceText ?? buildVoiceoverText(project.shots)}`,
      bgmMediaId: audioAssets.bgmMedia?.id ?? null,
    });
  }

  async function executeMultiShotSubmission(jobId, project, scene, tier) {
    await updateJobProgress(jobId, 15, '正在准备多镜分镜素材...');
    const shots = [...(project.shots || [])]
      .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
    if (!shots.length) throw new Error('当前项目还没有分镜，请先生成脚本再出片');

    const targets = shots.slice(0, MAX_MULTI_SHOT_CLIPS);
    const productUrls = await uploadProjectImagesToProvider(project);
    let shotRefUrl = await uploadFrameUrl(project.lockFrame?.id);
    if (!shotRefUrl) shotRefUrl = productUrls[0] || '';

    // 多镜拼接时 concat 只保留视频轨，每镜原声会被丢弃，
    // 因此即使旗舰版自带音轨，也要补一条统一配音，避免成片静音。
    const audioAssets = await synthesizeProjectAudio(project, scene, jobId);

    const shotTasks = [];
    for (let i = 0; i < targets.length; i += 1) {
      const shot = targets[i];
      await updateJobProgress(
        jobId,
        20 + Math.round((i / targets.length) * 38),
        `正在提交第 ${shot.order} 镜渲染任务（${i + 1}/${targets.length}）...`,
      );
      const prompt = compileVideoPrompt({
        project,
        scene,
        productDna: project.productDna ?? null,
        workflowOption: project.workflowChoice ?? null,
        tierId: tier.id,
        shot,
        refCount: shotRefUrl ? 1 : 0,
        useFirstLast: false,
      });
      const submitted = await matrix.submitVideo({
        model: tier.model,
        prompt,
        duration: shotSubmitDuration(shot.seconds, tier),
        resolution: tier.defaultResolution,
        ratio: project.ratio || '9:16',
        mode: 'keyframe',
        firstFrameUrl: shotRefUrl,
        referenceImageUrls: shotRefUrl ? [shotRefUrl] : [],
      });
      shotTasks.push({
        shotId: shot.id,
        order: shot.order,
        seconds: shotSubmitDuration(shot.seconds, tier),
        taskId: submitted.taskId,
        model: submitted.model,
        status: 'polling',
        mediaId: null,
        mediaUrl: null,
        error: null,
        attempts: 0,
      });
    }

    const taskByShotId = new Map(shotTasks.map((task) => [task.shotId, task]));
    const updatedProject = await store.updateProject(project.id, (cur) => ({
      ...cur,
      productionMode: 'multi_shot',
      shots: (cur.shots || []).map((s) => {
        const task = taskByShotId.get(s.id);
        if (!task) return s;
        return { ...s, clipStatus: 'polling', clipTaskId: task.taskId, clipError: null };
      }),
    }));
    if (updatedProject) emit('project.updated', { project: updatedProject });

    await updateJobProgress(jobId, 62, `多镜渲染已排队（共 ${shotTasks.length} 镜，逐镜回填）...`, {
      status: 'polling',
      mode: 'multi_shot',
      productionMode: 'multi_shot',
      shotTasks,
      providerTaskId: null,
      providerModel: tier.model,
      voiceMediaId: audioAssets.voiceMedia?.id ?? null,
      voiceText: audioAssets.voiceText ?? buildVoiceoverText(project.shots),
      voiceSignature: `${project.voiceId || ''}|${project.voiceEmotion || ''}|${audioAssets.voiceText ?? buildVoiceoverText(project.shots)}`,
      bgmMediaId: audioAssets.bgmMedia?.id ?? null,
    });
  }

  /** 多镜任务：逐镜轮询 → 回填 clipMedia → 全部完成自动拼接成片。 */
  async function pollMultiShotJob(job) {
    if (disposed) return;
    const project = await store.getProject(job.projectId);
    if (!project) return;

    const tasks = (job.shotTasks || []).map((task) => ({ ...task }));
    let failedMessage = '';

    for (const task of tasks) {
      if (disposed) return;
      if (task.status !== 'polling') continue;
      try {
        const res = await matrix.queryVideo({
          taskId: task.taskId,
          model: task.model || job.providerModel || job.model,
          projectId: job.projectId,
        });
        if (res.state === 'done' && res.media) {
          task.status = 'done';
          task.mediaId = res.media.id;
          task.mediaUrl = res.media.url ?? null;
          task.error = null;
          task.attempts = 0;
        } else {
          task.attempts = 0;
        }
      } catch (err) {
        const message = String(err?.message ?? err);
        const isProviderError = err?.code === 'CONNECTOR_PROVIDER_ERROR';
        task.attempts = Number(task.attempts || 0) + 1;
        if (isProviderError || task.attempts >= MAX_TRANSIENT_QUERY_ATTEMPTS) {
          task.status = 'failed';
          task.error = message;
          failedMessage = failedMessage || `第 ${task.order} 镜生成失败：${message}`;
        } else {
          context.logger?.warn?.('multi_shot_query_retry', { jobId: job.id, order: task.order, message });
        }
      }
    }

    if (!failedMessage && isJobPollExpired(job) && tasks.some((t) => t.status === 'polling')) {
      const timeoutMsg = '云端多镜渲染超时（超过 60 分钟），请重试或单镜重抽';
      for (const t of tasks) if (t.status === 'polling') { t.status = 'failed'; t.error = timeoutMsg; }
      failedMessage = timeoutMsg;
    }

    const taskByShotId = new Map(tasks.map((task) => [task.shotId, task]));
    const updatedProject = await store.updateProject(project.id, (cur) => ({
      ...cur,
      shots: (cur.shots || []).map((s) => {
        const task = taskByShotId.get(s.id);
        if (!task) return s;
        if (task.status === 'done' && task.mediaId) {
          return {
            ...s,
            clipMedia: { id: task.mediaId, url: task.mediaUrl || `/api/media/${task.mediaId}` },
            clipStatus: 'done',
            clipTaskId: null,
            clipError: null,
          };
        }
        if (task.status === 'failed') {
          return { ...s, clipStatus: 'failed', clipError: task.error || '生成失败' };
        }
        return { ...s, clipStatus: 'polling', clipTaskId: task.taskId, clipError: null };
      }),
    }));

    if (failedMessage) {
      const failedJob = await store.updateJob(job.id, {
        status: 'failed',
        progress: 100,
        stageLabel: '多镜生成失败',
        error: failedMessage,
        shotTasks: tasks,
      });
      emit('job.updated', { job: failedJob });
      if (updatedProject) emit('project.updated', { project: updatedProject });
      return;
    }

    const doneCount = tasks.filter((t) => t.status === 'done').length;
    const allDone = tasks.length > 0 && doneCount === tasks.length;
    const progress = allDone ? 84 : Math.min(82, 62 + Math.round((doneCount / Math.max(1, tasks.length)) * 20));
    const savedJob = await updateJobProgress(
      job.id,
      progress,
      allDone ? '全部分镜已生成，正在拼接成片...' : `多镜渲染中（${doneCount}/${tasks.length} 镜已完成）...`,
      { shotTasks: tasks },
    );
    if (updatedProject) emit('project.updated', { project: updatedProject });

    if (!allDone || !updatedProject) return;

    const finalVideo = await assembleShotsToVideo(savedJob, updatedProject);
    await finalizeAssembledJob(savedJob, updatedProject, finalVideo);
  }

  /** 单镜重抽任务：只轮询目标分镜，全部素材齐了自动重新拼接成片。 */
  async function pollRerollJob(job) {
    if (disposed) return;
    const project = await store.getProject(job.projectId);
    if (!project) return;

    async function failRerollTimeout() {
      const timeoutMsg = '单镜重抽超时（超过 30 分钟），请重试';
      const failedJob = await store.updateJob(job.id, {
        status: 'failed',
        progress: 100,
        stageLabel: '单镜重抽超时',
        error: timeoutMsg,
      });
      emit('job.updated', { job: failedJob });
      const updated = await store.updateProject(job.projectId, (cur) => ({
        ...cur,
        shots: (cur.shots || []).map((s) => (
          s.id === job.targetShotId ? { ...s, clipStatus: 'failed', clipError: timeoutMsg } : s
        )),
      }));
      if (updated) emit('project.updated', { project: updated });
    }

    let res;
    try {
      res = await matrix.queryVideo({
        taskId: job.providerTaskId,
        model: job.providerModel || job.model,
        projectId: job.projectId,
      });
    } catch (err) {
      const message = String(err?.message ?? err);
      const attempts = Number(job.queryAttempts || 0) + 1;
      const isProviderError = err?.code === 'CONNECTOR_PROVIDER_ERROR';
      if (isProviderError || attempts >= MAX_TRANSIENT_QUERY_ATTEMPTS) {
        const failedJob = await store.updateJob(job.id, {
          status: 'failed',
          progress: 100,
          stageLabel: '单镜重抽失败',
          error: message,
          queryAttempts: attempts,
        });
        emit('job.updated', { job: failedJob });
        const updated = await store.updateProject(job.projectId, (cur) => ({
          ...cur,
          shots: (cur.shots || []).map((s) => (
            s.id === job.targetShotId ? { ...s, clipStatus: 'failed', clipError: message } : s
          )),
        }));
        if (updated) emit('project.updated', { project: updated });
        return;
      }
      if (isJobPollExpired(job)) {
        await failRerollTimeout();
        return;
      }
      await updateJobProgress(
        job.id,
        Math.min(82, (Number(job.progress) || 68) + 2),
        `单镜重抽查询重试中（${attempts}/${MAX_TRANSIENT_QUERY_ATTEMPTS}）...`,
        { queryAttempts: attempts },
      );
      return;
    }

    if (res.state !== 'done' || !res.media) {
      if (isJobPollExpired(job)) {
        await failRerollTimeout();
        return;
      }
      await updateJobProgress(
        job.id,
        Math.min(82, (Number(job.progress) || 68) + 2),
        `单镜重抽渲染中（${res.providerStatus || 'processing'}）...`,
        { queryAttempts: 0 },
      );
      return;
    }

    const updatedProject = await store.updateProject(project.id, (cur) => ({
      ...cur,
      shots: (cur.shots || []).map((s) => (
        s.id === job.targetShotId
          ? {
              ...s,
              clipMedia: { id: res.media.id, url: res.media.url },
              clipStatus: 'done',
              clipTaskId: null,
              clipError: null,
            }
          : s
      )),
    }));
    if (updatedProject) emit('project.updated', { project: updatedProject });

    const allHaveClips = Boolean(updatedProject?.shots?.length)
      && updatedProject.shots.every((s) => Boolean(s.clipMedia?.id));

    if (!allHaveClips) {
      const completedJob = await store.updateJob(job.id, {
        status: 'completed',
        progress: 100,
        stageLabel: '单镜重抽完成，其余分镜待生成',
        error: null,
      });
      emit('job.updated', { job: completedJob });
      return;
    }

    const finalVideo = await assembleShotsToVideo(job, updatedProject);
    await finalizeAssembledJob(job, updatedProject, finalVideo, {
      stageLabel: '单镜重抽完成，成片已重新拼接',
    });
  }

  async function regenerateSingleShotUnlocked(projectId, shotId, { tier: tierInput } = {}) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });

    const shots = Array.isArray(project.shots) ? project.shots : [];
    const shot = shots.find((s) => s.id === shotId);
    if (!shot) throw Object.assign(new Error(`分镜 ${shotId} 不存在`), { code: 'NOT_FOUND' });

    const tierId = tierInput || project.tier || 'token_plan';
    const tier = VIDEO_TIERS.find((t) => t.id === tierId) ?? VIDEO_TIERS[0];
    if (tier.id === 'real_cut') {
      throw Object.assign(
        new Error('「实拍快剪版」不支持单镜重抽，请切换为 AI 生成档位后再重抽'),
        { code: 'INVALID_ARGUMENTS' },
      );
    }

    const scenes = await loadScenes();
    const scene = scenes.find((s) => s.id === project.sceneId) ?? scenes[0];
    const latestJob = project.latestJobId ? await store.getJob(project.latestJobId) : null;

    const currentVoiceText = buildVoiceoverText(project.shots);
    const voiceSignature = `${project.voiceId || ''}|${project.voiceEmotion || ''}|${currentVoiceText}`;
    const canReuseVoice = Boolean(latestJob?.voiceMediaId)
      && latestJob?.voiceText === currentVoiceText
      && (!latestJob?.voiceSignature || latestJob.voiceSignature === voiceSignature);

    const jobId = `job_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    const job = await store.saveJob({
      id: jobId,
      projectId,
      tier: tier.id,
      model: tier.model,
      mode: 'single_shot_reroll',
      productionMode: 'multi_shot',
      targetShotId: shot.id,
      status: 'running',
      progress: 10,
      stageLabel: `正在提交第 ${shot.order} 镜重抽任务...`,
      providerTaskId: null,
      providerModel: null,
      error: null,
      fallbackSuggested: false,
      shotTasks: [],
      voiceMediaId: canReuseVoice ? latestJob.voiceMediaId : null,
      voiceText: canReuseVoice ? currentVoiceText : '',
      voiceSignature,
      bgmMediaId: latestJob?.bgmMediaId ?? null,
      outputVideo: null,
      outputThumbnail: null,
    });
    await store.updateProject(projectId, (cur) => ({ ...cur, tier: tier.id, latestJobId: jobId }));
    emit('job.updated', { job });

    const markedProject = await store.updateProject(projectId, (cur) => ({
      ...cur,
      shots: (cur.shots || []).map((s) => (
        s.id === shot.id ? { ...s, clipStatus: 'polling', clipTaskId: null, clipError: null } : s
      )),
    }));
    if (markedProject) emit('project.updated', { project: markedProject });

    void (async () => {
      const productUrls = await uploadProjectImagesToProvider(project);
      let refUrl = await uploadFrameUrl(project.lockFrame?.id);
      if (!refUrl) refUrl = productUrls[0] || '';

      let voiceMediaId = job.voiceMediaId ?? null;
      let voiceText = job.voiceText || '';
      let bgmMediaId = job.bgmMediaId ?? null;
      if (!voiceMediaId) {
        const synth = await synthesizeProjectAudio(project, scene, jobId, { skipBgm: Boolean(bgmMediaId) });
        voiceMediaId = synth.voiceMedia?.id ?? null;
        voiceText = synth.voiceText || currentVoiceText;
        bgmMediaId = bgmMediaId ?? synth.bgmMedia?.id ?? null;
      }

      const prompt = compileVideoPrompt({
        project,
        scene,
        productDna: project.productDna ?? null,
        workflowOption: project.workflowChoice ?? null,
        tierId: tier.id,
        shot,
        refCount: refUrl ? 1 : 0,
        useFirstLast: false,
      });
      const submitted = await matrix.submitVideo({
        model: tier.model,
        prompt,
        duration: shotSubmitDuration(shot.seconds, tier),
        resolution: tier.defaultResolution,
        ratio: project.ratio || '9:16',
        mode: 'keyframe',
        firstFrameUrl: refUrl,
        referenceImageUrls: refUrl ? [refUrl] : [],
      });

      await updateJobProgress(jobId, 68, '单镜重抽渲染排队中...', {
        status: 'polling',
        providerTaskId: submitted.taskId,
        providerModel: submitted.model,
        voiceMediaId,
        voiceText,
        voiceSignature,
        bgmMediaId,
      });
      const afterSubmit = await store.updateProject(projectId, (cur) => ({
        ...cur,
        shots: (cur.shots || []).map((s) => (
          s.id === shot.id ? { ...s, clipStatus: 'polling', clipTaskId: submitted.taskId, clipError: null } : s
        )),
      }));
      if (afterSubmit) emit('project.updated', { project: afterSubmit });
    })().catch(async (err) => {
      const message = String(err?.message ?? err);
      const failedJob = await store.updateJob(jobId, {
        status: 'failed',
        progress: 100,
        stageLabel: '单镜重抽提交失败',
        error: message,
      });
      emit('job.updated', { job: failedJob });
      const updated = await store.updateProject(projectId, (cur) => ({
        ...cur,
        shots: (cur.shots || []).map((s) => (
          s.id === shot.id ? { ...s, clipStatus: 'failed', clipError: message } : s
        )),
      }));
      if (updated) emit('project.updated', { project: updated });
    });

    return { job, project: markedProject ?? project };
  }

  async function reassembleMultiShotUnlocked(projectId) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });

    const shots = Array.isArray(project.shots) ? project.shots : [];
    if (!shots.length) {
      throw Object.assign(new Error('当前项目还没有分镜，请先生成脚本'), { code: 'INVALID_ARGUMENTS' });
    }
    const missing = shots.filter((s) => !s.clipMedia?.id);
    if (missing.length) {
      throw Object.assign(
        new Error(`还有 ${missing.length} 镜没有生成视频（第 ${missing.map((s) => s.order).join('、')} 镜），请先生成或重抽再拼接`),
        { code: 'INVALID_ARGUMENTS' },
      );
    }

    const scenes = await loadScenes();
    const scene = scenes.find((s) => s.id === project.sceneId) ?? scenes[0];
    const latestJob = project.latestJobId ? await store.getJob(project.latestJobId) : null;
    const tierId = project.tier || 'token_plan';
    const tier = VIDEO_TIERS.find((t) => t.id === tierId) ?? VIDEO_TIERS[0];

    const currentVoiceText = buildVoiceoverText(project.shots);
    const voiceSignature = `${project.voiceId || ''}|${project.voiceEmotion || ''}|${currentVoiceText}`;
    const canReuseVoice = Boolean(latestJob?.voiceMediaId)
      && latestJob?.voiceText === currentVoiceText
      && (!latestJob?.voiceSignature || latestJob.voiceSignature === voiceSignature);

    const jobId = `job_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    const job = await store.saveJob({
      id: jobId,
      projectId,
      tier: tier.id,
      model: 'local-ffmpeg',
      mode: 'reassemble',
      productionMode: 'multi_shot',
      status: 'running',
      progress: 20,
      stageLabel: '正在重新合成配音与背景音乐...',
      providerTaskId: null,
      error: null,
      fallbackSuggested: false,
      shotTasks: [],
      voiceMediaId: canReuseVoice ? latestJob.voiceMediaId : null,
      voiceText: canReuseVoice ? currentVoiceText : '',
      voiceSignature,
      bgmMediaId: latestJob?.bgmMediaId ?? null,
      outputVideo: null,
      outputThumbnail: null,
    });
    await store.updateProject(projectId, (cur) => ({ ...cur, latestJobId: jobId }));
    emit('job.updated', { job });

    void (async () => {
      let voiceMediaId = job.voiceMediaId ?? null;
      let voiceText = job.voiceText || '';
      let bgmMediaId = job.bgmMediaId ?? null;
      if (!voiceMediaId) {
        const synth = await synthesizeProjectAudio(project, scene, jobId, { skipBgm: Boolean(bgmMediaId) });
        voiceMediaId = synth.voiceMedia?.id ?? null;
        voiceText = synth.voiceText || currentVoiceText;
        bgmMediaId = bgmMediaId ?? synth.bgmMedia?.id ?? null;
      }
      const jobWithAudio = await store.updateJob(jobId, {
        voiceMediaId,
        voiceText,
        voiceSignature,
        bgmMediaId,
        progress: 60,
        stageLabel: '正在拼接最新分镜成片...',
      });
      emit('job.updated', { job: jobWithAudio });

      const finalVideo = await assembleShotsToVideo(jobWithAudio, project);
      await finalizeAssembledJob(jobWithAudio, project, finalVideo, {
        stageLabel: '成片已重新拼接，可预览与导出',
      });
    })().catch(async (err) => {
      const failedJob = await store.updateJob(jobId, {
        status: 'failed',
        progress: 100,
        stageLabel: '重新拼接失败',
        error: String(err?.message ?? err),
      });
      emit('job.updated', { job: failedJob });
    });

    const currentProject = await store.getProject(projectId);
    return { job, project: currentProject ?? project };
  }

  async function pollPendingJobsOnce() {
    if (disposed || pollingBusy) return;
    pollingBusy = true;
    try {
      const jobs = await store.listJobs();
      const pending = jobs.filter((j) => j.status === 'polling');
      for (const job of pending) {
        if (disposed) break;
        try {
          if (job.mode === 'multi_shot') {
            await pollMultiShotJob(job);
            continue;
          }
          if (job.mode === 'single_shot_reroll') {
            await pollRerollJob(job);
            continue;
          }
          if (!job.providerTaskId) continue;

          // 原有单镜任务轮询逻辑：先查云端，未完成且超过轮询窗口才判超时，避免重启误杀已完成任务。
          const res = await matrix.queryVideo({
            taskId: job.providerTaskId,
            model: job.providerModel || job.model,
            projectId: job.projectId,
          });
          if (disposed) break;
          if (res.state === 'done' && res.media) {
            const project = await store.getProject(job.projectId);
            if (!project) continue;
            const voiceMedia = job.voiceMediaId ? await mediaStore.getMeta(job.voiceMediaId) : null;
            const bgmMedia = job.bgmMediaId ? await mediaStore.getMeta(job.bgmMediaId) : null;
            await finalizeJobWithVideo(job, project, res.media, { voiceMedia, bgmMedia });
          } else if (isJobPollExpired(job)) {
            const failedJob = await store.updateJob(job.id, {
              status: 'failed',
              progress: 100,
              stageLabel: '生成超时',
              error: '云端视频渲染超时（超过 30 分钟），请重试',
            });
            emit('job.updated', { job: failedJob });
          } else {
            const nextProg = Math.min(82, (Number(job.progress) || 68) + 2);
            await updateJobProgress(job.id, nextProg, `云端渲染中（${res.providerStatus || 'processing'}）...`, { queryAttempts: 0 });
          }
        } catch (err) {
          if (disposed) break;
          const message = String(err?.message ?? err);
          const attempts = Number(job.queryAttempts || 0) + 1;
          const isProviderError = err?.code === 'CONNECTOR_PROVIDER_ERROR';
          if (isProviderError || attempts >= MAX_TRANSIENT_QUERY_ATTEMPTS) {
            const failedJob = await store.updateJob(job.id, {
              status: 'failed',
              progress: 100,
              stageLabel: '生成失败',
              error: message,
              queryAttempts: attempts,
            });
            emit('job.updated', { job: failedJob });
          } else if (isJobPollExpired(job)) {
            const failedJob = await store.updateJob(job.id, {
              status: 'failed',
              progress: 100,
              stageLabel: '生成超时',
              error: '云端视频渲染超时（超过 30 分钟），请重试',
              queryAttempts: attempts,
            });
            emit('job.updated', { job: failedJob });
          } else {
            await updateJobProgress(
              job.id,
              Math.min(82, (Number(job.progress) || 68) + 1),
              `云端查询重试中（${attempts}/${MAX_TRANSIENT_QUERY_ATTEMPTS}）...`,
              { queryAttempts: attempts },
            );
          }
        }
      }
    } finally {
      pollingBusy = false;
    }
  }

  async function restore() {
    disposed = false;
    // Clean up orphaned `running` jobs interrupted by process restart so UI never stays stuck.
    const jobs = await store.listJobs();
    const orphaned = jobs.filter((j) => j.status === 'running');
    for (const job of orphaned) {
      const failedJob = await store.updateJob(job.id, {
        status: 'failed',
        progress: 100,
        stageLabel: '服务重启中断',
        error: '服务重启导致该任务中断，请点击重新生成',
      });
      if (failedJob) emit('job.updated', { job: failedJob });
      if (job.projectId) {
        const cleanedProject = await store.updateProject(job.projectId, (cur) => ({
          ...cur,
          shots: (cur.shots || []).map((s) => (
            s.clipStatus === 'polling' && !s.clipTaskId
              ? { ...s, clipStatus: 'idle', clipError: null }
              : s
          )),
        }));
        if (cleanedProject) emit('project.updated', { project: cleanedProject });
      }
    }

    const resumedAt = new Date().toISOString();
    for (const job of jobs.filter((j) => j.status === 'polling')) {
      await store.updateJob(job.id, { pollResumedAt: resumedAt });
    }

    if (!pollTimer) {
      pollTimer = setInterval(() => {
        if (!disposed) void pollPendingJobsOnce();
      }, VIDEO_POLL_MS);
    }
    // Kick one non-blocking poll soon after restart so pending jobs resume immediately.
    if (bootTimer) clearTimeout(bootTimer);
    bootTimer = setTimeout(() => {
      bootTimer = null;
      if (!disposed) void pollPendingJobsOnce();
    }, 800);
    bootTimer.unref?.();
  }

  function dispose() {
    disposed = true;
    if (bootTimer) {
      clearTimeout(bootTimer);
      bootTimer = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    for (const res of sseClients) {
      try {
        res.end();
      } catch {
        // Ignore SSE close errors.
      }
    }
    sseClients.clear();
  }

  function startVideoGeneration(projectId, options = {}) {
    return withProjectStartLock(projectId, () => startVideoGenerationUnlocked(projectId, options));
  }

  function regenerateSingleShot(projectId, shotId, opts = {}) {
    return withProjectStartLock(projectId, () => regenerateSingleShotUnlocked(projectId, shotId, opts));
  }


  /** 阶段二：分镜拖拽/上下移重排 */
  async function reorderShots(projectId, shotIds) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });
    const shots = Array.isArray(project.shots) ? project.shots : [];
    if (!Array.isArray(shotIds) || shotIds.length !== shots.length) {
      throw Object.assign(new Error('shotIds 必须包含项目全部分镜 ID'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const byId = new Map(shots.map((s) => [s.id, s]));
    const seen = new Set();
    const reordered = [];
    for (const sid of shotIds) {
      const id = String(sid || '');
      if (seen.has(id) || !byId.has(id)) {
        throw Object.assign(new Error(`无效或重复的分镜 ID：${id}`), { code: 'INVALID_ARGUMENTS', status: 400 });
      }
      seen.add(id);
      reordered.push(normalizeShot(byId.get(id), reordered.length));
    }
    const paced = applyPacing(reordered);
    const saved = await store.updateProject(projectId, (cur) => ({
      ...cur,
      shots: paced.shots,
      pacing: paced.pacing,
    }));
    emit('project.updated', { project: saved });
    return saved;
  }

  /** 阶段二：单镜入点/出点轻量裁剪 */
  async function trimShot(projectId, shotId, { trimStart = 0, trimEnd = null } = {}) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });
    const shots = Array.isArray(project.shots) ? project.shots : [];
    if (!shots.some((s) => s.id === shotId)) {
      throw Object.assign(new Error(`分镜 ${shotId} 不存在`), { code: 'NOT_FOUND' });
    }
    const start = Number(trimStart ?? 0);
    if (!Number.isFinite(start) || start < 0) {
      throw Object.assign(new Error('裁剪入点 trimStart 必须为非负数字'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const end = trimEnd === null || trimEnd === undefined || trimEnd === '' ? null : Number(trimEnd);
    if (end !== null && (!Number.isFinite(end) || end <= start)) {
      throw Object.assign(new Error('裁剪出点 trimEnd 必须大于入点 trimStart'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const nextShots = shots.map((s, idx) => (
      s.id === shotId ? normalizeShot({ ...s, trimStart: start, trimEnd: end }, idx) : normalizeShot(s, idx)
    ));
    const paced = applyPacing(nextShots);
    const saved = await store.updateProject(projectId, (cur) => ({
      ...cur,
      shots: paced.shots,
      pacing: paced.pacing,
    }));
    emit('project.updated', { project: saved });
    return saved;
  }

  /** 阶段二：一键基于已有视频/分镜批量生成多版「黄金 3 秒 Hook」A/B 测款成片 */
  async function generateAbHookVariantsUnlocked(projectId, { hookIndices } = {}) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });

    const ffStatus = await ffmpeg.checkAvailable();
    if (!ffStatus.available) {
      throw Object.assign(new Error('本机未检测到 ffmpeg，无法批量生成 Hook A/B 测款变体'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const hooks = Array.isArray(project.hooks) ? project.hooks.filter(Boolean) : [];
    if (!hooks.length) {
      throw Object.assign(new Error('当前项目没有可用的黄金 3 秒开头文案'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }

    const shots = Array.isArray(project.shots) ? project.shots : [];
    const orderedShots = [...shots].sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
    const hasAllMultiClips = orderedShots.length > 0 && orderedShots.every((s) => Boolean(s.clipMedia?.id));
    const realClipPaths = [];
    if (project.tier === 'real_cut' && Array.isArray(project.realClips)) {
      for (const item of project.realClips) {
        const meta = item?.id ? await mediaStore.getMeta(item.id) : null;
        if (meta?.filePath) realClipPaths.push(meta.filePath);
      }
    }
    const hasRealClips = project.tier === 'real_cut' && realClipPaths.length > 0;
    const cleanSingleId = project.rawOutputVideo?.id || null;
    const legacySingleId = project.outputVideo?.id || null;
    if (!hasAllMultiClips && !hasRealClips && !cleanSingleId && !legacySingleId) {
      throw Object.assign(
        new Error('请先生成至少一条成片或完成全部分镜素材后，再一键批量生成 Hook A/B 测款成片'),
        { code: 'INVALID_ARGUMENTS', status: 400 },
      );
    }

    const requested = Array.isArray(hookIndices) && hookIndices.length
      ? hookIndices.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0 && n < hooks.length)
      : hooks.slice(0, 3).map((_, idx) => idx);
    const indices = [...new Set(requested)].slice(0, 3);
    if (!indices.length) {
      throw Object.assign(new Error('hookIndices 参数无效，未匹配到可用开头'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }

    const scenes = await loadScenes();
    const scene = scenes.find((s) => s.id === project.sceneId) ?? scenes[0];
    const latestJob = project.latestJobId ? await store.getJob(project.latestJobId) : null;

    const jobId = `job_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    const job = await store.saveJob({
      id: jobId,
      projectId,
      tier: project.tier || 'token_plan',
      model: 'local-ffmpeg-ab',
      mode: 'ab_variants',
      productionMode: hasAllMultiClips ? 'multi_shot' : 'single',
      status: 'running',
      progress: 10,
      stageLabel: `正在批量生成 ${indices.length} 版黄金 3 秒 A/B 测款成片...`,
      providerTaskId: null,
      error: null,
      fallbackSuggested: false,
      shotTasks: [],
      voiceMediaId: null,
      bgmMediaId: latestJob?.bgmMediaId ?? null,
      outputVideo: null,
      outputThumbnail: null,
    });
    await store.updateProject(projectId, (cur) => ({ ...cur, latestJobId: jobId }));
    emit('job.updated', { job });

    void (async () => {
      const variants = [];
      const bgmMediaId = job.bgmMediaId ?? null;
      const bgmMeta = bgmMediaId ? await mediaStore.getMeta(bgmMediaId) : null;
      const dims = RATIO_DIMENSIONS[project.ratio || '9:16'] ?? RATIO_DIMENSIONS['9:16'];

      for (let pos = 0; pos < indices.length; pos += 1) {
        const hookIdx = indices[pos];
        const variantTag = String.fromCharCode(65 + pos);
        const rawHook = String(hooks[hookIdx] || '').trim();
        const cleanHook = rawHook.replace(/^[^：:]{1,12}[：:]\s*"?|"?$/g, '').trim() || rawHook;
        await updateJobProgress(
          jobId,
          15 + Math.round((pos / indices.length) * 75),
          `正在合成 A/B 版本 ${variantTag}（${pos + 1}/${indices.length}）：${cleanHook.slice(0, 14)}...`,
        );

        const variantShots = orderedShots.map((s, idx) => (
          idx === 0 ? { ...s, voiceover: cleanHook } : { ...s }
        ));
        const variantProject = {
          ...project,
          selectedHookIndex: hookIdx,
          shots: variantShots,
          postProduction: normalizePostProduction({
            ...(project.postProduction || {}),
            coverTitle: cleanHook.slice(0, 20),
          }),
        };

        let voiceMedia = null;
        const voiceText = buildVoiceoverText(variantShots);
        if (voiceText) {
          try {
            voiceMedia = await matrix.synthesizeSpeech({
              text: voiceText,
              voiceId: project.voiceId || 'male-qn-qingse',
              emotion: project.voiceEmotion || scene.defaultVoiceEmotion || 'happy',
              projectId: project.id,
            });
          } catch (err) {
            context.logger?.warn?.('ab_variant_tts_skip', { variantTag, message: err?.message });
          }
        }

        let variantVideo = null;
        let coverSourcePath = null;
        if (hasAllMultiClips) {
          variantVideo = await assembleShotsToVideo(
            { ...job, voiceMediaId: voiceMedia?.id ?? null, bgmMediaId },
            variantProject,
            { silentProgress: true, filenamePrefix: `${project.productName || '带货成片'}_Hook${variantTag}` },
          );
          const firstMeta = orderedShots[0]?.clipMedia?.id ? await mediaStore.getMeta(orderedShots[0].clipMedia.id) : null;
          coverSourcePath = firstMeta?.filePath ?? null;
        } else if (hasRealClips) {
          const voiceMeta = voiceMedia ? await mediaStore.getMeta(voiceMedia.id) : null;
          const [caps, clipProbes] = await Promise.all([
            ffmpeg.checkCapabilities(),
            Promise.all(realClipPaths.map((p) => ffmpeg.probe(p).catch(() => ({ duration: 0 })))),
          ]);
          const maxDuration = Number(project.duration) || 10;
          const perClipSec = Math.max(2, Math.min(5, maxDuration / realClipPaths.length));
          const effectiveDurations = clipProbes.map((pr) => Math.min(perClipSec, Number(pr?.duration) || perClipSec));
          const postCfg = normalizePostProduction(variantProject.postProduction);
          const xfadeApplied = canApplyXfade({
            clipDurations: effectiveDurations,
            transition: postCfg.transition,
            transitionDuration: postCfg.transitionDuration,
            hasXfade: caps.xfade,
          });
          const effectiveTd = xfadeApplied ? postCfg.transitionDuration : 0;
          const estTotal = Math.max(
            2,
            effectiveDurations.reduce((sum, sec) => sum + sec, 0) - effectiveTd * Math.max(0, effectiveDurations.length - 1),
          );
          const post = await preparePostProductionAss(variantProject, {
            totalDuration: estTotal,
            transitionDuration: effectiveTd,
            width: dims.width,
            height: dims.height,
          });
          const tempOut = join(mediaStore.mediaDirPath(), `ab_real_${variantTag}_${randomUUID().slice(0, 6)}.mp4`);
          try {
            await ffmpeg.concatRealClips({
              clipPaths: realClipPaths,
              voicePath: voiceMeta?.filePath ?? null,
              bgmPath: bgmMeta?.filePath ?? null,
              outputPath: tempOut,
              ratio: project.ratio || '9:16',
              maxDuration,
              assPath: post.assPath,
              transition: post.cfg.transition,
              transitionDuration: post.cfg.transitionDuration,
              bgmDucking: post.cfg.bgmDucking,
          voiceSpeed: post.cfg.voiceSpeed,
          normalizeLoudness: post.cfg.normalizeLoudness,
            });
            variantVideo = await mediaStore.saveFromLocalPath(tempOut, {
              filename: `${project.productName || '带货成片'}_Hook${variantTag}.mp4`,
              kind: 'video',
              projectId: project.id,
            });
          } finally {
            await post.cleanup();
            await unlink(tempOut).catch(() => {});
          }
          coverSourcePath = realClipPaths[0];
        } else {
          const singleId = cleanSingleId || legacySingleId;
          const baseMeta = await mediaStore.getMeta(singleId);
          if (!baseMeta) throw new Error('找不到基础成片视频文件');
          const voiceMeta = voiceMedia ? await mediaStore.getMeta(voiceMedia.id) : null;
          let post = { cfg: normalizePostProduction(variantProject.postProduction), assPath: null, cleanup: async () => {} };
          if (cleanSingleId) {
            const baseProbe = await ffmpeg.probe(baseMeta.filePath).catch(() => ({ width: 0, height: 0, duration: 0 }));
            post = await preparePostProductionAss(variantProject, {
              totalDuration: baseProbe.duration || Number(project.duration) || 8,
              width: baseProbe.width || dims.width,
              height: baseProbe.height || dims.height,
            });
            coverSourcePath = baseMeta.filePath;
          }
          const tempOut = join(mediaStore.mediaDirPath(), `ab_${variantTag}_${randomUUID().slice(0, 6)}.mp4`);
          try {
            await ffmpeg.muxVideoWithAudio({
              videoPath: baseMeta.filePath,
              voicePath: voiceMeta?.filePath ?? null,
              bgmPath: bgmMeta?.filePath ?? null,
              outputPath: tempOut,
              assPath: post.assPath,
              bgmDucking: post.cfg.bgmDucking,
          voiceSpeed: post.cfg.voiceSpeed,
          normalizeLoudness: post.cfg.normalizeLoudness,
            });
            variantVideo = await mediaStore.saveFromLocalPath(tempOut, {
              filename: `${project.productName || '带货成片'}_Hook${variantTag}.mp4`,
              kind: 'video',
              projectId: project.id,
            });
          } finally {
            await post.cleanup();
            await unlink(tempOut).catch(() => {});
          }
        }

        const finalFile = await mediaStore.getMeta(variantVideo.id);
        const thumbSource = coverSourcePath || finalFile?.filePath;
        const thumbMeta = thumbSource ? await renderProjectThumbnail(variantProject, thumbSource) : null;
        variants.push({
          id: `ab_${variantTag.toLowerCase()}_${hookIdx}`,
          variantTag,
          label: `版本 ${variantTag}`,
          hookIndex: hookIdx,
          hookText: cleanHook,
          video: { id: variantVideo.id, url: variantVideo.url },
          thumbnail: thumbMeta ? { id: thumbMeta.id, url: thumbMeta.url } : null,
          createdAt: new Date().toISOString(),
        });
      }

      const completedJob = await store.updateJob(jobId, {
        status: 'completed',
        progress: 100,
        stageLabel: `已生成 ${variants.length} 版 Hook A/B 测款成片，可对比下载`,
        outputVideo: variants[0]?.video ?? null,
        outputThumbnail: variants[0]?.thumbnail ?? null,
      });
      const updatedProject = await store.updateProject(projectId, (cur) => ({
        ...cur,
        abVariants: variants,
      }));
      emit('job.updated', { job: completedJob });
      if (updatedProject) emit('project.updated', { project: updatedProject });
    })().catch(async (err) => {
      const failedJob = await store.updateJob(jobId, {
        status: 'failed',
        progress: 100,
        stageLabel: 'A/B 测款成片生成失败',
        error: String(err?.message ?? err),
      });
      emit('job.updated', { job: failedJob });
    });

    const currentProject = await store.getProject(projectId);
    return { job, project: currentProject ?? project };
  }

  function reassembleMultiShot(projectId) {
    return withProjectStartLock(projectId, () => reassembleMultiShotUnlocked(projectId));
  }

  function generateAbHookVariants(projectId, opts = {}) {
    return withProjectStartLock(projectId, () => generateAbHookVariantsUnlocked(projectId, opts));
  }

  const ASSET_TYPES = new Set(['product', 'model', 'brand']);

  async function collectProtectedMediaIds({ excludeProjectId = '', excludeAssetId = '' } = {}) {
    const [projects, assets] = await Promise.all([store.listProjects(), store.listAssets()]);
    const protectedIds = new Set();
    const addId = (id) => {
      const clean = String(id || '').trim();
      if (clean) protectedIds.add(clean);
    };

    for (const p of projects) {
      if (!p || p.id === excludeProjectId) continue;
      for (const m of (p.productMedia || [])) addId(m?.id);
      addId(p.lockFrame?.id);
      addId(p.endLockFrame?.id);
      addId(p.referenceVideo?.id);
      for (const c of (p.realClips || [])) addId(c?.id);
      for (const s of (p.shots || [])) addId(s?.clipMedia?.id);
      addId(p.outputVideo?.id);
      addId(p.rawOutputVideo?.id);
      addId(p.outputThumbnail?.id);
      for (const v of (p.abVariants || [])) {
        addId(v?.video?.id);
        addId(v?.thumbnail?.id);
      }
      for (const r of (p.ratioExports || [])) {
        addId(r?.video?.id);
      }
    }

    for (const a of assets) {
      if (!a || a.id === excludeAssetId) continue;
      const pl = a.payload || {};
      for (const m of (pl.productMedia || [])) addId(m?.id);
      addId(pl.lockFrame?.id);
    }
    return protectedIds;
  }

  async function cloneMediaItem(item, ownerTag) {
    if (!item || typeof item !== 'object' || !item.id) return item ?? null;
    const cloned = await mediaStore.cloneMedia(item.id, { projectId: ownerTag });
    return cloned ? { ...item, ...cloned } : item;
  }

  async function deleteProject(projectId) {
    const ok = await store.deleteProject(projectId);
    if (ok) {
      const protectedIds = await collectProtectedMediaIds({ excludeProjectId: projectId });
      await mediaStore.deleteByProject(projectId, protectedIds).catch(() => {});
    }
    return ok;
  }

  async function listAssets(type = '') {
    const clean = String(type || '').trim().toLowerCase();
    return store.listAssets(ASSET_TYPES.has(clean) ? clean : '');
  }

  async function saveAsset(input = {}) {
    const type = String(input.type || 'product').trim().toLowerCase();
    if (!ASSET_TYPES.has(type)) {
      throw Object.assign(new Error('资产类型仅支持 product / model / brand'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const sourceProject = input.projectId ? await store.getProject(input.projectId) : null;
    const id = String(input.id || '').trim() || `asset_${type}_${Date.now().toString(36)}_${randomUUID().slice(0, 5)}`;
    const assetOwner = `asset:${id}`;

    let payload = {};
    let defaultName = '';
    if (type === 'product') {
      const productName = String(input.productName ?? sourceProject?.productName ?? '').trim();
      defaultName = productName || '未命名商品资产';
      const rawMedia = Array.isArray(input.productMedia) ? input.productMedia : (sourceProject?.productMedia || []);
      const rawLock = input.lockFrame ?? sourceProject?.lockFrame ?? null;
      const clonedMedia = await Promise.all(rawMedia.map((m) => cloneMediaItem(m, assetOwner)));
      const clonedLock = rawLock ? await cloneMediaItem(rawLock, assetOwner) : null;
      payload = {
        productName,
        sellingPoints: Array.isArray(input.sellingPoints) ? input.sellingPoints : (sourceProject?.sellingPoints || []),
        targetAudience: String(input.targetAudience ?? sourceProject?.targetAudience ?? '').trim(),
        productMedia: clonedMedia.filter(Boolean),
        productDna: input.productDna ?? sourceProject?.productDna ?? null,
        lockFrame: clonedLock,
      };
    } else if (type === 'model') {
      defaultName = String(input.name || input.modelName || '专属出镜人设').trim();
      const rawLock = input.lockFrame ?? sourceProject?.lockFrame ?? null;
      const clonedLock = rawLock ? await cloneMediaItem(rawLock, assetOwner) : null;
      payload = {
        voiceId: String(input.voiceId ?? sourceProject?.voiceId ?? 'male-qn-qingse').trim(),
        voiceEmotion: String(input.voiceEmotion ?? sourceProject?.voiceEmotion ?? 'happy').trim(),
        style: String(input.style ?? sourceProject?.style ?? '真实种草').trim(),
        appearanceNotes: String(input.appearanceNotes ?? sourceProject?.modelAppearanceNotes ?? '').trim(),
        lockFrame: clonedLock,
      };
    } else {
      defaultName = String(input.name || input.brandName || '品牌视觉规范').trim();
      payload = {
        targetPlatform: normalizePlatform(input.targetPlatform || sourceProject?.targetPlatform || 'douyin'),
        postProduction: normalizePostProduction(input.postProduction ?? sourceProject?.postProduction ?? {}),
        hashtags: Array.isArray(input.hashtags) ? input.hashtags : (sourceProject?.publishCopy?.hashtags || []),
      };
    }

    const saved = await store.saveAsset({
      id,
      type,
      name: String(input.name || defaultName).trim(),
      payload,
    });
    emit('assets.updated', { assets: await store.listAssets() });
    return saved;
  }

  async function deleteAsset(assetId) {
    const ok = await store.deleteAsset(assetId);
    if (ok) {
      const protectedIds = await collectProtectedMediaIds({ excludeAssetId: assetId });
      await mediaStore.deleteByProject(`asset:${assetId}`, protectedIds).catch(() => {});
      emit('assets.updated', { assets: await store.listAssets() });
    }
    return ok;
  }

  async function applyAssetToProject(projectId, assetId) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });
    const asset = await store.getAsset(assetId);
    if (!asset) throw Object.assign(new Error('资产不存在'), { code: 'NOT_FOUND' });

    const p = asset.payload || {};
    const patch = {};
    if (asset.type === 'product') {
      if (p.productName) {
        patch.productName = p.productName;
        const scenes = await loadScenes();
        const sceneName = (scenes.find((s) => s.id === project.sceneId) ?? scenes[0])?.name || '带货';
        patch.title = `${p.productName} · ${sceneName}`;
      }
      if (Array.isArray(p.sellingPoints) && p.sellingPoints.length) patch.sellingPoints = p.sellingPoints;
      if (p.targetAudience) patch.targetAudience = p.targetAudience;
      if (Array.isArray(p.productMedia) && p.productMedia.length) patch.productMedia = p.productMedia;
      if (p.productDna) patch.productDna = p.productDna;
      if (p.lockFrame) patch.lockFrame = p.lockFrame;
    } else if (asset.type === 'model') {
      if (p.voiceId) patch.voiceId = p.voiceId;
      if (p.voiceEmotion) patch.voiceEmotion = p.voiceEmotion;
      if (p.style) patch.style = p.style;
      if (p.appearanceNotes) patch.modelAppearanceNotes = p.appearanceNotes;
      if (p.lockFrame) patch.lockFrame = p.lockFrame;
    } else if (asset.type === 'brand') {
      if (p.targetPlatform) patch.targetPlatform = normalizePlatform(p.targetPlatform);
      if (p.postProduction) {
        patch.postProduction = normalizePostProduction({
          ...(project.postProduction || {}),
          ...p.postProduction,
        });
      }
      if (Array.isArray(p.hashtags) && p.hashtags.length) {
        patch.publishCopy = {
          ...(project.publishCopy || {}),
          hashtags: p.hashtags,
        };
      }
    }

    const updated = await updateScript(projectId, patch);
    return { project: updated, asset };
  }

  /** v2.1：口播配音试听（不创建生成任务，直接返回临时音频供试听） */
  async function previewVoiceover({ text = '', voiceId = 'male-qn-qingse', voiceEmotion = '', emotion = '', voiceSpeed = 1.0, projectId = null } = {}) {
    const cleanText = String(text ?? '').trim();
    if (!cleanText) {
      throw Object.assign(new Error('请先输入试听口播台词'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    let media = await matrix.synthesizeSpeech({
      text: cleanText.slice(0, 120),
      voiceId: String(voiceId || 'male-qn-qingse').trim(),
      emotion: String(voiceEmotion || emotion || 'happy').trim(),
      projectId: projectId || null,
    });
    const speedNum = Number(voiceSpeed);
    const speed = Number.isFinite(speedNum) ? Math.max(0.8, Math.min(1.4, speedNum)) : 1.0;
    if (Math.abs(speed - 1.0) >= 0.02 && media?.id) {
      try {
        const [ffAvail, caps, srcMeta] = await Promise.all([
          ffmpeg.checkAvailable(),
          ffmpeg.checkCapabilities(),
          mediaStore.getMeta(media.id),
        ]);
        if (ffAvail.available && caps.atempo && srcMeta?.filePath) {
          const tempOut = join(mediaStore.mediaDirPath(), `preview_${speed.toFixed(2)}x_${randomUUID().slice(0, 6)}.wav`);
          try {
            await ffmpeg.applyAudioSpeed({ audioPath: srcMeta.filePath, outputPath: tempOut, voiceSpeed: speed });
            media = await mediaStore.saveFromLocalPath(tempOut, {
              filename: `preview_${speed.toFixed(2)}x.wav`,
              kind: 'audio',
              projectId: projectId || null,
            });
          } finally {
            await unlink(tempOut).catch(() => {});
          }
        }
      } catch (err) {
        context.logger?.warn?.('tts_preview_speed_fallback', { message: err?.message });
      }
    }
    return { ok: true, media, audio: media };
  }

  /** v2.1：免重跑云端视频，基于已有原始视频/分镜秒级重渲染后期（字幕/角标/封面/配音/语速/响度） */
  async function rerenderPostProductionUnlocked(projectId, options = {}) {
    let project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });

    const ffStatus = await ffmpeg.checkAvailable();
    if (!ffStatus.available) {
      throw Object.assign(new Error('本机未检测到 ffmpeg，无法执行秒级重渲染后期'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }

    const prevVoiceId = String(project.voiceId || '');
    const prevVoiceEmotion = String(project.voiceEmotion || '');
    const voiceExplicitlyChanged = (
      (options.voiceId !== undefined && String(options.voiceId).trim() !== prevVoiceId)
      || (options.voiceEmotion !== undefined && String(options.voiceEmotion).trim() !== prevVoiceEmotion)
    );

    const patch = {};
    if (options.postProduction && typeof options.postProduction === 'object') {
      patch.postProduction = normalizePostProduction({
        ...(project.postProduction || {}),
        ...options.postProduction,
      });
    }
    if (options.voiceId) patch.voiceId = String(options.voiceId).trim();
    if (options.voiceEmotion) patch.voiceEmotion = String(options.voiceEmotion).trim();
    if (options.includeBgm !== undefined) patch.includeBgm = Boolean(options.includeBgm);
    if (Object.keys(patch).length) {
      project = await updateScript(projectId, patch);
    }

    const shots = Array.isArray(project.shots) ? project.shots : [];
    const orderedShots = [...shots].sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
    const hasAllMultiClips = orderedShots.length > 0 && orderedShots.every((s) => Boolean(s.clipMedia?.id));
    const realClipPaths = [];
    if (project.tier === 'real_cut' && Array.isArray(project.realClips)) {
      for (const item of project.realClips) {
        const meta = item?.id ? await mediaStore.getMeta(item.id) : null;
        if (meta?.filePath) realClipPaths.push(meta.filePath);
      }
    }
    const hasRealClips = project.tier === 'real_cut' && realClipPaths.length > 0;
    const baseVideoId = project.rawOutputVideo?.id || project.outputVideo?.id || null;
    if (!hasAllMultiClips && !hasRealClips && !baseVideoId) {
      throw Object.assign(new Error('请先生成至少一条成片或完成分镜素材后，再使用秒级重渲染后期'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }

    const scenes = await loadScenes();
    const scene = scenes.find((s) => s.id === project.sceneId) ?? scenes[0];
    const latestJob = project.latestJobId ? await store.getJob(project.latestJobId) : null;
    const currentVoiceText = buildVoiceoverText(project.shots);
    const voiceSignature = `${project.voiceId || ''}|${project.voiceEmotion || ''}|${currentVoiceText}`;
    let canReuseVoice = false;
    if (options.reSynthesizeVoice === true) {
      canReuseVoice = false;
    } else if (options.reSynthesizeVoice === false) {
      canReuseVoice = Boolean(latestJob?.voiceMediaId)
        && !voiceExplicitlyChanged
        && (!latestJob?.voiceText || latestJob.voiceText === currentVoiceText)
        && (!latestJob?.voiceSignature || latestJob.voiceSignature === voiceSignature);
    } else {
      canReuseVoice = Boolean(latestJob?.voiceMediaId)
        && !voiceExplicitlyChanged
        && latestJob?.voiceText === currentVoiceText
        && (!latestJob?.voiceSignature || latestJob.voiceSignature === voiceSignature);
    }

    const jobId = `job_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    const job = await store.saveJob({
      id: jobId,
      projectId,
      tier: project.tier || 'token_plan',
      model: 'local-ffmpeg-post',
      mode: 'rerender_post',
      productionMode: hasAllMultiClips ? 'multi_shot' : 'single',
      status: 'running',
      progress: 15,
      stageLabel: '正在准备音频与后期配置（无需重跑云端视频）...',
      providerTaskId: null,
      error: null,
      fallbackSuggested: false,
      shotTasks: [],
      voiceMediaId: canReuseVoice ? latestJob.voiceMediaId : null,
      voiceText: canReuseVoice ? currentVoiceText : '',
      voiceSignature,
      bgmMediaId: project.includeBgm === false ? null : (latestJob?.bgmMediaId ?? null),
      outputVideo: null,
      outputThumbnail: null,
    });
    await store.updateProject(projectId, (cur) => ({ ...cur, latestJobId: jobId }));
    emit('job.updated', { job });

    void (async () => {
      let voiceMediaId = job.voiceMediaId ?? null;
      let voiceText = job.voiceText || '';
      let bgmMediaId = job.bgmMediaId ?? null;
      const needVoice = !voiceMediaId && Boolean(currentVoiceText);
      const needBgm = project.includeBgm !== false && !bgmMediaId && Boolean(scene.bgmMood);
      if (needVoice || needBgm) {
        const synth = await synthesizeProjectAudio(project, scene, jobId, {
          skipVoice: !needVoice,
          skipBgm: !needBgm,
        });
        if (needVoice) {
          voiceMediaId = synth.voiceMedia?.id ?? null;
          voiceText = synth.voiceText || currentVoiceText;
        }
        if (needBgm) {
          bgmMediaId = synth.bgmMedia?.id ?? null;
        }
      }
      const jobWithAudio = await store.updateJob(jobId, {
        voiceMediaId,
        voiceText,
        voiceSignature,
        bgmMediaId,
        progress: 65,
        stageLabel: '正在本地秒级重烧字幕、角标与封面卡...',
      });
      emit('job.updated', { job: jobWithAudio });

      if (hasAllMultiClips) {
        const finalVideo = await assembleShotsToVideo(jobWithAudio, project);
        await finalizeAssembledJob(jobWithAudio, project, finalVideo, {
          stageLabel: '后期已秒级重渲染完成，可预览与导出',
        });
        return;
      }

      if (hasRealClips) {
        const voiceMeta = voiceMediaId ? await mediaStore.getMeta(voiceMediaId) : null;
        const bgmMeta = bgmMediaId ? await mediaStore.getMeta(bgmMediaId) : null;
        const [caps, clipProbes] = await Promise.all([
          ffmpeg.checkCapabilities(),
          Promise.all(realClipPaths.map((fp) => ffmpeg.probe(fp).catch(() => ({ duration: 0 })))),
        ]);
        const maxDuration = Number(project.duration) || 10;
        const perClipSec = Math.max(2, Math.min(5, maxDuration / realClipPaths.length));
        const effectiveDurations = clipProbes.map((pr) => Math.min(perClipSec, Number(pr?.duration) || perClipSec));
        const postCfg = normalizePostProduction(project?.postProduction);
        const xfadeApplied = canApplyXfade({
          clipDurations: effectiveDurations,
          transition: postCfg.transition,
          transitionDuration: postCfg.transitionDuration,
          hasXfade: caps.xfade,
        });
        const effectiveTd = xfadeApplied ? postCfg.transitionDuration : 0;
        const estRealTotal = Math.max(
          2,
          effectiveDurations.reduce((sum, sec) => sum + sec, 0) - effectiveTd * Math.max(0, effectiveDurations.length - 1),
        );
        const dims = RATIO_DIMENSIONS[project.ratio || '9:16'] ?? RATIO_DIMENSIONS['9:16'];
        const post = await preparePostProductionAss(project, {
          totalDuration: estRealTotal,
          transitionDuration: effectiveTd,
          width: dims.width,
          height: dims.height,
        });
        const tempOut = join(mediaStore.mediaDirPath(), `post_real_${randomUUID().slice(0, 8)}.mp4`);
        let finalVideo;
        try {
          await ffmpeg.concatRealClips({
            clipPaths: realClipPaths,
            voicePath: voiceMeta?.filePath ?? null,
            bgmPath: bgmMeta?.filePath ?? null,
            outputPath: tempOut,
            ratio: project.ratio || '9:16',
            maxDuration,
            assPath: post.assPath,
            transition: post.cfg.transition,
            transitionDuration: post.cfg.transitionDuration,
            bgmDucking: post.cfg.bgmDucking,
            voiceSpeed: post.cfg.voiceSpeed,
            normalizeLoudness: post.cfg.normalizeLoudness,
          });
          finalVideo = await mediaStore.saveFromLocalPath(tempOut, {
            filename: `${project.productName || '实拍带货'}.mp4`,
            kind: 'video',
            projectId: project.id,
          });
        } finally {
          await post.cleanup();
          await unlink(tempOut).catch(() => {});
        }
        await finalizeJobWithVideo(jobWithAudio, project, finalVideo, {
          skipVisualPost: true,
          coverSourcePath: realClipPaths[0],
        });
        return;
      }

      const rawMeta = await mediaStore.getMeta(baseVideoId);
      if (!rawMeta) throw new Error('找不到原始视频文件，无法重渲染后期');
      const voiceMeta = voiceMediaId ? await mediaStore.getMeta(voiceMediaId) : null;
      const bgmMeta = bgmMediaId ? await mediaStore.getMeta(bgmMediaId) : null;
      await finalizeJobWithVideo(
        jobWithAudio,
        project,
        { id: rawMeta.id, url: rawMeta.url },
        { voiceMedia: voiceMeta, bgmMedia: bgmMeta },
      );
    })().catch(async (err) => {
      const failedJob = await store.updateJob(jobId, {
        status: 'failed',
        progress: 100,
        stageLabel: '秒级重渲染后期失败',
        error: String(err?.message ?? err),
      });
      emit('job.updated', { job: failedJob });
    });

    const latestProject = await store.getProject(projectId);
    return { ok: true, job, project: latestProject ?? project };
  }

  function rerenderPostProduction(projectId, options = {}) {
    return withProjectStartLock(projectId, () => rerenderPostProductionUnlocked(projectId, options));
  }

  /** v2.1：多平台画幅一键转码（9:16 / 1:1 / 16:9，支持高斯模糊背景填充或居中裁切） */
  async function transcodeProjectRatio(projectId, { ratio = '1:1', fitMode = 'blur_pad' } = {}) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });
    if (!RATIO_DIMENSIONS[ratio]) {
      throw Object.assign(new Error('目标画幅仅支持 9:16、1:1 或 16:9'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const cleanFit = fitMode === 'crop' ? 'crop' : 'blur_pad';
    const sourceId = project.outputVideo?.id || project.rawOutputVideo?.id;
    if (!sourceId) {
      throw Object.assign(new Error('请先生成成片后再进行多画幅转码'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const ffStatus = await ffmpeg.checkAvailable();
    if (!ffStatus.available) {
      throw Object.assign(new Error('本机未检测到 ffmpeg，无法执行多画幅转码'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const sourceMeta = await mediaStore.getMeta(sourceId);
    if (!sourceMeta) throw Object.assign(new Error('找不到成片文件'), { code: 'NOT_FOUND' });

    const safeRatio = ratio.replace(':', 'x');
    const tempOut = join(mediaStore.mediaDirPath(), `ratio_${safeRatio}_${randomUUID().slice(0, 6)}.mp4`);
    let savedVideo;
    try {
      await ffmpeg.transcodeAspectRatio({
        videoPath: sourceMeta.filePath,
        outputPath: tempOut,
        ratio,
        fitMode: cleanFit,
      });
      savedVideo = await mediaStore.saveFromLocalPath(tempOut, {
        filename: `${project.productName || '带货成片'}_${safeRatio}.mp4`,
        kind: 'video',
        projectId: project.id,
      });
    } finally {
      await unlink(tempOut).catch(() => {});
    }

    const exportItem = {
      id: `ratio_${safeRatio}_${cleanFit}`,
      ratio,
      fitMode: cleanFit,
      video: { id: savedVideo.id, url: savedVideo.url },
      createdAt: new Date().toISOString(),
    };
    const updated = await store.updateProject(projectId, (cur) => {
      const existing = Array.isArray(cur.ratioExports) ? cur.ratioExports : [];
      const filtered = existing.filter((e) => !(e.ratio === ratio && e.fitMode === cleanFit));
      return {
        ...cur,
        ratioExports: [exportItem, ...filtered],
      };
    });
    emit('project.updated', { project: updated });
    return { ok: true, project: updated, exportItem, ratioExport: exportItem };
  }

  /** v2.1：一键打包零依赖投放交付包 ZIP（成片 + A/B 变体 + 多画幅 + 封面 + SRT 字幕 + 发布文案） */
  async function exportDeliveryBundle(projectId) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });

    const entries = [];
    const safeBase = String(project.productName || project.title || 'commerce-bundle')
      .replace(/[\\/:*?"<>|\r\n]+/g, '_')
      .trim()
      .slice(0, 40) || 'commerce-bundle';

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

    await appendMedia(project.outputVideo?.id, `01_主成片_${safeBase}.mp4`);
    await appendMedia(project.outputThumbnail?.id, `02_封面卡_${safeBase}.jpg`);

    for (const v of (project.abVariants || [])) {
      const tag = String(v.variantTag || 'A').replace(/[^A-Za-z0-9_-]/g, '');
      await appendMedia(v?.video?.id, `ab_variants/Hook_${tag}_${safeBase}.mp4`);
      await appendMedia(v?.thumbnail?.id, `ab_variants/Hook_${tag}_封面.jpg`);
    }

    for (const r of (project.ratioExports || [])) {
      const tag = String(r.ratio || '1:1').replace(':', 'x');
      await appendMedia(r?.video?.id, `ratio_exports/${safeBase}_${tag}_${r.fitMode || 'blur_pad'}.mp4`);
    }

    const cues = buildSubtitleCues(project, { totalDuration: Number(project.duration) || 8 });
    const srtText = generateSrtDocument(cues);
    if (srtText) {
      entries.push({ name: 'subtitles.srt', data: srtText, compress: true });
    }

    const copyText = buildPublishCopyText(project);
    entries.push({ name: 'publish-copy.txt', data: copyText, compress: true });

    const manifest = {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      projectId: project.id,
      title: project.title,
      productName: project.productName,
      targetPlatform: project.targetPlatform || 'douyin',
      ratio: project.ratio || '9:16',
      compliance: project.compliance || null,
      files: entries.map((e) => e.name),
    };
    entries.push({ name: 'manifest.json', data: JSON.stringify(manifest, null, 2), compress: true });

    const buffer = createZipBuffer(entries);
    return {
      filename: `${safeBase}_投放交付包.zip`,
      buffer,
      entryNames: entries.map((e) => e.name),
    };
  }

  /** 对已生成成片手动或重新执行自动化质检并回写 project.qcReport。 */
  async function runProjectQc(projectId) {
    const project = await store.getProject(projectId);
    if (!project) {
      const err = new Error('未找到对应的带货项目');
      err.status = 404;
      throw err;
    }
    if (!project.outputVideo?.id) {
      const err = new Error('当前项目尚未生成成片，无法执行质检');
      err.status = 400;
      throw err;
    }
    const meta = await mediaStore.getMeta(project.outputVideo.id);
    if (!meta?.filePath) {
      const err = new Error('未找到成片本地文件，请重新生成成片后再质检');
      err.status = 404;
      throw err;
    }
    const qcReport = await runVideoQc({ videoPath: meta.filePath, project, ffmpeg });
    const updated = await store.updateProject(projectId, (cur) => ({
      ...cur,
      qcReport,
    }));
    emit('project.updated', { project: updated });
    return { project: updated, qcReport };
  }

  return {
    loadScenes,
    loadPresets,
    subscribeSse,
    emit,
    createProject,
    deleteProject,
    analyzeProduct,
    applyCreativePitch,
    analyzeReferenceVideo,
    generateScript,
    updateScript,
    fixProjectCompliance,
    generateLockFrame,
    startVideoGeneration,
    regenerateSingleShot,
    reassembleMultiShot,
    reorderShots,
    trimShot,
    generateAbHookVariants,
    listAssets,
    saveAsset,
    deleteAsset,
    applyAssetToProject,
    previewVoiceover,
    rerenderPostProduction,
    transcodeProjectRatio,
    exportDeliveryBundle,
    runProjectQc,
    pollPendingJobsOnce,
    restore,
    dispose,
  };
}
