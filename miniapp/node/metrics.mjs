/**
 * v2.6 投放数据回流复盘与胜出 Hook 爆款基因复刻模块。
 */

function clampNum(val, min, max, fallback = 0) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function computeCompositeScore({ retention3s = 0, ctr = 0, orders = 0, impressions = 0 }) {
  const retScore = Math.min(100, (retention3s / 60) * 100); // 60% 3秒完播满分
  const ctrScore = Math.min(100, (ctr / 8) * 100); // 8% CTR 满分
  const cvr = impressions > 0 ? (orders / impressions) * 100 : (orders > 0 ? 1.5 : 0);
  const cvrScore = Math.min(100, (cvr / 2) * 100); // 2% 曝光成交率满分
  return Math.round(retScore * 0.4 + ctrScore * 0.35 + cvrScore * 0.25);
}

/**
 * 规范化项目投放数据并计算综合得分与胜出变体标签。
 */
export function normalizeMetrics(input = {}, prev = null) {
  const src = input && typeof input === 'object' ? input : {};
  const impressions = Math.round(clampNum(src.impressions ?? prev?.impressions, 0, 1e9, 0));
  const retention3s = Number(clampNum(src.retention3s ?? prev?.retention3s, 0, 100, 0).toFixed(2));
  const ctr = Number(clampNum(src.ctr ?? prev?.ctr, 0, 100, 0).toFixed(2));
  const orders = Math.round(clampNum(src.orders ?? prev?.orders, 0, 1e7, 0));
  const gmv = Number(clampNum(src.gmv ?? prev?.gmv, 0, 1e9, 0).toFixed(2));
  const notes = String(src.notes ?? prev?.notes ?? '').trim().slice(0, 400);

  const rawVariants = Array.isArray(src.variantMetrics)
    ? src.variantMetrics
    : (Array.isArray(prev?.variantMetrics) ? prev.variantMetrics : []);

  const variantMetrics = rawVariants
    .filter((v) => v && typeof v === 'object')
    .slice(0, 6)
    .map((v, idx) => {
      const tag = String(v.variantTag || String.fromCharCode(65 + idx)).trim().toUpperCase().slice(0, 4);
      const vImp = Math.round(clampNum(v.impressions, 0, 1e9, 0));
      const vRet = Number(clampNum(v.retention3s, 0, 100, 0).toFixed(2));
      const vCtr = Number(clampNum(v.ctr, 0, 100, 0).toFixed(2));
      const vOrd = Math.round(clampNum(v.orders, 0, 1e7, 0));
      return {
        variantTag: tag,
        hookText: String(v.hookText || '').trim().slice(0, 120),
        impressions: vImp,
        retention3s: vRet,
        ctr: vCtr,
        orders: vOrd,
        score: computeCompositeScore({ impressions: vImp, retention3s: vRet, ctr: vCtr, orders: vOrd }),
      };
    });

  const hasExplicitWinner = Object.prototype.hasOwnProperty.call(src, 'winningVariantTag');
  let winningVariantTag = hasExplicitWinner
    ? (String(src.winningVariantTag ?? '').trim().toUpperCase().slice(0, 4) || null)
    : (String(prev?.winningVariantTag ?? '').trim().toUpperCase().slice(0, 4) || null);
  let bestVariant = null;
  for (const vm of variantMetrics) {
    if (!bestVariant || vm.score > bestVariant.score) {
      bestVariant = vm;
      if (!hasExplicitWinner) winningVariantTag = vm.variantTag;
    }
  }

  const score = bestVariant && impressions === 0 && retention3s === 0 && ctr === 0 && orders === 0
    ? bestVariant.score
    : computeCompositeScore({ impressions, retention3s, ctr, orders });

  let recommendation = '已记录投放数据，继续补充多版 Hook 测款以锁定最优开头。';
  if (bestVariant) {
    recommendation = `版本 ${bestVariant.variantTag} 综合表现领先（${bestVariant.score} 分，3秒留存 ${bestVariant.retention3s}% / CTR ${bestVariant.ctr}%），建议一键复刻爆款基因！`;
  } else if (score >= 70) {
    recommendation = `当前成片表现优异（${score} 分），建议一键复刻此爆款结构扩量或拓展多语种版本。`;
  } else if (retention3s > 0 && retention3s < 30) {
    recommendation = '前 3 秒留存偏低，建议回到 Step 2 更换强反差/痛点黄金 3 秒开头再测。';
  }

  return {
    impressions,
    retention3s,
    ctr,
    orders,
    gmv,
    notes,
    score,
    winningVariantTag,
    variantMetrics,
    recommendation,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * 基于投放胜出项目（及胜出 Hook 变体）构造新项目的复刻载荷。
 */
export function buildWinnerClonePayload(project, { variantTag = '' } = {}) {
  if (!project) {
    throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND', status: 404 });
  }
  const desiredTag = String(variantTag || project.metrics?.winningVariantTag || '').trim().toUpperCase();
  const variants = Array.isArray(project.abVariants) ? project.abVariants : [];
  const matchedVariant = desiredTag
    ? variants.find((v) => String(v.variantTag || '').toUpperCase() === desiredTag)
    : null;

  const existingHooks = Array.isArray(project.hooks) ? [...project.hooks] : [];
  let winningHook = '';
  if (matchedVariant?.hookText) {
    winningHook = String(matchedVariant.hookText).trim();
  } else if (desiredTag && Array.isArray(project.metrics?.variantMetrics)) {
    const vm = project.metrics.variantMetrics.find((m) => m.variantTag === desiredTag);
    if (vm?.hookText) winningHook = vm.hookText;
  }
  if (!winningHook) {
    winningHook = existingHooks[Number(project.selectedHookIndex) || 0] || existingHooks[0] || '';
  }

  const nextHooks = winningHook
    ? [winningHook, ...existingHooks.filter((h) => h !== winningHook)].slice(0, 3)
    : existingHooks;

  const nextShots = (Array.isArray(project.shots) ? project.shots : []).map((s, idx) => {
    const { clipSource: _cs, trimStart: _ts, trimEnd: _te, ...restShot } = s || {};
    return {
      ...restShot,
      voiceover: idx === 0 && winningHook ? winningHook.replace(/^[^：:]{1,12}[：:]\s*"?|"?$/g, '').trim() || winningHook : s.voiceover,
      clipStatus: 'idle',
      clipMedia: null,
      clipTaskId: null,
      clipError: null,
    };
  });

  const nextPost = project.postProduction
    ? {
        ...project.postProduction,
        ...(winningHook ? { coverTitle: '', coverTimestamp: null } : {}),
      }
    : undefined;

  return {
    title: `${project.productName || project.title || '爆款项目'} · 爆款复刻${desiredTag ? `(Hook ${desiredTag})` : ''}`,
    sceneId: project.sceneId || 'template',
    workflowOptionId: project.workflowChoice?.optionId || '',
    productionMode: project.productionMode || 'single',
    mode: project.mode || 'product',
    ratio: project.ratio || '9:16',
    duration: Number(project.duration) || 6,
    tier: project.tier || 'token_plan',
    targetPlatform: project.targetPlatform || 'douyin',
    productName: project.productName || '',
    sellingPoints: Array.isArray(project.sellingPoints) ? [...project.sellingPoints] : [],
    targetAudience: project.targetAudience || '',
    style: project.style || '',
    voiceId: project.voiceId || '',
    voiceEmotion: project.voiceEmotion || '',
    includeBgm: project.includeBgm !== false,
    productMedia: Array.isArray(project.productMedia) ? project.productMedia.map((m) => ({ ...m })) : [],
    realClips: Array.isArray(project.realClips) ? project.realClips.map((m) => ({ ...m })) : [],
    referenceVideo: project.referenceVideo ? { ...project.referenceVideo } : null,
    lockFrame: project.lockFrame ? { ...project.lockFrame } : null,
    endLockFrame: project.endLockFrame ? { ...project.endLockFrame } : null,
    publishCopy: project.publishCopy ? {
      ...project.publishCopy,
      hashtags: Array.isArray(project.publishCopy.hashtags) ? [...project.publishCopy.hashtags] : [],
    } : undefined,
    postProduction: nextPost,
    ipAvatar: project.ipAvatar ? { ...project.ipAvatar } : null,
    hooks: nextHooks,
    selectedHookIndex: 0,
    shots: nextShots,
    clonedFromProjectId: project.id,
    clonedWinningVariant: desiredTag || null,
  };
}


/**
 * v2.9 聚合全作品库的投流复盘数据、爆款排行榜、场景/平台转化拆解与行动洞察。
 */
export function summarizeAnalytics(projects = [], scenes = []) {
  const list = Array.isArray(projects) ? projects : [];
  const sceneNameMap = new Map((Array.isArray(scenes) ? scenes : []).map((s) => [s.id, s.name || s.id]));
  const safeNum = (val, max = 1e9) => clampNum(val, 0, max, 0);

  const tracked = list.filter((p) => {
    const m = p?.metrics;
    if (!m) return false;
    return safeNum(m.impressions) > 0 || safeNum(m.retention3s, 100) > 0 || safeNum(m.ctr, 100) > 0 || safeNum(m.orders) > 0 || safeNum(m.score, 100) > 0;
  });

  const totalProjects = list.length;
  const trackedCount = tracked.length;
  let totalImpressions = 0;
  let totalOrders = 0;
  let sumRet = 0;
  let retCount = 0;
  let sumCtr = 0;
  let ctrCount = 0;
  let sumScore = 0;

  const sceneMap = new Map();
  const platformMap = new Map();

  for (const p of list) {
    const sid = p?.sceneId || 'template';
    if (!sceneMap.has(sid)) {
      sceneMap.set(sid, {
        sceneId: sid,
        sceneName: sceneNameMap.get(sid) || sid,
        projectCount: 0,
        trackedCount: 0,
        totalOrders: 0,
        sumScore: 0,
        sumRet: 0,
        retCount: 0,
        sumCtr: 0,
        ctrCount: 0,
      });
    }
    sceneMap.get(sid).projectCount += 1;

    const plat = p?.targetPlatform || 'douyin';
    if (!platformMap.has(plat)) {
      platformMap.set(plat, {
        platform: plat,
        projectCount: 0,
        trackedCount: 0,
        totalOrders: 0,
        sumScore: 0,
      });
    }
    platformMap.get(plat).projectCount += 1;
  }

  for (const p of tracked) {
    const m = p.metrics;
    const imp = safeNum(m.impressions);
    const ord = safeNum(m.orders);
    const ret = safeNum(m.retention3s, 100);
    const ctr = safeNum(m.ctr, 100);
    const sc = safeNum(m.score, 100);
    const hasTopFunnel = imp > 0 || ret > 0 || ctr > 0;
    totalImpressions += imp;
    totalOrders += ord;
    if (hasTopFunnel) {
      sumRet += ret;
      retCount += 1;
      sumCtr += ctr;
      ctrCount += 1;
    }
    sumScore += sc;

    const sRec = sceneMap.get(p.sceneId || 'template');
    if (sRec) {
      sRec.trackedCount += 1;
      sRec.totalOrders += ord;
      sRec.sumScore += sc;
      if (hasTopFunnel) {
        sRec.sumRet += ret;
        sRec.retCount += 1;
        sRec.sumCtr += ctr;
        sRec.ctrCount += 1;
      }
    }
    const pRec = platformMap.get(p.targetPlatform || 'douyin');
    if (pRec) {
      pRec.trackedCount += 1;
      pRec.totalOrders += ord;
      pRec.sumScore += sc;
    }
  }

  const avgRetention3s = retCount ? Number((sumRet / retCount).toFixed(2)) : 0;
  const avgCtr = ctrCount ? Number((sumCtr / ctrCount).toFixed(2)) : 0;
  const avgScore = trackedCount ? Math.round(sumScore / trackedCount) : 0;

  const leaderboard = tracked
    .map((p) => ({
      projectId: p.id,
      title: p.title || p.productName || '未命名项目',
      productName: p.productName || '',
      sceneId: p.sceneId || 'template',
      sceneName: sceneNameMap.get(p.sceneId || 'template') || p.sceneId || 'template',
      targetPlatform: p.targetPlatform || 'douyin',
      score: safeNum(p.metrics?.score, 100),
      impressions: safeNum(p.metrics?.impressions),
      retention3s: safeNum(p.metrics?.retention3s, 100),
      ctr: safeNum(p.metrics?.ctr, 100),
      orders: safeNum(p.metrics?.orders),
      winningVariantTag: p.metrics?.winningVariantTag || null,
      updatedAt: p.metrics?.updatedAt || p.updatedAt || '',
    }))
    .sort((a, b) => (b.score - a.score) || (b.orders - a.orders) || (b.impressions - a.impressions))
    .slice(0, 8);

  const sortBreakdown = (a, b) => (
    ((b.trackedCount > 0 ? 1 : 0) - (a.trackedCount > 0 ? 1 : 0))
    || (b.avgScore - a.avgScore)
    || (b.totalOrders - a.totalOrders)
    || (b.trackedCount - a.trackedCount)
    || (b.projectCount - a.projectCount)
  );

  const sceneBreakdown = [...sceneMap.values()]
    .map((s) => ({
      sceneId: s.sceneId,
      sceneName: s.sceneName,
      projectCount: s.projectCount,
      trackedCount: s.trackedCount,
      avgScore: s.trackedCount ? Math.round(s.sumScore / s.trackedCount) : 0,
      avgRetention3s: s.retCount ? Number((s.sumRet / s.retCount).toFixed(2)) : 0,
      avgCtr: s.ctrCount ? Number((s.sumCtr / s.ctrCount).toFixed(2)) : 0,
      totalOrders: s.totalOrders,
    }))
    .sort(sortBreakdown);

  const platformBreakdown = [...platformMap.values()]
    .map((x) => ({
      platform: x.platform,
      projectCount: x.projectCount,
      trackedCount: x.trackedCount,
      avgScore: x.trackedCount ? Math.round(x.sumScore / x.trackedCount) : 0,
      totalOrders: x.totalOrders,
    }))
    .sort(sortBreakdown);

  const insights = [];
  if (!trackedCount) {
    insights.push('尚无已回填投流数据的作品，在任意成片第 3 步录入曝光/3秒留存/CTR/成交即可自动生成爆款排行榜。');
  } else {
    const top = leaderboard[0];
    if (top) {
      insights.push(`当前榜首「${top.title}」综合分 ${top.score}（3秒留存 ${top.retention3s}% / CTR ${top.ctr}% / 成交 ${top.orders}），建议一键复刻爆款基因或做多语种出海。`);
    }
    const bestScene = sceneBreakdown.find((s) => s.trackedCount > 0);
    if (bestScene) {
      insights.push(`表现最优场景为「${bestScene.sceneName}」（均分 ${bestScene.avgScore}，累计成交 ${bestScene.totalOrders} 单），可优先围绕该场景批量扩量。`);
    }
    if (avgRetention3s > 0 && avgRetention3s < 32) {
      insights.push(`整体平均 3 秒留存偏低（${avgRetention3s}%），建议开启多版 Hook A/B 测款并用更强反差画面替代平铺直叙开头。`);
    } else if (avgCtr >= 4.5) {
      insights.push(`整体平均点击转化表现优秀（CTR ${avgCtr}%），适合同步生成小红书 3:4 图文轮播卡与多平台文案包放大自然流量。`);
    }
  }

  return {
    totalProjects,
    trackedCount,
    totalImpressions,
    totalOrders,
    avgRetention3s,
    avgCtr,
    avgScore,
    leaderboard,
    sceneBreakdown,
    platformBreakdown,
    insights,
    generatedAt: new Date().toISOString(),
  };
}
