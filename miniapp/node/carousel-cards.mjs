import { randomUUID } from 'node:crypto';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { detectCjkFont } from './post-production.mjs';

/**
 * v2.9 零积分小红书 3:4 图文轮播卡生成引擎。
 * 复用项目商品图/定妆照/成片封面 + 卖点与口播脚本，通过本地 FFmpeg + ASS 渲染 900x1200（3:4）高质感图文种草卡片。
 */

export const CAROUSEL_CARD_DIMENSIONS = { width: 900, height: 1200 };

export const CAROUSEL_THEMES = {
  warm: {
    id: 'warm',
    label: '暖橙种草',
    bgColor: '0x221612',
    accentAss: '&H00365AFF', // #FF5A36 in BGR
    titleAss: '&H00FFFFFF',
    bodyAss: '&H00F4EFEA',
    pillBackAss: '&H28101018',
  },
  minimal: {
    id: 'minimal',
    label: '极简白卡',
    bgColor: '0xF5F3EF',
    accentAss: '&H002E4FE8',
    titleAss: '&H00222222',
    bodyAss: '&H00383838',
    pillBackAss: '&H20FFFFFF',
  },
  dark: {
    id: 'dark',
    label: '暗夜高级',
    bgColor: '0x10131C',
    accentAss: '&H0052C4FF', // warm gold in BGR
    titleAss: '&H00FFFFFF',
    bodyAss: '&H00E4E8F0',
    pillBackAss: '&H30080A12',
  },
};

function cleanLine(text, maxLen = 36) {
  return String(text ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function escapeAssText(text) {
  return String(text ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '(')
    .replace(/\}/g, ')')
    .replace(/\r?\n/g, '\\N');
}

function wrapChineseLine(text, maxChars = 15, maxLines = 3) {
  const clean = cleanLine(text, maxChars * maxLines + 8);
  if (!clean) return '';
  const lines = [];
  let cursor = 0;
  while (cursor < clean.length && lines.length < maxLines) {
    lines.push(clean.slice(cursor, cursor + maxChars));
    cursor += maxChars;
  }
  return lines.join('\n');
}

function normalizePoints(project) {
  const raw = Array.isArray(project?.sellingPoints)
    ? project.sellingPoints
    : String(project?.sellingPoints || '').split(/[、，,\n;；]+/);
  return raw.map((s) => cleanLine(s, 30)).filter(Boolean);
}

/**
 * 为项目规划 3-4 张 3:4 图文轮播卡的内容结构。
 */
export function buildCarouselCardPlans(project, { count = 4 } = {}) {
  const productName = cleanLine(project?.productName || project?.title || '精选好物', 24);
  const points = normalizePoints(project);
  const hooks = Array.isArray(project?.hooks) ? project.hooks : [];
  const rawHook = String(hooks[Number(project?.selectedHookIndex) || 0] || hooks[0] || project?.shots?.[0]?.voiceover || `${productName}真实实测分享`);
  const mainHook = cleanLine(
    rawHook
      .replace(/^[^\d：:\s]{1,12}[：:]\s*[“"']?|[”"']?$/g, ''),
    40,
  );
  const priceTag = cleanLine(project?.postProduction?.priceTag || '', 20);
  const audience = cleanLine(project?.targetAudience || '日常高频实用人群', 28);
  const shotTexts = (Array.isArray(project?.shots) ? project.shots : [])
    .map((s) => cleanLine(s?.onScreenText || s?.voiceover, 32))
    .filter(Boolean);

  const allPlans = [
    {
      index: 1,
      role: 'cover',
      badge: '01 / 封面痛点',
      title: productName,
      subtitle: mainHook,
      bodyLines: [
        points[0] ? `核心亮点：${points[0]}` : '真实实测 · 不踩坑选购指南',
        priceTag ? `入手参考：${priceTag}` : '左滑看完整卖点拆解 →',
      ],
    },
    {
      index: 2,
      role: 'selling_points',
      badge: '02 / 为什么选它',
      title: `${productName} 必看亮点`,
      subtitle: '把钱花在刀刃上的硬核理由',
      bodyLines: (points.length ? points : ['材质与做工经得起细看', '高频使用顺手不闲置', '性价比拉满新手闭眼入'])
        .slice(0, 3)
        .map((p, i) => `0${i + 1}. ${p}`),
    },
    {
      index: 3,
      role: 'scene_proof',
      badge: '03 / 实测与人群',
      title: '谁买最值？真实场景拆解',
      subtitle: `适配人群：${audience}`,
      bodyLines: (shotTexts.length ? shotTexts.slice(0, 3) : ['开箱即用，上手零门槛', '细节实拍，拒绝照骗滤镜'])
        .map((t) => `• ${t}`),
    },
    {
      index: 4,
      role: 'cta',
      badge: '04 / 选购建议',
      title: priceTag ? `参考价 ${priceTag}` : '收藏这篇买前必看',
      subtitle: cleanLine(project?.publishCopy?.cta || '点击商品卡查看实时库存与优惠', 38),
      bodyLines: [
        (project?.publishCopy?.hashtags || []).slice(0, 3).join(' ') || `#${productName} #好物推荐 #真实测评`,
        '点赞收藏不迷路，评论区可问细节',
      ],
    },
  ];

  const cardCount = Math.max(3, Math.min(4, Number(count) || 4));
  return allPlans.slice(0, cardCount);
}

export function buildCarouselCardAss(plan, theme) {
  const { width, height } = CAROUSEL_CARD_DIMENSIONS;
  const fontName = detectCjkFont().name || 'Sans';
  const badgeText = escapeAssText(plan.badge);
  const titleText = escapeAssText(wrapChineseLine(plan.title, 11, 2));
  const subtitleText = escapeAssText(wrapChineseLine(plan.subtitle, 16, 2));
  const bodyLines = (plan.bodyLines || [])
    .slice(0, 3)
    .map((line) => escapeAssText(wrapChineseLine(line, 18, 2)))
    .join('\\N\\N');

  const isLight = theme.id === 'minimal';
  const outlineColor = isLight ? '&H00FFFFFF' : '&H00101018';
  const outlineSize = isLight ? 1 : 3;

  return [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Badge,${fontName},34,${theme.accentAss},&H00FFFFFF,${outlineColor},${theme.pillBackAss},1,0,0,0,100,100,1,0,3,8,0,7,64,64,72,1`,
    `Style: Title,${fontName},66,${theme.titleAss},&H00FFFFFF,${outlineColor},&H60000000,1,0,0,0,100,100,1,0,1,${outlineSize},2,7,64,64,170,1`,
    `Style: Sub,${fontName},40,${theme.accentAss},&H00FFFFFF,${outlineColor},&H60000000,1,0,0,0,100,100,0,0,1,${outlineSize},1,7,64,64,370,1`,
    `Style: Body,${fontName},36,${theme.bodyAss},&H00FFFFFF,${outlineColor},${theme.pillBackAss},0,0,0,0,100,100,0,0,3,12,0,1,64,64,110,1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    `Dialogue: 0,0:00:00.00,0:00:05.00,Badge,,0,0,0,,${badgeText}`,
    `Dialogue: 0,0:00:00.00,0:00:05.00,Title,,0,0,0,,${titleText}`,
    `Dialogue: 0,0:00:00.00,0:00:05.00,Sub,,0,0,0,,${subtitleText}`,
    `Dialogue: 0,0:00:00.00,0:00:05.00,Body,,0,0,0,,${bodyLines}`,
    '',
  ].join('\n');
}

async function resolveCandidateBgPaths(project, mediaStore) {
  const ids = [
    project?.outputThumbnail?.id,
    ...(Array.isArray(project?.productMedia) ? project.productMedia.map((m) => m?.id) : []),
    project?.lockFrame?.id,
    project?.ipAvatar?.avatarMedia?.id,
    project?.ipAvatar?.secondaryPoseMedia?.id,
  ].filter(Boolean);
  const uniqueIds = [...new Set(ids)];
  const paths = [];
  for (const id of uniqueIds) {
    const meta = await mediaStore.getMeta(id);
    if (meta?.filePath && meta.kind === 'image') {
      paths.push(meta.filePath);
    }
  }
  return paths;
}

/**
 * 零云端积分生成 3-4 张 3:4（900x1200）小红书图文轮播卡。
 */
export async function generateCarouselCardsForProject({
  project,
  mediaStore,
  ffmpeg,
  count = 4,
  theme = 'warm',
} = {}) {
  if (!project) {
    throw Object.assign(new Error('项目不存在，无法生成图文轮播卡'), { code: 'NOT_FOUND', status: 404 });
  }
  if (theme !== undefined && !CAROUSEL_THEMES[theme]) {
    throw Object.assign(new Error(`不支持的轮播卡配色主题：${theme}（仅支持 warm / minimal / dark）`), {
      code: 'INVALID_ARGUMENTS',
      status: 400,
    });
  }
  const numericCount = count !== undefined ? Number(count) : 4;
  if (!Number.isInteger(numericCount) || (numericCount !== 3 && numericCount !== 4)) {
    throw Object.assign(new Error('轮播卡张数 count 仅支持整数 3 或 4'), {
      code: 'INVALID_ARGUMENTS',
      status: 400,
    });
  }

  const ffStatus = await ffmpeg.checkAvailable();
  if (!ffStatus.available) {
    throw Object.assign(new Error('本机未检测到 ffmpeg，无法渲染 3:4 图文轮播卡'), { code: 'INVALID_ARGUMENTS', status: 400 });
  }

  const themeCfg = CAROUSEL_THEMES[theme] ?? CAROUSEL_THEMES.warm;
  const plans = buildCarouselCardPlans(project, { count: numericCount });
  const bgPaths = await resolveCandidateBgPaths(project, mediaStore);
  const safeBase = cleanLine(project.productName || project.title || '带货好物', 24).replace(/[\\/:*?"<>|]/g, '_') || '带货好物';

  await mkdir(mediaStore.mediaDirPath(), { recursive: true });

  const cards = [];
  for (let i = 0; i < plans.length; i += 1) {
    const plan = plans[i];
    const bgPath = themeCfg.id === 'minimal'
      ? null
      : (bgPaths.length ? bgPaths[i % bgPaths.length] : null);
    const uid = randomUUID().slice(0, 6);
    await mkdir(mediaStore.mediaDirPath(), { recursive: true });
    const assPath = join(mediaStore.mediaDirPath(), `carousel_${uid}_${plan.index}.ass`);
    const outPath = join(mediaStore.mediaDirPath(), `carousel_${uid}_${plan.index}.jpg`);
    try {
      await writeFile(assPath, buildCarouselCardAss(plan, themeCfg), 'utf8');
      await ffmpeg.renderImageCard({
        backgroundImagePath: bgPath,
        outputPath: outPath,
        assPath,
        width: CAROUSEL_CARD_DIMENSIONS.width,
        height: CAROUSEL_CARD_DIMENSIONS.height,
        bgColor: themeCfg.bgColor,
        darken: themeCfg.id !== 'minimal',
      });
      const saved = await mediaStore.saveFromLocalPath(outPath, {
        filename: `${safeBase}_图文卡0${plan.index}_${plan.role}.jpg`,
        kind: 'image',
        projectId: project.id,
      });
      cards.push({
        index: plan.index,
        role: plan.role,
        badge: plan.badge,
        title: plan.title,
        subtitle: plan.subtitle,
        bodyLines: plan.bodyLines,
        width: CAROUSEL_CARD_DIMENSIONS.width,
        height: CAROUSEL_CARD_DIMENSIONS.height,
        theme: themeCfg.id,
        media: { id: saved.id, url: saved.url },
        createdAt: new Date().toISOString(),
      });
    } finally {
      await unlink(assPath).catch(() => {});
      await unlink(outPath).catch(() => {});
    }
  }

  return {
    theme: themeCfg.id,
    themeLabel: themeCfg.label,
    cards,
    generatedAt: new Date().toISOString(),
  };
}
