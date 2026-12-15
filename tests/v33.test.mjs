import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { MCP_PATH, MCP_TOOLS } from '../miniapp/node/mcp.mjs';
import { CLIENT_FILES, start } from '../miniapp/node/server.mjs';
import { createStore } from '../miniapp/node/store.mjs';
import { formatWebhookPayload, sendWebhookNotification, validateWebhookUrl } from '../miniapp/node/webhook.mjs';

const PLUGIN_ROOT = resolve(new URL('..', import.meta.url).pathname);

async function httpJson(base, path, options = {}) {
  const res = await fetch(`${base}${path}`, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

test('v3.3 guard: legacy miniapp/client/app.js removed & all 32 MCP tool schemas are consistent', async () => {
  // 1. Legacy app.js removed
  assert.equal(existsSync(join(PLUGIN_ROOT, 'miniapp', 'client', 'app.js')), false, 'legacy miniapp/client/app.js must be deleted');
  assert.equal(CLIENT_FILES.has('/app.js'), false, 'CLIENT_FILES must not expose /app.js');

  // 2. MCP Schema & handler consistency guard
  assert.equal(MCP_TOOLS.length, 32, 'expected 32 MCP tools in v3.3.0');
  const mcpSource = await readFile(join(PLUGIN_ROOT, 'miniapp', 'node', 'mcp.mjs'), 'utf8');
  const seen = new Set();
  for (const tool of MCP_TOOLS) {
    assert.ok(tool && typeof tool.name === 'string' && tool.name.length > 0, 'tool name must be non-empty');
    assert.ok(!seen.has(tool.name), `duplicate MCP tool name: ${tool.name}`);
    seen.add(tool.name);
    assert.ok(typeof tool.description === 'string' && tool.description.trim().length >= 8, `tool ${tool.name} needs clear description`);
    assert.equal(tool.inputSchema?.type, 'object', `tool ${tool.name} inputSchema.type must be object`);
    assert.ok(tool.inputSchema?.properties && typeof tool.inputSchema.properties === 'object', `tool ${tool.name} needs properties`);
    for (const reqKey of (tool.inputSchema.required || [])) {
      assert.ok(Object.prototype.hasOwnProperty.call(tool.inputSchema.properties, reqKey), `tool ${tool.name} required key ${reqKey} missing from properties`);
    }
    assert.ok(mcpSource.includes(`'${tool.name}'`), `handler for ${tool.name} must exist in mcp.mjs`);
  }
});

test('v3.3 unit: sharded store migration from legacy projects.json & Webhook formatters', async () => {
  // 1. Sharded store migration
  const dir = await mkdtemp(join(tmpdir(), 'cvs-store-v33-'));
  try {
    await writeFile(
      join(dir, 'projects.json'),
      JSON.stringify([{ id: 'legacy_p1', title: '旧版迁移项目', sceneId: 'ugc' }], null, 2),
      'utf8',
    );
    const store = createStore(dir);
    assert.equal(store.getStorageInfo().mode, 'sharded_json');
    const [migrated, concurrentList] = await Promise.all([
      store.getProject('legacy_p1'),
      store.listProjects(),
    ]);
    assert.equal(concurrentList.length, 1);
    assert.equal(migrated?.title, '旧版迁移项目');
    assert.equal(existsSync(join(dir, 'projects-index.json')), true);
    assert.equal(existsSync(join(dir, 'projects', 'legacy_p1.json')), true);

    await store.saveProject({ id: 'new_p2', title: '新分片项目', sceneId: 'talking_head' });
    const all = await store.listProjects();
    assert.equal(all.length, 2);
    const deleted = await store.deleteProject('legacy_p1');
    assert.equal(deleted, true);
    assert.equal(existsSync(join(dir, 'projects', 'legacy_p1.json')), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // 2. Webhook formatters & validation
  assert.throws(() => validateWebhookUrl('ftp://invalid.example.com'));
  const feishu = formatWebhookPayload('feishu', { title: '大促战役', status: 'completed', bundlePath: '/api/projects/p1/export-bundle' });
  assert.equal(feishu.msg_type, 'text');
  assert.ok(feishu.content.text.includes('/api/projects/p1/export-bundle'));

  const wecom = formatWebhookPayload('wecom', { title: '大促战役', status: 'completed' });
  assert.equal(wecom.msgtype, 'markdown');

  const ding = formatWebhookPayload('dingtalk', { title: '大促战役', status: 'completed' });
  assert.equal(ding.msgtype, 'markdown');

  const dry = await sendWebhookNotification({
    url: 'https://open.feishu.cn/open-apis/bot/v2/hook/demo',
    channel: 'feishu',
    dryRun: true,
    event: { title: '测试通知', status: 'completed' },
  });
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
});

test('v3.3 E2E: scheduler queue execution, retry backoff, cancel, webhook test API & MCP #32', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cvs-v33-'));
  const app = await start({
    pluginRoot: PLUGIN_ROOT,
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
  });
  const base = `http://127.0.0.1:${app.port}`;

  try {
    // 1. Webhook test endpoint
    const whRes = await httpJson(base, '/api/webhooks/test', {
      method: 'POST',
      body: JSON.stringify({
        url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=demo',
        channel: 'wecom',
        dryRun: true,
      }),
    });
    assert.equal(whRes.status, 200);
    assert.equal(whRes.data.ok, true);
    assert.equal(whRes.data.channel, 'wecom');

    // 2. Schedule an Autopilot campaign with dryRun Feishu webhook & trigger tick
    const createRes = await httpJson(base, '/api/schedules', {
      method: 'POST',
      body: JSON.stringify({
        type: 'autopilot',
        title: '夜间防晒衣定时战役',
        runAt: new Date(Date.now() - 1000).toISOString(),
        payload: { productName: '冰丝防晒衣', sceneIds: ['talking_head'], targetPlatform: 'douyin' },
        webhook: {
          url: 'https://open.feishu.cn/open-apis/bot/v2/hook/demo',
          channel: 'feishu',
          dryRun: true,
        },
      }),
    });
    assert.equal(createRes.status, 201);
    const schId = createRes.data.schedule.id;

    const tickRes = await httpJson(base, '/api/schedules/tick', { method: 'POST', body: JSON.stringify({}) });
    assert.equal(tickRes.status, 200);
    assert.equal(tickRes.data.processed, 1);
    assert.equal(tickRes.data.results[0].id, schId);
    assert.equal(tickRes.data.results[0].status, 'completed');
    assert.ok(tickRes.data.results[0].bundlePath?.includes('/export-bundle'));
    assert.equal(tickRes.data.results[0].webhookResult?.ok, true);

    // 3. Schedule a future job and cancel it via MCP #32
    const futureRes = await httpJson(base, '/api/schedules', {
      method: 'POST',
      body: JSON.stringify({
        type: 'autopilot',
        title: '明日待取消任务',
        runAt: new Date(Date.now() + 3600_000).toISOString(),
        payload: { productName: '待取消商品' },
      }),
    });
    const futureId = futureRes.data.schedule.id;

    const mcpCancel = await httpJson(base, MCP_PATH, {
      method: 'POST',
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 32,
        method: 'tools/call',
        params: {
          name: 'commerce_schedule_and_notify',
          arguments: { action: 'cancel', scheduleId: futureId },
        },
      }),
    });
    assert.equal(mcpCancel.status, 200);
    const parsed = JSON.parse(mcpCancel.data.result.content[0].text);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.schedule.status, 'cancelled');

    // 4. MCP #32 test_webhook action
    const mcpWh = await httpJson(base, MCP_PATH, {
      method: 'POST',
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 33,
        method: 'tools/call',
        params: {
          name: 'commerce_schedule_and_notify',
          arguments: {
            action: 'test_webhook',
            title: 'MCP 测试',
            webhook: { url: 'https://open.feishu.cn/open-apis/bot/v2/hook/demo', channel: 'feishu', dryRun: true },
          },
        },
      }),
    });
    assert.equal(mcpWh.status, 200);
    const parsedWh = JSON.parse(mcpWh.data.result.content[0].text);
    assert.equal(parsedWh.ok, true);
    assert.equal(parsedWh.dryRun, true);
  } finally {
    await app.dispose();
    await rm(dataDir, { recursive: true, force: true });
  }
});
