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

export {
  VOICEOVER_TARGET_CPS,
  CLAUSE_SPLIT_RE,
  TERMINAL_RE,
  toText,
  dedupe,
  speakableChars,
  fill,
  trimSentence,
  round1,
  normalizePoints,
  normalizeSceneId,
  SCENE_META,
  MULTI_SECONDS,
  GENERIC_HOOKS,
  FALLBACK_HOOKS,
  buildContext,
  cleanHook,
  pickHookFormula,
};
