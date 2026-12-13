import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const cachedRulesByRoot = new Map();

export async function loadComplianceRules(pluginRoot) {
  const key = String(pluginRoot ?? '');
  if (cachedRulesByRoot.has(key)) return cachedRulesByRoot.get(key);
  const raw = await readFile(join(pluginRoot, 'miniapp', 'templates', 'compliance-rules.json'), 'utf8');
  const parsed = JSON.parse(raw);
  cachedRulesByRoot.set(key, parsed);
  return parsed;
}

/**
 * Scan script/copy text for Chinese e-commerce advertising compliance risks.
 */
export function checkComplianceText(text, rules = []) {
  const source = String(text ?? '');
  const hits = [];
  for (const rule of rules) {
    if (!rule?.pattern) continue;
    const regex = new RegExp(rule.pattern, 'gi');
    let match = regex.exec(source);
    while (match) {
      hits.push({
        word: match[0],
        category: rule.category,
        severity: rule.severity || 'medium',
        reason: rule.reason,
        suggestion: rule.suggestion,
        index: match.index,
      });
      if (match[0].length === 0) break;
      match = regex.exec(source);
    }
  }
  const highCount = hits.filter((h) => h.severity === 'high').length;
  const mediumCount = hits.filter((h) => h.severity === 'medium').length;
  const score = Math.max(0, 100 - highCount * 22 - mediumCount * 10);
  return {
    passed: hits.length === 0,
    highCount,
    mediumCount,
    score,
    hits,
  };
}

/**
 * Replace matched prohibited/risky phrases with safe alternatives.
 */
export function autoFixComplianceText(text, rules = []) {
  let result = String(text ?? '');
  for (const rule of rules) {
    if (!rule?.pattern || !rule?.suggestion) continue;
    const primarySafe = String(rule.suggestion).split('/')[0].trim();
    const regex = new RegExp(rule.pattern, 'gi');
    result = result.replace(regex, primarySafe);
  }
  return result;
}
