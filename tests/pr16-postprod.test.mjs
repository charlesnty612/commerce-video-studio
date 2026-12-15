import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  autoFixComplianceText,
  checkComplianceText,
  loadComplianceRules,
} from '../miniapp/node/compliance.mjs';
import {
  SAFE_ZONE_PRESETS,
  generateAssDocument,
  generateCoverCardAss,
  normalizePostProduction,
} from '../miniapp/node/post-production.mjs';

const PLUGIN_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const ASS_STYLE_FIELD_COUNT = 23;

function styleLines(ass) {
  return ass.split('\n').filter((line) => line.startsWith('Style: '));
}

function fontField(line) {
  return line.split(',')[1];
}

test('PR#16 M2 unit: ASS 字体名清洗防止逗号错位与换行注入，合法字体名保持不变', () => {
  const project = { productName: '冰丝防晒衣', shots: [{ seconds: 3, voiceover: '冰丝凉感' }] };

  // 1. 含逗号的字体名不得产生多余 Style 字段
  const commaAss = generateAssDocument({
    project,
    postProduction: { subtitleFont: 'Arial,Red', badgeText: '限时特惠' },
    width: 720,
    height: 1280,
  });
  const commaStyles = styleLines(commaAss);
  assert.equal(commaStyles.length, 3);
  for (const line of commaStyles) {
    assert.equal(line.split(',').length, ASS_STYLE_FIELD_COUNT, `Style 字段数必须为 ${ASS_STYLE_FIELD_COUNT}: ${line}`);
    assert.equal(fontField(line), 'ArialRed');
  }

  // 2. 含换行的字体名不得注入额外的 Dialogue 行
  const injectedFont = 'Arial\nDialogue: 1,0:00:00.00,0:00:01.00,Subtitle,,0,0,0,,HACK';
  const injectedAss = generateAssDocument({
    project,
    postProduction: { subtitleFont: injectedFont, badgeText: '限时特惠' },
    width: 720,
    height: 1280,
    cues: [{ start: 0, end: 2, text: '冰丝凉感' }],
  });
  assert.ok(
    !injectedAss.split('\n').some((line) => line.startsWith('Dialogue:') && line.includes('HACK')),
    '换行字体名不得注入额外 Dialogue 行',
  );
  for (const line of styleLines(injectedAss)) {
    assert.equal(line.split(',').length, ASS_STYLE_FIELD_COUNT);
    const font = fontField(line);
    for (const ch of ['\n', '\r', ',', '{', '}', '\\']) {
      assert.ok(!font.includes(ch), `Fontname 不得包含 ${JSON.stringify(ch)}: ${font}`);
    }
  }

  // 3. 花括号与反斜杠同样被清理
  const braceAss = generateAssDocument({
    project,
    postProduction: { subtitleFont: 'Bad{Font}\\Name', badgeText: '角标' },
    width: 720,
    height: 1280,
  });
  for (const line of styleLines(braceAss)) {
    assert.equal(fontField(line), 'BadFontName');
  }

  // 4. 显式 fontName 参数必须同样清洗（generateAssDocument / generateCoverCardAss）
  const explicitAss = generateAssDocument({
    project,
    postProduction: { subtitleFont: 'PingFang SC' },
    fontName: 'Fake,Font',
    width: 720,
    height: 1280,
  });
  for (const line of styleLines(explicitAss)) {
    assert.equal(line.split(',').length, ASS_STYLE_FIELD_COUNT);
    assert.equal(fontField(line), 'FakeFont');
  }

  const coverAss = generateCoverCardAss({
    project,
    postProduction: { subtitleFont: 'X,Y' },
    fontName: 'Fake\nDialogue: 2,0:00:00.00,0:00:05.00,CoverTitle,,0,0,0,,INJECT',
    width: 720,
    height: 1280,
  });
  assert.ok(
    !coverAss.split('\n').some((line) => line.startsWith('Dialogue:') && line.includes('INJECT')),
    '封面卡字体名不得注入 Dialogue 行',
  );
  for (const line of styleLines(coverAss)) {
    assert.equal(line.split(',').length, ASS_STYLE_FIELD_COUNT);
    assert.ok(!fontField(line).includes(','));
    assert.ok(!fontField(line).includes('}'));
    assert.ok(!fontField(line).includes('\\'));
  }

  // 5. 清洗后为空时回退到原有自动字体检测链
  const emptyFontCfg = normalizePostProduction({ subtitleFont: ' ,,\r\n{} ' });
  assert.equal(emptyFontCfg.subtitleFont, 'auto');
  const fallbackAss = generateAssDocument({
    project,
    postProduction: { subtitleFont: 'PingFang SC' },
    fontName: ' ,,\n{}',
    width: 720,
    height: 1280,
  });
  assert.equal(fontField(styleLines(fallbackAss)[0]), 'PingFang SC');
  const autoAss = generateAssDocument({
    project,
    postProduction: { subtitleFont: 'auto' },
    fontName: ' ,,\n{}',
    width: 720,
    height: 1280,
  });
  const autoFont = fontField(styleLines(autoAss)[0]);
  assert.ok(autoFont.length > 0 && autoFont !== 'auto', '清洗为空应回退到系统自动字体检测');
  const coverFallback = generateCoverCardAss({
    project,
    postProduction: { subtitleFont: 'Microsoft YaHei' },
    fontName: ',,{}',
    width: 720,
    height: 1280,
  });
  assert.equal(fontField(styleLines(coverFallback)[0]), 'Microsoft YaHei');

  // 6. 合法字体名行为保持不变
  for (const font of ['思源黑体', 'Microsoft YaHei', 'Noto Sans CJK SC']) {
    assert.equal(normalizePostProduction({ subtitleFont: font }).subtitleFont, font);
    const validAss = generateAssDocument({
      project,
      postProduction: { subtitleFont: font },
      width: 720,
      height: 1280,
    });
    for (const line of styleLines(validAss)) {
      assert.equal(fontField(line), font);
    }
    const validCover = generateCoverCardAss({
      project,
      postProduction: { subtitleFont: 'auto' },
      fontName: font,
      width: 720,
      height: 1280,
    });
    assert.equal(fontField(styleLines(validCover)[0]), font);
  }
});

test('PR#16 M2 unit: 安全区预设使用自有属性校验，constructor 等原型链键不再产生 NaN', () => {
  assert.equal(Object.getPrototypeOf(SAFE_ZONE_PRESETS), null, '安全区预设表应为无原型对象');
  assert.equal(SAFE_ZONE_PRESETS.constructor, undefined);

  for (const badKey of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf', 'not_exist']) {
    const pp = normalizePostProduction({ safeZonePreset: badKey });
    assert.equal(pp.safeZonePreset, 'douyin', `非法预设 ${badKey} 应回退到默认 douyin`);
    const ass = generateAssDocument({
      project: { productName: '测试', shots: [{ seconds: 3, voiceover: '你好' }] },
      postProduction: pp,
      width: 720,
      height: 1280,
    });
    assert.ok(!ass.includes('NaN'), `非法预设 ${badKey} 不得产生 NaN 边距`);
    assert.ok(ass.includes(',48,136,240,1'), '回退 douyin 后应使用 48/136/240 安全区边距');
  }

  // 合法预设与返回字段形状保持不变
  for (const [preset, expectedMargins] of [
    ['default', ',48,48,140,1'],
    ['douyin', ',48,136,240,1'],
    ['xiaohongshu', ',52,112,210,1'],
    ['channels', ',48,120,225,1'],
  ]) {
    assert.equal(normalizePostProduction({ safeZonePreset: preset }).safeZonePreset, preset);
    const ass = generateAssDocument({
      project: { productName: '测试', shots: [{ seconds: 3, voiceover: '你好' }] },
      postProduction: { safeZonePreset: preset },
      width: 720,
      height: 1280,
    });
    assert.ok(ass.includes(expectedMargins), `预设 ${preset} 边距不符`);
    assert.ok(!ass.includes('NaN'));
  }

  assert.deepEqual(
    Object.keys(normalizePostProduction({})).sort(),
    [
      'bgmDucking', 'bgmFadeInSec', 'bgmFadeOutSec', 'badgeEnabled', 'badgeText',
      'coverCardEnabled', 'coverTimestamp', 'coverTitle', 'customBgmMedia', 'karaokeHighlight',
      'normalizeLoudness', 'priceTag', 'safeZonePreset', 'sfxPreset', 'subtitleFont',
      'subtitleStyle', 'subtitlesEnabled', 'transition', 'transitionDuration', 'voiceSpeed',
      'watermarkMedia', 'watermarkOpacity', 'watermarkPosition',
    ].sort(),
  );
  // 原型链键同样不能绕过字幕样式白名单
  assert.equal(normalizePostProduction({ subtitleStyle: 'constructor' }).subtitleStyle, 'commerce_pop');
});

test('PR#16 M7 unit: 自定义黑名单下的自动修复建议避开当前生效规则并可收敛', async () => {
  const rules = await loadComplianceRules(PLUGIN_ROOT);

  // 1. 黑名单含「好物」「优选」时，自定义规则建议不再固定为「优选好物」
  const opts1 = { platform: 'all', allowlist: [], blocklist: ['好物', '优选'] };
  const text1 = '这款好物真的值得买';
  const scan1 = checkComplianceText(text1, rules, opts1);
  assert.equal(scan1.passed, false);
  const customHit1 = scan1.hits.find((h) => h.custom === true && h.word === '好物');
  assert.ok(customHit1, '应命中自定义黑名单词「好物」');
  assert.equal(typeof customHit1.suggestion, 'string');
  assert.ok(customHit1.suggestion.length > 0);
  assert.ok(!customHit1.suggestion.includes('好物') && !customHit1.suggestion.includes('优选'));
  assert.deepEqual(
    Object.keys(scan1).sort(),
    ['highCount', 'hits', 'mediumCount', 'passed', 'platform', 'score'],
  );
  assert.ok(
    ['word', 'category', 'severity', 'platforms', 'reason', 'suggestion', 'index', 'custom']
      .every((key) => Object.prototype.hasOwnProperty.call(customHit1, key)),
    'hits 元素字段形状保持不变',
  );
  const fixed1 = autoFixComplianceText(text1, rules, opts1);
  assert.ok(!fixed1.includes('好物') && !fixed1.includes('优选'), `修复结果仍含黑名单词: ${fixed1}`);
  assert.equal(checkComplianceText(fixed1, rules, opts1).passed, true);

  // 2. 仅黑名单含「好物」时同样通过，且默认无冲突时建议仍为「优选好物」
  const opts2 = { platform: 'all', allowlist: [], blocklist: ['好物'] };
  const fixed2 = autoFixComplianceText('一件真正的好物', rules, opts2);
  assert.ok(!fixed2.includes('好物'));
  assert.equal(checkComplianceText(fixed2, rules, opts2).passed, true);
  const noConflict = checkComplianceText('含秘方', rules, { platform: 'all', blocklist: ['秘方'] });
  assert.equal(noConflict.hits[0].suggestion, '优选好物');

  // 3. 全部候选都命中时返回空字符串并删除该词
  const optsAll = {
    platform: 'all',
    allowlist: [],
    blocklist: ['好物', '优选', '值得', '品质', '口碑', '实用', '人气', '日常', '好用', '这款', '推荐'],
  };
  const scanAll = checkComplianceText('这件好物', rules, optsAll);
  const hitAll = scanAll.hits.find((h) => h.word === '好物');
  assert.ok(hitAll);
  assert.equal(hitAll.suggestion, '', '候选全部命中时应返回空字符串');
  const fixedAll = autoFixComplianceText('这件好物', rules, optsAll);
  assert.equal(fixedAll, '这件', '建议为空字符串时表示删除命中的词');
  assert.equal(checkComplianceText(fixedAll, rules, optsAll).passed, true);

  // 4. 正常文案与内置规则行为保持不变
  const safeText = '冰丝防晒衣透气不闷汗';
  const safeScan = checkComplianceText(safeText, rules, { platform: 'douyin' });
  assert.equal(safeScan.passed, true);
  assert.equal(safeScan.score, 100);
  assert.equal(autoFixComplianceText(safeText, rules, { platform: 'douyin' }), safeText);

  const builtinText = '全网第一好用的冰丝防晒衣';
  const builtinFixed = autoFixComplianceText(builtinText, rules, { platform: 'douyin' });
  assert.equal(builtinFixed, '全网热门优选好用的冰丝防晒衣');
  assert.equal(checkComplianceText(builtinFixed, rules, { platform: 'douyin' }).passed, true);

  // allowlist 豁免行为保持不变
  const allowFix = autoFixComplianceText(builtinText, rules, { platform: 'douyin', allowlist: ['第一'] });
  assert.ok(allowFix.includes('第一'));
});
