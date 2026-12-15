import { randomUUID } from 'node:crypto';

import { autoFixComplianceText, checkComplianceText, loadComplianceRules, normalizeComplianceConfig, normalizePlatform } from '../compliance.mjs';
import {
  buildCreativePitches,
  buildDeterministicProductDna,
  buildSceneWorkflowScript,
} from '../creative-engine.mjs';
import { isUnderstandTimeout } from '../ffmpeg.mjs';
import { normalizePostProduction } from '../post-production.mjs';
import {
  applyPacing,
  buildCombinedScriptText,
  describeMatrixText,
  normalizeProductionMode,
  normalizeShot,
  pickWorkflowOption,
} from './helpers.mjs';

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
      const customLists = normalizeComplianceConfig(cur.complianceConfig);
      next.compliance = checkComplianceText(
        buildCombinedScriptText(next),
        complianceRules,
        { platform: normalizePlatform(cur.targetPlatform || 'douyin'), ...customLists },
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
      complianceConfig: patch.complianceConfig !== undefined
        ? normalizeComplianceConfig(patch.complianceConfig)
        : normalizeComplianceConfig(project.complianceConfig),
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
          clipSource: s.clipSource ?? previous.clipSource ?? null,
          clipStatus: s.clipStatus ?? previous.clipStatus ?? 'idle',
          clipTaskId: s.clipTaskId ?? previous.clipTaskId ?? null,
          clipError: s.clipError ?? previous.clipError ?? null,
        }, idx);
      });
    }

    const paced = applyPacing(next.shots ?? []);
    next.shots = paced.shots;
    next.pacing = paced.pacing;
    if (Array.isArray(patch.shots) && paced.pacing.totalSeconds > 0) {
      next.duration = Math.max(1, Math.round(paced.pacing.totalSeconds));
    }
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
    const compOpts = { platform, ...normalizeComplianceConfig(project.complianceConfig) };

    const cleanedSellingPoints = Array.isArray(project.sellingPoints)
      ? project.sellingPoints.map((pt) => autoFixComplianceText(pt, rules, compOpts))
      : autoFixComplianceText(project.sellingPoints || '', rules, compOpts);

    const next = {
      ...project,
      sellingPoints: cleanedSellingPoints,
      hooks: (project.hooks || []).map((h) => autoFixComplianceText(h, rules, compOpts)),
      shots: (project.shots || []).map((s) => ({
        ...s,
        voiceover: autoFixComplianceText(s.voiceover, rules, compOpts),
        onScreenText: autoFixComplianceText(s.onScreenText, rules, compOpts),
      })),
      publishCopy: {
        ...project.publishCopy,
        title: autoFixComplianceText(project.publishCopy?.title || '', rules, compOpts),
        cta: autoFixComplianceText(project.publishCopy?.cta || '', rules, compOpts),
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

  async function addShot(projectId, shotInput = {}) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND', status: 404 });
    const currentShots = Array.isArray(project.shots) ? project.shots : [];
    if (currentShots.length >= 8) {
      throw Object.assign(new Error('单个项目最多支持 8 个分镜'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const seconds = Math.max(1, Math.min(15, Math.round(Number(shotInput.seconds) || 4)));
    const idx = currentShots.length;
    const newShot = normalizeShot({
      id: `shot_${Date.now().toString(36)}_${randomUUID().slice(0, 4)}`,
      role: String(shotInput.role ?? '').trim() || `新增分镜 ${idx + 1}`,
      seconds,
      visualCn: String(shotInput.visualCn ?? '').trim() || `特写展示${project.productName || '商品'}核心使用细节`,
      cameraHint: String(shotInput.cameraHint ?? '').trim() || '中近景稳定推进',
      voiceover: String(shotInput.voiceover ?? '').trim() || `再看下${project.productName || '这款好物'}的细节表现，真的超省心！`,
      onScreenText: String(shotInput.onScreenText ?? '').trim() || '细节实拍',
    }, idx);
    const nextShots = [...currentShots, newShot];
    return updateScript(projectId, { shots: nextShots });
  }

  async function removeShot(projectId, shotId) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND', status: 404 });
    const currentShots = Array.isArray(project.shots) ? project.shots : [];
    if (currentShots.length <= 1) {
      throw Object.assign(new Error('至少保留 1 个分镜，无法继续删除'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const nextShots = currentShots.filter((s) => s.id !== shotId);
    if (nextShots.length === currentShots.length) {
      throw Object.assign(new Error(`分镜 ${shotId} 不存在`), { code: 'NOT_FOUND', status: 404 });
    }
    return updateScript(projectId, { shots: nextShots });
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
