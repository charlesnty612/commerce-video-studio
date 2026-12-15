import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { normalizeWebhookChannel, sendWebhookNotification, validateWebhookUrl } from './webhook.mjs';

/**
 * v3.3 后台定时排队与指数退避重试调度器。
 * 支持定时发起 Autopilot 战役、批量矩阵或单项目渲染，失败自动退避重试，完成后触发 Webhook 通知。
 */

const RESTART_INTERRUPTED_ERROR = '服务重启导致任务中断';
const WAIT_TIMEOUT_ERROR = '等待任务完成超时，任务可能仍在后台运行';
const BATCH_POLL_MS = 200;
// 单项等待上限：与 batch.mjs 的单项超时一致，并给 8 镜等多镜作业（轮询上限 120 分钟）留足余量。
const BATCH_SINGLE_TIMEOUT_MS = 35 * 60 * 1000;
const BATCH_MULTI_TIMEOUT_MS = 130 * 60 * 1000;

async function atomicWriteJson(filePath, data) {
  const tmp = `${filePath}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await rename(tmp, filePath);
}

function hasFailedBatchItems(batch) {
  if (!batch) return false;
  if (Number(batch.failedCount) > 0) return true;
  return Array.isArray(batch.items) && batch.items.some((item) => item?.status === 'failed');
}

export function createScheduler({ dataDir, pipeline, batchManager, emit, tickIntervalMs = 15_000, maxConcurrent = 4 } = {}) {
  const schedulesPath = join(dataDir, 'schedules.json');
  let writeLock = Promise.resolve();
  let timer = null;
  let disposed = false;
  let recoveryPromise = null;
  const cancelledIds = new Set();
  const inFlight = new Set();
  const concurrencyLimit = Math.max(1, Math.round(Number(maxConcurrent)) || 4);

  function serialized(fn) {
    const next = writeLock.then(fn, fn);
    writeLock = next.then(() => {}, () => {});
    return next;
  }

  async function readSchedulesFromDisk() {
    try {
      const raw = await readFile(schedulesPath, 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  async function listSchedules() {
    if (recoveryPromise) await recoveryPromise;
    return readSchedulesFromDisk();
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
      const list = await readSchedulesFromDisk();
      const now = new Date().toISOString();
      const job = {
        id: `sch_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`,
        title: String(input.title || payload.productName || `定时任务 (${type})`).trim(),
        type,
        payload,
        status: 'scheduled', // scheduled | running | retry_wait | completed | failed | cancelled
        batchId: null,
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
      const list = await readSchedulesFromDisk();
      const idx = list.findIndex((j) => j.id === id);
      if (idx < 0) throw Object.assign(new Error('定时任务不存在'), { code: 'NOT_FOUND', status: 404 });
      const current = list[idx];
      // completed / failed 为不可撤销终态：不写盘、不改状态，也不加入 cancelledIds
      if (current.status === 'completed' || current.status === 'failed') {
        return current;
      }
      cancelledIds.add(id);
      if (current.status === 'cancelled') return current;
      list[idx] = { ...current, status: 'cancelled', updatedAt: new Date().toISOString() };
      await saveSchedules(list);
      emit?.('schedule.updated', { schedule: list[idx] });
      return list[idx];
    });
  }

  async function isCancelled(id) {
    const list = await readSchedulesFromDisk();
    const current = list.find((x) => x.id === id);
    return current?.status === 'cancelled';
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function waitTimeoutError() {
    return Object.assign(new Error(WAIT_TIMEOUT_ERROR), {
      code: 'SCHEDULE_WAIT_TIMEOUT',
      noRetry: true,
      timedOut: true,
    });
  }

  function createCancellationWatcher(id) {
    let stopped = false;
    let timer = null;
    let resolveCancelled;
    const promise = new Promise((resolve) => { resolveCancelled = resolve; });
    const tick = async () => {
      if (stopped) return;
      if (disposed) {
        resolveCancelled();
        return;
      }
      if (await isCancelled(id)) {
        resolveCancelled();
        return;
      }
      if (stopped) return;
      timer = setTimeout(tick, BATCH_POLL_MS);
      timer.unref?.();
    };
    void tick();
    return {
      promise,
      stop() {
        stopped = true;
        if (timer) clearTimeout(timer);
        timer = null;
      },
    };
  }

  async function executeTask(job, { shouldCancel } = {}) {
    const cancelled = () => (typeof shouldCancel === 'function' ? shouldCancel() : Promise.resolve(false));
    if (disposed) return { aborted: true };
    if (await cancelled()) return { cancelled: true };
    if (job.type === 'autopilot') {
      const res = await pipeline.runAutopilotCampaign(job.payload);
      // Autopilot 已真实创建项目并正常返回，属于已完成的外部副作用；dispose 时仍允许落盘 completed 防止重启后重复创建
      const firstId = res.items?.[0]?.projectId;
      return {
        summary: res.summary || `Autopilot 编排完成（${res.createdCount} 个项目）`,
        bundlePath: firstId ? `/api/projects/${firstId}/export-bundle` : null,
        allowFinalizeWhenDisposed: true,
      };
    }
    if (job.type === 'batch') {
      let batch = null;
      // 已有批次时只能在原批次上收尾/重试/轮询，绝不能在批次仍存在时新建整批
      if (job.batchId) {
        if (typeof batchManager?.getBatch !== 'function') {
          throw new Error('当前任务管理器不支持查询批次，无法复用已有批次');
        }
        // getBatch 读取异常不吞掉：让本次 attempt 失败重试，下次仍检查同一 batchId
        const existing = await batchManager.getBatch(job.batchId);
        if (existing) {
          if (existing.status === 'completed' || !hasFailedBatchItems(existing)) {
            // 批次已 completed，或仍在运行/正被外部手动重试：直接复用该批次
            batch = existing;
          } else if (typeof batchManager?.retryBatch === 'function') {
            if (disposed) return { aborted: true };
            try {
              batch = await batchManager.retryBatch(job.batchId);
              if (!batch) batch = await batchManager.getBatch(job.batchId);
            } catch (err) {
              // 仅批次已被删除（NOT_FOUND）才允许回退新建；无失败项等错误则重新读取同一批次继续轮询
              if (err?.code !== 'NOT_FOUND') batch = await batchManager.getBatch(job.batchId);
            }
          } else {
            batch = existing;
          }
        }
      }
      if (!batch) {
        if (disposed) return { aborted: true };
        batch = await batchManager.createBatch(job.payload);
        if (await cancelled()) return { cancelled: true };
        const createdBatchId = batch?.id;
        if (createdBatchId) {
          await serialized(async () => {
            const arr = await readSchedulesFromDisk();
            const i = arr.findIndex((x) => x.id === job.id);
            if (i < 0) return;
            if (arr[i].status !== 'running') return;
            if (arr[i].batchId === createdBatchId) return;
            arr[i] = { ...arr[i], batchId: createdBatchId, updatedAt: new Date().toISOString() };
            await saveSchedules(arr);
            emit?.('schedule.updated', { schedule: arr[i] });
          });
        }
        if (disposed) return { aborted: true };
      } else if (await cancelled()) {
        return { cancelled: true };
      }
      const perItemTimeoutMs = job.payload?.productionMode === 'multi_shot' ? BATCH_MULTI_TIMEOUT_MS : BATCH_SINGLE_TIMEOUT_MS;
      // 批量子任务按并发数排队执行，总等待上限按「剩余未完成项数 / 并发」估算，再留 30 分钟余量。
      const plannedCount = Math.max(1, Number(batch?.totalCount) || (Array.isArray(batch?.items) ? batch.items.length : 0) || 1);
      const completedBefore = Number(batch?.completedCount) || 0;
      const remainingCount = Math.max(1, plannedCount - completedBefore);
      const concurrency = Math.max(1, Math.min(4, Number(batch?.concurrency) || 2));
      const timeoutMs = perItemTimeoutMs * Math.ceil(remainingCount / concurrency) + 30 * 60 * 1000;
      const startedAt = Date.now();
      let latest = batch;
      for (;;) {
        if (disposed) return { aborted: true };
        if (await cancelled()) return { cancelled: true };
        const status = latest?.status;
        // 已处于终态（例如外部手动重试已完成）直接按该批次收尾，不再轮询
        if (status && status !== 'running' && status !== 'pending') break;
        const current = await batchManager.getBatch(batch.id);
        if (current) latest = current;
        const nextStatus = latest?.status;
        if (nextStatus && nextStatus !== 'running' && nextStatus !== 'pending') break;
        if (Date.now() - startedAt >= timeoutMs) {
          throw waitTimeoutError();
        }
        await sleep(BATCH_POLL_MS);
      }
      if (disposed) return { aborted: true };
      const title = latest.title || batch.title || batch.id;
      const completedCount = Number(latest.completedCount) || 0;
      const failedCount = Number(latest.failedCount) || 0;
      const totalCount = Number(latest.totalCount) || (Array.isArray(latest.items) ? latest.items.length : 0);
      if (latest.status !== 'completed') {
        throw new Error(`批量矩阵任务「${title}」执行失败（成功 ${completedCount} / 失败 ${failedCount} / 共 ${totalCount}）`);
      }
      return {
        summary: `批量矩阵任务「${title}」已完成（${completedCount}/${totalCount} 项）`,
        bundlePath: `/api/batches/${latest.id || batch.id}/export-bundle`,
      };
    }
    if (job.type === 'video') {
      const projectId = String(job.payload?.projectId || '').trim();
      if (!projectId) throw new Error('缺少 projectId');
      if (disposed) return { aborted: true };
      const vjob = await pipeline.startVideoGeneration(projectId, job.payload);
      if (!vjob?.id) throw new Error('视频生成任务启动失败：未返回任务 ID');
      if (await cancelled()) return { cancelled: true };
      if (disposed) return { aborted: true };
      if (typeof batchManager?.waitForJobTerminal !== 'function') {
        throw new Error('当前任务管理器不支持等待视频任务终态');
      }
      const watcher = createCancellationWatcher(job.id);
      let terminal;
      try {
        const waitPromise = Promise.resolve()
          .then(() => batchManager.waitForJobTerminal(vjob.id, {
            productionMode: job.payload?.productionMode === 'multi_shot' ? 'multi_shot' : 'single',
            shouldCancel: () => cancelledIds.has(job.id),
          }))
          .catch((err) => ({ status: 'failed', error: err?.message || String(err), timedOut: err?.timedOut === true }));
        terminal = await Promise.race([
          waitPromise,
          watcher.promise.then(() => ({ status: 'cancelled', cancelled: true })),
        ]);
      } finally {
        watcher.stop();
      }
      if (disposed) return { aborted: true };
      if (terminal?.cancelled || terminal?.status === 'cancelled') return { cancelled: true };
      if (terminal?.disposed) return { aborted: true };
      const terminalError = String(terminal?.error || '');
      // 仅认等待超时的结构化标记，避免把上游真实失败（文本含 timeout 或 status 为 timeout）误判为等待超时
      const timedOut = terminal?.timedOut === true;
      if (timedOut) throw waitTimeoutError();
      if (terminal?.status !== 'completed') {
        throw new Error(terminalError || `视频生成任务 ${vjob.id} 失败`);
      }
      const outputVideo = terminal.outputVideo || null;
      const outputRef = typeof outputVideo === 'string'
        ? outputVideo
        : (outputVideo && typeof outputVideo === 'object' ? (outputVideo.url || outputVideo.id || null) : null);
      return {
        summary: `视频生成任务 ${vjob.id} 已完成${outputRef ? `（成片：${outputRef}）` : ''}`,
        bundlePath: `/api/projects/${projectId}/export-bundle`,
      };
    }
    throw new Error(`不支持的任务类型: ${job.type}`);
  }

  async function sendWebhookAndBackfill(job, expectedStatus, event) {
    if (!job.webhook?.url) return null;
    let webhookResult;
    try {
      webhookResult = await sendWebhookNotification({
        url: job.webhook.url,
        channel: job.webhook.channel,
        dryRun: job.webhook.dryRun,
        event: { title: job.title, ...event },
      });
    } catch (err) {
      webhookResult = { ok: false, error: err?.message || String(err) };
    }
    const updated = await serialized(async () => {
      const arr = await readSchedulesFromDisk();
      const i = arr.findIndex((x) => x.id === job.id);
      if (i < 0) return null;
      if (arr[i].status !== expectedStatus) return null;
      arr[i] = {
        ...arr[i],
        webhookResult,
        updatedAt: new Date().toISOString(),
      };
      await saveSchedules(arr);
      return arr[i];
    });
    if (updated) emit?.('schedule.updated', { schedule: updated });
    return updated;
  }

  async function finalizeCompleted(job, outcome, { allowWhenDisposed = false } = {}) {
    if (disposed && !allowWhenDisposed) return null;
    const terminal = await serialized(async () => {
      const arr = await readSchedulesFromDisk();
      if (disposed && !allowWhenDisposed) return null;
      const i = arr.findIndex((x) => x.id === job.id);
      if (i < 0) return null;
      // 任务已被取消（状态不再是 running）则放弃写入
      if (arr[i].status !== 'running') return null;
      arr[i] = {
        ...arr[i],
        status: 'completed',
        lastError: null,
        resultSummary: outcome.summary,
        bundlePath: outcome.bundlePath,
        webhookResult: null,
        updatedAt: new Date().toISOString(),
      };
      await saveSchedules(arr);
      return arr[i];
    });
    if (!terminal) return null;
    emit?.('schedule.updated', { schedule: terminal });
    if (!job.webhook?.url || disposed) return terminal;
    const updated = await sendWebhookAndBackfill(job, 'completed', {
      status: 'completed',
      summary: outcome.summary,
      bundlePath: outcome.bundlePath,
    });
    return updated || terminal;
  }

  async function finalizeFailed(job, err, { baseNowMs, tickStartedReal }) {
    if (disposed) return null;
    const attempt = Number(job.attempts) || 0;
    const errMessage = err?.message || String(err);
    const noAutoRetry = Boolean(err?.noRetry || err?.timedOut || err?.code === 'SCHEDULE_WAIT_TIMEOUT');
    const canRetry = !noAutoRetry && attempt <= (Number(job.maxRetries) || 0);
    const backoffMs = (Number(job.retryBaseMs) || 2000) * (2 ** (attempt - 1));
    const nextStatus = canRetry ? 'retry_wait' : 'failed';
    // 重试时间锚定失败实际发生时刻，避免长任务运行超过退避时间后 nextRunAt 已过期
    const failedAtMs = baseNowMs + Math.max(0, Date.now() - tickStartedReal);
    const nextRunAt = new Date(failedAtMs + backoffMs).toISOString();
    const terminal = await serialized(async () => {
      const arr = await readSchedulesFromDisk();
      if (disposed) return null;
      const i = arr.findIndex((x) => x.id === job.id);
      if (i < 0) return null;
      // 任务已被取消（状态不再是 running）则放弃写入
      if (arr[i].status !== 'running') return null;
      arr[i] = {
        ...arr[i],
        status: nextStatus,
        lastError: errMessage,
        nextRunAt: canRetry ? nextRunAt : arr[i].nextRunAt,
        webhookResult: null,
        updatedAt: new Date().toISOString(),
      };
      await saveSchedules(arr);
      return arr[i];
    });
    if (!terminal) return null;
    emit?.('schedule.updated', { schedule: terminal });
    if (canRetry || !job.webhook?.url || disposed) return terminal;
    const updated = await sendWebhookAndBackfill(job, 'failed', {
      status: 'failed',
      summary: errMessage,
    });
    return updated || terminal;
  }

  /** 终态落盘失败时把任务回滚为可重试状态；回滚也失败则保持 running 留给下次启动恢复。 */
  async function rollbackRunningJob(job, reason) {
    const attempt = Math.max(1, Number(job.attempts) || 0);
    const backoffMs = (Number(job.retryBaseMs) || 2000) * (2 ** (attempt - 1));
    const nextRunAt = new Date(Date.now() + backoffMs).toISOString();
    try {
      const rolledBack = await serialized(async () => {
        const arr = await readSchedulesFromDisk();
        const i = arr.findIndex((x) => x.id === job.id);
        if (i < 0) return null;
        if (arr[i].status !== 'running') return null;
        arr[i] = {
          ...arr[i],
          status: 'retry_wait',
          lastError: reason,
          nextRunAt,
          updatedAt: new Date().toISOString(),
        };
        await saveSchedules(arr);
        return arr[i];
      });
      if (rolledBack) emit?.('schedule.updated', { schedule: rolledBack });
      return rolledBack;
    } catch {
      return null;
    }
  }

  async function runClaimedJob(job, ctx) {
    try {
      let outcome;
      let taskError = null;
      try {
        outcome = await executeTask(job, { shouldCancel: () => isCancelled(job.id) });
      } catch (err) {
        taskError = err;
      }
      const allowFinalizeWhenDisposed = outcome?.allowFinalizeWhenDisposed === true;
      // dispose 后不再提交终态、不再发送 Webhook，磁盘保持 running 由下次启动恢复；
      // 已完成且已产生外部副作用的 autopilot 结果为避免重启重复创建，仍允许落盘 completed
      if (disposed && !allowFinalizeWhenDisposed) return null;
      if (taskError) {
        if (taskError?.cancelled || taskError?.aborted) return null;
        try {
          return await finalizeFailed(job, taskError, ctx);
        } catch (err) {
          await rollbackRunningJob(job, `终态落盘失败：${err?.message || String(err)}`);
          throw err;
        }
      }
      if (outcome?.cancelled || outcome?.aborted) return null;
      try {
        return await finalizeCompleted(job, outcome, { allowWhenDisposed: allowFinalizeWhenDisposed });
      } catch (err) {
        await rollbackRunningJob(job, `终态落盘失败：${err?.message || String(err)}`);
        throw err;
      }
    } finally {
      inFlight.delete(job.id);
    }
  }

  async function runDueOnce({ nowMs = Date.now() } = {}) {
    const tickStartedReal = Date.now();
    if (recoveryPromise) await recoveryPromise;
    if (disposed) return { processed: 0, results: [] };
    const baseNowMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : tickStartedReal;
    const list = await readSchedulesFromDisk();
    const dueIds = list
      .filter((j) => (j.status === 'scheduled' || j.status === 'retry_wait') && Date.parse(j.nextRunAt || j.runAt) <= baseNowMs)
      .map((j) => j.id)
      .filter((id) => !inFlight.has(id));

    const claimedJobs = [];
    let claimError = null;
    for (const id of dueIds) {
      if (disposed) break;
      if (inFlight.size >= concurrencyLimit) break;
      try {
        const marked = await serialized(async () => {
          if (disposed) return null;
          if (inFlight.has(id) || inFlight.size >= concurrencyLimit) return null;
          const arr = await readSchedulesFromDisk();
          const i = arr.findIndex((x) => x.id === id);
          if (i < 0) return null;
          if (arr[i].status !== 'scheduled' && arr[i].status !== 'retry_wait') return null;
          const attempt = (Number(arr[i].attempts) || 0) + 1;
          arr[i] = { ...arr[i], status: 'running', attempts: attempt, updatedAt: new Date().toISOString() };
          inFlight.add(id);
          try {
            await saveSchedules(arr);
          } catch (err) {
            inFlight.delete(id);
            throw err;
          }
          return arr[i];
        });
        if (marked) claimedJobs.push(marked);
      } catch (err) {
        // 单个任务认领落盘失败：停止继续认领，已认领任务仍照常执行
        claimError = claimError || err;
        break;
      }
    }
    // 认领落盘期间已 dispose：不执行任务，释放并发槽，磁盘留在 running 供下次启动恢复
    if (disposed) {
      for (const job of claimedJobs) inFlight.delete(job.id);
      return { processed: 0, results: [] };
    }
    if (!claimedJobs.length) {
      if (claimError) throw claimError;
      return { processed: 0, results: [] };
    }

    const settled = await Promise.allSettled(
      claimedJobs.map((job) => runClaimedJob(job, { baseNowMs, tickStartedReal })),
    );
    const results = [];
    let firstError = null;
    for (const item of settled) {
      if (item.status === 'fulfilled') {
        if (item.value) results.push(item.value);
      } else if (!firstError) {
        firstError = item.reason;
      }
    }
    if (firstError) throw firstError;
    if (claimError) throw claimError;
    return { processed: results.length, results };
  }

  async function recoverInterruptedRunning() {
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const recovered = await serialized(async () => {
      const list = await readSchedulesFromDisk();
      const updatedJobs = [];
      for (let i = 0; i < list.length; i += 1) {
        const job = list[i];
        if (!job || job.status !== 'running') continue;
        const attempts = Math.max(1, Number(job.attempts) || 0);
        const maxRetries = Number(job.maxRetries) || 0;
        const canRetry = job.type === 'autopilot' && attempts <= maxRetries;
        list[i] = {
          ...job,
          status: canRetry ? 'retry_wait' : 'failed',
          lastError: RESTART_INTERRUPTED_ERROR,
          nextRunAt: canRetry ? nowIso : job.nextRunAt,
          updatedAt: nowIso,
        };
        updatedJobs.push(list[i]);
      }
      if (updatedJobs.length) await saveSchedules(list);
      return updatedJobs;
    });
    const refreshed = [];
    for (const schedule of recovered) {
      emit?.('schedule.updated', { schedule });
      let current = schedule;
      if (schedule.status === 'failed' && schedule.webhook?.url) {
        const updated = await sendWebhookAndBackfill(schedule, 'failed', {
          status: 'failed',
          summary: RESTART_INTERRUPTED_ERROR,
        });
        if (updated) current = updated;
      }
      refreshed.push(current);
    }
    return refreshed;
  }

  function start() {
    if (disposed) return recoveryPromise;
    if (!recoveryPromise) {
      recoveryPromise = recoverInterruptedRunning().catch(() => []);
    }
    if (!timer) {
      timer = setInterval(() => {
        void runDueOnce().catch(() => {});
      }, Math.max(1000, tickIntervalMs));
      timer.unref?.();
    }
    return recoveryPromise;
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
