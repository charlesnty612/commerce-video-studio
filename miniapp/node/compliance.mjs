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
  const customRules = blocklist.map((word) => ({
    pattern: escapeRegex(word),
    category: '自定义黑名单',
    severity: 'high',
    platforms: ['all'],
    reason: `命中项目自定义禁用词「${word}」`,
    suggestion: '优选好物',
    custom: true,
  }));
  return {
    platform,
    allowSet: new Set(allowlist.map((w) => w.toLowerCase())),
    activeRules: [...baseRules, ...customRules],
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

/**
 * Replace matched prohibited/risky phrases with safe alternatives.
 * Respects project-level allowlist & blocklist overrides (v3.1).
 */
export function autoFixComplianceText(text, rules = [], options = {}) {
  const { allowSet, activeRules } = buildEffectiveRules(rules, options);
  let result = String(text ?? '');
  for (const rule of activeRules) {
    if (!rule?.pattern || !rule?.suggestion) continue;
    const primarySafe = String(rule.suggestion).split('/')[0].trim();
    const regex = new RegExp(rule.pattern, 'gi');
    result = result.replace(regex, (matched) => (allowSet.has(matched.toLowerCase()) ? matched : primarySafe));
  }
  return result;
}
