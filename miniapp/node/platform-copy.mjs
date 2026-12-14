/**
 * v2.9 多平台差异化发布文案包生成器（零外部依赖）。
 * 针对抖音、小红书、微信视频号、TikTok 四个主流带货平台输出差异化的标题、开头 Hook、正文结构、话题标签与挂车/转化 CTA。
 */

export const PLATFORM_COPY_SPECS = {
  douyin: {
    id: 'douyin',
    label: '抖音',
    tone: '强黄金 3 秒痛点反转 + 节奏紧凑 + 小黄车冲动转化',
    complianceHint: '避免极限词（第一/最好/100%根治），价格与优惠以小黄车实际 SKU 为准。',
  },
  xiaohongshu: {
    id: 'xiaohongshu',
    label: '小红书',
    tone: '真实体验种草 + 分点干货测评 + 长尾搜索词 + 评论区互动',
    complianceHint: '弱化硬广口吻，突出真实使用场景与细节实测，避免引导站外交易。',
  },
  channels: {
    id: 'channels',
    label: '微信视频号',
    tone: '熟人社交信任感 + 品质细节拆解 + 温和实用推荐',
    complianceHint: '表达真诚克制、少夸张叫卖，突出材质/工艺/售后保障更易获熟人转发。',
  },
  tiktok: {
    id: 'tiktok',
    label: 'TikTok',
    tone: 'Fast-paced English hook + crisp benefit bullets + Yellow Basket CTA',
    complianceHint: 'Keep claims verifiable; avoid medical/guaranteed-result wording in TikTok Shop.',
  },
};

function cleanStr(val, maxLen = 200) {
  return String(val ?? '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function normalizePoints(project) {
  const raw = Array.isArray(project?.sellingPoints)
    ? project.sellingPoints
    : String(project?.sellingPoints || '').split(/[、，,\n;；]+/);
  return raw.map((s) => cleanStr(s, 48)).filter(Boolean).slice(0, 5);
}

function normalizeHashtags(list, prefix = '#') {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const clean = cleanStr(item, 28)
      .replace(/^#+/, '')
      .replace(/[^\p{L}\p{N}_]/gu, '');
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(`${prefix}${clean}`);
    if (out.length >= 6) break;
  }
  return out;
}

function extractMainHook(project) {
  const idx = Number(project?.selectedHookIndex) || 0;
  const hooks = Array.isArray(project?.hooks) ? project.hooks : [];
  const raw = String(hooks[idx] ?? hooks[0] ?? project?.shots?.[0]?.voiceover ?? '');
  return cleanStr(raw.replace(/^[^\d：:\s]{1,12}[：:]\s*[“"']?|[”"']?$/g, ''), 90);
}

function extractVoiceoverSummary(project) {
  const shots = Array.isArray(project?.shots) ? project.shots : [];
  return shots
    .map((s) => cleanStr(s?.voiceover, 120))
    .filter(Boolean)
    .slice(0, 5);
}

function buildDouyinCopy(project, { productName, points, hook, audience, voiceovers, baseTags, priceTag }) {
  const leadHook = hook || `别再乱买${productName}了，看懂这 ${Math.max(2, points.length)} 点不踩坑！`;
  const title = cleanStr(
    project?.publishCopy?.title || `${productName}实测｜${points[0] || '性价比拉满'}${priceTag ? `，${priceTag}冲不冲` : '，用过才敢推荐'}`,
    55,
  );
  const bodyLines = [
    `🔥 ${leadHook}`,
    points.length ? `✅ 核心亮点：${points.slice(0, 3).join(' · ')}` : '',
    audience ? `🎯 尤其适合：${audience}` : '',
    voiceovers.length ? `🎬 口播精华：${voiceovers.slice(0, 2).join(' ')}` : '',
  ].filter(Boolean);
  const hashtags = normalizeHashtags([
    ...(baseTags || []),
    productName,
    '好物推荐',
    '真实测评',
    '抖音好物发现计划',
  ]);
  const cta = cleanStr(
    project?.publishCopy?.cta || `👇 点击左下角小黄车看实时库存${priceTag ? `（${priceTag}）` : ''}，先领券再拍更划算！`,
    90,
  );
  const body = bodyLines.join('\n');
  return {
    platform: 'douyin',
    label: PLATFORM_COPY_SPECS.douyin.label,
    title,
    hook: leadHook,
    body,
    hashtags,
    cta,
    complianceHint: PLATFORM_COPY_SPECS.douyin.complianceHint,
    fullText: `${title}\n\n${body}\n\n${cta}\n${hashtags.join(' ')}`,
  };
}

function buildXiaohongshuCopy(project, { productName, points, hook, audience, baseTags, priceTag }) {
  const title = cleanStr(
    `挖到宝✨${productName}｜${points[0] || '用完回购'}${priceTag ? `(${priceTag})` : ''}`,
    20,
  );
  const leadHook = hook || `本来只是抱着试试看的心态入手了${productName}，结果连用一周真香了！`;
  const bulletLines = (points.length ? points : ['质感在线、细节做工扎实', '日常高频使用顺手不闲置', '性价比高、新手闭眼入'])
    .slice(0, 4)
    .map((pt, i) => `${['1️⃣', '2️⃣', '3️⃣', '4️⃣'][i] || '•'} ${pt}`);
  const bodyLines = [
    leadHook,
    '📝 实测下来最打动我的几个点：',
    ...bulletLines,
    audience ? `👩🏻‍💻 适合人群：${audience}` : '',
    priceTag ? `💰 入手参考：${priceTag}` : '',
  ].filter(Boolean);
  const hashtags = normalizeHashtags([
    ...(baseTags || []),
    productName,
    '宝藏好物',
    '好物分享',
    '沉浸式测评',
    '买前必看',
  ]);
  const cta = '💬 姐妹们平时选这类好物最看重哪一点？评论区聊聊，想看细节图我继续补拍～';
  const body = bodyLines.join('\n');
  return {
    platform: 'xiaohongshu',
    label: PLATFORM_COPY_SPECS.xiaohongshu.label,
    title,
    hook: leadHook,
    body,
    hashtags,
    cta,
    complianceHint: PLATFORM_COPY_SPECS.xiaohongshu.complianceHint,
    fullText: `${title}\n\n${body}\n\n${cta}\n${hashtags.join(' ')}`,
  };
}

function buildChannelsCopy(project, { productName, points, hook, audience, baseTags, priceTag }) {
  const title = cleanStr(
    `自用推荐：${productName}，${points[0] || '把钱花在刀刃上'}${priceTag ? `（${priceTag}）` : ''}`,
    50,
  );
  const leadHook = hook || `身边不少朋友问我${productName}怎么挑，今天结合真实体验给大家拆解一下。`;
  const bodyLines = [
    leadHook,
    points.length ? `重点看这几点：${points.slice(0, 3).join('；')}。` : '从材质做工到日常实用性都很经得起细看。',
    audience ? `如果你正属于「${audience}」，这款会非常省心。` : '自用或者送家人都很体面实用。',
  ];
  const hashtags = normalizeHashtags([
    ...(baseTags || []),
    productName,
    '品质好物',
    '实用推荐',
    '生活好帮手',
  ]);
  const cta = '点击视频下方商品卡片即可查看详情与售后保障，觉得实用欢迎点个赞或转发给需要的朋友。';
  const body = bodyLines.join('\n');
  return {
    platform: 'channels',
    label: PLATFORM_COPY_SPECS.channels.label,
    title,
    hook: leadHook,
    body,
    hashtags,
    cta,
    complianceHint: PLATFORM_COPY_SPECS.channels.complianceHint,
    fullText: `${title}\n\n${body}\n\n${cta}\n${hashtags.join(' ')}`,
  };
}

function buildTikTokCopy(project, { productName, priceTag }) {
  const localizedEn = (project?.localizedExports || []).find((x) => x.lang === 'en');
  const enProductName = cleanStr(
    localizedEn?.productName || (!/[\u4e00-\u9fff]/.test(productName) ? productName : 'this everyday essential'),
    60,
  );
  const enTitle = cleanStr(
    localizedEn?.publishCopy?.title || `Why everyone is switching to ${enProductName}`,
    90,
  );
  const enHook = cleanStr(
    localizedEn?.shots?.[0]?.voiceover || `Stop scrolling if you're still looking for a better ${enProductName}!`,
    100,
  );
  const enShotBullets = (Array.isArray(localizedEn?.shots) ? localizedEn.shots : [])
    .slice(1, 4)
    .map((s) => cleanStr(s?.onScreenText || s?.voiceover, 90))
    .filter(Boolean);
  const bullets = (enShotBullets.length ? enShotBullets : [
    'Clean design & everyday comfort',
    'Built for real daily use without compromise',
    priceTag && !/[\u4e00-\u9fff¥￥]/.test(priceTag) ? `Limited offer: ${priceTag}` : 'Check the yellow basket for today’s bundle',
  ]).slice(0, 3).map((p) => `• ${p}`);
  const bodyLines = [enHook, ...bullets].filter(Boolean);
  const hashtags = normalizeHashtags([
    ...(localizedEn?.publishCopy?.hashtags || []),
    'TikTokMadeMeBuyIt',
    'TikTokShopFinds',
    'MustHave',
    'ProductReview',
  ]);
  const cta = cleanStr(
    localizedEn?.publishCopy?.cta || 'Tap the yellow basket below before the current batch sells out!',
    100,
  );
  const body = bodyLines.join('\n');
  return {
    platform: 'tiktok',
    label: PLATFORM_COPY_SPECS.tiktok.label,
    title: enTitle,
    hook: enHook,
    body,
    hashtags,
    cta,
    needsLocalization: !localizedEn,
    complianceHint: PLATFORM_COPY_SPECS.tiktok.complianceHint,
    fullText: `${enTitle}\n\n${body}\n\n${cta}\n${hashtags.join(' ')}`,
  };
}

/**
 * 为指定项目生成四平台差异化发布文案包。
 */
export function buildMultiPlatformCopyPack(project) {
  if (!project || typeof project !== 'object') {
    throw Object.assign(new Error('项目不存在，无法生成多平台文案包'), { code: 'NOT_FOUND', status: 404 });
  }
  const productName = cleanStr(project.productName || project.title || '精选好物', 40);
  const points = normalizePoints(project);
  const hook = extractMainHook(project);
  const audience = cleanStr(project.targetAudience || '', 60);
  const voiceovers = extractVoiceoverSummary(project);
  const baseTags = Array.isArray(project.publishCopy?.hashtags) ? project.publishCopy.hashtags : [];
  const priceTag = cleanStr(project.postProduction?.priceTag || '', 24);
  const ctx = { productName, points, hook, audience, voiceovers, baseTags, priceTag };

  const platforms = {
    douyin: buildDouyinCopy(project, ctx),
    xiaohongshu: buildXiaohongshuCopy(project, ctx),
    channels: buildChannelsCopy(project, ctx),
    tiktok: buildTikTokCopy(project, ctx),
  };

  return {
    projectId: project.id || '',
    productName,
    generatedAt: new Date().toISOString(),
    order: ['douyin', 'xiaohongshu', 'channels', 'tiktok'],
    platforms,
  };
}

/**
 * 将多平台文案包格式化为适合 ZIP 打包与人工复制的纯文本。
 */
export function formatMultiPlatformCopyText(pack) {
  const lines = [
    `【多平台差异化发布文案包】${pack?.productName || ''}`,
    `生成时间：${pack?.generatedAt || new Date().toISOString()}`,
    '',
  ];
  const order = Array.isArray(pack?.order) ? pack.order : ['douyin', 'xiaohongshu', 'channels', 'tiktok'];
  for (const key of order) {
    const item = pack?.platforms?.[key];
    if (!item) continue;
    lines.push(`==================== ${item.label} (${item.platform}) ====================`);
    lines.push(`【标题】${item.title}`);
    lines.push(`【黄金开头】${item.hook}`);
    lines.push('【正文】');
    lines.push(item.body);
    lines.push(`【转化引导】${item.cta}`);
    lines.push(`【话题标签】${(item.hashtags || []).join(' ')}`);
    lines.push(`【平台合规提示】${item.complianceHint}`);
    lines.push('');
  }
  return lines.join('\n');
}
