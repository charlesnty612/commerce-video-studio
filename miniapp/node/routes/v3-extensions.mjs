import { SFX_PRESETS, generateSfxWavBuffer } from '../audio-fx.mjs';
import { SAFE_ZONE_PRESETS, SUBTITLE_FONTS } from '../post-production.mjs';
import { WEBHOOK_CHANNELS, sendWebhookNotification } from '../webhook.mjs';

/**
 * v3.3 领域路由拆分子模块（负责 v3.1–v3.3 新增接口：爆款自学习、额度账本、本地音效、定时队列与 Webhook）。
 * 返回 true 表示路由已处理，false 交回主路由器继续匹配。
 */
export async function handleV3ExtensionRoutes({
  req,
  res,
  path,
  readJsonBody,
  sendJson,
  pipeline,
  mediaStore,
  scheduler,
}) {
  if (path === '/api/analytics/viral-dna' && req.method === 'GET') {
    sendJson(res, 200, await pipeline.getViralDna());
    return true;
  }

  if (path === '/api/ledger/summary' && req.method === 'GET') {
    sendJson(res, 200, await pipeline.getLedgerSummary());
    return true;
  }

  if (path === '/api/ledger/record' && req.method === 'POST') {
    const body = await readJsonBody(req);
    sendJson(res, 200, await pipeline.recordLedgerEntry(body ?? {}));
    return true;
  }

  const costMatch = /^\/api\/projects\/([A-Za-z0-9_-]+)\/cost$/.exec(path);
  if (costMatch && req.method === 'GET') {
    sendJson(res, 200, await pipeline.getProjectCost(costMatch[1]));
    return true;
  }

  if (path === '/api/audio-fx/presets' && req.method === 'GET') {
    sendJson(res, 200, {
      presets: SFX_PRESETS,
      safeZonePresets: Object.values(SAFE_ZONE_PRESETS),
      subtitleFonts: SUBTITLE_FONTS,
    });
    return true;
  }

  if (path === '/api/audio-fx/preview' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const preset = String(body?.preset || 'ding');
    const wav = generateSfxWavBuffer(preset);
    if (!wav) {
      sendJson(res, 400, { error: '请选择有效的本地音效预设（whoosh/ding/countdown）' });
      return true;
    }
    const saved = await mediaStore.saveBuffer(wav, {
      filename: `sfx-${preset}.wav`,
      kind: 'audio',
      mimeType: 'audio/wav',
    });
    sendJson(res, 200, {
      ok: true,
      preset,
      media: { id: saved.id, url: saved.url, bytes: saved.bytes, filename: saved.filename },
    });
    return true;
  }

  if (path === '/api/schedules' && req.method === 'GET') {
    sendJson(res, 200, { ok: true, schedules: await scheduler.listSchedules(), webhookChannels: WEBHOOK_CHANNELS });
    return true;
  }

  if (path === '/api/schedules' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const schedule = await scheduler.createSchedule(body ?? {});
    sendJson(res, 201, { ok: true, schedule });
    return true;
  }

  if (path === '/api/schedules/tick' && req.method === 'POST') {
    const body = await readJsonBody(req).catch(() => ({}));
    const realNow = Date.now();
    let nowMs = realNow;
    const rawNowMs = body?.nowMs;
    if (rawNowMs !== undefined && rawNowMs !== null && rawNowMs !== '') {
      const parsedNow = typeof rawNowMs === 'number'
        ? rawNowMs
        : (typeof rawNowMs === 'string' ? Number(rawNowMs) : NaN);
      if (!Number.isFinite(parsedNow)) {
        sendJson(res, 400, { error: 'nowMs 必须为有限数字', code: 'INVALID_ARGUMENTS' });
        return true;
      }
      // 允许测试/补跑时注入 nowMs，但最多只能超前真实时间 5 分钟，避免提前触发全部未来任务
      nowMs = Math.min(parsedNow, realNow + 5 * 60 * 1000);
    }
    const result = await scheduler.runDueOnce({ nowMs });
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  const schCancelMatch = /^\/api\/schedules\/([A-Za-z0-9_-]+)\/cancel$/.exec(path);
  if (schCancelMatch && req.method === 'POST') {
    const schedule = await scheduler.cancelSchedule(schCancelMatch[1]);
    sendJson(res, 200, { ok: true, schedule });
    return true;
  }

  if (path === '/api/webhooks/test' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const result = await sendWebhookNotification({
      url: body?.url,
      channel: body?.channel || 'generic',
      dryRun: body?.dryRun !== false,
      event: {
        title: body?.title || 'Webhook 连通性测试',
        status: 'test_ok',
        summary: body?.summary || '带货快拍 v3.3 定时队列与通知渠道配置正常',
        bundlePath: body?.bundlePath || '/api/projects/demo/export-bundle',
      },
    });
    sendJson(res, 200, result);
    return true;
  }

  return false;
}
