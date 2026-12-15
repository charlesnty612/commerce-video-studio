import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const cachedRulesByRoot = new Map();

export const COMPLIANCE_PLATFORMS = [
  { id: 'douyin', label: '抖音' },
  { id: 'xiaohongshu', label: '小红书' },
  { id: 'channels', label: '微信视频号' },
  { id: 'all', label: '全平台严格' },
];

export function normalizePlatform(platform) {
  const val = String(platform || '').trim().toLowerCase();
  if (val === 'douyin' || val === 'xiaohongshu' || val === 'channels' || val === 'all') return val;
  return 'all';
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 自定义黑名单的安全替换候选（首选保持与历史行为一致的「优选好物」）。 */
const CUSTOM_BLOCKLIST_SUGGESTIONS = [
  '优选好物',
  '值得入手',
  '品质之选',
  '口碑推荐',
  '实用之选',
  '非常实用',
  '人气推荐',
  '日常好用',
  '这款很实用',
];

/** 判断一段文本在给定生效规则下是否会命中（与 checkComplianceText 的 allowlist 语义保持一致）。 */
function textHitsActiveRules(text, activeRules, allowSet) {
  const source = String(text ?? '');
  if (!source) return false;
  for (const rule of activeRules) {
    if (!rule?.pattern) continue;
    const regex = new RegExp(rule.pattern, 'gi');
    let match = regex.exec(source);
    while (match) {
      const matched = match[0];
      if (matched && !allowSet.has(matched.toLowerCase())) return true;
      if (matched.length === 0) break;
      match = regex.exec(source);
    }
  }
  return false;
}

/** 优先沿用规则建议的 '/' 候选；均会命中当前生效规则时回退到兜底候选，全部命中返回空串（表示删除该词）。 */
function pickSafeSuggestion(rule, activeRules, allowSet) {
  const candidates = String(rule?.suggestion ?? '')
    .split('/')
    .map((item) => item.trim())
    .filter(Boolean);
  for (const candidate of [...candidates, ...CUSTOM_BLOCKLIST_SUGGESTIONS]) {
    if (!textHitsActiveRules(candidate, activeRules, allowSet)) return candidate;
  }
  return '';
}

function parseWordList(input) {
  const raw = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[\n,，、;；]+/)
      : [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const word = typeof item === 'object' && item !== null ? String(item.word ?? '').trim() : String(item ?? '').trim();
    if (!word) continue;
    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(word);
    if (out.length >= 100) break;
  }
  return out;
}

export function normalizeComplianceConfig(config = {}) {
  const allowlist = parseWordList(config?.allowlist);
  const blocklist = parseWordList(config?.blocklist);
  return { allowlist, blocklist };
}

export function filterRulesForPlatform(rules = [], platform = 'all') {
  const target = normalizePlatform(platform);
  if (target === 'all') return Array.isArray(rules) ? rules : [];
  return (Array.isArray(rules) ? rules : []).filter((rule) => {
    const list = Array.isArray(rule?.platforms) && rule.platforms.length ? rule.platforms : ['all'];
    return list.includes('all') || list.includes(target);
  });
}

export async function loadComplianceRules(pluginRoot) {
  const key = String(pluginRoot ?? '');
  if (cachedRulesByRoot.has(key)) return cachedRulesByRoot.get(key);
  const raw = await readFile(join(pluginRoot, 'miniapp', 'templates', 'compliance-rules.json'), 'utf8');
  const parsed = JSON.parse(raw);
  cachedRulesByRoot.set(key, parsed);
  return parsed;
}

function buildEffectiveRules(rules = [], options = {}) {
  const platform = normalizePlatform(options?.platform || 'all');
  const baseRules = filterRulesForPlatform(rules, platform);
  const { allowlist, blocklist } = normalizeComplianceConfig(options);
  const allowSet = new Set(allowlist.map((w) => w.toLowerCase()));
  const customRules = blocklist.map((word) => ({
    pattern: escapeRegex(word),
    category: '自定义黑名单',
    severity: 'high',
    platforms: ['all'],
    reason: `命中项目自定义禁用词「${word}」`,
    suggestion: '优选好物',
    custom: true,
  }));
  const activeRules = [
    ...baseRules.map((rule) => ({ ...rule })),
    ...customRules,
  ];
  // 内置与自定义规则的建议都要避开当前生效规则（内置 + 项目自定义黑名单），保证 check 建议与 autoFix 替换同源。
  for (const rule of activeRules) {
    if (!rule?.pattern) continue;
    if (rule.suggestion === undefined || rule.suggestion === null) continue;
    // 折叠前保留原始 '/' 候选列表（仅挂在本地克隆对象上，不污染缓存规则），供 autoFix 做上下文复检。
    rule.suggestionCandidates = String(rule.suggestion)
      .split('/')
      .map((item) => item.trim())
      .filter(Boolean);
    rule.suggestion = pickSafeSuggestion(rule, activeRules, allowSet);
  }
  return {
    platform,
    allowSet,
    activeRules,
  };
}

/**
 * Scan script/copy text for Chinese e-commerce advertising compliance risks.
 * Supports project-level allowlist & blocklist overrides (v3.1).
 */
export function checkComplianceText(text, rules = [], options = {}) {
  const { platform, allowSet, activeRules } = buildEffectiveRules(rules, options);
  const source = String(text ?? '');
  const hits = [];
  for (const rule of activeRules) {
    if (!rule?.pattern) continue;
    const regex = new RegExp(rule.pattern, 'gi');
    let match = regex.exec(source);
    while (match) {
      const matched = match[0];
      if (matched && !allowSet.has(matched.toLowerCase())) {
        hits.push({
          word: matched,
          category: rule.category,
          severity: rule.severity || 'medium',
          platforms: Array.isArray(rule.platforms) ? rule.platforms : ['all'],
          reason: rule.reason,
          suggestion: rule.suggestion,
          index: match.index,
          ...(rule.custom ? { custom: true } : {}),
        });
      }
      if (matched.length === 0) break;
      match = regex.exec(source);
    }
  }
  const highCount = hits.filter((h) => h.severity === 'high').length;
  const mediumCount = hits.filter((h) => h.severity === 'medium').length;
  const score = Math.max(0, 100 - highCount * 22 - mediumCount * 10);
  return {
    platform,
    passed: hits.length === 0,
    highCount,
    mediumCount,
    score,
    hits,
  };
}

const MAX_AUTOFIX_ROUNDS = 8;

/** 规则的 pattern 源码长度，作为单条规则最长命中长度的保守上界。 */
function longestRuleLength(activeRules) {
  let max = 0;
  for (const rule of activeRules) {
    if (!rule?.pattern) continue;
    max = Math.max(max, String(rule.pattern).length);
  }
  return max;
}

/** 收集文本中所有生效规则的命中（跳过 allowlist 命中的词），按起点升序、同起点取最长。 */
function collectActiveRuleHits(source, activeRules, allowSet) {
  const hits = [];
  activeRules.forEach((rule, ruleIndex) => {
    if (!rule?.pattern) return;
    const regex = new RegExp(rule.pattern, 'gi');
    let match = regex.exec(source);
    while (match) {
      const matched = match[0];
      if (matched && !allowSet.has(matched.toLowerCase())) {
        hits.push({
          start: match.index,
          end: match.index + matched.length,
          matched,
          rule,
          ruleIndex,
        });
      }
      if (matched.length === 0) break;
      match = regex.exec(source);
    }
  });
  hits.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start) || a.ruleIndex - b.ruleIndex);
  return hits;
}

/** 判断候选词放进上下文后是否存在与候选区间相交的规则命中（上下文外的命中不算不安全）。 */
function candidateCreatesHit(candidate, beforeTail, afterHead, activeRules, allowSet) {
  const combined = `${beforeTail}${candidate}${afterHead}`;
  const candidateStart = beforeTail.length;
  const candidateEnd = candidateStart + candidate.length;
  for (const rule of activeRules) {
    if (!rule?.pattern) continue;
    const regex = new RegExp(rule.pattern, 'gi');
    let match = regex.exec(combined);
    while (match) {
      const matched = match[0];
      if (matched && !allowSet.has(matched.toLowerCase())) {
        const start = match.index;
        const end = start + matched.length;
        if (start < candidateEnd && end > candidateStart) return true;
      }
      if (matched.length === 0) break;
      match = regex.exec(combined);
    }
  }
  return false;
}

/** 在规则的候选替换词中选第一个在上下文中安全的词；无 suggestion 或全部不安全时返回空串（删除命中）。 */
function pickContextSafeReplacement(rule, source, start, end, contextLength, activeRules, allowSet) {
  if (rule?.suggestion === undefined || rule?.suggestion === null) return '';
  // 优先使用折叠前保留的原始 '/' 候选列表，规则自带的后续候选也要逐个做上下文复检。
  const ownCandidates = Array.isArray(rule?.suggestionCandidates)
    ? rule.suggestionCandidates
    : String(rule.suggestion)
      .split('/')
      .map((item) => item.trim())
      .filter(Boolean);
  const beforeTail = source.slice(Math.max(0, start - contextLength), start);
  const afterHead = source.slice(end, end + contextLength);
  const seen = new Set();
  for (const candidate of [...ownCandidates, ...CUSTOM_BLOCKLIST_SUGGESTIONS]) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (!candidateCreatesHit(candidate, beforeTail, afterHead, activeRules, allowSet)) return candidate;
  }
  return '';
}

/** 第一轮：在原文上从左到右做一次上下文感知替换，不重扫已插入的文本。 */
function applyContextAwareFixPass(source, activeRules, allowSet) {
  const contextLength = Math.max(0, longestRuleLength(activeRules) - 1);
  const hits = collectActiveRuleHits(source, activeRules, allowSet);
  let output = '';
  let cursor = 0;
  for (const hit of hits) {
    if (hit.start < cursor) continue; // 与已选中的左侧命中重叠，按最左优先跳过
    output += source.slice(cursor, hit.start);
    output += pickContextSafeReplacement(hit.rule, source, hit.start, hit.end, contextLength, activeRules, allowSet);
    cursor = hit.end;
  }
  output += source.slice(cursor);
  return output;
}

/** 收尾阶段：删除当前文本中所有生效规则的命中（合并重叠区间），不再做短语替换。 */
function deleteActiveRuleHits(text, activeRules, allowSet) {
  const hits = collectActiveRuleHits(text, activeRules, allowSet);
  if (!hits.length) return text;
  const ranges = [];
  for (const hit of hits) {
    const last = ranges[ranges.length - 1];
    if (last && hit.start <= last.end) {
      last.end = Math.max(last.end, hit.end);
    } else {
      ranges.push({ start: hit.start, end: hit.end });
    }
  }
  let output = '';
  let cursor = 0;
  for (const range of ranges) {
    output += text.slice(cursor, range.start);
    cursor = range.end;
  }
  output += text.slice(cursor);
  return output;
}

/**
 * Replace matched prohibited/risky phrases with safe alternatives.
 * Respects project-level allowlist & blocklist overrides (v3.1).
 * 第一轮在原文上从左到右做上下文感知的一次替换；之后对删除拼接产生的残留命中只做删除收尾，确保最终不命中任何生效规则。
 */
export function autoFixComplianceText(text, rules = [], options = {}) {
  const { allowSet, activeRules } = buildEffectiveRules(rules, options);
  const source = String(text ?? '');
  let result = applyContextAwareFixPass(source, activeRules, allowSet);
  for (let round = 0; round < MAX_AUTOFIX_ROUNDS; round += 1) {
    if (!textHitsActiveRules(result, activeRules, allowSet)) return result;
    result = deleteActiveRuleHits(result, activeRules, allowSet);
  }
  // 极端嵌套拼接超过 8 轮时继续只删除直至通过（每轮至少删除一段非空命中，文本严格变短，必然收敛）
  while (textHitsActiveRules(result, activeRules, allowSet)) {
    const next = deleteActiveRuleHits(result, activeRules, allowSet);
    if (next === result) break;
    result = next;
  }
  return result;
}
