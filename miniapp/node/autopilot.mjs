import { randomUUID } from 'node:crypto';
import { CAROUSEL_THEMES } from './carousel-cards.mjs';
import { normalizePlatform } from './compliance.mjs';

const DEFAULT_SCENES = ['talking_head', 'ugc'];
const MAX_CAMPAIGN_SCENES = 4;

function normalizeSellingPoints(input) {
  if (Array.isArray(input)) {
    return input.map((s) => String(s ?? '').trim()).filter(Boolean).slice(0, 6);
  }
  if (typeof input === 'string') {
    return input
      .split(/[\n,，、;；]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 6);
  }
  return [];
}

/**
 * v3.0：一键 Autopilot 营销战役编排器（默认零云端视频积分）。
 *
 * 在单次调用内完成：
 * 1) 按目标场景批量创建带货项目（1–4 个场景）；
 * 2) 可选一键绑定品牌规范（brandAssetId）与数字人 IP 档案（ipAvatarAssetId + 防站桩 A/B-Roll）；
 * 3) 自动合规扫描并在命中违禁词时执行一键合规修复；
 * 4) 产出四平台（抖音/小红书/视频号/TikTok）差异化发布文案包；
 * 5) 可选零积分本地 FFmpeg 渲染小红书 3:4 图文轮播卡。
 */
export async function runAutopilotCampaign({ pipeline, store, input = {} } = {}) {
  const productName = String(input.productName ?? '').trim();
  if (!productName) {
    throw Object.assign(new Error('请提供商品名称 productName 以启动 Autopilot 营销战役'), {
      code: 'INVALID_ARGUMENTS',
      status: 400,
    });
  }

  const sellingPoints = normalizeSellingPoints(input.sellingPoints);
  const targetAudience = String(input.targetAudience ?? '').trim();
  const explicitPlatform = input.targetPlatform !== undefined && String(input.targetPlatform).trim()
    ? normalizePlatform(input.targetPlatform)
    : null;
  const targetPlatform = explicitPlatform || 'douyin';
  const ratio = String(input.ratio || '9:16').trim() || '9:16';

  if (input.productionMode !== undefined && input.productionMode !== '' && input.productionMode !== 'single' && input.productionMode !== 'multi_shot') {
    throw Object.assign(new Error('productionMode 仅支持 single 或 multi_shot'), {
      code: 'INVALID_ARGUMENTS',
      status: 400,
    });
  }
  const productionMode = (input.productionMode === 'single' || input.productionMode === 'multi_shot')
    ? input.productionMode
    : undefined;

  let duration;
  if (input.duration !== undefined && input.duration !== null && input.duration !== '') {
    const d = Number(input.duration);
    if (!Number.isFinite(d) || d <= 0 || d > 60) {
      throw Object.assign(new Error('duration 必须为 1–60 之间的有效数字'), {
        code: 'INVALID_ARGUMENTS',
        status: 400,
      });
    }
    duration = d;
  }

  const autoFixCompliance = input.autoFixCompliance !== false;
  const includePlatformCopy = input.includePlatformCopy !== false;
  const includeCarouselCards = Boolean(input.includeCarouselCards);
  if (input.carouselTheme !== undefined && !CAROUSEL_THEMES[input.carouselTheme]) {
    throw Object.assign(new Error(`不支持的轮播卡配色主题：${input.carouselTheme}（仅支持 warm / minimal / dark）`), {
      code: 'INVALID_ARGUMENTS',
      status: 400,
    });
  }
  const carouselTheme = input.carouselTheme || 'warm';

  const rawCarouselCount = input.carouselCount !== undefined ? Number(input.carouselCount) : 4;
  if (!Number.isInteger(rawCarouselCount) || (rawCarouselCount !== 3 && rawCarouselCount !== 4)) {
    throw Object.assign(new Error('carouselCount 仅支持整数 3 或 4'), {
      code: 'INVALID_ARGUMENTS',
      status: 400,
    });
  }
  const carouselCount = rawCarouselCount;
  const applyAbRoll = input.applyAbRoll !== false;

  const scenes = await pipeline.loadScenes();
  const validSceneIds = new Set(scenes.map((s) => s.id));
  let rawScenes;
  if (input.sceneIds !== undefined) {
    if (!Array.isArray(input.sceneIds) || !input.sceneIds.length) {
      throw Object.assign(new Error('sceneIds 必须为非空场景 ID 数组'), {
        code: 'INVALID_ARGUMENTS',
        status: 400,
      });
    }
    rawScenes = input.sceneIds;
  } else if (input.sceneId !== undefined && String(input.sceneId).trim()) {
    rawScenes = [String(input.sceneId).trim()];
  } else {
    rawScenes = DEFAULT_SCENES;
  }
  const normalizedInputScenes = [...new Set(rawScenes.map((id) => String(id ?? '').trim()).filter(Boolean))];
  const invalidScenes = normalizedInputScenes.filter((id) => !validSceneIds.has(id));
  if (!normalizedInputScenes.length || invalidScenes.length) {
    throw Object.assign(new Error(`存在无效场景 ID：${invalidScenes.join(', ') || '(空)'}`), {
      code: 'INVALID_ARGUMENTS',
      status: 400,
    });
  }
  if (normalizedInputScenes.length > MAX_CAMPAIGN_SCENES) {
    throw Object.assign(new Error(`单个营销战役最多支持 ${MAX_CAMPAIGN_SCENES} 个场景`), {
      code: 'INVALID_ARGUMENTS',
      status: 400,
    });
  }
  const sceneIds = normalizedInputScenes;

  const brandAssetId = String(input.brandAssetId ?? '').trim();
  if (brandAssetId && store?.getAsset) {
    const brandAsset = await store.getAsset(brandAssetId);
    if (!brandAsset || brandAsset.type !== 'brand') {
      throw Object.assign(new Error(`品牌规范资产 ${brandAssetId} 不存在或类型不是 brand`), {
        code: 'INVALID_ARGUMENTS',
        status: 400,
      });
    }
  }

  const ipAvatarAssetId = String(input.ipAvatarAssetId ?? '').trim();
  if (ipAvatarAssetId && store?.getAsset) {
    const modelAsset = await store.getAsset(ipAvatarAssetId);
    if (!modelAsset || modelAsset.type !== 'model') {
      throw Object.assign(new Error(`数字人 IP 资产 ${ipAvatarAssetId} 不存在或类型不是 model`), {
        code: 'INVALID_ARGUMENTS',
        status: 400,
      });
    }
  }

  if (includeCarouselCards && typeof pipeline.ffmpeg?.checkAvailable === 'function') {
    const ffStatus = await pipeline.ffmpeg.checkAvailable();
    if (!ffStatus?.available) {
      throw Object.assign(new Error('本机未检测到 ffmpeg，无法渲染 3:4 图文轮播卡'), {
        code: 'INVALID_ARGUMENTS',
        status: 400,
      });
    }
  }

  const campaignId = `camp_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
  const items = [];
  const createdProjectIds = [];
  let compliancePassedCount = 0;
  let carouselCardCount = 0;

  try {
    for (const sceneId of sceneIds) {
      let project = await pipeline.createProject({
        sceneId,
        productName,
        sellingPoints,
        targetAudience,
        targetPlatform,
        ratio,
        campaignId,
        campaignName: `${productName} 营销战役`,
        ...(productionMode ? { productionMode } : {}),
        ...(duration ? { duration } : {}),
      });
      createdProjectIds.push(project.id);

      if (brandAssetId) {
        const applied = await pipeline.applyAssetToProject(project.id, brandAssetId);
        if (applied?.project) project = applied.project;
        if (explicitPlatform && project.targetPlatform !== explicitPlatform) {
          project = await pipeline.updateScript(project.id, { targetPlatform: explicitPlatform });
        }
      }

      if (ipAvatarAssetId) {
        const bound = await pipeline.bindIpAvatar(project.id, {
          assetId: ipAvatarAssetId,
          applyAbRoll,
        });
        if (bound?.project) project = bound.project;
      }

      let complianceAutoFixed = false;
      if (autoFixCompliance && project.compliance && !project.compliance.passed) {
        project = await pipeline.fixProjectCompliance(project.id);
        complianceAutoFixed = true;
      }
      if (project.compliance?.passed) compliancePassedCount += 1;

      let platformCopy = null;
      if (includePlatformCopy) {
        const copyRes = await pipeline.getPlatformCopyPack(project.id);
        platformCopy = copyRes?.pack ?? null;
      }

      let carouselCards = [];
      if (includeCarouselCards) {
        const cardRes = await pipeline.generateCarouselCards(project.id, {
          count: carouselCount,
          theme: carouselTheme,
        });
        carouselCards = Array.isArray(cardRes?.carouselCards) ? cardRes.carouselCards : [];
        if (cardRes?.project) project = cardRes.project;
        carouselCardCount += carouselCards.length;
      }

      items.push({
        projectId: project.id,
        sceneId: project.sceneId,
        title: project.title,
        productionMode: project.productionMode,
        targetPlatform: project.targetPlatform,
        compliance: project.compliance,
        complianceAutoFixed,
        pacing: project.pacing,
        ipAvatarBound: Boolean(project.ipAvatar?.avatarMedia?.id || project.ipAvatar?.assetId),
        platformCopy,
        carouselCards,
        project,
      });
    }
  } catch (err) {
    for (const pid of createdProjectIds) {
      await pipeline.deleteProject?.(pid).catch(() => {});
    }
    throw err;
  }

  return {
    ok: true,
    campaignId,
    productName,
    targetPlatform,
    sceneIds,
    createdCount: items.length,
    compliancePassedCount,
    carouselCardCount,
    cloudVideoCreditsUsed: 0,
    items,
    summary: `已为「${productName}」零视频积分编排 ${items.length} 个带货项目（合规通过 ${compliancePassedCount}/${items.length}${carouselCardCount ? `，生成 ${carouselCardCount} 张小红书图文卡` : ''}）。`,
  };
}
