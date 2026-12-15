import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { normalizeWebhookChannel, sendWebhookNotification, validateWebhookUrl } from './webhook.mjs';

/**
 * v3.3 后台定时排队与指数退避重试调度器。
 * 支持定时发起 Autopilot 战役、批量矩阵或单项目渲染，失败自动退避重试，完成后触发 Webhook 通知。
 */

async function atomicWriteJson(filePath, data) {
  const tmp = `${filePath}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await rename(tmp, filePath);
}

export function createScheduler({ dataDir, pipeline, batchManager, emit, tickIntervalMs = 15_000 } = {}) {
  const schedulesPath = join(dataDir, 'schedules.json');
  let writeLock = Promise.resolve();
  let timer = null;
  let running = false;
  let disposed = false;

  function serialized(fn) {
    const next = writeLock.then(fn, fn);
    writeLock = next.then(() => {}, () => {});
    return next;
  }

  async function listSchedules() {
    try {
      const raw = await readFile(schedulesPath, 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  async function saveSchedules(list) {
    await mkdir(dataDir, { recursive: true });
    await atomicWriteJson(schedulesPath, list.slice(0, 200));
  }

  async function createSchedule(input = {}) {
    const type = ['autopilot', 'batch', 'video'].includes(input.type) ? input.type : 'autopilot';
    const payload = input.payload && typeof input.payload === 'object' ? input.payload : {};
    const runAtMs = input.runAt ? Date.parse(input.runAt) : Date.now();
    if (!Number.isFinite(runAtMs)) {
      throw Object.assign(new Error('runAt 必须为合法 ISO 时间戳'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }
    const maxRetries = Math.max(0, Math.min(5, Math.round(Number(input.maxRetries ?? 2))));
    const retryBaseMs = Math.max(100, Math.min(300_000, Math.round(Number(input.retryBaseMs ?? 2000))));

    let webhook = null;
    if (input.webhook?.url) {
      webhook = {
        url: validateWebhookUrl(input.webhook.url),
        channel: normalizeWebhookChannel(input.webhook.channel),
        dryRun: Boolean(input.webhook.dryRun),
      };
    }

    return serialized(async () => {
      const list = await listSchedules();
      const now = new Date().toISOString();
      const job = {
        id: `sch_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`,
        title: String(input.title || payload.productName || `定时任务 (${type})`).trim(),
        type,
        payload,
        status: 'scheduled', // scheduled | running | retry_wait | completed | failed | cancelled
        runAt: new Date(runAtMs).toISOString(),
        nextRunAt: new Date(runAtMs).toISOString(),
        attempts: 0,
        maxRetries,
        retryBaseMs,
        webhook,
        lastError: null,
        resultSummary: null,
        bundlePath: null,
        webhookResult: null,
        createdAt: now,
        updatedAt: now,
      };
      list.unshift(job);
      await saveSchedules(list);
      emit?.('schedule.updated', { schedule: job });
      return job;
    });
  }

  async function cancelSchedule(id) {
    return serialized(async () => {
      const list = await listSchedules();
      const idx = list.findIndex((j) => j.id === id);
      if (idx < 0) throw Object.assign(new Error('定时任务不存在'), { code: 'NOT_FOUND', status: 404 });
      if (list[idx].status === 'completed' || list[idx].status === 'cancelled') {
        return list[idx];
      }
      list[idx] = { ...list[idx], status: 'cancelled', updatedAt: new Date().toISOString() };
      await saveSchedules(list);
      emit?.('schedule.updated', { schedule: list[idx] });
      return list[idx];
    });
  }

  async function executeTask(job) {
    if (job.type === 'autopilot') {
      const res = await pipeline.runAutopilotCampaign(job.payload);
      const firstId = res.items?.[0]?.projectId;
      return {
        summary: res.summary || `Autopilot 编排完成（${res.createdCount} 个项目）`,
        bundlePath: firstId ? `/api/projects/${firstId}/export-bundle` : null,
      };
    }
    if (job.type === 'batch') {
      const batch = await batchManager.createBatch(job.payload);
      return {
        summary: `批量矩阵任务「${batch.title}」已创建（共 ${batch.totalCount} 项）`,
        bundlePath: `/api/batches/${batch.id}/export-bundle`,
      };
    }
    if (job.type === 'video') {
      const projectId = String(job.payload?.projectId || '').trim();
      if (!projectId) throw new Error('缺少 projectId');
      const vjob = await pipeline.startVideoGeneration(projectId, job.payload);
      return {
        summary: `视频生成任务 ${vjob.id} 已启动`,
        bundlePath: `/api/projects/${projectId}/export-bundle`,
      };
    }
    throw new Error(`不支持的任务类型: ${job.type}`);
  }

  async function runDueOnce({ nowMs = Date.now() } = {}) {
    if (running || disposed) return { processed: 0, results: [] };
    running = true;
    const processed = [];
    try {
      const list = await listSchedules();
      const dueIds = list
        .filter((j) => (j.status === 'scheduled' || j.status === 'retry_wait') && Date.parse(j.nextRunAt || j.runAt) <= nowMs)
        .map((j) => j.id);

      for (const id of dueIds) {
        if (disposed) break;
        const currentList = await listSchedules();
        const job = currentList.find((x) => x.id === id);
        if (!job || (job.status !== 'scheduled' && job.status !== 'retry_wait')) continue;

        const attempt = (Number(job.attempts) || 0) + 1;
        await serialized(async () => {
          const arr = await listSchedules();
          const i = arr.findIndex((x) => x.id === id);
          if (i >= 0) {
            arr[i] = { ...arr[i], status: 'running', attempts: attempt, updatedAt: new Date().toISOString() };
            await saveSchedules(arr);
          }
        });

        try {
          const outcome = await executeTask(job);
          let webhookResult = null;
          if (job.webhook?.url) {
            webhookResult = await sendWebhookNotification({
              url: job.webhook.url,
              channel: job.webhook.channel,
              dryRun: job.webhook.dryRun,
              event: {
                title: job.title,
                status: 'completed',
                summary: outcome.summary,
                bundlePath: outcome.bundlePath,
              },
            }).catch((err) => ({ ok: false, error: err?.message || String(err) }));
          }
          const updated = await serialized(async () => {
            const arr = await listSchedules();
            const i = arr.findIndex((x) => x.id === id);
            if (i < 0) return null;
            arr[i] = {
              ...arr[i],
              status: 'completed',
              lastError: null,
              resultSummary: outcome.summary,
              bundlePath: outcome.bundlePath,
              webhookResult,
              updatedAt: new Date().toISOString(),
            };
            await saveSchedules(arr);
            return arr[i];
          });
          if (updated) {
            emit?.('schedule.updated', { schedule: updated });
            processed.push(updated);
          }
        } catch (err) {
          const canRetry = attempt <= (Number(job.maxRetries) || 0);
          const backoffMs = (Number(job.retryBaseMs) || 2000) * (2 ** (attempt - 1));
          const nextStatus = canRetry ? 'retry_wait' : 'failed';
          let webhookResult = null;
          if (!canRetry && job.webhook?.url) {
            webhookResult = await sendWebhookNotification({
              url: job.webhook.url,
              channel: job.webhook.channel,
              dryRun: job.webhook.dryRun,
              event: {
                title: job.title,
                status: 'failed',
                summary: err?.message || String(err),
              },
            }).catch((wErr) => ({ ok: false, error: wErr?.message || String(wErr) }));
          }
          const updated = await serialized(async () => {
            const arr = await listSchedules();
            const i = arr.findIndex((x) => x.id === id);
            if (i < 0) return null;
            arr[i] = {
              ...arr[i],
              status: nextStatus,
              lastError: err?.message || String(err),
              nextRunAt: canRetry ? new Date(Date.now() + backoffMs).toISOString() : arr[i].nextRunAt,
              webhookResult: webhookResult ?? arr[i].webhookResult,
              updatedAt: new Date().toISOString(),
            };
            await saveSchedules(arr);
            return arr[i];
          });
          if (updated) {
            emit?.('schedule.updated', { schedule: updated });
            processed.push(updated);
          }
        }
      }
      return { processed: processed.length, results: processed };
    } finally {
      running = false;
    }
  }

  function start() {
    if (timer || disposed) return;
    timer = setInterval(() => {
      void runDueOnce().catch(() => {});
    }, Math.max(1000, tickIntervalMs));
    timer.unref?.();
  }

  function dispose() {
    disposed = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    listSchedules,
    createSchedule,
    cancelSchedule,
    runDueOnce,
    start,
    dispose,
  };
}
