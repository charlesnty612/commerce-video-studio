import { randomUUID } from 'node:crypto';

import { autoFixComplianceText, checkComplianceText, loadComplianceRules, normalizeComplianceConfig, normalizePlatform } from '../compliance.mjs';
import {
  buildCreativePitches,
  buildDeterministicProductDna,
  buildSceneWorkflowScript,
} from '../creative-engine.mjs';
import { isUnderstandTimeout } from '../ffmpeg.mjs';
import { normalizeIpAvatar } from '../ip-avatar.mjs';
import { normalizePostProduction } from '../post-production.mjs';
import {
  MAX_PROJECT_SHOTS,
  applyPacing,
  buildCombinedScriptText,
  describeMatrixText,
  normalizeProductionMode,
  normalizeShot,
  pickWorkflowOption,
} from './helpers.mjs';
import { buildViralDnaPromptLines } from '../viral-dna.mjs';

/** 把卖点输入规范化为字符串数组：支持数组，或按换行 / 顿号 / 逗号拆分的字符串；其余返回 null 表示忽略。 */
function parseSellingPointsInput(value) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item ?? '').trim()).filter(Boolean);
  }
  if (typeof value === 'string') {
    return value.split(/[\r\n,，、]+/).map((item) => item.trim()).filter(Boolean);
  }
  return null;
}

/** 把卖点安全拼成文本：数组用分隔符连接，字符串原样返回，其余返回空串（兼容存量非数组数据）。 */
function sellingPointsText(value, sep = '、') {
  if (Array.isArray(value)) return value.map((item) => String(item ?? '').trim()).filter(Boolean).join(sep);
  return typeof value === 'string' ? value.trim() : '';
}

const PROJECT_TIER_IDS = new Set(['token_plan', 'fast_h3_max', 'fast_hd', 'flagship_h3', 'real_cut', 'real_only']);
const PROJECT_RATIO_PATTERN = /^\d{1,2}:\d{1,2}$/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 媒体引用只接受带非空 id 的对象，避免畸形 payload 污染持久化快照。 */
function normalizeMediaRef(value) {
  if (!isPlainObject(value)) return null;
  const id = String(value.id ?? '').trim();
  if (!id) return null;
  return { ...value, id };
}

function normalizeMediaRefList(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => normalizeMediaRef(item)).filter(Boolean);
}

function normalizeStringList(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item ?? '').trim()).filter(Boolean);
}

function normalizePublishCopyPatch(value, current) {
  const base = isPlainObject(current) ? current : {};
  const src = isPlainObject(value) ? value : base;
  return {
    title: String(src.title ?? base.title ?? '').trim(),
    hashtags: normalizeStringList(src.hashtags ?? base.hashtags).slice(0, 30),
    cta: String(src.cta ?? base.cta ?? '').trim(),
  };
}

/** IP 形象补丁入口归一化：先清洗媒体引用，再交给 normalizeIpAvatar 收敛字段与默认值。 */
function normalizeIpAvatarPatch(value) {
  const safe = { ...value };
  for (const key of ['avatarMedia', 'lockFrame', 'secondaryPoseMedia', 'voiceSampleMedia']) {
    if (safe[key] !== undefined) safe[key] = normalizeMediaRef(safe[key]);
  }
  if (Array.isArray(safe.sourcePhotos)) {
    safe.sourcePhotos = normalizeMediaRefList(safe.sourcePhotos).slice(0, 4);
  }
  if (isPlainObject(safe.posePack)) {
    const pack = {};
    for (const [poseKey, media] of Object.entries(safe.posePack)) {
      const ref = normalizeMediaRef(media);
      if (ref) pack[poseKey] = ref;
    }
    safe.posePack = pack;
  } else if (safe.posePack !== undefined) {
    safe.posePack = {};
  }
  return normalizeIpAvatar(safe);
}

/** 基于最终写入的最新项目状态同步重算合规，保证 compliance 与落库文案始终一致。 */
function withCompliance(next, rules) {
  next.compliance = checkComplianceText(buildCombinedScriptText(next), rules, {
    platform: normalizePlatform(next.targetPlatform || 'douyin'),
    ...normalizeComplianceConfig(next.complianceConfig),
  });
  return next;
}

/**
 * 投影会被 generateScript 结果整组覆盖的分镜字段，用于保存前并发修改签名比对。
 * 先经 normalizeShot 补齐默认字段，避免测试 / 旧数据缺少 clip* 字段与并发 updateScript 归一化后的形状不一致而误报冲突。
 */
function signatureShots(base) {
  const shots = Array.isArray(base?.shots) ? base.shots : [];
  return shots.map((shot, idx) => {
    const normalized = normalizeShot(shot, idx);
    return {
      id: normalized.id,
      order: normalized.order,
      role: normalized.role,
      seconds: normalized.seconds,
      trimStart: normalized.trimStart,
      trimEnd: normalized.trimEnd,
      visualCn: normalized.visualCn,
      cameraHint: normalized.cameraHint,
      voiceover: normalized.voiceover,
      onScreenText: normalized.onScreenText,
      clipMedia: normalized.clipMedia,
      clipSource: normalized.clipSource,
      clipStatus: normalized.clipStatus,
      clipTaskId: normalized.clipTaskId,
      clipError: normalized.clipError,
    };
  });
}

/**
 * 项目创建、商品多图视觉解读、创意企划套用、爆款参考拉片复刻、脚本生成与合规修复处理器（v3.0 拆分）。
 */
export function createScriptHandlers({
  context,
  store,
  mediaStore,
  matrix,
  uploader,
  ffmpeg,
  loadScenes,
  loadPresets,
  evaluateCompliance,
  runAgentJson,
  emit,
}) {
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
    const inputSellingPoints = parseSellingPointsInput(input.sellingPoints);
    const presetSellingPoints = parseSellingPointsInput(preset?.sampleSellingPoints) ?? [];
    const sellingPoints = inputSellingPoints && inputSellingPoints.length
      ? inputSellingPoints
      : presetSellingPoints;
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
      campaignId: String(input.campaignId ?? '').trim() || null,
      campaignName: String(input.campaignName ?? '').trim() || null,
      complianceConfig: normalizeComplianceConfig(input.complianceConfig),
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
      `商品：${project.productName || '精选好物'}；卖点：${sellingPointsText(project.sellingPoints) || '实用高性价比'}；人群：${project.targetAudience || '普通消费者'}`,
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
      return withCompliance(next, complianceRules);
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
    const patchFields = {
      sceneId: scene.id,
      workflowChoice,
      productionMode: mode,
      selectedPitchId: draft.selectedPitchId,
      hooks: script.hooks,
      shots: paced.shots,
      pacing: paced.pacing,
      publishCopy: script.publishCopy,
      ...(mode === 'multi_shot' ? { duration: Math.max(1, Math.round(paced.pacing.totalSeconds)) } : {}),
    };
    const rules = await loadComplianceRules(context.pluginRoot);
    const saved = await store.updateProject(projectId, (cur) => withCompliance({ ...cur, ...patchFields }, rules));
    if (!saved) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });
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
    const point1 = parseSellingPointsInput(project.sellingPoints)?.[0] || '核心卖点';
    const agentPrompt = [
      '请把下面这条爆款参考视频的节奏结构，改写成适合用户自家商品的「爆款复刻分镜方案」（纯中文大白话 JSON）：',
      `自家商品：${product}`,
      `核心卖点：${sellingPointsText(project.sellingPoints) || point1}`,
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
    const parsedShots = Array.isArray(parsed?.shots) ? parsed.shots : [];
    const warnings = [];
    let agentShots = parsedShots;
    if (parsedShots.length > MAX_PROJECT_SHOTS) {
      agentShots = parsedShots.slice(0, MAX_PROJECT_SHOTS);
      warnings.push(`参考视频拆解返回了 ${parsedShots.length} 个分镜，已按项目上限截断为 ${MAX_PROJECT_SHOTS} 个`);
    }
    const rawShots = agentShots.length >= 2
      ? agentShots.map((s, idx) => ({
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

    const buildRemixProject = (cur) => {
      const previousShots = Array.isArray(cur.shots) ? cur.shots : [];
      const shots = rawShots.map((shot, idx) => normalizeShot({
        ...shot,
        id: previousShots[idx]?.id || `shot_${idx + 1}`,
        clipMedia: previousShots[idx]?.clipMedia ?? null,
        clipStatus: previousShots[idx]?.clipStatus ?? 'idle',
        clipTaskId: previousShots[idx]?.clipTaskId ?? null,
        clipError: previousShots[idx]?.clipError ?? null,
      }, idx));
      const paced = applyPacing(shots);
      return {
        ...cur,
        mode: 'remix',
        referenceBreakdown: { summary, rawVision: breakdownText },
        hooks,
        selectedHookIndex: 0,
        shots: paced.shots,
        pacing: paced.pacing,
      };
    };
    const rules = await loadComplianceRules(context.pluginRoot);
    const updated = await store.updateProject(projectId, (cur) => withCompliance(buildRemixProject(cur), rules));
    if (!updated) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });
    emit('project.updated', { project: updated });
    return { ...updated, warnings };
  }

  async function generateScript(projectId, overrides = {}) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });

    const scenes = await loadScenes();
    /** 基于项目快照与本次 overrides 计算脚本生成上下文及输入签名，用于保存前检测并发修改。 */
    const buildGenerationContext = (base) => {
      const sceneId = overrides.sceneId || base.sceneId;
      const scene = scenes.find((s) => s.id === sceneId) ?? scenes[0];
      const workflowChoice = pickWorkflowOption(scene, overrides.workflowOptionId || base.workflowChoice?.optionId);
      const productionMode = normalizeProductionMode(overrides.productionMode)
        || normalizeProductionMode(base.productionMode)
        || normalizeProductionMode(scene.recommendedProductionMode)
        || 'single';
      // 卖点统一规范化为字符串数组：overrides 优先，回退项目值，再回退空数组。
      const sellingPoints = parseSellingPointsInput(overrides.sellingPoints)
        ?? parseSellingPointsInput(base.sellingPoints)
        ?? [];
      const merged = {
        ...base,
        sceneId: scene.id,
        productName: overrides.productName ?? base.productName,
        sellingPoints,
        targetAudience: overrides.targetAudience ?? base.targetAudience,
        duration: Number(overrides.duration ?? base.duration) || scene.defaultDuration || 6,
        style: overrides.style ?? base.style,
        selectedHookIndex: Number(overrides.hookIndex ?? base.selectedHookIndex ?? 0),
        workflowChoice,
        productionMode,
      };
      const signature = JSON.stringify({
        sceneId: scene.id,
        productName: merged.productName ?? null,
        sellingPoints,
        targetAudience: merged.targetAudience ?? null,
        duration: merged.duration,
        style: merged.style ?? null,
        selectedHookIndex: merged.selectedHookIndex,
        workflowOptionId: workflowChoice?.optionId ?? workflowChoice?.id ?? null,
        productionMode,
        productDna: merged.productDna ?? null,
        viralDnaApplied: merged.viralDnaApplied ?? null,
        // 以下字段会被 patchFields 整组覆盖，必须纳入签名，避免并发修改被生成结果静默覆盖。
        // hooks / publishCopy 直接来自 ...base（与 merged 相同）；pacing 由并发 updateScript 重算，不纳入签名。
        hooks: Array.isArray(base?.hooks) ? base.hooks : [],
        publishCopy: base?.publishCopy ?? null,
        shots: signatureShots(base),
      });
      return { scene, workflowChoice, productionMode, sellingPoints, merged, signature };
    };
    const initial = buildGenerationContext(project);
    const { scene, workflowChoice, productionMode, sellingPoints, merged } = initial;

    // 引擎底盘：保证不同场景 / 玩法出来的是真正差异化的分镜，并自动按 4.2 字/秒控字数。
    const script = buildSceneWorkflowScript({
      project: merged,
      scene,
      productDna: merged.productDna ?? null,
      workflowOption: workflowChoice,
      productionMode,
      hookIndex: merged.selectedHookIndex,
    });

    const viralDnaLines = buildViralDnaPromptLines(merged.viralDnaApplied);
    const agentPrompt = [
      `请为抖音/小红书/视频号带货新手策划一个「${scene.name}」场景短视频方案（${merged.duration}秒，风格：${merged.style}）。`,
      `商品名称：${merged.productName || '精选好物'}`,
      `核心卖点：${sellingPointsText(merged.sellingPoints) || '实用高性价比'}`,
      `目标人群：${merged.targetAudience || '普通消费者'}`,
      `玩法参考：${workflowChoice?.label || scene.name}（${workflowChoice?.toneHint || '自然口语'}，${workflowChoice?.cameraStyle || '常规运镜'}）`,
      ...viralDnaLines,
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

    const patchFields = {
      sceneId: scene.id,
      productName: merged.productName,
      sellingPoints: parseSellingPointsInput(merged.sellingPoints) ?? [],
      targetAudience: merged.targetAudience,
      duration: productionMode === 'multi_shot'
        ? Math.max(1, Math.round(paced.pacing.totalSeconds))
        : merged.duration,
      style: merged.style,
      selectedHookIndex: merged.selectedHookIndex,
      workflowChoice,
      productionMode,
      hooks,
      shots: paced.shots,
      publishCopy,
      pacing: paced.pacing,
    };
    const rules = await loadComplianceRules(context.pluginRoot);
    const saved = await store.updateProject(projectId, (cur) => {
      if (buildGenerationContext(cur).signature !== initial.signature) {
        throw Object.assign(new Error('生成脚本期间项目内容已被修改，请重新生成'), { code: 'CONFLICT', status: 409 });
      }
      return withCompliance({ ...cur, ...patchFields }, rules);
    });
    if (!saved) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });
    emit('project.updated', { project: saved });
    return saved;
  }

  /**
   * 基于最新项目记录构造脚本更新结果：只覆盖本次 patch 涉及的字段。
   * - `shots` 默认按 id 增量编辑已有分镜（缺 id 的项按位置对应扣除 `deletedShotIds` 后剩余分镜的同下标）；未知 id 一律忽略，
   *   不新增也不复活分镜。删除分镜须传 `deletedShotIds`，新增走 `addShot`，排序走 `reorderShots`。
   * - 分镜编辑只接受 role / seconds / visualCn / cameraHint / voiceover / onScreenText 六个字段；
   *   trimStart / trimEnd / order / clip* 等并发维护字段一律保留 cur 的最新值。
   * - `replaceShots: true` 仅供内部整体替换场景使用（cloneWinnerProject 克隆爆款分镜、addShot 追加最新分镜列表）：
   *   按补丁列表整体替换分镜并保留已有 clip 状态。
   */
  function buildScriptUpdate(cur, patch = {}, { enforceShotLimit = false, replaceShots = false } = {}) {
    const currentShots = Array.isArray(cur.shots) ? cur.shots : [];
    // 只限制把分镜数增加后超过上限的提交，允许把历史超限项目逐步删减到 8 镜以内。
    if (enforceShotLimit && Array.isArray(patch.shots)
      && patch.shots.length > MAX_PROJECT_SHOTS
      && patch.shots.length > currentShots.length) {
      throw Object.assign(new Error('单个项目最多支持 8 个分镜'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }

    const CLIENT_EDITABLE_PROJECT_FIELDS = new Set([
      'title',
      'productName',
      'sellingPoints',
      'targetAudience',
      'priceTag',
      'offerTag',
      'style',
      'sceneId',
      'workflowOptionId',
      'mode',
      'productionMode',
      'tier',
      'duration',
      'ratio',
      'targetPlatform',
      'productMedia',
      'referenceVideo',
      'realClips',
      'lockFrame',
      'endLockFrame',
      'modelAppearanceNotes',
      'hooks',
      'selectedHookIndex',
      'publishCopy',
      'voiceId',
      'voiceEmotion',
      'voiceSpeed',
      'includeBgm',
      'postProduction',
      'complianceConfig',
      'ipAvatar',
    ]);
    const INTERNAL_CLONE_FIELDS = new Set(['clonedFromProjectId', 'clonedWinningVariant']);
    const STRING_FIELDS = new Set([
      'title', 'productName', 'targetAudience', 'priceTag', 'offerTag', 'style',
      'sceneId', 'workflowOptionId', 'modelAppearanceNotes', 'voiceId', 'voiceEmotion',
    ]);
    const patchRest = {};
    if (patch && typeof patch === 'object') {
      for (const [key, value] of Object.entries(patch)) {
        if (key === 'shots' || key === 'deletedShotIds') continue;
        if (CLIENT_EDITABLE_PROJECT_FIELDS.has(key) || (replaceShots && INTERNAL_CLONE_FIELDS.has(key))) {
          patchRest[key] = value;
        }
      }
    }
    // 白名单内的字段在写入口统一做类型与范围清洗：非法/畸形值直接忽略（保留 cur），嵌套结构逐项归一化。
    const sanitized = {};
    for (const [key, value] of Object.entries(patchRest)) {
      if (INTERNAL_CLONE_FIELDS.has(key)) {
        sanitized[key] = value;
      } else if (STRING_FIELDS.has(key)) {
        sanitized[key] = String(value ?? '').trim();
      } else if (key === 'mode') {
        if (value === 'product' || value === 'remix') sanitized.mode = value;
      } else if (key === 'productionMode') {
        const mode = normalizeProductionMode(value);
        if (mode) sanitized.productionMode = mode;
      } else if (key === 'tier') {
        const tier = String(value ?? '').trim();
        if (PROJECT_TIER_IDS.has(tier)) sanitized.tier = tier;
      } else if (key === 'duration') {
        const n = Number(value);
        if (Number.isFinite(n)) sanitized.duration = Math.max(1, Math.min(180, Math.round(n)));
      } else if (key === 'ratio') {
        const ratio = String(value ?? '').trim();
        if (PROJECT_RATIO_PATTERN.test(ratio)) sanitized.ratio = ratio;
      } else if (key === 'targetPlatform') {
        sanitized.targetPlatform = normalizePlatform(value || cur.targetPlatform || 'douyin');
      } else if (key === 'productMedia') {
        if (Array.isArray(value)) sanitized.productMedia = normalizeMediaRefList(value).slice(0, 9);
      } else if (key === 'referenceVideo') {
        if (value === null) sanitized.referenceVideo = null;
        else {
          const ref = normalizeMediaRef(value);
          if (ref) sanitized.referenceVideo = ref;
        }
      } else if (key === 'realClips') {
        if (Array.isArray(value)) sanitized.realClips = normalizeMediaRefList(value).slice(0, 5);
      } else if (key === 'lockFrame' || key === 'endLockFrame') {
        if (value === null) sanitized[key] = null;
        else {
          const ref = normalizeMediaRef(value);
          if (ref) sanitized[key] = ref;
        }
      } else if (key === 'hooks') {
        if (Array.isArray(value)) sanitized.hooks = normalizeStringList(value).slice(0, 20);
      } else if (key === 'selectedHookIndex') {
        const n = Number(value);
        if (Number.isFinite(n)) sanitized.selectedHookIndex = Math.max(0, Math.min(20, Math.round(n)));
      } else if (key === 'publishCopy') {
        if (isPlainObject(value)) sanitized.publishCopy = normalizePublishCopyPatch(value, cur.publishCopy);
      } else if (key === 'voiceSpeed') {
        const n = Number(value);
        if (Number.isFinite(n)) sanitized.voiceSpeed = Math.max(0.8, Math.min(1.4, n));
      } else if (key === 'includeBgm') {
        sanitized.includeBgm = Boolean(value);
      } else if (key === 'ipAvatar') {
        if (value === null) sanitized.ipAvatar = null;
        else if (isPlainObject(value)) sanitized.ipAvatar = normalizeIpAvatarPatch(value);
      }
      // postProduction / complianceConfig / sellingPoints 在下方按既有规则单独归一化。
    }
    // 写入侧统一规范卖点：字符串按换行 / 顿号 / 逗号拆分，非字符串非数组的补丁值直接忽略。
    const patchSellingPoints = parseSellingPointsInput(patchRest.sellingPoints);
    const next = {
      ...cur,
      ...sanitized,
      id: cur.id,
      targetPlatform: normalizePlatform(sanitized.targetPlatform || cur.targetPlatform || 'douyin'),
      complianceConfig: patchRest.complianceConfig !== undefined
        ? normalizeComplianceConfig(patchRest.complianceConfig)
        : normalizeComplianceConfig(cur.complianceConfig),
      postProduction: normalizePostProduction({
        ...(cur.postProduction || {}),
        ...(isPlainObject(patchRest.postProduction) ? patchRest.postProduction : {}),
      }),
      sellingPoints: patchSellingPoints
        ?? parseSellingPointsInput(cur.sellingPoints)
        ?? [],
    };
    const touchesShots = Array.isArray(patch?.shots) || Array.isArray(patch?.deletedShotIds);
    // 只有分镜内容真的发生删除 / 编辑 / 替换时才重算 duration；空删除或仅未知 id 的补丁属于无操作。
    let shotsChanged = false;

    if (replaceShots && Array.isArray(patch?.shots)) {
      // 内部整体替换（cloneWinnerProject）：新建项目的分镜 id 与源项目不同，按 id/位置回填已生成素材状态。
      shotsChanged = true;
      const previousById = new Map(currentShots.map((s) => [s.id, s]));
      next.shots = patch.shots.map((s, idx) => {
        const previous = (s.id && previousById.get(s.id)) || currentShots[idx] || {};
        // 已生成素材与轮询状态属于并发写入字段，最新记录里已有素材状态时优先保留，避免旧快照回退。
        const hasPreviousClipState = Boolean(previous && (
          'clipMedia' in previous || 'clipStatus' in previous || 'clipTaskId' in previous
        ));
        const clipFields = hasPreviousClipState
          ? {
              clipMedia: previous.clipMedia ?? null,
              clipSource: previous.clipSource ?? null,
              clipStatus: previous.clipStatus ?? 'idle',
              clipTaskId: previous.clipTaskId ?? null,
              clipError: previous.clipError ?? null,
            }
          : {
              clipMedia: s.clipMedia ?? null,
              clipSource: s.clipSource ?? null,
              clipStatus: s.clipStatus ?? 'idle',
              clipTaskId: s.clipTaskId ?? null,
              clipError: s.clipError ?? null,
            };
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
          clipMedia: clipFields.clipMedia,
          clipSource: clipFields.clipSource,
          clipStatus: clipFields.clipStatus,
          clipTaskId: clipFields.clipTaskId,
          clipError: clipFields.clipError,
        }, idx);
      });
    } else if (touchesShots) {
      // 增量合并：只对 cur 中仍存在的分镜生效，删除仅由 deletedShotIds 显式声明。
      const deletedIds = new Set(
        (Array.isArray(patch.deletedShotIds) ? patch.deletedShotIds : [])
          .map((x) => String(x ?? ''))
          .filter(Boolean),
      );
      const remaining = currentShots.filter((s) => !deletedIds.has(s.id));
      if (currentShots.length > 0 && remaining.length === 0) {
        throw Object.assign(new Error('至少保留 1 个分镜，无法继续删除'), { code: 'INVALID_ARGUMENTS', status: 400 });
      }
      const removedAny = remaining.length !== currentShots.length;

      const patchShots = Array.isArray(patch.shots) ? patch.shots : [];
      const editById = new Map();
      // 显式 id 优先。
      for (const item of patchShots) {
        const id = String(item?.id ?? '').trim();
        if (id) editById.set(id, item);
      }
      // 无 id 项按位置对应扣除 deletedShotIds 后剩余分镜列表 remaining[idx] 的同下标分镜，
      // 避免删除靠前分镜时把编辑映射到已删除分镜而导致编辑丢失 / 错位。
      patchShots.forEach((item, idx) => {
        const id = String(item?.id ?? '').trim();
        if (id) return;
        const positional = remaining[idx];
        if (positional && !editById.has(positional.id)) editById.set(positional.id, item);
      });

      let editedAny = false;
      const mergedShots = remaining.map((s, idx) => {
        const edit = editById.get(s.id);
        if (!edit) return s;
        // 仅更新 6 个可编辑字段；裁剪、顺序、素材等字段一律保留 cur 的最新值。
        const updated = normalizeShot({
          ...s,
          role: edit.role || s.role,
          seconds: Number(edit.seconds) || Number(s.seconds) || 3,
          visualCn: edit.visualCn ?? s.visualCn ?? '',
          cameraHint: edit.cameraHint ?? edit.camera ?? s.cameraHint ?? '',
          voiceover: edit.voiceover ?? s.voiceover ?? '',
          onScreenText: edit.onScreenText ?? s.onScreenText ?? '',
        }, idx);
        // 仅当可编辑字段实际发生变化时才算编辑：id-only、空对象、仅含被忽略字段或同值补丁都属无操作。
        const before = normalizeShot(s, idx);
        if (['role', 'seconds', 'visualCn', 'cameraHint', 'voiceover', 'onScreenText']
          .some((key) => updated[key] !== before[key])) {
          editedAny = true;
        }
        return updated;
      });
      next.shots = mergedShots.map((s, idx) => (s.order === idx + 1 ? s : { ...s, order: idx + 1 }));
      shotsChanged = removedAny || editedAny;
    }

    const paced = applyPacing(next.shots ?? []);
    next.shots = paced.shots;
    next.pacing = paced.pacing;
    if (shotsChanged && paced.pacing.totalSeconds > 0) {
      next.duration = Math.max(1, Math.round(paced.pacing.totalSeconds));
    }
    return next;
  }

  /** 在最新分镜列表上追加一镜；上限与默认文案均基于当前记录计算。 */
  function appendShot(cur, shotInput = {}) {
    const currentShots = Array.isArray(cur.shots) ? cur.shots : [];
    if (currentShots.length >= MAX_PROJECT_SHOTS) {
      throw Object.assign(new Error('单个项目最多支持 8 个分镜'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const seconds = Math.max(1, Math.min(15, Math.round(Number(shotInput.seconds) || 4)));
    const idx = currentShots.length;
    const newShot = normalizeShot({
      id: `shot_${Date.now().toString(36)}_${randomUUID().slice(0, 4)}`,
      role: String(shotInput.role ?? '').trim() || `新增分镜 ${idx + 1}`,
      seconds,
      visualCn: String(shotInput.visualCn ?? '').trim() || `特写展示${cur.productName || '商品'}核心使用细节`,
      cameraHint: String(shotInput.cameraHint ?? '').trim() || '中近景稳定推进',
      voiceover: String(shotInput.voiceover ?? '').trim() || `再看下${cur.productName || '这款好物'}的细节表现，真的超省心！`,
      onScreenText: String(shotInput.onScreenText ?? '').trim() || '细节实拍',
    }, idx);
    return [...currentShots, newShot];
  }

  /** 在最新分镜列表上删除目标分镜；基于当前记录校验数量下限与目标存在性。 */
  function removeShotFrom(cur, shotId) {
    const currentShots = Array.isArray(cur.shots) ? cur.shots : [];
    if (currentShots.length <= 1) {
      throw Object.assign(new Error('至少保留 1 个分镜，无法继续删除'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const nextShots = currentShots.filter((s) => s.id !== shotId);
    if (nextShots.length === currentShots.length) {
      throw Object.assign(new Error(`分镜 ${shotId} 不存在`), { code: 'NOT_FOUND', status: 404 });
    }
    return nextShots;
  }

  async function updateScript(projectId, patch = {}, options = {}) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });
    const replaceShots = options?.replaceShots === true;
    const rules = await loadComplianceRules(context.pluginRoot);
    const saved = await store.updateProject(projectId, (cur) => withCompliance(
      buildScriptUpdate(cur, patch, { enforceShotLimit: true, replaceShots }),
      rules,
    ));
    if (!saved) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });
    emit('project.updated', { project: saved });
    return saved;
  }

  async function fixProjectCompliance(projectId) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });
    const rules = await loadComplianceRules(context.pluginRoot);
    const buildFixed = (cur) => {
      const platform = normalizePlatform(cur.targetPlatform || 'douyin');
      const compOpts = { platform, ...normalizeComplianceConfig(cur.complianceConfig) };
      const fixed = {
        ...cur,
        sellingPoints: (parseSellingPointsInput(cur.sellingPoints) ?? [])
          .map((pt) => autoFixComplianceText(pt, rules, compOpts)),
        hooks: (cur.hooks || []).map((h) => autoFixComplianceText(h, rules, compOpts)),
        shots: (cur.shots || []).map((s) => ({
          ...s,
          voiceover: autoFixComplianceText(s.voiceover, rules, compOpts),
          onScreenText: autoFixComplianceText(s.onScreenText, rules, compOpts),
        })),
        publishCopy: {
          ...(cur.publishCopy || {}),
          title: autoFixComplianceText(cur.publishCopy?.title || '', rules, compOpts),
          cta: autoFixComplianceText(cur.publishCopy?.cta || '', rules, compOpts),
        },
      };
      const paced = applyPacing(fixed.shots);
      fixed.shots = paced.shots;
      fixed.pacing = paced.pacing;
      return fixed;
    };
    const saved = await store.updateProject(projectId, (cur) => withCompliance(buildFixed(cur), rules));
    if (!saved) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });
    emit('project.updated', { project: saved });
    return saved;
  }

  async function addShot(projectId, shotInput = {}) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND', status: 404 });
    const rules = await loadComplianceRules(context.pluginRoot);
    const saved = await store.updateProject(projectId, (cur) => withCompliance(
      // appendShot 返回基于最新 cur 的完整分镜列表（含新增镜），走整体替换语义才能保留新增项。
      buildScriptUpdate(cur, { shots: appendShot(cur, shotInput) }, { replaceShots: true }),
      rules,
    ));
    if (!saved) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND', status: 404 });
    emit('project.updated', { project: saved });
    return saved;
  }

  async function removeShot(projectId, shotId) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND', status: 404 });
    const rules = await loadComplianceRules(context.pluginRoot);
    const saved = await store.updateProject(projectId, (cur) => {
      // 基于最新 cur 校验数量下限与目标存在性（400/404），删除通过显式 deletedShotIds 声明。
      removeShotFrom(cur, shotId);
      return withCompliance(buildScriptUpdate(cur, { deletedShotIds: [shotId] }), rules);
    });
    if (!saved) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND', status: 404 });
    emit('project.updated', { project: saved });
    return saved;
  }

  return {
    createProject,
    analyzeProduct,
    applyCreativePitch,
    analyzeReferenceVideo,
    generateScript,
    updateScript,
    fixProjectCompliance,
    addShot,
    removeShot,
  };
}
