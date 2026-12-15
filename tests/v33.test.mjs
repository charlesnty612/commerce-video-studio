import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { MCP_PATH, MCP_TOOLS } from '../miniapp/node/mcp.mjs';
import { CLIENT_FILES, start } from '../miniapp/node/server.mjs';
import { createStore } from '../miniapp/node/store.mjs';
import { formatWebhookPayload, sendWebhookNotification, validateWebhookUrl } from '../miniapp/node/webhook.mjs';

const PLUGIN_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

async function httpJson(base, path, options = {}) {
  const res = await fetch(`${base}${path}`, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

/** 按 inputSchema.required 生成最小占位参数，确保 MCP 工具调用能通过参数校验进入 handler。 */
function minimalArgsForTool(tool) {
  const schema = tool.inputSchema || {};
  const args = {};
  for (const key of schema.required || []) {
    const spec = schema.properties?.[key] || {};
    if (Array.isArray(spec.enum) && spec.enum.length) {
      args[key] = spec.enum[0];
    } else if (spec.type === 'number' || spec.type === 'integer') {
      args[key] = 1;
    } else if (spec.type === 'boolean') {
      args[key] = false;
    } else if (spec.type === 'array') {
      const itemType = spec.items?.type;
      if (itemType === 'number' || itemType === 'integer') args[key] = [1];
      else if (itemType === 'object') args[key] = [{}];
      else if (itemType === 'boolean') args[key] = [false];
      else args[key] = ['placeholder'];
    } else if (spec.type === 'object') {
      args[key] = {};
    } else {
      args[key] = 'placeholder';
    }
  }
  return args;
}

test('v3.3 guard: legacy miniapp/client/app.js removed & all 33 MCP tool schemas are consistent', async () => {
  // 1. Legacy app.js removed
  assert.equal(existsSync(join(PLUGIN_ROOT, 'miniapp', 'client', 'app.js')), false, 'legacy miniapp/client/app.js must be deleted');
  assert.equal(CLIENT_FILES.has('/app.js'), false, 'CLIENT_FILES must not expose /app.js');

  // 2. MCP Schema & handler consistency guard
  assert.equal(MCP_TOOLS.length, 33, 'expected 33 MCP tools in v3.3.0');
  const mcpSource = await readFile(join(PLUGIN_ROOT, 'miniapp', 'node', 'mcp.mjs'), 'utf8');
  // 只在 MCP_TOOLS 定义之后的 tools/call 分发区域里检查 handler，避免命中工具声明本身导致断言恒真。
  const dispatchStart = mcpSource.indexOf("if (method === 'tools/call')");
  assert.ok(dispatchStart > 0, 'mcp.mjs must contain tools/call dispatch');
  const handlerRegion = mcpSource.slice(dispatchStart);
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
    assert.ok(
      handlerRegion.includes(`toolName === '${tool.name}'`),
      `handler dispatch branch for ${tool.name} must exist in mcp.mjs tools/call handler`,
    );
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
    // v3.3 规范分片文件名统一带 id 的 sha256 前 10 位哈希：<清洗前缀>-<hash>.json
    const canonicalLegacyName = `legacy_p1-${createHash('sha256').update('legacy_p1').digest('hex').slice(0, 10)}.json`;
    assert.equal(existsSync(join(dir, 'projects', canonicalLegacyName)), true);

    await store.saveProject({ id: 'new_p2', title: '新分片项目', sceneId: 'talking_head' });
    const all = await store.listProjects();
    assert.equal(all.length, 2);
    const deleted = await store.deleteProject('legacy_p1');
    assert.equal(deleted, true);
    assert.equal(existsSync(join(dir, 'projects', canonicalLegacyName)), false);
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

test('v3.3 E2E: scheduler queue execution & cancel, webhook test API & MCP #32', async () => {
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

    // 5. 新增/改动工具的 MCP 端点真实调用（需通过参数校验并执行 handler）
    const createProjRes = await httpJson(base, MCP_PATH, {
      method: 'POST',
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 40,
        method: 'tools/call',
        params: {
          name: 'commerce_create_project',
          arguments: { productName: 'MCP 指标测试品', sceneId: 'talking_head' },
        },
      }),
    });
    assert.equal(createProjRes.status, 200);
    assert.equal(createProjRes.data.error, undefined);
    const createdProj = JSON.parse(createProjRes.data.result.content[0].text).project;
    assert.ok(createdProj.id);

    const metricsRes = await httpJson(base, MCP_PATH, {
      method: 'POST',
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 41,
        method: 'tools/call',
        params: {
          name: 'commerce_update_project_metrics',
          arguments: { projectId: createdProj.id, gmv: 1234, orders: 2 },
        },
      }),
    });
    assert.equal(metricsRes.status, 200);
    assert.equal(metricsRes.data.error, undefined);
    const metricsPayload = JSON.parse(metricsRes.data.result.content[0].text);
    assert.equal(metricsPayload.ok, true);
    assert.equal(metricsPayload.metrics.gmv, 1234);
    assert.equal(metricsPayload.metrics.orders, 2);

    const listsRes = await httpJson(base, MCP_PATH, {
      method: 'POST',
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 42,
        method: 'tools/call',
        params: {
          name: 'commerce_manage_workbench',
          arguments: {
            action: 'update_compliance_lists',
            projectId: createdProj.id,
            blocklist: ['测试词'],
          },
        },
      }),
    });
    assert.equal(listsRes.status, 200);
    assert.equal(listsRes.data.error, undefined);
    const listsPayload = JSON.parse(listsRes.data.result.content[0].text);
    assert.equal(listsPayload.ok, true);
    assert.deepEqual(listsPayload.project.complianceConfig, { allowlist: [], blocklist: ['测试词'] });

    // 6. 每个注册工具都必须通过参数校验并真实进入 handler 分发，而不是停在缺少必填参数或返回「未知工具」
    const toolFixtures = {
      commerce_get_project: { projectId: createdProj.id },
      commerce_create_project: { productName: 'MCP 全量分发测试品', sceneId: 'talking_head' },
      commerce_update_script: { projectId: createdProj.id },
      commerce_check_compliance: { text: '全网第一好用' },
      commerce_export_bundle: { projectId: createdProj.id },
      commerce_create_batch: { mode: 'single_product_multi_scene', sceneIds: ['invalid_scene_fixture'], autoGenerate: false },
      commerce_manage_workbench: { action: 'export_assets' },
      commerce_schedule_and_notify: { action: 'list' },
      commerce_save_asset: { type: 'product', name: 'MCP 占位资产' },
      commerce_autopilot_campaign: {
        productName: 'MCP 占位商品',
        sceneIds: ['talking_head'],
        includePlatformCopy: false,
        autoFixCompliance: false,
      },
      commerce_update_project_metrics: { projectId: createdProj.id },
      commerce_start_generation: { projectId: 'proj_missing_fixture', target: 'lock_frame' },
      commerce_edit_shots: { projectId: 'proj_missing_fixture' },
    };
    for (const tool of MCP_TOOLS) {
      const args = toolFixtures[tool.name] ?? minimalArgsForTool(tool);
      const invoke = await httpJson(base, MCP_PATH, {
        method: 'POST',
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 100,
          method: 'tools/call',
          params: { name: tool.name, arguments: args },
        }),
      });
      assert.equal(invoke.status, 200, `${tool.name} call should return HTTP 200`);
      assert.equal(invoke.data.error, undefined, `${tool.name} must be dispatched, got ${JSON.stringify(invoke.data.error)}`);
      const contentText = String(invoke.data.result?.content?.[0]?.text ?? '');
      assert.ok(!contentText.includes('未知工具'), `${tool.name} must not return unknown tool error`);
      assert.ok(
        !contentText.includes('缺少必填参数')
          && !contentText.includes('类型应为')
          && !contentText.includes('只能取')
          && !contentText.includes('不支持的参数')
          && !contentText.includes('参数必须为 JSON 对象'),
        `${tool.name} 的参数应通过 schema 校验并进入 handler，实际响应: ${contentText.slice(0, 160)}`,
      );
    }
  } finally {
    await app.dispose();
    await rm(dataDir, { recursive: true, force: true });
  }
});
