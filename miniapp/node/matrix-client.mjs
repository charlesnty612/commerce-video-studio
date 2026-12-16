import { decodeHostConnectorValue } from './host-connector-value.mjs';

const INVENTORY_TTL_MS = 60_000;
const STALE_REF_CODES = new Set(['TOOL_REF_STALE', 'SERVICE_RESTARTED']);
const ASSET_URL_ATTEMPTS = 2;
const ASSET_URL_RETRY_MS = 2000;

export const MATRIX_TOOLS = {
  image: 'generate_image',
  videoSubmit: 'submit_video_generation',
  videoQuery: 'query_video_generation',
  audio: 'synthesize_speech',
  music: 'batch_text_to_music',
  imageUnderstand: 'describe_images',
  videoUnderstand: 'videos_understand',
  assetUrl: 'get_asset_url',
  uploadTempUrl: 'upload_temp_url',
};

const SLOW_CALLS = new Set([
  MATRIX_TOOLS.image,
  MATRIX_TOOLS.audio,
  MATRIX_TOOLS.music,
  MATRIX_TOOLS.videoSubmit,
]);

export const VIDEO_TIERS = [
  {
    id: 'token_plan',
    label: '省额度套餐版',
    badge: '推荐新手',
    model: 'MiniMax-Hailuo-2.3',
    description: '走 Token Plan 额度，适合日常大量测品；生成后自动用本地 FFmpeg 合成配音与背景音乐',
    durations: [6, 10],
    defaultDuration: 6,
    resolutions: ['768P', '1080P'],
    defaultResolution: '768P',
    nativeAudio: false,
  },
  {
    id: 'fast_h3_max',
    label: '极速高清版',
    badge: '20秒快出',
    model: 'MiniMax-H3-Max',
    description: '约 20 秒快速出片（走账户余额），支持首尾帧锁定，自动合成中文口播配音与背景音乐',
    durations: [5, 6, 8, 10, 12, 15],
    defaultDuration: 6,
    resolutions: ['768P', '480P'],
    defaultResolution: '768P',
    nativeAudio: false,
  },
  {
    id: 'flagship_h3',
    label: '有声旗舰版',
    badge: '音画同步',
    model: 'MiniMax-H3',
    description: '旗舰全参考模型（走账户余额），支持商品多图+人声对白+环境音效一次同步直出',
    durations: [5, 6, 8, 10, 12, 15],
    defaultDuration: 10,
    resolutions: ['768P', '2K'],
    defaultResolution: '768P',
    nativeAudio: true,
  },
  {
    id: 'real_cut',
    label: '实拍快剪版',
    badge: '零视频额度',
    model: 'local-ffmpeg',
    description: '不消耗视频生成额度！直接将你上传的手机实拍片段智能裁切拼接，并叠加 AI 口播配音与音乐',
    durations: [6, 10, 15],
    defaultDuration: 10,
    resolutions: ['720P'],
    defaultResolution: '720P',
    nativeAudio: false,
  },
];

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mediaUrl(item) {
  return item?.url ?? item?.link ?? item?.download_url ?? item?.video_url ?? null;
}

export function providerFailure(value, label = '生成失败') {
  if (!value || typeof value !== 'object') return null;
  const produced =
    (Array.isArray(value.success_items) ? value.success_items.length : 0) +
    (value.node_id ? 1 : 0);
  if (produced > 0) return null;

  const failed = Array.isArray(value.failed_items) ? value.failed_items : [];
  const raw = String(failed[0]?.error_msg ?? '').trim() || String(value.message ?? '').trim();
  const reason = raw.replace(/^all\s+\d+\s+failed:\s*/i, '');
  const errCode = failed[0]?.err_code ?? value.err_code ?? null;
  const none = value.total_success !== undefined && Number(value.total_success) === 0;
  if (failed.length || none) {
    const detail = reason || '厂商未返回具体原因';
    return {
      code: 'CONNECTOR_PROVIDER_ERROR',
      message: errCode !== null && errCode !== undefined
        ? `${label}（err_code ${errCode}）：${detail}`
        : `${label}：${detail}`,
      errCode,
    };
  }
  if (value.code && value.code !== 0) {
    return {
      code: 'CONNECTOR_PROVIDER_ERROR',
      message: `${label}：${value.message || '厂商未返回具体原因'}`,
      errCode: value.code,
    };
  }
  return null;
}

/**
 * Wrapper around MiniMax Code `matrix` connector (`context.connector ?? context.hostConnector`).
 */
export function createMatrixClient(context, mediaStore) {
  let inventory = null;
  let inventoryAt = 0;
  let callChain = Promise.resolve();

  // 测试环境里的 mock 连接器把产物 CDN 起在 127.0.0.1；仅在显式配置或 Node 测试运行器下
  // 放行私网下载，生产环境的厂商返回 URL 仍完整走 SSRF / 重定向校验。
  function mediaDownloadOptions(options = {}) {
    const allowPrivateHosts = options.allowPrivateHosts === true
      || context?.allowPrivateMediaHosts === true
      || Boolean(process.env.NODE_TEST_CONTEXT);
    return allowPrivateHosts ? { ...options, allowPrivateHosts: true } : options;
  }

  function connector() {
    return context.connector ?? context.hostConnector ?? null;
  }

  async function listTools(force = false) {
    const api = connector();
    if (!api) return [];
    const now = Date.now();
    if (!force && inventory && now - inventoryAt < INVENTORY_TTL_MS) return inventory;
    try {
      const result = await api.list();
      inventory = Array.isArray(result?.tools) ? result.tools : [];
      inventoryAt = now;
    } catch {
      inventory = [];
      inventoryAt = 0;
    }
    return inventory;
  }

  async function findTool(suffix, force = false) {
    const tools = await listTools(force);
    return (
      tools.find((item) => item?.name === suffix)
      ?? tools.find((item) => new RegExp(`(^|_)${suffix}$`).test(item?.name ?? ''))
      ?? null
    );
  }

  function inCallQueue(suffix, task) {
    if (!SLOW_CALLS.has(suffix)) return task();
    const run = callChain.then(task, task);
    callChain = run.then(() => {}, () => {});
    return run;
  }

  async function callTool(suffix, args, signal) {
    const api = connector();
    if (!api) {
      throw Object.assign(
        new Error('当前运行环境未连接 MiniMax matrix 连接器（请确认已在 MiniMax Code 中打开插件并开启连接器权限）'),
        { code: 'CONNECTOR_UNAVAILABLE' },
      );
    }
    let tool = await findTool(suffix);
    if (!tool) {
      throw Object.assign(new Error(`当前连接器未提供 ${suffix} 工具`), { code: 'CONNECTOR_UNAVAILABLE' });
    }

    const runCall = (toolRef) =>
      inCallQueue(suffix, () => api.call(toolRef, args, { signal: signal ?? context.signal }));

    let result;
    try {
      result = await runCall(tool.toolRef);
    } catch (error) {
      if (STALE_REF_CODES.has(error?.code)) {
        const fresh = await findTool(suffix, true);
        if (fresh?.toolRef) {
          result = await runCall(fresh.toolRef);
          error = null;
        }
      }
      if (error) {
        throw Object.assign(
          new Error(String(error?.message ?? error)),
          { code: error?.code ?? 'CONNECTOR_ERROR' },
        );
      }
    }
    return decodeHostConnectorValue(result?.value);
  }

  async function assetUrl(nodeId) {
    if (!nodeId) return null;
    let lastError = null;
    for (let i = 0; i < ASSET_URL_ATTEMPTS; i += 1) {
      try {
        const value = await callTool(MATRIX_TOOLS.assetUrl, { node_id: nodeId });
        const url = mediaUrl(value);
        if (url) return url;
        lastError = Object.assign(new Error('连接器未返回下载链接'), { code: 'CONNECTOR_NO_ASSET_URL' });
      } catch (err) {
        lastError = err;
      }
      if (i < ASSET_URL_ATTEMPTS - 1) await wait(ASSET_URL_RETRY_MS);
    }
    throw lastError ?? new Error('无法取得产物下载链接');
  }

  async function collectMedia(items, kind, projectId = '') {
    const media = [];
    for (const item of items ?? []) {
      const nodeId = item?.node_id ?? item?.file_id ?? null;
      let url = mediaUrl(item);
      if (!url && nodeId) {
        url = await assetUrl(nodeId);
      }
      if (!url) continue;
      if (mediaStore) {
        const saved = await mediaStore.saveFromUrl(url, mediaDownloadOptions({ kind, projectId }));
        media.push(saved);
      } else {
        media.push({ url, kind, providerUrl: url });
      }
    }
    return media;
  }

  async function inspectCapabilities() {
    const api = connector();
    if (!api) {
      return {
        connectorAvailable: false,
        supportsImage: false,
        supportsVideo: false,
        supportsSpeech: false,
        supportsMusic: false,
        supportsImageUnderstand: false,
        supportsVideoUnderstand: false,
        supportsUpload: false,
        toolNames: [],
      };
    }
    const tools = await listTools(true);
    const has = (suffix) =>
      tools.some((t) => t?.name === suffix || new RegExp(`(^|_)${suffix}$`).test(t?.name ?? ''));
    return {
      connectorAvailable: true,
      supportsImage: has(MATRIX_TOOLS.image),
      supportsVideo: has(MATRIX_TOOLS.videoSubmit) && has(MATRIX_TOOLS.videoQuery),
      supportsSpeech: has(MATRIX_TOOLS.audio),
      supportsMusic: has(MATRIX_TOOLS.music),
      supportsImageUnderstand: has(MATRIX_TOOLS.imageUnderstand),
      supportsVideoUnderstand: has(MATRIX_TOOLS.videoUnderstand),
      supportsUpload: has(MATRIX_TOOLS.uploadTempUrl),
      toolNames: tools.map((t) => t.name).filter(Boolean),
    };
  }

  async function generateImage({ prompt, ratio = '9:16', resolution = '2K', referenceImageUrls = [], projectId = '', signal }) {
    const req = {
      prompt: String(prompt ?? '').trim(),
      aspect_ratio: ratio || '9:16',
      area: resolution || '2K',
    };
    if (referenceImageUrls.length) {
      req.reference_images = referenceImageUrls.slice(0, 16).map((url) => ({ url }));
    }
    const value = await callTool(MATRIX_TOOLS.image, { requests: [req] }, signal);
    const failure = providerFailure(value, '生成锁品首帧失败');
    if (failure) throw Object.assign(new Error(failure.message), { code: failure.code });
    const items = value?.success_items ?? (value?.node_id ? [value] : []);
    const saved = await collectMedia(items, 'image', projectId);
    if (!saved.length) throw new Error('生图已完成但未能下载图片文件');
    return saved[0];
  }

  async function synthesizeSpeech({ text, voiceId = 'male-qn-qingse', emotion = 'happy', projectId = '', signal }) {
    const req = {
      text: String(text ?? '').trim(),
      voice_id: voiceId || 'male-qn-qingse',
      emotion: emotion || 'happy',
    };
    const value = await callTool(MATRIX_TOOLS.audio, req, signal);
    const failure = providerFailure(value, '语音合成失败');
    if (failure) throw Object.assign(new Error(failure.message), { code: failure.code });
    const items = value?.success_items ?? (value?.node_id ? [value] : []);
    const saved = await collectMedia(items, 'audio', projectId);
    if (!saved.length) throw new Error('语音合成完成但未能下载音频文件');
    return saved[0];
  }

  async function generateMusic({ prompt, projectId = '', signal }) {
    const value = await callTool(
      MATRIX_TOOLS.music,
      { requests: [{ prompt: String(prompt ?? '').trim() }] },
      signal,
    );
    const failure = providerFailure(value, '背景音乐生成失败');
    if (failure) throw Object.assign(new Error(failure.message), { code: failure.code });
    const items = value?.success_items ?? (value?.node_id ? [value] : []);
    const saved = await collectMedia(items, 'audio', projectId);
    return saved[0] ?? null;
  }

  async function understandImage({ url, prompt }) {
    const value = await callTool(MATRIX_TOOLS.imageUnderstand, {
      image_info: [{ url, prompt: prompt || '请用中文简洁描述这张商品图片中的商品名称、外观颜色、核心特点与适用人群。' }],
    });
    if (value?.code && value.code !== 0) {
      throw Object.assign(new Error(value.message || '图片理解失败'), { code: 'CONNECTOR_PROVIDER_ERROR' });
    }
    return value;
  }

  async function understandVideo({ url, prompt }) {
    const value = await callTool(MATRIX_TOOLS.videoUnderstand, {
      video_info: [{
        url,
        prompt: prompt || '请逐镜分析这条带货短视频：黄金前3秒是怎么吸引人的？镜头切换节奏、景别变化、画面内容和口播套路分别是什么？用中文结构化输出。',
      }],
    });
    if (value?.code && value.code !== 0) {
      throw Object.assign(new Error(value.message || '视频理解失败'), { code: 'CONNECTOR_PROVIDER_ERROR' });
    }
    return value;
  }

  async function submitVideo({
    model = 'MiniMax-Hailuo-2.3',
    prompt,
    duration = 6,
    resolution = '768P',
    ratio = '9:16',
    mode = 'keyframe',
    firstFrameUrl = '',
    lastFrameUrl = '',
    referenceImageUrls = [],
    referenceVideos = [],
    referenceAudioUrls = [],
    signal,
  }) {
    const request = {
      model,
      prompt: String(prompt ?? '').trim(),
      duration: Number(duration) || 6,
      resolution: resolution || '768P',
    };

    if (model === 'MiniMax-Hailuo-2.3') {
      // Hailuo-2.3 only pairs 1080P with 6s; 768P allows 6 or 10s.
      request.duration = Number(duration) === 10 ? 10 : 6;
      if (request.duration === 10) request.resolution = '768P';
      if (firstFrameUrl) {
        request.input_image = { url: firstFrameUrl };
        request.reference_type = 'first_frame';
        request.ratio = 'adaptive';
      }
    } else if (model === 'MiniMax-H3-Max') {
      if (firstFrameUrl && lastFrameUrl && mode === 'firstLast') {
        request.input_image = { url: firstFrameUrl };
        request.last_frame_image = { url: lastFrameUrl };
        request.reference_type = 'first_frame';
        request.ratio = 'adaptive';
      } else if (firstFrameUrl) {
        request.input_image = { url: firstFrameUrl };
        request.reference_type = 'first_frame';
        request.ratio = 'adaptive';
      } else {
        request.ratio = ratio || '9:16';
      }
    } else if (model === 'MiniMax-H3') {
      const hasCollection = referenceImageUrls.length > 0 || referenceVideos.length > 0;
      if (mode === 'collection' && hasCollection) {
        if (referenceImageUrls.length) {
          request.reference_images = referenceImageUrls.slice(0, 9).map((url) => ({ url }));
        }
        if (referenceVideos.length) {
          request.reference_videos = referenceVideos.slice(0, 3);
        }
        if (referenceAudioUrls.length && (referenceImageUrls.length || referenceVideos.length)) {
          request.reference_audios = referenceAudioUrls.slice(0, 3).map((url) => ({ url }));
        }
        request.ratio = ratio || 'adaptive';
      } else if (firstFrameUrl && lastFrameUrl && mode === 'firstLast') {
        request.input_image = { url: firstFrameUrl };
        request.last_frame_image = { url: lastFrameUrl };
        request.reference_type = 'first_frame';
        request.ratio = 'adaptive';
      } else if (firstFrameUrl) {
        request.input_image = { url: firstFrameUrl };
        request.reference_type = 'first_frame';
        request.ratio = 'adaptive';
      } else {
        request.ratio = ratio || '9:16';
      }
    }

    const value = await callTool(MATRIX_TOOLS.videoSubmit, request, signal);
    if (value?.code && value.code !== 0) {
      throw Object.assign(new Error(value.message || '视频生成提交失败'), { code: 'CONNECTOR_PROVIDER_ERROR' });
    }
    const taskId = value?.task_id ?? value?.taskId ?? value?.id ?? null;
    if (!taskId) {
      throw Object.assign(new Error('视频任务未返回 task_id'), { code: 'CONNECTOR_PROVIDER_ERROR' });
    }
    return { taskId, model };
  }

  async function queryVideo({ taskId, model, projectId = '' }) {
    const value = await callTool(MATRIX_TOOLS.videoQuery, { task_id: taskId, model });
    if (value?.code && value.code !== 0) {
      throw Object.assign(new Error(value.message || '查询视频进度失败'), { code: 'CONNECTOR_PROVIDER_ERROR' });
    }
    const status = String(value?.status ?? value?.state ?? '').toLowerCase();
    if (status === 'succeeded' || status === 'success' || status === 'completed') {
      const nodeId = value?.file_id ?? value?.node_id ?? null;
      let url = mediaUrl(value);
      if (!url && nodeId) {
        url = await assetUrl(nodeId);
      }
      if (!url) {
        throw Object.assign(new Error('视频已生成完成但未返回下载地址'), { code: 'MEDIA_MISSING' });
      }
      const saved = await mediaStore.saveFromUrl(url, mediaDownloadOptions({ kind: 'video', projectId }));
      return { state: 'done', media: saved, providerUrl: url };
    }
    if (status === 'failed' || status === 'cancelled' || status === 'canceled') {
      throw Object.assign(
        new Error(value?.message || value?.failure_reason || '视频生成失败'),
        { code: 'CONNECTOR_PROVIDER_ERROR' },
      );
    }
    return { state: 'pending', providerStatus: status || 'processing' };
  }

  return {
    inspectCapabilities,
    generateImage,
    synthesizeSpeech,
    generateMusic,
    understandImage,
    understandVideo,
    submitVideo,
    queryVideo,
  };
}
