/**
 * 创意编导引擎 v2.0
 *
 * 职责：
 * 1) 口播节奏校验：按 4.5 字/秒的语速核算每条镜头的字数与秒数是否匹配。
 * 2) Product DNA 视觉解构：从文件名 / 视觉识别 / 卖点里推断品类、锁品锚点、痛点与特写。
 * 3) 创意企划卡：基于 Product DNA 生成 4 张差异化方向。
 * 4) 场景与玩法差异化脚本：短剧、服装、UGC、口播、美妆、零食、探店、模板各自成篇。
 * 5) 双轨提示词编译：锁品首/尾帧图提示词 + 分档视频提示词（含 H3 规范）。
 *
 * 设计约束：
 * - 纯 ESM、无第三方依赖、无副作用，所有返回值均可 JSON 序列化。
 * - 同一入参多次调用结果完全一致（确定性），便于缓存与回放。
 */

/** 中文口播平均语速（字/秒），用于字数与秒数互推。 */
export const SPEAKING_CHARS_PER_SEC = 4.5;

/** 口播编译时使用的目标语速，略低于 4.5 给换气与停顿留余量。 */
const VOICEOVER_TARGET_CPS = 4.2;

const NON_SPEAKABLE_RE = /[\s\p{P}\p{S}]/gu;
const CLAUSE_SPLIT_RE = /(?<=[，。！？；、,.!?;：:])/;
const TERMINAL_RE = /[。！？!?…]$/;

/* ------------------------------------------------------------------ */
/* 通用文本工具                                                        */
/* ------------------------------------------------------------------ */

function toText(value) {
  return String(value ?? '').trim();
}

function dedupe(list) {
  const out = [];
  for (const item of list) {
    const text = toText(item);
    if (text && !out.includes(text)) out.push(text);
  }
  return out;
}

/** 统计真正发音的字符数：剔除空白、标点与符号。 */
function speakableChars(text) {
  return Array.from(String(text ?? '').replace(NON_SPEAKABLE_RE, '')).length;
}

/** 模板占位替换，未知占位符直接清空，避免 {{xxx}} 漏到成品提示词里。 */
function fill(template, ctx = {}) {
  return String(template ?? '')
    .replace(/\{\{(\w+)\}\}/g, (match, key) => {
      const value = ctx[key];
      return value == null || value === '' ? match : String(value);
    })
    .replace(/\{\{\w+\}\}/g, '')
    .trim();
}

function trimSentence(text) {
  return String(text ?? '').trim().replace(/[。；;，,、\s]+$/, '');
}

function round1(value) {
  return Math.round((Number(value) || 0) * 10) / 10;
}

/** 把卖点收敛成 3~4 条干净短句，不足时用兜底卖点补齐。 */
function normalizePoints(list, fallback = []) {
  const source = Array.isArray(list) ? list : (list ? [list] : []);
  const out = [];
  for (const item of source) {
    const text = toText(item).replace(/^[\d.、\-·\s]+/, '').slice(0, 40);
    if (text && !out.includes(text)) out.push(text);
    if (out.length >= 4) break;
  }
  for (const item of fallback) {
    if (out.length >= 3) break;
    const text = toText(item);
    if (text && !out.includes(text)) out.push(text);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 1. 口播节奏校验                                                     */
/* ------------------------------------------------------------------ */

/**
 * 校验单条镜头的口播字数与秒数是否匹配。
 * @param {string} voiceover 口播台词
 * @param {number} seconds 镜头时长（秒）
 * @returns {{charCount:number,recommendedMin:number,recommendedMax:number,estimatedSeconds:number,status:'ok'|'tight'|'overflow',tip:string}}
 */
export function evaluateShotPacing(voiceover, seconds) {
  const charCount = speakableChars(voiceover);
  const sec = Math.max(1, Number(seconds) || 3);
  const recommendedMin = Math.max(4, Math.round(sec * 3.0));
  const recommendedMax = Math.max(8, Math.round(sec * SPEAKING_CHARS_PER_SEC));
  const estimatedSeconds = Number((charCount / SPEAKING_CHARS_PER_SEC).toFixed(1));

  let status = 'ok';
  if (charCount > recommendedMax) status = 'overflow';
  else if (charCount > recommendedMax * 0.88) status = 'tight';

  let tip = `节奏刚好（约 ${estimatedSeconds}s）`;
  if (status === 'overflow') {
    tip = `约需 ${estimatedSeconds}s，超出 ${sec}s 镜头约 ${charCount - recommendedMax} 字，建议精简`;
  } else if (status === 'tight') {
    tip = '节奏略满，注意语速';
  }

  return { charCount, recommendedMin, recommendedMax, estimatedSeconds, status, tip };
}

/**
 * 校验整片所有镜头的节奏，附带项目级汇总。
 * @param {Array<object>} shots 分镜数组
 * @returns {{shotsWithPacing:Array<object>,summary:{totalSeconds:number,totalChars:number,overflowCount:number,status:'ok'|'tight'|'overflow'}}}
 */
export function evaluateProjectPacing(shots = []) {
  const list = Array.isArray(shots) ? shots : [];
  const shotsWithPacing = list.map((shot) => ({
    ...shot,
    pacing: evaluateShotPacing(shot?.voiceover, shot?.seconds),
  }));

  let totalSeconds = 0;
  let totalChars = 0;
  let overflowCount = 0;
  let hasTight = false;

  for (let i = 0; i < shotsWithPacing.length; i += 1) {
    const shot = shotsWithPacing[i];
    totalSeconds += Math.max(1, Number(shot?.seconds) || 3);
    totalChars += shot.pacing.charCount;
    if (shot.pacing.status === 'overflow') overflowCount += 1;
    if (shot.pacing.status === 'tight') hasTight = true;
  }

  let status = 'ok';
  if (overflowCount > 0) status = 'overflow';
  else if (hasTight) status = 'tight';

  return {
    shotsWithPacing,
    summary: { totalSeconds: round1(totalSeconds), totalChars, overflowCount, status },
  };
}

/* ------------------------------------------------------------------ */
/* 2. Product DNA 视觉解构                                             */
/* ------------------------------------------------------------------ */

const CATEGORY_PROFILES = {
  服装穿搭: {
    sceneId: 'apparel',
    defaultProduct: '基础款针织上衣',
    audience: '20-35岁通勤与约会女生',
    color: '奶杏色',
    material: '针织',
    form: '微宽松版型',
    anchor: '{{color}}{{material}}面料，{{form}}；锁品要求：领口形状、门襟纽扣位置、印花图案、袖口罗纹与衣身廓形与参考图完全一致，不改色、不改版型',
    painScene: '换季翻遍衣柜还是显胖、起球、洗两次就垮，{{audience}}出门前只剩焦虑',
    moneyShot: '模特侧身回眸、衣摆自然垂落的瞬间，面料纹理与版型线条一次看清',
    points: ['微宽松版型遮肉显瘦', '面料软糯亲肤不扎', '多色可选好搭配'],
  },
  美妆个护: {
    sceneId: 'beauty',
    defaultProduct: '清透修护精华',
    audience: '换季干敏与熬夜党',
    color: '琥珀色',
    material: '磨砂玻璃',
    form: '按压泵瓶',
    anchor: '{{color}}{{form}}包装，{{material}}质感；锁品要求：瓶身比例、泵头与盖口结构、Logo 字体位置、配色与参考图完全一致，不增删任何标签',
    painScene: '换季脸干到起皮、上妆卡粉暗沉，{{audience}}化妆前先叹气',
    moneyShot: '微距下内容物在手背一抹化开的透亮延展特写，光从瓶身缓缓滑过',
    points: ['质地清爽好吸收', '上脸温和不黏腻', '妆前用服帖不卡粉'],
  },
  零食生鲜: {
    sceneId: 'snacks_daily',
    defaultProduct: '精选零食组合装',
    audience: '追剧党与学生党',
    color: '暖橙色',
    material: '铝膜袋装',
    form: '自立袋',
    anchor: '{{color}}{{form}}包装，{{material}}材质；锁品要求：包装主视觉、净含量与文字排版位置、内里真实形态与参考图一致，不改配色',
    painScene: '下午三点饿到心慌，追剧嘴馋又怕踩雷，家里零食柜早被扫空',
    moneyShot: '撕开包装那一刻的酥脆断面与汁水特写，颗粒纹理几乎贴到镜头上',
    points: ['料足味浓不齁', '开袋即食超省事', '大包装囤着更划算'],
  },
  家居百货: {
    sceneId: 'template',
    defaultProduct: '多功能家居好物',
    audience: '租房党与居家宝妈',
    color: '奶白色',
    material: '磨砂塑料',
    form: '可折叠结构',
    anchor: '{{color}}{{form}}，{{material}}材质；锁品要求：分件结构、开合方式、表面纹理与尺寸比例与参考图一致，不加减零件',
    painScene: '家里越住越小，东西堆到没处放，找一件要翻半小时',
    moneyShot: '一秒展开与一键收纳的前后对比中景，卡扣结构特写',
    points: ['一物多用省空间', '结构结实不易变形', '拿取顺手好打理'],
  },
  通用好物: {
    sceneId: 'template',
    defaultProduct: '精选好物',
    audience: '注重性价比与实用体验的买家',
    color: '本白色',
    material: '哑光材质',
    form: '常规比例',
    anchor: '{{color}}{{material}}外观，{{form}}；锁品要求：颜色、Logo、文字与整体比例保留参考图原貌，不改造型',
    painScene: '{{audience}}想买又怕踩雷，钱花了效果一般',
    moneyShot: '商品 45 度俯拍特写，材质高光与 Logo 细节同时清晰',
    points: ['颜值质感在线', '日常用起来省心', '性价比不踩雷'],
  },
};

const CATEGORY_RULES = [
  {
    category: '服装穿搭',
    keywords: ['连衣裙', '针织', '开衫', '卫衣', 'T恤', 't恤', '衬衫', '外套', '风衣', '羽绒', '牛仔', '半身裙', '裤', '裙', '衣', '马甲', '套装', '袜', '鞋', '帽', '包', '穿搭', '版型', '面料', '尺码', '显瘦'],
  },
  {
    category: '美妆个护',
    keywords: ['口红', '唇釉', '精华', '面霜', '水乳', '面膜', '粉底', '气垫', '眼影', '睫毛', '香水', '洗发', '沐浴', '身体乳', '护手霜', '防晒', '洁面', '卸妆', '护肤', '美妆', '个护'],
  },
  {
    category: '零食生鲜',
    keywords: ['零食', '坚果', '饼干', '薯片', '蛋糕', '巧克力', '牛肉干', '鸡爪', '果干', '水果', '苹果', '橙', '莓', '海鲜', '生鲜', '速食', '螺蛳粉', '自热', '咖啡', '茶叶', '酸奶', '糖果', '香肠'],
  },
  {
    category: '家居百货',
    keywords: ['收纳', '置物', '折叠', '锅', '杯', '枕', '床品', '毛巾', '纸巾', '清洁', '拖把', '刷', '台灯', '衣架', '箱', '餐具', '刀具', '保鲜', '除味', '加湿', '风扇', '家居', '日用'],
  },
];

const COLOR_WORDS = [
  '奶杏色', '牛油果绿', '燕麦色', '雾霾蓝', '奶油白', '米白色', '象牙白', '珍珠白', '焦糖色',
  '酒红', '姜黄', '墨绿', '浅蓝', '藏青', '卡其', '咖色', '琥珀', '透明', '银色', '金色',
  '粉色', '豆沙', '白色', '黑色', '棕色', '红色', '鹅黄', '格纹', '碎花', '渐变',
];

const MATERIAL_WORDS = [
  '磨砂玻璃', '不锈钢', '亚克力', '纯棉', '棉麻', '雪纺', '真丝', '羊毛', '羊绒', '牛仔',
  '皮革', '针织', '玻璃', '陶瓷', '硅胶', '哑光', '磨砂', '加厚', '软糯', '铝膜', '纸质',
];

const FORM_WORDS = [
  '按压泵瓶', '微宽松', '可折叠', '自立袋', '翻盖', '抽拉', '广口', '圆柱', '立式', '瓶身',
  '罐装', '盒装', '袋装', '软管', '落肩', '修身', '短款', '长款', '高腰', '直筒', 'A字',
];

/** 找出文本中最先出现的特征词，保证同一描述稳定命中同一个锚点。 */
function pickWord(text, words) {
  let best = '';
  let bestIndex = -1;
  for (const word of words) {
    const index = text.indexOf(word);
    if (index >= 0 && (bestIndex < 0 || index < bestIndex)) {
      best = word;
      bestIndex = index;
    }
  }
  return best;
}

/** 按关键词命中次数判定品类，全不命中时落到「通用好物」。 */
function inferCategory(text) {
  let best = { category: '通用好物', sceneId: 'template', score: 0 };
  for (const rule of CATEGORY_RULES) {
    let score = 0;
    for (const keyword of rule.keywords) {
      if (text.includes(keyword)) score += keyword.length >= 2 ? 2 : 1;
    }
    if (score > best.score) {
      best = { category: rule.category, sceneId: CATEGORY_PROFILES[rule.category].sceneId, score };
    }
  }
  return best;
}

const KNOWN_SCENE_IDS = new Set([
  'drama', 'template', 'apparel', 'store_visit', 'talking_head', 'ugc', 'snacks_daily', 'beauty',
]);

function knownSceneId(value) {
  const id = toText(value);
  return KNOWN_SCENE_IDS.has(id) ? id : '';
}

function normalizeSceneId(value) {
  return knownSceneId(value) || 'template';
}

/**
 * 构建确定性的 Product DNA：品类、锁品锚点、痛点场景、抓人特写、卖点与推荐场景。
 * 只依赖入参文本，不做随机与网络调用，保证同一商品每次解构结果一致。
 * @param {{productName?:string,filename?:string,visionDescription?:string,sellingPoints?:string[],targetAudience?:string,sceneId?:string}} [input]
 * @returns {{productName:string,category:string,visualAnchor:string,painScene:string,moneyShot:string,sellingPoints:string[],targetAudience:string,recommendedSceneId:string}}
 */
export function buildDeterministicProductDna({
  productName = '',
  filename = '',
  visionDescription = '',
  sellingPoints = [],
  targetAudience = '',
  sceneId = '',
} = {}) {
  const fileBase = toText(filename)
    .replace(/^.*[\\/]/, '')
    .replace(/\.[A-Za-z0-9]{1,5}$/, '')
    .replace(/[_-]+/g, ' ')
    .trim();

  const presetPoints = normalizePoints(sellingPoints);
  const corpus = [
    toText(productName),
    fileBase,
    toText(visionDescription),
    presetPoints.join(' '),
    toText(targetAudience),
  ].filter(Boolean).join(' ');

  const inferred = inferCategory(corpus);
  const profile = CATEGORY_PROFILES[inferred.category] ?? CATEGORY_PROFILES['通用好物'];

  const color = pickWord(corpus, COLOR_WORDS) || profile.color;
  const material = pickWord(corpus, MATERIAL_WORDS) || profile.material;
  const form = pickWord(corpus, FORM_WORDS) || profile.form;

  const visualAnchor = fill(profile.anchor, { color, material, form });
  // 文件名里的颜色词往往是附加信息，商品名里去掉它，避免后续提示词反复念「开衫 奶杏色」。
  const colorSuffix = COLOR_WORDS.find((word) => fileBase.endsWith(word));
  const cleanedBase = colorSuffix
    ? fileBase.slice(0, fileBase.length - colorSuffix.length).replace(/[\s_-]+$/, '').trim()
    : fileBase;
  const name = toText(productName) || cleanedBase || profile.defaultProduct;
  const points = normalizePoints(sellingPoints, profile.points);
  const audience = toText(targetAudience) || profile.audience;

  const sceneCtx = {
    product: name,
    point1: points[0] || '',
    point2: points[1] || '',
    audience,
    anchor: visualAnchor,
  };

  const recommendedSceneId = inferred.sceneId !== 'template'
    ? inferred.sceneId
    : (knownSceneId(sceneId) || 'template');

  return {
    productName: name,
    category: inferred.category,
    visualAnchor,
    painScene: fill(profile.painScene, sceneCtx),
    moneyShot: fill(profile.moneyShot, sceneCtx),
    sellingPoints: points,
    targetAudience: audience,
    recommendedSceneId,
  };
}

/* ------------------------------------------------------------------ */
/* 场景元数据：脚本 / 企划卡 / 提示词的共用底座                          */
/* ------------------------------------------------------------------ */

const SCENE_META = {
  drama: {
    name: '短剧带货',
    angle: '强冲突剧情反转',
    productionMode: 'multi_shot',
    defaultDuration: 10,
    weights: [0.3, 0.4, 0.3],
    multiSeconds: [4, 6, 5],
    summary: '3 秒立冲突、后段反转亮品，把痛点演成剧情，适合需要强完播的账号',
    hashtag: '短剧反转',
    cta: '同款就挂在左下角小黄车，点开看一下',
    soundscape: '室内环境底噪、杯子轻碰与衣物摩擦声，人物对白清晰靠前',
    music: '紧张轻喜剧转明快节奏配乐，鼓点利落有反转感',
    texture: '电影感低饱和调色，面部肤质真实，推拉镜头带轻微手持呼吸感',
    imageGuide: '竖屏9:16真人短剧电影感定妆首帧，主角手持{{product}}，商品颜色、包装与外观细节和参考图完全一致，面部表情有戏剧张力，自然肤质，柔和主光，生活化室内场景，8K 商业摄影质感，画面干净无文字水印',
    videoGuide: '短剧风格带货视频，前 3 秒情绪冲突强烈，随后自然过渡到主角展示{{product}}，商品外观全程稳定不变形，镜头推近特写再切回人物表情，自然生活化光影',
    firstFrame: '首帧构图：冲突瞬间的怼脸近景，人物表情定格在最抓人的一帧，商品在画面中清晰可辨',
    lastFrame: '尾帧反转定妆：同一人物、同一场景光位，主角露出满意笑脸定格，反转情绪落地',
  },
  template: {
    name: '带货模板',
    angle: '爆款结构套用',
    productionMode: 'multi_shot',
    defaultDuration: 10,
    weights: [0.3, 0.4, 0.3],
    multiSeconds: [4, 6, 5],
    summary: '复用已验证的痛点—卖点—促单三段式，节奏稳、转化稳，适合新手快速起量',
    hashtag: '带货模板',
    cta: '趁今天价格合适，左下角直接入',
    soundscape: '干净环境底噪与商品开合声，节奏利落不抢人声',
    music: '轻快时尚电商种草背景音乐，节奏明快不抢人声',
    texture: '高点击率封面质感，主体边缘锐利，桌面材质真实，光影干净',
    imageGuide: '竖屏9:16电商爆款首帧图，{{product}}居中偏下构图，严格保留参考图中的文字、颜色和外形结构，真实自然光影与桌面质感，无乱码文字',
    videoGuide: '高转化带货短视频，开场微距推进展示{{product}}质感，中段展示使用效果突出{{point1}}，节奏明快干净，主体商品稳定不变形',
    firstFrame: '首帧构图：商品开箱瞬间的微距特写，包装高光清晰，下方留出价格贴纸位置',
    lastFrame: '尾帧定妆：商品与福利标签、多件堆叠同框的定格，包装完整、Logo 清晰',
  },
  apparel: {
    name: '服装展示',
    angle: '版型面料质感',
    productionMode: 'single',
    defaultDuration: 6,
    weights: [0.34, 0.36, 0.3],
    multiSeconds: [5, 5, 5],
    summary: '先锁版型与面料，再用模特动态上身展示比例，适合服装类目快速测款',
    hashtag: '穿搭分享',
    cta: '颜色和尺码都在左下角，按平时码数选就行',
    soundscape: '面料摩擦与轻步行走声，环境安静，人声干净靠前',
    music: '都市慵懒高级感穿搭氛围音乐，节拍适合卡点转身',
    texture: '胶片质感、真实皮肤纹理，面料垂坠感与织纹清晰，逆光时保持通透不曝光',
    imageGuide: '竖屏9:16真实穿搭街拍首帧，亚洲气质模特身穿参考图中的{{product}}，严格锁定款式、领口、纽扣、印花图案、面料纹理与颜色，自然光影，干净现代街道或柔和室内镜前场景，胶片质感',
    videoGuide: '服装穿搭展示视频，模特身穿{{product}}站在自然光下缓缓转身并轻抚衣角展示面料垂坠感，服装版型、颜色与细节全程保持一致不走样，镜头平稳微推',
    firstFrame: '首帧构图：模特正面全身定妆，腰线与腿部比例完整入画，头部上方留出字幕区',
    lastFrame: '尾帧定妆：同一模特微转身展示背面与侧面版型，衣摆自然垂落，面料垂感与走线清晰可见，与首帧同一光位',
  },
  store_visit: {
    name: '探店视频',
    angle: '本地同城打卡',
    productionMode: 'multi_shot',
    defaultDuration: 10,
    weights: [0.3, 0.4, 0.3],
    multiSeconds: [5, 5, 5],
    summary: '第一视角同城打卡，实拍快剪加团购挂车，适合到店类商家',
    hashtag: '同城探店',
    cta: '团购券和定位都在左下角',
    soundscape: '门店人声、蒸汽与餐具碰撞声，烟火气充足，人声略靠前',
    music: '轻松惬意周末逛街探店轻音乐，有烟火气',
    texture: '手持轻微晃动的生活感，暖色自然光，热气与油光真实，不过度美颜',
    imageGuide: '竖屏9:16第一视角真实探店打卡画面，突出{{product}}实体细节与热闹有烟火气的环境氛围，暖色调自然光，高氛围感商业写实照片',
    videoGuide: '第一视角探店手持运镜，从入口环境自然推近到{{product}}核心特写，光线温暖真实，有轻微手持生活感，突出{{point1}}',
    firstFrame: '首帧构图：第一视角推门进店的瞬间，招牌与店内暖光同时入画',
    lastFrame: '尾帧定妆：满桌出品全景定格，热气与暖光延续首帧氛围，桌角留出团购挂车位置',
  },
  talking_head: {
    name: '产品口播',
    angle: '内行口播拆解',
    productionMode: 'single',
    defaultDuration: 10,
    weights: [0.3, 0.4, 0.3],
    multiSeconds: [4, 6, 5],
    summary: '内行近距离拆解，用人设信任替代硬广，适合高客单或需要解释的产品',
    hashtag: '真实测评',
    cta: '想清楚再下单，链接在左下角',
    soundscape: '室内近讲人声为主，桌面轻敲与商品放置声点缀',
    music: '干练节奏感轻电子伴奏，音量克制突出人声清晰度',
    texture: '真实手机拍摄质感，室内柔光，皮肤毛孔与胡茬保留，商品字体锐利',
    imageGuide: '竖屏9:16真实口播博主室内桌面场景，亲和力十足的达人面对镜头手持{{product}}，商品外观与包装细节和参考图完全一致，室内柔光灯打光，背景整洁虚化',
    videoGuide: '口播带货画面，博主面带真诚微笑对着镜头讲话，双手自然托起并轻转手中的{{product}}展示细节，产品形态保持稳定不变形，室内光线自然柔和',
    firstFrame: '首帧构图：达人正对镜头中近景，商品举在胸前清晰可见，眼神与镜头齐平',
    lastFrame: '尾帧定妆：达人把商品举至胸前、微笑点头的定格，桌面与背景和首帧一致',
  },
  ugc: {
    name: 'UGC种草',
    angle: '素人真实买家秀',
    productionMode: 'single',
    defaultDuration: 10,
    weights: [0.3, 0.4, 0.3],
    multiSeconds: [4, 6, 5],
    summary: '伪装真实买家秀，第一视角随手拍，降低广告戒备，适合冷启动账号',
    hashtag: '买家秀',
    cta: '链接放在左下角，自己点进去看评价',
    soundscape: '居家环境底噪、开盒与手部接触声，真实手机收音质感',
    music: '温柔松弛感日常 Vlog 原声吉他音乐，像朋友聊天',
    texture: '低饱和清新滤镜，手机直出自然质感，桌面小杂物保留生活气',
    imageGuide: '竖屏9:16生活化 UGC 随手拍，阳光洒在温馨木质桌面，自然真实的手部拿起{{product}}，严格保持商品原貌与品牌细节，低饱和清新滤镜',
    videoGuide: '真实感 UGC 开箱种草视频，第一视角双手自然拿起桌上的{{product}}轻转展示，光线柔和明亮有生活气息，画面细腻真实无生硬广告感',
    firstFrame: '首帧构图：第一视角俯拍桌面，双手正在拆盒，商品完整露出',
    lastFrame: '尾帧定妆：商品融入日常使用场景后的生活化定格，与首帧同一桌面、同一手部、同一光线',
  },
  snacks_daily: {
    name: '零食百货',
    angle: '食欲视觉特写',
    productionMode: 'single',
    defaultDuration: 6,
    weights: [0.33, 0.34, 0.33],
    multiSeconds: [5, 5, 5],
    summary: '开袋酥脆音画加断面特写，视觉直给，适合零食与日用百货',
    hashtag: '零食测评',
    cta: '想囤的直接点左下角，多拍更划算',
    soundscape: '包装撕开的脆响、咀嚼与碎屑洒落的细节音，食欲感强',
    music: '轻快元气小调，给开袋酥脆音效留足空间',
    texture: '暖色食欲打光，断面纹理与油脂光泽清晰，慢动作保留飞溅细节',
    imageGuide: '竖屏9:16零食好物超高清商业特写首帧，{{product}}包装完整清晰且旁有打开展示的诱人细节，严格锁定参考图外观，暖色食欲打光，背景干净温馨',
    videoGuide: '高食欲质感特写短视频，镜头缓缓推近{{product}}，呈现拆开或微距质感动态，光线明亮诱人，包装与实物结构全程稳定不变形',
    firstFrame: '首帧构图：包装完好立于画面中央，旁边露出已打开的一份，形成对比',
    lastFrame: '尾帧定妆：包装打开后的诱人内里与横切面特写，颗粒与纹理清晰，热气或汁水可见，与首帧同一桌面与光位',
  },
  beauty: {
    name: '美妆个护',
    angle: '质地透亮微距',
    productionMode: 'single',
    defaultDuration: 6,
    weights: [0.33, 0.34, 0.33],
    multiSeconds: [5, 5, 5],
    summary: '质地微距加透亮质感收尾，严格避开医疗化表达，适合护肤个护',
    hashtag: '护肤日常',
    cta: '同款放在左下角，先看质地再决定',
    soundscape: '安静的室内底噪、瓶盖轻响与液体延展的细微水声',
    music: '清透高级护肤 SPA 氛围电子乐，精致温柔',
    texture: '通透柔光与水面折射，瓶身高光干净，膏体延展有丝滑拉丝感',
    imageGuide: '竖屏9:16高端美妆护肤广告首帧，{{product}}置于通透水波纹或高级大理石台面，严格保留瓶身 Logo 文字、配色和材质质感，柔和通透阳光折射光影',
    videoGuide: '高级美妆护肤微距短视频，柔和光影扫过{{product}}瓶身，旁边点缀晶莹水润质感微动，镜头缓慢推近凸显高级质感，瓶身文字与造型保持清晰不变形',
    firstFrame: '首帧构图：瓶身立于水波或石台中央，水珠与柔光点缀，Logo 正对镜头',
    lastFrame: '尾帧定妆：使用后皮肤水润透亮的侧脸特写，瓶身立于前景虚化处，与首帧同一光位和配色',
  },
};

const MULTI_SECONDS = {
  drama: [4, 6, 5],
  template: [4, 6, 5],
  ugc: [4, 6, 5],
  talking_head: [4, 6, 5],
  store_visit: [5, 5, 5],
  apparel: [5, 5, 5],
  beauty: [5, 5, 5],
  snacks_daily: [5, 5, 5],
};

const GENERIC_HOOKS = [
  '预算一样，为什么大家都选{{product}}？三点讲明白。',
  '实测一周才敢说：{{product}}的{{point1}}是真的顶。',
  '别划走！这期只讲{{product}}，{{point1}}看完就懂。',
];

const FALLBACK_HOOKS = {
  drama: [
    '冲突开场：“你敢信？就因为没带{{product}}，我差点当场社死！”',
    '悬念反转：“千万别乱买{{product}}，除非你试过{{point1}}这一招。”',
  ],
  template: [
    '痛点直击：“还在为这个事头疼？{{product}}直接帮你解决。”',
    '福利开场：“今天把{{product}}的价格打下来了，{{point1}}是真的香。”',
  ],
  apparel: [
    '显瘦痛点：“微胖姐妹看过来，这件{{product}}一上身直接显瘦一圈。”',
    '质感开场：“别再买洗两次就变形的衣服，看看这件{{product}}的版型。”',
  ],
  store_visit: [
    '本地悬念：“藏在巷子里的这家{{product}}，本地人排队也要来。”',
    '真实测评：“带你们实探这家爆火的{{product}}，到底值不值？”',
  ],
  talking_head: [
    '真心劝退：“讲句实在话，没用过{{product}}真的会多花冤枉钱。”',
    '内行揭秘：“做这行这么久，为什么我只留了这一款{{product}}？”',
  ],
  ugc: [
    '闺蜜安利：“被好朋友按头安利的{{product}}，用了几天才懂为什么火。”',
    '开箱惊喜：“本来只想随便试试{{product}}，结果收到直接真香。”',
  ],
  snacks_daily: [
    '解压暴击：“听听这个声音！一口下去香迷糊了，{{product}}必须囤。”',
    '真材实料：“掰开给你们看看里面多扎实，怪不得回购率这么高！”',
  ],
  beauty: [
    '肤质痛点：“换季干敏、暗沉姐妹看过来，这瓶{{product}}用完脸在发光。”',
    '质地测评：“一抹化水不黏腻，这就是我空瓶好几次的{{product}}。”',
  ],
};

/* ------------------------------------------------------------------ */
/* 3. 创意企划卡                                                       */
/* ------------------------------------------------------------------ */

function buildContext({ project = {}, dna = {}, scene = {} } = {}) {
  const points = normalizePoints(
    dna?.sellingPoints?.length ? dna.sellingPoints : project?.sellingPoints,
    CATEGORY_PROFILES['通用好物'].points,
  );
  const product = toText(dna?.productName) || toText(project?.productName) || '这款好物';
  const anchorFallback = fill(CATEGORY_PROFILES['通用好物'].anchor, {
    color: CATEGORY_PROFILES['通用好物'].color,
    material: CATEGORY_PROFILES['通用好物'].material,
    form: CATEGORY_PROFILES['通用好物'].form,
  });
  const anchor = toText(dna?.visualAnchor) || anchorFallback;
  const audience = toText(dna?.targetAudience) || toText(project?.targetAudience) || CATEGORY_PROFILES['通用好物'].audience;

  return {
    product,
    point1: points[0] || '核心卖点',
    point2: points[1] || '细节做工',
    point3: points[2] || '高性价比',
    audience,
    anchor,
    lockShort: anchor.split(/[；;。]/)[0].slice(0, 30),
    sceneName: toText(scene?.name) || '带货',
  };
}

/** 去掉「冲突开场：」这类标签与引号，只留可直接开口的台词。 */
function cleanHook(text) {
  return toText(text)
    .replace(/^[^：:“"]{1,10}[：:]\s*/, '')
    .replace(/^["“”']+|["“”']+$/g, '')
    .trim();
}

function pickHookFormula({ scene, sceneId, ctx }) {
  const formulas = Array.isArray(scene?.hookFormulas) ? scene.hookFormulas : [];
  const pool = [...formulas, ...(FALLBACK_HOOKS[sceneId] || []), ...GENERIC_HOOKS];
  for (const formula of pool) {
    const line = cleanHook(fill(formula, ctx));
    if (line) return line;
  }
  return `${ctx.product}真的可以试试。`;
}

/** 每张企划卡都要能直接开拍，因此标题、角度、钩子都按场景定制。 */
function buildPitchCard(sceneId, { product, points, audience, ctx, dna, scenes }) {
  const meta = SCENE_META[sceneId] || SCENE_META.template;
  const scene = scenes.find((item) => item?.id === sceneId) || null;
  const workflowOption = Array.isArray(scene?.workflowOptions) ? scene.workflowOptions[0] : null;
  const recommendedMode = toText(scene?.recommendedProductionMode);
  const productionMode = recommendedMode === 'multi_shot' || recommendedMode === 'single'
    ? recommendedMode
    : meta.productionMode;

  return {
    id: '',
    sceneId,
    title: `${product}｜${meta.angle}`,
    angle: meta.angle,
    summary: `${meta.summary}；面向${audience}，主打${points[0]}。`,
    hookPreview: pickHookFormula({ scene, sceneId, ctx }),
    productionMode,
    workflowOptionId: toText(workflowOption?.id) || null,
    workflowOptionLabel: toText(workflowOption?.label) || toText(workflowOption?.name) || meta.name,
  };
}

/**
 * 基于 Product DNA 生成 4 张差异化创意企划卡。
 * @param {object} productDna buildDeterministicProductDna 的输出
 * @param {Array<object>} scenes scenes.json 的场景数组（可传空数组）
 * @returns {Array<{id:string,sceneId:string,title:string,angle:string,summary:string,hookPreview:string,productionMode:'single'|'multi_shot',workflowOptionId:string|null,workflowOptionLabel:string}>}
 */
export function buildCreativePitches(productDna, scenes = []) {
  const dna = productDna && typeof productDna === 'object' ? productDna : {};
  const list = Array.isArray(scenes) ? scenes : [];
  const product = toText(dna.productName) || '这款好物';
  const points = normalizePoints(dna.sellingPoints, CATEGORY_PROFILES['通用好物'].points);
  const audience = toText(dna.targetAudience) || CATEGORY_PROFILES['通用好物'].audience;
  const ctx = {
    product,
    point1: points[0] || '',
    point2: points[1] || '',
    point3: points[2] || '',
    audience,
    anchor: toText(dna.visualAnchor),
    lockShort: toText(dna.visualAnchor).split(/[；;。]/)[0].slice(0, 30),
  };

  const textureScene = ({ 服装穿搭: 'apparel', 美妆个护: 'beauty', 零食生鲜: 'snacks_daily' })[dna.category] || '';
  const priority = dedupe([
    knownSceneId(dna.recommendedSceneId),
    'drama',
    textureScene,
    'ugc',
    'talking_head',
    'template',
    'store_visit',
    'apparel',
    'beauty',
    'snacks_daily',
  ]);

  const cards = [];
  const picked = new Set();
  const push = (sceneId) => {
    if (!sceneId || picked.has(sceneId) || cards.length >= 4) return;
    picked.add(sceneId);
    cards.push(buildPitchCard(sceneId, { product, points, audience, ctx, dna, scenes: list }));
  };

  priority.forEach(push);
  ['drama', 'ugc', 'talking_head', 'template', 'apparel', 'beauty', 'snacks_daily', 'store_visit'].forEach(push);

  return cards.slice(0, 4).map((card, index) => ({ ...card, id: `pitch_${index + 1}` }));
}

/* ------------------------------------------------------------------ */
/* 4. 场景与玩法差异化脚本                                             */
/* ------------------------------------------------------------------ */

/**
 * 每个场景下的玩法变体：人物关系、冲突点、镜头结构与话术全部不同，
 * 而不是同一套模板换几个名词。
 */
const SCRIPT_VARIANTS = {
  drama: [
    {
      id: 'bestie_twist',
      label: '闺蜜反差',
      keywords: ['闺蜜', '反差', '姐妹'],
      hook: '冲突开场：“你敢信？闺蜜看我换掉大牌{{point1}}，当场就急了！”',
      publishTitle: '{{product}}｜闺蜜当场问我是不是偷偷买了大牌',
      weights: [0.3, 0.4, 0.3],
      multiSeconds: [4, 6, 5],
      beats: [
        {
          role: '冲突开场（黄金3秒）',
          visual: '奶茶店卡座，闺蜜把一支大牌同款往桌上一拍，皱眉盯住主角手里的{{product}}，主角尴尬到缩脖子',
          camera: '手持怼脸近景，快速轻推，轻微晃动',
          voice: '闺蜜当场问我，怎么突然换掉大牌？',
          onScreen: '闺蜜当场发难',
          extras: ['我当时一句都没接上。', '气氛一下就僵住了。'],
        },
        {
          role: '神品救场（卖点反转）',
          visual: '主角把{{product}}推到她面前，翻开细节给她看{{point1}}，闺蜜眉头松开、身体前倾（商品保持{{lockShort}}）',
          camera: '中近景，跟随手部动作缓慢推进',
          voice: '不是大牌买不起，是它把{{point1}}做得更稳。',
          onScreen: '反转在这',
          extras: ['上手质感一点不输。'],
        },
        {
          role: '反差促单',
          visual: '闺蜜抢过去自己试，两人对视笑场，画面定格在{{product}}与左下角购物车同框',
          camera: '双人中景，缓慢后拉收尾',
          voice: '链接放左下角，别像我一样犹豫半个月。',
          onScreen: '同款在左下角',
          extras: ['她当场就下单了。'],
        },
      ],
    },
    {
      id: 'office_awkward',
      label: '职场尴尬',
      keywords: ['职场', '同事', '办公室', '开会'],
      hook: '抓马对话：“开会时{{product}}被同事顺走，我当场愣在原地！”',
      publishTitle: '{{product}}｜开会被同事顺走，我直接囤了三份',
      weights: [0.3, 0.4, 0.3],
      multiSeconds: [4, 6, 5],
      beats: [
        {
          role: '职场冲突开场',
          visual: '会议室里同事顺手拿走桌上的{{product}}，主角伸手又收回，全组人侧目',
          camera: '会议桌侧面中景，快速横移跟手',
          voice: '开会时被同事顺走，我当场愣住。',
          onScreen: '职场社死现场',
          extras: ['一屋子人我一个都不敢看。'],
        },
        {
          role: '备用救场（卖点展示）',
          visual: '主角拉开抽屉取出备用{{product}}，近景展示{{point1}}，同事探头围观（商品保持{{lockShort}}）',
          camera: '俯拍抽屉拉开，再切近景特写',
          voice: '后来我直接囤了三份，{{point1}}是真的顶。',
          onScreen: '我早有备份',
          extras: ['这波算我准备充分。'],
        },
        {
          role: '工位收尾促单',
          visual: '工位全景，{{product}}摆回桌面，同事凑过来问链接',
          camera: '工位正面中景，轻推至商品',
          voice: '想要的自己去左下角看，别再问我了。',
          onScreen: '链接在左下角',
          extras: ['问的人已经排到下周一。'],
        },
      ],
    },
    {
      id: 'family_daily',
      label: '家庭日常',
      keywords: ['家庭', '妈妈', '婆婆', '家里', '日常'],
      hook: '生活反差：“我妈说我乱买，结果{{product}}她先用上了！”',
      publishTitle: '{{product}}｜我妈嫌我乱买，最后她先用上',
      weights: [0.3, 0.4, 0.3],
      multiSeconds: [4, 6, 5],
      beats: [
        {
          role: '家庭嫌弃开场',
          visual: '客厅沙发边，妈妈嫌弃地举起旧款对比{{product}}，主角在旁边憋笑',
          camera: '客厅中景，轻微手持，跟着两人动作摇',
          voice: '我妈说我乱买，结果她先用上了。',
          onScreen: '嘴上嫌弃手上真香',
          extras: ['这话我可记着呢。'],
        },
        {
          role: '真实使用反转',
          visual: '厨房台面上{{product}}正在被真实使用，特写{{point1}}（商品保持{{lockShort}}）',
          camera: '厨房台面近景，缓慢横移',
          voice: '她试了一次就说，这个比我买的强。',
          onScreen: '当场改口',
          extras: ['还问我能不能再买一个。'],
        },
        {
          role: '全家同款收尾',
          visual: '一家人围坐餐桌，{{product}}放在桌中央，暖光温馨',
          camera: '餐桌正面全景，缓慢后拉',
          voice: '现在家里人手一个，链接我放下面。',
          onScreen: '全家同款',
          extras: ['谁用谁知道。'],
        },
      ],
    },
    {
      id: 'ancient_travel',
      label: '古风穿越',
      keywords: ['古风', '穿越', '小姐', '宫廷', '古装'],
      hook: '古风反差：“这宫里的东西，本小姐一件都瞧不上，直到丫鬟捧出{{product}}！”',
      publishTitle: '{{product}}｜古风小姐用过一次就再没换',
      weights: [0.3, 0.4, 0.3],
      multiSeconds: [4, 6, 5],
      beats: [
        {
          role: '古风冲突开场',
          visual: '古风庭院，小姐蹙眉把旧物摔在案上，丫鬟低头不敢言语，空气凝固',
          camera: '庭院全景推至人物半身，慢速下压',
          voice: '这宫里的东西，本小姐一件都瞧不上。',
          onScreen: '小姐发难',
          extras: ['院里静得能听见风声。'],
        },
        {
          role: '捧出好物（反转）',
          visual: '丫鬟捧出{{product}}，天光落在上面，小姐眼睛一亮伸手接过（商品保持{{lockShort}}）',
          camera: '低角度仰拍托盘，再切小姐面部近景',
          voice: '直到丫鬟捧出这个，我才服气。',
          onScreen: '一眼就服了',
          extras: ['做工比宫里的还细。'],
        },
        {
          role: '对镜定妆促单',
          visual: '小姐对镜端详{{product}}，转身裙摆扬起，画面定格',
          camera: '铜镜前中景，绕拍半圈后定格',
          voice: '吩咐下去，同款再多备几件。',
          onScreen: '同款多备几件',
          extras: ['这波面子算是挣回来了。'],
        },
      ],
    },
  ],
  apparel: [
    {
      id: 'commute_street',
      label: '通勤街拍',
      keywords: ['通勤', '街拍', '上班', '写字楼', '职场'],
      hook: '场景穿搭：“不知道上班穿什么？这套{{product}}闭眼搭都高级！”',
      publishTitle: '{{product}}｜通勤照这么穿，显高不止一点点',
      weights: [0.34, 0.36, 0.3],
      multiSeconds: [5, 5, 5],
      beats: [
        {
          role: '镜1 · 全身定妆（显比例）',
          visual: '写字楼玻璃幕墙前，模特身穿{{product}}正面全身出镜，腰线与腿部比例清晰（商品保持{{lockShort}}）',
          camera: '平视全身中景，缓慢上摇',
          voice: '上身直接显瘦一圈，通勤能穿。',
          onScreen: '通勤一套就够',
          extras: ['腰线一提，比例全对了。'],
        },
        {
          role: '镜2 · 转身展示版型与垂感',
          visual: '模特轻步转身，衣摆自然甩起，特写袖口、领口走线与面料垂坠感',
          camera: '侧后方跟拍，半圈慢速转身',
          voice: '转身看垂感，不塌也不皱。',
          onScreen: '版型不塌',
          extras: ['面料是有分量那种，软塌的撑不起来。'],
        },
        {
          role: '镜3 · 多色尺码促单',
          visual: '同款多色并排挂在衣架，模特手上拿两色对比，画面弹出尺码提示',
          camera: '中景横移，最后定格',
          voice: '三个颜色都好搭，尺码偏正常。',
          onScreen: '多色可选 · 尺码正常',
          extras: ['按平时码数选就行。'],
        },
      ],
    },
    {
      id: 'mirror_outfit',
      label: '居家对镜',
      keywords: ['居家', '对镜', '卧室', '自拍'],
      hook: '真实上身：“在家对镜随手一拍，这件{{product}}的版型就很正！”',
      publishTitle: '{{product}}｜卧室对镜实拍，版型比想象中正',
      weights: [0.34, 0.36, 0.3],
      multiSeconds: [5, 5, 5],
      beats: [
        {
          role: '镜1 · 镜前全身定妆',
          visual: '卧室全身镜前，模特举手机自拍，{{product}}在自然光下的真实颜色与版型',
          camera: '镜面反射中景，手机自拍视角',
          voice: '在家随手一拍，版型就很正。',
          onScreen: '对镜实拍',
          extras: ['没有修图，颜色就是这个色。'],
        },
        {
          role: '镜2 · 侧身面料细节',
          visual: '模特侧身对镜，手抚衣角，特写面料纹理与走线',
          camera: '镜前近景，缓慢推近',
          voice: '侧身看这个版型，藏肉又显高。',
          onScreen: '侧身显高',
          extras: ['腰腹这一块全给藏住了。'],
        },
        {
          role: '镜3 · 换色对比促单',
          visual: '镜前换上第二个配色，前后画面拼接对比',
          camera: '固定机位，两个配色分屏对比',
          voice: '换色不换版型，闭眼选不会错。',
          onScreen: '两色对比',
          extras: ['我留了奶杏色，更好搭。'],
        },
      ],
    },
    {
      id: 'cafe_vibe',
      label: '咖啡厅',
      keywords: ['咖啡厅', '咖啡', '约会', '下午茶', '街边'],
      hook: '氛围感开场：“约会穿这套{{product}}，走在街上回头率有点高！”',
      publishTitle: '{{product}}｜约会穿这套，被要了三次链接',
      weights: [0.34, 0.36, 0.3],
      multiSeconds: [5, 5, 5],
      beats: [
        {
          role: '镜1 · 起身定妆（动感）',
          visual: '咖啡厅窗边，模特从座位起身，{{product}}随动作自然垂落，逆光勾边',
          camera: '侧向中景，跟拍起身动作',
          voice: '约会穿这套，回头率有点高。',
          onScreen: '氛围感穿搭',
          extras: ['坐下起身都不皱。'],
        },
        {
          role: '镜2 · 逆光面料细节',
          visual: '靠窗逆光，特写领口、纽扣与面料透光表现',
          camera: '逆光近景，轻推至领口',
          voice: '逆光看面料，一点都不透。',
          onScreen: '逆光也不透',
          extras: ['这件厚度是真的够。'],
        },
        {
          role: '镜3 · 整体穿搭收尾',
          visual: '模特端咖啡走向镜头，定格在整体穿搭与鞋包搭配',
          camera: '正面跟拍后退，最后定格',
          voice: '这套我一周穿了三次。',
          onScreen: '一周三穿',
          extras: ['洗了也没变形。'],
        },
      ],
    },
  ],
  ugc: [
    {
      id: 'bestie',
      label: '闺蜜安利',
      keywords: ['闺蜜', '安利', '朋友', '推荐'],
      hook: '闺蜜安利：“被好朋友按头安利的{{product}}，用了几天才懂为什么火。”',
      publishTitle: '{{product}}｜被闺蜜按头安利，我一开始是拒绝的',
      weights: [0.3, 0.4, 0.3],
      multiSeconds: [4, 6, 5],
      beats: [
        {
          role: '生活化随手拍开场',
          visual: '阳光窗边木质桌面，第一视角拆开快递盒，{{product}}露出（商品保持{{lockShort}}）',
          camera: '第一视角俯拍，手部入镜',
          voice: '姐妹按头安利的，我本来不想买。',
          onScreen: '本来只想试试',
          extras: ['结果拆开就真香了。'],
        },
        {
          role: '真实使用体验',
          visual: '手部拿起{{product}}在光下轻转，近景展示{{point1}}',
          camera: '近景微距，跟着手部轻转',
          voice: '用了一周才明白，她说的是真的。',
          onScreen: '用了一周',
          extras: ['细节比图片好看。'],
        },
        {
          role: '真诚回购收尾',
          visual: '洗漱台或桌面日常位置，{{product}}自然摆放，背景是日常杂物',
          camera: '生活化中景，缓慢后拉',
          voice: '现在每天都在用，准备再囤一个。',
          onScreen: '准备回购',
          extras: ['这次直接买两个。'],
        },
      ],
    },
    {
      id: 'mom',
      label: '宝妈实测',
      keywords: ['宝妈', '妈妈', '带娃', '孩子', '母婴'],
      hook: '宝妈共鸣：“当妈的都懂，我最看重的就是省不省事！”',
      publishTitle: '{{product}}｜带娃间隙实测，一只手就能搞定',
      weights: [0.3, 0.4, 0.3],
      multiSeconds: [4, 6, 5],
      beats: [
        {
          role: '带娃场景开场',
          visual: '客厅爬行垫旁，宝妈一手抱娃一手拿起{{product}}，画面生活化',
          camera: '客厅中景，手持轻微晃动',
          voice: '当妈的都懂，我最看重省不省事。',
          onScreen: '带娃真实场景',
          extras: ['根本没时间研究复杂操作。'],
        },
        {
          role: '单手操作实测',
          visual: '单手操作{{product}}演示{{point1}}，孩子在一旁自己玩',
          camera: '近景跟拍手部，孩子虚化在后景',
          voice: '一只手就能搞定，这点太关键。',
          onScreen: '单手可操作',
          extras: ['抱着娃也能用。'],
        },
        {
          role: '收纳整洁收尾',
          visual: '顺手收进柜子的定格，家里整洁利落',
          camera: '柜前中景，关门定格',
          voice: '家里有娃的，真的建议备一个。',
          onScreen: '带娃家庭必备',
          extras: ['收起来也不占地方。'],
        },
      ],
    },
    {
      id: 'dorm',
      label: '宿舍党实测',
      keywords: ['宿舍', '学生', '室友', '书桌'],
      hook: '宿舍共鸣：“宿舍四个人，最后全买了这个{{product}}！”',
      publishTitle: '{{product}}｜宿舍四个人，最后全跟着我买了',
      weights: [0.3, 0.4, 0.3],
      multiSeconds: [4, 6, 5],
      beats: [
        {
          role: '宿舍开箱开场',
          visual: '宿舍书桌，台灯下拆开{{product}}，室友从旁边探头入镜',
          camera: '书桌俯拍，室友从画外探头',
          voice: '宿舍四个人，最后全买了这个。',
          onScreen: '宿舍真实开箱',
          extras: ['一开始她们都说我乱花钱。'],
        },
        {
          role: '桌面使用实测',
          visual: '桌面近景，{{product}}与书本水杯同框，展示{{point1}}',
          camera: '桌面平视近景，缓慢横移',
          voice: '桌子就这么点大，它真不占地。',
          onScreen: '小桌面也放得下',
          extras: ['比我想象中小一圈。'],
        },
        {
          role: '熄灯场景收尾',
          visual: '熄灯后床头小灯下使用，氛围温暖',
          camera: '床头暖光中景，轻推定格',
          voice: '晚上用也方便，室友都跟着买。',
          onScreen: '熄灯也能用',
          extras: ['声音很小不吵人。'],
        },
      ],
    },
    {
      id: 'honest_critic',
      label: '毒舌劝退',
      keywords: ['毒舌', '劝退', '大实话', '犀利'],
      hook: '毒舌吐槽：“说句实话，{{product}}真没商家吹得那么神。”',
      publishTitle: '{{product}}｜说句实话，它没吹得那么神',
      weights: [0.3, 0.4, 0.3],
      multiSeconds: [4, 6, 5],
      beats: [
        {
          role: '随手拍吐槽开场',
          visual: '居家桌面，主人把{{product}}随手推到镜头前，语气嫌弃，背景是没收拾的杂物',
          camera: '第一视角俯拍，手机直出质感',
          voice: '说句实话，它没那么神。',
          onScreen: '先泼盆冷水',
          extras: ['我就是被种草冲动了。'],
        },
        {
          role: '唯一亮点特写',
          visual: '手指点着{{point1}}特写，光线打在细节上（商品保持{{lockShort}}）',
          camera: '近景微距，手指入画',
          voice: '但这点，同价位真没有。',
          onScreen: '就这一点值',
          extras: ['别的地方都一般。'],
        },
        {
          role: '冷淡收尾',
          visual: '把商品丢进抽屉，摊手，镜头轻晃',
          camera: '近景手持，随意感',
          voice: '要买自己想清楚。',
          onScreen: '自己判断',
          extras: ['链接放着了，我不劝。'],
        },
      ],
    },
    {
      id: 'factory_boss',
      label: '源头工厂老板',
      keywords: ['工厂', '源头', '老板', '直发', '仓库'],
      hook: '源头实拍：“自家仓库直发，{{product}}什么价我说了算。”',
      publishTitle: '{{product}}｜自家仓库随手拍，价我没加多少',
      weights: [0.3, 0.4, 0.3],
      multiSeconds: [4, 6, 5],
      beats: [
        {
          role: '仓库随手拍开场',
          visual: '仓库货架前，老板穿工装举着{{product}}随手拍，身后堆满纸箱',
          camera: '第一视角手持，镜头略晃',
          voice: '自家仓库，货都在这。',
          onScreen: '自家仓库',
          extras: ['今天刚到的这一批。'],
        },
        {
          role: '拆包看做工',
          visual: '老板当场拆开{{product}}包装，展示{{point1}}与做工（商品保持{{lockShort}}）',
          camera: '近景俯拍，手部拆包',
          voice: '做工你自己看，我不多说。',
          onScreen: '做工自己看',
          extras: ['料足不足一摸就知道。'],
        },
        {
          role: '打包发货收尾',
          visual: '成堆纸箱前，工人正在打包{{product}}，老板指指镜头',
          camera: '仓库全景，横移后定格',
          voice: '拍下今天就给你发。',
          onScreen: '今天发货',
          extras: ['下午的单走今天这班。'],
        },
      ],
    },
  ],
  talking_head: [
    {
      id: 'bestie_amway',
      label: '闺蜜安利',
      keywords: ['闺蜜', '安利', '姐妹', '朋友'],
      hook: '闺蜜安利：“姐妹们，这个{{product}}我真的想按头安利给你们。”',
      publishTitle: '{{product}}｜姐妹们，这个我是真心想安利',
      weights: [0.3, 0.4, 0.3],
      multiSeconds: [4, 6, 5],
      beats: [
        {
          role: '姐妹式近景开场',
          visual: '室内桌面，达人把{{product}}举到脸旁，像跟姐妹视频聊天一样凑近镜头',
          camera: '固定机位近景，轻微前推',
          voice: '姐妹们，这个我真的要安利。',
          onScreen: '姐妹真心安利',
          extras: ['不是我一个人说好。'],
        },
        {
          role: '实物细节展示',
          visual: '达人把{{product}}转向镜头，逐一指过{{point1}}与包装细节（商品保持{{lockShort}}）',
          camera: '手持近景，跟着手指轻移',
          voice: '我用了小半月，{{point1}}最明显。',
          onScreen: '用了小半月',
          extras: ['每天都顺手用一下。'],
        },
        {
          role: '分享式促单',
          visual: '达人点头，把商品放回桌面，手指向画面左下角',
          camera: '固定机位中景，定格',
          voice: '链接我放左下角，自己去看。',
          onScreen: '链接在左下角',
          extras: ['不合适也别勉强。'],
        },
      ],
    },
    {
      id: 'mom_review',
      label: '宝妈实测',
      keywords: ['宝妈', '妈妈', '带娃', '孩子', '母婴'],
      hook: '宝妈实测：“当妈的都懂，{{product}}省不省事才是关键。”',
      publishTitle: '{{product}}｜带娃间隙实测，一只手就能搞定',
      weights: [0.3, 0.4, 0.3],
      multiSeconds: [4, 6, 5],
      beats: [
        {
          role: '抱娃口播开场',
          visual: '客厅沙发，宝妈一手抱娃一手把{{product}}放在膝上，正对镜头',
          camera: '固定机位中景，生活化打光',
          voice: '当妈的都懂，省事最重要。',
          onScreen: '带娃真实场景',
          extras: ['真没精力研究复杂步骤。'],
        },
        {
          role: '单手操作演示',
          visual: '宝妈单手操作{{product}}演示{{point1}}，孩子在旁边自己玩',
          camera: '近景跟拍手部，孩子虚化在后景',
          voice: '这个我一个人就能弄好。',
          onScreen: '单手就能操作',
          extras: ['抱着娃也不耽误。'],
        },
        {
          role: '收纳收尾',
          visual: '宝妈把{{product}}顺手收进柜子，回头对镜头点头',
          camera: '柜前中景，关门定格',
          voice: '家里有娃的可以备一个。',
          onScreen: '带娃家庭备一个',
          extras: ['收起来也不占地方。'],
        },
      ],
    },
    {
      id: 'honest_critic',
      label: '毒舌劝退',
      keywords: ['毒舌', '劝退', '实话', '犀利'],
      hook: '真心劝退：“讲句大实话，这款{{product}}真不适合所有人。”',
      publishTitle: '{{product}}｜讲句大实话，别盲目跟风买',
      weights: [0.3, 0.4, 0.3],
      multiSeconds: [4, 6, 5],
      beats: [
        {
          role: '直视镜头抛金句',
          visual: '室内桌面，口播达人正对镜头，食指轻点桌面，另一只手握着{{product}}',
          camera: '固定机位中近景，眼神直视镜头',
          voice: '讲句大实话，这款真不适合所有人。',
          onScreen: '先别急着买',
          extras: ['听完再决定要不要下单。'],
        },
        {
          role: '实物拆解对比',
          visual: '达人把{{product}}怼近镜头，指腹划过{{point1}}细节（商品保持{{lockShort}}）',
          camera: '手持近景，跟随手指轻推',
          voice: '但你要是图{{point1}}，那它真值得。',
          onScreen: '值在这',
          extras: ['这点同价位真做不到。'],
        },
        {
          role: '信任背书促单',
          visual: '达人把{{product}}放回桌面，摊手点头',
          camera: '固定机位中景，轻微后拉',
          voice: '想清楚再下单，链接我放这了。',
          onScreen: '想清楚再下单',
          extras: ['不合适就别买，我不劝。'],
        },
      ],
    },
    {
      id: 'factory_boss',
      label: '源头工厂老板',
      keywords: ['工厂', '源头', '老板', '直发', '批发'],
      hook: '源头揭秘：“自家工厂直发，中间商那套我不玩。”',
      publishTitle: '{{product}}｜工厂直发，这个价我真没加多少',
      weights: [0.3, 0.4, 0.3],
      multiSeconds: [4, 6, 5],
      beats: [
        {
          role: '工厂背景开场',
          visual: '工厂车间背景，老板穿工装举起{{product}}，身后是码好的货箱',
          camera: '车间中景，轻微手持，背景纵深可见',
          voice: '自家工厂直发，中间商那套我不玩。',
          onScreen: '工厂直发',
          extras: ['这身后的货都是今天要发的。'],
        },
        {
          role: '做工拆解展示',
          visual: '老板拆开{{product}}展示内部做工与{{point1}}，手指敲了敲结构',
          camera: '近景微距，手部操作特写',
          voice: '你摸摸这做工，成本都在这摆着。',
          onScreen: '做工在这',
          extras: ['料给得足不足一眼就看出来。'],
        },
        {
          role: '打包发货收尾',
          visual: '成排货箱与{{product}}同框，工人正在打包',
          camera: '车间全景，横移扫过货箱',
          voice: '要的直接拍，今天就能发走。',
          onScreen: '今天发货',
          extras: ['下午四点前的单都走今天这班。'],
        },
      ],
    },
    {
      id: 'insider_pro',
      label: '内行揭秘',
      keywords: ['内行', '揭秘', '从业', '专业', '八年'],
      hook: '内行揭秘：“做这行这么久，为什么我只留了这一款{{product}}？”',
      publishTitle: '{{product}}｜做这行八年，自留的只有这一款',
      weights: [0.3, 0.4, 0.3],
      multiSeconds: [4, 6, 5],
      beats: [
        {
          role: '三款对比开场',
          visual: '室内桌面，达人把三款同类产品排开，只把{{product}}留在画面中央',
          camera: '桌面俯拍，手掌扫过其他款',
          voice: '做这行八年，我只留了这一款。',
          onScreen: '只留这一款',
          extras: ['其他几款我都送人了。'],
        },
        {
          role: '差异点拆解',
          visual: '手指依次点过其他款，最后停在{{product}}的{{point1}}特写',
          camera: '微距近景，跟随手指移动',
          voice: '差别就在这，别的都省了工序。',
          onScreen: '差别就在这',
          extras: ['同一道工序，成本差一倍。'],
        },
        {
          role: '自用背书收尾',
          visual: '达人把{{product}}放进通勤包，起身准备出门',
          camera: '中景跟拍起身，最后定格',
          voice: '我自己天天用，才敢这么说。',
          onScreen: '自己天天在用',
          extras: ['不好用我不会拿出来讲。'],
        },
      ],
    },
  ],
  beauty: [
    {
      id: 'bottle_texture',
      label: '瓶身质感大片',
      keywords: ['瓶身', '质感', '大片', '高级感'],
      hook: '质感开场：“先别管功效，这瓶{{product}}的瓶身质感就很能打。”',
      publishTitle: '{{product}}｜先看瓶身质感，再谈值不值',
      weights: [0.33, 0.34, 0.33],
      multiSeconds: [5, 5, 5],
      beats: [
        {
          role: '瓶身定妆（硬光）',
          visual: '纯色背景，{{product}}瓶身立在石台上，硬光勾出轮廓，Logo 正对镜头',
          camera: '正面平视微距，缓慢推近',
          voice: '先看这瓶身质感。',
          onScreen: '瓶身质感',
          extras: ['上手比图片还精致。'],
        },
        {
          role: '瓶盖与 Logo 微距',
          visual: '微距扫过瓶盖纹路与 Logo，水珠从瓶肩滑落',
          camera: '微距横移，焦点跟着水珠',
          voice: '盖子和字，做工都在线。',
          onScreen: '做工在线',
          extras: ['细节一点不糊弄。'],
        },
        {
          role: '倒影光影收尾',
          visual: '瓶身与台面倒影同框，光影缓慢移动后定格',
          camera: '低角度贴近台面，光影扫过后定格',
          voice: '摆在台面上就很好看。',
          onScreen: '摆着就好看',
          extras: ['送礼也不掉价。'],
        },
      ],
    },
    {
      id: 'glow_before_after',
      label: '透亮氛围对比',
      keywords: ['透亮', '对比', '前后', '提亮'],
      hook: '对比开场：“同一张脸，用与不用{{product}}，差别真挺明显。”',
      publishTitle: '{{product}}｜同一张脸，前后差别自己看',
      weights: [0.33, 0.34, 0.33],
      multiSeconds: [5, 5, 5],
      beats: [
        {
          role: '左右分屏对比',
          visual: '左右分屏同一侧脸前后对比，{{product}}摆在画面中间作为分割',
          camera: '固定机位侧脸近景，分屏构图',
          voice: '同一张脸，前后差别。',
          onScreen: '前后对比',
          extras: ['右边是我用了一周。'],
        },
        {
          role: '质地延展特写',
          visual: '指腹推开内容物，水润光泽细腻延展，慢动作微距',
          camera: '手背微距，慢动作横移',
          voice: '推开是水感，不厚重。',
          onScreen: '水感不厚重',
          extras: ['吸收完不黏手。'],
        },
        {
          role: '透亮侧脸定格',
          visual: '透亮侧脸定格，{{product}}立于前景虚化，柔光包裹',
          camera: '侧脸近景，浅景深，轻推定格',
          voice: '妆前用，底妆更服帖。',
          onScreen: '妆前更服帖',
          extras: ['卡粉的地方顺了很多。'],
        },
      ],
    },
    {
      id: 'seasonal_dry',
      label: '换季干敏',
      keywords: ['换季', '干敏', '干皮', '起皮', '卡粉'],
      hook: '肤质痛点：“换季干敏、卡粉姐妹看过来，这瓶{{product}}用完脸在发光。”',
      publishTitle: '{{product}}｜换季起皮卡粉，我换成了这一瓶',
      weights: [0.33, 0.34, 0.33],
      multiSeconds: [5, 5, 5],
      beats: [
        {
          role: '瓶身定妆（高级感）',
          visual: '通透水波纹台面，{{product}}瓶身微距，水珠与柔光点缀，瓶身 Logo 清晰',
          camera: '微距缓推，光影从瓶身滑过',
          voice: '换季起皮卡粉，先换掉它。',
          onScreen: '换季先换它',
          extras: ['干敏皮真的能感觉到差别。'],
        },
        {
          role: '质地延展特写',
          visual: '手背挤出内容物，指腹轻推开，水润延展的慢动作微距',
          camera: '手背微距，慢动作横移',
          voice: '一抹就化开，不黏也不闷。',
          onScreen: '一抹化开',
          extras: ['推开是水感，不是糊一层。'],
        },
        {
          role: '透亮质感收尾',
          visual: '使用后侧脸高光通透，{{product}}立于前景虚化处',
          camera: '侧脸近景，浅景深虚化前景',
          voice: '上脸很舒服，妆前也不打架。',
          onScreen: '妆前也服帖',
          extras: ['后续上妆更顺。'],
        },
      ],
    },
    {
      id: 'night_owl',
      label: '熬夜党',
      keywords: ['熬夜', '晚睡', '加班', '暗沉'],
      hook: '熬夜共鸣：“熬夜党床头，就放这一瓶{{product}}。”',
      publishTitle: '{{product}}｜熬夜党的床头，只留了这一瓶',
      weights: [0.33, 0.34, 0.33],
      multiSeconds: [5, 5, 5],
      beats: [
        {
          role: '夜间床头定妆',
          visual: '夜晚床头暖光，{{product}}与手机、眼镜同框，生活感特写',
          camera: '床头俯拍近景，暖光包裹',
          voice: '熬夜党床头，就放这一瓶。',
          onScreen: '熬夜党床头',
          extras: ['睡前顺手就能拿到。'],
        },
        {
          role: '质地微距展示',
          visual: '微距质地：内容物在掌心推开，光泽细腻',
          camera: '掌心微距，慢速推近',
          voice: '质地很轻，没有糊脸感。',
          onScreen: '质地很轻',
          extras: ['夏天用也不闷。'],
        },
        {
          role: '清晨状态收尾',
          visual: '清晨窗边自然光，皮肤状态通透，{{product}}在旁',
          camera: '窗边侧光近景，轻推定格',
          voice: '早上起来，脸没那么垮。',
          onScreen: '早上状态在线',
          extras: ['素颜出门也敢。'],
        },
      ],
    },
    {
      id: 'hand_swatch',
      label: '质地测评',
      keywords: ['质地', '测评', '成分', '肤感'],
      hook: '质地测评：“先看质地，再决定这瓶{{product}}买不买。”',
      publishTitle: '{{product}}｜先看质地，再决定要不要买',
      weights: [0.33, 0.34, 0.33],
      multiSeconds: [5, 5, 5],
      beats: [
        {
          role: '纯色背景定妆',
          visual: '纯色背景产品定妆，{{product}}居中，硬光打出材质高光',
          camera: '正面平视，缓慢推近',
          voice: '先看质地，再决定买不买。',
          onScreen: '先看质地',
          extras: ['别只看包装好看。'],
        },
        {
          role: '超微距质地',
          visual: '超微距：内容物拉丝或水感流动，灯光穿透',
          camera: '超微距固定机位，慢动作',
          voice: '推开是这种水感，吸收很快。',
          onScreen: '水感延展',
          extras: ['不会浮在脸上。'],
        },
        {
          role: '前后对比收尾',
          visual: '手背前后对比特写，两块区域光泽差异明显',
          camera: '手背俯拍近景，左右分屏',
          voice: '同一只手，差别自己看。',
          onScreen: '前后对比',
          extras: ['右半边明显更亮。'],
        },
      ],
    },
  ],
  snacks_daily: [
    {
      id: 'material_macro',
      label: '微距真材实料',
      keywords: ['微距', '真材实料', '断面', '纹理'],
      hook: '真材实料：“掰开给你们看看里面有多扎实，怪不得回购这么高！”',
      publishTitle: '{{product}}｜掰开看断面，料是真的没省',
      weights: [0.33, 0.34, 0.33],
      multiSeconds: [5, 5, 5],
      beats: [
        {
          role: '微距质感开场',
          visual: '微距贴近{{product}}，侧光打出表面纹理与颗粒，背景虚化',
          camera: '微距固定机位，缓慢推近',
          voice: '先看这个纹理。',
          onScreen: '先看纹理',
          extras: ['镜头怼这么近都不虚。'],
        },
        {
          role: '断面特写',
          visual: '掰开或切开{{product}}，慢动作展示断面与{{point1}}',
          camera: '微距慢动作，缓慢推进断面',
          voice: '里面比外面更实在。',
          onScreen: '断面给看',
          extras: ['大颗粒一眼能数清。'],
        },
        {
          role: '倒出成堆收尾',
          visual: '整袋倒出堆成小山，光线扫过颗粒',
          camera: '桌面俯拍，缓慢拉开',
          voice: '一袋的量是真的足。',
          onScreen: '一袋量很足',
          extras: ['两个人吃都够。'],
        },
      ],
    },
    {
      id: 'asmr_open',
      label: '解压开袋',
      keywords: ['解压', '开袋', '声音', '酥脆'],
      hook: '解压暴击：“听听这个声音！一口下去香迷糊了，{{product}}必须囤。”',
      publishTitle: '{{product}}｜听这个开袋声，我一次囤了两箱',
      weights: [0.33, 0.34, 0.33],
      multiSeconds: [5, 5, 5],
      beats: [
        {
          role: '开袋特写暴击',
          visual: '超近景撕开{{product}}包装，碎屑与热气腾起，画面有冲击力（商品保持{{lockShort}}）',
          camera: '超近景微距，随机身轻晃',
          voice: '听这个声音，先别急着划走。',
          onScreen: '先听这个声',
          extras: ['一开袋整屋都是香味。'],
        },
        {
          role: '真材实料细节',
          visual: '掰开或切开{{product}}，微距慢动作展示断面与{{point1}}',
          camera: '微距慢动作，缓慢推进断面',
          voice: '掰开看，料是真的足。',
          onScreen: '料是真足',
          extras: ['断面全是大颗粒。'],
        },
        {
          role: '囤货逼单收尾',
          visual: '整箱多袋在桌上堆叠，手一推满屏都是',
          camera: '桌面俯拍全景，手推入画',
          voice: '这个价囤两箱不心疼。',
          onScreen: '囤两箱更划算',
          extras: ['分给同事都够。'],
        },
      ],
    },
    {
      id: 'stockpile',
      label: '办公室囤货',
      keywords: ['办公室', '工位', '同事', '囤货'],
      hook: '办公室共鸣：“办公室抽屉，被我塞满了这个{{product}}。”',
      publishTitle: '{{product}}｜工位抽屉一开，半层楼都过来了',
      weights: [0.33, 0.34, 0.33],
      multiSeconds: [5, 5, 5],
      beats: [
        {
          role: '抽屉开箱开场',
          visual: '工位抽屉拉开，塞满{{product}}，同事的手伸进来拿',
          camera: '抽屉俯拍，手伸入画面',
          voice: '办公室抽屉，被我塞满了这个。',
          onScreen: '工位囤货现场',
          extras: ['下午三点准时开柜。'],
        },
        {
          role: '分享实测细节',
          visual: '拆袋分给同事，几个人同时伸手，笑声一片',
          camera: '工位中景，手持轻晃',
          voice: '一开袋，半层楼都过来了。',
          onScreen: '一开袋就围过来',
          extras: ['最后我自己都没剩几包。'],
        },
        {
          role: '整箱补货收尾',
          visual: '茶水间柜子里整箱摆放，镜头慢慢拉开',
          camera: '柜内近景后拉至茶水间全景',
          voice: '囤一箱放公司，最省事。',
          onScreen: '整箱放公司',
          extras: ['不用天天带。'],
        },
      ],
    },
    {
      id: 'night_binge',
      label: '追剧宵夜',
      keywords: ['追剧', '宵夜', '晚上', '沙发', '剧'],
      hook: '追剧共鸣：“追剧没它，我根本坐不住！”',
      publishTitle: '{{product}}｜追剧一晚上，一袋根本不够',
      weights: [0.33, 0.34, 0.33],
      multiSeconds: [5, 5, 5],
      beats: [
        {
          role: '夜晚客厅开场',
          visual: '夜晚客厅，电视光下捧起{{product}}，毯子与沙发',
          camera: '沙发侧前方中景，电视光作主光',
          voice: '追剧没它，我根本坐不住。',
          onScreen: '追剧标配',
          extras: ['一集一包是基本操作。'],
        },
        {
          role: '手感质感特写',
          visual: '近景：手抓起一把，颗粒与纹理分明',
          camera: '手部近景，慢动作抬起',
          voice: '一把下去，越吃越上头。',
          onScreen: '一把就上头',
          extras: ['咸香刚好不齁。'],
        },
        {
          role: '空袋对比收尾',
          visual: '茶几上摆满空袋与新袋对比',
          camera: '茶几俯拍，横移扫过空袋',
          voice: '一晚上一袋，真的不够吃。',
          onScreen: '一袋真不够',
          extras: ['下次直接拍三袋。'],
        },
      ],
    },
  ],
  store_visit: [
    {
      id: 'table_tasting',
      label: '桌边试吃',
      keywords: ['试吃', '桌边', '口感', '实测'],
      hook: '试吃开场：“先替你们尝一口，不好吃我当场就说。”',
      publishTitle: '{{product}}｜先替你们尝一口，实话实说',
      weights: [0.3, 0.4, 0.3],
      multiSeconds: [5, 5, 5],
      beats: [
        {
          role: '落座开场',
          visual: '桌边坐下，把{{product}}端到镜头前，餐具与桌布入画',
          camera: '第一视角俯拍，缓慢推近餐盘',
          voice: '先替你们尝一口。',
          onScreen: '先替你们尝',
          extras: ['不好吃我直接说。'],
        },
        {
          role: '入口特写',
          visual: '夹起或舀起一口，热气升腾，入口瞬间的表情特写（{{point1}}）',
          camera: '近景微距，慢动作捕捉热气',
          voice: '这个口感，真的可以。',
          onScreen: '口感在线',
          extras: ['不会齁，也不会淡。'],
        },
        {
          role: '满桌收尾',
          visual: '桌上菜品与{{product}}全景，桌角留出团购位置',
          camera: '俯拍全景，缓慢后拉',
          voice: '团购我挂左下角了。',
          onScreen: '团购在左下角',
          extras: ['两个人吃刚好。'],
        },
      ],
    },
    {
      id: 'owner_story',
      label: '老板出镜',
      keywords: ['老板', '店主', '出镜', '开了', '多年'],
      hook: '老板出镜：“这店我开了十二年，{{product}}一直是这个做法。”',
      publishTitle: '{{product}}｜老板出镜，十二年就做这一口',
      weights: [0.3, 0.4, 0.3],
      multiSeconds: [5, 5, 5],
      beats: [
        {
          role: '老板门口开场',
          visual: '老板站在店门口，围裙上还有油渍，身后是招牌与进出的客人',
          camera: '正面中景，手持轻微晃动',
          voice: '这店我开了十二年。',
          onScreen: '开了十二年',
          extras: ['街坊都认得我这张脸。'],
        },
        {
          role: '后厨现做展示',
          visual: '老板指着后厨或招牌{{product}}，展示{{point1}}的制作过程',
          camera: '跟拍老板走进后厨，近景特写操作',
          voice: '每天现做，卖完就收。',
          onScreen: '每天现做',
          extras: ['隔夜的我都不卖。'],
        },
        {
          role: '满座收尾',
          visual: '老板笑着摆手，店内客人满座，热气升腾',
          camera: '店内全景，缓慢后拉定格',
          voice: '想吃早点来，别赶末班。',
          onScreen: '想吃早点来',
          extras: ['周末排队要久一点。'],
        },
      ],
    },
    {
      id: 'door_first_pov',
      label: '门头第一视角',
      keywords: ['门头', '第一视角', '巷子', '小店', '老店', '私藏'],
      hook: '本地悬念：“藏在巷子里的这家{{product}}，本地人排队也要来。”',
      publishTitle: '{{product}}｜藏在巷子里，本地人排队也要吃',
      weights: [0.3, 0.4, 0.3],
      multiSeconds: [5, 5, 5],
      beats: [
        {
          role: '门头推门开场',
          visual: '第一视角推开窄巷里的玻璃门，招牌与蒸汽暖光扑面（{{product}}门店实景）',
          camera: '第一视角手持，推门向前',
          voice: '藏在巷子里，本地人排队来。',
          onScreen: '巷子里的老店',
          extras: ['跟着导航走了三条巷才找到。'],
        },
        {
          role: '环境与核心亮点',
          visual: '老板现场制作上桌，近景特写{{product}}与{{point1}}',
          camera: '近景手持，跟随出餐动作',
          voice: '这份的分量，两个人吃刚好。',
          onScreen: '分量是真的足',
          extras: ['热气一直没断过。'],
        },
        {
          role: '打卡收尾指引',
          visual: '满桌出品全景，桌角留出团购挂车位置',
          camera: '俯拍满桌全景，缓慢后拉',
          voice: '团购在左下角，比堂食便宜。',
          onScreen: '团购在左下角',
          extras: ['同城的朋友直接拍。'],
        },
      ],
    },
    {
      id: 'queue_hot',
      label: '商圈排队',
      keywords: ['商圈', '排队', '商场', '网红店', '打卡'],
      hook: '排队悬念：“这家排队一小时，我也要试。”',
      publishTitle: '{{product}}｜排队一小时，到底值不值',
      weights: [0.3, 0.4, 0.3],
      multiSeconds: [5, 5, 5],
      beats: [
        {
          role: '排队人潮开场',
          visual: '商圈门口排队人潮，镜头从队伍推到店面招牌',
          camera: '第一视角手持，从队尾向前推',
          voice: '这家排队一小时，我也要试。',
          onScreen: '排队一小时',
          extras: ['前面还有二十多号。'],
        },
        {
          role: '出餐特写',
          visual: '取餐口递出{{product}}，热气腾腾特写',
          camera: '近景，跟随托盘移动',
          voice: '拿到手是烫的，值这个队。',
          onScreen: '拿到手还是烫的',
          extras: ['香气直接冲脸。'],
        },
        {
          role: '临窗全景收尾',
          visual: '临窗座位全景，出品与窗外人流同框',
          camera: '窗边中景，缓慢横移',
          voice: '同城的朋友，定位放下面了。',
          onScreen: '定位在左下角',
          extras: ['错峰来不用等。'],
        },
      ],
    },
  ],
  template: [
    {
      id: 'hook_contrast',
      label: '痛点对比',
      keywords: ['反差', '前后', '痛点', '解决'],
      hook: '痛点直击：“还在为这个事头疼？{{product}}直接帮你解决。”',
      publishTitle: '{{product}}｜同样的预算，差别真的在这',
      weights: [0.3, 0.4, 0.3],
      multiSeconds: [4, 6, 5],
      beats: [
        {
          role: '痛点钩子（前3秒）',
          visual: '杂乱糟糕的使用前场景，快切到{{product}}出现',
          camera: '快切手持，节奏紧凑',
          voice: '还在为这事发愁？先看这个。',
          onScreen: '先看这个',
          extras: ['我以前也是硬扛。'],
        },
        {
          role: '核心卖点演示',
          visual: '多角度展示{{product}}细节与{{point1}}效果对比（商品保持{{lockShort}}）',
          camera: '近景多角度切换，缓慢推近',
          voice: '一样的预算，差别就在这。',
          onScreen: '差别就在这',
          extras: ['用过一次就回不去了。'],
        },
        {
          role: '行动召唤',
          visual: '完整包装与优惠贴纸同框，收尾定格',
          camera: '正面中景，定格收尾',
          voice: '今天价格合适，直接入。',
          onScreen: '今天价格合适',
          extras: ['活动到今晚结束。'],
        },
      ],
    },
    {
      id: 'price_compare',
      label: '价格对比',
      keywords: ['价格', '福利', '降价', '优惠', '性价比', '预算', '省钱'],
      hook: '福利开场：“今天把{{product}}的价格打下来了，{{point1}}是真的香。”',
      publishTitle: '{{product}}｜价格今天打下来了，说清楚再买',
      weights: [0.3, 0.4, 0.3],
      multiSeconds: [4, 6, 5],
      beats: [
        {
          role: '高颜值开箱开场',
          visual: '{{product}}高颜值开箱特写，包装打开的瞬间',
          camera: '俯拍开箱，快速推近',
          voice: '价格今天打下来了，先说清楚。',
          onScreen: '价格打下来了',
          extras: ['不是清库存那批。'],
        },
        {
          role: '功能演示',
          visual: '功能演示：{{point1}}一次到位，手指操作特写',
          camera: '手部近景，节奏明快',
          voice: '该有的功能，它一样没少。',
          onScreen: '功能一样没少',
          extras: ['日常用完全够。'],
        },
        {
          role: '价格收尾促单',
          visual: '价格牌与商品同框，手写下单动作',
          camera: '桌面中景，定格在价格牌',
          voice: '这个价，闭眼冲就行。',
          onScreen: '这个价闭眼冲',
          extras: ['犹豫一下就没了。'],
        },
      ],
    },
    {
      id: 'listicle_three',
      label: '三点清单',
      keywords: ['三点', '清单', '逐条', '一二三'],
      hook: '三点开场：“{{product}}到底值不值？三点讲完你再决定。”',
      publishTitle: '{{product}}｜三点讲清楚，值不值自己判断',
      weights: [0.3, 0.4, 0.3],
      multiSeconds: [4, 6, 5],
      beats: [
        {
          role: '清单开场（报数）',
          visual: '桌面摆开{{product}}，达人对着镜头竖起三根手指，画面左上角浮出「三点」字样',
          camera: '固定机位中近景，手势入画',
          voice: '三点讲完，你再决定买不买。',
          onScreen: '三点讲明白',
          extras: ['我不爱绕弯子。'],
        },
        {
          role: '逐条拆解（卖点）',
          visual: '手指逐条点过{{product}}细节：{{point1}}、{{point2}}与做工收口（商品保持{{lockShort}}）',
          camera: '近景微距，跟着手指逐点移动',
          voice: '第一看{{point1}}，第二看做工。',
          onScreen: '一条一条看',
          extras: ['第三点才是关键。'],
        },
        {
          role: '第三点收尾促单',
          visual: '商品与价格牌同框，达人比出第三根手指，定格',
          camera: '桌面中景，定格在价格牌',
          voice: '第三看价格，左下角自己看。',
          onScreen: '第三点在左下角',
          extras: ['看完再决定，不着急。'],
        },
      ],
    },
  ],
};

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
