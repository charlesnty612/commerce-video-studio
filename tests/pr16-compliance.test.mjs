import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  autoFixComplianceText,
  checkComplianceText,
  loadComplianceRules,
} from '../miniapp/node/compliance.mjs';

const PLUGIN_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

test('PR#16 B3 unit: 内置规则建议同样避开自定义黑名单，check 建议与 autoFix 替换同源', async () => {
  const rules = await loadComplianceRules(PLUGIN_ROOT);
  const text = '全网第一好用的防晒衣';
  const opts = { platform: 'douyin', blocklist: ['优选'] };

  const report = checkComplianceText(text, rules, opts);
  assert.equal(report.passed, false);
  const hit = report.hits.find((item) => item.word === '第一');
  assert.ok(hit, '应命中内置极限词规则「第一」');
  assert.ok(!hit.suggestion.includes('优选'), `内置规则建议不应包含自定义黑名单词: ${hit.suggestion}`);
  assert.equal(hit.suggestion, '备受欢迎的选择', '应回退到规则建议中的下一个安全候选');

  const fixed = autoFixComplianceText(text, rules, opts);
  assert.equal(fixed, text.replace('第一', hit.suggestion), 'autoFix 的替换值应与 check 返回的 suggestion 一致');
  assert.ok(!fixed.includes('优选'));
  assert.equal(checkComplianceText(fixed, rules, opts).passed, true);

  // 规则建议的 '/' 候选与兜底候选全部命中时返回空串（删除该词），与自定义规则语义一致。
  const allBlockedOpts = {
    platform: 'douyin',
    blocklist: ['热门', '优选', '备受欢迎', '好物', '值得', '品质', '口碑', '推荐', '实用', '人气', '日常', '好用', '这款'],
  };
  const blockedReport = checkComplianceText('全网第一的防晒衣', rules, allBlockedOpts);
  const blockedHit = blockedReport.hits.find((item) => item.word === '第一');
  assert.ok(blockedHit);
  assert.equal(blockedHit.suggestion, '', '内置规则候选全部命中时应返回空字符串表示删除');
  const blockedFixed = autoFixComplianceText('全网第一的防晒衣', rules, allBlockedOpts);
  assert.equal(blockedFixed, '全网的防晒衣');
  assert.equal(checkComplianceText(blockedFixed, rules, allBlockedOpts).passed, true);

  // 不得污染缓存的官方规则数据：未配置黑名单时仍应返回首选建议。
  const plainReport = checkComplianceText(text, rules, { platform: 'douyin' });
  const plainHit = plainReport.hits.find((item) => item.word === '第一');
  assert.equal(plainHit.suggestion, '热门优选');
});

test('PR#16 B4 unit: autoFix 上下文感知收敛，删除拼接命中与无建议规则', async () => {
  const rules = await loadComplianceRules(PLUGIN_ROOT);

  // 复现：替换「好物」后若与相邻「感」拼出新的自定义黑名单词「手感」，应改选上下文中安全的候选。
  const opts = { platform: 'douyin', blocklist: ['手感', '好物'] };
  const text = '这个好物感很好';
  const fixed = autoFixComplianceText(text, rules, opts);
  assert.notEqual(fixed, '这个值得入手感很好', '不应停在仍命中「手感」的单轮修复结果');
  assert.ok(!fixed.includes('好物'));
  assert.ok(!fixed.includes('手感'));
  assert.ok(fixed.includes('感很好'), '未命中的原文片段必须保留');
  assert.equal(checkComplianceText(fixed, rules, opts).passed, true);

  // 删除命中后的拼接由收尾检测只做删除（不再短语替换），多轮删除后收敛。
  const joinRules = [
    { pattern: 'X', category: '测试', severity: 'high', reason: '无建议规则', platforms: ['all'] },
    { pattern: 'ab', category: '测试', severity: 'high', reason: '删除后拼接命中', suggestion: '安全短语', platforms: ['all'] },
    { pattern: 'cd', category: '测试', severity: 'high', reason: '再次拼接命中', suggestion: '另一个安全短语', platforms: ['all'] },
  ];
  const joined = autoFixComplianceText('caXbd', joinRules, { platform: 'all' });
  assert.equal(joined, '', '收尾检测应逐轮删除拼接命中，且不做短语替换');
  assert.equal(checkComplianceText(joined, joinRules, { platform: 'all' }).passed, true);

  // 极端嵌套拼接链（超过 8 轮）仍要保证最终文本不命中任何生效规则。
  const nestedRules = [{ pattern: 'X', category: '测试', severity: 'high', reason: '无建议规则', platforms: ['all'] }];
  let nestedText = 'X';
  for (const pair of ['ab', 'cd', 'ef', 'gh', 'ij', 'kl', 'mn', 'op', 'qr', 'st']) {
    nestedRules.push({ pattern: pair, category: '测试', severity: 'high', reason: '嵌套拼接命中', suggestion: '安全短语', platforms: ['all'] });
    nestedText = `${pair[0]}${nestedText}${pair[1]}`;
  }
  const nestedFixed = autoFixComplianceText(nestedText, nestedRules, { platform: 'all' });
  assert.equal(nestedFixed, '', '超过 8 轮清理也应持续只删除直到不再命中');
  assert.equal(checkComplianceText(nestedFixed, nestedRules, { platform: 'all' }).passed, true);

  // 没有 suggestion 的规则也不能让修复结果继续命中。
  const bareRules = [{ pattern: '禁词', category: '测试', severity: 'high', reason: '无建议规则', platforms: ['all'] }];
  const bareFixed = autoFixComplianceText('前禁词后', bareRules, { platform: 'all' });
  assert.equal(bareFixed, '前后');
  assert.equal(checkComplianceText(bareFixed, bareRules, { platform: 'all' }).passed, true);
});

test('PR#16 G3 unit: autoFix 上下文感知选候选，不吞掉原文也不重复插入替换词', async () => {
  const rules = await loadComplianceRules(PLUGIN_ROOT);
  const opts = { platform: 'douyin', blocklist: ['手感', '好物'] };

  const cases = [
    { text: '这款好物感动的价格', expected: '这款品质之选感动的价格', kept: ['这款', '感动', '的价格'] },
    { text: '这个好物感很好', expected: '这个品质之选感很好', kept: ['这个', '感很好'] },
    { text: '好物感谢家人支持', expected: '品质之选感谢家人支持', kept: ['感谢家人支持'] },
  ];
  for (const item of cases) {
    const fixed = autoFixComplianceText(item.text, rules, opts);
    assert.equal(fixed, item.expected, `${item.text} 应改选上下文中安全的候选`);
    assert.ok(!fixed.includes('值得入值得入手'), '不得出现跨边界替换造成的重复替换词');
    assert.ok(!fixed.includes('好物') && !fixed.includes('手感'));
    for (const fragment of item.kept) {
      assert.ok(fixed.includes(fragment), `未命中的原文片段「${fragment}」不应被改坏: ${fixed}`);
    }
    assert.equal(checkComplianceText(fixed, rules, opts).passed, true);
  }

  // 同一位置多条规则命中时取最长匹配
  const overlapRules = [
    { pattern: '好物', category: '测试', severity: 'medium', reason: '短规则', suggestion: '短替换', platforms: ['all'] },
    { pattern: '好物感', category: '测试', severity: 'medium', reason: '长规则', suggestion: '长替换', platforms: ['all'] },
  ];
  const overlapFixed = autoFixComplianceText('这个好物感很好', overlapRules, { platform: 'all' });
  assert.equal(overlapFixed, '这个长替换很好', '同一位置应取最长命中');
  assert.equal(checkComplianceText(overlapFixed, overlapRules, { platform: 'all' }).passed, true);

  // 只把与候选区间相交的命中视为不安全：上下文里本就不相交的命中不应阻断安全候选
  const contextRules = [
    { pattern: 'A', category: '测试', severity: 'medium', reason: '单字规则', suggestion: 'Q', platforms: ['all'] },
    { pattern: 'XY', category: '测试', severity: 'medium', reason: '双字规则', suggestion: 'R', platforms: ['all'] },
    { pattern: 'ZZZZ', category: '测试', severity: 'medium', reason: '拉长上下文窗口', suggestion: 'S', platforms: ['all'] },
  ];
  const contextFixed = autoFixComplianceText('XYxAy', contextRules, { platform: 'all' });
  assert.equal(contextFixed, 'RxQy', '上下文外的命中不应阻断候选替换');
  assert.equal(checkComplianceText(contextFixed, contextRules, { platform: 'all' }).passed, true);
});

test('PR#16 W2 unit: 规则自带多候选在上下文复检时按原始顺序逐个尝试', async () => {
  const rules = await loadComplianceRules(PLUGIN_ROOT);
  const opts = { platform: 'douyin', blocklist: ['选感'] };
  const text = '全网第一感动常在';

  // 规则原始候选「热门优选 / 备受欢迎的选择」：首候选与后文「感」拼出黑名单词「选感」，
  // 应改选规则自带的第二候选「备受欢迎的选择」，而不是落到通用兜底「优选好物」或删除。
  const fixed = autoFixComplianceText(text, rules, opts);
  assert.equal(fixed, '全网备受欢迎的选择感动常在', '应选中规则自带的第二个上下文安全候选');
  assert.equal(checkComplianceText(fixed, rules, opts).passed, true);

  // check 返回的 suggestion 仍是折叠后的字符串，不暴露内部候选列表。
  const report = checkComplianceText(text, rules, opts);
  const hit = report.hits.find((item) => item.word === '第一');
  assert.ok(hit, '应命中内置极限词规则「第一」');
  assert.equal(hit.suggestion, '热门优选', 'check 返回的 suggestion 仍为折叠后的字符串');
  assert.equal(typeof hit.suggestion, 'string');
  assert.equal('suggestionCandidates' in hit, false, 'hits[].suggestion 不应携带 suggestionCandidates 字段');

  // 缓存规则对象不得被污染。
  const cachedFirst = rules.find((rule) => rule.pattern === '第一(品牌|名|选择|推荐)?');
  assert.ok(cachedFirst, '原始规则集应包含「第一」规则');
  assert.equal('suggestionCandidates' in cachedFirst, false, '缓存规则对象不应被写入 suggestionCandidates');
  assert.equal(cachedFirst.suggestion, '热门优选 / 备受欢迎的选择', '缓存规则的 suggestion 应保持原始字符串');

  // 规则全部候选（含后续候选）在上下文中都不安全时，回退到 CUSTOM_BLOCKLIST_SUGGESTIONS 首个上下文安全候选。
  const fallbackOpts = { platform: 'douyin', blocklist: ['选感', '择感', '优选好物'] };
  const fallbackFixed = autoFixComplianceText(text, rules, fallbackOpts);
  assert.equal(fallbackFixed, '全网值得入手感动常在', '规则候选全被上下文拦截时应回退到首个上下文安全的通用兜底候选');
  assert.equal(checkComplianceText(fallbackFixed, rules, fallbackOpts).passed, true);

  // 兜底候选也全部被拦截时返回删除，且最终不命中任何生效规则。
  const allBlockedOpts = {
    platform: 'douyin',
    blocklist: ['选感', '择感', '优选好物', '值得入手', '品质之选', '口碑推荐', '实用之选', '非常实用', '人气推荐', '日常好用', '这款很实用'],
  };
  const deletedFixed = autoFixComplianceText(text, rules, allBlockedOpts);
  assert.equal(deletedFixed, '全网感动常在', '规则候选与兜底候选全部不安全时应删除命中词');
  assert.equal(checkComplianceText(deletedFixed, rules, allBlockedOpts).passed, true);

  // 自定义规则精确断言：全部候选不安全 -> 回退首个上下文安全的兜底候选；兜底也全不安全 -> 删除。
  const customRule = { pattern: 'X', category: '测试', severity: 'high', reason: '多候选规则', suggestion: 'AA/BB', platforms: ['all'] };
  const fallbackOnlyRules = [
    customRule,
    { pattern: 'AAq', category: '测试', severity: 'high', reason: '候选A拼接命中', platforms: ['all'] },
    { pattern: 'BBq', category: '测试', severity: 'high', reason: '候选B拼接命中', platforms: ['all'] },
  ];
  assert.equal(autoFixComplianceText('Xq', fallbackOnlyRules, { platform: 'all' }), '优选好物q');
  assert.equal(checkComplianceText('优选好物q', fallbackOnlyRules, { platform: 'all' }).passed, true);

  const blockAllCandidatesRules = [
    customRule,
    {
      pattern: 'AA|BB|优选好物|值得入手|品质之选|口碑推荐|实用之选|非常实用|人气推荐|日常好用|这款很实用',
      category: '测试',
      severity: 'high',
      reason: '拦截全部候选',
      platforms: ['all'],
    },
  ];
  const customDeleted = autoFixComplianceText('前X后', blockAllCandidatesRules, { platform: 'all' });
  assert.equal(customDeleted, '前后', '规则候选与兜底候选全部被拦时应删除命中词');
  assert.equal(checkComplianceText(customDeleted, blockAllCandidatesRules, { platform: 'all' }).passed, true);

  // 自定义 suggestion '候选A/候选B'：候选A与上下文拼接出黑名单词「选A感」，应改选候选B。
  const pairRules = [{ pattern: 'X', category: '测试', severity: 'high', reason: '自定义多候选', suggestion: '候选A/候选B', platforms: ['all'] }];
  const pairOpts = { platform: 'all', blocklist: ['选A感'] };
  const pairFixed = autoFixComplianceText('X感', pairRules, pairOpts);
  assert.equal(pairFixed, '候选B感', '候选A拼接命中黑名单时应改选上下文安全的候选B');
  assert.equal(checkComplianceText(pairFixed, pairRules, pairOpts).passed, true);
});
