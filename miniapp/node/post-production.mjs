import { existsSync } from 'node:fs';

/**
 * 商业后期包装配置与 ASS 字幕 / 卖点角标 / 封面卡生成器（零依赖）。
 *
 * 使用 libass（FFmpeg `ass` 滤镜）统一渲染动态口播字幕、关键词高亮、
 * 卖点角标与价格签，天然支持 CJK 自动换行、安全区避让与圆角/背景框，
 * 且规避 `drawtext` 在多平台下的路径与字符转义兼容问题。
 */

export const SUBTITLE_STYLES = Object.freeze({
  commerce_pop: {
    id: 'commerce_pop',
    label: '带货爆款（白字黑边+金词高亮）',
    primaryColour: '&H00FFFFFF',
    highlightColour: '&H0000D4FF', // ASS BGR: 金黄色 #FFD400
    outlineColour: '&H00141414',
    backColour: '&H80000000',
    borderStyle: 1,
    outline: 4,
    shadow: 2,
    bold: -1,
    popAnimation: true,
  },
  yellow_stroke: {
    id: 'yellow_stroke',
    label: '抖音经典（亮黄粗描边）',
    primaryColour: '&H0000E5FF', // ASS BGR: 亮黄 #FFE500
    highlightColour: '&H00387CFF', // ASS BGR: 橙红强调
    outlineColour: '&H00000000',
    backColour: '&H80000000',
    borderStyle: 1,
    outline: 5,
    shadow: 2,
    bold: -1,
    popAnimation: true,
  },
  clean_white: {
    id: 'clean_white',
    label: '极简种草（半透明黑底白字）',
    primaryColour: '&H00FFFFFF',
    highlightColour: '&H007CEEFF',
    outlineColour: '&H59000000',
    backColour: '&H59000000',
    borderStyle: 3,
    outline: 8,
    shadow: 0,
    bold: 0,
    popAnimation: false,
  },
});

export const TRANSITION_TYPES = Object.freeze([
  { id: 'fade', label: '淡入淡出（推荐）' },
  { id: 'wipeleft', label: '向左擦除' },
  { id: 'slideleft', label: '流畅左滑' },
  { id: 'smoothleft', label: '柔光切换' },
  { id: 'none', label: '硬切（无转场）' },
]);

const VALID_TRANSITIONS = new Set(TRANSITION_TYPES.map((t) => t.id));

// 使用无原型对象，避免 constructor / __proto__ 等原型链键被当作合法预设。
export const SAFE_ZONE_PRESETS = Object.freeze(Object.assign(Object.create(null), {
  default: { id: 'default', label: '通用居中安全区', marginL: 48, marginR: 48, marginV: 140 },
  douyin: { id: 'douyin', label: '抖音安全区（避让右侧点赞与底部文案）', marginL: 48, marginR: 136, marginV: 240 },
  xiaohongshu: { id: 'xiaohongshu', label: '小红书安全区（避让底部互动栏）', marginL: 52, marginR: 112, marginV: 210 },
  channels: { id: 'channels', label: '微信视频号安全区（避让底部评论区）', marginL: 48, marginR: 120, marginV: 225 },
}));

export const SUBTITLE_FONTS = Object.freeze([
  { id: 'auto', label: '系统默认中文字体（推荐）' },
  { id: 'Noto Sans CJK SC', label: '思源黑体 Noto Sans CJK' },
  { id: 'PingFang SC', label: '苹方 PingFang SC' },
  { id: 'Microsoft YaHei', label: '微软雅黑' },
  { id: 'WenQuanYi Zen Hei', label: '文泉驿正黑' },
]);

export const WATERMARK_POSITIONS = Object.freeze(['top_right', 'top_left', 'bottom_right', 'bottom_left']);
const VALID_WM_POSITIONS = new Set(WATERMARK_POSITIONS);

export const DEFAULT_POST_PRODUCTION = Object.freeze({
  subtitlesEnabled: true,
  subtitleStyle: 'commerce_pop',
  badgeEnabled: true,
  badgeText: '',
  priceTag: '',
  transition: 'fade',
  transitionDuration: 0.35,
  bgmDucking: true,
  voiceSpeed: 1.0,
  normalizeLoudness: true,
  coverCardEnabled: true,
  coverTitle: '',
  coverTimestamp: null,
  customBgmMedia: null,
  watermarkMedia: null,
  watermarkPosition: 'top_right',
  watermarkOpacity: 0.85,
  safeZonePreset: 'douyin',
  subtitleFont: 'auto',
  karaokeHighlight: true,
  sfxPreset: 'none',
  bgmFadeInSec: 0.8,
  bgmFadeOutSec: 1.2,
});

function normalizeMediaRef(m) {
  if (!m || typeof m !== 'object' || !m.id) return null;
  const id = String(m.id).trim();
  if (!id) return null;
  return {
    id,
    url: String(m.url || `/api/media/${id}`).trim(),
    filename: String(m.filename || '').trim().slice(0, 80),
  };
}

/**
 * 清洗 ASS Style 行中的字体名：移除换行、逗号、花括号、反斜杠与其他控制字符，
 * 合并空白并截断到 48 字符；清洗结果为空时返回空字符串，由调用方回退到自动字体检测。
 */
function sanitizeAssFontName(name) {
  return String(name ?? '')
    .replace(/[\r\n,{}\\\u0000-\u001f\u007f-\u009f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 48);
}

export function normalizePostProduction(input = null) {
  const raw = input && typeof input === 'object' ? input : {};
  const styleId = typeof raw.subtitleStyle === 'string' && Object.hasOwn(SUBTITLE_STYLES, raw.subtitleStyle)
    ? raw.subtitleStyle
    : DEFAULT_POST_PRODUCTION.subtitleStyle;
  const transition = typeof raw.transition === 'string' && VALID_TRANSITIONS.has(raw.transition)
    ? raw.transition
    : DEFAULT_POST_PRODUCTION.transition;
  const tdNum = Number(raw.transitionDuration);
  const transitionDuration = Number.isFinite(tdNum) && tdNum >= 0.15 && tdNum <= 1.0
    ? Number(tdNum.toFixed(2))
    : DEFAULT_POST_PRODUCTION.transitionDuration;
  const speedNum = Number(raw.voiceSpeed);
  const voiceSpeed = Number.isFinite(speedNum) && speedNum >= 0.8 && speedNum <= 1.4
    ? Number(speedNum.toFixed(2))
    : DEFAULT_POST_PRODUCTION.voiceSpeed;

  const wmPos = typeof raw.watermarkPosition === 'string' && VALID_WM_POSITIONS.has(raw.watermarkPosition)
    ? raw.watermarkPosition
    : DEFAULT_POST_PRODUCTION.watermarkPosition;
  const wmOpNum = Number(raw.watermarkOpacity);
  const watermarkOpacity = Number.isFinite(wmOpNum) && wmOpNum >= 0.15 && wmOpNum <= 1.0
    ? Number(wmOpNum.toFixed(2))
    : DEFAULT_POST_PRODUCTION.watermarkOpacity;
  const coverTsRaw = raw.coverTimestamp;
  const coverTsNum = coverTsRaw !== null && coverTsRaw !== undefined && coverTsRaw !== '' ? Number(coverTsRaw) : NaN;
  const coverTimestamp = Number.isFinite(coverTsNum) && coverTsNum >= 0 && coverTsNum <= 600
    ? Number(coverTsNum.toFixed(2))
    : null;

  return {
    subtitlesEnabled: raw.subtitlesEnabled !== undefined ? Boolean(raw.subtitlesEnabled) : DEFAULT_POST_PRODUCTION.subtitlesEnabled,
    subtitleStyle: styleId,
    badgeEnabled: raw.badgeEnabled !== undefined ? Boolean(raw.badgeEnabled) : DEFAULT_POST_PRODUCTION.badgeEnabled,
    badgeText: String(raw.badgeText ?? '').trim().slice(0, 28),
    priceTag: String(raw.priceTag ?? '').trim().slice(0, 18),
    transition,
    transitionDuration,
    bgmDucking: raw.bgmDucking !== undefined ? Boolean(raw.bgmDucking) : DEFAULT_POST_PRODUCTION.bgmDucking,
    voiceSpeed,
    normalizeLoudness: raw.normalizeLoudness !== undefined ? Boolean(raw.normalizeLoudness) : DEFAULT_POST_PRODUCTION.normalizeLoudness,
    coverCardEnabled: raw.coverCardEnabled !== undefined ? Boolean(raw.coverCardEnabled) : DEFAULT_POST_PRODUCTION.coverCardEnabled,
    coverTitle: String(raw.coverTitle ?? '').trim().slice(0, 32),
    coverTimestamp,
    customBgmMedia: normalizeMediaRef(raw.customBgmMedia),
    watermarkMedia: normalizeMediaRef(raw.watermarkMedia),
    watermarkPosition: wmPos,
    watermarkOpacity,
    safeZonePreset: typeof raw.safeZonePreset === 'string' && Object.hasOwn(SAFE_ZONE_PRESETS, raw.safeZonePreset)
      ? raw.safeZonePreset
      : DEFAULT_POST_PRODUCTION.safeZonePreset,
    subtitleFont: sanitizeAssFontName(raw.subtitleFont) || 'auto',
    karaokeHighlight: raw.karaokeHighlight !== undefined ? Boolean(raw.karaokeHighlight) : DEFAULT_POST_PRODUCTION.karaokeHighlight,
    sfxPreset: ['none', 'whoosh', 'ding', 'countdown'].includes(String(raw.sfxPreset || '').toLowerCase())
      ? String(raw.sfxPreset).toLowerCase()
      : 'none',
    bgmFadeInSec: Number.isFinite(Number(raw.bgmFadeInSec)) ? Math.max(0, Math.min(5, Number(raw.bgmFadeInSec))) : DEFAULT_POST_PRODUCTION.bgmFadeInSec,
    bgmFadeOutSec: Number.isFinite(Number(raw.bgmFadeOutSec)) ? Math.max(0, Math.min(5, Number(raw.bgmFadeOutSec))) : DEFAULT_POST_PRODUCTION.bgmFadeOutSec,
  };
}

/** 跨平台探测系统中文字体名称（用于 ASS Style Fontname）。 */
let cachedCjkFont = undefined;
export function detectCjkFont() {
  if (cachedCjkFont !== undefined) return cachedCjkFont;
  const candidates = [
    // Linux
    { file: '/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc', name: 'Noto Sans CJK SC' },
    { file: '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc', name: 'Noto Sans CJK SC' },
    { file: '/usr/share/fonts/truetype/noto/NotoSansCJK-Bold.ttc', name: 'Noto Sans CJK SC' },
    { file: '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc', name: 'WenQuanYi Zen Hei' },
    { file: '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc', name: 'WenQuanYi Micro Hei' },
    { file: '/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf', name: 'Droid Sans Fallback' },
    // macOS
    { file: '/System/Library/Fonts/PingFang.ttc', name: 'PingFang SC' },
    { file: '/System/Library/Fonts/STHeiti Medium.ttc', name: 'Heiti SC' },
    { file: '/System/Library/Fonts/Hiragino Sans GB.ttc', name: 'Hiragino Sans GB' },
    // Windows
    { file: 'C:\\Windows\\Fonts\\msyhbd.ttc', name: 'Microsoft YaHei' },
    { file: 'C:\\Windows\\Fonts\\msyh.ttc', name: 'Microsoft YaHei' },
    { file: 'C:\\Windows\\Fonts\\simhei.ttf', name: 'SimHei' },
  ];
  for (const item of candidates) {
    try {
      if (existsSync(item.file)) {
        cachedCjkFont = item;
        return item;
      }
    } catch {
      // ignore fs access error
    }
  }
  cachedCjkFont = { file: null, name: 'Sans' };
  return cachedCjkFont;
}

export function detectFontForLocale(targetLang = '') {
  const lang = String(targetLang || '').trim().toLowerCase().split(/[-_]/)[0];
  if (lang === 'th') {
    const thaiCandidates = [
      { file: '/usr/share/fonts/truetype/noto/NotoSansThai-Regular.ttf', name: 'Noto Sans Thai' },
      { file: '/usr/share/fonts/truetype/tlwg/Loma.ttf', name: 'Loma' },
      { file: '/System/Library/Fonts/Thonburi.ttc', name: 'Thonburi' },
      { file: 'C:\\Windows\\Fonts\\leelawui.ttf', name: 'Leelawadee UI' },
      { file: 'C:\\Windows\\Fonts\\tahoma.ttf', name: 'Tahoma' },
    ];
    for (const item of thaiCandidates) {
      try {
        if (existsSync(item.file)) return item;
      } catch {
        // ignore fs access error
      }
    }
  }
  return detectCjkFont();
}

export function escapeAssText(text) {
  return String(text ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '\\{')
    .replace(/\}/g, '\\}')
    .replace(/\r?\n/g, '\\N');
}

export function formatAssTime(seconds) {
  const safe = Math.max(0, Number(seconds) || 0);
  const totalCs = Math.round(safe * 100);
  const cs = totalCs % 100;
  const totalSec = Math.floor(totalCs / 100);
  const sec = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const min = totalMin % 60;
  const hr = Math.floor(totalMin / 60);
  const pad2 = (n) => String(n).padStart(2, '0');
  return `${hr}:${pad2(min)}:${pad2(sec)}.${pad2(cs)}`;
}

/** 按标点与单行最大字数切分短句；wordWrap=true 时按词边界折行，避免英文等单词被截断。 */
export function splitCaptionSegments(text, maxCharsPerCue = 14, { wordWrap = false } = {}) {
  const cleaned = String(text ?? '')
    .replace(/\s+/g, ' ')
    .replace(/[""「」『』【】]/g, '')
    .trim();
  if (!cleaned) return [];
  const safeMax = Math.max(4, Number(maxCharsPerCue) || 14);

  const rawParts = cleaned
    .split(/(?<=[。！？!?；;，,、])/u)
    .map((s) => s.replace(/^[，,、。！？!?；;\s]+|[，,、。；;\s]+$/gu, '').trim())
    .filter(Boolean);

  const segments = [];
  for (const part of rawParts) {
    if (part.length <= safeMax) {
      if (segments.length && segments[segments.length - 1].length + part.length + 1 <= safeMax) {
        segments[segments.length - 1] = `${segments[segments.length - 1]} ${part}`;
      } else {
        segments.push(part);
      }
      continue;
    }
    if (wordWrap && part.includes(' ')) {
      const words = part.split(/\s+/).filter(Boolean);
      let cur = '';
      for (const w of words) {
        if (w.length > safeMax) {
          if (cur) {
            segments.push(cur);
            cur = '';
          }
          for (let i = 0; i < w.length; i += safeMax) {
            segments.push(w.slice(i, i + safeMax));
          }
          continue;
        }
        if (!cur) {
          cur = w;
        } else if ((cur.length + 1 + w.length) <= safeMax) {
          cur = `${cur} ${w}`;
        } else {
          segments.push(cur);
          cur = w;
        }
      }
      if (cur) segments.push(cur);
      continue;
    }
    // 过长子句按 safeMax 均匀切分
    const chunks = Math.ceil(part.length / safeMax);
    const chunkLen = Math.ceil(part.length / chunks);
    for (let i = 0; i < part.length; i += chunkLen) {
      const slice = part.slice(i, i + chunkLen).trim();
      if (slice) segments.push(slice);
    }
  }
  return segments;
}

const PROMO_KEYWORD_RE = /(¥\s?\d+(?:\.\d+)?|\d+(?:\.\d+)?\s?(?:元|块|折|%|秒|小时|天|瓶|盒|件)|限时|直降|立减|包邮|买一送一|买\d+送\d+|同款|小黄车|左下角|必冲|闭眼冲|真香|性价比)/g;

/** 提取项目中的价格与核心卖点关键词，用于字幕高亮与角标自动推导。 */
export function extractCommerceHighlights(project = {}) {
  const sellingPoints = Array.isArray(project.sellingPoints)
    ? project.sellingPoints.map((s) => String(s ?? '').trim()).filter(Boolean)
    : [];
  const shortPoints = sellingPoints
    .map((s) => s.replace(/[，。！？、]/g, '').trim())
    .filter((s) => s.length >= 2 && s.length <= 8);

  // 自动从卖点、钩子、口播中抓取价格
  const textPool = [
    ...sellingPoints,
    ...(Array.isArray(project.hooks) ? project.hooks : []),
    ...(Array.isArray(project.shots) ? project.shots.map((s) => s?.voiceover || '') : []),
  ].join(' ');
  const priceMatch = textPool.match(/(?:¥|￥)\s?\d+(?:\.\d+)?|\d+(?:\.\d+)?\s?(?:元|块)/);
  const autoPriceTag = priceMatch ? priceMatch[0].replace(/\s+/g, '') : '';
  const autoBadgeText = sellingPoints[0]?.slice(0, 14) || String(project.productName ?? '').trim().slice(0, 14) || '';

  return {
    keywords: Array.from(new Set(shortPoints)).slice(0, 6),
    autoPriceTag,
    autoBadgeText,
  };
}

/** 将字幕中的价格/促销词/核心卖点包裹为 ASS 颜色高亮标签。 */
export function highlightAssKeywords(text, keywords = [], highlightColour = '&H0000D4FF', primaryColour = '&H00FFFFFF') {
  const escaped = escapeAssText(text);
  const hlStart = `{\\c${highlightColour}}`;
  const hlEnd = `{\\c${primaryColour}}`;

  // 先匹配促销/数字关键词，再匹配用户卖点关键词
  const extraEscaped = keywords
    .filter((kw) => kw && kw.length >= 2)
    .map((kw) => escapeAssText(kw).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

  const pattern = extraEscaped.length
    ? new RegExp(`(${PROMO_KEYWORD_RE.source}|${extraEscaped.join('|')})`, 'g')
    : PROMO_KEYWORD_RE;

  return escaped.replace(pattern, (m) => `${hlStart}${m}${hlEnd}`);
}

/**
 * 根据项目分镜与总时长生成带起止时间戳的字幕序列。
 * - 多镜模式按 `shotDurations` 精确对齐每镜时间窗口（并扣除 xfade 重叠时长）；
 * - 单镜模式按每句字数比例铺满 `totalDuration`。
 */
export function buildSubtitleCues(
  project = {},
  { totalDuration = 0, shotDurations = [], transitionDuration = 0, maxCharsPerCue = 14, wordWrap = false } = {},
) {
  const shots = Array.isArray(project.shots) ? project.shots : [];
  const cues = [];
  const td = Math.max(0, Number(transitionDuration) || 0);

  if (Array.isArray(shotDurations) && shotDurations.length > 0 && shots.length > 0) {
    let cursor = 0;
    const count = Math.min(shots.length, shotDurations.length);
    for (let i = 0; i < count; i += 1) {
      const shot = shots[i];
      const dur = Math.max(0.5, Number(shotDurations[i]) || Number(shot?.seconds) || 3);
      const startWin = i === 0 ? 0 : Math.max(0, cursor - td);
      const endWin = startWin + dur;
      const text = String(shot?.voiceover || shot?.onScreenText || '').trim();
      const segs = splitCaptionSegments(text, maxCharsPerCue, { wordWrap });
      if (segs.length) {
        const totalChars = segs.reduce((sum, s) => sum + Math.max(1, s.length), 0);
        let segCursor = startWin + 0.08;
        const usable = Math.max(0.4, dur - 0.16);
        segs.forEach((seg, idx) => {
          const share = usable * (Math.max(1, seg.length) / totalChars);
          const segEnd = idx === segs.length - 1 ? Math.max(segCursor + 0.35, endWin - 0.08) : segCursor + share;
          cues.push({
            start: Number(segCursor.toFixed(2)),
            end: Number(segEnd.toFixed(2)),
            text: seg,
            shotIndex: i,
          });
          segCursor = segEnd;
        });
      }
      cursor = endWin;
    }
    return cues;
  }

  // 单镜或实拍拼接：合并全稿口播，按字数比例分配到 [0.15, totalDuration - 0.15]
  const fullText = shots
    .map((s) => String(s?.voiceover || s?.onScreenText || '').trim())
    .filter(Boolean)
    .join(wordWrap ? ' ' : '，');
  const segs = splitCaptionSegments(fullText, maxCharsPerCue, { wordWrap });
  if (!segs.length) return [];

  const duration = Math.max(2, Number(totalDuration) || Number(project.duration) || 8);
  const totalChars = segs.reduce((sum, s) => sum + Math.max(1, s.length), 0);
  let cursor = 0.15;
  const usable = Math.max(1.2, duration - 0.3);
  segs.forEach((seg, idx) => {
    const share = usable * (Math.max(1, seg.length) / totalChars);
    const end = idx === segs.length - 1 ? Math.max(cursor + 0.4, duration - 0.12) : cursor + share;
    cues.push({
      start: Number(cursor.toFixed(2)),
      end: Number(end.toFixed(2)),
      text: seg,
      shotIndex: 0,
    });
    cursor = end;
  });
  return cues;
}

/**
 * 生成完整 ASS 字幕脚本（同时承载底部口播字幕 + 顶部卖点/价格角标）。
 */
export function generateAssDocument({
  project = {},
  postProduction = DEFAULT_POST_PRODUCTION,
  cues = [],
  width = 720,
  height = 1280,
  totalDuration = 10,
  fontName = '',
  targetLang = '',
} = {}) {
  const cfg = normalizePostProduction(postProduction);
  const styleDef = SUBTITLE_STYLES[cfg.subtitleStyle] ?? SUBTITLE_STYLES.commerce_pop;
  const resolvedFont = sanitizeAssFontName(fontName)
    || sanitizeAssFontName(cfg.subtitleFont && cfg.subtitleFont !== 'auto' ? cfg.subtitleFont : '')
    || sanitizeAssFontName(detectFontForLocale(targetLang).name)
    || 'Sans';
  const highlights = extractCommerceHighlights(project);

  const isPortrait = height >= width;
  const subFontSize = isPortrait ? Math.round(width * 0.058) : Math.round(height * 0.062);
  const badgeFontSize = isPortrait ? Math.round(width * 0.036) : Math.round(height * 0.042);
  const priceFontSize = isPortrait ? Math.round(width * 0.042) : Math.round(height * 0.048);
  // v3.2 平台安全区预设（避让抖音/小红书/视频号右侧互动按钮与底部文案）
  const sz = SAFE_ZONE_PRESETS[cfg.safeZonePreset] || SAFE_ZONE_PRESETS.douyin;
  const marginV = isPortrait ? Math.round(height * (sz.marginV / 1280)) : Math.round(height * 0.1);
  const marginL = isPortrait ? Math.round(width * (sz.marginL / 720)) : Math.round(width * 0.07);
  const marginR = isPortrait ? Math.round(width * (sz.marginR / 720)) : Math.round(width * 0.07);
  const topMargin = isPortrait ? Math.round(height * 0.085) : Math.round(height * 0.055);

  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Subtitle,${resolvedFont},${subFontSize},${styleDef.primaryColour},&H000000FF,${styleDef.outlineColour},${styleDef.backColour},${styleDef.bold},0,0,0,100,100,1,0,${styleDef.borderStyle},${styleDef.outline},${styleDef.shadow},2,${marginL},${marginR},${marginV},1`,
    `Style: Badge,${resolvedFont},${badgeFontSize},&H00FFFFFF,&H000000FF,&H26181818,&H26181818,-1,0,0,0,100,100,1,0,3,10,0,7,${marginL},${marginR},${topMargin},1`,
    `Style: Price,${resolvedFont},${priceFontSize},&H00FFFFFF,&H000000FF,&H182E3BFF,&H182E3BFF,-1,0,0,0,100,100,1,0,3,11,0,9,${marginL},${marginR},${topMargin},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  const events = [];
  const endAll = formatAssTime(Math.max(1, Number(totalDuration) || 10));

  if (cfg.badgeEnabled) {
    const badgeText = cfg.badgeText || highlights.autoBadgeText;
    const priceTag = cfg.priceTag || highlights.autoPriceTag;
    if (badgeText) {
      events.push(`Dialogue: 2,0:00:00.20,${endAll},Badge,,0,0,0,,{\\fad(220,220)}✦ ${escapeAssText(badgeText)}`);
    }
    if (priceTag) {
      events.push(`Dialogue: 2,0:00:00.35,${endAll},Price,,0,0,0,,{\\fad(220,220)}${escapeAssText(priceTag)}`);
    }
  }

  if (cfg.subtitlesEnabled && Array.isArray(cues) && cues.length > 0) {
    const animTag = styleDef.popAnimation ? '{\\fscx108\\fscy108\\t(0,110,\\fscx100\\fscy100)}' : '';
    for (const cue of cues) {
      if (!cue?.text) continue;
      const styled = cfg.karaokeHighlight ? highlightAssKeywords(cue.text, highlights.keywords, styleDef.highlightColour, styleDef.primaryColour) : escapeAssText(cue.text);
      events.push(
        `Dialogue: 1,${formatAssTime(cue.start)},${formatAssTime(cue.end)},Subtitle,,0,0,0,,${animTag}${styled}`,
      );
    }
  }

  if (!events.length) return '';
  return `${header.join('\n')}\n${events.join('\n')}\n`;
}

/**
 * 生成带货爆款封面卡 ASS 叠加脚本（用于单帧封面烧录大字标题 + 卖点角标）。
 */
export function generateCoverCardAss({
  project = {},
  postProduction = DEFAULT_POST_PRODUCTION,
  width = 720,
  height = 1280,
  fontName = '',
  maxCharsPerCue = 10,
  wordWrap = false,
  targetLang = '',
} = {}) {
  const cfg = normalizePostProduction(postProduction);
  const resolvedFont = sanitizeAssFontName(fontName)
    || sanitizeAssFontName(cfg.subtitleFont && cfg.subtitleFont !== 'auto' ? cfg.subtitleFont : '')
    || sanitizeAssFontName(detectFontForLocale(targetLang).name)
    || 'Sans';
  const highlights = extractCommerceHighlights(project);

  const selectedHook = Array.isArray(project.hooks)
    ? String(project.hooks[project.selectedHookIndex || 0] ?? '').replace(/^[^：]+：\s*"?|"?$/g, '').trim()
    : '';
  const rawTitle = cfg.coverTitle || selectedHook || String(project.productName || '爆款好物推荐').trim();
  const titleLines = splitCaptionSegments(rawTitle, maxCharsPerCue, { wordWrap }).slice(0, 2);
  const titleText = titleLines.length ? titleLines.map(escapeAssText).join('\\N') : escapeAssText(rawTitle.slice(0, 18));
  const badgeText = cfg.badgeText || highlights.autoBadgeText;
  const priceTag = cfg.priceTag || highlights.autoPriceTag;

  const isPortrait = height >= width;
  const titleSize = isPortrait ? Math.round(width * 0.085) : Math.round(height * 0.095);
  const badgeSize = isPortrait ? Math.round(width * 0.042) : Math.round(height * 0.05);
  const marginH = Math.round(width * 0.07);
  const bottomMargin = isPortrait ? Math.round(height * 0.14) : Math.round(height * 0.1);
  const topMargin = isPortrait ? Math.round(height * 0.08) : Math.round(height * 0.06);

  const lines = [
    '[Script Info]',
    'ScriptType: v4.00+',
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: CoverTitle,${resolvedFont},${titleSize},&H0000E5FF,&H000000FF,&H00000000,&HB0000000,-1,0,0,0,100,100,2,0,1,6,3,2,${marginH},${marginH},${bottomMargin},1`,
    `Style: CoverBadge,${resolvedFont},${badgeSize},&H00FFFFFF,&H000000FF,&H142E3BFF,&H142E3BFF,-1,0,0,0,100,100,1,0,3,12,0,7,${marginH},${marginH},${topMargin},1`,
    `Style: CoverPrice,${resolvedFont},${badgeSize},&H00000000,&H000000FF,&H0D00D4FF,&H0D00D4FF,-1,0,0,0,100,100,1,0,3,12,0,9,${marginH},${marginH},${topMargin},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    `Dialogue: 2,0:00:00.00,0:00:05.00,CoverTitle,,0,0,0,,${titleText}`,
  ];
  if (badgeText) {
    lines.push(`Dialogue: 2,0:00:00.00,0:00:05.00,CoverBadge,,0,0,0,,🔥 ${escapeAssText(badgeText)}`);
  }
  if (priceTag) {
    lines.push(`Dialogue: 2,0:00:00.00,0:00:05.00,CoverPrice,,0,0,0,,${escapeAssText(priceTag)}`);
  }
  return `${lines.join('\n')}\n`;
}

export function formatSrtTime(seconds) {
  const safe = Math.max(0, Number(seconds) || 0);
  const totalMs = Math.round(safe * 1000);
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const sec = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const min = totalMin % 60;
  const hr = Math.floor(totalMin / 60);
  const pad2 = (n) => String(n).padStart(2, '0');
  const pad3 = (n) => String(n).padStart(3, '0');
  return `${pad2(hr)}:${pad2(min)}:${pad2(sec)},${pad3(ms)}`;
}

/** 导出标准外挂 SRT 字幕文本，供剪映/抖音/视频号二次编辑或挂载。 */
export function generateSrtDocument(input = []) {
  let cues = [];
  if (Array.isArray(input)) {
    cues = input;
  } else if (input && typeof input === 'object') {
    const shots = Array.isArray(input.shots) && input.shots.length
      ? input.shots
      : (input.voiceText ? [{ voiceover: String(input.voiceText) }] : []);
    const totalDuration = Number(input.totalDuration ?? input.duration) || 0;
    cues = buildSubtitleCues(
      { ...input, shots },
      {
        totalDuration,
        shotDurations: Array.isArray(input.shotDurations) ? input.shotDurations : [],
        transitionDuration: Number(input.transitionDuration) || 0,
      },
    );
  }
  const list = cues.filter((c) => c && String(c.text || '').trim());
  if (!list.length) return '';
  return list
    .map((cue, i) => [
      String(i + 1),
      `${formatSrtTime(cue.start)} --> ${formatSrtTime(cue.end)}`,
      String(cue.text).trim(),
    ].join('\r\n'))
    .join('\r\n\r\n') + '\r\n';
}

function hexToAssColor(hex = '#FFFFFF') {
  const m = /^#([0-9A-Fa-f]{2})([0-9A-Fa-f]{2})([0-9A-Fa-f]{2})$/.exec(String(hex || '').trim());
  if (!m) return '&H00FFFFFF';
  return `&H00${m[3].toUpperCase()}${m[2].toUpperCase()}${m[1].toUpperCase()}`;
}

/**
 * v3.4 生成短剧分角色配色 ASS 字幕（含安全区剧名/集数角标与内心 OS 样式）。
 */
export function generateDramaAssDocument({
  segments = [],
  cast = [],
  seriesTitle = '',
  episodeNumber = 1,
  totalEpisodes = 1,
  ratio = '9:16',
  showEpisodeBadge = true,
  fontName = '',
} = {}) {
  const isVertical = ratio !== '16:9' && ratio !== '4:3';
  const playResX = isVertical ? 1080 : 1920;
  const playResY = isVertical ? 1920 : 1080;
  const font = fontName || detectCjkFont()?.name || 'Noto Sans CJK SC';
  const castMap = new Map((Array.isArray(cast) ? cast : []).map((c) => [c.id, c]));
  const totalDur = (Array.isArray(segments) ? segments : []).reduce((s, seg) => s + (Number(seg?.durationSec) || 10), 0) || 30;

  const lines = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${playResX}`,
    `PlayResY: ${playResY}`,
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Lead,${font},54,&H00FFFFFF,&H0000FFFF,&H00181818,&H64000000,-1,0,0,0,100,100,1,0,1,3,1,2,60,60,360,1`,
    `Style: Rival,${font},54,&H0066E0FF,&H0000FFFF,&H00181818,&H64000000,-1,0,0,0,100,100,1,0,1,3,1,2,60,60,360,1`,
    `Style: InnerOS,${font},46,&H00E2E8F0,&H0000FFFF,&H00222222,&H80000000,0,-1,0,0,100,100,1,0,1,2,1,2,60,60,440,1`,
    `Style: Badge,${font},36,&H00FFFFFF,&H0000FFFF,&H00111111,&H88000000,-1,0,0,0,100,100,1,0,3,6,0,7,48,48,140,1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  if (showEpisodeBadge && seriesTitle) {
    const epTag = totalEpisodes > 1 ? `第${episodeNumber}集/共${totalEpisodes}集` : `第${episodeNumber}集`;
    const badgeText = escapeAssText(`《${seriesTitle}》 · ${epTag}`);
    lines.push(`Dialogue: 2,${formatAssTime(0)},${formatAssTime(totalDur)},Badge,,0,0,0,,${badgeText}`);
  }

  let segStart = 0;
  for (const seg of (Array.isArray(segments) ? segments : [])) {
    const segDur = Math.max(3, Number(seg?.durationSec) || 10);
    const dlgList = Array.isArray(seg?.dialogue) ? seg.dialogue.filter((d) => String(d?.text || '').trim()) : [];
    const perLineDur = dlgList.length ? segDur / dlgList.length : segDur;
    dlgList.forEach((d, idx) => {
      const start = segStart + idx * perLineDur;
      const end = Math.min(segStart + segDur, start + perLineDur);
      const speaker = castMap.get(d.speakerId);
      const style = d.type === 'os'
        ? 'InnerOS'
        : (speaker?.role === 'protagonist' ? 'Lead' : 'Rival');
      const colorOverride = d.type !== 'os' && speaker?.subtitleColor
        ? `{\\c${hexToAssColor(speaker.subtitleColor)}}`
        : '';
      const speakerName = speaker?.name ? `${speaker.name.split('（')[0]}：` : '';
      const rawText = d.type === 'os' ? d.text : `${speakerName}${d.text}`;
      lines.push(`Dialogue: 1,${formatAssTime(start)},${formatAssTime(end)},${style},,0,0,0,,${colorOverride}${escapeAssText(rawText)}`);
    });
    segStart += segDur;
  }

  return `${lines.join('\n')}\n`;
}
