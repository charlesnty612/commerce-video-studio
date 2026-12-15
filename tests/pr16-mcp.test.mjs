import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { MCP_PATH, MCP_TOOLS } from '../miniapp/node/mcp.mjs';
import { start } from '../miniapp/node/server.mjs';

const PLUGIN_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

async function httpJson(base, path, options = {}) {
  const res = await fetch(`${base}${path}`, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function mcpCall(base, name, args = {}, id = 1) {
  return httpJson(base, MCP_PATH, {
    method: 'POST',
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
}

function errorText(res) {
  return String(res.data?.result?.content?.[0]?.text ?? '');
}

test('PR#16 M9/L4 schema: 33 个 MCP 工具 schema 一致，新工具与合规名单说明完整', async () => {
  assert.equal(MCP_TOOLS.length, 33, '应包含 33 个 MCP 工具');
  const seen = new Set();
  for (const tool of MCP_TOOLS) {
    assert.ok(tool && typeof tool.name === 'string' && tool.name.length > 0);
    assert.ok(!seen.has(tool.name), `重复工具名: ${tool.name}`);
    seen.add(tool.name);
    assert.ok(typeof tool.description === 'string' && tool.description.trim().length >= 8);
    assert.equal(tool.inputSchema?.type, 'object');
    assert.ok(tool.inputSchema?.properties && typeof tool.inputSchema.properties === 'object');
    for (const key of (tool.inputSchema.required || [])) {
      assert.ok(
        Object.prototype.hasOwnProperty.call(tool.inputSchema.properties, key),
        `${tool.name} required ${key} 未定义在 properties 中`,
      );
    }
  }

  const metricsTool = MCP_TOOLS.find((t) => t.name === 'commerce_update_project_metrics');
  assert.ok(metricsTool, '必须注册 commerce_update_project_metrics');
  assert.deepEqual(metricsTool.inputSchema.required, ['projectId']);
  assert.equal(metricsTool.inputSchema.additionalProperties, false);
  const metricsProps = metricsTool.inputSchema.properties;
  assert.equal(metricsProps.projectId.type, 'string');
  assert.equal(metricsProps.impressions.type, 'number');
  assert.equal(metricsProps.retention3s.type, 'number');
  assert.equal(metricsProps.ctr.type, 'number');
  assert.equal(metricsProps.orders.type, 'number');
  assert.equal(metricsProps.gmv.type, 'number');
  assert.equal(metricsProps.winningVariantTag.type, 'string');
  assert.equal(metricsProps.notes.type, 'string');

  const manageTool = MCP_TOOLS.find((t) => t.name === 'commerce_manage_workbench');
  assert.ok(manageTool);
  assert.match(manageTool.inputSchema.properties.allowlist.description, /不传/, 'allowlist 描述应说明未传时保留旧值');
  assert.match(manageTool.inputSchema.properties.blocklist.description, /不传/, 'blocklist 描述应说明未传时保留旧值');

  // handler 分发区域必须同时存在新工具与修改工具的显式分支
  const source = await readFile(join(PLUGIN_ROOT, 'miniapp', 'node', 'mcp.mjs'), 'utf8');
  const dispatchStart = source.indexOf("if (method === 'tools/call')");
  assert.ok(dispatchStart > 0);
  const handlerRegion = source.slice(dispatchStart);
  for (const tool of MCP_TOOLS) {
    assert.ok(
      handlerRegion.includes(`toolName === '${tool.name}'`),
      `${tool.name} 缺少 tools/call 分发分支`,
    );
  }
});

test('PR#16 M9/L4 E2E: MCP 录入投放指标闭环 ROI，update_compliance_lists 只更新传入一侧', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cvs-pr16-mcp-'));
  const app = await start({
    pluginRoot: PLUGIN_ROOT,
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
  });
  const base = `http://127.0.0.1:${app.port}`;

  try {
    // 0. tools/list 精确返回 33 个工具，且包含新增/改动工具
    const listRes = await httpJson(base, MCP_PATH, {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.data.result.tools.length, 33);
    assert.ok(listRes.data.result.tools.some((t) => t.name === 'commerce_update_project_metrics'));
    assert.ok(listRes.data.result.tools.some((t) => t.name === 'commerce_manage_workbench'));

    // 1. 创建项目并记录一笔生成成本
    const createRes = await httpJson(base, '/api/projects', {
      method: 'POST',
      body: JSON.stringify({ productName: '胶原蛋白面膜', sceneId: 'beauty', duration: 12 }),
    });
    assert.equal(createRes.status, 200);
    const projectId = createRes.data.project.id;

    const ledgerRes = await httpJson(base, '/api/ledger/record', {
      method: 'POST',
      body: JSON.stringify({
        projectId,
        type: 'video_gen',
        tier: 'fast_hd',
        shotCount: 3,
        renderDurationMs: 4200,
      }),
    });
    assert.equal(ledgerRes.status, 200);
    assert.equal(ledgerRes.data.entry.estimatedCredits, 6);

    // 2. 参数校验：缺少 projectId / 项目不存在均返回工具错误而非崩溃
    const missingProject = await mcpCall(base, 'commerce_update_project_metrics', { gmv: 100 });
    assert.equal(missingProject.data.error, undefined);
    assert.equal(missingProject.data.result.isError, true);
    assert.ok(errorText(missingProject).includes('缺少必填参数 projectId'));

    const missingTarget = await mcpCall(base, 'commerce_update_project_metrics', { projectId: 'proj_missing', gmv: 100 });
    assert.equal(missingTarget.data.error, undefined);
    assert.equal(missingTarget.data.result.isError, true);
    assert.ok(errorText(missingTarget).includes('不存在'));

    // 3. MCP 录入完整投放指标
    const fullUpdate = await mcpCall(base, 'commerce_update_project_metrics', {
      projectId,
      impressions: 12000,
      retention3s: 45,
      ctr: 5.2,
      orders: 18,
      gmv: 1800,
      winningVariantTag: 'A',
      notes: 'MCP 录入投放数据',
    });
    assert.equal(fullUpdate.status, 200);
    assert.equal(fullUpdate.data.error, undefined);
    assert.equal(fullUpdate.data.result.isError, undefined);
    const fullData = fullUpdate.data.result.structuredContent;
    assert.equal(fullData.ok, true);
    assert.equal(fullData.metrics.impressions, 12000);
    assert.equal(fullData.metrics.retention3s, 45);
    assert.equal(fullData.metrics.ctr, 5.2);
    assert.equal(fullData.metrics.orders, 18);
    assert.equal(fullData.metrics.gmv, 1800);
    assert.equal(fullData.metrics.winningVariantTag, 'A');
    assert.equal(fullData.metrics.notes, 'MCP 录入投放数据');
    assert.equal(fullData.project.metrics.gmv, 1800);

    // 4. GET /api/projects/:id/cost 能算出 ROI（6 积分 × 1.5 元 = 9 元成本，1800 / 9 = 200）
    const costRes = await httpJson(base, `/api/projects/${projectId}/cost`);
    assert.equal(costRes.status, 200);
    assert.equal(costRes.data.cost.totalCredits, 6);
    assert.equal(costRes.data.cost.totalCostCny, 9);
    assert.equal(costRes.data.cost.gmv, 1800);
    assert.equal(costRes.data.cost.orders, 18);
    assert.equal(costRes.data.cost.roi, 200);
    assert.ok(costRes.data.cost.tierAdvice.includes('200x'));

    // 5. 只传 gmv 时，其余字段（含 winningVariantTag）必须保留旧值
    const partialUpdate = await mcpCall(base, 'commerce_update_project_metrics', { projectId, gmv: 2700 });
    assert.equal(partialUpdate.data.error, undefined);
    const partialMetrics = partialUpdate.data.result.structuredContent.metrics;
    assert.equal(partialMetrics.impressions, 12000);
    assert.equal(partialMetrics.retention3s, 45);
    assert.equal(partialMetrics.ctr, 5.2);
    assert.equal(partialMetrics.orders, 18);
    assert.equal(partialMetrics.gmv, 2700);
    assert.equal(partialMetrics.winningVariantTag, 'A');
    assert.equal(partialMetrics.notes, 'MCP 录入投放数据');
    const costAfterPartial = await httpJson(base, `/api/projects/${projectId}/cost`);
    assert.equal(costAfterPartial.data.cost.roi, 300);

    // 6. ROI 通过 MCP 工具闭环可读
    const roiRes = await mcpCall(base, 'commerce_get_viral_dna_and_roi', { projectId });
    assert.equal(roiRes.data.error, undefined);
    const roiData = roiRes.data.result.structuredContent;
    assert.equal(roiData.projectCost.gmv, 2700);
    assert.equal(roiData.projectCost.roi, 300);

    // 7. 传空 winningVariantTag 可显式清除，其它字段仍保留
    const clearWinner = await mcpCall(base, 'commerce_update_project_metrics', { projectId, winningVariantTag: '' });
    assert.equal(clearWinner.data.error, undefined);
    const clearedMetrics = clearWinner.data.result.structuredContent.metrics;
    assert.equal(clearedMetrics.winningVariantTag, null);
    assert.equal(clearedMetrics.gmv, 2700);
    assert.equal(clearedMetrics.orders, 18);

    // 8. update_compliance_lists 只传一侧时不得清空另一侧
    const bothLists = await mcpCall(base, 'commerce_manage_workbench', {
      action: 'update_compliance_lists',
      projectId,
      allowlist: ['冰丝'],
      blocklist: ['秘方'],
    });
    assert.equal(bothLists.data.error, undefined);
    assert.equal(bothLists.data.result.isError, undefined);
    assert.deepEqual(bothLists.data.result.structuredContent.project.complianceConfig, {
      allowlist: ['冰丝'],
      blocklist: ['秘方'],
    });

    const allowOnly = await mcpCall(base, 'commerce_manage_workbench', {
      action: 'update_compliance_lists',
      projectId,
      allowlist: ['全网第一'],
    });
    assert.equal(allowOnly.data.error, undefined);
    assert.equal(allowOnly.data.result.isError, undefined);
    assert.deepEqual(allowOnly.data.result.structuredContent.project.complianceConfig, {
      allowlist: ['全网第一'],
      blocklist: ['秘方'],
    });

    const blockOnly = await mcpCall(base, 'commerce_manage_workbench', {
      action: 'update_compliance_lists',
      projectId,
      blocklist: ['好物'],
    });
    assert.equal(blockOnly.data.error, undefined);
    assert.equal(blockOnly.data.result.isError, undefined);
    assert.deepEqual(blockOnly.data.result.structuredContent.project.complianceConfig, {
      allowlist: ['全网第一'],
      blocklist: ['好物'],
    });

    const getProject = await mcpCall(base, 'commerce_get_project', { projectId });
    const persisted = getProject.data.result.structuredContent.project;
    assert.deepEqual(persisted.complianceConfig, { allowlist: ['全网第一'], blocklist: ['好物'] });

    const missingListsTarget = await mcpCall(base, 'commerce_manage_workbench', {
      action: 'update_compliance_lists',
      projectId: 'proj_missing',
      allowlist: ['x'],
    });
    assert.equal(missingListsTarget.data.error, undefined);
    assert.equal(missingListsTarget.data.result.isError, true);
    assert.ok(errorText(missingListsTarget).includes('不存在'));
  } finally {
    await app.dispose();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('PR#16 R5 contract: commerce_update_script 声明 shots 增量 id 与 deletedShotIds', async () => {
  const tool = MCP_TOOLS.find((t) => t.name === 'commerce_update_script');
  assert.ok(tool, '必须注册 commerce_update_script');
  const schema = tool.inputSchema;
  assert.equal(schema.type, 'object');
  assert.equal(schema.additionalProperties, false);
  const props = schema.properties;

  assert.equal(props.deletedShotIds.type, 'array');
  assert.equal(props.deletedShotIds.items.type, 'string');
  assert.match(props.deletedShotIds.description, /删除/);

  assert.equal(props.shots.type, 'array');
  assert.equal(props.shots.items.type, 'object');
  const shotProps = props.shots.items.properties;
  for (const field of ['id', 'role', 'seconds', 'visualCn', 'cameraHint', 'voiceover', 'onScreenText']) {
    assert.ok(shotProps[field], `shots.items.properties 缺少 ${field}`);
  }
  assert.equal(shotProps.id.type, 'string');
  assert.equal(shotProps.seconds.type, 'number');
  assert.equal(props.shots.items.required, undefined, 'shots.items 不应把 id 设为 schema 必填（运行时支持缺 id 位置回退，文档标注不推荐）');
  assert.match(props.shots.description, /位置/);

  assert.match(tool.description, /增量/);
  assert.match(tool.description, /deletedShotIds/);
  assert.match(tool.description, /add_shot/);
  assert.match(tool.description, /commerce_edit_shots/);
  assert.match(props.shots.description, /增量/);
  assert.match(props.shots.description, /id/);
  assert.match(props.shots.description, /未知 id 忽略/);
  assert.match(props.shots.description, /六个字段/);

  // dispatch 分支必须把 deletedShotIds 透传给 pipeline.updateScript
  const source = await readFile(join(PLUGIN_ROOT, 'miniapp', 'node', 'mcp.mjs'), 'utf8');
  const dispatchStart = source.indexOf("if (toolName === 'commerce_update_script')");
  assert.ok(dispatchStart > 0);
  const branch = source.slice(dispatchStart, source.indexOf("if (toolName === 'commerce_check_compliance')", dispatchStart));
  assert.ok(branch.includes('patch.deletedShotIds = args.deletedShotIds'));
  assert.ok(branch.includes('patch.shots = args.shots'));
});

test('PR#16 R5 E2E: MCP commerce_update_script 按分镜 id 增量更新与 deletedShotIds 删除', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cvs-pr16-mcp-script-'));
  const app = await start({
    pluginRoot: PLUGIN_ROOT,
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
  });
  const base = `http://127.0.0.1:${app.port}`;

  try {
    const createRes = await mcpCall(base, 'commerce_create_project', {
      productName: 'MCP增量脚本测试品',
      sceneId: 'talking_head',
      productionMode: 'multi_shot',
    });
    assert.equal(createRes.status, 200);
    assert.equal(createRes.data.error, undefined);
    assert.equal(createRes.data.result.isError, undefined);
    const created = createRes.data.result.structuredContent.project;
    assert.ok(created.shots.length >= 2, '多镜项目应至少有 2 个分镜');
    const shotIds = created.shots.map((s) => s.id);
    const originalVoiceover2 = created.shots[1].voiceover;

    // 1. 按 id 只改 shot_1 口播：未传字段保留原值，其它分镜不被位置误改
    const editRes = await mcpCall(base, 'commerce_update_script', {
      projectId: created.id,
      shots: [{ id: 'shot_1', voiceover: 'MCP按id改的口播' }],
    });
    assert.equal(editRes.status, 200);
    assert.equal(editRes.data.error, undefined);
    assert.equal(editRes.data.result.isError, undefined);
    const edited = editRes.data.result.structuredContent.project;
    assert.equal(edited.shots.find((s) => s.id === 'shot_1').voiceover, 'MCP按id改的口播');
    assert.equal(edited.shots.find((s) => s.id === 'shot_1').role, created.shots[0].role, '未传字段保留原值');
    assert.equal(edited.shots.find((s) => s.id === 'shot_2').voiceover, originalVoiceover2, '其它分镜口播不应被误改');
    assert.equal(edited.shots.length, shotIds.length, '增量更新不新增/不删除分镜');
    assert.deepEqual(edited.shots.map((s) => s.id), shotIds);

    // 2. 未知 id 被忽略且不新增分镜
    const unknownRes = await mcpCall(base, 'commerce_update_script', {
      projectId: created.id,
      shots: [{ id: 'shot_unknown', voiceover: '未知镜不应生效' }],
    });
    assert.equal(unknownRes.data.error, undefined);
    assert.equal(unknownRes.data.result.isError, undefined);
    const afterUnknown = unknownRes.data.result.structuredContent.project;
    assert.equal(afterUnknown.shots.length, shotIds.length, '未知 id 不应新增分镜');
    assert.deepEqual(afterUnknown.shots.map((s) => s.id), shotIds);
    assert.equal(afterUnknown.shots[0].voiceover, 'MCP按id改的口播');
    assert.ok(!afterUnknown.shots.some((s) => s.voiceover === '未知镜不应生效'));

    // 3. deletedShotIds 删除分镜并重排 order
    const removeId = shotIds[0];
    const expectedDuration = created.shots
      .filter((s) => s.id !== removeId)
      .reduce((sum, s) => sum + Number(s.seconds), 0);
    const deleteRes = await mcpCall(base, 'commerce_update_script', {
      projectId: created.id,
      deletedShotIds: [removeId],
    });
    assert.equal(deleteRes.data.error, undefined);
    assert.equal(deleteRes.data.result.isError, undefined);
    const afterDelete = deleteRes.data.result.structuredContent.project;
    assert.equal(afterDelete.shots.length, shotIds.length - 1);
    assert.equal(afterDelete.shots.some((s) => s.id === removeId), false);
    assert.deepEqual(afterDelete.shots.map((s) => s.id), shotIds.slice(1));
    assert.deepEqual(afterDelete.shots.map((s) => s.order), afterDelete.shots.map((_, idx) => idx + 1));
    assert.equal(afterDelete.duration, expectedDuration, '删除后应按剩余分镜秒数重算总时长');
    assert.equal('deletedShotIds' in afterDelete, false, 'deletedShotIds 不应写入项目对象');

    // 4. 未知顶层参数仍被 additionalProperties: false 拒绝
    const badArgRes = await mcpCall(base, 'commerce_update_script', {
      projectId: created.id,
      unknownField: 123,
    });
    assert.equal(badArgRes.data.error, undefined);
    assert.equal(badArgRes.data.result.isError, true);
    assert.ok(errorText(badArgRes).includes('不支持的参数 unknownField'));
  } finally {
    await app.dispose();
    await rm(dataDir, { recursive: true, force: true });
  }
});
