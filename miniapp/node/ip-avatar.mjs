/**
 * v2.4 / v2.8 数字人 IP 工坊：真人形象 H3 Image 网感优化 + 多机位定妆包 + IP 档案规范化 + 口播提示词构建。
 */

export const IP_AVATAR_STYLES = [
  {
    id: 'studio_founder',
    label: '质感主理人棚拍',
    badge: '最推荐 · 强信任',
    desc: '柔光箱立体布光 + 温暖工作室景深，形神还原本人但更有头部主理人质感',
    lighting: '柔光箱主光搭配细腻轮廓光（蝴蝶光/伦勃朗软光），肤质自然通透不假面',
    wardrobe: '简约高级感针织或轻西装外套，配色干净衬肤色',
    background: '虚化精致主理人工作室/书架暖光背景，带轻微电影感景深',
  },
  {
    id: 'cozy_lifestyle',
    label: '自然居家松弛感',
    badge: '种草高转化',
    desc: '窗边自然光 + 真实生活感，像朋友面对面安利好物，完播率高',
    lighting: '柔和窗边自然侧逆光，温暖通透，保留真实肌肤纹理与自然气色',
    wardrobe: '舒适显气色的浅色卫衣/棉麻衬衫，居家精致松弛感',
    background: '干净明亮的现代客厅/书桌一角，柔和虚化绿植与暖色台灯',
  },
  {
    id: 'pro_educator',
    label: '轻职场干货博主',
    badge: '成分党 / 测评',
    desc: '干净利落专业布光，突出权威感与说服力，适合深度拆解与避坑口播',
    lighting: '干净明亮的商业棚拍光，眼神光清晰，画面锐利清爽',
    wardrobe: '利落衬衫或极简纯色打底，搭配细节配饰提升精致度',
    background: '极简浅灰/米白高级质感墙面，带克制的暖光渐变与桌面道具虚化',
  },
  {
    id: 'outdoor_vlog',
    label: '户外随拍网感',
    badge: '强网感 / 吸睛',
    desc: '咖啡馆/街角黄金时刻自然光，网感强、不僵硬，适合热点话题与随拍带货',
    lighting: '午后黄金时刻自然柔光，发丝带淡淡金边，色彩通透有网感',
    wardrobe: '时髦日常轻潮穿搭，剪裁利落显精神',
    background: '高颜值网红咖啡馆/城市绿荫街角虚化背景，电影级浅景深',
  },
];

export const IP_AVATAR_POSES = [
  {
    id: 'talking_head',
    label: '正面口播特写',
    roleHint: '开场黄金 3 秒钩子 / 强交流感口播',
    prompt: '短视频口播黄金中近景构图（胸部以上），人物正对镜头眼神真诚有交流感，嘴角带自然微扬亲和力，头部与肩部留出合理呼吸感，底部留出 25% 字幕安全区。',
  },
  {
    id: 'holding_product',
    label: '手持展示半身',
    roleHint: '商品展示 / 信任背书 / 结尾促单',
    prompt: '中近景半身构图，人物面对镜头自然微笑，单手微抬呈自然展示好物的手势（手部干净自然不畸形），身体微侧 15 度更有镜头感。',
  },
  {
    id: 'side_interact',
    label: '微侧互动中景',
    roleHint: '中段干货拆解 / 问答互动防站桩',
    prompt: '微侧 30 度互动中景构图，人物身体轻转向镜头一侧并配合自然手势讲解，眼神带交流感与故事感，画面留出侧边空间便于叠加卖点花字。',
  },
];

export function getIpAvatarStyle(styleId) {
  return IP_AVATAR_STYLES.find((s) => s.id === styleId) ?? IP_AVATAR_STYLES[0];
}

export function getIpAvatarPose(poseId) {
  return IP_AVATAR_POSES.find((p) => p.id === poseId) ?? IP_AVATAR_POSES[0];
}

/**
 * 构建用于 H3 Image (`generate_image` + `reference_images`) 的「形神兼备 + 网感优化」定妆提示词。
 */
export function buildIpAvatarPrompt({
  styleId = 'studio_founder',
  personaNotes = '',
  appearanceNotes = '',
  pose = 'talking_head',
  ratio = '9:16',
  variantIndex = 0,
} = {}) {
  const style = getIpAvatarStyle(styleId);
  const poseObj = getIpAvatarPose(pose);

  const variantNuance = [
    '镜头焦段 50mm 经典人像视角，表情自然亲切，网感高级不刻意。',
    '镜头焦段 35mm 微近景互动视角，神态更生动有感染力，像正在开口分享干货。',
    '镜头焦段 85mm 杂志级质感人像，背景虚化更柔和，主理人氛围拉满。',
  ][Number(variantIndex) % 3];

  const extra = [
    personaNotes ? `人设气质：${String(personaNotes).trim()}。` : '',
    appearanceNotes ? `个人特征补充：${String(appearanceNotes).trim()}。` : '',
  ].filter(Boolean).join(' ');

  return [
    `严格以参考图中的真实人物为唯一原型进行网感短视频定妆精修（${ratio}画幅，2K 超清人像摄影）。`,
    '核心铁律（形神一致）：100% 保留参考图本人的五官比例、眼型、鼻梁、嘴型、脸型骨相、年龄感与独特神态特征，一眼认出就是本人，严禁磨皮过度或替换成千篇一律的 AI 网红脸。',
    `风格升级（${style.label}）：${style.lighting}；穿搭调整为${style.wardrobe}；背景为${style.background}。`,
    poseObj.prompt,
    variantNuance,
    extra,
    '真实单反相机实拍质感，自然眼神光，无多余文字、无水印、无边框、无畸变。',
  ].filter(Boolean).join(' ');
}

function normalizePosePack(rawPack, avatarMedia, secondaryPoseMedia) {
  const src = rawPack && typeof rawPack === 'object' ? rawPack : {};
  const hasExplicitOtherPose = Object.keys(src).some((k) => k !== 'talking_head' && src[k]);
  const talkingHead = src.talking_head ?? (hasExplicitOtherPose ? null : avatarMedia) ?? null;
  const holdingProduct = src.holding_product ?? secondaryPoseMedia ?? null;
  const sideInteract = src.side_interact ?? null;
  const pack = {};
  if (talkingHead) pack.talking_head = talkingHead;
  if (holdingProduct) pack.holding_product = holdingProduct;
  if (sideInteract) pack.side_interact = sideInteract;
  return pack;
}

export function normalizeIpAvatar(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const style = getIpAvatarStyle(raw.styleId);
  const catchphrases = Array.isArray(raw.catchphrases)
    ? raw.catchphrases.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 6)
    : String(raw.catchphrases || '')
        .split(/[、，,\n]+/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 6);

  const avatarMedia = raw.avatarMedia ?? raw.lockFrame ?? raw.posePack?.talking_head ?? null;
  const secondaryPoseMedia = raw.secondaryPoseMedia ?? raw.posePack?.holding_product ?? null;
  const posePack = normalizePosePack(raw.posePack, avatarMedia, secondaryPoseMedia);

  return {
    assetId: String(raw.assetId || raw.id || '').trim() || null,
    name: String(raw.name || '我的数字人 IP').trim(),
    styleId: style.id,
    styleLabel: style.label,
    personaNotes: String(raw.personaNotes || '').trim(),
    appearanceNotes: String(raw.appearanceNotes || '').trim(),
    catchphrases,
    voiceId: String(raw.voiceId || 'male-qn-qingse').trim(),
    voiceEmotion: String(raw.voiceEmotion || 'happy').trim(),
    avatarMedia,
    secondaryPoseMedia,
    posePack,
    sourcePhotos: Array.isArray(raw.sourcePhotos) ? raw.sourcePhotos.filter(Boolean).slice(0, 4) : [],
    voiceSampleMedia: raw.voiceSampleMedia ?? null,
  };
}

/**
 * v2.8 多机位数字人防站桩调度：根据分镜位置与画面语义从 posePack 中挑选最合适的定妆机位。
 */
export function selectIpPoseForShot(ipAvatar, shot = null, idx = 0, totalShots = 1) {
  if (!ipAvatar || typeof ipAvatar !== 'object') return { poseId: 'talking_head', media: null };
  const pack = ipAvatar.posePack && typeof ipAvatar.posePack === 'object' ? ipAvatar.posePack : {};
  const talking = pack.talking_head ?? ipAvatar.avatarMedia ?? null;
  const holding = pack.holding_product ?? ipAvatar.secondaryPoseMedia ?? null;
  const side = pack.side_interact ?? null;

  if (idx === 0) {
    if (talking) return { poseId: 'talking_head', media: talking };
    if (holding) return { poseId: 'holding_product', media: holding };
    if (side) return { poseId: 'side_interact', media: side };
    return { poseId: 'talking_head', media: null };
  }
  if (totalShots > 1 && idx === totalShots - 1) {
    if (holding) return { poseId: 'holding_product', media: holding };
    if (talking) return { poseId: 'talking_head', media: talking };
    if (side) return { poseId: 'side_interact', media: side };
    return { poseId: 'holding_product', media: null };
  }

  const text = `${shot?.role || ''} ${shot?.visualCn || ''}`;
  if (/手持|同框|背书|促单|下单/.test(text) && holding) {
    return { poseId: 'holding_product', media: holding };
  }
  if (side && idx % 2 === 1) {
    return { poseId: 'side_interact', media: side };
  }
  if (holding && idx % 2 === 0) {
    return { poseId: 'holding_product', media: holding };
  }
  if (talking) return { poseId: 'talking_head', media: talking };
  if (side) return { poseId: 'side_interact', media: side };
  if (holding) return { poseId: 'holding_product', media: holding };
  return { poseId: 'talking_head', media: null };
}

/**
 * 为绑定了数字人 IP 的项目生成「IP 口播 + A/B-Roll 防站桩」分镜运镜提示增强。
 */
export function decorateShotsForIpTalk(shots = [], ipAvatar = null, productName = '') {
  if (!Array.isArray(shots) || !shots.length || !ipAvatar) return shots;
  const ipName = ipAvatar.name || '主理人数字人';
  const prod = productName || '商品';
  return shots.map((shot, idx) => {
    if (idx === 0) {
      return {
        ...shot,
        visualCn: shot.visualCn?.includes(ipName)
          ? shot.visualCn
          : `${ipName}正对镜头近景口播抛出黄金3秒钩子，表情真诚有网感，${shot.visualCn || ''}`.trim(),
        cameraHint: shot.cameraHint || '中近景缓慢微推，聚焦主理人眼神与口型交流感',
      };
    }
    if (idx === shots.length - 1) {
      return {
        ...shot,
        visualCn: shot.visualCn?.includes(ipName)
          ? shot.visualCn
          : `${ipName}手持${prod}同框出镜做信任背书与促单引导，自然微笑点头`,
        cameraHint: shot.cameraHint || '半身定格微拉，人物与商品清晰同框',
      };
    }
    return shot;
  });
}
