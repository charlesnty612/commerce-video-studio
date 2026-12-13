import {
  toText,
  normalizeSceneId,
  SCENE_META,
  buildDeterministicProductDna,
  buildContext,
  trimSentence,
  normalizePoints,
  dedupe,
  fill,
  round1,
} from './dna.mjs';

/* ------------------------------------------------------------------ */
/* 5. 双轨提示词编译                                                   */
/* ------------------------------------------------------------------ */

function orientationLabel(ratio) {
  const normalized = toText(ratio);
  if (normalized === '16:9' || normalized === '4:3') return '横屏';
  if (normalized === '1:1') return '方图';
  return '竖屏';
}

function resolveSceneId({ project = {}, scene = {}, productDna = null }) {
  return normalizeSceneId(scene?.id || project?.sceneId || productDna?.recommendedSceneId);
}

function resolveDna({ project = {}, scene = {}, productDna = null, sceneId }) {
  if (productDna && typeof productDna === 'object') return productDna;
  return buildDeterministicProductDna({
    productName: project?.productName,
    filename: project?.filename || project?.productFilename || '',
    visionDescription: project?.visionDescription || project?.aiAnalysisNote || '',
    sellingPoints: project?.sellingPoints,
    targetAudience: project?.targetAudience,
    sceneId,
  });
}

/**
 * 编译锁品首帧 / 尾帧图片提示词。
 * @param {{project?:object,scene?:object,productDna?:object|null,workflowOption?:object|null,slot?:'first'|'last'}} [input]
 * @returns {string}
 */
export function compileImagePrompt({
  project = {},
  scene = {},
  productDna = null,
  workflowOption = null,
  slot = 'first',
} = {}) {
  const p = project && typeof project === 'object' ? project : {};
  const s = scene && typeof scene === 'object' ? scene : {};
  const sceneId = resolveSceneId({ project: p, scene: s, productDna });
  const meta = SCENE_META[sceneId];
  const dna = resolveDna({ project: p, scene: s, productDna, sceneId });
  const ctx = buildContext({ project: p, dna, scene: s });

  const ratio = toText(p.ratio) || toText(s.defaultRatio) || '9:16';
  const isLast = slot === 'last';
  const rawGuide = toText(s.imagePromptGuide) || meta.imageGuide;
  const guide = isLast ? rawGuide.replace(/首帧/g, '尾帧') : rawGuide;
  const style = toText(workflowOption?.visualStyle)
    || toText(workflowOption?.imageStyle)
    || toText(p.style)
    || toText(s.defaultStyle)
    || '真实商业摄影';

  const shots = Array.isArray(p.shots) ? p.shots : [];
  const firstVisual = toText(shots.find((item) => toText(item?.visualCn))?.visualCn);
  const lastVisual = toText([...shots].reverse().find((item) => toText(item?.visualCn))?.visualCn);

  const appearanceNotes = toText(p.modelAppearanceNotes);
  const parts = [
    fill(guide, ctx),
    isLast ? meta.lastFrame : meta.firstFrame,
    isLast
      ? `尾帧画面：${lastVisual || `${ctx.product}使用后的定妆画面`}`
      : `首帧画面：${firstVisual || `${ctx.product}实物定妆画面，商品正面朝向镜头`}`,
    `外观锁定：${ctx.anchor}`,
    appearanceNotes ? `出镜人设：${appearanceNotes}` : '',
    `画面风格：${style}`,
    `构图与比例：${ratio} ${orientationLabel(ratio)}，主体清晰占画面视觉重心，留出字幕安全区`,
    '禁止改变商品造型、配色、Logo 与包装文字，禁止多余手指、乱码文字、水印与拼接痕迹',
  ];

  if (isLast) {
    parts.push('与首帧保持同一模特、同一服装、同一场景与光位，形成首尾呼应，可直接作为尾帧使用');
  }

  return `${parts.map(trimSentence).filter(Boolean).join('。')}。`;
}

function buildShotLine(shot, index, { withDialogueTag = false, compact = false } = {}) {
  // 单镜生成时仍然标注它在整片里的真实镜号，方便后期按序拼接。
  const order = Math.max(1, Math.round(Number(shot?.order) || index + 1));
  const seconds = Math.max(1, Math.round(Number(shot?.seconds) || 3));
  const visual = toText(shot?.visualCn) || '商品实物展示';
  const camera = toText(shot?.cameraHint);
  const onScreen = toText(shot?.onScreenText);
  const voice = toText(shot?.voiceover);

  const segments = [`[Shot ${order}] (${seconds}s) ${visual}`];
  if (camera) segments.push(`运镜：${camera}`);
  if (onScreen) segments.push(`字幕：“${onScreen}”`);
  if (voice) {
    segments.push(withDialogueTag ? `(S${order}) 中文对白：“${voice}”` : `中文口播：“${voice}”`);
  }
  return segments.join('；');
}

/**
 * 编译视频提示词，支持省额度套餐版 / 极速高清版 / 有声旗舰版三档规范。
 * 传入 shot 时只描述该单镜（多镜模式下逐镜生成）；不传则使用整片分镜。
 * @param {{project?:object,scene?:object,productDna?:object|null,workflowOption?:object|null,tierId?:string,shot?:object|null,refCount?:number,useFirstLast?:boolean}} [input]
 * @returns {string}
 */
export function compileVideoPrompt({
  project = {},
  scene = {},
  productDna = null,
  workflowOption = null,
  tierId = 'token_plan',
  shot = null,
  refCount = 0,
  useFirstLast = false,
  hasIpAvatar = undefined,
  hasVoiceSample = false,
} = {}) {
  const p = project && typeof project === 'object' ? project : {};
  const s = scene && typeof scene === 'object' ? scene : {};
  const sceneId = resolveSceneId({ project: p, scene: s, productDna });
  const meta = SCENE_META[sceneId];
  const dna = resolveDna({ project: p, scene: s, productDna, sceneId });
  const ctx = buildContext({ project: p, dna, scene: s });

  const ratio = toText(p.ratio) || toText(s.defaultRatio) || '9:16';
  const style = toText(workflowOption?.visualStyle) || toText(p.style) || toText(s.defaultStyle) || '真实商业';
  const tier = toText(tierId) || 'token_plan';
  const refs = Math.max(0, Number(refCount) || 0);

  const sourceShots = shot
    ? [shot]
    : (Array.isArray(p.shots) && p.shots.length ? p.shots : []);

  const shots = sourceShots.length
    ? sourceShots
    : [{
        order: 1,
        seconds: Number(p.duration) || Number(s.defaultDuration) || meta.defaultDuration || 6,
        visualCn: `${ctx.product}实物特写：${dna.moneyShot}`,
        cameraHint: '缓慢推近，稳定不抖',
        voiceover: '',
        onScreenText: '',
      }];

  const totalSeconds = round1(
    shots.reduce((acc, item) => acc + (Number(item?.seconds) || 0), 0)
    || Number(p.duration)
    || meta.defaultDuration
    || 6,
  );

  const firstShot = shots[0];
  const lastShot = shots[shots.length - 1];
  const firstVisual = toText(firstShot?.visualCn);
  const lastVisual = toText(lastShot?.visualCn);
  const firstCamera = toText(firstShot?.cameraHint) || '缓慢推近';
  const appearanceNotes = toText(p.modelAppearanceNotes);
  const modelLine = appearanceNotes ? `出镜人设：${appearanceNotes}。` : '';

  const fl2vaLine = useFirstLast
    ? `FL2VA 首尾帧衔接：以首帧（${firstVisual || `${ctx.product}定妆特写`}）为起点，镜头${firstCamera}平滑运动，自然过渡到尾帧（${lastVisual || meta.lastFrame}），动作连贯不跳切，光位、色温与背景保持一致，商品形变为零`
    : '';

  const ipAvatar = p.ipAvatar && typeof p.ipAvatar === 'object' ? p.ipAvatar : null;
  const ipEnabled = hasIpAvatar === undefined ? Boolean(ipAvatar?.avatarMedia?.id) : Boolean(hasIpAvatar);
  const ipPersonaLine = ipEnabled
    ? `出镜数字人IP「${toText(ipAvatar?.name) || '主理人'}」${ipAvatar?.personaNotes ? `（${toText(ipAvatar.personaNotes)}）` : ''}自然面对镜头口播，表情生动有网感，口型与台词严丝合缝。`
    : '';

  if (tier === 'flagship_h3') {
    let refLine;
    if (ipEnabled && !useFirstLast) {
      const prodRef = refs > 0
        ? ` @图片2 是${ctx.product}的商品参考图，同框展示时必须保留其外观、配色与包装文字不变形。`
        : '';
      const audioRef = hasVoiceSample
        ? ' @音频1 是主理人本人声线参考，人物口播音色与语气须贴近 @音频1。'
        : '';
      refLine = `For the target video, @图片1 是出镜数字人IP本人定妆形象，必须严格保持其五官比例、骨相、发型与网感造型一致，全程自然口播且口型与中文台词精准同步。${prodRef}${audioRef}`;
    } else if (ipEnabled && useFirstLast) {
      refLine = `For the target video, 首帧为出镜数字人IP本人定妆形象，必须严格保持其五官比例、骨相、发型与网感造型一致，全程自然口播且口型与中文台词精准同步；${ctx.product}外观、轮廓、配色与包装文字须保持稳定不变形。`;
    } else if (refs > 0) {
      refLine = `For the target video, @图片1 是${ctx.product}的商品参考图，必须保留其外观、轮廓、配色、材质、Logo 与包装文字，不得重绘、改造或复制成多个不同版本。`;
    } else {
      refLine = `For the target video, ${ctx.product} must follow the attached reference exactly: silhouette, color, material, logo and packaging text stay unchanged.`;
    }
    const description = [
      `${orientationLabel(ratio)}${ratio}电商带货短片，总时长约${totalSeconds}秒，${style}风格，主体为${ctx.product}（${ctx.lockShort}）。`,
      ipPersonaLine,
      modelLine,
      shots.map((item, index) => buildShotLine(item, index, { withDialogueTag: true })).join(' '),
      fl2vaLine,
    ].filter(Boolean).join(' ');
    return [
      refLine,
      `integrated_multimodal_description: ${description}`,
      `overall_soundscape: ${toText(s.audioGuide) || meta.soundscape}`,
      `non_diegetic_music: ${toText(s.bgmMood) || meta.music}`,
    ].join('\n');
  }

  const compactShotLines = shots
    .map((item, index) => buildShotLine(item, index, { compact: true }))
    .join(' ');
  const singleShotNote = shot
    ? `本段只生成整片第 ${Math.max(1, Math.round(Number(shot?.order) || 1))} 镜，前后镜头另行生成。`
    : '';

  if (tier === 'fast_h3_max') {
    return [
      singleShotNote,
      `${orientationLabel(ratio)}${ratio}，${totalSeconds}秒，${style}带货短视频。`,
      ipPersonaLine,
      modelLine,
      compactShotLines,
      '镜头运动连贯，推拉摇移平滑有呼吸感，动作之间不跳切。',
      `质感：${meta.texture}；商品${ctx.lockShort}全程稳定不变形、不闪烁、不重绘。`,
      fl2vaLine,
    ].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  }

  const guide = toText(s.videoPromptGuide) || meta.videoGuide;
  return [
    singleShotNote,
    fill(guide, ctx),
    ipPersonaLine,
    modelLine,
    compactShotLines,
    `画面干净，主体居中偏下，节奏利落；商品${ctx.lockShort}保持不变形。`,
    fl2vaLine,
  ].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
}
