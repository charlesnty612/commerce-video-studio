/**
 * v2.6 多语种跨境本地化（0 云端视频额度：复用已有视频素材，翻译脚本/字幕/文案并切换目标语种 TTS 重渲）。
 */

export const SUPPORTED_LOCALES = [
  {
    code: 'en',
    label: 'English (EN)',
    nativeName: 'English',
    defaultVoiceId: 'English_Graceful_Lady',
    wordWrap: true,
    maxCharsPerLine: 28,
    ctaDefault: 'Tap the link below to grab yours now!',
  },
  {
    code: 'ja',
    label: '日本語 (JA)',
    nativeName: '日本語',
    defaultVoiceId: 'Japanese_GentleButler',
    wordWrap: false,
    maxCharsPerLine: 16,
    ctaDefault: '下のリンクから今すぐチェック！',
  },
  {
    code: 'ko',
    label: '한국어 (KO)',
    nativeName: '한국어',
    defaultVoiceId: 'Korean_SweetGirl',
    wordWrap: true,
    maxCharsPerLine: 18,
    ctaDefault: '아래 링크에서 지금 바로 확인하세요!',
  },
  {
    code: 'es',
    label: 'Español (ES)',
    nativeName: 'Español',
    defaultVoiceId: 'Spanish_ConfidentWoman',
    wordWrap: true,
    maxCharsPerLine: 28,
    ctaDefault: '¡Toca el enlace de abajo y consíguelo hoy!',
  },
  {
    code: 'th',
    label: 'ภาษาไทย (TH)',
    nativeName: 'ภาษาไทย',
    defaultVoiceId: 'Thai_FriendlyGirl',
    wordWrap: false,
    maxCharsPerLine: 22,
    ctaDefault: 'กดลิงก์ด้านล่างเพื่อสั่งซื้อเลย!',
  },
];

const LOCALE_MAP = new Map(SUPPORTED_LOCALES.map((item) => [item.code, item]));

export function getLocaleConfig(lang) {
  const clean = String(lang || '').trim().toLowerCase().split(/[-_]/)[0];
  return LOCALE_MAP.get(clean) || null;
}

/**
 * 针对拉丁/韩文按词边界换行，避免字幕在单词中间被截断。
 */
export function wrapLocalizedCaption(text, maxChars = 24, wordWrap = true) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const safeMax = Math.max(4, Number(maxChars) || 24);
  if (!wordWrap || !clean.includes(' ')) {
    const out = [];
    for (let i = 0; i < clean.length; i += safeMax) {
      out.push(clean.slice(i, i + safeMax));
    }
    return out;
  }
  const words = clean.split(' ');
  const lines = [];
  let cur = '';
  for (const w of words) {
    if (w.length > safeMax) {
      if (cur) {
        lines.push(cur);
        cur = '';
      }
      for (let i = 0; i < w.length; i += safeMax) {
        lines.push(w.slice(i, i + safeMax));
      }
      continue;
    }
    if (!cur) {
      cur = w;
    } else if ((cur.length + 1 + w.length) <= safeMax) {
      cur = `${cur} ${w}`;
    } else {
      lines.push(cur);
      cur = w;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

function extractJsonObject(raw) {
  const str = String(raw || '').trim();
  if (!str) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(str);
  const candidate = fenced ? fenced[1].trim() : str;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

function deterministicFallbackLine(text, locale, fallbackIndex = 0) {
  const clean = String(text || '').trim();
  if (!clean) return '';
  if (locale.code === 'en') {
    const presets = [
      `Wait—have you seen this ${clean}?`,
      `Game changer for daily use: ${clean}`,
      locale.ctaDefault,
    ];
    return presets[fallbackIndex] || `[EN] ${clean}`;
  }
  if (locale.code === 'ja') return `[JA] ${clean}`;
  if (locale.code === 'ko') return `[KO] ${clean}`;
  if (locale.code === 'es') return `[ES] ${clean}`;
  if (locale.code === 'th') return `[TH] ${clean}`;
  return clean;
}

/**
 * 翻译项目分镜口播、花字与发布文案；优先使用 host agent，缺失或异常时确定性兜底。
 */
export async function localizeProjectContent({ project, targetLang, agent = null } = {}) {
  const locale = getLocaleConfig(targetLang);
  if (!locale) {
    throw Object.assign(
      new Error(`不支持的目标语种：${targetLang}（支持：${SUPPORTED_LOCALES.map((l) => l.code).join(', ')}）`),
      { code: 'INVALID_ARGUMENTS', status: 400 },
    );
  }

  const shots = Array.isArray(project?.shots) ? project.shots : [];
  const sourcePayload = {
    productName: project?.productName || project?.title || '',
    publishCopy: {
      title: project?.publishCopy?.title || project?.title || '',
      hashtags: Array.isArray(project?.publishCopy?.hashtags) ? project.publishCopy.hashtags : [],
      cta: project?.publishCopy?.cta || '',
    },
    badgeText: project?.postProduction?.badgeText || (Array.isArray(project?.sellingPoints) ? (project.sellingPoints[0] || '') : ''),
    coverTitle: project?.postProduction?.coverTitle || '',
    shots: shots.map((s) => ({
      id: s.id,
      voiceover: s.voiceover || '',
      onScreenText: s.onScreenText || '',
    })),
  };

  let parsed = null;
  if (agent?.run) {
    try {
      const prompt = [
        `You are a native ${locale.nativeName} short-form e-commerce video copywriter.`,
        `Translate and culturally localize the following Chinese e-commerce video script into natural, punchy ${locale.nativeName} (${locale.code}) suitable for TikTok/Reels/Shorts.`,
        'Keep each voiceover line concise so speaking duration matches the original shot timing.',
        'Return STRICT JSON ONLY with keys: productName, badgeText, coverTitle, publishCopy: { title, hashtags: string[], cta }, shots: [{ id, voiceover, onScreenText }].',
        '',
        JSON.stringify(sourcePayload),
      ].join('\n');
      const res = await agent.run({ text: prompt });
      parsed = extractJsonObject(res?.text ?? res?.output ?? '');
    } catch {
      parsed = null;
    }
  }

  const translatedShotMap = new Map(
    (Array.isArray(parsed?.shots) ? parsed.shots : [])
      .filter((s) => s && s.id)
      .map((s) => [String(s.id), s]),
  );

  const localizedShots = shots.map((s, idx) => {
    const hit = translatedShotMap.get(String(s.id));
    const voiceover = String(hit?.voiceover || '').trim()
      || deterministicFallbackLine(s.voiceover || project?.productName || '', locale, idx);
    const onScreenText = String(hit?.onScreenText || '').trim()
      || deterministicFallbackLine(s.onScreenText || '', locale, idx);
    return {
      ...s,
      voiceover,
      onScreenText,
    };
  });

  const localizedPublishCopy = {
    title: String(parsed?.publishCopy?.title || '').trim()
      || deterministicFallbackLine(sourcePayload.publishCopy.title || sourcePayload.productName, locale, 0),
    hashtags: Array.isArray(parsed?.publishCopy?.hashtags) && parsed.publishCopy.hashtags.length
      ? parsed.publishCopy.hashtags.map((t) => String(t).trim()).filter(Boolean)
      : [`#${locale.code}`, '#tiktokmademebuyit', '#musthave'],
    cta: String(parsed?.publishCopy?.cta || '').trim() || locale.ctaDefault,
  };

  return {
    locale,
    usedAgent: Boolean(parsed),
    productName: String(parsed?.productName || '').trim() || sourcePayload.productName,
    badgeText: String(parsed?.badgeText || '').trim() || sourcePayload.badgeText,
    coverTitle: String(parsed?.coverTitle || '').trim() || localizedPublishCopy.title.slice(0, 28),
    publishCopy: localizedPublishCopy,
    shots: localizedShots,
  };
}
