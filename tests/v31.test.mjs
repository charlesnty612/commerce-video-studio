import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  autoFixComplianceText,
  checkComplianceText,
  loadComplianceRules,
} from '../miniapp/node/compliance.mjs';
import { MCP_PATH } from '../miniapp/node/mcp.mjs';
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

test('v3.1 unit: project-level compliance allowlist & blocklist overrides', async () => {
  const rules = await loadComplianceRules(PLUGIN_ROOT);
  const text = '全网第一好用的冰丝防晒衣，含有独家黑科技秘方';

  const baseScan = checkComplianceText(text, rules, { platform: 'douyin' });
  assert.equal(baseScan.passed, false);
  assert.ok(baseScan.hits.some((h) => h.word === '第一'));

  // Allowlist exempts "第一", blocklist flags "秘方"
  const customScan = checkComplianceText(text, rules, {
    platform: 'douyin',
    allowlist: ['第一'],
    blocklist: ['秘方'],
  });
  assert.equal(customScan.passed, false);
  assert.ok(!customScan.hits.some((h) => h.word === '第一'), 'allowlisted word must be exempted');
  assert.ok(customScan.hits.some((h) => h.word === '秘方' && h.custom === true), 'blocklisted word must be flagged');

  const fixed = autoFixComplianceText(text, rules, {
    platform: 'douyin',
    allowlist: ['第一'],
    blocklist: ['秘方'],
  });
  assert.ok(fixed.includes('第一'), 'allowlisted word must remain untouched by autoFix');
  assert.ok(!fixed.includes('秘方'), 'blocklisted word must be replaced by autoFix');
});

test('v3.1 E2E: Autopilot campaign grouping, project search/filter/clone/bulk-delete, dynamic shots, compliance lists, assets JSON & MCP #30', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cvs-v31-'));
  const app = await start({
    pluginRoot: PLUGIN_ROOT,
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
  });
  const base = `http://127.0.0.1:${app.port}`;

  try {
    // 1. Autopilot campaign stamps campaignId & campaignName
    const campRes = await httpJson(base, '/api/autopilot/campaign', {
      method: 'POST',
      body: JSON.stringify({
        productName: '冰丝防晒衣',
        sellingPoints: ['UPF50+', '冰感透气'],
        sceneIds: ['talking_head', 'ugc'],
        targetPlatform: 'douyin',
      }),
    });
    assert.equal(campRes.status, 200);
    assert.equal(campRes.data.createdCount, 2);
    const campaignId = campRes.data.campaignId;
    const firstProjId = campRes.data.items[0].projectId;
    assert.equal(campRes.data.items[0].project.campaignId, campaignId);

    // 2. GET /api/projects query filtering
    const byCamp = await httpJson(base, `/api/projects?campaignId=${encodeURIComponent(campaignId)}&scene=talking_head&q=${encodeURIComponent('防晒衣')}`);
    assert.equal(byCamp.status, 200);
    assert.equal(byCamp.data.projects.length, 1);
    assert.equal(byCamp.data.projects[0].id, firstProjId);

    // 3. Dynamic shot add / duration recalc / delete
    const initialShots = campRes.data.items[0].project.shots.length;
    const addRes = await httpJson(base, `/api/projects/${firstProjId}/shots`, {
      method: 'POST',
      body: JSON.stringify({ role: '细节特写', seconds: 5, voiceover: '面料超级透气不闷汗' }),
    });
    assert.equal(addRes.status, 200);
    assert.equal(addRes.data.project.shots.length, initialShots + 1);
    const addedShot = addRes.data.project.shots.at(-1);
    assert.equal(addedShot.seconds, 5);
    assert.equal(addRes.data.project.duration, Math.round(addRes.data.project.pacing.totalSeconds));

    const delShotRes = await httpJson(base, `/api/projects/${firstProjId}/shots/${addedShot.id}`, {
      method: 'DELETE',
    });
    assert.equal(delShotRes.status, 200);
    assert.equal(delShotRes.data.project.shots.length, initialShots);

    // 4. Project-level custom compliance blocklist / allowlist
    const compUpd = await httpJson(base, `/api/projects/${firstProjId}`, {
      method: 'PUT',
      body: JSON.stringify({
        complianceConfig: { allowlist: [], blocklist: ['冰丝'] },
      }),
    });
    assert.equal(compUpd.status, 200);
    assert.equal(compUpd.data.project.compliance.passed, false);
    assert.ok(compUpd.data.project.compliance.hits.some((h) => h.word === '冰丝'));

    // MCP commerce_check_compliance must also honor project-level custom blocklist
    const mcpComp = await httpJson(base, MCP_PATH, {
      method: 'POST',
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 19,
        method: 'tools/call',
        params: { name: 'commerce_check_compliance', arguments: { projectId: firstProjId } },
      }),
    });
    const mcpCompData = JSON.parse(mcpComp.data.result.content[0].text);
    assert.equal(mcpCompData.passed, false);
    assert.ok(mcpCompData.hits.some((h) => h.word === '冰丝'));

    // 5. Project clone & bulk delete
    const cloneRes = await httpJson(base, `/api/projects/${firstProjId}/clone`, {
      method: 'POST',
      body: JSON.stringify({ title: '防晒衣克隆测试' }),
    });
    assert.equal(cloneRes.status, 200);
    assert.equal(cloneRes.data.project.title, '防晒衣克隆测试');
    assert.notEqual(cloneRes.data.project.id, firstProjId);

    const bulkRes = await httpJson(base, '/api/projects/bulk-delete', {
      method: 'POST',
      body: JSON.stringify({ projectIds: [cloneRes.data.project.id] }),
    });
    assert.equal(bulkRes.status, 200);
    assert.equal(bulkRes.data.deletedCount, 1);

    // 6. Assets & custom templates JSON export / import
    await httpJson(base, '/api/assets', {
      method: 'POST',
      body: JSON.stringify({ type: 'brand', name: '测试品牌规范', payload: { badgeText: '官方正品' } }),
    });
    const expRes = await httpJson(base, '/api/assets/export');
    assert.equal(expRes.status, 200);
    assert.equal(expRes.data.schemaVersion, 'commerce-assets-v1');
    assert.ok(expRes.data.assets.length >= 1);

    const impRes = await httpJson(base, '/api/assets/import', {
      method: 'POST',
      body: JSON.stringify({
        assets: [{ type: 'brand', name: '导入品牌', payload: { priceTag: '¥89' } }],
        customTemplates: [{ title: '导入爆款模板', sceneId: 'ugc' }],
      }),
    });
    assert.equal(impRes.status, 200);
    assert.equal(impRes.data.importedAssetCount, 1);
    assert.equal(impRes.data.importedTemplateCount, 1);

    // 7. MCP #30 commerce_manage_workbench
    const mcpList = await httpJson(base, MCP_PATH, {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    const tools = mcpList.data?.result?.tools || [];
    assert.ok(tools.some((t) => t.name === 'commerce_manage_workbench'), 'MCP #30 must be registered');

    const mcpClone = await httpJson(base, MCP_PATH, {
      method: 'POST',
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'commerce_manage_workbench',
          arguments: { action: 'clone', projectId: firstProjId, title: 'MCP 克隆副本' },
        },
      }),
    });
    assert.equal(mcpClone.status, 200);
    const parsed = JSON.parse(mcpClone.data.result.content[0].text);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.project.title, 'MCP 克隆副本');
  } finally {
    await app.dispose();
    await rm(dataDir, { recursive: true, force: true });
  }
});
