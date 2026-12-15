import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createBatchManager } from '../miniapp/node/batch.mjs';
import { createScheduler } from '../miniapp/node/scheduler.mjs';
import { start } from '../miniapp/node/server.mjs';
import { assertWebhookUrlSafe, sendWebhookNotification, validateWebhookUrl } from '../miniapp/node/webhook.mjs';

const PLUGIN_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

async function withTempDir(prefix, fn) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function makeBaseSchedule(id, patch = {}) {
  const now = new Date().toISOString();
  return {
    id,
    title: id,
    type: 'autopilot',
    payload: {},
    status: 'scheduled',
    runAt: now,
    nextRunAt: now,
    attempts: 0,
    maxRetries: 0,
    retryBaseMs: 100,
    webhook: null,
    lastError: null,
    resultSummary: null,
    bundlePath: null,
    webhookResult: null,
    createdAt: now,
    updatedAt: now,
    ...patch,
  };
}

async function startHookServer() {
  const received = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      received.push({ url: req.url, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolveFn) => server.listen(0, '127.0.0.1', resolveFn));
  const url = `http://127.0.0.1:${server.address().port}/hook`;
  return {
    url,
    received,
    close: () => new Promise((resolveFn) => server.close(resolveFn)),
  };
}

/** 调度器内部 webhook 使用真实 fetch；测试本地 Hook 时通过环境变量逃生阀放行。 */
async function withPrivateWebhookAllowed(fn) {
  const prev = process.env.WEBHOOK_ALLOW_PRIVATE_HOSTS;
  process.env.WEBHOOK_ALLOW_PRIVATE_HOSTS = '1';
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.WEBHOOK_ALLOW_PRIVATE_HOSTS;
    else process.env.WEBHOOK_ALLOW_PRIVATE_HOSTS = prev;
  }
}

test('pr16 scheduler: 失败重试退避基于注入 nowMs，成功后写入真实结果与 Webhook', async () => {
  await withTempDir('cvs-pr16-sched-retry-', async (dataDir) => {
    let attemptNo = 0;
    const calls = [];
    const pipeline = {
      async runAutopilotCampaign(payload) {
        calls.push(payload);
        attemptNo += 1;
        if (attemptNo === 1) throw new Error('模拟首次失败');
        return {
          summary: 'Autopilot 编排完成（1 个项目）',
          createdCount: 1,
          items: [{ projectId: 'proj_ok' }],
        };
      },
    };
    const scheduler = createScheduler({ dataDir, pipeline, batchManager: {} });
    try {
      const base = 1_700_000_000_000;
      await scheduler.createSchedule({
        type: 'autopilot',
        title: '重试任务',
        runAt: new Date(base - 1000).toISOString(),
        maxRetries: 1,
        retryBaseMs: 100,
        payload: { productName: '测试商品' },
        webhook: {
          url: 'https://open.feishu.cn/open-apis/bot/v2/hook/demo',
          channel: 'feishu',
          dryRun: true,
        },
      });

      const first = await scheduler.runDueOnce({ nowMs: base });
      assert.equal(first.processed, 1);
      assert.equal(first.results[0].status, 'retry_wait');
      assert.equal(first.results[0].lastError, '模拟首次失败');
      assert.equal(first.results[0].attempts, 1);
      const firstNextRunAtMs = Date.parse(first.results[0].nextRunAt);
      assert.ok(firstNextRunAtMs >= base + 100, '退避不早于 base + retryBaseMs');
      assert.ok(firstNextRunAtMs < base + 100 + 2000, '退避应按失败实际发生时刻计算');

      const early = await scheduler.runDueOnce({ nowMs: firstNextRunAtMs - 1 });
      assert.equal(early.processed, 0);

      const second = await scheduler.runDueOnce({ nowMs: firstNextRunAtMs });
      assert.equal(second.processed, 1);
      assert.equal(second.results[0].status, 'completed');
      assert.equal(second.results[0].attempts, 2);
      assert.equal(second.results[0].lastError, null);
      assert.equal(second.results[0].resultSummary, 'Autopilot 编排完成（1 个项目）');
      assert.equal(second.results[0].bundlePath, '/api/projects/proj_ok/export-bundle');
      assert.equal(second.results[0].webhookResult?.ok, true);
      assert.equal(calls.length, 2);
    } finally {
      scheduler.dispose();
    }
  });
});

test('pr16 scheduler: 重试耗尽标记 failed 并触发失败 Webhook', async () => {
  await withTempDir('cvs-pr16-sched-fail-', async (dataDir) => {
    const pipeline = {
      async runAutopilotCampaign() {
        throw new Error('持续失败');
      },
    };
    const scheduler = createScheduler({ dataDir, pipeline, batchManager: {} });
    try {
      const base = 1_700_000_000_000;
      await scheduler.createSchedule({
        type: 'autopilot',
        title: '失败任务',
        runAt: new Date(base - 1000).toISOString(),
        maxRetries: 0,
        payload: { productName: '失败商品' },
        webhook: {
          url: 'https://open.feishu.cn/open-apis/bot/v2/hook/demo',
          channel: 'feishu',
          dryRun: true,
        },
      });
      const res = await scheduler.runDueOnce({ nowMs: base });
      assert.equal(res.processed, 1);
      assert.equal(res.results[0].status, 'failed');
      assert.equal(res.results[0].lastError, '持续失败');
      assert.equal(res.results[0].webhookResult?.ok, true);
      assert.equal(res.results[0].webhookResult?.payload?.content?.text.includes('状态：failed'), true);
    } finally {
      scheduler.dispose();
    }
  });
});

test('pr16 scheduler: running 期间取消优先，不覆盖 cancelled 且不发送 Webhook', async () => {
  await withTempDir('cvs-pr16-sched-cancel-', async (dataDir) => {
    await withPrivateWebhookAllowed(async () => {
      const hook = await startHookServer();
      let startedResolve;
      const started = new Promise((resolveFn) => { startedResolve = resolveFn; });
      let release;
      const pipeline = {
        runAutopilotCampaign() {
          startedResolve();
          return new Promise((resolveFn) => { release = resolveFn; });
        },
      };
      const scheduler = createScheduler({ dataDir, pipeline, batchManager: {} });
      try {
        const base = 1_700_000_000_000;
        const job = await scheduler.createSchedule({
          type: 'autopilot',
          title: '运行中取消任务',
          runAt: new Date(base - 1000).toISOString(),
          payload: {},
          webhook: { url: hook.url, channel: 'generic', dryRun: false },
        });
        const runPromise = scheduler.runDueOnce({ nowMs: base });
        await started;
        const cancelled = await scheduler.cancelSchedule(job.id);
        assert.equal(cancelled.status, 'cancelled');
        release({ summary: '本应完成', createdCount: 1, items: [{ projectId: 'proj_x' }] });
        const res = await runPromise;
        assert.equal(res.processed, 0);
        const [stored] = await scheduler.listSchedules();
        assert.equal(stored.status, 'cancelled');
        assert.equal(stored.resultSummary, null);
        assert.equal(stored.webhookResult, null);
        assert.equal(hook.received.length, 0);
      } finally {
        scheduler.dispose();
        await hook.close();
      }
    });
  });
});

test('pr16 scheduler: 取消后任务抛错也保持 cancelled，不触发失败重试或 Webhook', async () => {
  await withTempDir('cvs-pr16-sched-cancel-err-', async (dataDir) => {
    await withPrivateWebhookAllowed(async () => {
      const hook = await startHookServer();
      let startedResolve;
      const started = new Promise((resolveFn) => { startedResolve = resolveFn; });
      let rejectFn;
      const pipeline = {
        runAutopilotCampaign() {
          startedResolve();
          return new Promise((_resolve, reject) => { rejectFn = reject; });
        },
      };
      const scheduler = createScheduler({ dataDir, pipeline, batchManager: {} });
      try {
        const base = 1_700_000_000_000;
        const job = await scheduler.createSchedule({
          type: 'autopilot',
          title: '取消后报错任务',
          runAt: new Date(base - 1000).toISOString(),
          maxRetries: 0,
          payload: {},
          webhook: { url: hook.url, channel: 'generic', dryRun: false },
        });
        const runPromise = scheduler.runDueOnce({ nowMs: base });
        await started;
        await scheduler.cancelSchedule(job.id);
        rejectFn(new Error('取消后才失败'));
        const res = await runPromise;
        assert.equal(res.processed, 0);
        const [stored] = await scheduler.listSchedules();
        assert.equal(stored.status, 'cancelled');
        assert.equal(stored.lastError, null);
        assert.equal(hook.received.length, 0);
      } finally {
        scheduler.dispose();
        await hook.close();
      }
    });
  });
});

test('pr16 scheduler: batch 轮询 getBatch 等待终态，成功用真实统计，失败走重试/失败策略', async () => {
  await withTempDir('cvs-pr16-sched-batch-', async (dataDir) => {
    const states = new Map();
    const created = [];
    const batchManager = {
      async createBatch(payload) {
        const id = `batch_${created.length + 1}`;
        created.push({ id, payload });
        const batch = {
          id,
          title: payload?.title || `矩阵 ${id}`,
          status: 'running',
          totalCount: 3,
          completedCount: 0,
          failedCount: 0,
        };
        states.set(id, { ...batch, polls: 0 });
        return batch;
      },
      async getBatch(id) {
        const state = states.get(id);
        if (!state) return null;
        state.polls += 1;
        if (id === 'batch_1' && state.polls >= 2) {
          state.status = 'completed';
          state.completedCount = 3;
          state.failedCount = 0;
        }
        if (id === 'batch_2' && state.polls >= 1) {
          state.status = 'failed';
          state.completedCount = 1;
          state.failedCount = 2;
        }
        return { ...state };
      },
    };
    const scheduler = createScheduler({ dataDir, pipeline: {}, batchManager });
    try {
      const base = 1_700_000_000_000;
      await scheduler.createSchedule({
        type: 'batch',
        title: '成功矩阵',
        runAt: new Date(base - 1000).toISOString(),
        maxRetries: 0,
        payload: { title: '成功矩阵', productName: '商品A' },
      });
      const okRes = await scheduler.runDueOnce({ nowMs: base });
      assert.equal(okRes.processed, 1);
      assert.equal(okRes.results[0].status, 'completed');
      assert.ok(okRes.results[0].resultSummary.includes('成功矩阵'));
      assert.ok(okRes.results[0].resultSummary.includes('3/3'));
      assert.equal(okRes.results[0].bundlePath, '/api/batches/batch_1/export-bundle');
      assert.ok(states.get('batch_1').polls >= 2, '应轮询直到终态');

      await scheduler.createSchedule({
        type: 'batch',
        title: '失败矩阵',
        runAt: new Date(base + 500).toISOString(),
        maxRetries: 1,
        retryBaseMs: 100,
        payload: { title: '失败矩阵' },
      });
      const failRes = await scheduler.runDueOnce({ nowMs: base + 1000 });
      assert.equal(failRes.processed, 1);
      assert.equal(failRes.results[0].status, 'retry_wait');
      assert.equal(failRes.results[0].attempts, 1);
      assert.ok(failRes.results[0].lastError.includes('执行失败'));
      const failRetryAtMs = Date.parse(failRes.results[0].nextRunAt);
      assert.ok(failRetryAtMs >= base + 1000 + 100, '退避应基于失败发生时刻');
      assert.ok(failRetryAtMs < base + 1000 + 100 + 2000);
    } finally {
      scheduler.dispose();
    }
  });
});

test('pr16 scheduler: batch 等待期间取消会停止轮询并退出', async () => {
  await withTempDir('cvs-pr16-sched-batch-cancel-', async (dataDir) => {
    let pollingStarted;
    const started = new Promise((resolveFn) => { pollingStarted = resolveFn; });
    let polls = 0;
    const batchManager = {
      async createBatch() {
        return { id: 'batch_cancel', title: '取消矩阵', status: 'running', totalCount: 1 };
      },
      async getBatch(id) {
        polls += 1;
        pollingStarted();
        return { id, title: '取消矩阵', status: 'running', totalCount: 1 };
      },
    };
    const scheduler = createScheduler({ dataDir, pipeline: {}, batchManager });
    try {
      const base = 1_700_000_000_000;
      const job = await scheduler.createSchedule({
        type: 'batch',
        title: '等待取消矩阵',
        runAt: new Date(base - 1000).toISOString(),
        payload: {},
      });
      const runPromise = scheduler.runDueOnce({ nowMs: base });
      await started;
      await scheduler.cancelSchedule(job.id);
      const res = await runPromise;
      assert.equal(res.processed, 0);
      const [stored] = await scheduler.listSchedules();
      assert.equal(stored.status, 'cancelled');
      assert.ok(polls >= 1);
    } finally {
      scheduler.dispose();
    }
  });
});

test('pr16 scheduler: video 等待作业终态，失败按重试策略处理并用真实结果通知', async () => {
  await withTempDir('cvs-pr16-sched-video-', async (dataDir) => {
    const startedJobs = [];
    const waitCalls = [];
    let waitCount = 0;
    const pipeline = {
      async startVideoGeneration(projectId, payload) {
        startedJobs.push({ projectId, payload });
        return { id: `job_v_${startedJobs.length}`, status: 'running' };
      },
    };
    const batchManager = {
      async waitForJobTerminal(jobId, options = {}) {
        waitCalls.push({ jobId, options });
        waitCount += 1;
        if (waitCount === 1) return { status: 'failed', error: '上游视频生成失败' };
        return { status: 'completed', outputVideo: '/api/media/out_1.mp4' };
      },
    };
    const scheduler = createScheduler({ dataDir, pipeline, batchManager });
    try {
      const base = 1_700_000_000_000;
      await scheduler.createSchedule({
        type: 'video',
        title: '视频任务',
        runAt: new Date(base - 1000).toISOString(),
        maxRetries: 1,
        retryBaseMs: 100,
        payload: { projectId: 'proj_video', productionMode: 'multi_shot' },
        webhook: {
          url: 'https://open.feishu.cn/open-apis/bot/v2/hook/demo',
          channel: 'feishu',
          dryRun: true,
        },
      });
      const first = await scheduler.runDueOnce({ nowMs: base });
      assert.equal(first.processed, 1);
      assert.equal(first.results[0].status, 'retry_wait');
      assert.equal(first.results[0].lastError, '上游视频生成失败');
      assert.equal(waitCalls.length, 1);
      assert.equal(waitCalls[0].jobId, 'job_v_1');
      assert.equal(waitCalls[0].options.productionMode, 'multi_shot');
      assert.equal(typeof waitCalls[0].options.shouldCancel, 'function');
      assert.equal(waitCalls[0].options.shouldCancel(), false);

      const videoRetryAtMs = Date.parse(first.results[0].nextRunAt);
      assert.ok(videoRetryAtMs >= base + 100);
      const second = await scheduler.runDueOnce({ nowMs: videoRetryAtMs });
      assert.equal(second.processed, 1);
      assert.equal(second.results[0].status, 'completed');
      assert.equal(second.results[0].attempts, 2);
      assert.ok(second.results[0].resultSummary.includes('job_v_2'));
      assert.ok(second.results[0].resultSummary.includes('/api/media/out_1.mp4'));
      assert.equal(second.results[0].bundlePath, '/api/projects/proj_video/export-bundle');
      assert.equal(second.results[0].webhookResult?.ok, true);
      assert.equal(startedJobs.length, 2);
    } finally {
      scheduler.dispose();
    }
  });
});

test('pr16 scheduler: video 等待超时标记 failed 且不自动重试', async () => {
  await withTempDir('cvs-pr16-sched-video-timeout-', async (dataDir) => {
    let calls = 0;
    const pipeline = {
      async startVideoGeneration() {
        calls += 1;
        return { id: `job_timeout_${calls}`, status: 'running' };
      },
    };
    const batchManager = {
      async waitForJobTerminal() {
        return { status: 'failed', timedOut: true, error: '批量子任务等待超时' };
      },
    };
    const scheduler = createScheduler({ dataDir, pipeline, batchManager });
    try {
      const base = 1_700_000_000_000;
      await scheduler.createSchedule({
        type: 'video',
        title: '超时视频任务',
        runAt: new Date(base - 1000).toISOString(),
        maxRetries: 3,
        retryBaseMs: 100,
        payload: { projectId: 'proj_timeout' },
      });
      const res = await scheduler.runDueOnce({ nowMs: base });
      assert.equal(res.processed, 1);
      assert.equal(res.results[0].status, 'failed');
      assert.equal(res.results[0].attempts, 1);
      assert.equal(res.results[0].lastError, '等待任务完成超时，任务可能仍在后台运行');
      assert.equal(calls, 1);

      // 真实任务错误文本含 timeout 不得被误判为等待超时，应按 maxRetries 重试并保留原始错误
      await scheduler.createSchedule({
        type: 'video',
        title: '真实错误视频任务',
        runAt: new Date(base + 500).toISOString(),
        maxRetries: 2,
        retryBaseMs: 100,
        payload: { projectId: 'proj_timeout_2' },
      });
      batchManager.waitForJobTerminal = async () => ({
        status: 'failed',
        error: 'provider timeout after 30s',
      });
      const res2 = await scheduler.runDueOnce({ nowMs: base + 1000 });
      assert.equal(res2.processed, 1);
      assert.equal(res2.results[0].status, 'retry_wait');
      assert.equal(res2.results[0].attempts, 1);
      assert.equal(res2.results[0].lastError, 'provider timeout after 30s');
    } finally {
      scheduler.dispose();
    }
  });
});

test('pr16 scheduler: video 等待期间取消会停止等待并保持 cancelled', async () => {
  await withTempDir('cvs-pr16-sched-video-cancel-', async (dataDir) => {
    let waitStarted;
    const started = new Promise((resolveFn) => { waitStarted = resolveFn; });
    const pipeline = {
      async startVideoGeneration() {
        return { id: 'job_cancel_wait', status: 'running' };
      },
    };
    const batchManager = {
      async waitForJobTerminal() {
        waitStarted();
        // 故意忽略 shouldCancel 且永不 resolve，验证调度器自身也会轮询取消状态退出
        return new Promise(() => {});
      },
    };
    const scheduler = createScheduler({ dataDir, pipeline, batchManager });
    try {
      const base = 1_700_000_000_000;
      const job = await scheduler.createSchedule({
        type: 'video',
        title: '等待取消视频任务',
        runAt: new Date(base - 1000).toISOString(),
        payload: { projectId: 'proj_cancel_video' },
      });
      const runPromise = scheduler.runDueOnce({ nowMs: base });
      await started;
      await scheduler.cancelSchedule(job.id);
      const res = await runPromise;
      assert.equal(res.processed, 0);
      const [stored] = await scheduler.listSchedules();
      assert.equal(stored.status, 'cancelled');
    } finally {
      scheduler.dispose();
    }
  });
});

test('pr16 scheduler: start() 重启恢复遗留 running 任务', async () => {
  await withTempDir('cvs-pr16-sched-restart-', async (dataDir) => {
    const now = Date.now();
    const past = new Date(now - 5000).toISOString();
    const future = new Date(now + 3600_000).toISOString();
    const jobs = [
      makeBaseSchedule('sch_auto_retry', {
        type: 'autopilot',
        status: 'running',
        runAt: past,
        nextRunAt: past,
        attempts: 1,
        maxRetries: 2,
        retryBaseMs: 100,
      }),
      makeBaseSchedule('sch_auto_dead', {
        type: 'autopilot',
        status: 'running',
        runAt: past,
        nextRunAt: past,
        attempts: 3,
        maxRetries: 2,
        retryBaseMs: 100,
      }),
      makeBaseSchedule('sch_video', {
        type: 'video',
        status: 'running',
        runAt: past,
        nextRunAt: past,
        attempts: 1,
        maxRetries: 3,
        retryBaseMs: 100,
        payload: { projectId: 'proj_restart' },
      }),
      makeBaseSchedule('sch_batch', {
        type: 'batch',
        status: 'running',
        runAt: past,
        nextRunAt: past,
        attempts: 1,
        maxRetries: 3,
        retryBaseMs: 100,
        payload: {},
      }),
      makeBaseSchedule('sch_future', {
        type: 'autopilot',
        status: 'scheduled',
        runAt: future,
        nextRunAt: future,
        payload: {},
      }),
    ];
    await writeFile(join(dataDir, 'schedules.json'), `${JSON.stringify(jobs, null, 2)}\n`, 'utf8');

    const calls = [];
    const pipeline = {
      async runAutopilotCampaign() {
        calls.push('autopilot');
        return { summary: '恢复后重试成功', createdCount: 1, items: [{ projectId: 'proj_retry' }] };
      },
    };
    const scheduler = createScheduler({ dataDir, pipeline, batchManager: {} });
    try {
      await scheduler.start();
      const list = await scheduler.listSchedules();
      const byId = new Map(list.map((j) => [j.id, j]));
      const autoRetry = byId.get('sch_auto_retry');
      assert.equal(autoRetry.status, 'retry_wait');
      assert.equal(autoRetry.lastError, '服务重启导致任务中断');
      assert.equal(autoRetry.attempts, 1);
      assert.equal(Number.isFinite(Date.parse(autoRetry.nextRunAt)), true);
      assert.ok(Date.parse(autoRetry.nextRunAt) <= Date.now());

      for (const id of ['sch_auto_dead', 'sch_video', 'sch_batch']) {
        const item = byId.get(id);
        assert.equal(item.status, 'failed', `${id} 应为 failed`);
        assert.equal(item.lastError, '服务重启导致任务中断');
      }
      assert.equal(byId.get('sch_future').status, 'scheduled');

      const tick = await scheduler.runDueOnce({ nowMs: Date.parse(autoRetry.nextRunAt) });
      assert.equal(tick.processed, 1);
      assert.equal(tick.results[0].id, 'sch_auto_retry');
      assert.equal(tick.results[0].status, 'completed');
      assert.equal(tick.results[0].attempts, 2);
      assert.deepEqual(calls, ['autopilot']);
    } finally {
      scheduler.dispose();
    }
  });
});

test('pr16 scheduler: A2 完成终态先落盘，Webhook 发送期间取消被拒且终态保持 completed', async () => {
  await withTempDir('cvs-pr16-sched-a2-', async (dataDir) => {
    await withPrivateWebhookAllowed(async () => {
      let hookReceivedResolve;
      const hookReceived = new Promise((resolveFn) => { hookReceivedResolve = resolveFn; });
      let releaseHook;
      const hookRelease = new Promise((resolveFn) => { releaseHook = resolveFn; });
      const received = [];
      const server = createServer((req, res) => {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
          received.push(Buffer.concat(chunks).toString('utf8'));
          hookReceivedResolve();
          void hookRelease.then(() => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end('{"ok":true}');
          });
        });
      });
      await new Promise((resolveFn) => server.listen(0, '127.0.0.1', resolveFn));
      const hookUrl = `http://127.0.0.1:${server.address().port}/hook`;
      const pipeline = {
        async runAutopilotCampaign() {
          return { summary: '完成摘要', createdCount: 1, items: [{ projectId: 'proj_a2' }] };
        },
      };
      const scheduler = createScheduler({ dataDir, pipeline, batchManager: {} });
      try {
        const base = 1_700_000_000_000;
        const job = await scheduler.createSchedule({
          type: 'autopilot',
          title: '发送期间取消',
          runAt: new Date(base - 1000).toISOString(),
          maxRetries: 0,
          payload: {},
          webhook: { url: hookUrl, channel: 'generic', dryRun: false },
        });
        const runPromise = scheduler.runDueOnce({ nowMs: base });
        await hookReceived;
        // 终态已在发送 Webhook 之前落盘
        const [duringSend] = await scheduler.listSchedules();
        assert.equal(duringSend.status, 'completed');
        assert.equal(duringSend.webhookResult, null);
        const cancelRes = await scheduler.cancelSchedule(job.id);
        assert.equal(cancelRes.status, 'completed');
        releaseHook();
        const res = await runPromise;
        assert.equal(res.processed, 1);
        assert.equal(res.results[0].status, 'completed');
        assert.equal(res.results[0].webhookResult?.ok, true);
        const [stored] = await scheduler.listSchedules();
        assert.equal(stored.status, 'completed');
        assert.equal(stored.webhookResult?.ok, true);
        assert.equal(received.length, 1);
        assert.ok(received[0].includes('completed'));
      } finally {
        scheduler.dispose();
        releaseHook?.();
        await new Promise((resolveFn) => server.close(resolveFn));
      }
    });
  });
});

/** 仅在写入 schedules.json 时按调用序号注入失败/回调，用于覆盖认领与终态落盘的异常路径。 */
function patchScheduleSaveFailure(shouldFail, onSave) {
  const original = JSON.stringify;
  let saveCalls = 0;
  JSON.stringify = function patchedStringify(value, ...rest) {
    if (Array.isArray(value) && value.some((item) => item && typeof item === 'object' && 'nextRunAt' in item && 'webhookResult' in item)) {
      saveCalls += 1;
      if (typeof onSave === 'function') onSave(saveCalls);
      if (shouldFail(saveCalls)) {
        throw new Error(`模拟 schedules.json 落盘失败（第 ${saveCalls} 次）`);
      }
    }
    return original.call(JSON, value, ...rest);
  };
  return {
    get calls() { return saveCalls; },
    restore() { JSON.stringify = original; },
  };
}

test('pr16 scheduler: T1 batchId 存在但无 failed 子项时只轮询原批次，不 createBatch', async () => {
  await withTempDir('cvs-pr16-t1-nofailed-', async (dataDir) => {
    const nowIso = new Date(Date.now() - 5000).toISOString();
    await writeFile(join(dataDir, 'schedules.json'), `${JSON.stringify([
      makeBaseSchedule('sch_t1_nofailed', {
        type: 'batch',
        status: 'retry_wait',
        batchId: 'batch_t1_nofailed',
        runAt: nowIso,
        nextRunAt: nowIso,
        attempts: 1,
        maxRetries: 2,
        payload: { title: '复用矩阵' },
      }),
    ], null, 2)}\n`, 'utf8');
    let createCalls = 0;
    let retryCalls = 0;
    let pollCalls = 0;
    const batchManager = {
      async createBatch() {
        createCalls += 1;
        return { id: 'batch_new', title: '不应新建', status: 'completed', totalCount: 1, completedCount: 1, failedCount: 0 };
      },
      async retryBatch() {
        retryCalls += 1;
        return null;
      },
      async getBatch(id) {
        assert.equal(id, 'batch_t1_nofailed');
        pollCalls += 1;
        if (pollCalls < 2) {
          return {
            id,
            title: '复用矩阵',
            status: 'running',
            totalCount: 2,
            completedCount: 1,
            failedCount: 0,
            concurrency: 2,
            items: [{ itemId: 'a', status: 'completed' }, { itemId: 'b', status: 'running' }],
          };
        }
        return {
          id,
          title: '复用矩阵',
          status: 'completed',
          totalCount: 2,
          completedCount: 2,
          failedCount: 0,
          items: [{ itemId: 'a', status: 'completed' }, { itemId: 'b', status: 'completed' }],
        };
      },
    };
    const scheduler = createScheduler({ dataDir, pipeline: {}, batchManager });
    try {
      const res = await scheduler.runDueOnce();
      assert.equal(res.processed, 1);
      assert.equal(res.results[0].status, 'completed');
      assert.equal(res.results[0].attempts, 2);
      assert.equal(res.results[0].batchId, 'batch_t1_nofailed');
      assert.ok(res.results[0].resultSummary.includes('2/2'));
      assert.equal(res.results[0].bundlePath, '/api/batches/batch_t1_nofailed/export-bundle');
      assert.equal(createCalls, 0, '已有批次存在时不得新建批次');
      assert.equal(retryCalls, 0, '无 failed 子项时不应调用 retryBatch');
      assert.equal(pollCalls, 2);
    } finally {
      scheduler.dispose();
    }
  });
});

test('pr16 scheduler: T1 retryBatch 抛 INVALID_ARGUMENTS 时重新读取同一批次继续轮询', async () => {
  await withTempDir('cvs-pr16-t1-invalid-', async (dataDir) => {
    const nowIso = new Date(Date.now() - 5000).toISOString();
    await writeFile(join(dataDir, 'schedules.json'), `${JSON.stringify([
      makeBaseSchedule('sch_t1_invalid', {
        type: 'batch',
        status: 'retry_wait',
        batchId: 'batch_t1_invalid',
        runAt: nowIso,
        nextRunAt: nowIso,
        attempts: 1,
        maxRetries: 2,
        payload: { title: '并发重试矩阵' },
      }),
    ], null, 2)}\n`, 'utf8');
    let createCalls = 0;
    let retryCalls = 0;
    let getCalls = 0;
    const batchManager = {
      async createBatch() {
        createCalls += 1;
        return { id: 'batch_new', status: 'completed', totalCount: 1, completedCount: 1, failedCount: 0 };
      },
      async getBatch(id) {
        getCalls += 1;
        if (getCalls === 1) {
          return {
            id,
            title: '并发重试矩阵',
            status: 'partial_failed',
            totalCount: 2,
            completedCount: 1,
            failedCount: 1,
            items: [{ itemId: 'a', status: 'completed' }, { itemId: 'b', status: 'failed' }],
          };
        }
        return {
          id,
          title: '并发重试矩阵',
          status: 'completed',
          totalCount: 2,
          completedCount: 2,
          failedCount: 0,
          items: [{ itemId: 'a', status: 'completed' }, { itemId: 'b', status: 'completed' }],
        };
      },
      async retryBatch(batchId) {
        assert.equal(batchId, 'batch_t1_invalid');
        retryCalls += 1;
        // 模拟外部刚完成手动重试，失败项已被消化
        throw Object.assign(new Error('当前批次没有可重试的失败项'), { code: 'INVALID_ARGUMENTS', status: 400 });
      },
    };
    const scheduler = createScheduler({ dataDir, pipeline: {}, batchManager });
    try {
      const res = await scheduler.runDueOnce();
      assert.equal(res.processed, 1);
      assert.equal(res.results[0].status, 'completed');
      assert.ok(res.results[0].resultSummary.includes('2/2'));
      assert.equal(res.results[0].bundlePath, '/api/batches/batch_t1_invalid/export-bundle');
      assert.equal(createCalls, 0, 'INVALID_ARGUMENTS 不得回退为新建批次');
      assert.equal(retryCalls, 1);
      assert.equal(getCalls, 2, 'retryBatch 失败后应重新 getBatch 同一批次');
    } finally {
      scheduler.dispose();
    }
  });
});

test('pr16 scheduler: T1 外部手动重试完成后按原批次 completed 直接收尾', async () => {
  await withTempDir('cvs-pr16-t1-external-', async (dataDir) => {
    const nowIso = new Date(Date.now() - 5000).toISOString();
    await writeFile(join(dataDir, 'schedules.json'), `${JSON.stringify([
      makeBaseSchedule('sch_t1_external', {
        type: 'batch',
        status: 'retry_wait',
        batchId: 'batch_t1_external',
        runAt: nowIso,
        nextRunAt: nowIso,
        attempts: 1,
        maxRetries: 2,
        payload: { title: '外部完成矩阵' },
      }),
    ], null, 2)}\n`, 'utf8');
    let createCalls = 0;
    let retryCalls = 0;
    let getCalls = 0;
    const batchManager = {
      async createBatch() {
        createCalls += 1;
        return { id: 'batch_new', status: 'completed', totalCount: 1, completedCount: 1, failedCount: 0 };
      },
      async retryBatch() {
        retryCalls += 1;
        return null;
      },
      async getBatch(id) {
        getCalls += 1;
        return {
          id,
          title: '外部完成矩阵',
          status: 'completed',
          totalCount: 3,
          completedCount: 3,
          failedCount: 0,
          items: [
            { itemId: 'a', status: 'completed' },
            { itemId: 'b', status: 'completed' },
            { itemId: 'c', status: 'completed' },
          ],
        };
      },
    };
    const scheduler = createScheduler({ dataDir, pipeline: {}, batchManager });
    try {
      const res = await scheduler.runDueOnce();
      assert.equal(res.processed, 1);
      assert.equal(res.results[0].status, 'completed');
      assert.equal(res.results[0].batchId, 'batch_t1_external');
      assert.ok(res.results[0].resultSummary.includes('外部完成矩阵'));
      assert.ok(res.results[0].resultSummary.includes('3/3'));
      assert.equal(res.results[0].bundlePath, '/api/batches/batch_t1_external/export-bundle');
      assert.equal(createCalls, 0);
      assert.equal(retryCalls, 0);
      assert.equal(getCalls, 1, '已完成批次无需继续轮询');
    } finally {
      scheduler.dispose();
    }
  });
});

test('pr16 scheduler: T1 getBatch 读取抛错时本次失败重试且不新建批次', async () => {
  await withTempDir('cvs-pr16-t1-geterr-', async (dataDir) => {
    const nowIso = new Date(Date.now() - 5000).toISOString();
    await writeFile(join(dataDir, 'schedules.json'), `${JSON.stringify([
      makeBaseSchedule('sch_t1_geterr', {
        type: 'batch',
        status: 'retry_wait',
        batchId: 'batch_t1_geterr',
        runAt: nowIso,
        nextRunAt: nowIso,
        attempts: 0,
        maxRetries: 1,
        retryBaseMs: 100,
        payload: { title: '读取异常矩阵' },
      }),
    ], null, 2)}\n`, 'utf8');
    let createCalls = 0;
    let getCalls = 0;
    let failGet = true;
    const batchManager = {
      async createBatch() {
        createCalls += 1;
        return { id: 'batch_new', status: 'completed', totalCount: 1, completedCount: 1, failedCount: 0 };
      },
      async getBatch(id) {
        getCalls += 1;
        if (failGet) throw new Error('模拟读取批次失败');
        return { id, title: '读取异常矩阵', status: 'completed', totalCount: 1, completedCount: 1, failedCount: 0 };
      },
    };
    const scheduler = createScheduler({ dataDir, pipeline: {}, batchManager });
    try {
      const first = await scheduler.runDueOnce();
      assert.equal(first.processed, 1);
      assert.equal(first.results[0].status, 'retry_wait');
      assert.equal(first.results[0].attempts, 1);
      assert.equal(first.results[0].lastError, '模拟读取批次失败');
      assert.equal(first.results[0].batchId, 'batch_t1_geterr');
      assert.equal(createCalls, 0, 'getBatch 抛错绝不能当作批次不存在而新建');

      failGet = false;
      const second = await scheduler.runDueOnce({ nowMs: Date.parse(first.results[0].nextRunAt) });
      assert.equal(second.processed, 1);
      assert.equal(second.results[0].status, 'completed');
      assert.equal(second.results[0].attempts, 2);
      assert.equal(createCalls, 0);
      assert.ok(getCalls >= 2);
    } finally {
      scheduler.dispose();
    }
  });
});

test('pr16 scheduler: T1 getBatch 明确返回 null 时才回退 createBatch', async () => {
  await withTempDir('cvs-pr16-t1-deleted-', async (dataDir) => {
    const nowIso = new Date(Date.now() - 5000).toISOString();
    await writeFile(join(dataDir, 'schedules.json'), `${JSON.stringify([
      makeBaseSchedule('sch_t1_deleted', {
        type: 'batch',
        status: 'retry_wait',
        batchId: 'batch_gone',
        runAt: nowIso,
        nextRunAt: nowIso,
        attempts: 0,
        maxRetries: 1,
        retryBaseMs: 100,
        payload: { title: '重建矩阵' },
      }),
    ], null, 2)}\n`, 'utf8');
    let createCalls = 0;
    const batchManager = {
      async getBatch(id) {
        if (id === 'batch_gone') return null;
        return { id, title: '重建矩阵', status: 'completed', totalCount: 1, completedCount: 1, failedCount: 0 };
      },
      async createBatch(payload) {
        createCalls += 1;
        return { id: 'batch_recreated', title: payload.title, status: 'running', totalCount: 1, completedCount: 0, failedCount: 0 };
      },
    };
    const scheduler = createScheduler({ dataDir, pipeline: {}, batchManager });
    try {
      const res = await scheduler.runDueOnce();
      assert.equal(res.processed, 1);
      assert.equal(res.results[0].status, 'completed');
      assert.equal(res.results[0].batchId, 'batch_recreated');
      assert.equal(res.results[0].bundlePath, '/api/batches/batch_recreated/export-bundle');
      assert.equal(createCalls, 1, '批次确实不存在时允许新建');
    } finally {
      scheduler.dispose();
    }
  });
});

test('pr16 scheduler: T2 failed 终态不可撤销，cancelSchedule 原样返回且不写盘', async () => {
  await withTempDir('cvs-pr16-t2-failed-', async (dataDir) => {
    const pipeline = {
      async runAutopilotCampaign() {
        throw new Error('失败任务');
      },
    };
    const scheduler = createScheduler({ dataDir, pipeline, batchManager: {} });
    try {
      const base = 1_700_000_000_000;
      const job = await scheduler.createSchedule({
        type: 'autopilot',
        title: '已失败任务',
        runAt: new Date(base - 1000).toISOString(),
        maxRetries: 0,
        payload: {},
      });
      const res = await scheduler.runDueOnce({ nowMs: base });
      assert.equal(res.results[0].status, 'failed');
      const rawBefore = await readFile(join(dataDir, 'schedules.json'), 'utf8');
      const cancelled = await scheduler.cancelSchedule(job.id);
      assert.equal(cancelled.status, 'failed');
      assert.equal(cancelled.updatedAt, res.results[0].updatedAt);
      const rawAfter = await readFile(join(dataDir, 'schedules.json'), 'utf8');
      assert.equal(rawAfter, rawBefore, 'failed 终态取消不应写盘');
    } finally {
      scheduler.dispose();
    }
  });
});

test('pr16 scheduler: T2 failed Webhook 发送期间取消被拒且终态保持 failed', async () => {
  await withTempDir('cvs-pr16-t2-webhook-', async (dataDir) => {
    await withPrivateWebhookAllowed(async () => {
      let hookReceivedResolve;
      const hookReceived = new Promise((resolveFn) => { hookReceivedResolve = resolveFn; });
      let releaseHook;
      const hookRelease = new Promise((resolveFn) => { releaseHook = resolveFn; });
      const received = [];
      const server = createServer((req, res) => {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
          received.push(Buffer.concat(chunks).toString('utf8'));
          hookReceivedResolve();
          void hookRelease.then(() => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end('{"ok":true}');
          });
        });
      });
      await new Promise((resolveFn) => server.listen(0, '127.0.0.1', resolveFn));
      const hookUrl = `http://127.0.0.1:${server.address().port}/hook`;
      const pipeline = {
        async runAutopilotCampaign() {
          throw new Error('失败原因');
        },
      };
      const scheduler = createScheduler({ dataDir, pipeline, batchManager: {} });
      try {
        const base = 1_700_000_000_000;
        const job = await scheduler.createSchedule({
          type: 'autopilot',
          title: '失败发送期间取消',
          runAt: new Date(base - 1000).toISOString(),
          maxRetries: 0,
          payload: {},
          webhook: { url: hookUrl, channel: 'generic', dryRun: false },
        });
        const runPromise = scheduler.runDueOnce({ nowMs: base });
        await hookReceived;
        const [duringSend] = await scheduler.listSchedules();
        assert.equal(duringSend.status, 'failed');
        assert.equal(duringSend.lastError, '失败原因');
        assert.equal(duringSend.webhookResult, null);
        const rawBefore = await readFile(join(dataDir, 'schedules.json'), 'utf8');
        const cancelRes = await scheduler.cancelSchedule(job.id);
        assert.equal(cancelRes.status, 'failed');
        const rawAfter = await readFile(join(dataDir, 'schedules.json'), 'utf8');
        assert.equal(rawAfter, rawBefore, '发送期间取消 failed 任务不应篡改终态');
        releaseHook();
        const res = await runPromise;
        assert.equal(res.processed, 1);
        assert.equal(res.results[0].status, 'failed');
        assert.equal(res.results[0].webhookResult?.ok, true);
        const [stored] = await scheduler.listSchedules();
        assert.equal(stored.status, 'failed');
        assert.equal(stored.webhookResult?.ok, true);
        assert.equal(received.length, 1);
        assert.ok(received[0].includes('failed'));
      } finally {
        scheduler.dispose();
        releaseHook?.();
        await new Promise((resolveFn) => server.close(resolveFn));
      }
    });
  });
});

test('pr16 scheduler: T3 第 2 个任务认领落盘失败时第 1 个已认领任务仍执行且并发槽释放', async () => {
  await withTempDir('cvs-pr16-t3-claim-', async (dataDir) => {
    const nowIso = new Date(Date.now() - 5000).toISOString();
    const jobs = [
      makeBaseSchedule('sch_t3_a', { type: 'autopilot', runAt: nowIso, nextRunAt: nowIso, payload: { productName: 'A' } }),
      makeBaseSchedule('sch_t3_b', { type: 'autopilot', runAt: nowIso, nextRunAt: nowIso, payload: { productName: 'B' } }),
      makeBaseSchedule('sch_t3_c', { type: 'autopilot', runAt: nowIso, nextRunAt: nowIso, payload: { productName: 'C' } }),
    ];
    await writeFile(join(dataDir, 'schedules.json'), `${JSON.stringify(jobs, null, 2)}\n`, 'utf8');
    const calls = [];
    const pipeline = {
      async runAutopilotCampaign(payload) {
        calls.push(payload.productName);
        return { summary: `完成 ${payload.productName}`, createdCount: 1, items: [{ projectId: `proj_${payload.productName}` }] };
      },
    };
    const scheduler = createScheduler({ dataDir, pipeline, batchManager: {}, maxConcurrent: 2 });
    // 第 1 次落盘认领 sch_t3_a 成功，第 2 次认领 sch_t3_b 落盘抛错
    const tracker = patchScheduleSaveFailure((n) => n === 2);
    try {
      await assert.rejects(() => scheduler.runDueOnce(), /模拟 schedules\.json 落盘失败/);
      assert.deepEqual(calls, ['A'], '已认领的第 1 个任务必须照常执行');
      const afterFirst = JSON.parse(await readFile(join(dataDir, 'schedules.json'), 'utf8'));
      const byId = new Map(afterFirst.map((j) => [j.id, j]));
      assert.equal(byId.get('sch_t3_a').status, 'completed');
      assert.equal(byId.get('sch_t3_b').status, 'scheduled');
      assert.equal(byId.get('sch_t3_b').attempts, 0);
      assert.equal(byId.get('sch_t3_c').status, 'scheduled');

      // 再次 tick：若无 inFlight 泄漏，容量 2 可同时认领 sch_t3_b 与 sch_t3_c
      const second = await scheduler.runDueOnce();
      assert.equal(second.processed, 2);
      assert.deepEqual(second.results.map((r) => r.id).sort(), ['sch_t3_b', 'sch_t3_c']);
      assert.deepEqual(calls.slice().sort(), ['A', 'B', 'C']);
    } finally {
      tracker.restore();
      scheduler.dispose();
    }
  });
});

test('pr16 scheduler: T3 终态落盘失败后任务回滚为可重试状态并释放并发槽', async () => {
  await withTempDir('cvs-pr16-t3-finalize-', async (dataDir) => {
    let runs = 0;
    const pipeline = {
      async runAutopilotCampaign() {
        runs += 1;
        return { summary: `第 ${runs} 次完成`, createdCount: 1, items: [{ projectId: `proj_${runs}` }] };
      },
    };
    const scheduler = createScheduler({ dataDir, pipeline, batchManager: {} });
    let tracker = null;
    try {
      const base = Date.now();
      await scheduler.createSchedule({
        type: 'autopilot',
        title: '终态落盘失败重试',
        runAt: new Date(base - 1000).toISOString(),
        maxRetries: 2,
        retryBaseMs: 200,
        payload: {},
      });
      // 第 1 次落盘为认领，第 2 次为 finalizeCompleted 落盘（注入失败），第 3 次为回滚落盘
      tracker = patchScheduleSaveFailure((n) => n === 2);
      const before = Date.now();
      await assert.rejects(() => scheduler.runDueOnce({ nowMs: base }), /模拟 schedules\.json 落盘失败/);
      assert.equal(runs, 1);
      const [rolledBack] = await scheduler.listSchedules();
      assert.equal(rolledBack.status, 'retry_wait');
      assert.equal(rolledBack.attempts, 1);
      assert.ok(rolledBack.lastError.includes('终态落盘失败'));
      const nextRunAtMs = Date.parse(rolledBack.nextRunAt);
      assert.ok(nextRunAtMs >= before + 200, '回滚后的 nextRunAt 应为现在加退避');
      tracker.restore();
      tracker = null;

      // 退避到期后同一任务可再次被认领并完成，说明 inFlight 已释放、状态未卡死
      const second = await scheduler.runDueOnce({ nowMs: nextRunAtMs + 10 });
      assert.equal(second.processed, 1);
      assert.equal(second.results[0].status, 'completed');
      assert.equal(second.results[0].attempts, 2);
      assert.equal(runs, 2);
    } finally {
      tracker?.restore();
      scheduler.dispose();
    }
  });
});

test('pr16 scheduler: T4 认领落盘后 dispose 不执行 pipeline 且磁盘保持 running', async () => {
  await withTempDir('cvs-pr16-t4-dispose-', async (dataDir) => {
    const nowIso = new Date(Date.now() - 5000).toISOString();
    await writeFile(join(dataDir, 'schedules.json'), `${JSON.stringify([
      makeBaseSchedule('sch_t4', { type: 'autopilot', runAt: nowIso, nextRunAt: nowIso, payload: {} }),
    ], null, 2)}\n`, 'utf8');
    const calls = [];
    const pipeline = {
      async runAutopilotCampaign() {
        calls.push('autopilot');
        return { summary: '不应完成', createdCount: 1, items: [{ projectId: 'proj_t4' }] };
      },
    };
    const scheduler = createScheduler({ dataDir, pipeline, batchManager: {} });
    let tracker = null;
    try {
      // 认领落盘（第 1 次 schedules 写入）期间触发 dispose，模拟关闭发生在认领窗口内
      tracker = patchScheduleSaveFailure(() => false, (callNo) => {
        if (callNo === 1) scheduler.dispose();
      });
      const res = await scheduler.runDueOnce();
      assert.equal(res.processed, 0);
      assert.deepEqual(res.results, []);
      assert.equal(calls.length, 0, 'dispose 后不得启动 pipeline');
      const [stored] = JSON.parse(await readFile(join(dataDir, 'schedules.json'), 'utf8'));
      assert.equal(stored.status, 'running');
      assert.equal(stored.attempts, 1);
    } finally {
      tracker?.restore();
      scheduler.dispose();
    }
  });
});

test('pr16 scheduler: T4 长等待返回后 dispose 不提交终态也不发 Webhook', async () => {
  await withTempDir('cvs-pr16-t4-wait-', async (dataDir) => {
    await withPrivateWebhookAllowed(async () => {
      const hook = await startHookServer();
      let waitStartedResolve;
      const waitStarted = new Promise((resolveFn) => { waitStartedResolve = resolveFn; });
      let releaseWait;
      let startCalls = 0;
      const pipeline = {
        async startVideoGeneration() {
          startCalls += 1;
          return { id: 'job_t4', status: 'running' };
        },
      };
      const batchManager = {
        waitForJobTerminal() {
          waitStartedResolve();
          return new Promise((resolveFn) => { releaseWait = resolveFn; });
        },
      };
      const scheduler = createScheduler({ dataDir, pipeline, batchManager });
      try {
        const base = Date.now();
        await scheduler.createSchedule({
          type: 'video',
          title: '关闭时等待视频',
          runAt: new Date(base - 1000).toISOString(),
          maxRetries: 0,
          payload: { projectId: 'proj_t4' },
          webhook: { url: hook.url, channel: 'generic', dryRun: false },
        });
        const runPromise = scheduler.runDueOnce({ nowMs: base });
        await waitStarted;
        scheduler.dispose();
        releaseWait({ status: 'completed', outputVideo: '/api/media/t4.mp4' });
        const res = await runPromise;
        assert.equal(res.processed, 0);
        assert.equal(startCalls, 1);
        const [job] = JSON.parse(await readFile(join(dataDir, 'schedules.json'), 'utf8'));
        assert.equal(job.status, 'running');
        assert.equal(hook.received.length, 0, 'dispose 后不得发送 Webhook');
      } finally {
        releaseWait?.({ status: 'cancelled', cancelled: true });
        scheduler.dispose();
        await hook.close();
      }
    });
  });
});

test('pr16 scheduler: T6 autopilot 完成后 dispose 仍落盘 completed 且不重复创建、不发 Webhook', async () => {
  await withTempDir('cvs-pr16-t6-dispose-', async (dataDir) => {
    await withPrivateWebhookAllowed(async () => {
      const hook = await startHookServer();
      let startedResolve;
      const started = new Promise((resolveFn) => { startedResolve = resolveFn; });
      let release;
      let calls = 0;
      const pipeline = {
        runAutopilotCampaign() {
          calls += 1;
          startedResolve();
          return new Promise((resolveFn) => { release = resolveFn; });
        },
      };
      const scheduler = createScheduler({ dataDir, pipeline, batchManager: {} });
      let scheduler2 = null;
      try {
        const base = Date.now();
        await scheduler.createSchedule({
          type: 'autopilot',
          title: '关闭时已完成编排',
          runAt: new Date(base - 1000).toISOString(),
          maxRetries: 2,
          retryBaseMs: 100,
          payload: { productName: '已完成商品' },
          webhook: { url: hook.url, channel: 'generic', dryRun: false },
        });
        const runPromise = scheduler.runDueOnce({ nowMs: base });
        await started;
        scheduler.dispose();
        release({
          ok: true,
          createdCount: 2,
          items: [{ projectId: 'p1' }, { projectId: 'p2' }],
          summary: 'ok',
        });
        const res = await runPromise;
        assert.equal(res.processed, 1);
        assert.equal(res.results[0].status, 'completed');
        assert.equal(res.results[0].resultSummary, 'ok');
        assert.equal(res.results[0].bundlePath, '/api/projects/p1/export-bundle');
        const [job] = JSON.parse(await readFile(join(dataDir, 'schedules.json'), 'utf8'));
        assert.equal(job.status, 'completed');
        assert.equal(job.lastError, null);
        assert.equal(hook.received.length, 0, 'dispose 后不得发送 Webhook');

        // 重启恢复不得把已完成的 autopilot 改为 retry_wait / failed，也不得重复创建项目
        scheduler2 = createScheduler({ dataDir, pipeline, batchManager: {} });
        await scheduler2.start();
        const restored = JSON.parse(await readFile(join(dataDir, 'schedules.json'), 'utf8'));
        assert.equal(restored[0].status, 'completed');
        const tick = await scheduler2.runDueOnce();
        assert.equal(tick.processed, 0);
        assert.equal(calls, 1, '重启后不得重复执行已完成 autopilot');
      } finally {
        release?.({ ok: true, createdCount: 0, items: [], summary: '清理' });
        scheduler.dispose();
        scheduler2?.dispose();
        await hook.close();
      }
    });
  });
});

test('pr16 scheduler: T6 autopilot 抛错期间 dispose 不落终态且磁盘保持 running', async () => {
  await withTempDir('cvs-pr16-t6-error-', async (dataDir) => {
    let startedResolve;
    const started = new Promise((resolveFn) => { startedResolve = resolveFn; });
    let rejectFn;
    const pipeline = {
      runAutopilotCampaign() {
        startedResolve();
        return new Promise((_resolve, reject) => { rejectFn = reject; });
      },
    };
    const scheduler = createScheduler({ dataDir, pipeline, batchManager: {} });
    let scheduler2 = null;
    try {
      const base = Date.now();
      await scheduler.createSchedule({
        type: 'autopilot',
        title: '关闭时失败编排',
        runAt: new Date(base - 1000).toISOString(),
        maxRetries: 2,
        retryBaseMs: 100,
        payload: { productName: '失败商品' },
      });
      const runPromise = scheduler.runDueOnce({ nowMs: base });
      await started;
      scheduler.dispose();
      rejectFn(new Error('关闭后抛错'));
      const res = await runPromise;
      assert.equal(res.processed, 0);
      const [job] = JSON.parse(await readFile(join(dataDir, 'schedules.json'), 'utf8'));
      assert.equal(job.status, 'running');
      assert.equal(job.lastError, null);

      // 重启恢复交由 recoverInterruptedRunning 处理：autopilot 回到 retry_wait
      scheduler2 = createScheduler({ dataDir, pipeline, batchManager: {} });
      await scheduler2.start();
      const list = JSON.parse(await readFile(join(dataDir, 'schedules.json'), 'utf8'));
      assert.equal(list[0].status, 'retry_wait');
      assert.equal(list[0].lastError, '服务重启导致任务中断');
    } finally {
      rejectFn?.(new Error('清理'));
      scheduler.dispose();
      scheduler2?.dispose();
    }
  });
});

test('pr16 scheduler: T5 status 为 timeout 的终态按普通失败处理并保留原错误重试', async () => {
  await withTempDir('cvs-pr16-t5-', async (dataDir) => {
    const pipeline = {
      async startVideoGeneration() {
        return { id: 'job_t5', status: 'running' };
      },
    };
    const batchManager = {
      async waitForJobTerminal() {
        return { status: 'timeout', error: '真实失败：provider timeout' };
      },
    };
    const scheduler = createScheduler({ dataDir, pipeline, batchManager });
    try {
      const base = 1_700_000_000_000;
      await scheduler.createSchedule({
        type: 'video',
        title: 'timeout 状态终态',
        runAt: new Date(base - 1000).toISOString(),
        maxRetries: 2,
        retryBaseMs: 100,
        payload: { projectId: 'proj_t5' },
      });
      const res = await scheduler.runDueOnce({ nowMs: base });
      assert.equal(res.processed, 1);
      assert.equal(res.results[0].status, 'retry_wait');
      assert.equal(res.results[0].attempts, 1);
      assert.equal(res.results[0].lastError, '真实失败：provider timeout');
    } finally {
      scheduler.dispose();
    }
  });
});

test('pr16 scheduler: A3 真实错误文本含 timeout 时仍按 maxRetries 重试并保留原错误', async () => {
  await withTempDir('cvs-pr16-sched-a3-', async (dataDir) => {
    let startCount = 0;
    let waitCount = 0;
    const pipeline = {
      async startVideoGeneration() {
        startCount += 1;
        return { id: `job_a3_${startCount}`, status: 'running' };
      },
    };
    const batchManager = {
      async waitForJobTerminal() {
        waitCount += 1;
        return { status: 'failed', error: 'provider timeout after 30s' };
      },
    };
    const scheduler = createScheduler({ dataDir, pipeline, batchManager });
    try {
      const base = 1_700_000_000_000;
      await scheduler.createSchedule({
        type: 'video',
        title: '真实超时错误',
        runAt: new Date(base - 1000).toISOString(),
        maxRetries: 2,
        retryBaseMs: 100,
        payload: { projectId: 'proj_a3' },
      });
      let tick = await scheduler.runDueOnce({ nowMs: base });
      assert.equal(tick.results[0].status, 'retry_wait');
      assert.equal(tick.results[0].attempts, 1);
      assert.equal(tick.results[0].lastError, 'provider timeout after 30s');
      tick = await scheduler.runDueOnce({ nowMs: Date.parse(tick.results[0].nextRunAt) });
      assert.equal(tick.results[0].status, 'retry_wait');
      assert.equal(tick.results[0].attempts, 2);
      assert.equal(tick.results[0].lastError, 'provider timeout after 30s');
      tick = await scheduler.runDueOnce({ nowMs: Date.parse(tick.results[0].nextRunAt) });
      assert.equal(tick.results[0].status, 'failed');
      assert.equal(tick.results[0].attempts, 3);
      assert.equal(tick.results[0].lastError, 'provider timeout after 30s');
      assert.equal(waitCount, 3);
    } finally {
      scheduler.dispose();
    }
  });
});

test('pr16 scheduler: A4 失败耗时超过退避时 nextRunAt 锚定失败时刻而非 tick 开始时刻', async () => {
  await withTempDir('cvs-pr16-sched-a4-', async (dataDir) => {
    const pipeline = {
      async runAutopilotCampaign() {
        await new Promise((resolveFn) => setTimeout(resolveFn, 350));
        throw new Error('长任务失败');
      },
    };
    const scheduler = createScheduler({ dataDir, pipeline, batchManager: {} });
    try {
      const base = Date.now();
      await scheduler.createSchedule({
        type: 'autopilot',
        title: '长耗时失败',
        runAt: new Date(base - 1000).toISOString(),
        maxRetries: 2,
        retryBaseMs: 300,
        payload: {},
      });
      const res = await scheduler.runDueOnce({ nowMs: base });
      assert.equal(res.results[0].status, 'retry_wait');
      const nextMs = Date.parse(res.results[0].nextRunAt);
      assert.ok(nextMs > base + 350, 'nextRunAt 应包含任务实际耗时');
      assert.ok(nextMs > Date.now(), '失败后 nextRunAt 应在未来而非已过期');
    } finally {
      scheduler.dispose();
    }
  });
});

test('pr16 scheduler: A5 batch 部分失败重试只调用 retryBatch 复用原批次，不重复 createBatch', async () => {
  await withTempDir('cvs-pr16-sched-a5-', async (dataDir) => {
    let createCalls = 0;
    let retryCalls = 0;
    const state = {
      id: 'batch_a5',
      title: '部分失败矩阵',
      status: 'running',
      totalCount: 2,
      completedCount: 0,
      failedCount: 0,
      polls: 0,
      phase: 'initial',
    };
    const batchManager = {
      async createBatch() {
        createCalls += 1;
        return {
          id: state.id,
          title: state.title,
          status: 'running',
          totalCount: state.totalCount,
          completedCount: 0,
          failedCount: 0,
          concurrency: 1,
        };
      },
      async getBatch(id) {
        if (id !== state.id) return null;
        state.polls += 1;
        if (state.phase === 'initial') {
          state.status = 'partial_failed';
          state.completedCount = 1;
          state.failedCount = 1;
        } else if (state.polls >= 2) {
          state.status = 'completed';
          state.completedCount = 2;
          state.failedCount = 0;
        }
        return {
          id: state.id,
          title: state.title,
          status: state.status,
          totalCount: state.totalCount,
          completedCount: state.completedCount,
          failedCount: state.failedCount,
          items: [],
        };
      },
      async retryBatch(batchId) {
        assert.equal(batchId, state.id);
        retryCalls += 1;
        state.phase = 'retry';
        state.polls = 0;
        state.status = 'running';
        state.failedCount = 0;
        return {
          id: state.id,
          title: state.title,
          status: 'running',
          totalCount: state.totalCount,
          completedCount: state.completedCount,
          failedCount: 0,
          concurrency: 1,
        };
      },
    };
    const scheduler = createScheduler({ dataDir, pipeline: {}, batchManager });
    try {
      const base = 1_700_000_000_000;
      await scheduler.createSchedule({
        type: 'batch',
        title: '部分失败矩阵',
        runAt: new Date(base - 1000).toISOString(),
        maxRetries: 1,
        retryBaseMs: 100,
        payload: { title: '部分失败矩阵' },
      });
      const first = await scheduler.runDueOnce({ nowMs: base });
      assert.equal(first.processed, 1);
      assert.equal(first.results[0].status, 'retry_wait');
      assert.equal(first.results[0].batchId, 'batch_a5');
      assert.equal(createCalls, 1);
      const [storedAfterFirst] = await scheduler.listSchedules();
      assert.equal(storedAfterFirst.batchId, 'batch_a5');

      const retryTick = await scheduler.runDueOnce({ nowMs: Date.parse(first.results[0].nextRunAt) });
      assert.equal(retryTick.processed, 1);
      assert.equal(retryTick.results[0].status, 'completed');
      assert.ok(retryTick.results[0].resultSummary.includes('2/2'));
      assert.equal(retryTick.results[0].bundlePath, '/api/batches/batch_a5/export-bundle');
      assert.equal(createCalls, 1, '重试不得重新 createBatch 全量重跑');
      assert.equal(retryCalls, 1);
    } finally {
      scheduler.dispose();
    }
  });
});

test('pr16 scheduler: A6 长 video 等待期间第二次 runDueOnce 仍能处理其它到期任务', async () => {
  await withTempDir('cvs-pr16-sched-a6-', async (dataDir) => {
    let waitStartedResolve;
    const waitStarted = new Promise((resolveFn) => { waitStartedResolve = resolveFn; });
    let releaseVideo;
    const pipeline = {
      async startVideoGeneration() {
        return { id: 'job_a6_video', status: 'running' };
      },
      async runAutopilotCampaign() {
        return { summary: '并发编排完成', createdCount: 1, items: [{ projectId: 'proj_a6' }] };
      },
    };
    const batchManager = {
      waitForJobTerminal() {
        waitStartedResolve();
        return new Promise((resolveFn) => { releaseVideo = resolveFn; });
      },
    };
    const scheduler = createScheduler({ dataDir, pipeline, batchManager });
    try {
      const base = 1_700_000_000_000;
      await scheduler.createSchedule({
        type: 'video',
        title: '长视频任务',
        runAt: new Date(base - 1000).toISOString(),
        maxRetries: 0,
        payload: { projectId: 'proj_a6_video' },
      });
      const videoTick = scheduler.runDueOnce({ nowMs: base });
      await waitStarted;
      await scheduler.createSchedule({
        type: 'autopilot',
        title: '并发自动任务',
        runAt: new Date(base - 500).toISOString(),
        maxRetries: 0,
        payload: { productName: '并发商品' },
      });
      const second = await scheduler.runDueOnce({ nowMs: base + 100 });
      assert.equal(second.processed, 1);
      assert.equal(second.results[0].type, 'autopilot');
      assert.equal(second.results[0].status, 'completed');
      // video 仍在执行中，不会被重复认领
      const duplicate = await scheduler.runDueOnce({ nowMs: base + 100 });
      assert.equal(duplicate.processed, 0);
      releaseVideo({ status: 'completed', outputVideo: '/api/media/a6.mp4' });
      const first = await videoTick;
      assert.equal(first.processed, 1);
      assert.equal(first.results[0].type, 'video');
      assert.equal(first.results[0].status, 'completed');
    } finally {
      releaseVideo?.({ status: 'cancelled', cancelled: true });
      scheduler.dispose();
    }
  });
});

test('pr16 scheduler: A6 maxConcurrent 限制并发认领数，超出任务留给后续 tick', async () => {
  await withTempDir('cvs-pr16-sched-a6-cap-', async (dataDir) => {
    let firstStartedResolve;
    const firstStarted = new Promise((resolveFn) => { firstStartedResolve = resolveFn; });
    let releaseFirst;
    let calls = 0;
    const pipeline = {
      runAutopilotCampaign() {
        calls += 1;
        if (calls === 1) {
          firstStartedResolve();
          return new Promise((resolveFn) => { releaseFirst = resolveFn; });
        }
        return Promise.resolve({ summary: '第二次完成', createdCount: 1, items: [{ projectId: 'proj_cap' }] });
      },
    };
    const scheduler = createScheduler({ dataDir, pipeline, batchManager: {}, maxConcurrent: 1 });
    try {
      const base = 1_700_000_000_000;
      for (const title of ['并发上限一', '并发上限二']) {
        await scheduler.createSchedule({
          type: 'autopilot',
          title,
          runAt: new Date(base - 1000).toISOString(),
          maxRetries: 0,
          payload: {},
        });
      }
      const tick1 = scheduler.runDueOnce({ nowMs: base });
      await firstStarted;
      assert.equal(calls, 1);
      const tick2 = await scheduler.runDueOnce({ nowMs: base });
      assert.equal(tick2.processed, 0, '达到并发上限后不应再认领');
      releaseFirst({ summary: '第一次完成', createdCount: 1, items: [{ projectId: 'proj_cap_1' }] });
      const res1 = await tick1;
      assert.equal(res1.processed, 1);
      const tick3 = await scheduler.runDueOnce({ nowMs: base });
      assert.equal(tick3.processed, 1);
      assert.equal(tick3.results[0].status, 'completed');
      assert.equal(calls, 2);
    } finally {
      releaseFirst?.({ summary: '清理', createdCount: 0, items: [] });
      scheduler.dispose();
    }
  });
});

test('pr16 scheduler: A7 对象 outputVideo 摘要提取 url/id，不含 [object Object]', async () => {
  await withTempDir('cvs-pr16-sched-a7-', async (dataDir) => {
    let mode = 'url';
    const pipeline = {
      async startVideoGeneration() {
        return { id: `job_a7_${mode}`, status: 'running' };
      },
    };
    const batchManager = {
      async waitForJobTerminal() {
        if (mode === 'url') return { status: 'completed', outputVideo: { id: 'vid_a7', url: '/api/media/vid_a7.mp4' } };
        return { status: 'completed', outputVideo: { id: 'vid_a7_id' } };
      },
    };
    const scheduler = createScheduler({ dataDir, pipeline, batchManager });
    try {
      const base = 1_700_000_000_000;
      await scheduler.createSchedule({
        type: 'video',
        title: '对象成片',
        runAt: new Date(base - 1000).toISOString(),
        maxRetries: 0,
        payload: { projectId: 'proj_a7' },
      });
      const res = await scheduler.runDueOnce({ nowMs: base });
      assert.equal(res.results[0].status, 'completed');
      assert.ok(res.results[0].resultSummary.includes('/api/media/vid_a7.mp4'));
      assert.equal(res.results[0].resultSummary.includes('[object Object]'), false);

      mode = 'id';
      await scheduler.createSchedule({
        type: 'video',
        title: '仅 ID 成片',
        runAt: new Date(base + 500).toISOString(),
        maxRetries: 0,
        payload: { projectId: 'proj_a7_b' },
      });
      const res2 = await scheduler.runDueOnce({ nowMs: base + 1000 });
      assert.equal(res2.results[0].status, 'completed');
      assert.ok(res2.results[0].resultSummary.includes('vid_a7_id'));
      assert.equal(res2.results[0].resultSummary.includes('[object Object]'), false);
    } finally {
      scheduler.dispose();
    }
  });
});

test('pr16 scheduler: A8 重启恢复出的 failed 调度补发失败 Webhook 并回填结果', async () => {
  await withTempDir('cvs-pr16-sched-a8-', async (dataDir) => {
    await withPrivateWebhookAllowed(async () => {
      const hook = await startHookServer();
      try {
        const now = Date.now();
        const past = new Date(now - 5000).toISOString();
        const jobs = [
          makeBaseSchedule('sch_a8_failed', {
            type: 'video',
            status: 'running',
            runAt: past,
            nextRunAt: past,
            attempts: 1,
            maxRetries: 0,
            payload: { projectId: 'proj_a8' },
            webhook: { url: hook.url, channel: 'generic', dryRun: false },
          }),
          makeBaseSchedule('sch_a8_retry', {
            type: 'autopilot',
            status: 'running',
            runAt: past,
            nextRunAt: past,
            attempts: 1,
            maxRetries: 2,
            payload: {},
            webhook: { url: hook.url, channel: 'generic', dryRun: false },
          }),
        ];
        await writeFile(join(dataDir, 'schedules.json'), `${JSON.stringify(jobs, null, 2)}\n`, 'utf8');
        const scheduler = createScheduler({ dataDir, pipeline: {}, batchManager: {} });
        try {
          const recovered = await scheduler.start();
          assert.equal(hook.received.length, 1, '仅 failed 任务补发失败通知');
          assert.ok(hook.received[0].body.includes('failed'));
          assert.ok(hook.received[0].body.includes('服务重启导致任务中断'));
          const list = await scheduler.listSchedules();
          const byId = new Map(list.map((j) => [j.id, j]));
          const failedJob = byId.get('sch_a8_failed');
          assert.equal(failedJob.status, 'failed');
          assert.equal(failedJob.webhookResult?.ok, true);
          const retryJob = byId.get('sch_a8_retry');
          assert.equal(retryJob.status, 'retry_wait');
          assert.equal(retryJob.webhookResult, null);
          const recoveredFailed = recovered.find((j) => j.id === 'sch_a8_failed');
          assert.equal(recoveredFailed.webhookResult?.ok, true);
        } finally {
          scheduler.dispose();
        }
      } finally {
        await hook.close();
      }
    });
  });
});

test('pr16 batch: waitForJobTerminal 可复用并支持取消、超时与 dispose 中断', async () => {
  const jobs = new Map();
  const store = {
    async getJob(id) {
      return jobs.get(id) ?? null;
    },
  };
  const manager = createBatchManager({ store, pipeline: {}, emit() {} });
  try {
    jobs.set('job_ok', { id: 'job_ok', status: 'completed', outputVideo: '/out.mp4' });
    const ok = await manager.waitForJobTerminal('job_ok', { productionMode: 'single', pollMs: 10, timeoutMs: 500 });
    assert.equal(ok.status, 'completed');
    assert.equal(ok.outputVideo, '/out.mp4');
    // 兼容旧的字符串第二参数
    const okLegacy = await manager.waitForJobTerminal('job_ok', 'multi_shot');
    assert.equal(okLegacy.status, 'completed');

    jobs.set('job_running', { id: 'job_running', status: 'running' });
    const cancelled = await manager.waitForJobTerminal('job_running', {
      shouldCancel: () => true,
      pollMs: 10,
      timeoutMs: 500,
    });
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.cancelled, true);

    const timedOut = await manager.waitForJobTerminal('job_running', { pollMs: 10, timeoutMs: 35 });
    assert.equal(timedOut.status, 'failed');
    assert.equal(timedOut.timedOut, true);
    assert.equal(timedOut.error, '批量子任务等待超时');

    const missing = await manager.waitForJobTerminal('job_missing', { pollMs: 10, timeoutMs: 100 });
    assert.equal(missing.status, 'failed');

    const waitDisposed = manager.waitForJobTerminal('job_running', { pollMs: 5000, timeoutMs: 10_000 });
    setTimeout(() => manager.dispose(), 20);
    const disposedResult = await waitDisposed;
    assert.equal(disposedResult.status, 'failed');
    assert.equal(disposedResult.disposed, true);
    assert.equal(disposedResult.error, '服务已关闭');
  } finally {
    manager.dispose();
  }
});

test('pr16 scheduler API: /api/schedules/tick 校验 nowMs 并限制最大超前 5 分钟', async () => {
  await withTempDir('cvs-pr16-tick-', async (dataDir) => {
    const app = await start({
      pluginRoot: PLUGIN_ROOT,
      dataDir,
      listen: { host: '127.0.0.1', port: 0 },
    });
    const base = `http://127.0.0.1:${app.port}`;
    const postJson = async (path, bodyText) => {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: bodyText,
      });
      return { status: res.status, data: await res.json().catch(() => ({})) };
    };
    try {
      const bad = await postJson('/api/schedules/tick', JSON.stringify({ nowMs: 'abc' }));
      assert.equal(bad.status, 400);
      const infinite = await postJson('/api/schedules/tick', '{"nowMs":1e400}');
      assert.equal(infinite.status, 400);

      const createSchedule = async (runAt) => {
        const res = await fetch(`${base}/api/schedules`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'autopilot',
            title: '时间戳边界任务',
            runAt: new Date(runAt).toISOString(),
            payload: { productName: '边界商品', sceneIds: ['talking_head'] },
          }),
        });
        assert.equal(res.status, 201);
        return (await res.json()).schedule;
      };
      const now = Date.now();
      const far = await createSchedule(now + 10 * 60 * 1000);
      const near = await createSchedule(now + 4 * 60 * 1000);

      // 极大 nowMs 会被截断到 realNow + 5min：4 分钟后任务到期，10 分钟后任务不被提前触发
      const tick = await postJson('/api/schedules/tick', JSON.stringify({ nowMs: 9_999_999_999_999 }));
      assert.equal(tick.status, 200);
      assert.equal(tick.data.processed, 1);
      assert.equal(tick.data.results[0].id, near.id);
      assert.equal(tick.data.results[0].status, 'completed');

      const schedules = (await (await fetch(`${base}/api/schedules`)).json()).schedules;
      const farJob = schedules.find((s) => s.id === far.id);
      assert.equal(farJob.status, 'scheduled');
    } finally {
      await app.dispose();
    }
  });
});

test('pr16 webhook SSRF: assertWebhookUrlSafe 拒绝回环、私网、元数据、保留段与 IPv4 映射 IPv6', async () => {
  const blockedUrls = [
    'http://localhost/hook',
    'http://api.localhost:8080/hook',
    'http://127.0.0.1/hook',
    'http://127.0.0.2/hook',
    'http://127.1/hook',
    'http://2130706433/hook',
    'http://0x7f000001/hook',
    'http://10.0.0.1/hook',
    'http://172.16.0.1/hook',
    'http://172.31.255.255/hook',
    'http://192.168.1.1/hook',
    'http://100.64.0.1/hook',
    'http://100.127.255.254/hook',
    'http://169.254.169.254/latest/meta-data',
    'http://0.0.0.0/hook',
    'http://224.0.0.1/hook',
    'http://240.0.0.1/hook',
    'http://255.255.255.255/hook',
    'http://192.0.2.1/hook',
    'http://198.18.0.1/hook',
    'http://[::1]/hook',
    'http://[::]/hook',
    'http://[fe80::1]/hook',
    'http://[fc00::1]/hook',
    'http://[fd12:3456::1]/hook',
    'http://[ff02::1]/hook',
    'http://[::ffff:127.0.0.1]/hook',
    'http://[::ffff:8.8.8.8]/hook',
    'http://[::127.0.0.1]/hook',
    'http://[2001:db8::1]/hook',
  ];
  for (const url of blockedUrls) {
    await assert.rejects(() => assertWebhookUrlSafe(url), `应拒绝 ${url}`);
  }
  for (const url of ['http://8.8.8.8/hook', 'https://1.1.1.1/hook', 'https://[2606:4700:4700::1111]/hook']) {
    assert.equal(await assertWebhookUrlSafe(url), new URL(url).toString());
  }

  await assert.rejects(() => assertWebhookUrlSafe('https://hooks.example.com/x', {
    lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.8', family: 4 }],
  }));
  await assert.rejects(() => assertWebhookUrlSafe('https://hooks.example.com/x', {
    lookupImpl: async () => [{ address: '::ffff:127.0.0.1', family: 6 }],
  }));
  await assert.rejects(() => assertWebhookUrlSafe('https://hooks.example.com/x', {
    lookupImpl: async () => { throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }); },
  }));
  await assert.rejects(() => assertWebhookUrlSafe('https://hooks.example.com/x', {
    lookupImpl: async () => [],
  }));
  const publicUrl = 'https://hooks.example.com/x';
  assert.equal(await assertWebhookUrlSafe(publicUrl, {
    lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }, { address: '2606:4700:4700::1111', family: 6 }],
  }), publicUrl);

  // fake-IP 代理环境：外网域名解析到 198.18/15 占位地址时，需经 DoH 确认真实地址全部为公网才放行
  assert.equal(await assertWebhookUrlSafe(publicUrl, {
    lookupImpl: async () => [{ address: '198.18.2.2', family: 4 }],
    resolveRealAddressesImpl: async () => [{ address: '93.184.216.34', family: 4 }],
  }), publicUrl);
  // DoH 返回真实私网地址时拒绝
  await assert.rejects(() => assertWebhookUrlSafe(publicUrl, {
    lookupImpl: async () => [{ address: '198.18.2.2', family: 4 }],
    resolveRealAddressesImpl: async () => [{ address: '10.0.0.5', family: 4 }],
  }));
  // 但同一域名同时解析到真实私网地址时仍然拒绝
  await assert.rejects(() => assertWebhookUrlSafe(publicUrl, {
    lookupImpl: async () => [{ address: '198.18.2.2', family: 4 }, { address: '192.168.1.5', family: 4 }],
  }));

  const prevEnv = process.env.WEBHOOK_ALLOW_PRIVATE_HOSTS;
  try {
    assert.equal(await assertWebhookUrlSafe('http://127.0.0.1:9999/hook', { allowPrivateHosts: true }), 'http://127.0.0.1:9999/hook');
    process.env.WEBHOOK_ALLOW_PRIVATE_HOSTS = '1';
    assert.equal(await assertWebhookUrlSafe('http://localhost:9999/hook'), 'http://localhost:9999/hook');
    process.env.WEBHOOK_ALLOW_PRIVATE_HOSTS = '0';
    await assert.rejects(() => assertWebhookUrlSafe('http://localhost:9999/hook'));
  } finally {
    if (prevEnv === undefined) delete process.env.WEBHOOK_ALLOW_PRIVATE_HOSTS;
    else process.env.WEBHOOK_ALLOW_PRIVATE_HOSTS = prevEnv;
  }

  assert.throws(() => validateWebhookUrl('ftp://example.com'));
  assert.equal(validateWebhookUrl('http://127.0.0.1/hook'), 'http://127.0.0.1/hook');
});

test('pr16 webhook: 真正发送前做 SSRF 校验，3xx 重定向按失败拒绝且不跟随', async () => {
  let hits = 0;
  const mainServer = createServer((req, res) => {
    hits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise((resolveFn) => mainServer.listen(0, '127.0.0.1', resolveFn));
  const mainPort = mainServer.address().port;

  const redirectServer = createServer((req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${mainPort}/followed` });
    res.end();
  });
  await new Promise((resolveFn) => redirectServer.listen(0, '127.0.0.1', resolveFn));
  const redirectPort = redirectServer.address().port;

  const prevEnv = process.env.WEBHOOK_ALLOW_PRIVATE_HOSTS;
  delete process.env.WEBHOOK_ALLOW_PRIVATE_HOSTS;
  try {
    await assert.rejects(() => sendWebhookNotification({
      url: `http://127.0.0.1:${mainPort}/hook`,
      event: { title: '应被拦截' },
    }));
    assert.equal(hits, 0);

    const ok = await sendWebhookNotification({
      url: `http://127.0.0.1:${mainPort}/hook`,
      allowPrivateHosts: true,
      event: { title: '本地通知', status: 'completed' },
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.status, 200);
    assert.equal(hits, 1);

    const redirected = await sendWebhookNotification({
      url: `http://127.0.0.1:${redirectPort}/hook`,
      allowPrivateHosts: true,
      event: { title: '重定向通知' },
    });
    assert.equal(redirected.ok, false);
    assert.equal(redirected.status, 302);
    assert.ok(redirected.error.includes('Webhook 返回重定向，已拒绝'));
    assert.equal(hits, 1, '不得跟随重定向访问内部地址');

    let seenOptions = null;
    const fakeRes = await sendWebhookNotification({
      url: 'https://93.184.216.34/hook',
      event: { title: 'fake', status: 'completed' },
      fetchImpl: async (_url, options) => {
        seenOptions = options;
        return { ok: false, status: 302 };
      },
    });
    assert.equal(seenOptions.redirect, 'manual');
    assert.equal(fakeRes.ok, false);
    assert.ok(fakeRes.error.includes('Webhook 返回重定向，已拒绝'));
  } finally {
    await new Promise((resolveFn) => mainServer.close(resolveFn));
    await new Promise((resolveFn) => redirectServer.close(resolveFn));
    if (prevEnv === undefined) delete process.env.WEBHOOK_ALLOW_PRIVATE_HOSTS;
    else process.env.WEBHOOK_ALLOW_PRIVATE_HOSTS = prevEnv;
  }
});
