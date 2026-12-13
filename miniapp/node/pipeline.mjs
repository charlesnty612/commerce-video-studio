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
} from './creative-engine.mjs';
import { RATIO_DIMENSIONS, canApplyXfade, isUnderstandTimeout } from './ffmpeg.mjs';
import { VIDEO_TIERS } from './matrix-client.mjs';
import {
  buildSubtitleCues,
  generateAssDocument,
  generateCoverCardAss,
  normalizePostProduction,
} from './post-production.mjs';
import { runVideoQc } from './qc.mjs';
import {
  MAX_MULTI_SHOT_CLIPS,
  MAX_TRANSIENT_QUERY_ATTEMPTS,
  VIDEO_POLL_MS,
  applyPacing,
  buildCombinedScriptText,
  buildVoiceoverText,
  describeMatrixText,
  effectiveShotDuration,
  extractJsonObject,
  isJobPollExpired,
  normalizeProductionMode,
  normalizeShot,
  pickWorkflowOption,
  shotSubmitDuration,
} from './pipeline/helpers.mjs';
import {
  buildIpAvatarPrompt,
  decorateShotsForIpTalk,
  getIpAvatarStyle,
  normalizeIpAvatar,
} from './ip-avatar.mjs';
import { createAssetHandlers } from './pipeline/assets.mjs';
import { createDeliveryHandlers } from './pipeline/delivery.mjs';
import { buildWinnerClonePayload, normalizeMetrics } from './metrics.mjs';

export { isJobPollExpired };

/**
 * Orchestrates product analysis, reference video remixing, beginner script generation,
 * SKU lock-frame generation, mixed AI+real multi-shot timeline, and persistent async video generation.
 *
 * v2.3: 模块化拆分 helpers / assets / delivery，并支持多镜时间线 AI 与实拍混剪。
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

    if (!skipBgm && project.includeBgm !== false) {
      const customBgmId = project.postProduction?.customBgmMedia?.id;
      if (customBgmId) {
        const customMeta = await mediaStore.getMeta(customBgmId).catch(() => null);
        if (customMeta) {
          bgmMedia = { id: customMeta.id, url: customMeta.url };
        }
      }
      if (!bgmMedia && scene.bgmMood) {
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
    {
      totalDuration = 0,
      shotDurations = [],
      transitionDuration = null,
      width = 720,
      height = 1280,
      maxCharsPerCue = 14,
      wordWrap = false,
      targetLang = '',
    } = {},
  ) {
    const cfg = normalizePostProduction(project?.postProduction);
    if (!cfg.subtitlesEnabled && !cfg.badgeEnabled) {
      return { cfg, assPath: null, cleanup: async () => {} };
    }
    const td = transitionDuration !== null && transitionDuration !== undefined
      ? Math.max(0, Number(transitionDuration) || 0)
      : (cfg.transition !== 'none' && shotDurations.length > 1 ? cfg.transitionDuration : 0);
    const cues = cfg.subtitlesEnabled
      ? buildSubtitleCues(project, { totalDuration, shotDurations, transitionDuration: td, maxCharsPerCue, wordWrap })
      : [];
    const assText = generateAssDocument({
      project,
      postProduction: cfg,
      cues,
      width,
      height,
      totalDuration: Math.max(2, Number(totalDuration) || Number(project?.duration) || 8),
      targetLang,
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

  async function renderProjectThumbnail(
    project,
    videoFilePath,
    { timestampSec = null, maxCharsPerCue = 10, wordWrap = false, targetLang = '' } = {},
  ) {
    const cfg = normalizePostProduction(project?.postProduction);
    const effectiveTs = timestampSec !== null && timestampSec !== undefined ? timestampSec : cfg.coverTimestamp;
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
          maxCharsPerCue,
          wordWrap,
          targetLang,
        });
        coverAssPath = join(mediaStore.mediaDirPath(), `cover_${randomUUID().slice(0, 8)}.ass`);
        await writeFile(coverAssPath, assText, 'utf8');
        await ffmpeg.renderCoverCard({
          videoPath: videoFilePath,
          outputPath: tempThumb,
          assPath: coverAssPath,
          ratio: project?.ratio || '9:16',
          timestampSec: effectiveTs,
        });
      } else {
        await ffmpeg.extractThumbnail(videoFilePath, tempThumb, effectiveTs);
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
    const wmMeta = !skipVisualPost && postCfg.watermarkMedia?.id
      ? await mediaStore.getMeta(postCfg.watermarkMedia.id).catch(() => null)
      : null;
    const needsVisualPost = !skipVisualPost && (postCfg.subtitlesEnabled || postCfg.badgeEnabled || Boolean(wmMeta));
    const effectiveBgmId = bgmMedia?.id || (!skipVisualPost && project.includeBgm !== false ? postCfg.customBgmMedia?.id : null);
    const rawMeta = await mediaStore.getMeta(rawVideoMeta.id);

    if (ffStatus.available && rawMeta && (voiceMedia || effectiveBgmId || needsVisualPost)) {
      await updateJobProgress(
        job.id,
        85,
        needsVisualPost ? '正在烧录动态字幕、品牌水印角标并合成配音音乐...' : '正在用本地 FFmpeg 合成口播配音与背景音乐...',
      );
      const voiceMeta = voiceMedia ? await mediaStore.getMeta(voiceMedia.id) : null;
      const bgmMeta = effectiveBgmId ? await mediaStore.getMeta(effectiveBgmId) : null;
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
          watermarkPath: wmMeta?.filePath ?? null,
          watermarkPosition: post.cfg.watermarkPosition,
          watermarkOpacity: post.cfg.watermarkOpacity,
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

    const customBgmId = project.includeBgm !== false ? project.postProduction?.customBgmMedia?.id : null;
    const wmId = project.postProduction?.watermarkMedia?.id || null;
    const [caps, probes, voiceMeta, bgmMeta, wmMeta] = await Promise.all([
      ffmpeg.checkCapabilities(),
      Promise.all(clipPaths.map((p) => ffmpeg.probe(p).catch(() => ({ duration: 0 })))),
      job.voiceMediaId ? mediaStore.getMeta(job.voiceMediaId) : Promise.resolve(null),
      (customBgmId || job.bgmMediaId) ? mediaStore.getMeta(customBgmId || job.bgmMediaId) : Promise.resolve(null),
      wmId ? mediaStore.getMeta(wmId) : Promise.resolve(null),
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
        watermarkPath: wmMeta?.filePath ?? null,
        watermarkPosition: post.cfg.watermarkPosition,
        watermarkOpacity: post.cfg.watermarkOpacity,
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
          watermarkPath: post.cfg.watermarkMedia?.id ? (await mediaStore.getMeta(post.cfg.watermarkMedia.id))?.filePath ?? null : null,
          watermarkPosition: post.cfg.watermarkPosition,
          watermarkOpacity: post.cfg.watermarkOpacity,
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
    await updateJobProgress(jobId, 20, '正在上传商品与数字人参考图...');
    const productUrls = await uploadProjectImagesToProvider(project);
    let ipAvatarUrl = '';
    if (project.ipAvatar?.avatarMedia?.id) {
      ipAvatarUrl = await uploadFrameUrl(project.ipAvatar.avatarMedia.id);
    }
    let voiceSampleUrl = '';
    if (project.ipAvatar?.voiceSampleMedia?.id) {
      try {
        voiceSampleUrl = await uploadFrameUrl(project.ipAvatar.voiceSampleMedia.id);
      } catch (err) {
        context.logger?.warn?.('ip_voice_sample_upload_skip', { message: err?.message });
      }
    }

    let firstFrameUrl = ipAvatarUrl || productUrls[0] || '';
    if (!ipAvatarUrl && project.lockFrame?.id) {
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
    const hasIpAvatar = Boolean(ipAvatarUrl);
    const productRefUrls = hasIpAvatar ? productUrls.filter((u) => u !== ipAvatarUrl) : productUrls;
    const refImgs = hasIpAvatar
      ? [ipAvatarUrl, ...productRefUrls]
      : (firstFrameUrl ? [firstFrameUrl, ...productUrls.filter((u) => u !== firstFrameUrl)] : productUrls);
    const submitMode = useFirstLast
      ? 'firstLast'
      : (tier.id === 'flagship_h3' && refImgs.length ? 'collection' : 'keyframe');
    const hasVoiceSample = Boolean(voiceSampleUrl) && submitMode === 'collection';
    const prompt = compileVideoPrompt({
      project,
      scene,
      productDna: project.productDna ?? null,
      workflowOption: project.workflowChoice ?? null,
      tierId: tier.id,
      refCount: productRefUrls.length,
      useFirstLast,
      hasIpAvatar,
      hasVoiceSample,
    });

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
      referenceAudioUrls: hasVoiceSample ? [voiceSampleUrl] : [],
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
    const realMetaByShotId = new Map();
    for (const shot of targets) {
      if (shot.clipSource === 'real' && shot.clipMedia?.id) {
        const realMeta = await mediaStore.getMeta(shot.clipMedia.id);
        if (realMeta) realMetaByShotId.set(shot.id, realMeta);
      }
    }
    const hasAiShots = targets.some((shot) => !realMetaByShotId.has(shot.id));

    let shotRefUrl = '';
    if (hasAiShots) {
      const productUrls = await uploadProjectImagesToProvider(project);
      shotRefUrl = await uploadFrameUrl(project.lockFrame?.id);
      if (!shotRefUrl) shotRefUrl = productUrls[0] || '';
    }

    // 多镜拼接时 concat 只保留视频轨，每镜原声会被丢弃，
    // 因此即使旗舰版自带音轨，也要补一条统一配音，避免成片静音。
    const audioAssets = await synthesizeProjectAudio(project, scene, jobId);

    const shotTasks = [];
    for (let i = 0; i < targets.length; i += 1) {
      const shot = targets[i];
      const realMeta = realMetaByShotId.get(shot.id);
      if (realMeta) {
        shotTasks.push({
          shotId: shot.id,
          order: shot.order,
          seconds: effectiveShotDuration(shot),
          taskId: null,
          model: 'real-clip',
          clipSource: 'real',
          status: 'done',
          mediaId: realMeta.id,
          mediaUrl: realMeta.url || shot.clipMedia.url || `/api/media/${realMeta.id}`,
          error: null,
          attempts: 0,
        });
        continue;
      }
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
        hasIpAvatar: false,
        hasVoiceSample: false,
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
        clipSource: 'ai',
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
        if (task.clipSource === 'real' && task.status === 'done') {
          return { ...s, clipSource: 'real', clipStatus: 'done', clipTaskId: null, clipError: null };
        }
        return { ...s, clipSource: 'ai', clipStatus: 'polling', clipTaskId: task.taskId, clipError: null };
      }),
    }));
    if (updatedProject) emit('project.updated', { project: updatedProject });

    const pendingAiCount = shotTasks.filter((t) => t.status === 'polling').length;
    const realCount = shotTasks.filter((t) => t.clipSource === 'real').length;
    if (pendingAiCount === 0 && updatedProject) {
      const readyJob = await updateJobProgress(jobId, 84, `全部分镜均为实拍素材（${realCount} 镜），正在本地混剪拼接...`, {
        status: 'running',
        mode: 'multi_shot',
        productionMode: 'multi_shot',
        shotTasks,
        providerTaskId: null,
        providerModel: 'real-clip',
        voiceMediaId: audioAssets.voiceMedia?.id ?? null,
        voiceText: audioAssets.voiceText ?? buildVoiceoverText(project.shots),
        voiceSignature: `${project.voiceId || ''}|${project.voiceEmotion || ''}|${audioAssets.voiceText ?? buildVoiceoverText(project.shots)}`,
        bgmMediaId: audioAssets.bgmMedia?.id ?? null,
      });
      const finalVideo = await assembleShotsToVideo(readyJob, updatedProject);
      await finalizeAssembledJob(readyJob, updatedProject, finalVideo, {
        stageLabel: '实拍多镜成片已拼接完成，可预览与导出',
      });
      return;
    }

    const queueLabel = realCount > 0
      ? `AI + 实拍混剪已排队（${realCount} 镜实拍就绪，${pendingAiCount} 镜 AI 渲染中）...`
      : `多镜渲染已排队（共 ${shotTasks.length} 镜，逐镜回填）...`;

    await updateJobProgress(jobId, 62, queueLabel, {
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
            clipSource: task.clipSource === 'real' ? 'real' : 'ai',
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
              clipSource: 'ai',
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
        hasIpAvatar: false,
        hasVoiceSample: false,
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

  /** v2.3：为指定分镜挂载本地实拍片段，实现 AI + 实拍混合多镜时间线 */
  async function attachRealClipToShot(projectId, shotId, input = {}) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND', status: 404 });
    const shots = Array.isArray(project.shots) ? project.shots : [];
    const targetShot = shots.find((s) => s.id === shotId);
    if (!targetShot) throw Object.assign(new Error(`分镜 ${shotId} 不存在`), { code: 'NOT_FOUND', status: 404 });

    const mediaId = String(input?.mediaId || input?.media?.id || input?.id || '').trim();
    if (!mediaId) {
      throw Object.assign(new Error('请提供已上传实拍视频的 mediaId'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const meta = await mediaStore.getMeta(mediaId);
    if (!meta) {
      throw Object.assign(new Error(`未找到媒体文件：${mediaId}`), { code: 'NOT_FOUND', status: 404 });
    }
    if (meta.kind && meta.kind !== 'video') {
      throw Object.assign(new Error('只能为分镜挂载视频类型的实拍素材'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }

    const clipMedia = {
      id: meta.id,
      url: meta.url || `/api/media/${meta.id}`,
      filename: meta.filename || input?.media?.filename || '',
    };
    const nextShots = shots.map((s, idx) => (
      s.id === shotId
        ? normalizeShot({
            ...s,
            clipMedia,
            clipSource: 'real',
            clipStatus: 'done',
            clipTaskId: null,
            clipError: null,
          }, idx)
        : normalizeShot(s, idx)
    ));
    const paced = applyPacing(nextShots);
    const updated = await store.updateProject(projectId, (cur) => ({
      ...cur,
      productionMode: 'multi_shot',
      shots: paced.shots,
      pacing: paced.pacing,
    }));
    emit('project.updated', { project: updated });
    const updatedShot = (updated?.shots || []).find((s) => s.id === shotId) || null;
    return { ok: true, project: updated, shot: updatedShot };
  }

  function reassembleMultiShot(projectId) {
    return withProjectStartLock(projectId, () => reassembleMultiShotUnlocked(projectId));
  }

  const assetHandlers = createAssetHandlers({
    store,
    mediaStore,
    loadScenes,
    updateScript,
    emit,
  });

  const deliveryHandlers = createDeliveryHandlers({
    context,
    store,
    mediaStore,
    matrix,
    ffmpeg,
    loadScenes,
    updateScript,
    updateJobProgress,
    synthesizeProjectAudio,
    preparePostProductionAss,
    renderProjectThumbnail,
    assembleShotsToVideo,
    finalizeJobWithVideo,
    finalizeAssembledJob,
    withProjectStartLock,
    emit,
  });

  /**
   * v2.4 数字人 IP 工坊：基于用户上传的 1-4 张真人照片调用 H3 Image 生成形神兼备的网感定妆候选图，
   * 可选直接保存为可复用 `model` 资产（数字人 IP 档案）。
   */
  async function generateIpAvatar(input = {}) {
    const sourceMediaIds = Array.isArray(input.sourceMediaIds)
      ? input.sourceMediaIds.map((id) => String(id || '').trim()).filter(Boolean).slice(0, 4)
      : [];
    const sourcePhotos = [];
    const refUrls = [];
    for (const mid of sourceMediaIds) {
      const meta = await mediaStore.getMeta(mid);
      if (!meta || meta.kind !== 'image') continue;
      sourcePhotos.push({
        id: meta.id,
        kind: meta.kind,
        filename: meta.filename,
        mimeType: meta.mimeType,
        bytes: meta.bytes,
        url: meta.url || `/api/media/${meta.id}`,
      });
      const uploadedUrl = await uploadFrameUrl(meta.id);
      if (uploadedUrl) refUrls.push(uploadedUrl);
    }
    if (!sourcePhotos.length || !refUrls.length) {
      throw Object.assign(new Error('请先上传至少 1 张有效的本人照片'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }

    let voiceSampleMedia = null;
    if (input.voiceSampleMediaId) {
      const vm = await mediaStore.getMeta(String(input.voiceSampleMediaId).trim());
      if (!vm || vm.kind !== 'audio') {
        throw Object.assign(new Error('音色样本必须是已上传的音频文件'), { code: 'INVALID_ARGUMENTS', status: 400 });
      }
      voiceSampleMedia = {
        id: vm.id,
        kind: vm.kind,
        filename: vm.filename,
        mimeType: vm.mimeType,
        bytes: vm.bytes,
        url: vm.url || `/api/media/${vm.id}`,
      };
    }

    const style = getIpAvatarStyle(input.styleId || 'studio_founder');
    const ratio = String(input.ratio || '9:16').trim();
    const count = Math.min(3, Math.max(1, Number(input.count) || 2));
    const pose = input.pose === 'holding_product' ? 'holding_product' : 'talking_head';

    const candidates = [];
    for (let i = 0; i < count; i += 1) {
      const prompt = buildIpAvatarPrompt({
        styleId: style.id,
        personaNotes: input.personaNotes || '',
        appearanceNotes: input.appearanceNotes || '',
        pose,
        ratio,
        variantIndex: i,
      });
      const img = await matrix.generateImage({
        prompt,
        ratio,
        resolution: '2K',
        referenceImageUrls: refUrls,
        projectId: input.projectId || 'ip_avatars',
      });
      candidates.push({
        id: img.id,
        kind: 'image',
        filename: img.filename,
        mimeType: img.mimeType,
        bytes: img.bytes,
        url: img.url || `/api/media/${img.id}`,
        styleId: style.id,
        styleLabel: style.label,
        pose,
        variantIndex: i,
      });
    }

    let asset = null;
    if (input.saveAsAsset !== false && candidates.length) {
      const pickIdx = Math.min(candidates.length - 1, Math.max(0, Number(input.selectedIndex) || 0));
      asset = await assetHandlers.saveAsset({
        type: 'model',
        name: String(input.name || `${style.label} · 我的数字人IP`).trim(),
        styleId: style.id,
        style: style.label,
        personaNotes: input.personaNotes || '',
        appearanceNotes: input.appearanceNotes || '',
        catchphrases: input.catchphrases || [],
        voiceId: input.voiceId || 'male-qn-qingse',
        voiceEmotion: input.voiceEmotion || 'happy',
        avatarMedia: candidates[pickIdx],
        secondaryPoseMedia: candidates[pickIdx === 0 ? 1 : 0] ?? null,
        sourcePhotos,
        voiceSampleMedia,
        isDigitalHuman: true,
      });
    }

    return {
      ok: true,
      style,
      candidates,
      sourcePhotos,
      voiceSampleMedia,
      asset,
    };
  }

  /**
   * 将数字人 IP 档案绑定到项目，可选自动为分镜注入 IP 口播 + A/B-Roll 防站桩运镜提示。
   */
  async function bindIpAvatar(projectId, input = {}) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });

    let ipAvatar = null;
    let boundAsset = null;
    if (input.assetId) {
      const targetAsset = await store.getAsset(input.assetId);
      if (!targetAsset) {
        throw Object.assign(new Error('数字人 IP 资产不存在'), { code: 'NOT_FOUND', status: 404 });
      }
      if (targetAsset.type !== 'model') {
        throw Object.assign(new Error('仅支持绑定数字人/出镜人设（model）类型资产'), { code: 'INVALID_ARGUMENTS', status: 400 });
      }
      const res = await assetHandlers.applyAssetToProject(projectId, input.assetId);
      boundAsset = res.asset;
      ipAvatar = res.project?.ipAvatar ?? null;
    } else if (input.ipAvatar && typeof input.ipAvatar === 'object') {
      ipAvatar = normalizeIpAvatar(input.ipAvatar);
      if (ipAvatar.avatarMedia?.id && !(await mediaStore.getMeta(ipAvatar.avatarMedia.id))) {
        throw Object.assign(new Error('数字人定妆照媒体不存在'), { code: 'INVALID_ARGUMENTS', status: 400 });
      }
      if (ipAvatar.voiceSampleMedia?.id && !(await mediaStore.getMeta(ipAvatar.voiceSampleMedia.id))) {
        throw Object.assign(new Error('数字人音色样本媒体不存在'), { code: 'INVALID_ARGUMENTS', status: 400 });
      }
      const patch = {
        ipAvatar,
        voiceId: ipAvatar.voiceId || project.voiceId,
        voiceEmotion: ipAvatar.voiceEmotion || project.voiceEmotion,
      };
      if (ipAvatar.avatarMedia) patch.lockFrame = ipAvatar.avatarMedia;
      if (ipAvatar.appearanceNotes || ipAvatar.personaNotes) {
        patch.modelAppearanceNotes = [ipAvatar.appearanceNotes, ipAvatar.personaNotes].filter(Boolean).join('；');
      }
      await updateScript(projectId, patch);
    } else {
      throw Object.assign(new Error('请提供 assetId 或 ipAvatar 对象'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }

    let latest = await store.getProject(projectId);
    if (input.applyAbRoll && ipAvatar && Array.isArray(latest?.shots) && latest.shots.length) {
      const decorated = decorateShotsForIpTalk(latest.shots, ipAvatar, latest.productName);
      latest = await updateScript(projectId, { shots: decorated });
    }

    return { ok: true, project: latest, asset: boundAsset, ipAvatar: latest?.ipAvatar ?? ipAvatar };
  }

  async function updateProjectMetrics(projectId, input = {}) {
    const project = await store.getProject(projectId);
    if (!project) {
      throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND', status: 404 });
    }
    const metrics = normalizeMetrics(input, project.metrics);
    const updated = await store.updateProject(projectId, (cur) => ({ ...cur, metrics }));
    emit('project.updated', { project: updated });
    return { ok: true, metrics, project: updated };
  }

  async function cloneWinnerProject(projectId, { variantTag = '' } = {}) {
    const project = await store.getProject(projectId);
    if (!project) {
      throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND', status: 404 });
    }
    const payload = buildWinnerClonePayload(project, { variantTag });
    const created = await createProject(payload);
    const patch = {
      mode: payload.mode || created.mode,
      includeBgm: payload.includeBgm !== false,
      realClips: Array.isArray(payload.realClips) ? payload.realClips : [],
      referenceVideo: payload.referenceVideo ?? null,
      lockFrame: payload.lockFrame ?? null,
      endLockFrame: payload.endLockFrame ?? null,
      ipAvatar: payload.ipAvatar ?? created.ipAvatar ?? null,
      clonedFromProjectId: payload.clonedFromProjectId,
      clonedWinningVariant: payload.clonedWinningVariant,
    };
    if (Array.isArray(payload.hooks) && payload.hooks.length) {
      patch.hooks = payload.hooks;
      patch.selectedHookIndex = payload.selectedHookIndex ?? 0;
    }
    if (Array.isArray(payload.shots) && payload.shots.length) {
      patch.shots = payload.shots;
    }
    if (payload.publishCopy) {
      patch.publishCopy = payload.publishCopy;
    }
    if (payload.postProduction) {
      patch.postProduction = normalizePostProduction(payload.postProduction);
    }
    const hydrated = await updateScript(created.id, patch);
    emit('project.updated', { project: hydrated });
    return { ok: true, project: hydrated, sourceProjectId: projectId, variantTag: payload.clonedWinningVariant };
  }

  return {
    loadScenes,
    loadPresets,
    subscribeSse,
    emit,
    createProject,
    deleteProject: assetHandlers.deleteProject,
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
    attachRealClipToShot,
    generateAbHookVariants: deliveryHandlers.generateAbHookVariants,
    listAssets: assetHandlers.listAssets,
    saveAsset: assetHandlers.saveAsset,
    deleteAsset: assetHandlers.deleteAsset,
    applyAssetToProject: assetHandlers.applyAssetToProject,
    generateIpAvatar,
    bindIpAvatar,
    previewVoiceover: deliveryHandlers.previewVoiceover,
    rerenderPostProduction: deliveryHandlers.rerenderPostProduction,
    transcodeProjectRatio: deliveryHandlers.transcodeProjectRatio,
    exportDeliveryBundle: deliveryHandlers.exportDeliveryBundle,
    extractCustomCoverFrame: deliveryHandlers.extractCustomCoverFrame,
    localizeProject: deliveryHandlers.localizeProject,
    updateProjectMetrics,
    cloneWinnerProject,
    runProjectQc: deliveryHandlers.runProjectQc,
    pollPendingJobsOnce,
    restore,
    dispose,
  };
}
