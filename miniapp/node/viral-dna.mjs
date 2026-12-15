/**
 * v3.2 真实数据驱动的爆款自学习模块（Metrics -> Prompt 闭环）。
 *
 * 从已回填投放数据的作品中自动沉淀「账号爆款基因」：
 * - 胜出场景（winningScenes）
 * - 高留存 / 高 CTR 黄金 3 秒 Hook 句式（winningHooks）
 * - 最优字幕样式（preferredSubtitleStyle）与时长区间（preferredDurationSec）
 * - 可直接注入新建项目 / Autopilot 战役编排的推荐配方（recommendedRecipe）
 */

function toNum(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export function extractViralDna(projects = [], scenes = []) {
  const list = Array.isArray(projects) ? projects : [];
  const sceneMap = new Map((Array.isArray(scenes) ? scenes : []).map((s) => [s.id, s.name || s.id]));

  const tracked = list
    .filter((p) => p?.metrics && (toNum(p.metrics.score) > 0 || toNum(p.metrics.ctr) > 0 || toNum(p.metrics.orders) > 0 || toNum(p.metrics.impressions) > 0))
    .map((p) => {
      const m = p.metrics;
      const hookIdx = Math.max(0, Number(p.selectedHookIndex) || 0);
      const activeHook = (Array.isArray(p.hooks) && p.hooks[hookIdx]) || p.shots?.[0]?.voiceover || '';
      return {
        projectId: p.id,
        title: p.title || p.productName || '未命名作品',
        sceneId: p.sceneId || 'template',
        sceneName: sceneMap.get(p.sceneId) || p.sceneId || '爆款模板',
        subtitleStyle: p.postProduction?.subtitleStyle || 'commerce_pop',
        durationSec: Math.max(1, Math.round(toNum(p.duration, 10))),
        score: toNum(m.score),
        ctr: toNum(m.ctr),
        retention3s: toNum(m.retention3s),
        orders: toNum(m.orders),
        gmv: toNum(m.gmv),
        hookText: String(activeHook).trim(),
      };
    })
    .sort((a, b) => (b.score - a.score) || (b.ctr - a.ctr) || (b.orders - a.orders));

  if (!tracked.length) {
    return {
      ready: false,
      trackedCount: 0,
      topProjects: [],
      winningScenes: [],
      winningHooks: [],
      preferredSubtitleStyle: 'commerce_pop',
      preferredDurationSec: 12,
      recommendedRecipe: {
        sceneId: 'talking_head',
        subtitleStyle: 'commerce_pop',
        durationSec: 12,
        hookPatterns: [],
        promptHint: '',
      },
      insights: ['暂无回填投放数据的作品，回填 CTR / 3秒留存 / 成交数据后将自动沉淀账号爆款基因。'],
    };
  }

  // Aggregate by scene
  const sceneStats = new Map();
  for (const item of tracked) {
    const cur = sceneStats.get(item.sceneId) || {
      sceneId: item.sceneId,
      sceneName: item.sceneName,
      count: 0,
      scoreSum: 0,
      ctrSum: 0,
      retSum: 0,
      ordersSum: 0,
    };
    cur.count += 1;
    cur.scoreSum += item.score;
    cur.ctrSum += item.ctr;
    cur.retSum += item.retention3s;
    cur.ordersSum += item.orders;
    sceneStats.set(item.sceneId, cur);
  }
  const winningScenes = [...sceneStats.values()]
    .map((s) => ({
      sceneId: s.sceneId,
      sceneName: s.sceneName,
      count: s.count,
      avgScore: Number((s.scoreSum / s.count).toFixed(1)),
      avgCtr: Number((s.ctrSum / s.count).toFixed(2)),
      avgRetention3s: Number((s.retSum / s.count).toFixed(1)),
      totalOrders: s.ordersSum,
    }))
    .sort((a, b) => (b.avgScore - a.avgScore) || (b.avgCtr - a.avgCtr));

  const topSlice = tracked.slice(0, Math.min(5, tracked.length));

  // Preferred subtitle style among top performers
  const styleCounts = new Map();
  for (const item of topSlice) {
    styleCounts.set(item.subtitleStyle, (styleCounts.get(item.subtitleStyle) || 0) + item.score + 1);
  }
  const preferredSubtitleStyle = [...styleCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || 'commerce_pop';

  // Weighted average duration among top performers
  const durWeightSum = topSlice.reduce((acc, it) => acc + Math.max(1, it.score), 0);
  const preferredDurationSec = Math.max(
    4,
    Math.min(30, Math.round(topSlice.reduce((acc, it) => acc + it.durationSec * Math.max(1, it.score), 0) / durWeightSum)),
  );

  // Extract top unique winning hooks
  const winningHooks = [...new Set(topSlice.map((t) => t.hookText).filter(Boolean))].slice(0, 3);
  const bestScene = winningScenes[0];
  const promptHint = [
    `账号历史高转化配方：优先采用「${bestScene.sceneName}」结构（历史均分 ${bestScene.avgScore}，平均 CTR ${bestScene.avgCtr}%）`,
    `推荐时长约 ${preferredDurationSec} 秒，字幕风格「${preferredSubtitleStyle}」`,
    winningHooks.length ? `可借鉴高留存开头句式：「${winningHooks[0]}」` : '',
  ].filter(Boolean).join('；');

  const insights = [
    `账号最高转化场景为「${bestScene.sceneName}」（均分 ${bestScene.avgScore}，平均 CTR ${bestScene.avgCtr}%，3秒留存 ${bestScene.avgRetention3s}%）。`,
    `Top 爆款作品集中在 ${preferredDurationSec} 秒附近，字幕偏好「${preferredSubtitleStyle}」。`,
    winningHooks.length ? `已提炼 ${winningHooks.length} 条高留存黄金 3 秒开头句式，新建项目或 Autopilot 编排可一键套用。` : '',
  ].filter(Boolean);

  return {
    ready: true,
    trackedCount: tracked.length,
    topProjects: topSlice,
    winningScenes,
    winningHooks,
    preferredSubtitleStyle,
    preferredDurationSec,
    recommendedRecipe: {
      sceneId: bestScene.sceneId,
      subtitleStyle: preferredSubtitleStyle,
      durationSec: preferredDurationSec,
      hookPatterns: winningHooks,
      promptHint,
    },
    insights,
  };
}

/**
 * 把项目上沉淀的 viralDnaApplied 推荐配方转成脚本生成提示词里的简短指导行。
 * viralDnaApplied 为空、非对象或字段缺失时返回空数组，保证提示词与未接入前完全一致。
 */
export function buildViralDnaPromptLines(viralDna) {
  if (!viralDna || typeof viralDna !== 'object' || Array.isArray(viralDna)) return [];
  const lines = [];
  const promptHint = String(viralDna.promptHint ?? '').trim();
  if (promptHint) lines.push(`爆款结构参考：${promptHint}`);
  const hookPatterns = (Array.isArray(viralDna.hookPatterns) ? viralDna.hookPatterns : [])
    .map((item) => String(item ?? '').trim())
    .filter(Boolean)
    .slice(0, 3);
  if (hookPatterns.length) {
    lines.push(`开场分镜钩子必须采用以下爆款句式之一：${hookPatterns.join('；')}`);
  }
  return lines;
}
