import { readFileSync } from 'node:fs';
import { checkComplianceText, loadComplianceRules, normalizeComplianceConfig, normalizePlatform } from './compliance.mjs';

const PACKAGE_VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    return String(pkg?.version || '3.3.0');
  } catch {
    return '3.3.0';
  }
})();
import { sendWebhookNotification } from './webhook.mjs';

export const MCP_PATH = '/mcp/commerce';
const PROTOCOL_VERSION = '2025-03-26';

function matchesSchemaType(value, expectedType) {
  if (!expectedType) return true;
  if (expectedType === 'string') return typeof value === 'string';
  if (expectedType === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (expectedType === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (expectedType === 'boolean') return typeof value === 'boolean';
  if (expectedType === 'array') return Array.isArray(value);
  if (expectedType === 'object') return typeof value === 'object' && value !== null && !Array.isArray(value);
  return true;
}

export function checkArgs(schema, args) {
  const problems = [];
  if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {
    return ['参数必须为 JSON 对象'];
  }
  const properties = schema?.properties ?? {};
  const required = Array.isArray(schema?.required) ? schema.required : [];
  for (const key of required) {
    const value = args?.[key];
    if (value === undefined || value === null || value === '') {
      problems.push(`缺少必填参数 ${key}`);
    }
  }
  if (schema?.additionalProperties === false) {
    for (const key of Object.keys(args ?? {})) {
      if (!(key in properties)) problems.push(`不支持的参数 ${key}`);
    }
  }
  for (const [key, spec] of Object.entries(properties)) {
    const value = args?.[key];
    if (value === undefined) continue;
    if (spec?.type && !matchesSchemaType(value, spec.type)) {
      problems.push(`${key} 类型应为 ${spec.type}`);
      continue;
    }
    if (spec?.type === 'array' && spec?.items?.type && Array.isArray(value)) {
      const badIdx = value.findIndex((item) => !matchesSchemaType(item, spec.items.type));
      if (badIdx >= 0) {
        problems.push(`${key}[${badIdx}] 类型应为 ${spec.items.type}`);
        continue;
      }
    }
    if (Array.isArray(spec?.enum) && !spec.enum.includes(value)) {
      problems.push(`${key} 只能取 ${spec.enum.join(' / ')}，当前为 ${String(value)}`);
    }
  }
  return problems;
}

export const MCP_TOOLS = [
  {
    name: 'commerce_list_scenes',
    description: '列出带货快拍支持的所有 8 大带货场景配方与爆款参考模板。只读操作，不会修改任何项目。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'commerce_list_projects',
    description: '列出当前工作台里的所有带货项目与最近任务状态。只读操作。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'commerce_get_project',
    description: '读取指定带货项目的完整信息，包含商品卖点、3版黄金3秒开头、分镜大白话描述与台词、违禁词检测结果、生成进度与成片路径。只读操作。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
      },
      required: ['projectId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'commerce_create_project',
    description: '在带货快拍工作台里新建一个带货项目，可指定场景 ID、模板 ID、专属玩法、成片结构模式（单镜/多镜）、商品名、卖点与目标人群，并自动生成初始大白话脚本。',
    inputSchema: {
      type: 'object',
      properties: {
        sceneId: {
          type: 'string',
          enum: ['drama', 'template', 'apparel', 'store_visit', 'talking_head', 'ugc', 'snacks_daily', 'beauty'],
          description: '带货场景 ID',
        },
        presetId: { type: 'string', description: '可选爆款参考模板 ID' },
        mode: { type: 'string', enum: ['product', 'remix'], description: 'product=从商品开始，remix=爆款复刻' },
        workflowOptionId: { type: 'string', description: '可选：该场景下的专属玩法 ID' },
        productionMode: { type: 'string', enum: ['single', 'multi_shot'], description: '可选：single=极速单镜，multi_shot=完整多镜' },
        productName: { type: 'string', description: '商品名称' },
        sellingPoints: { type: 'array', items: { type: 'string' }, description: '核心卖点数组' },
        targetAudience: { type: 'string', description: '目标人群' },
        duration: { type: 'number', description: '目标时长（秒），如 6 或 10' },
        targetPlatform: {
          type: 'string',
          enum: ['douyin', 'xiaohongshu', 'channels', 'all'],
          description: '可选：目标发布平台（用于分平台合规扫描），默认 douyin',
        },
        postProduction: {
          type: 'object',
          description: '可选：商业后期包装配置（subtitlesEnabled/subtitleStyle/badgeEnabled/badgeText/priceTag/transition/bgmDucking/coverCardEnabled/coverTitle）',
        },
        useViralDna: {
          type: 'boolean',
          description: '可选：是否自动注入账号自学习的高转化爆款基因配方（v3.2）',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'commerce_analyze_product',
    description: '对项目里已上传的商品图做视觉解读，产出 Product DNA（品类、锁品外观锚点、痛点场景、抓人特写、卖点、人群、推荐场景），并生成 4 张可直接开拍的差异化创意企划卡。会调用内置商品识图模型，仅在用户明确要求解读商品时调用。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID（需已上传至少 1 张商品图）' },
      },
      required: ['projectId'],
      additionalProperties: false,
    },
  },
  {
    name: 'commerce_apply_pitch',
    description: '一键套用商品解读产出的创意企划卡（或切换场景玩法/单多镜模式），自动重建差异化分镜、重算口播节奏与合规状态，不消耗视频额度。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        pitchId: { type: 'string', description: '可选：创意企划卡 ID（来自 commerce_analyze_product）' },
        sceneId: {
          type: 'string',
          enum: ['drama', 'template', 'apparel', 'store_visit', 'talking_head', 'ugc', 'snacks_daily', 'beauty'],
          description: '可选：覆盖目标场景 ID',
        },
        workflowOptionId: { type: 'string', description: '可选：覆盖场景专属玩法 ID' },
        productionMode: { type: 'string', enum: ['single', 'multi_shot'], description: '可选：覆盖单镜/多镜模式' },
      },
      required: ['projectId'],
      additionalProperties: false,
    },
  },
  {
    name: 'commerce_update_script',
    description: '修改带货项目的黄金3秒开头、分镜文案/运镜或发布文案：shots 按分镜 id 增量更新（只更新传入字段）；删除分镜用 deletedShotIds；新增/删除分镜也可用 commerce_manage_workbench 的 add_shot/remove_shot，重排/裁剪用 commerce_edit_shots。修改后自动重算口播节奏与违禁词合规结果并实时同步到工作台页面。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '要修改的项目 ID' },
        hooks: { type: 'array', items: { type: 'string' }, description: '3 条黄金 3 秒开头文案' },
        selectedHookIndex: { type: 'number', description: '选中的开头索引（0-2）' },
        shots: {
          type: 'array',
          description: '增量编辑分镜列表：每条应带 id（来自 commerce_get_project）定位已有分镜；只更新 role/seconds/visualCn/cameraHint/voiceover/onScreenText 六个字段，未传字段保留原值；未知 id 忽略，不会新增/删除/重排分镜；缺 id 时按位置对应现有分镜（不推荐，建议始终传 id）。',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: '已有分镜 ID（如 shot_1），建议始终传入' },
              role: { type: 'string', description: '镜头角色' },
              seconds: { type: 'number', description: '该镜秒数' },
              visualCn: { type: 'string', description: '画面描述' },
              cameraHint: { type: 'string', description: '运镜方式' },
              voiceover: { type: 'string', description: '口播台词' },
              onScreenText: { type: 'string', description: '屏幕花字' },
            },
          },
        },
        deletedShotIds: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：要删除的分镜 ID 列表（至少保留 1 个分镜）；按 id 删除后自动重排 order 并重算总时长',
        },
        publishCopy: {
          type: 'object',
          description: '发布文案对象 { title, hashtags, cta }',
        },
        targetPlatform: {
          type: 'string',
          enum: ['douyin', 'xiaohongshu', 'channels', 'all'],
          description: '可选：切换目标发布平台并重新按平台规则扫描合规',
        },
        postProduction: {
          type: 'object',
          description: '可选：商业后期包装配置（字幕开关/样式、卖点角标、价格签、转场、BGM人声闪避、爆款大字封面）',
        },
      },
      required: ['projectId'],
      additionalProperties: false,
    },
  },
  {
    name: 'commerce_check_compliance',
    description: '扫描指定文案或指定项目的口播/标题中的广告法极限词、医疗功效红线、虚假承诺与站外导流敏感词，并返回安全替换建议。只读操作。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '可选：扫描指定项目全部文案' },
        text: { type: 'string', description: '可选：直接扫描一段文案文本' },
        platform: {
          type: 'string',
          enum: ['douyin', 'xiaohongshu', 'channels', 'all'],
          description: '可选：指定目标平台规则（douyin/xiaohongshu/channels/all），默认沿用项目平台或全平台',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'commerce_start_generation',
    description: '发起带货锁品首/尾帧生图（lock_frame）或视频成片生成（video）。警告：此操作会真实调用内置生图/生视频模型并消耗用户 MiniMax 额度，视频任务可能需要数分钟；请务必在用户明确确认后再调用。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        target: { type: 'string', enum: ['lock_frame', 'video'], description: 'lock_frame=生成锁品首/尾帧图，video=生成完整视频' },
        slot: {
          type: 'string',
          enum: ['first', 'last'],
          description: '仅 target=lock_frame 时有效：first=锁品首帧（默认），last=尾帧对比图',
        },
        tier: {
          type: 'string',
          enum: ['token_plan', 'fast_h3_max', 'flagship_h3', 'real_cut'],
          description: '仅 target=video 时有效：出片档位',
        },
        productionMode: {
          type: 'string',
          enum: ['single', 'multi_shot'],
          description: '仅 target=video 时有效：single=极速单镜，multi_shot=完整多镜',
        },
      },
      required: ['projectId', 'target'],
      additionalProperties: false,
    },
  },
  {
    name: 'commerce_regenerate_shot',
    description: '多镜模式下只重抽指定分镜：保留其它分镜已生成的素材，重新提交该镜并异步返回 jobId；该镜完成后会自动重新拼接成片。警告：此操作会真实调用 MiniMax 视频模型并消耗用户额度，必须获得用户明确确认后才能调用。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        shotId: { type: 'string', description: '要重抽的分镜 ID，如 shot_2' },
        tier: {
          type: 'string',
          enum: ['token_plan', 'fast_h3_max', 'flagship_h3'],
          description: '可选：重抽使用的出片档位，默认沿用项目当前档位（不支持 real_cut）',
        },
      },
      required: ['projectId', 'shotId'],
      additionalProperties: false,
    },
  },
  {
    name: 'commerce_edit_shots',
    description: '轻量剪辑项目分镜：支持按 shotIds 重排分镜顺序，以及按 trims 设置单镜入点/出点裁剪（trimStart/trimEnd，单位秒）；不消耗视频生成额度。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        shotIds: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：重排后的完整分镜 ID 顺序列表',
        },
        trims: {
          type: 'array',
          items: { type: 'object' },
          description: '可选：单镜裁剪数组，每项为 { shotId, trimStart, trimEnd }',
        },
        autoReassemble: {
          type: 'boolean',
          description: '可选：保存排序或裁剪后，若全部分镜素材均已就绪则自动触发重新拼接成片',
        },
      },
      required: ['projectId'],
      additionalProperties: false,
    },
  },
  {
    name: 'commerce_generate_ab_variants',
    description: '复用已生成的视频或全部分镜素材，批量替换不同黄金 3 秒 Hook 开头（含独立配音、动态字幕与爆款封面），一键生成最多 3 版 A/B 测款成片。本地 FFmpeg 合成，不消耗视频生成额度（仅可能调用 TTS 配音）。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID（需已有成片或全部多镜素材）' },
        hookIndices: {
          type: 'array',
          items: { type: 'number' },
          description: '可选：要生成的开头索引数组（如 [0, 1, 2]），默认生成前 3 条开头',
        },
      },
      required: ['projectId'],
      additionalProperties: false,
    },
  },
  {
    name: 'commerce_list_assets',
    description: '列出已保存的可复用商品/人设模特/品牌视觉资产库，支持按 type 过滤。只读操作。',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['product', 'model', 'brand'], description: '可选：按资产类型过滤' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'commerce_save_asset',
    description: '将指定项目或自定义参数沉淀为可复用资产（商品资产 product / 出镜人设 model / 品牌规范 brand），方便后续项目一键套用。',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['product', 'model', 'brand'], description: '资产类型' },
        name: { type: 'string', description: '资产名称' },
        projectId: { type: 'string', description: '可选：从指定项目提取字段保存' },
        productName: { type: 'string', description: '可选（product）：商品名称' },
        sellingPoints: { type: 'array', items: { type: 'string' }, description: '可选（product）：卖点列表' },
        targetAudience: { type: 'string', description: '可选（product）：目标人群' },
        voiceId: { type: 'string', description: '可选（model）：音色 ID' },
        voiceEmotion: { type: 'string', description: '可选（model）：配音情绪' },
        style: { type: 'string', description: '可选（model）：风格标签' },
        appearanceNotes: { type: 'string', description: '可选（model）：出镜人设外貌、穿搭与气质描述' },
        targetPlatform: { type: 'string', enum: ['douyin', 'xiaohongshu', 'channels', 'all'], description: '可选（brand）：默认发布平台' },
        postProduction: { type: 'object', description: '可选（brand）：品牌后期包装模板' },
      },
      required: ['type'],
      additionalProperties: false,
    },
  },
  {
    name: 'commerce_apply_asset',
    description: '将资产库中的商品/人设/品牌资产一键套用到指定项目，并自动重算合规与节奏。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '目标项目 ID' },
        assetId: { type: 'string', description: '资产 ID' },
      },
      required: ['projectId', 'assetId'],
      additionalProperties: false,
    },
  },
  {
    name: 'commerce_rerender_post',
    description: '免重跑云端视频，基于已有成片或分镜秒级重渲染后期（动态字幕、角标、封面卡、配音音色、语速与响度归一化）。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        projectId: { type: 'string' },
        postProduction: { type: 'object' },
        voiceId: { type: 'string' },
        voiceEmotion: { type: 'string' },
        includeBgm: { type: 'boolean' },
      },
      required: ['projectId'],
    },
  },
  {
    name: 'commerce_transcode_ratio',
    description: '一键将项目成片转码为多平台画幅（9:16 竖屏 / 1:1 电商主图 / 16:9 横屏），支持高斯模糊背景填充或居中裁切。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        projectId: { type: 'string' },
        ratio: { type: 'string', enum: ['9:16', '1:1', '16:9'] },
        fitMode: { type: 'string', enum: ['blur_pad', 'crop'] },
      },
      required: ['projectId', 'ratio'],
    },
  },
  {
    name: 'commerce_export_bundle',
    description: '打包并获取项目一键投放交付包（ZIP）的文件清单与下载地址（含主成片、A/B 变体、多画幅、封面卡、SRT 字幕与发布文案）。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        projectId: { type: 'string' },
      },
      required: ['projectId'],
    },
  },
  {
    name: 'commerce_create_batch',
    description: '创建批量矩阵生产任务：支持“单商品多场景裂变”（single_product_multi_scene）或“多 SKU 套模板量产”（multi_sku_template），内置并发限流与配额预估。警告：autoGenerate 默认为 true，会为批次内每个子项目发起视频成片生成并消耗用户的 MiniMax 视频额度；请务必在用户明确确认后再调用，若只需先创建子项目可传 autoGenerate:false。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mode: { type: 'string', enum: ['single_product_multi_scene', 'multi_sku_template'] },
        title: { type: 'string' },
        sourceProjectId: { type: 'string' },
        sceneIds: { type: 'array', items: { type: 'string' } },
        sceneId: { type: 'string' },
        presetId: { type: 'string' },
        skus: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              productName: { type: 'string' },
              sellingPoints: { type: 'string' },
              targetAudience: { type: 'string' },
            },
          },
        },
        productName: { type: 'string' },
        sellingPoints: { type: 'string' },
        targetAudience: { type: 'string' },
        ratio: { type: 'string' },
        targetPlatform: { type: 'string' },
        tier: { type: 'string' },
        productionMode: { type: 'string' },
        ipAvatarAssetId: { type: 'string', description: '可选：整批自动绑定的数字人 IP（model）资产 ID' },
        brandAssetId: { type: 'string', description: '可选：整批自动绑定的品牌视觉规范（brand）资产 ID' },
        concurrency: { type: 'number' },
        autoGenerate: { type: 'boolean', description: '可选：创建后是否自动发起视频生成（默认 true，会消耗 MiniMax 视频额度；传 false 仅创建子项目不生成）' },
      },
      required: ['mode'],
    },
  },
  {
    name: 'commerce_get_batch',
    description: '查询批量矩阵生产任务的进度、各子项目状态与预估配额；不传 batchId 时返回全部批次列表。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        batchId: { type: 'string' },
      },
    },
  },
  {
    name: 'commerce_attach_shot_clip',
    description: '为多镜项目的指定分镜挂载本地实拍视频片段（clipSource="real"），支持 AI 与实拍镜头混合编排；后续触发多镜生成时会自动跳过该镜的云端 AI 生成。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        shotId: { type: 'string', description: '分镜 ID（如 shot_1）' },
        mediaId: { type: 'string', description: '已上传的实拍视频媒体 ID（m_...）' },
      },
      required: ['projectId', 'shotId', 'mediaId'],
    },
  },
  {
    name: 'commerce_create_ip_avatar',
    description:
      '基于用户上传的 1-4 张真人照片调用 H3 Image 生成「形神兼备、更有网感」的数字人 IP 定妆照，并自动保存为可复用的数字人 IP 档案（model 资产），支持绑定本人原声样本与人设口吻。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: { type: 'string', description: '数字人 IP 名称（如：老陈选品主理人）' },
        sourceMediaIds: {
          type: 'array',
          items: { type: 'string' },
          description: '已上传的本人照片 mediaId 数组（1-4 张）',
        },
        styleId: {
          type: 'string',
          enum: ['studio_founder', 'cozy_lifestyle', 'pro_educator', 'outdoor_vlog'],
          description: '网感风格：studio_founder 质感主理人棚拍 / cozy_lifestyle 自然居家 / pro_educator 轻职场干货 / outdoor_vlog 户外随拍',
        },
        personaNotes: { type: 'string', description: '人设气质与口播风格（如：接地气选品主理人、犀利成分党）' },
        appearanceNotes: { type: 'string', description: '需保留的个人特征补充（如：戴黑框眼镜、齐肩短发）' },
        voiceId: { type: 'string', description: '默认配音音色 ID' },
        voiceEmotion: { type: 'string', description: '默认口播情绪' },
        voiceSampleMediaId: { type: 'string', description: '可选：10-30 秒本人原声样本 mediaId（供 H3 旗舰声线参考）' },
        pose: { type: 'string', enum: ['talking_head', 'holding_product', 'side_interact'], description: '单图定妆机位（默认 talking_head）' },
        generatePosePack: { type: 'boolean', description: '是否一键生成 3 机位定妆包（正面口播 + 手持展示 + 微侧互动），供多镜防站桩调度' },
        catchphrases: { type: 'array', items: { type: 'string' }, description: '数字人 IP 专属口头禅（最多 6 条）' },
        count: { type: 'number', description: '生成候选图张数（1-3，默认 2；generatePosePack=true 时固定生成 3 机位）' },
        ratio: { type: 'string', description: '画幅，默认 9:16' },
        saveAsAsset: { type: 'boolean', description: '是否自动存为可复用数字人 IP 档案（默认 true）' },
      },
      required: ['sourceMediaIds'],
    },
  },
  {
    name: 'commerce_bind_ip_avatar',
    description:
      '为指定带货项目一键绑定已创建的数字人 IP 档案（assetId），在 H3 旗舰出片时自动通过 @图片1 锁定数字人形象、@音频1 参考声线并开启原生有声口播；可选 applyAbRoll 自动编排防站桩多镜结构。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        assetId: { type: 'string', description: '数字人 IP 档案资产 ID（model 类型）' },
        applyAbRoll: { type: 'boolean', description: '是否自动为分镜注入 IP 近景口播 + 商品同框防站桩提示' },
      },
      required: ['projectId', 'assetId'],
    },
  },
  {
    name: 'commerce_export_batch_bundle',
    description: '打包导出整批矩阵任务的总 ZIP 交付包（按 SKU 子目录包含全部成片、封面、SRT 字幕、发布文案与汇总清单）。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        batchId: { type: 'string', description: '批量矩阵任务 ID' },
      },
      required: ['batchId'],
    },
  },
  {
    name: 'commerce_set_cover_frame',
    description: '指定视频秒数抽取自定义封面帧并重渲染项目封面卡（支持自定义封面大字标题）。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        timestampSec: { type: 'number', description: '抽帧时间点（秒，>= 0）' },
        coverTitle: { type: 'string', description: '可选：封面大字标题' },
        coverCardEnabled: { type: 'boolean', description: '可选：是否叠加封面大字卡片' },
      },
      required: ['projectId', 'timestampSec'],
    },
  },
  {
    name: 'commerce_localize_project',
    description: '一键将已成片带货项目本地化为多语种跨境成片（支持 en/ja/ko/es/th），复用原视频底片零视频积分重配外语 TTS 与字幕。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        targetLang: {
          type: 'string',
          enum: ['en', 'ja', 'ko', 'es', 'th'],
          description: '目标语种代码：en（英语）、ja（日语）、ko（韩语）、es（西语）、th（泰语）',
        },
        voiceId: { type: 'string', description: '可选：覆盖默认外语音色 ID' },
        voiceEmotion: { type: 'string', description: '可选：覆盖默认外语音色情绪' },
      },
      required: ['projectId', 'targetLang'],
    },
  },
  {
    name: 'commerce_update_ip_avatar',
    description:
      '更新已保存的数字人 IP 档案（model 资产）：支持修改 IP 名称、人设口吻、外貌补充、专属口头禅、风格与默认配音音色，立即生效于后续所有绑定与批量矩阵任务。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        assetId: { type: 'string', description: '数字人 IP 资产 ID（asset_model_...）' },
        name: { type: 'string', description: '新 IP 名称' },
        styleId: {
          type: 'string',
          enum: ['studio_founder', 'cozy_lifestyle', 'pro_educator', 'outdoor_vlog'],
        },
        personaNotes: { type: 'string', description: '人设气质与口播风格' },
        appearanceNotes: { type: 'string', description: '个人外貌特征补充' },
        catchphrases: {
          type: 'array',
          items: { type: 'string' },
          description: '专属口头禅列表（最多 6 条）',
        },
        voiceId: { type: 'string', description: '默认配音音色 ID' },
        voiceEmotion: { type: 'string', description: '默认口播情绪' },
      },
      required: ['assetId'],
    },
  },
  {
    name: 'commerce_generate_carousel_cards',
    description:
      '零云端积分将带货项目一键渲染为 3-4 张 3:4（900x1200）小红书种草图文轮播卡（封面痛点/卖点拆解/实测人群/行动转化），并自动沉淀到项目与交付包 ZIP 中。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        count: { type: 'integer', enum: [3, 4], description: '卡片张数（3-4，默认 4）' },
        theme: { type: 'string', enum: ['warm', 'minimal', 'dark'], description: '卡片配色主题：warm 暖橙种草 / minimal 极简白卡 / dark 暗夜高级' },
      },
      required: ['projectId'],
    },
  },
  {
    name: 'commerce_autopilot_campaign',
    description:
      '一键 Autopilot 营销战役编排（默认零云端视频积分）：单次调用批量创建 1-4 个带货场景项目，自动绑定可选品牌规范与数字人 IP、执行合规自检与自动修复、输出四平台差异化发布文案包，并可选渲染 3:4 小红书图文轮播卡。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        productName: { type: 'string', description: '商品名称（必填）' },
        sellingPoints: { type: 'array', items: { type: 'string' }, description: '核心卖点列表' },
        targetAudience: { type: 'string', description: '目标人群' },
        sceneIds: {
          type: 'array',
          items: { type: 'string' },
          description: '目标带货场景 ID 数组（最多 4 个，默认 ["talking_head", "ugc"]）',
        },
        targetPlatform: {
          type: 'string',
          enum: ['douyin', 'xiaohongshu', 'channels', 'all'],
          description: '目标主发平台，默认 douyin',
        },
        ratio: { type: 'string', description: '画幅比例，默认 9:16' },
        duration: { type: 'number', description: '可选：单镜目标时长（秒）' },
        productionMode: { type: 'string', enum: ['single', 'multi_shot'], description: '单镜或完整多镜模式' },
        ipAvatarAssetId: { type: 'string', description: '可选：绑定的数字人 IP（model）资产 ID' },
        brandAssetId: { type: 'string', description: '可选：套用的品牌规范（brand）资产 ID' },
        applyAbRoll: { type: 'boolean', description: '绑定数字人 IP 时是否注入防站桩 A/B-Roll 提示（默认 true）' },
        autoFixCompliance: { type: 'boolean', description: '命中违禁词时是否自动合规修复（默认 true）' },
        includePlatformCopy: { type: 'boolean', description: '是否输出四平台差异化发布文案包（默认 true）' },
        includeCarouselCards: { type: 'boolean', description: '是否零积分渲染小红书 3:4 图文轮播卡（默认 false）' },
        carouselTheme: { type: 'string', enum: ['warm', 'minimal', 'dark'], description: '图文轮播卡主题' },
        carouselCount: { type: 'number', description: '图文轮播卡张数（3-4，默认 4）' },
      },
      required: ['productName'],
    },
  },
  {
    name: 'commerce_manage_workbench',
    description: 'v3.1 工作台管理：支持克隆任意项目(clone)、批量删除旧草稿(bulk_delete)、增删分镜(add_shot/remove_shot)、设置项目级自定义违禁词白/黑名单(update_compliance_lists，只更新传入的一侧)以及导入导出资产与模板 JSON(export_assets/import_assets)。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['clone', 'bulk_delete', 'add_shot', 'remove_shot', 'update_compliance_lists', 'export_assets', 'import_assets'],
          description: '管理动作类型',
        },
        projectId: { type: 'string', description: '目标项目 ID（clone/add_shot/remove_shot/update_compliance_lists 时必填）' },
        projectIds: { type: 'array', items: { type: 'string' }, description: '批量删除时的项目 ID 数组' },
        title: { type: 'string', description: '克隆后的新项目标题（可选）' },
        shotId: { type: 'string', description: 'remove_shot 时必填的分镜 ID' },
        shot: { type: 'object', description: 'add_shot 时的分镜配置（role/seconds/visualCn/voiceover/onScreenText）' },
        allowlist: { type: 'array', items: { type: 'string' }, description: '项目级自定义合规白名单（不传则保留项目当前白名单）' },
        blocklist: { type: 'array', items: { type: 'string' }, description: '项目级自定义合规黑名单（不传则保留项目当前黑名单）' },
        bundle: { type: 'object', description: 'import_assets 时的资产/模板 JSON 包' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'commerce_get_viral_dna_and_roi',
    description: 'v3.2 获取账号自学习爆款基因（高转化场景/Hook/字幕/时长推荐配方）与全库额度账本及单条素材 ROI 成本核算。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '可选：指定项目 ID 以返回该项目的独立成本与 ROI 建议' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'commerce_schedule_and_notify',
    description: 'v3.3 后台定时排队与 Webhook 通知（飞书/企微/钉钉）：创建定时任务(create)、查看队列(list)、取消任务(cancel)、立即触发到期任务(tick)或测试 Webhook 通知(test_webhook)。警告：type 为 video / batch 的定时任务（以及 tick 触发它们执行时）会调用视频生成并消耗用户的 MiniMax 视频额度，请务必在用户明确确认后再创建或 tick 执行。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'list', 'cancel', 'tick', 'test_webhook'], description: '调度/通知操作' },
        scheduleId: { type: 'string', description: 'cancel 时必填的定时任务 ID' },
        type: { type: 'string', enum: ['autopilot', 'batch', 'video'], description: 'create 时的任务类型（video 与 batch 执行时会消耗视频生成额度）' },
        title: { type: 'string', description: '任务名称' },
        runAt: { type: 'string', description: '计划执行时间（ISO 时间戳，默认立即到期）' },
        maxRetries: { type: 'number', description: '失败最大指数退避重试次数（0-5）' },
        payload: { type: 'object', description: '任务载荷（如 productName / sceneIds）' },
        webhook: { type: 'object', description: 'Webhook 配置：{ url, channel: feishu|wecom|dingtalk|generic, dryRun }' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'commerce_update_project_metrics',
    description: '录入或更新指定带货项目的投放复盘指标（曝光量、3秒留存、CTR、成交订单、GMV、胜出变体与备注），自动重算综合得分与 ROI 建议；未传字段保留项目旧值。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        impressions: { type: 'number', description: '曝光量' },
        retention3s: { type: 'number', description: '3 秒留存率（%）' },
        ctr: { type: 'number', description: '点击率 CTR（%）' },
        orders: { type: 'number', description: '成交订单数' },
        gmv: { type: 'number', description: '成交金额 GMV（元）' },
        winningVariantTag: { type: 'string', description: '可选：胜出 A/B Hook 变体标签（如 A/B/C；传空字符串可清除）' },
        notes: { type: 'string', description: '可选：投放复盘备注（最多 400 字）' },
      },
      required: ['projectId'],
      additionalProperties: false,
    },
  },
  {
    name: 'commerce_create_drama_project',
    description: 'v3.4 一键创建小白友好 30s 短剧带货项目（自动配置 2 人默认卡司、8s+12s+10s 三幕 H3 分段节奏、冲突不露货→道具反转→挂车转化对白脚本），创建后可用 commerce_manage_cast 生成角色定妆与主场景锚点。',
    inputSchema: {
      type: 'object',
      properties: {
        templateId: {
          type: 'string',
          enum: ['bestie_twist', 'workplace_slap', 'inlaw_comeback', 'blind_date_flip', 'mom_rescue'],
          description: '短剧带货爆款套路 ID（默认 bestie_twist 闺蜜反差打脸）',
        },
        productName: { type: 'string', description: '主推商品名称' },
        sellingPoint: { type: 'string', description: '核心卖点一句话' },
        priceHook: { type: 'string', description: '尾段挂车价格/福利钩子' },
        seriesTitle: { type: 'string', description: '短剧剧名（用于安全区角标）' },
        episodeNumber: { type: 'number', description: '当前集数（默认 1）' },
        totalEpisodes: { type: 'number', description: '总集数（默认 1）' },
      },
      required: ['productName'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'commerce_manage_cast',
    description: 'v3.4 管理短剧多角色卡司与视觉锚点：查看模板与音色列表(list_templates)、更新角色音色/台词/穿搭(update)、一键生成或单角重绘定妆照与主场景空镜(generate_anchors，支持“换张脸”)。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list_templates', 'update', 'generate_anchors'], description: '操作类型' },
        projectId: { type: 'string', description: 'update / generate_anchors 时必填的项目 ID' },
        target: { type: 'string', enum: ['all', 'cast', 'scene'], description: 'generate_anchors 时的锚点生成范围' },
        castId: { type: 'string', description: '可选：单角重绘时的角色 ID（如 cast_lead / cast_rival）' },
        cast: { type: 'array', items: { type: 'object' }, description: 'update 时更新的角色列表' },
        segments: { type: 'array', items: { type: 'object' }, description: 'update 时更新的分段对白或策略' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'commerce_regenerate_drama_segment',
    description: 'v3.4 短剧分段拍摄、单段重拍与开头裂变：拍摄/重拍指定分段(generate_segment，自动执行上段清晰尾帧抽取与 H3 FL2VA/多参考一致路由)、或锁定中后段一键裂变 3 个开头测爆款(remix_hooks)。警告：generate_segment 会调用 MiniMax H3 视频生成并消耗视频额度，请在用户确认后执行。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['generate_segment', 'remix_hooks'], description: '操作类型' },
        projectId: { type: 'string', description: '短剧项目 ID' },
        segmentIndex: { type: 'number', description: 'generate_segment 时必填的分段序号（0/1/2）' },
        hooks: { type: 'array', items: { type: 'object' }, description: 'remix_hooks 时可选的自定义 3 个开头钩子' },
      },
      required: ['action', 'projectId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
];
function jsonRpcResult(res, id, result) {
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ jsonrpc: '2.0', id: id ?? null, result }));
}

function jsonRpcError(res, id, code, message) {
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ jsonrpc: '2.0', id: id ?? null, error: { code, message } }));
}

function toolSuccess(data) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
}

function toolFailure(message) {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
  };
}

export async function handleMcpRequest(req, res, body, { context, store, pipeline, batchManager, scheduler }) {
  if (req.method === 'DELETE') {
    res.writeHead(204);
    return res.end();
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ error: 'method_not_allowed' }));
  }

  const { id, method, params } = body ?? {};

  if (method === 'initialize') {
    return jsonRpcResult(res, id, {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name: 'commerce-video-studio', version: PACKAGE_VERSION },
    });
  }

  if (typeof method === 'string' && method.startsWith('notifications/') && id === undefined) {
    res.writeHead(202, { 'cache-control': 'no-store' });
    return res.end();
  }

  if (method === 'notifications/initialized' || method === 'ping') {
    return jsonRpcResult(res, id, {});
  }

  if (method === 'tools/list') {
    return jsonRpcResult(res, id, { tools: MCP_TOOLS });
  }

  if (method === 'tools/call') {
    const toolName = params?.name;
    const args = params?.arguments ?? {};
    const spec = MCP_TOOLS.find((t) => t.name === toolName);
    if (!spec) {
      return jsonRpcError(res, id, -32601, `未知工具：${String(toolName)}`);
    }
    const problems = checkArgs(spec.inputSchema, args);
    if (problems.length) {
      return jsonRpcResult(res, id, toolFailure(problems.join('；')));
    }

    try {
      if (toolName === 'commerce_list_scenes') {
        const [scenes, presets, custom] = await Promise.all([
          pipeline.loadScenes(),
          pipeline.loadPresets(),
          store.listCustomTemplates(),
        ]);
        return jsonRpcResult(res, id, toolSuccess({
          scenes: scenes.map((s) => ({ id: s.id, name: s.name, tagline: s.tagline, defaultDuration: s.defaultDuration })),
          presets: [...custom, ...presets].map((p) => ({ id: p.id, title: p.title, sceneId: p.sceneId, category: p.category })),
        }));
      }

      if (toolName === 'commerce_list_projects') {
        const [projects, jobs] = await Promise.all([store.listProjects(), store.listJobs()]);
        return jsonRpcResult(res, id, toolSuccess({
          projects: projects.map((p) => ({
            id: p.id,
            title: p.title,
            sceneId: p.sceneId,
            productName: p.productName,
            latestJob: jobs.find((j) => j.id === p.latestJobId) ?? null,
            outputVideo: p.outputVideo,
            updatedAt: p.updatedAt,
          })),
        }));
      }

      if (toolName === 'commerce_get_project') {
        const project = await store.getProject(args.projectId);
        if (!project) return jsonRpcResult(res, id, toolFailure(`项目 ${args.projectId} 不存在`));
        const job = project.latestJobId ? await store.getJob(project.latestJobId) : null;
        return jsonRpcResult(res, id, toolSuccess({ project, latestJob: job }));
      }

      if (toolName === 'commerce_create_project') {
        const project = args?.useViralDna
          ? await pipeline.createProjectWithViralDna(args)
          : await pipeline.createProject(args);
        return jsonRpcResult(res, id, toolSuccess({ project }));
      }

      if (toolName === 'commerce_analyze_product') {
        const result = await pipeline.analyzeProduct(args.projectId);
        return jsonRpcResult(res, id, toolSuccess({
          project: result.project,
          productDna: result.productDna,
          creativePitches: result.creativePitches,
          suggestedSceneId: result.suggestedSceneId,
          visionDescription: result.visionDescription,
          note: '已生成 4 张创意企划卡，可用 commerce_apply_pitch 一键套用，或用 commerce_update_script 微调。',
        }));
      }

      if (toolName === 'commerce_apply_pitch') {
        const project = await pipeline.applyCreativePitch(args.projectId, {
          pitchId: args.pitchId,
          sceneId: args.sceneId,
          workflowOptionId: args.workflowOptionId,
          productionMode: args.productionMode,
        });
        return jsonRpcResult(res, id, toolSuccess({ project }));
      }

      if (toolName === 'commerce_update_script') {
        const patch = {};
        if (args.hooks !== undefined) patch.hooks = args.hooks;
        if (args.selectedHookIndex !== undefined) patch.selectedHookIndex = args.selectedHookIndex;
        if (args.shots !== undefined) patch.shots = args.shots;
        if (args.deletedShotIds !== undefined) patch.deletedShotIds = args.deletedShotIds;
        if (args.publishCopy !== undefined) patch.publishCopy = args.publishCopy;
        if (args.targetPlatform !== undefined) patch.targetPlatform = args.targetPlatform;
        if (args.postProduction !== undefined) patch.postProduction = args.postProduction;
        const project = await pipeline.updateScript(args.projectId, patch);
        return jsonRpcResult(res, id, toolSuccess({ project }));
      }

      if (toolName === 'commerce_check_compliance') {
        const rules = await loadComplianceRules(context.pluginRoot);
        let textToScan = String(args.text ?? '');
        let platform = args.platform ? normalizePlatform(args.platform) : 'all';
        let customLists = {};
        if (args.projectId) {
          const project = await store.getProject(args.projectId);
          if (!project) return jsonRpcResult(res, id, toolFailure(`项目 ${args.projectId} 不存在`));
          if (!args.platform && project.targetPlatform) platform = normalizePlatform(project.targetPlatform);
          customLists = normalizeComplianceConfig(project.complianceConfig);
          textToScan = [
            ...(project.hooks || []),
            ...(project.shots || []).map((s) => `${s.voiceover || ''}\n${s.onScreenText || ''}`),
            project.publishCopy?.title || '',
          ].join('\n');
        }
        const report = checkComplianceText(textToScan, rules, { platform, ...customLists });
        return jsonRpcResult(res, id, toolSuccess(report));
      }

      if (toolName === 'commerce_start_generation') {
        if (args.target === 'lock_frame') {
          const slot = args.slot === 'last' ? 'last' : 'first';
          const project = await pipeline.generateLockFrame(args.projectId, { slot });
          return jsonRpcResult(res, id, toolSuccess({
            target: 'lock_frame',
            slot,
            lockFrame: slot === 'last' ? project.endLockFrame : project.lockFrame,
            endLockFrame: project.endLockFrame,
          }));
        }
        const job = await pipeline.startVideoGeneration(args.projectId, {
          tier: args.tier,
          productionMode: args.productionMode,
        });
        return jsonRpcResult(res, id, toolSuccess({
          target: 'video',
          jobId: job.id,
          status: job.status,
          productionMode: job.productionMode,
          stageLabel: job.stageLabel,
          note: '视频生成已在后台排队，请使用 commerce_get_project 查询最新进度与成片路径。',
        }));
      }

      if (toolName === 'commerce_regenerate_shot') {
        const result = await pipeline.regenerateSingleShot(args.projectId, args.shotId, { tier: args.tier });
        return jsonRpcResult(res, id, toolSuccess({
          jobId: result.job.id,
          status: result.job.status,
          stageLabel: result.job.stageLabel,
          projectId: args.projectId,
          shotId: args.shotId,
          note: '该分镜已重新提交渲染（会消耗视频额度），其余分镜素材保持不动；完成后会自动重新拼接成片，请用 commerce_get_project 查看进度。',
        }));
      }

      if (toolName === 'commerce_edit_shots') {
        if (!Array.isArray(args.shotIds) && !Array.isArray(args.trims)) {
          return jsonRpcResult(res, id, toolFailure('请至少提供 shotIds 或 trims 参数之一'));
        }
        let project = null;
        if (Array.isArray(args.shotIds)) {
          project = await pipeline.reorderShots(args.projectId, args.shotIds);
        }
        if (Array.isArray(args.trims)) {
          for (const item of args.trims) {
            if (!item || typeof item !== 'object' || !item.shotId) {
              return jsonRpcResult(res, id, toolFailure('trims 每项必须包含 shotId'));
            }
            project = await pipeline.trimShot(args.projectId, String(item.shotId), {
              trimStart: item.trimStart ?? 0,
              trimEnd: item.trimEnd ?? null,
            });
          }
        }
        if (args.autoReassemble === true) {
          const reassembled = await pipeline.reassembleMultiShot(args.projectId);
          return jsonRpcResult(res, id, toolSuccess({
            project: reassembled.project,
            jobId: reassembled.job.id,
            status: reassembled.job.status,
            reassembled: true,
            note: '分镜顺序/裁剪已保存并已触发重新拼接成片。',
          }));
        }
        return jsonRpcResult(res, id, toolSuccess({
          project,
          reassembled: false,
          note: '分镜顺序/裁剪已保存，可在成片页点击重新拼接或直接生成 A/B 测款变体。',
        }));
      }

      if (toolName === 'commerce_generate_ab_variants') {
        const result = await pipeline.generateAbHookVariants(args.projectId, {
          hookIndices: args.hookIndices,
        });
        return jsonRpcResult(res, id, toolSuccess({
          jobId: result.job.id,
          status: result.job.status,
          stageLabel: result.job.stageLabel,
          projectId: args.projectId,
          note: '已开始在本地批量合成多版黄金 3 秒 Hook A/B 测款成片，完成后可通过 commerce_get_project 读取 project.abVariants。',
        }));
      }

      if (toolName === 'commerce_list_assets') {
        const assets = await pipeline.listAssets(args.type || '');
        return jsonRpcResult(res, id, toolSuccess({ assets }));
      }

      if (toolName === 'commerce_save_asset') {
        const asset = await pipeline.saveAsset(args);
        return jsonRpcResult(res, id, toolSuccess({ asset }));
      }

      if (toolName === 'commerce_apply_asset') {
        const result = await pipeline.applyAssetToProject(args.projectId, args.assetId);
        return jsonRpcResult(res, id, toolSuccess(result));
      }

      if (toolName === 'commerce_rerender_post') {
        const result = await pipeline.rerenderPostProduction(args.projectId, {
          postProduction: args.postProduction,
          voiceId: args.voiceId,
          voiceEmotion: args.voiceEmotion,
          includeBgm: args.includeBgm,
        });
        return jsonRpcResult(res, id, toolSuccess({
          jobId: result.job.id,
          status: result.job.status,
          stageLabel: result.job.stageLabel,
          projectId: args.projectId,
          note: '已在本地启动秒级后期重渲染（不消耗云端视频额度），完成后请用 commerce_get_project 查看新成片。',
        }));
      }

      if (toolName === 'commerce_transcode_ratio') {
        const result = await pipeline.transcodeProjectRatio(args.projectId, {
          ratio: args.ratio,
          fitMode: args.fitMode || 'blur_pad',
        });
        return jsonRpcResult(res, id, toolSuccess({
          projectId: args.projectId,
          exportItem: result.exportItem,
          ratioExports: result.project.ratioExports,
          note: `已生成 ${args.ratio} 画幅版本，可直接下载或包含在交付包中。`,
        }));
      }

      if (toolName === 'commerce_export_bundle') {
        const bundle = await pipeline.exportDeliveryBundle(args.projectId);
        return jsonRpcResult(res, id, toolSuccess({
          projectId: args.projectId,
          filename: bundle.filename,
          bytes: bundle.buffer.length,
          entryNames: bundle.entryNames,
          downloadPath: `/api/projects/${args.projectId}/export-bundle`,
          note: `投放交付包已就绪（共 ${bundle.entryNames.length} 个文件），可通过 downloadPath 直接下载 ZIP。`,
        }));
      }

      if (toolName === 'commerce_create_batch') {
        if (!batchManager) return jsonRpcResult(res, id, toolFailure('批量矩阵引擎未初始化'));
        const batch = await batchManager.createBatch(args ?? {});
        return jsonRpcResult(res, id, toolSuccess({
          batch,
          note: `已创建批量矩阵任务（共 ${batch.totalCount} 个子项目，并发上限 ${batch.concurrency}）。`,
        }));
      }

      if (toolName === 'commerce_get_batch') {
        if (!batchManager) return jsonRpcResult(res, id, toolFailure('批量矩阵引擎未初始化'));
        if (args?.batchId) {
          const batch = await batchManager.getBatch(args.batchId);
          if (!batch) return jsonRpcResult(res, id, toolFailure('未找到对应的批量矩阵任务'));
          return jsonRpcResult(res, id, toolSuccess({ batch }));
        }
        const batches = await batchManager.listBatches();
        return jsonRpcResult(res, id, toolSuccess({ batches }));
      }
      if (toolName === 'commerce_attach_shot_clip') {
        const result = await pipeline.attachRealClipToShot(args.projectId, args.shotId, { mediaId: args.mediaId });
        return jsonRpcResult(res, id, toolSuccess({
          projectId: args.projectId,
          shotId: args.shotId,
          shot: result.shot,
          project: result.project,
          note: `已为分镜 ${args.shotId} 挂载实拍素材，多镜生成时将跳过该镜云端渲染并直接混剪拼接。`,
        }));
      }
      if (toolName === 'commerce_create_ip_avatar') {
        const result = await pipeline.generateIpAvatar(args ?? {});
        return jsonRpcResult(res, id, toolSuccess({
          style: result.style,
          generatePosePack: Boolean(result.generatePosePack),
          posePack: result.posePack,
          candidates: result.candidates,
          asset: result.asset,
          note: `已生成 ${result.candidates.length} 张「${result.style.label}」${result.generatePosePack ? '3 机位定妆包' : '网感数字人定妆照'}${result.asset ? `，并保存为数字人 IP 档案（${result.asset.id}）` : ''}。`,
        }));
      }
      if (toolName === 'commerce_update_ip_avatar') {
        const { assetId, ...patch } = args ?? {};
        const asset = await pipeline.updateAsset(assetId, patch, { expectedType: 'model' });
        return jsonRpcResult(res, id, toolSuccess({
          asset,
          note: `已更新数字人 IP 档案「${asset.name}」（${asset.id}）。`,
        }));
      }
      if (toolName === 'commerce_bind_ip_avatar') {
        const result = await pipeline.bindIpAvatar(args?.projectId, {
          assetId: args?.assetId,
          applyAbRoll: Boolean(args?.applyAbRoll),
        });
        return jsonRpcResult(res, id, toolSuccess({
          projectId: args?.projectId,
          ipAvatar: result.ipAvatar,
          project: result.project,
          note: `已绑定数字人 IP「${result.ipAvatar?.name || ''}」到当前项目，选择旗舰 H3 档位即可直出口型同步的有声 IP 口播视频。`,
        }));
      }
      if (toolName === 'commerce_export_batch_bundle') {
        if (!batchManager) return jsonRpcResult(res, id, toolFailure('批量矩阵引擎未初始化'));
        const batch = await batchManager.getBatch(args.batchId);
        if (!batch) return jsonRpcResult(res, id, toolFailure('未找到对应的批量矩阵任务'));
        return jsonRpcResult(res, id, toolSuccess({
          batchId: batch.id,
          title: batch.title,
          totalCount: batch.totalCount,
          completedCount: batch.completedCount,
          downloadPath: `/api/batches/${batch.id}/export-bundle`,
          note: `整批交付包已就绪（共 ${batch.totalCount} 项，已完成 ${batch.completedCount} 项），可通过 downloadPath 一键下载总 ZIP。`,
        }));
      }
      if (toolName === 'commerce_set_cover_frame') {
        const result = await pipeline.extractCustomCoverFrame(args.projectId, {
          timestampSec: args.timestampSec,
          coverTitle: args.coverTitle,
          coverCardEnabled: args.coverCardEnabled,
        });
        return jsonRpcResult(res, id, toolSuccess({
          projectId: args.projectId,
          timestampSec: result.timestampSec,
          thumbnail: result.thumbnail,
          project: result.project,
          note: `已从第 ${result.timestampSec}s 抽取并更新项目封面卡。`,
        }));
      }
      if (toolName === 'commerce_localize_project') {
        const result = await pipeline.localizeProject(args.projectId, {
          targetLang: args.targetLang,
          voiceId: args.voiceId,
          voiceEmotion: args.voiceEmotion,
        });
        return jsonRpcResult(res, id, toolSuccess({
          projectId: args.projectId,
          targetLang: result.localizedExport?.lang,
          localizedExport: result.localizedExport,
          project: result.project,
          note: `已零视频积分生成「${result.localizedExport?.label || args.targetLang}」多语种成片。`,
        }));
      }
      if (toolName === 'commerce_generate_carousel_cards') {
        const result = await pipeline.generateCarouselCards(args.projectId, {
          count: args.count,
          theme: args.theme,
        });
        return jsonRpcResult(res, id, toolSuccess({
          ok: true,
          projectId: args.projectId,
          theme: result.theme,
          count: result.carouselCards.length,
          carouselCards: result.carouselCards,
          project: result.project,
          note: `已零积分生成 ${result.carouselCards.length} 张 3:4 小红书图文轮播卡（${result.themeLabel}），并已纳入一键投放 ZIP 交付包。`,
        }));
      }
      if (toolName === 'commerce_manage_workbench') {
        const action = String(args.action ?? '').trim();
        if (action === 'clone') {
          return jsonRpcResult(res, id, toolSuccess(await pipeline.cloneProject(args.projectId, { title: args.title || '' })));
        }
        if (action === 'bulk_delete') {
          return jsonRpcResult(res, id, toolSuccess(await pipeline.bulkDeleteProjects(args.projectIds)));
        }
        if (action === 'add_shot') {
          const project = await pipeline.addShot(args.projectId, args.shot ?? {});
          return jsonRpcResult(res, id, toolSuccess({ ok: true, project, shotCount: project.shots.length }));
        }
        if (action === 'remove_shot') {
          const project = await pipeline.removeShot(args.projectId, args.shotId);
          return jsonRpcResult(res, id, toolSuccess({ ok: true, project, shotCount: project.shots.length }));
        }
        if (action === 'update_compliance_lists') {
          const current = await store.getProject(args.projectId);
          if (!current) {
            throw Object.assign(new Error(`项目 ${args.projectId} 不存在`), { code: 'NOT_FOUND', status: 404 });
          }
          // 只更新传入的一侧，另一侧沿用项目当前值，避免只传 allowlist 时清空 blocklist。
          const currentConfig = normalizeComplianceConfig(current.complianceConfig);
          const project = await pipeline.updateScript(args.projectId, {
            complianceConfig: {
              allowlist: args.allowlist !== undefined ? args.allowlist : currentConfig.allowlist,
              blocklist: args.blocklist !== undefined ? args.blocklist : currentConfig.blocklist,
            },
          });
          return jsonRpcResult(res, id, toolSuccess({ ok: true, project, compliance: project.compliance }));
        }
        if (action === 'export_assets') {
          return jsonRpcResult(res, id, toolSuccess(await pipeline.exportAssetsBundle()));
        }
        if (action === 'import_assets') {
          return jsonRpcResult(res, id, toolSuccess(await pipeline.importAssetsBundle(args.bundle ?? {})));
        }
        throw Object.assign(new Error(`不支持的 action: ${action}`), { code: 'INVALID_ARGUMENTS' });
      }
      if (toolName === 'commerce_get_viral_dna_and_roi') {
        const [dnaRes, ledgerSummary] = await Promise.all([
          pipeline.getViralDna(),
          pipeline.getLedgerSummary(),
        ]);
        const projectCost = args?.projectId ? await pipeline.getProjectCost(args.projectId) : null;
        return jsonRpcResult(res, id, toolSuccess({
          ok: true,
          viralDna: dnaRes.viralDna,
          ledgerSummary,
          ...(projectCost ? { projectCost: projectCost.cost } : {}),
        }));
      }
      if (toolName === 'commerce_create_drama_project') {
        const project = await pipeline.dramaEngine.createDramaProject(args ?? {});
        return jsonRpcResult(res, id, toolSuccess({ ok: true, project }));
      }
      if (toolName === 'commerce_manage_cast') {
        const action = String(args?.action || '').trim();
        if (action === 'list_templates') {
          return jsonRpcResult(res, id, toolSuccess({ ok: true, ...pipeline.dramaEngine.listTemplates() }));
        }
        if (action === 'update') {
          const project = await pipeline.dramaEngine.updateDramaProject(args.projectId, args);
          return jsonRpcResult(res, id, toolSuccess({ ok: true, project }));
        }
        if (action === 'generate_anchors') {
          const result = await pipeline.dramaEngine.generateDramaAnchors(args.projectId, {
            target: args.target || 'all',
            castId: args.castId || '',
          });
          return jsonRpcResult(res, id, toolSuccess({ ok: true, project: result.project, generatedCount: result.generated.length }));
        }
        return jsonRpcResult(res, id, toolFailure('未知的 action，请使用 list_templates / update / generate_anchors'));
      }
      if (toolName === 'commerce_regenerate_drama_segment') {
        const action = String(args?.action || '').trim();
        if (action === 'generate_segment') {
          if (!Number.isInteger(args.segmentIndex)) {
            throw Object.assign(new Error('generate_segment 必须提供整数 segmentIndex（0/1/2）'), { code: 'INVALID_ARGUMENTS' });
          }
          const result = await pipeline.dramaEngine.generateDramaSegment(args.projectId, args.segmentIndex, { force: true });
          return jsonRpcResult(res, id, toolSuccess({ ok: true, segment: result.segment, routing: result.routing }));
        }
        if (action === 'remix_hooks') {
          const result = await pipeline.dramaEngine.remixDramaHooks(args.projectId, { hooks: args.hooks || [] });
          return jsonRpcResult(res, id, toolSuccess(result));
        }
        return jsonRpcResult(res, id, toolFailure('未知的 action，请使用 generate_segment / remix_hooks'));
      }
      if (toolName === 'commerce_schedule_and_notify') {
        const action = String(args.action ?? '').trim();
        if (action === 'list') {
          return jsonRpcResult(res, id, toolSuccess({ ok: true, schedules: await scheduler.listSchedules() }));
        }
        if (action === 'create') {
          const schedule = await scheduler.createSchedule(args);
          return jsonRpcResult(res, id, toolSuccess({ ok: true, schedule }));
        }
        if (action === 'cancel') {
          const schedule = await scheduler.cancelSchedule(args.scheduleId);
          return jsonRpcResult(res, id, toolSuccess({ ok: true, schedule }));
        }
        if (action === 'tick') {
          const resTick = await scheduler.runDueOnce();
          return jsonRpcResult(res, id, toolSuccess({ ok: true, ...resTick }));
        }
        if (action === 'test_webhook') {
          const wh = args.webhook || {};
          const resWh = await sendWebhookNotification({
            url: wh.url,
            channel: wh.channel || 'generic',
            dryRun: wh.dryRun !== false,
            event: { title: args.title || 'Webhook 连通性测试', status: 'test_ok', summary: 'MCP 测试通知' },
          });
          return jsonRpcResult(res, id, toolSuccess(resWh));
        }
        throw Object.assign(new Error(`不支持的 action: ${action}`), { code: 'INVALID_ARGUMENTS' });
      }
      if (toolName === 'commerce_update_project_metrics') {
        // 仅透传实际传入的字段，未传字段由 normalizeMetrics 沿用项目旧值（含 winningVariantTag 的 hasOwnProperty 判断）。
        const input = {};
        for (const key of ['impressions', 'retention3s', 'ctr', 'orders', 'gmv', 'winningVariantTag', 'notes']) {
          if (args[key] !== undefined) input[key] = args[key];
        }
        const result = await pipeline.updateProjectMetrics(args.projectId, input);
        return jsonRpcResult(res, id, toolSuccess({
          ok: result.ok,
          metrics: result.metrics,
          project: result.project,
          note: '已更新项目投放指标（未传字段保留旧值）；可通过 commerce_get_viral_dna_and_roi 查看最新 ROI 与爆款基因。',
        }));
      }
      if (toolName === 'commerce_autopilot_campaign') {
        const result = await pipeline.runAutopilotCampaign(args ?? {});
        return jsonRpcResult(res, id, toolSuccess({
          ...result,
          note: result.summary,
        }));
      }
    } catch (err) {
      return jsonRpcResult(res, id, toolFailure(err?.message ?? String(err)));
    }
  }

  return jsonRpcError(res, id, -32601, `不支持的 MCP 方法：${String(method)}`);
}
