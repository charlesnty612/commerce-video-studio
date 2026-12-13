import { randomUUID } from 'node:crypto';
import { readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { autoFixComplianceText, checkComplianceText, loadComplianceRules } from './compliance.mjs';
import { isUnderstandTimeout } from './ffmpeg.mjs';
import { VIDEO_TIERS } from './matrix-client.mjs';

const VIDEO_POLL_MS = 10_000;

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

function interpolateTemplate(text, { product, point1, point2, audience }) {
  return String(text ?? '')
    .replace(/\{\{product\}\}/g, product || '这款好物')
    .replace(/\{\{point1\}\}/g, point1 || '核心实用体验')
    .replace(/\{\{point2\}\}/g, point2 || '高性价比细节')
    .replace(/\{\{audience\}\}/g, audience || '日常实用人群');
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

/**
 * Orchestrates product analysis, reference video remixing, beginner script generation,
 * SKU lock-frame generation, and persistent async video generation + local ffmpeg muxing.
 */
export function createPipeline({ context, store, mediaStore, matrix, uploader, ffmpeg }) {
  const sseClients = new Set();
  let scenesCache = null;
  let presetsCache = null;
  let pollTimer = null;
  let pollingBusy = false;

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
    return checkComplianceText(buildCombinedScriptText(project), rules);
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
      style: input.style || scene.defaultStyle || '真实种草',
      tier: input.tier || scene.defaultTier || 'token_plan',
      voiceId: input.voiceId || 'male-qn-qingse',
      voiceEmotion: input.voiceEmotion || scene.defaultVoiceEmotion || 'happy',
      includeBgm: input.includeBgm !== false,
      productMedia: Array.isArray(input.productMedia) ? input.productMedia : [],
      referenceVideo: input.referenceVideo ?? null,
      realClips: Array.isArray(input.realClips) ? input.realClips : [],
      referenceBreakdown: null,
      lockFrame: null,
      hooks: preset?.sampleHooks ? [...preset.sampleHooks] : [],
      selectedHookIndex: 0,
      shots: preset?.shotTemplates
        ? preset.shotTemplates.map((s, idx) => ({
            id: `shot_${idx + 1}`,
            order: idx + 1,
            role: s.role,
            seconds: s.seconds,
            visualCn: s.visualCn,
            voiceover: s.voiceover,
            onScreenText: s.onScreenText,
          }))
        : [],
      publishCopy: {
        title: productName ? `${productName}真的太香了！新手闭眼冲的${scene.name}分享` : '',
        hashtags: ['#好物推荐', `#${scene.name}`, '#真实测评'],
        cta: '同款好物点击左下角小黄车查看',
      },
      compliance: { passed: true, highCount: 0, mediumCount: 0, score: 100, hits: [] },
      latestJobId: null,
      outputVideo: null,
      outputThumbnail: null,
    };

    if (!draft.hooks.length || !draft.shots.length) {
      const built = buildDeterministicScript(draft, scene);
      draft.hooks = built.hooks;
      draft.shots = built.shots;
      draft.publishCopy = built.publishCopy;
    }
    draft.compliance = await evaluateCompliance(draft);

    const saved = await store.saveProject(draft);
    emit('project.updated', { project: saved });
    return saved;
  }

  function buildDeterministicScript(project, scene) {
    const product = project.productName || '这款精选好物';
    const p1 = project.sellingPoints?.[0] || '用起来省心又耐用';
    const p2 = project.sellingPoints?.[1] || '细节做工扎实';
    const audience = project.targetAudience || '爱生活的朋友';
    const ctx = { product, point1: p1, point2: p2, audience };

    const hooks = (scene.hookFormulas || []).map((formula) => interpolateTemplate(formula, ctx));
    const totalDur = Number(project.duration) || scene.defaultDuration || 6;
    const blueprint = scene.shotBlueprint || [];
    const totalBlueprintSec = blueprint.reduce((acc, s) => acc + (Number(s.seconds) || 2), 0) || totalDur;

    const shots = blueprint.map((item, idx) => {
      const scaledSec = Math.max(2, Math.round(((Number(item.seconds) || 2) / totalBlueprintSec) * totalDur));
      const voiceover = idx === 0
        ? (hooks[project.selectedHookIndex ?? 0] || `${product}真的太值得入手了！`).replace(/^[^：]+：\s*"?|"?$/g, '')
        : idx === 1
          ? `重点看它的${p1}，搭配${p2}，${audience}日常用刚刚好。`
          : `趁现在活动很划算，点击左下角同款链接可以直接带回家！`;
      return {
        id: `shot_${idx + 1}`,
        order: idx + 1,
        role: item.role,
        seconds: scaledSec,
        visualCn: interpolateTemplate(item.visualGuide, ctx),
        voiceover,
        onScreenText: idx === 0 ? `${product} · 黄金3秒` : idx === 1 ? p1.slice(0, 12) : '点击左下角同款',
      };
    });

    return {
      hooks,
      shots,
      publishCopy: {
        title: `${product}真实体验！${p1}，${audience}别错过`,
        hashtags: ['#短视频带货', `#${scene.name}`, '#好物分享'],
        cta: '点击左下角小黄车立即了解',
      },
    };
  }

  async function analyzeProduct(projectId) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });

    const media = project.productMedia?.[0];
    if (!media) throw Object.assign(new Error('请先上传至少 1 张商品图片'), { code: 'INVALID_ARGUMENTS' });

    const localMeta = await mediaStore.getMeta(media.id);
    if (!localMeta) throw Object.assign(new Error('找不到商品图片文件'), { code: 'NOT_FOUND' });

    let visionDescription = '';
    const canRemoteUnderstand = await uploader.available();
    if (canRemoteUnderstand) {
      try {
        const uploaded = await uploader.upload(localMeta.filePath);
        if (uploaded?.url) {
          const val = await matrix.understandImage({
            url: uploaded.url,
            prompt: '请识别这是什么商品，并用中文简述商品名称、外观颜色/材质、3个最核心的卖点以及适合什么人群购买。',
          });
          visionDescription = describeMatrixText(val);
        }
      } catch (err) {
        context.logger?.warn?.('analyze_product_vision_fallback', { message: err?.message });
      }
    }

    const scenes = await loadScenes();
    const sceneListHint = scenes.map((s) => `${s.id}(${s.name})`).join('、');
    const agentPrompt = [
      '你是经验丰富的中国短视频带货策划，请根据以下商品线索提炼面向小白的带货信息，严格输出 JSON 对象，不要附加 markdown 解释：',
      `文件名：${media.filename}`,
      visionDescription ? `图片视觉识别结果：${visionDescription}` : '暂未获取云端识图，请结合已有信息补充合理示例。',
      project.productName ? `用户已填商品名：${project.productName}` : '',
      `可选场景 ID：${sceneListHint}`,
      '输出 JSON 字段：{"productName":"简短商品名","sellingPoints":["卖点1（8-16字）","卖点2","卖点3"],"targetAudience":"目标人群","suggestedSceneId":"场景ID"}',
    ].filter(Boolean).join('\n');

    const parsed = await runAgentJson(agentPrompt);
    const cleanName = String(parsed?.productName || project.productName || media.filename.replace(/\.[^.]+$/, '')).trim();
    const sellingPoints = Array.isArray(parsed?.sellingPoints) && parsed.sellingPoints.length
      ? parsed.sellingPoints.slice(0, 4).map((x) => String(x).trim()).filter(Boolean)
      : (project.sellingPoints?.length ? project.sellingPoints : ['颜值质感在线', '日常使用超省心', '高性价比闭眼入']);
    const targetAudience = String(parsed?.targetAudience || project.targetAudience || '注重性价比与实用体验的买家').trim();
    const suggestedSceneId = scenes.some((s) => s.id === parsed?.suggestedSceneId)
      ? parsed.suggestedSceneId
      : project.sceneId;

    const updated = await store.updateProject(projectId, (cur) => ({
      ...cur,
      productName: cleanName,
      sellingPoints,
      targetAudience,
      title: `${cleanName} · ${(scenes.find((s) => s.id === cur.sceneId) ?? scenes[0]).name}`,
      aiAnalysisNote: visionDescription ? '已通过内置视觉模型识别商品图' : '已根据商品线索生成卖点建议（可随时手动修改）',
    }));
    emit('project.updated', { project: updated });
    return { project: updated, suggestedSceneId, visionDescription };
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
      '严格返回 JSON：{"summary":"一句话说明参考视频为什么火及如何换品复刻","hooks":["钩子1","钩子2","钩子3"],"shots":[{"role":"镜头角色","seconds":3,"visualCn":"大白话画面描述","voiceover":"中文口播台词","onScreenText":"屏幕大字"}]}',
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
    const shots = Array.isArray(parsed?.shots) && parsed.shots.length >= 2
      ? parsed.shots.map((s, idx) => ({
          id: `shot_${idx + 1}`,
          order: idx + 1,
          role: String(s.role || `第 ${idx + 1} 镜`),
          seconds: Math.max(2, Number(s.seconds) || 3),
          visualCn: String(s.visualCn || `展示${product}`),
          voiceover: String(s.voiceover || ''),
          onScreenText: String(s.onScreenText || ''),
        }))
      : [
          {
            id: 'shot_1',
            order: 1,
            role: '复刻黄金3秒钩子',
            seconds: 3,
            visualCn: `复刻高对比开场，第一眼聚焦${product}核心使用痛点`,
            voiceover: hooks[0],
            onScreenText: `${product} · 爆款同款节奏`,
          },
          {
            id: 'shot_2',
            order: 2,
            role: '换品卖点验证',
            seconds: 4,
            visualCn: `近景特写展示${product}，突出${point1}`,
            voiceover: `重点就是它的${point1}，亲测好用不踩雷！`,
            onScreenText: point1.slice(0, 12),
          },
          {
            id: 'shot_3',
            order: 3,
            role: '复刻转化收尾',
            seconds: 3,
            visualCn: `完整展示${product}包装与优惠提示`,
            voiceover: '同款链接就在左下角，趁有活动抓紧入手！',
            onScreenText: '点击左下角同款',
          },
        ];

    const draft = {
      ...project,
      mode: 'remix',
      referenceBreakdown: { summary, rawVision: breakdownText },
      hooks,
      selectedHookIndex: 0,
      shots,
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

    const merged = {
      ...project,
      sceneId: scene.id,
      productName: overrides.productName ?? project.productName,
      sellingPoints: overrides.sellingPoints ?? project.sellingPoints,
      targetAudience: overrides.targetAudience ?? project.targetAudience,
      duration: Number(overrides.duration ?? project.duration) || scene.defaultDuration,
      style: overrides.style ?? project.style,
      selectedHookIndex: Number(overrides.hookIndex ?? project.selectedHookIndex ?? 0),
    };

    const deterministic = buildDeterministicScript(merged, scene);

    const agentPrompt = [
      `请为抖音/小红书/视频号带货新手策划一个「${scene.name}」场景短视频方案（${merged.duration}秒，风格：${merged.style}）。`,
      `商品名称：${merged.productName || '精选好物'}`,
      `核心卖点：${(merged.sellingPoints || []).join('、') || '实用高性价比'}`,
      `目标人群：${merged.targetAudience || '普通消费者'}`,
      '要求：1) 全程用接地气的大白话；2) 严禁使用“最、第一、根治、100%、加微信”等违禁词；3) 给出3版差异化的“黄金3秒开头”；4) 给出3段左右结构化分镜。',
      '严格返回 JSON：{"hooks":["开头1","开头2","开头3"],"shots":[{"role":"镜头角色","seconds":3,"visualCn":"画面描述","voiceover":"口播台词","onScreenText":"花字"}],"publishCopy":{"title":"发布标题","hashtags":["#标签1","#标签2","#标签3"],"cta":"引导语"}}',
    ].join('\n');

    const parsed = await runAgentJson(agentPrompt);
    const hooks = Array.isArray(parsed?.hooks) && parsed.hooks.length >= 2 ? parsed.hooks.slice(0, 3) : deterministic.hooks;
    const shots = Array.isArray(parsed?.shots) && parsed.shots.length >= 2
      ? parsed.shots.map((s, idx) => ({
          id: `shot_${idx + 1}`,
          order: idx + 1,
          role: String(s.role || `第 ${idx + 1} 镜`),
          seconds: Math.max(2, Number(s.seconds) || 3),
          visualCn: String(s.visualCn || ''),
          voiceover: String(s.voiceover || ''),
          onScreenText: String(s.onScreenText || ''),
        }))
      : deterministic.shots;
    const publishCopy = parsed?.publishCopy?.title ? parsed.publishCopy : deterministic.publishCopy;

    const next = {
      ...merged,
      hooks,
      shots,
      publishCopy,
    };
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
    };
    if (Array.isArray(patch.shots)) {
      next.shots = patch.shots.map((s, idx) => ({
        id: s.id || `shot_${idx + 1}`,
        order: idx + 1,
        role: String(s.role || `第 ${idx + 1} 镜`),
        seconds: Math.max(1, Number(s.seconds) || 3),
        visualCn: String(s.visualCn || ''),
        voiceover: String(s.voiceover || ''),
        onScreenText: String(s.onScreenText || ''),
      }));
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

    const next = {
      ...project,
      hooks: (project.hooks || []).map((h) => autoFixComplianceText(h, rules)),
      shots: (project.shots || []).map((s) => ({
        ...s,
        voiceover: autoFixComplianceText(s.voiceover, rules),
        onScreenText: autoFixComplianceText(s.onScreenText, rules),
      })),
      publishCopy: {
        ...project.publishCopy,
        title: autoFixComplianceText(project.publishCopy?.title || '', rules),
      },
    };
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

  async function generateLockFrame(projectId) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });

    const scenes = await loadScenes();
    const scene = scenes.find((s) => s.id === project.sceneId) ?? scenes[0];
    const firstShot = project.shots?.[0]?.visualCn || '';
    const prompt = [
      interpolateTemplate(scene.imagePromptGuide, {
        product: project.productName || '核心商品',
        point1: project.sellingPoints?.[0] || '',
        point2: project.sellingPoints?.[1] || '',
        audience: project.targetAudience || '',
      }),
      firstShot ? `首帧画面动作：${firstShot}` : '',
    ].filter(Boolean).join('。');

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

    const updated = await store.updateProject(projectId, (cur) => ({
      ...cur,
      lockFrame: {
        id: savedImage.id,
        url: savedImage.url,
        prompt,
        createdAt: new Date().toISOString(),
      },
    }));
    emit('project.updated', { project: updated });
    return updated;
  }

  function compileVideoPrompt(project, scene, tierId, refCount = 0) {
    const product = project.productName || '商品';
    const point1 = project.sellingPoints?.[0] || '核心卖点';
    const shotLines = (project.shots || [])
      .map((s, i) => `[Shot ${i + 1}] (${s.seconds}s) ${s.visualCn}`)
      .join(' ');
    const fullVoiceover = (project.shots || [])
      .map((s) => s.voiceover)
      .filter(Boolean)
      .join('，');

    if (tierId === 'flagship_h3') {
      const refTag = refCount > 0 ? '@图片1' : 'the product';
      return [
        `For the target video, ${refTag} preserves the exact appearance, logo, color and material of ${product}.`,
        `integrated_multimodal_description: Commercial vertical e-commerce video for ${product} highlighting ${point1}. ${shotLines} (S1) says in Chinese "${fullVoiceover}"`,
        `overall_soundscape: Crisp natural ambient handling sounds and subtle product interaction foley.`,
        `non_diegetic_music: ${scene.bgmMood || 'Upbeat clean commercial background music'}`,
      ].join('\n');
    }

    return [
      interpolateTemplate(scene.videoPromptGuide, {
        product,
        point1,
        point2: project.sellingPoints?.[1] || '',
        audience: project.targetAudience || '',
      }),
      shotLines,
    ].filter(Boolean).join(' ');
  }

  async function startVideoGeneration(projectId, options = {}) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });

    const tierId = options.tier || project.tier || 'token_plan';
    const tier = VIDEO_TIERS.find((t) => t.id === tierId) ?? VIDEO_TIERS[0];
    const scenes = await loadScenes();
    const scene = scenes.find((s) => s.id === project.sceneId) ?? scenes[0];

    const jobId = `job_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    const job = await store.saveJob({
      id: jobId,
      projectId,
      tier: tier.id,
      model: tier.model,
      status: 'running',
      progress: 10,
      stageLabel: tier.id === 'real_cut' ? '正在准备实拍素材与配音...' : '正在准备素材并提交视频生成任务...',
      providerTaskId: null,
      error: null,
      fallbackSuggested: false,
      outputVideo: null,
      outputThumbnail: null,
    });

    await store.updateProject(projectId, (cur) => ({
      ...cur,
      tier: tier.id,
      latestJobId: jobId,
    }));
    emit('job.updated', { job });

    // Execute submission asynchronously so HTTP/MCP calls return immediately.
    void executeJobSubmission(jobId, project, scene, tier).catch(async (err) => {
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
    });

    return job;
  }

  async function synthesizeProjectAudio(project, scene, jobId) {
    const voiceText = (project.shots || [])
      .map((s) => s.voiceover)
      .filter(Boolean)
      .join('，');

    let voiceMedia = null;
    let bgmMedia = null;

    if (voiceText) {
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

    if (project.includeBgm !== false && scene.bgmMood) {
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

    return { voiceMedia, bgmMedia };
  }

  async function updateJobProgress(jobId, progress, stageLabel, extra = {}) {
    const updated = await store.updateJob(jobId, { progress, stageLabel, ...extra });
    emit('job.updated', { job: updated });
    return updated;
  }

  async function finalizeJobWithVideo(job, project, rawVideoMeta, { voiceMedia = null, bgmMedia = null } = {}) {
    let finalVideo = rawVideoMeta;
    const ffStatus = await ffmpeg.checkAvailable();

    if (ffStatus.available && (voiceMedia || bgmMedia)) {
      await updateJobProgress(job.id, 85, '正在用本地 FFmpeg 合成口播配音与背景音乐...');
      const rawMeta = await mediaStore.getMeta(rawVideoMeta.id);
      const voiceMeta = voiceMedia ? await mediaStore.getMeta(voiceMedia.id) : null;
      const bgmMeta = bgmMedia ? await mediaStore.getMeta(bgmMedia.id) : null;
      const tempOut = join(mediaStore.mediaDirPath(), `mux_${randomUUID().slice(0, 8)}.mp4`);
      try {
        await ffmpeg.muxVideoWithAudio({
          videoPath: rawMeta.filePath,
          voicePath: voiceMeta?.filePath ?? null,
          bgmPath: bgmMeta?.filePath ?? null,
          outputPath: tempOut,
        });
        finalVideo = await mediaStore.saveFromLocalPath(tempOut, {
          filename: `${project.productName || '带货成片'}.mp4`,
          kind: 'video',
          projectId: project.id,
        });
      } finally {
        await unlink(tempOut).catch(() => {});
      }
    }

    let thumbMeta = null;
    if (ffStatus.available) {
      const finalFile = await mediaStore.getMeta(finalVideo.id);
      const tempThumb = join(mediaStore.mediaDirPath(), `thumb_${randomUUID().slice(0, 8)}.jpg`);
      try {
        await ffmpeg.extractThumbnail(finalFile.filePath, tempThumb);
        thumbMeta = await mediaStore.saveFromLocalPath(tempThumb, {
          filename: `${project.productName || 'cover'}.jpg`,
          kind: 'image',
          projectId: project.id,
        });
      } catch {
        thumbMeta = null;
      } finally {
        await unlink(tempThumb).catch(() => {});
      }
    }

    const completedJob = await store.updateJob(job.id, {
      status: 'completed',
      progress: 100,
      stageLabel: '成片已就绪，可预览与导出',
      outputVideo: { id: finalVideo.id, url: finalVideo.url },
      outputThumbnail: thumbMeta ? { id: thumbMeta.id, url: thumbMeta.url } : null,
    });

    const updatedProject = await store.updateProject(project.id, (cur) => ({
      ...cur,
      outputVideo: { id: finalVideo.id, url: finalVideo.url, updatedAt: new Date().toISOString() },
      outputThumbnail: thumbMeta ? { id: thumbMeta.id, url: thumbMeta.url } : cur.outputThumbnail,
    }));

    emit('job.updated', { job: completedJob });
    emit('project.updated', { project: updatedProject });
    return completedJob;
  }

  async function executeJobSubmission(jobId, project, scene, tier) {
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

      const { voiceMedia, bgmMedia } = await synthesizeProjectAudio(project, scene, jobId);
      await updateJobProgress(jobId, 75, '正在快速剪辑拼接实拍片段...');
      const voiceMeta = voiceMedia ? await mediaStore.getMeta(voiceMedia.id) : null;
      const bgmMeta = bgmMedia ? await mediaStore.getMeta(bgmMedia.id) : null;
      const tempOut = join(mediaStore.mediaDirPath(), `realcut_${randomUUID().slice(0, 8)}.mp4`);
      let finalVideo;
      try {
        await ffmpeg.concatRealClips({
          clipPaths,
          voicePath: voiceMeta?.filePath ?? null,
          bgmPath: bgmMeta?.filePath ?? null,
          outputPath: tempOut,
          ratio: project.ratio || '9:16',
          maxDuration: Number(project.duration) || 10,
        });
        finalVideo = await mediaStore.saveFromLocalPath(tempOut, {
          filename: `${project.productName || '实拍带货'}.mp4`,
          kind: 'video',
          projectId: project.id,
        });
      } finally {
        await unlink(tempOut).catch(() => {});
      }
      const job = await store.getJob(jobId);
      await finalizeJobWithVideo(job, project, finalVideo, {});
      return;
    }

    await updateJobProgress(jobId, 20, '正在上传商品锁定参考图...');
    const productUrls = await uploadProjectImagesToProvider(project);
    let firstFrameUrl = productUrls[0] || '';
    if (project.lockFrame?.id) {
      const lockMeta = await mediaStore.getMeta(project.lockFrame.id);
      if (lockMeta) {
        const up = await uploader.upload(lockMeta.filePath);
        if (up?.url) firstFrameUrl = up.url;
      }
    }

    let audioAssets = { voiceMedia: null, bgmMedia: null };
    if (!tier.nativeAudio) {
      audioAssets = await synthesizeProjectAudio(project, scene, jobId);
    }

    await updateJobProgress(jobId, 60, `正在向 ${tier.label} 提交视频生成任务...`);
    const prompt = compileVideoPrompt(project, scene, tier.id, productUrls.length);
    const refImgs = firstFrameUrl ? [firstFrameUrl, ...productUrls.filter((u) => u !== firstFrameUrl)] : productUrls;

    const submitted = await matrix.submitVideo({
      model: tier.model,
      prompt,
      duration: Math.min(15, Math.max(4, Number(project.duration) || tier.defaultDuration)),
      resolution: tier.defaultResolution,
      ratio: project.ratio || '9:16',
      mode: tier.id === 'flagship_h3' && refImgs.length ? 'collection' : 'keyframe',
      firstFrameUrl,
      referenceImageUrls: refImgs,
    });

    await updateJobProgress(jobId, 68, '云端视频渲染排队中，可关闭弹窗稍后回来查看...', {
      status: 'polling',
      providerTaskId: submitted.taskId,
      providerModel: submitted.model,
      voiceMediaId: audioAssets.voiceMedia?.id ?? null,
      bgmMediaId: audioAssets.bgmMedia?.id ?? null,
    });
  }

  async function pollPendingJobsOnce() {
    if (pollingBusy) return;
    pollingBusy = true;
    try {
      const jobs = await store.listJobs();
      const pending = jobs.filter((j) => j.status === 'polling' && j.providerTaskId);
      for (const job of pending) {
        try {
          const res = await matrix.queryVideo({
            taskId: job.providerTaskId,
            model: job.providerModel || job.model,
            projectId: job.projectId,
          });
          if (res.state === 'done' && res.media) {
            const project = await store.getProject(job.projectId);
            if (!project) continue;
            const voiceMedia = job.voiceMediaId ? await mediaStore.getMeta(job.voiceMediaId) : null;
            const bgmMedia = job.bgmMediaId ? await mediaStore.getMeta(job.bgmMediaId) : null;
            await finalizeJobWithVideo(job, project, res.media, { voiceMedia, bgmMedia });
          } else {
            const nextProg = Math.min(82, (Number(job.progress) || 68) + 2);
            await updateJobProgress(job.id, nextProg, `云端渲染中（${res.providerStatus || 'processing'}）...`);
          }
        } catch (err) {
          const failedJob = await store.updateJob(job.id, {
            status: 'failed',
            progress: 100,
            stageLabel: '生成失败',
            error: String(err?.message ?? err),
          });
          emit('job.updated', { job: failedJob });
        }
      }
    } finally {
      pollingBusy = false;
    }
  }

  async function restore() {
    if (!pollTimer) {
      pollTimer = setInterval(() => {
        void pollPendingJobsOnce();
      }, VIDEO_POLL_MS);
    }
    // Kick one non-blocking poll soon after restart so pending jobs resume immediately.
    setTimeout(() => {
      void pollPendingJobsOnce();
    }, 800).unref?.();
  }

  function dispose() {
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

  return {
    loadScenes,
    loadPresets,
    subscribeSse,
    emit,
    createProject,
    analyzeProduct,
    analyzeReferenceVideo,
    generateScript,
    updateScript,
    fixProjectCompliance,
    generateLockFrame,
    startVideoGeneration,
    pollPendingJobsOnce,
    restore,
    dispose,
  };
}
