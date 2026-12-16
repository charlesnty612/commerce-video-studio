import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as creativeFacade from '../miniapp/node/creative-engine.mjs';
import * as creativeDna from '../miniapp/node/creative/dna.mjs';
import * as creativeScripts from '../miniapp/node/creative/scripts.mjs';
import * as creativePrompts from '../miniapp/node/creative/prompts.mjs';
import { createScriptHandlers } from '../miniapp/node/pipeline/scripts.mjs';
import { CLIENT_FILES, start } from '../miniapp/node/server.mjs';
import { MCP_PATH, MCP_TOOLS } from '../miniapp/node/mcp.mjs';

const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

function createNoopLogger() {
  return { info() {}, warn() {}, error() {} };
}

function createFakeConnector() {
  return {
    async list() {
      return [];
    },
    async call(name) {
      throw new Error(`unexpected connector call in zero-credit v3.0 test: ${name}`);
    },
  };
}

test('v3.0 guard: server.mjs CLIENT_FILES covers every miniapp/client/js/*.js module', async () => {
  const jsDir = join(PLUGIN_ROOT, 'miniapp', 'client', 'js');
  const files = (await readdir(jsDir)).filter((f) => f.endsWith('.js')).sort();
  assert.ok(files.length >= 8, 'expected frontend JS modules');
  for (const filename of files) {
    const route = `/js/${filename}`;
    assert.ok(CLIENT_FILES.has(route), `CLIENT_FILES missing route ${route}`);
  }
});

test('v3.0 guard: frontend ESM imports resolve and all imported named symbols are exported', async () => {
  const jsDir = join(PLUGIN_ROOT, 'miniapp', 'client', 'js');
  const files = (await readdir(jsDir)).filter((f) => f.endsWith('.js')).sort();

  const exportMap = new Map();
  const sourceMap = new Map();

  for (const filename of files) {
    const code = await readFile(join(jsDir, filename), 'utf8');
    sourceMap.set(filename, code);
    const exports = new Set();

    for (const m of code.matchAll(/\bexport\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z0-9_$]+)/g)) {
      exports.add(m[1]);
    }
    for (const m of code.matchAll(/\bexport\s*\{([^}]+)\}/g)) {
      for (const part of m[1].split(',')) {
        const cleaned = part.trim();
        if (!cleaned) continue;
        const alias = cleaned.split(/\s+as\s+/i).pop().trim();
        if (alias) exports.add(alias);
      }
    }
    exportMap.set(filename, exports);
  }

  for (const [filename, code] of sourceMap.entries()) {
    for (const m of code.matchAll(/\bimport\s*\{([^}]+)\}\s*from\s*['"](\.\/[^'"]+)['"]/g)) {
      const target = m[2].replace(/^\.\//, '');
      assert.ok(exportMap.has(target), `${filename} imports missing module ./${target}`);
      const targetExports = exportMap.get(target);
      for (const part of m[1].split(',')) {
        const cleaned = part.trim();
        if (!cleaned) continue;
        const importedName = cleaned.split(/\s+as\s+/i)[0].trim();
        assert.ok(
          targetExports.has(importedName),
          `${filename} imports "${importedName}" from ./${target}, which does not export it`,
        );
      }
    }
  }
});

test('v3.0 guard: frontend views data-* attributes are bound in client JS', async () => {
  const jsDir = join(PLUGIN_ROOT, 'miniapp', 'client', 'js');
  const files = (await readdir(jsDir)).filter((f) => f.endsWith('.js')).sort();

  const emitted = new Set();
  const referenced = new Set();

  for (const filename of files) {
    const code = await readFile(join(jsDir, filename), 'utf8');
    if (filename.startsWith('views-')) {
      for (const m of code.matchAll(/\b(data-[a-z0-9-]+)=/g)) {
        emitted.add(m[1]);
      }
    }
    for (const m of code.matchAll(/\[(data-[a-z0-9-]+)(?:=|\])/g)) {
      referenced.add(m[1]);
    }
    for (const m of code.matchAll(/dataset\.([a-zA-Z0-9]+)/g)) {
      const kebab = `data-${m[1].replace(/([A-Z])/g, '-$1').toLowerCase()}`;
      referenced.add(kebab);
    }
  }

  assert.ok(emitted.size >= 20, `expected >= 20 emitted data-* attributes, got ${emitted.size}`);
  const missing = [...emitted].filter((attr) => !referenced.has(attr)).sort();
  assert.deepEqual(missing, [], `unreferenced data-* attributes in views: ${missing.join(', ')}`);
});

test('v3.0 modular architecture: creative-engine.mjs facade matches split creative/{dna,scripts,prompts}.mjs and pipeline/scripts.mjs', () => {
  assert.equal(creativeFacade.SPEAKING_CHARS_PER_SEC, creativeDna.SPEAKING_CHARS_PER_SEC);
  assert.equal(creativeFacade.evaluateShotPacing, creativeDna.evaluateShotPacing);
  assert.equal(creativeFacade.evaluateProjectPacing, creativeDna.evaluateProjectPacing);
  assert.equal(creativeFacade.buildDeterministicProductDna, creativeDna.buildDeterministicProductDna);
  assert.equal(creativeFacade.buildCreativePitches, creativeDna.buildCreativePitches);
  assert.equal(creativeFacade.buildSceneWorkflowScript, creativeScripts.buildSceneWorkflowScript);
  assert.equal(creativeFacade.compileImagePrompt, creativePrompts.compileImagePrompt);
  assert.equal(creativeFacade.compileVideoPrompt, creativePrompts.compileVideoPrompt);
  assert.equal(typeof createScriptHandlers, 'function');
  assert.equal(MCP_TOOLS.length, 36);
});

test('v3.0 E2E: POST /api/autopilot/campaign & MCP #29 commerce_autopilot_campaign (zero cloud video credits)', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'commerce-v30-'));
  const ac = new AbortController();
  const handle = await start({
    pluginRoot: PLUGIN_ROOT,
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    logger: createNoopLogger(),
    env: {},
    signal: ac.signal,
    connector: createFakeConnector(),
    agent: null,
  });

  try {
    const baseUrl = `http://127.0.0.1:${handle.port}`;

    // 1. HTTP E2E: multi-scene campaign with auto compliance fix + 4-platform copy + 3:4 carousel cards
    const httpRes = await fetch(`${baseUrl}/api/autopilot/campaign`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        productName: '冰感防晒冰袖',
        sellingPoints: ['UPF50+防晒', '全网第一凉感冰丝', '不勒手臂显瘦'],
        targetAudience: '通勤骑车女生',
        sceneIds: ['talking_head', 'ugc'],
        targetPlatform: 'xiaohongshu',
        includePlatformCopy: true,
        includeCarouselCards: true,
        carouselCount: 3,
        carouselTheme: 'minimal',
      }),
    });
    assert.equal(httpRes.status, 200);
    const camp = await httpRes.json();
    assert.equal(camp.ok, true);
    assert.equal(camp.createdCount, 2);
    assert.equal(camp.cloudVideoCreditsUsed, 0);
    assert.equal(camp.compliancePassedCount, 2);
    assert.equal(camp.carouselCardCount, 6);
    assert.equal(camp.items.length, 2);
    assert.equal(camp.items[0].productionMode, 'multi_shot', 'default productionMode should honor scene recommended multi_shot');
    assert.ok(camp.items[0].platformCopy?.platforms?.douyin?.title);
    assert.ok(camp.items[0].platformCopy?.platforms?.xiaohongshu?.title);
    assert.equal(camp.items[0].carouselCards.length, 3);
    assert.ok(
      !JSON.stringify(camp.items[0].platformCopy).includes('全网第一'),
      'autoFixCompliance must scrub banned superlatives from platformCopy',
    );
    assert.ok(
      !JSON.stringify(camp.items[0].carouselCards).includes('全网第一'),
      'autoFixCompliance must scrub banned superlatives from carouselCards',
    );

    // 1b. HTTP 400 validation checks
    for (const badBody of [
      { productName: '' },
      { productName: '测试品', sceneIds: ['nonexistent_scene'] },
      { productName: '测试品', duration: 999 },
      { productName: '测试品', brandAssetId: 'missing_brand' },
    ]) {
      const badRes = await fetch(`${baseUrl}/api/autopilot/campaign`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(badBody),
      });
      assert.equal(badRes.status, 400, `Expected 400 for ${JSON.stringify(badBody)}`);
    }

    // 1c. Happy-path Autopilot with brandAssetId + ipAvatarAssetId
    const dummyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    const upMedia = await fetch(`${baseUrl}/api/media/upload?filename=ip.png&kind=image`, {
      method: 'POST',
      body: dummyPng,
    }).then((r) => r.json());
    const brandAsset = await fetch(`${baseUrl}/api/assets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'brand', name: '品牌规范A', targetPlatform: 'douyin', hashtags: ['#品牌严选'] }),
    }).then((r) => r.json());
    const ipAsset = await fetch(`${baseUrl}/api/assets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'model',
        name: '主理人小美',
        styleId: 'studio_founder',
        isDigitalHuman: true,
        avatarMedia: upMedia.media,
        posePack: { talking_head: upMedia.media },
      }),
    }).then((r) => r.json());
    const boundCamp = await fetch(`${baseUrl}/api/autopilot/campaign`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        productName: '胶原精华液',
        sceneIds: ['talking_head'],
        targetPlatform: 'xiaohongshu',
        brandAssetId: brandAsset.asset.id,
        ipAvatarAssetId: ipAsset.asset.id,
        includeCarouselCards: false,
      }),
    }).then((r) => r.json());
    assert.equal(boundCamp.ok, true, JSON.stringify(boundCamp));
    assert.equal(boundCamp.cloudVideoCreditsUsed, 0);
    assert.equal(boundCamp.items[0].ipAvatarBound, true);
    assert.equal(boundCamp.items[0].targetPlatform, 'xiaohongshu');

    // 2. MCP tools/list exact count = 36
    const listRes = await fetch(`${baseUrl}${MCP_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    const listJson = await listRes.json();
    assert.equal(listJson.result.tools.length, 36);
    assert.ok(listJson.result.tools.some((t) => t.name === 'commerce_autopilot_campaign'));

    // 3. MCP #29 commerce_autopilot_campaign call
    const mcpRes = await fetch(`${baseUrl}${MCP_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'commerce_autopilot_campaign',
          arguments: {
            productName: '便携式筋膜枪',
            sellingPoints: ['静音大推力', '口袋便携'],
            sceneIds: ['snacks_daily'],
            duration: 12,
            includePlatformCopy: true,
            includeCarouselCards: false,
          },
        },
      }),
    });
    const mcpJson = await mcpRes.json();
    assert.equal(mcpJson.result.isError, undefined);
    const structured = mcpJson.result.structuredContent;
    assert.equal(structured.ok, true);
    assert.equal(structured.createdCount, 1);
    assert.equal(structured.cloudVideoCreditsUsed, 0);
    assert.equal(structured.items[0].sceneId, 'snacks_daily');
  } finally {
    await handle.dispose();
    await rm(dataDir, { recursive: true, force: true });
  }
});
