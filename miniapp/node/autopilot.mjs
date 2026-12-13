import { randomUUID } from 'node:crypto';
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
  const targetPlatform = normalizePlatform(input.targetPlatform || 'douyin');
  const ratio = String(input.ratio || '9:16').trim() || '9:16';
  const productionMode = input.productionMode === 'multi_shot' ? 'multi_shot' : 'single';
  const duration = Number(input.duration) > 0 ? Number(input.duration) : undefined;
  const autoFixCompliance = input.autoFixCompliance !== false;
  const includePlatformCopy = input.includePlatformCopy !== false;
  const includeCarouselCards = Boolean(input.includeCarouselCards);
  const carouselTheme = ['warm', 'minimal', 'dark'].includes(input.carouselTheme) ? input.carouselTheme : 'warm';
  const carouselCount = Math.min(4, Math.max(3, Number(input.carouselCount) || 4));
  const applyAbRoll = input.applyAbRoll !== false;

  const scenes = await pipeline.loadScenes();
  const validSceneIds = new Set(scenes.map((s) => s.id));
  const rawScenes = Array.isArray(input.sceneIds) && input.sceneIds.length
    ? input.sceneIds
    : (input.sceneId ? [input.sceneId] : DEFAULT_SCENES);
  const sceneIds = [...new Set(rawScenes.map((id) => String(id ?? '').trim()).filter((id) => validSceneIds.has(id)))]
    .slice(0, MAX_CAMPAIGN_SCENES);
  if (!sceneIds.length) {
    throw Object.assign(new Error('sceneIds 未匹配到有效场景，请检查场景 ID'), {
      code: 'INVALID_ARGUMENTS',
      status: 400,
    });
  }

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

  const campaignId = `camp_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
  const items = [];
  let compliancePassedCount = 0;
  let carouselCardCount = 0;

  for (const sceneId of sceneIds) {
    let project = await pipeline.createProject({
      sceneId,
      productName,
      sellingPoints,
      targetAudience,
      targetPlatform,
      ratio,
      productionMode,
      ...(duration ? { duration } : {}),
    });

    if (brandAssetId) {
      const applied = await pipeline.applyAssetToProject(project.id, brandAssetId);
      if (applied?.project) project = applied.project;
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
