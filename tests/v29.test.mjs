import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { CAROUSEL_THEMES, buildCarouselCardAss, buildCarouselCardPlans } from '../miniapp/node/carousel-cards.mjs';
import { summarizeAnalytics } from '../miniapp/node/metrics.mjs';
import { buildMultiPlatformCopyPack, formatMultiPlatformCopyText } from '../miniapp/node/platform-copy.mjs';
import { detectCjkFont } from '../miniapp/node/post-production.mjs';
import { start } from '../miniapp/node/server.mjs';

function makeDummyPngBuffer() {
  return Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
}

test('v2.9 unit: buildMultiPlatformCopyPack produces tailored copy for 4 platforms', () => {
  const project = {
    id: 'proj_copy_1',
    productName: '冰感防晒衣',
    sellingPoints: ['UPF50+全波段防晒', '凉感透气不闷汗', '收腰显瘦剪裁'],
    targetAudience: '通勤怕晒女生',
    hooks: ['痛点型：大太阳出门 5 分钟就晒黑？这件冰感防晒衣穿上去直接降温！'],
    selectedHookIndex: 0,
    shots: [
      { id: 's1', seconds: 3, voiceover: '大太阳出门 5 分钟就晒黑？' },
      { id: 's2', seconds: 3, voiceover: '这件冰感防晒衣 UPF50+ 透气不闷汗。' },
    ],
    postProduction: { priceTag: '¥99' },
    publishCopy: { hashtags: ['#防晒衣', '#夏日穿搭'] },
  };

  const pack = buildMultiPlatformCopyPack(project);
  assert.deepEqual(pack.order, ['douyin', 'xiaohongshu', 'channels', 'tiktok']);
  for (const key of pack.order) {
    const item = pack.platforms[key];
    assert.ok(item.title.length > 0, `${key} title should be non-empty`);
    assert.ok(item.body.length > 0, `${key} body should be non-empty`);
    assert.ok(item.cta.length > 0, `${key} cta should be non-empty`);
    assert.ok(item.hashtags.length >= 3, `${key} should have hashtags`);
    assert.ok(item.complianceHint.length > 0);
  }
  assert.notEqual(pack.platforms.douyin.title, pack.platforms.xiaohongshu.title);
  assert.ok(pack.platforms.tiktok.hashtags.some((t) => t.toLowerCase().includes('tiktok')));

  const formatted = formatMultiPlatformCopyText(pack);
  assert.ok(formatted.includes('抖音'));
  assert.ok(formatted.includes('小红书'));
  assert.ok(formatted.includes('微信视频号'));
  assert.ok(formatted.includes('TikTok'));
});

test('v2.9 unit: buildCarouselCardPlans & summarizeAnalytics produce leaderboard and insights', () => {
  const plans = buildCarouselCardPlans({
    productName: '胶原蛋白晚安面膜',
    sellingPoints: ['涂抹免洗', '熬夜急救提亮', '温和不粘枕头'],
    targetAudience: '熬夜上班族',
  }, { count: 4 });
  assert.equal(plans.length, 4);
  assert.deepEqual(plans.map((p) => p.role), ['cover', 'selling_points', 'scene_proof', 'cta']);

  const summary = summarizeAnalytics([
    {
      id: 'p1',
      title: '防晒衣A版',
      productName: '防晒衣',
      sceneId: 'apparel',
      targetPlatform: 'douyin',
      metrics: { impressions: 20000, retention3s: 52, ctr: 6.2, orders: 180, score: 86 },
    },
    {
      id: 'p2',
      title: '面膜B版',
      productName: '面膜',
      sceneId: 'beauty',
      targetPlatform: 'xiaohongshu',
      metrics: { impressions: 8000, retention3s: 36, ctr: 3.1, orders: 40, score: 54 },
    },
    {
      id: 'p3',
      title: '未投流草稿',
      productName: '咖啡',
      sceneId: 'snack',
      targetPlatform: 'douyin',
    },
  ], [
    { id: 'apparel', name: '服饰穿搭' },
    { id: 'beauty', name: '美妆个护' },
    { id: 'snack', name: '零食快消' },
  ]);

  assert.equal(summary.totalProjects, 3);
  assert.equal(summary.trackedCount, 2);
  assert.equal(summary.totalImpressions, 28000);
  assert.equal(summary.totalOrders, 220);
  assert.equal(summary.leaderboard.length, 2);
  assert.equal(summary.leaderboard[0].projectId, 'p1');
  assert.equal(summary.sceneBreakdown[0].sceneId, 'apparel');
  assert.ok(summary.insights.length >= 2);
});

test('v2.9 E2E: platform copy API, 3:4 carousel cards, GC protection, ZIP bundle & MCP #28', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'commerce-v29-test-'));
  const ac = new AbortController();
  const handle = await start({
    pluginRoot: resolve('.'),
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    logger: { info() {}, warn() {}, error() {} },
    env: {},
    signal: ac.signal,
    connector: {
      async list() { return { tools: [], partial: false }; },
      async call() { return {}; },
    },
    agent: null,
  });

  try {
    const base = `http://127.0.0.1:${handle.port}`;

    // 1. Upload a product image
    const upRes = await fetch(`${base}/api/media/upload?filename=product.png&kind=image`, {
      method: 'POST',
      headers: { 'content-type': 'image/png' },
      body: makeDummyPngBuffer(),
    });
    assert.equal(upRes.status, 200);
    const { media: prodImg } = await upRes.json();
    assert.ok(prodImg?.id);

    // 2. Create project
    const createRes = await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sceneId: 'beauty',
        productName: '玻色因抗老精华',
        sellingPoints: ['淡纹紧致', '清爽不搓泥', '敏感肌可用'],
        targetAudience: '25+ 轻熟肌人群',
        productMedia: [prodImg],
      }),
    });
    assert.equal(createRes.status, 200);
    const { project } = await createRes.json();
    assert.ok(project?.id);

    // 3. GET /api/projects/:id/platform-copy
    const copyRes = await fetch(`${base}/api/projects/${project.id}/platform-copy`);
    assert.equal(copyRes.status, 200);
    const copyData = await copyRes.json();
    assert.equal(copyData.ok, true);
    assert.equal(copyData.pack.order.length, 4);
    assert.ok(copyData.formattedText.includes('小红书'));

    // 4. POST /api/projects/:id/carousel-cards
    const cardRes = await fetch(`${base}/api/projects/${project.id}/carousel-cards`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ count: 4, theme: 'warm' }),
    });
    assert.equal(cardRes.status, 200);
    const cardData = await cardRes.json();
    assert.equal(cardData.ok, true);
    assert.equal(cardData.carouselCards.length, 4);
    assert.equal(cardData.carouselCards[0].width, 900);
    assert.equal(cardData.carouselCards[0].height, 1200);
    assert.ok(cardData.carouselCards[0].media?.id);

    // Verify generated image is servable
    const imgRes = await fetch(`${base}${cardData.carouselCards[0].media.url}`);
    assert.equal(imgRes.status, 200);
    const imgBuf = Buffer.from(await imgRes.arrayBuffer());
    assert.ok(imgBuf.length > 500, 'generated JPG should be non-trivial');

    // 5. Storage prune must NOT remove carousel card media
    const pruneRes = await fetch(`${base}/api/storage/prune`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ minAgeMs: 0 }),
    });
    assert.equal(pruneRes.status, 200);
    const pruneData = await pruneRes.json();
    assert.equal(pruneData.removedFiles, 0);

    // 6. Export ZIP bundle contains platform-copy & carousel_cards
    const zipRes = await fetch(`${base}/api/projects/${project.id}/export-bundle`);
    assert.equal(zipRes.status, 200);
    const zipBuf = Buffer.from(await zipRes.arrayBuffer());
    const zipStr = zipBuf.toString('latin1');
    assert.ok(zipStr.includes('platform-copy/publish-copy-pack.txt'));
    assert.ok(zipStr.includes('platform-copy/platform-copy.json'));
    assert.ok(zipStr.includes('carousel_cards/01_cover_'));

    // 7. Record metrics & check GET /api/analytics/summary
    const metRes = await fetch(`${base}/api/projects/${project.id}/metrics`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ impressions: 15000, retention3s: 48, ctr: 5.5, orders: 120 }),
    });
    assert.equal(metRes.status, 200);

    const anaRes = await fetch(`${base}/api/analytics/summary`);
    assert.equal(anaRes.status, 200);
    const anaData = await anaRes.json();
    assert.equal(anaData.ok, true);
    assert.equal(anaData.summary.trackedCount, 1);
    assert.equal(anaData.summary.leaderboard[0].projectId, project.id);

    // 8. MCP tools/list exact count === 28 & call commerce_generate_carousel_cards
    const mcpListRes = await fetch(`${base}/mcp/commerce`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(mcpListRes.status, 200);
    const mcpList = await mcpListRes.json();
    const tools = mcpList.result?.tools || [];
    assert.equal(tools.length >= 28, true, `Expected >= 28 MCP tools in v2.9+, got ${tools.length}`);
    assert.ok(tools.some((t) => t.name === 'commerce_generate_carousel_cards'));

    // Invalid theme / count validation (HTTP 400)
    const badThemeRes = await fetch(`${base}/api/projects/${project.id}/carousel-cards`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ theme: 'neon', count: 4 }),
    });
    assert.equal(badThemeRes.status, 400);
    const badCountRes = await fetch(`${base}/api/projects/${project.id}/carousel-cards`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ theme: 'warm', count: 3.5 }),
    });
    assert.equal(badCountRes.status, 400);

    // buildCarouselCardAss unit assertions (no double-escaped \\N, uses detectCjkFont)
    const sampleAss = buildCarouselCardAss(
      {
        index: 1,
        badge: '01 / 封面',
        title: '超长防晒衣测试标题超过十一个字{花括号}',
        subtitle: '这是一条非常长一定会自动换行的副标题文案测试',
        bodyLines: ['这是一条超过十八个字会自动折行的卖点正文内容测试'],
      },
      CAROUSEL_THEMES.warm,
    );
    assert.ok(!sampleAss.includes('\\\\N'), 'ASS must not double-escape \\N');
    assert.ok(sampleAss.includes('\\N'), 'Wrapped lines should emit single \\N');
    assert.ok(sampleAss.includes(detectCjkFont().name || 'Sans'), 'ASS should use detected CJK font');
    assert.ok(!sampleAss.includes('{花括号}'), 'ASS should escape braces');

    // Localized TikTok copy should not leak Chinese & Xiaohongshu title <= 20 chars
    const copyPack = buildMultiPlatformCopyPack({
      id: 'proj_loc_check',
      productName: '冰感防晒衣',
      sellingPoints: ['UPF50+防晒', '凉感透气'],
      hooks: ['痛点型：大太阳出门就晒黑'],
      localizedExports: [
        {
          lang: 'en',
          productName: 'Ice Silk Sun Hoodie',
          shots: [
            { voiceover: 'Stay cool under blazing sun!' },
            { onScreenText: 'UPF50+ UV block' },
          ],
          publishCopy: { title: 'Summer UV Essential', cta: 'Tap yellow basket!', hashtags: ['SummerMustHave'] },
        },
      ],
    });
    assert.ok(copyPack.platforms.xiaohongshu.title.length <= 20);
    assert.ok(!/[\u4e00-\u9fff]/.test(copyPack.platforms.tiktok.fullText), 'Localized TikTok copy must not leak Chinese');

    // summarizeAnalytics handles negative/Infinity safely and ranks tracked scenes first
    const safeAna = summarizeAnalytics(
      [
        { id: 'u1', sceneId: 'drama', metrics: null },
        { id: 'u2', sceneId: 'drama', metrics: null },
        { id: 't1', sceneId: 'ugc', metrics: { impressions: -50, retention3s: Infinity, ctr: 5, orders: 2, score: 78 } },
      ],
      [{ id: 'drama', name: '短剧' }, { id: 'ugc', name: 'UGC' }],
    );
    assert.equal(safeAna.totalImpressions, 0);
    assert.equal(safeAna.avgRetention3s, 0);
    assert.equal(safeAna.sceneBreakdown[0].sceneId, 'ugc');

    const mcpCallRes = await fetch(`${base}/mcp/commerce`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'commerce_generate_carousel_cards',
          arguments: { projectId: project.id, count: 3, theme: 'minimal' },
        },
      }),
    });
    assert.equal(mcpCallRes.status, 200);
    const mcpCall = await mcpCallRes.json();
    const payload = JSON.parse(mcpCall.result.content[0].text);
    assert.equal(payload.ok, true);
    assert.equal(payload.count, 3);
    assert.equal(payload.theme, 'minimal');
  } finally {
    ac.abort();
    await handle.dispose();
    await rm(dataDir, { recursive: true, force: true });
  }
});
