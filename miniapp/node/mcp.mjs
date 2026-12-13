import { checkComplianceText, loadComplianceRules } from './compliance.mjs';

export const MCP_PATH = '/mcp/commerce';
const PROTOCOL_VERSION = '2025-03-26';

export function checkArgs(schema, args) {
  const problems = [];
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
    description: '在带货快拍工作台里新建一个带货项目，可指定场景 ID、模板 ID、商品名、卖点与目标人群，并自动生成初始大白话脚本。',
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
        productName: { type: 'string', description: '商品名称' },
        sellingPoints: { type: 'array', items: { type: 'string' }, description: '核心卖点数组' },
        targetAudience: { type: 'string', description: '目标人群' },
        duration: { type: 'number', description: '目标时长（秒），如 6 或 10' },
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
    name: 'commerce_update_script',
    description: '直接修改带货项目的黄金3秒开头、分镜画面描述/口播台词/屏幕花字或发布标题，修改后自动重算违禁词合规结果并实时同步到工作台页面。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '要修改的项目 ID' },
        hooks: { type: 'array', items: { type: 'string' }, description: '3 条黄金 3 秒开头文案' },
        selectedHookIndex: { type: 'number', description: '选中的开头索引（0-2）' },
        shots: {
          type: 'array',
          description: '分镜列表，每条包含 role, seconds, visualCn, voiceover, onScreenText',
          items: { type: 'object' },
        },
        publishCopy: {
          type: 'object',
          description: '发布文案对象 { title, hashtags, cta }',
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
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'commerce_start_generation',
    description: '发起带货锁品首帧生图（lock_frame）或视频成片生成（video）。警告：此操作会真实调用内置生图/生视频模型并消耗用户 MiniMax 额度，视频任务可能需要数分钟；请务必在用户明确确认后再调用。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        target: { type: 'string', enum: ['lock_frame', 'video'], description: 'lock_frame=生成锁品首帧图，video=生成完整视频' },
        tier: {
          type: 'string',
          enum: ['token_plan', 'fast_h3_max', 'flagship_h3', 'real_cut'],
          description: '仅 target=video 时有效：出片档位',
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

export async function handleMcpRequest(req, res, body, { context, store, pipeline }) {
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
      serverInfo: { name: 'commerce-video-studio', version: '2.0.0' },
    });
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
        const project = await pipeline.createProject(args);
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
          note: '已生成 4 张创意企划卡，可用 commerce_update_script 微调，或在工作台里一键套用企划卡。',
        }));
      }

      if (toolName === 'commerce_update_script') {
        const patch = {};
        if (args.hooks !== undefined) patch.hooks = args.hooks;
        if (args.selectedHookIndex !== undefined) patch.selectedHookIndex = args.selectedHookIndex;
        if (args.shots !== undefined) patch.shots = args.shots;
        if (args.publishCopy !== undefined) patch.publishCopy = args.publishCopy;
        const project = await pipeline.updateScript(args.projectId, patch);
        return jsonRpcResult(res, id, toolSuccess({ project }));
      }

      if (toolName === 'commerce_check_compliance') {
        const rules = await loadComplianceRules(context.pluginRoot);
        let textToScan = String(args.text ?? '');
        if (args.projectId) {
          const project = await store.getProject(args.projectId);
          if (!project) return jsonRpcResult(res, id, toolFailure(`项目 ${args.projectId} 不存在`));
          textToScan = [
            ...(project.hooks || []),
            ...(project.shots || []).map((s) => `${s.voiceover || ''}\n${s.onScreenText || ''}`),
            project.publishCopy?.title || '',
          ].join('\n');
        }
        const report = checkComplianceText(textToScan, rules);
        return jsonRpcResult(res, id, toolSuccess(report));
      }

      if (toolName === 'commerce_start_generation') {
        if (args.target === 'lock_frame') {
          const project = await pipeline.generateLockFrame(args.projectId);
          return jsonRpcResult(res, id, toolSuccess({ target: 'lock_frame', lockFrame: project.lockFrame }));
        }
        const job = await pipeline.startVideoGeneration(args.projectId, { tier: args.tier });
        return jsonRpcResult(res, id, toolSuccess({
          target: 'video',
          jobId: job.id,
          status: job.status,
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
    } catch (err) {
      return jsonRpcResult(res, id, toolFailure(err?.message ?? String(err)));
    }
  }

  return jsonRpcError(res, id, -32601, `不支持的 MCP 方法：${String(method)}`);
}
