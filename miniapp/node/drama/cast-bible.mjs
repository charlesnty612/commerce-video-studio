import { DRAMA_VOICE_PRESETS, evaluateDialoguePacing, evaluateImplantRhythm } from './templates.mjs';

/**
 * v3.4 多角色卡司圣经与 MiniMax H3 分段一致性路由器。
 *
 * 解决 H3 单段最长 15s、30s+ 需分段时的视觉/角色/光影漂移问题：
 * - 第 1 段（opening_collection）：强制透传「角色定妆 + 主场景空镜 + 商品道具」最多 9 张 reference_images。
 * - 连续动作段（chain_last_frame）：基于 FFmpeg 抽取的上段末尾清晰尾帧走 FL2VA 首尾帧接力。
 * - 正反打/切景别段（cut_collection）：透传「角色定妆 + 场景空镜 + 商品道具 + 上段尾帧」与上段视频锚点 reference_videos。
 */

const VALID_VOICE_IDS = new Set(DRAMA_VOICE_PRESETS.map((v) => v.id));
const VALID_STRATEGIES = new Set(['opening_collection', 'chain_last_frame', 'cut_collection']);

export function normalizeVoiceId(voiceId, fallback = 'female-shaonv') {
  const val = String(voiceId || '').trim();
  if (VALID_VOICE_IDS.has(val)) return val;
  return val || fallback;
}

export function normalizeTransitionStrategy(strategy, index = 0) {
  const val = String(strategy || '').trim();
  if (VALID_STRATEGIES.has(val)) return val;
  if (index === 0) return 'opening_collection';
  return index === 1 ? 'cut_collection' : 'chain_last_frame';
}

export function normalizeDramaConfig(raw = {}) {
  const cast = (Array.isArray(raw.cast) ? raw.cast : []).slice(0, 4).map((c, idx) => ({
    id: String(c?.id || `cast_${idx + 1}`),
    role: String(c?.role || (idx === 0 ? 'protagonist' : 'rival')),
    name: String(c?.name || `角色${idx + 1}`).trim(),
    persona: String(c?.persona || '').trim(),
    appearance: String(c?.appearance || '').trim(),
    outfitAnchor: String(c?.outfitAnchor || '').trim(),
    voiceId: normalizeVoiceId(c?.voiceId, idx === 0 ? 'female-shaonv' : 'female-yujie'),
    emotionDefault: String(c?.emotionDefault || 'neutral').trim(),
    subtitleColor: /^#[0-9A-Fa-f]{6}$/.test(String(c?.subtitleColor || ''))
      ? String(c.subtitleColor)
      : (idx === 0 ? '#FFFFFF' : '#FFE066'),
    avatarMediaId: String(c?.avatarMediaId || '').trim(),
    avatarUrl: String(c?.avatarUrl || '').trim(),
  }));

  const segments = (Array.isArray(raw.segments) ? raw.segments : []).slice(0, 6).map((seg, idx) => {
    const durationSec = Math.max(5, Math.min(15, Math.round(Number(seg?.durationSec) || 10)));
    const dialogue = (Array.isArray(seg?.dialogue) ? seg.dialogue : []).map((d, dIdx) => ({
      id: String(d?.id || `dlg_${idx + 1}_${dIdx + 1}`),
      speakerId: String(d?.speakerId || cast[0]?.id || 'cast_lead'),
      type: d?.type === 'os' || d?.type === 'narrator' ? d.type : 'dialogue',
      emotion: String(d?.emotion || 'neutral').trim(),
      text: String(d?.text || '').trim(),
    }));
    return {
      index: idx,
      id: String(seg?.id || `seg_${idx + 1}`),
      title: String(seg?.title || `第 ${idx + 1} 段`).trim(),
      durationSec,
      productVisible: Boolean(seg?.productVisible),
      transitionStrategy: normalizeTransitionStrategy(seg?.transitionStrategy, idx),
      bgmMood: String(seg?.bgmMood || (idx === 0 ? 'tense' : idx === 1 ? 'twist' : 'upbeat')),
      sfxCue: String(seg?.sfxCue || (idx === 0 ? 'whoosh' : idx === 1 ? 'impact' : 'ding')),
      cameraHint: String(seg?.cameraHint || '').trim(),
      castIds: Array.isArray(seg?.castIds) && seg.castIds.length ? seg.castIds.map(String) : cast.map((c) => c.id),
      visualPrompt: String(seg?.visualPrompt || '').trim(),
      dialogue,
      pacing: evaluateDialoguePacing(dialogue, durationSec),
      status: String(seg?.status || 'pending'),
      videoMedia: seg?.videoMedia || null,
      lastFrameMedia: seg?.lastFrameMedia || null,
      qcReport: seg?.qcReport || null,
      // 已付费的云端任务标识必须跨 normalize/update 保留，否则轮询/恢复无从下手
      taskId: String(seg?.taskId || '').trim(),
      model: String(seg?.model || '').trim(),
      h3Routing: seg?.h3Routing && typeof seg.h3Routing === 'object' ? seg.h3Routing : null,
      compiledPrompt: String(seg?.compiledPrompt || ''),
      error: String(seg?.error || ''),
    };
  });

  const scene = {
    name: String(raw?.scene?.name || '现代室内实景').trim(),
    locationAnchor: String(raw?.scene?.locationAnchor || '暖光室内生活场景，景深柔和').trim(),
    lightingAnchor: String(raw?.scene?.lightingAnchor || '自然柔光，色温一致').trim(),
    anchorMediaId: String(raw?.scene?.anchorMediaId || '').trim(),
    anchorUrl: String(raw?.scene?.anchorUrl || '').trim(),
  };

  return {
    templateId: String(raw?.templateId || 'bestie_twist'),
    templateTitle: String(raw?.templateTitle || '短剧带货'),
    seriesTitle: String(raw?.seriesTitle || '带货小剧场').trim(),
    episodeNumber: Math.max(1, Math.round(Number(raw?.episodeNumber) || 1)),
    totalEpisodes: Math.max(1, Math.round(Number(raw?.totalEpisodes) || 1)),
    totalDuration: segments.reduce((sum, seg) => sum + seg.durationSec, 0),
    segmentPlan: segments.map((seg) => seg.durationSec),
    scene,
    cast,
    segments,
    jCutLeadSec: (() => {
      const v = Number(raw?.jCutLeadSec ?? 0.3);
      return Number.isFinite(v) ? Math.max(0, Math.min(0.8, v)) : 0.3;
    })(),
    showEpisodeBadge: raw?.showEpisodeBadge !== false,
    implantRhythm: evaluateImplantRhythm(segments),
  };
}

/**
 * 构建角色定妆照提示词（锁死长相、穿搭、机位与光色，供全剧 3 段复用）。
 */
export function buildCharacterPortraitPrompt(character, scene = {}) {
  const parts = [
    '9:16 竖屏高清写实人物定妆照，中近景半身正面微微侧身，表情自然生动',
    character?.appearance ? `外貌特征：${character.appearance}` : '自然真实的年轻亚洲人像',
    character?.outfitAnchor ? `固定穿搭：${character.outfitAnchor}` : '',
    scene?.locationAnchor ? `环境基调：${scene.locationAnchor}` : '',
    scene?.lightingAnchor ? `光影色温：${scene.lightingAnchor}` : '',
    '电影级实拍质感，皮肤纹理真实，无文字、无水印、无边框，用于多镜头短剧角色一致性锁定',
  ];
  return parts.filter(Boolean).join('；');
}

/**
 * 构建固定主场景空镜提示词（确保跨段切景别时背景装修与光位一致）。
 */
export function buildSceneAnchorPrompt(scene = {}) {
  const parts = [
    '9:16 竖屏高清实景空镜（画面中无人），用于短剧多段视频场景一致性锚定',
    scene?.locationAnchor ? `场景布置：${scene.locationAnchor}` : '温馨现代室内环境',
    scene?.lightingAnchor ? `光影色温：${scene.lightingAnchor}` : '柔和自然光',
    '真实电影摄影机质感，构图留出人物站位空间，无文字、无水印',
  ];
  return parts.filter(Boolean).join('；');
}

/**
 * 编译单段 H3 视频提示词：注入角色穿搭锚点、场景光影锚点、自然道具交互指令。
 */
export function buildSegmentVideoPrompt({ segment, dramaConfig, productName = '', sellingPoint = '' }) {
  const activeCast = (dramaConfig?.cast || []).filter((c) => (segment?.castIds || []).includes(c.id));
  const castSpec = activeCast
    .map((c) => `${c.name}（${[c.appearance, c.outfitAnchor].filter(Boolean).join('，')}）`)
    .join('；');
  const lines = [
    `9:16 竖屏真人实拍短剧片段（${segment?.durationSec || 10}秒），节奏紧凑自然`,
    castSpec ? `出场角色严格保持定妆一致：${castSpec}` : '',
    dramaConfig?.scene?.locationAnchor ? `固定场景与光影一致：${dramaConfig.scene.locationAnchor}，${dramaConfig.scene.lightingAnchor}` : '',
    segment?.visualPrompt ? `本段剧情画面：${segment.visualPrompt}` : '',
    segment?.cameraHint ? `镜头调度：${segment.cameraHint}` : '',
    segment?.productVisible && productName
      ? `商品道具自然入画：${productName}（${sellingPoint || '外观清晰无形变'}），通过人物拿取/递出/试用自然展示，禁止生硬切白底图`
      : '本段专注人物表情与戏剧冲突，不展示商品包装',
    '画面干净无字幕无水印，人物口型自然，光位与色温连贯',
  ];
  return lines.filter(Boolean).join('。');
}

/**
 * MiniMax H3 分段一致性路由器：
 * 根据当前段序与衔接策略，自动选择 FL2VA 首尾帧接力或 Collection 多参考锚定模式。
 */
function isPublicHttpUrl(url) {
  return /^https?:\/\//i.test(String(url || '').trim());
}

export function selectSegmentH3Strategy({
  segmentIndex = 0,
  segment = {},
  dramaConfig = {},
  productImageUrls = [],
  prevLastFrameUrl = '',
  prevVideoUrl = '',
  referenceAudioUrls = [],
} = {}) {
  const strategy = normalizeTransitionStrategy(segment?.transitionStrategy, segmentIndex);
  // 只把公网 http(s) URL 喂给云端 provider，本地 /api/media/ 路径一律过滤
  const castUrls = (dramaConfig?.cast || [])
    .filter((c) => !segment?.castIds?.length || segment.castIds.includes(c.id))
    .map((c) => c.avatarUrl)
    .filter(isPublicHttpUrl);
  const sceneUrl = isPublicHttpUrl(dramaConfig?.scene?.anchorUrl) ? dramaConfig.scene.anchorUrl : '';
  const propUrls = segment?.productVisible
    ? (Array.isArray(productImageUrls) ? productImageUrls.filter(isPublicHttpUrl) : [])
    : [];
  const publicPrevLastFrameUrl = isPublicHttpUrl(prevLastFrameUrl) ? prevLastFrameUrl : '';
  const publicPrevVideoUrl = isPublicHttpUrl(prevVideoUrl) ? prevVideoUrl : '';

  // 1) 同场景连续动作且具备上段清晰尾帧 -> FL2VA 首帧接力（连续性最强）
  if (segmentIndex > 0 && strategy === 'chain_last_frame' && publicPrevLastFrameUrl) {
    return {
      strategy: 'chain_last_frame',
      h3Mode: 'firstFrame',
      firstFrameUrl: publicPrevLastFrameUrl,
      lastFrameUrl: '',
      referenceImageUrls: [],
      referenceVideos: [],
      referenceAudioUrls: [],
      summary: '链式尾帧接力（承接上段末尾清晰帧）',
    };
  }

  // 2) 首段或正反打切景别 -> H3 多参考 Collection 模式（最多 9 张参考图 + 上段视频光影锚点）
  const dedupedImages = [];
  for (const url of [...castUrls, sceneUrl, ...propUrls, publicPrevLastFrameUrl]) {
    if (url && !dedupedImages.includes(url)) dedupedImages.push(url);
  }
  const referenceImageUrls = dedupedImages.slice(0, 9);
  const referenceVideos = segmentIndex > 0 && publicPrevVideoUrl ? [publicPrevVideoUrl] : [];
  const audioRefs = Array.isArray(referenceAudioUrls) ? referenceAudioUrls.filter(isPublicHttpUrl).slice(0, 3) : [];

  return {
    strategy: segmentIndex === 0 ? 'opening_collection' : 'cut_collection',
    h3Mode: referenceImageUrls.length || referenceVideos.length ? 'collection' : 'text',
    firstFrameUrl: '',
    lastFrameUrl: '',
    referenceImageUrls,
    referenceVideos,
    referenceAudioUrls: audioRefs,
    summary: segmentIndex === 0
      ? `首段多参考锚定（${referenceImageUrls.length} 张资产锚点）`
      : `正反打多参考锚定（${referenceImageUrls.length} 张资产锚点${referenceVideos.length ? ' + 上段光影锚点' : ''}）`,
  };
}
