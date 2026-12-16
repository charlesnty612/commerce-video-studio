import { spawn } from 'node:child_process';
import { stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildBgmFadeFilter } from './audio-fx.mjs';

export const UNDERSTANDING_LIMITS = {
  maxBytes: 2 * 1024 * 1024,
  maxSeconds: 12,
  maxSide: 1280,
  maxFps: 24,
};

export const UNDERSTANDING_TIERS = [
  { label: '长边 1280 · 24fps', maxSide: 1280, fps: 24, crf: 30, audioKbps: 64 },
  { label: '长边 854 · 15fps', maxSide: 854, fps: 15, crf: 32, audioKbps: 48 },
];

export const RATIO_DIMENSIONS = {
  '9:16': { width: 720, height: 1280 },
  '16:9': { width: 1280, height: 720 },
  '1:1': { width: 1024, height: 1024 },
  '3:4': { width: 768, height: 1024 },
  '4:3': { width: 1024, height: 768 },
};

const SAFE_XFADE_TRANSITIONS = new Set(['fade', 'wipeleft', 'wiperight', 'slideleft', 'slideright', 'smoothleft', 'smoothright', 'dissolve']);

/** 转义 FFmpeg 滤镜参数中的文件路径（兼容 Linux / macOS / Windows）。 */
export function escapeFilterPath(filePath) {
  return String(filePath ?? '')
    .replace(/\\/g, '/')
    .replace(/'/g, "'\\\\\\''")
    .replace(/:/g, '\\:');
}

/**
 * Decide whether a reference video needs lightweight compression before calling `videos_understand`.
 */
export function understandingPlan(probe = {}) {
  const bytes = Number(probe.bytes ?? 0) || 0;
  const duration = Number(probe.duration ?? 0) || 0;
  const width = Number(probe.width ?? 0) || 0;
  const height = Number(probe.height ?? 0) || 0;
  const fps = Number(probe.fps ?? 0) || 0;
  const side = Math.max(width, height);
  const reasons = [];
  if (bytes > UNDERSTANDING_LIMITS.maxBytes) {
    reasons.push(`体积 ${(bytes / (1024 * 1024)).toFixed(1)}MB`);
  }
  if (duration > UNDERSTANDING_LIMITS.maxSeconds) {
    reasons.push(`时长 ${duration.toFixed(1)}s`);
  }
  if (side > UNDERSTANDING_LIMITS.maxSide) {
    reasons.push(`${width}x${height}`);
  }
  if (fps > UNDERSTANDING_LIMITS.maxFps) {
    reasons.push(`${Math.round(fps)}fps`);
  }
  if (!reasons.length) return { compress: false, reasons: [], tiers: [] };
  return { compress: true, reasons, tiers: UNDERSTANDING_TIERS };
}

/**
 * Build deterministic ffmpeg arguments for tiered compression.
 */
export function buildUnderstandCompressionArgs({
  input,
  output,
  tier,
  width = 0,
  height = 0,
  fps = 0,
  duration = 0,
  hasAudio = false,
} = {}) {
  const filters = [];
  const side = Math.max(Number(width ?? 0), Number(height ?? 0));
  if (!side || side > tier.maxSide) {
    filters.push(`scale=w=${tier.maxSide}:h=${tier.maxSide}:force_original_aspect_ratio=decrease:force_divisible_by=2`);
  }
  if (!fps || fps > tier.fps) {
    filters.push(`fps=${tier.fps}`);
  }
  const args = ['-y', '-i', String(input)];
  if (filters.length) args.push('-vf', filters.join(','));
  args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(tier.crf));
  if (hasAudio) {
    args.push('-c:a', 'aac', '-b:a', `${tier.audioKbps}k`);
  } else {
    args.push('-an');
  }
  if (Number(duration ?? 0) > UNDERSTANDING_LIMITS.maxSeconds) {
    args.push('-t', String(UNDERSTANDING_LIMITS.maxSeconds));
  }
  args.push('-pix_fmt', 'yuv420p', '-movflags', '+faststart', String(output));
  return args;
}

export function isUnderstandTimeout(error) {
  const code = String(error?.code ?? '');
  return code === 'CONNECTOR_OUTCOME_UNKNOWN' || code === 'CONNECTOR_TIMEOUT';
}

function parseFrameRate(raw) {
  if (!raw || typeof raw !== 'string') return 0;
  const parts = raw.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    return den > 0 ? num / den : 0;
  }
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

/** 追加音效输入并返回带输入索引的事件列表；enabled 为 false 时忽略（调用方以是否有 sfx 事件决定，与人声 / BGM 无关）。 */
function appendSfxInputs(args, sfx, startIdx, enabled) {
  const events = [];
  if (!enabled || !Array.isArray(sfx)) return events;
  let nextIdx = startIdx;
  for (const item of sfx) {
    const path = String(item?.path ?? '').trim();
    if (!path) continue;
    const atSecRaw = Number(item?.atSec);
    const atSec = Number.isFinite(atSecRaw) && atSecRaw > 0 ? atSecRaw : 0;
    const gainRaw = Number(item?.gain);
    const gain = Number.isFinite(gainRaw) && gainRaw >= 0 ? gainRaw : 1;
    args.push('-i', path);
    events.push({ idx: nextIdx, atSec, gain });
    nextIdx += 1;
  }
  return events;
}

function normalizeSfxEvents(sfx) {
  if (!Array.isArray(sfx)) return [];
  const events = [];
  for (const item of sfx) {
    const idxRaw = Number(item?.idx ?? item?.inputIdx);
    if (!Number.isInteger(idxRaw) || idxRaw < 0) continue;
    const atSecRaw = Number(item?.atSec);
    const atSec = Number.isFinite(atSecRaw) && atSecRaw > 0 ? atSecRaw : 0;
    const gainRaw = Number(item?.gain);
    const gain = Number.isFinite(gainRaw) && gainRaw >= 0 ? gainRaw : 1;
    events.push({ idx: idxRaw, atSec, gain });
  }
  return events;
}

function nonNegativeSec(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** 计算应用 voiceSpeed（与 appendAudioMixFilters 一致的 0.8–1.4 clamp）后的人声实际时长（秒）。 */
function processedVoiceDuration(voiceDuration, voiceSpeed = 1.0) {
  const raw = Number(voiceDuration);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  const speedNum = Number(voiceSpeed);
  const speed = Number.isFinite(speedNum) ? Math.max(0.8, Math.min(1.4, speedNum)) : 1.0;
  if (Math.abs(speed - 1.0) < 0.02) return raw;
  return raw / speed;
}

function hasBgmFadeOptions(fadeInSec, fadeOutSec) {
  return (fadeInSec !== undefined && fadeInSec !== null) || (fadeOutSec !== undefined && fadeOutSec !== null);
}

/** 构造 BGM 淡入淡出滤镜片段；输出时长未知时只保留淡入。 */
function buildBgmFadeChain({ durationSec, fadeInSec, fadeOutSec }) {
  if (durationSec > 0) {
    return buildBgmFadeFilter({ durationSec, fadeInSec, fadeOutSec });
  }
  return buildBgmFadeFilter({ durationSec: 10, fadeInSec, fadeOutSec: 0 });
}

/** 构造人声 + BGM 混音滤镜（支持 sidechaincompress 人声闪避、BGM 淡入淡出与音效混音）；无人声 / BGM 但有音效时以静音轨为基础混入音效。 */
export function appendAudioMixFilters(
  filterParts,
  {
    voiceIdx,
    bgmIdx,
    bgmDucking = true,
    hasSidechain = false,
    staticBgmVol = 0.16,
    voiceSpeed = 1.0,
    normalizeLoudness = false,
    hasLoudnorm = false,
    hasAtempo = false,
    targetDuration = 0,
    bgmFadeInSec,
    bgmFadeOutSec,
    sfx = [],
    baseMono = false,
    hasAmixNormalize = true,
  } = {},
) {
  const speed = Number.isFinite(Number(voiceSpeed)) ? Math.max(0.8, Math.min(1.4, Number(voiceSpeed))) : 1.0;
  const voiceFx = ['aresample=44100'];
  if (hasAtempo && Math.abs(speed - 1.0) >= 0.02) {
    voiceFx.push(`atempo=${speed.toFixed(2)}`);
  }
  if (normalizeLoudness && hasLoudnorm) {
    // loudnorm 内部会上采样到 192kHz，后续必须再 resample 回 44.1kHz，避免输出非标准 96kHz AAC
    voiceFx.push('loudnorm=I=-16:TP=-1.5:LRA=11', 'aresample=44100');
  }
  const voiceBase = voiceFx.join(',');

  const sfxEvents = normalizeSfxEvents(sfx);
  const useSfx = sfxEvents.length > 0;
  const silenceBase = voiceIdx === -1 && bgmIdx === -1;
  if (silenceBase && !useSfx) return null;

  const baseOut = useSfx ? '[abase]' : '[aout]';
  const rawDur = Number(targetDuration);
  const dur = Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 0;
  // 静音基础轨且成片时长未知时，外层混音以 sfx 实际末尾为准，避免输出短于音效事件
  const sfxOuterDuration = silenceBase && dur === 0 ? 'longest' : 'first';
  const hasFadeOpts = hasBgmFadeOptions(bgmFadeInSec, bgmFadeOutSec);
  const fadeChain = hasFadeOpts
    ? buildBgmFadeChain({
      durationSec: dur,
      fadeInSec: nonNegativeSec(bgmFadeInSec),
      fadeOutSec: nonNegativeSec(bgmFadeOutSec),
    })
    : '';
  const fadeTail = fadeChain ? `,${fadeChain}` : '';
  const sidechainBase = voiceIdx !== -1 && bgmIdx !== -1 && bgmDucking && hasSidechain;

  if (voiceIdx !== -1 && bgmIdx !== -1) {
    if (sidechainBase) {
      filterParts.push(`[${voiceIdx}:a]${voiceBase},aformat=channel_layouts=stereo,volume=1.0,asplit=2[va_mix][va_sc]`);
      filterParts.push(`[${bgmIdx}:a]aresample=44100,aformat=channel_layouts=stereo,volume=0.28${fadeTail}[ba_raw]`);
      filterParts.push('[ba_raw][va_sc]sidechaincompress=threshold=0.03:ratio=6:attack=25:release=250:makeup=1[ba_duck]');
      filterParts.push(
        `[va_mix][ba_duck]amix=inputs=2:duration=first:dropout_transition=2${useSfx ? '[abase]' : ',alimiter=limit=0.95:level=0[aout]'}`,
      );
    } else {
      filterParts.push(`[${voiceIdx}:a]${voiceBase},volume=1.0[va]`);
      filterParts.push(`[${bgmIdx}:a]aresample=44100,volume=${staticBgmVol}${fadeTail}[ba]`);
      filterParts.push(`[va][ba]amix=inputs=2:duration=first:dropout_transition=2${baseOut}`);
    }
  } else if (voiceIdx !== -1) {
    filterParts.push(`[${voiceIdx}:a]${voiceBase},volume=1.0${baseOut}`);
  } else if (bgmIdx !== -1) {
    // 仅 BGM：调用方未传淡入淡出参数时保持旧的 0.4 秒淡出行为
    if (hasFadeOpts) {
      if (dur > 0) {
        filterParts.push(
          `[${bgmIdx}:a]aresample=44100,atrim=0:${dur.toFixed(2)},asetpts=PTS-STARTPTS,volume=0.35${fadeTail}${baseOut}`,
        );
      } else {
        filterParts.push(`[${bgmIdx}:a]aresample=44100,volume=0.35${fadeTail}${baseOut}`);
      }
    } else if (dur > 0.2) {
      const fadeDur = Math.min(0.4, dur * 0.2);
      const fadeFilter = buildBgmFadeFilter({ durationSec: dur, fadeInSec: 0, fadeOutSec: fadeDur });
      filterParts.push(
        `[${bgmIdx}:a]aresample=44100,atrim=0:${dur.toFixed(2)},asetpts=PTS-STARTPTS,volume=0.35,${fadeFilter}${baseOut}`,
      );
    } else {
      filterParts.push(`[${bgmIdx}:a]aresample=44100,volume=0.35${baseOut}`);
    }
  } else {
    // 仅音效（无人声 / BGM）：anullsrc 静音基础轨承载 sfx 混音，避免音效事件被丢弃。
    // 已知成片时长时静音轨裁到该时长，外层 duration=first 与成片对齐；
    // 时长未知时静音轨留到最后一个事件起点后 2s（覆盖常见音效长度），normalize 分支外层
    // 改 duration=longest 以 sfx 实际末尾为准，legacy 分支靠 apad + duration=first 以静音轨
    // 长度为输出并避免 dropout 重归一化。
    const lastSfxAtSec = Math.max(...sfxEvents.map((ev) => ev.atSec));
    const silenceDur = dur > 0 ? dur : lastSfxAtSec + 2;
    filterParts.push(
      `anullsrc=channel_layout=stereo:sample_rate=44100,atrim=0:${silenceDur.toFixed(2)},asetpts=PTS-STARTPTS${baseOut}`,
    );
  }

  if (!useSfx) return '[aout]';

  // 启用音效时基础轨先显式转成立体声并保持逐声道电平：单声道用 pan 复制原幅，避免 amix 隐式升混造成约 3dB 衰减
  const baseStereo = baseMono && !sidechainBase
    ? 'pan=stereo|c0=c0|c1=c0'
    : 'aformat=channel_layouts=stereo';
  filterParts.push(`[abase]${baseStereo}[abase_st]`);

  const sfxTags = [];
  sfxEvents.forEach((ev, i) => {
    const tag = `[sx${i}]`;
    const ms = Math.max(0, Math.round(ev.atSec * 1000));
    const gain = Number(ev.gain.toFixed(4));
    filterParts.push(
      `[${ev.idx}:a]aresample=44100,aformat=channel_layouts=stereo,volume=${gain},adelay=${ms}:all=1${tag}`,
    );
    sfxTags.push(tag);
  });
  if (hasAmixNormalize) {
    if (sfxTags.length === 1) {
      filterParts.push(`${sfxTags[0]}anull[sfx]`);
    } else {
      // 显式 normalize=0：多事件叠加不再按 1/N 归一化，同一声效事件在不同事件总数下音量一致（normalize 选项需 FFmpeg 4.4 及以上）。
      filterParts.push(`${sfxTags.join('')}amix=inputs=${sfxTags.length}:duration=longest:dropout_transition=0:normalize=0[sfx]`);
    }
    // 显式 normalize=0：外层混音不再按输入数衰减基础音轨，开启音效后人声 / BGM 电平与不开音效时一致（normalize 选项需 FFmpeg 4.4 及以上），由末尾 alimiter 防削波（level=0 关闭自动电平补偿）。
    filterParts.push(`[abase_st][sfx]amix=inputs=2:duration=${sfxOuterDuration}:dropout_transition=2:normalize=0,alimiter=limit=0.95:level=0[aout]`);
  } else {
    // 兼容 FFmpeg < 4.4（不支持 amix normalize=0）：音效轨用无界 apad 持续补静音保持全程活跃，外层 amix duration=first 以基础轨 EOF 结束，
    // 因此无论 targetDuration 是否小于基础轨实际时长，音效轨都不会提前 EOF 触发 dropout 重归一化；两侧预乘 volume=2 抵消 amix 默认 1/2 归一化，末尾 alimiter=limit=0.95:level=0 防削波。
    let curTag = '[abase_st]';
    sfxEvents.forEach((ev, i) => {
      const isLast = i === sfxEvents.length - 1;
      const nextTag = isLast ? '[aout]' : `[cmix${i}]`;
      filterParts.push(`${curTag}volume=2[cb${i}]`);
      filterParts.push(`${sfxTags[i]}apad,volume=2[cs${i}]`);
      filterParts.push(`[cb${i}][cs${i}]amix=inputs=2:duration=first:dropout_transition=2${isLast ? ',alimiter=limit=0.95:level=0' : ''}${nextTag}`);
      curTag = nextTag;
    });
  }
  return '[aout]';
}

export function canApplyXfade({ clipDurations = [], transition = 'fade', transitionDuration = 0.35, hasXfade = false } = {}) {
  const td = Math.max(0.15, Math.min(1.0, Number(transitionDuration) || 0.35));
  return Array.isArray(clipDurations)
    && clipDurations.length > 1
    && transition !== 'none'
    && SAFE_XFADE_TRANSITIONS.has(transition)
    && Boolean(hasXfade)
    && clipDurations.every((d) => Number.isFinite(d) && d >= td * 2 + 0.35);
}

/** 构造透明 PNG 品牌水印叠加滤镜（按画面宽度 18% 等比缩放并应用透明度与安全区边距）。 */
function appendWatermarkOverlay(
  filterParts,
  { videoMap, watermarkIdx = -1, width = 720, height = 1280, position = 'top_right', opacity = 0.85 },
) {
  if (watermarkIdx < 0) return videoMap;
  const wmWidth = Math.max(64, Math.round((Number(width) || 720) * 0.18));
  const wmMaxHeight = Math.max(64, Math.round((Number(height) || 1280) * 0.18));
  const safeOp = Number.isFinite(Number(opacity)) ? Math.max(0.15, Math.min(1.0, Number(opacity))) : 0.85;
  const marginX = 'main_w*0.04';
  const marginY = 'main_h*0.04';
  const posExpr = position === 'top_left'
    ? `x=${marginX}:y=${marginY}`
    : position === 'bottom_left'
      ? `x=${marginX}:y=main_h-overlay_h-${marginY}`
      : position === 'bottom_right'
        ? `x=main_w-overlay_w-${marginX}:y=main_h-overlay_h-${marginY}`
        : `x=main_w-overlay_w-${marginX}:y=${marginY}`;
  const srcTag = videoMap === '0:v:0' ? '[0:v]' : videoMap;
  filterParts.push(`[${watermarkIdx}:v]scale=w=${wmWidth}:h=${wmMaxHeight}:force_original_aspect_ratio=decrease,format=rgba,colorchannelmixer=aa=${safeOp.toFixed(2)}[wm_scaled]`);
  filterParts.push(`${srcTag}[wm_scaled]overlay=${posExpr}:eof_action=repeat:format=auto,format=yuv420p[vwm]`);
  return '[vwm]';
}

/** 构造多段视频拼接或 xfade 转场链，返回输出流标签。 */
function appendVideoConcatOrXfade(filterParts, { vTags, clipDurations = [], transition = 'fade', transitionDuration = 0.35, hasXfade = false }) {
  const td = Math.max(0.15, Math.min(1.0, Number(transitionDuration) || 0.35));
  const canXfade = canApplyXfade({ clipDurations, transition, transitionDuration: td, hasXfade });

  if (!canXfade) {
    filterParts.push(`${vTags.join('')}concat=n=${vTags.length}:v=1:a=0[vconcat]`);
    return '[vconcat]';
  }

  let accDuration = clipDurations[0];
  let prevTag = vTags[0];
  for (let i = 1; i < vTags.length; i += 1) {
    const outTag = i === vTags.length - 1 ? '[vconcat]' : `[xf${i}]`;
    const offset = Math.max(0.1, accDuration - td);
    filterParts.push(
      `${prevTag}${vTags[i]}xfade=transition=${transition}:duration=${td.toFixed(2)}:offset=${offset.toFixed(3)}${outTag}`,
    );
    accDuration = offset + clipDurations[i];
    prevTag = outTag;
  }
  return '[vconcat]';
}

/**
 * Local ffmpeg/ffprobe runner using strict argument arrays and `shell: false`.
 */
export function createFfmpeg(context = {}) {
  const activeChildren = new Set();
  let cachedCaps = null;

  function runBinary(bin, args, timeoutMs = 180_000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const child = spawn(bin, args, { shell: false, windowsHide: true });
      activeChildren.add(child);

      const stdout = [];
      const stderr = [];
      child.stdout?.on('data', (chunk) => stdout.push(chunk));
      child.stderr?.on('data', (chunk) => stderr.push(chunk));

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill('SIGKILL');
        reject(new Error(`${bin} 执行超时`));
      }, timeoutMs);

      const onAbort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.kill('SIGKILL');
        reject(new Error(`${bin} 已被终止`));
      };
      context.signal?.addEventListener('abort', onAbort, { once: true });

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        activeChildren.delete(child);
        context.signal?.removeEventListener('abort', onAbort);
        reject(err);
      });

      child.on('close', (code) => {
        activeChildren.delete(child);
        clearTimeout(timer);
        context.signal?.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        const outStr = Buffer.concat(stdout).toString('utf8');
        const errStr = Buffer.concat(stderr).toString('utf8');
        if (code !== 0) {
          reject(new Error(`${bin} 退出码 ${code}: ${errStr.slice(-500)}`));
          return;
        }
        resolve({ stdout: outStr, stderr: errStr });
      });
    });
  }

  async function checkAvailable() {
    try {
      await Promise.all([
        runBinary('ffmpeg', ['-version'], 5000),
        runBinary('ffprobe', ['-version'], 5000),
      ]);
      return { available: true };
    } catch (error) {
      return { available: false, reason: error?.message ?? 'ffmpeg 不可用' };
    }
  }

  async function checkCapabilities() {
    if (cachedCaps) return cachedCaps;
    try {
      const [{ stdout }, amixHelp] = await Promise.all([
        runBinary('ffmpeg', ['-hide_banner', '-filters'], 8000),
        runBinary('ffmpeg', ['-hide_banner', '-h', 'filter=amix'], 8000).catch(() => ({ stdout: '', stderr: '' })),
      ]);
      cachedCaps = {
        ass: /\sass\s+V->V/.test(stdout),
        xfade: /\sxfade\s+VV->V/.test(stdout),
        sidechaincompress: /\ssidechaincompress\s+AA->A/.test(stdout),
        loudnorm: /\sloudnorm\s+A->A/.test(stdout),
        atempo: /\satempo\s+A->A/.test(stdout),
        // amix 的 normalize 选项自 FFmpeg 4.4 才加入，缺失时混音图需走兼容路径
        amixNormalize: /\bnormalize\b/.test(`${amixHelp.stdout ?? ''}\n${amixHelp.stderr ?? ''}`),
      };
    } catch {
      cachedCaps = { ass: false, xfade: false, sidechaincompress: false, loudnorm: false, atempo: false, amixNormalize: false };
    }
    return cachedCaps;
  }

  async function probe(filePath) {
    const fileInfo = await stat(filePath);
    const { stdout } = await runBinary(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'stream=codec_type,width,height,avg_frame_rate,duration,sample_rate,channels:format=duration',
        '-of',
        'json',
        String(filePath),
      ],
      20_000,
    );
    const parsed = JSON.parse(stdout || '{}');
    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const videoStream = streams.find((s) => s.codec_type === 'video');
    const audioStream = streams.find((s) => s.codec_type === 'audio');
    const duration = Number(parsed.format?.duration ?? videoStream?.duration ?? audioStream?.duration ?? 0) || 0;
    return {
      bytes: fileInfo.size,
      width: Number(videoStream?.width ?? 0) || 0,
      height: Number(videoStream?.height ?? 0) || 0,
      fps: parseFrameRate(videoStream?.avg_frame_rate),
      duration,
      hasAudio: Boolean(audioStream),
      audioSampleRate: Number(audioStream?.sample_rate ?? 0) || 0,
      audioChannels: Number(audioStream?.channels ?? 0) || 0,
    };
  }

  async function shrinkForUnderstanding(filePath, tempDir, tierIndex = 0) {
    const info = await probe(filePath);
    const plan = understandingPlan(info);
    if (!plan.compress) {
      return { path: filePath, temp: false, probe: info, plan };
    }
    const tier = plan.tiers[Math.min(tierIndex, plan.tiers.length - 1)];
    const outPath = join(tempDir, `understand_${randomUUID()}.mp4`);
    const args = buildUnderstandCompressionArgs({
      input: filePath,
      output: outPath,
      tier,
      width: info.width,
      height: info.height,
      fps: info.fps,
      duration: info.duration,
      hasAudio: info.hasAudio,
    });
    await runBinary('ffmpeg', args, 90_000);
    return {
      path: outPath,
      temp: true,
      tierLabel: tier.label,
      probe: info,
      plan,
      cleanup: () => unlink(outPath).catch(() => {}),
    };
  }

  async function muxVideoWithAudio({
    videoPath,
    voicePath = null,
    bgmPath = null,
    outputPath,
    targetDuration = 0,
    assPath = null,
    bgmDucking = true,
    voiceSpeed = 1.0,
    normalizeLoudness = true,
    watermarkPath = null,
    watermarkPosition = 'top_right',
    watermarkOpacity = 0.85,
    bgmFadeInSec,
    bgmFadeOutSec,
    sfx = [],
  }) {
    const [info, caps] = await Promise.all([probe(videoPath), checkCapabilities()]);
    const useAss = Boolean(assPath && caps.ass);
    const useWatermark = Boolean(watermarkPath);

    const args = ['-y', '-i', String(videoPath)];
    const inputs = ['video'];
    if (voicePath) {
      args.push('-i', String(voicePath));
      inputs.push('voice');
    }
    if (bgmPath) {
      args.push('-stream_loop', '-1', '-i', String(bgmPath));
      inputs.push('bgm');
    }
    if (useWatermark) {
      args.push('-i', String(watermarkPath));
      inputs.push('watermark');
    }

    const hasSfx = Array.isArray(sfx) && sfx.length > 0;
    if (!voicePath && !bgmPath && !useAss && !useWatermark && !hasSfx) {
      args.push('-c:v', 'copy', '-c:a', 'copy', '-movflags', '+faststart', String(outputPath));
      await runBinary('ffmpeg', args, 120_000);
      return outputPath;
    }

    const sfxEvents = appendSfxInputs(args, sfx, inputs.length, hasSfx);

    const voiceIdx = inputs.indexOf('voice');
    const bgmIdx = inputs.indexOf('bgm');
    const watermarkIdx = inputs.indexOf('watermark');
    const filterParts = [];

    let videoLabel = '0:v:0';
    // 实际视频时间轴时长（probe 异常时沿用 6s 兜底），不受外部 targetDuration 或补帧估算值覆盖
    const videoDuration = info.duration || 6;
    let videoTimelineDuration = videoDuration;
    let voiceDuration = 0;
    let voiceProcessedDur = 0;
    let baseMono = false;
    if (voicePath) {
      const voiceProbe = await probe(voicePath).catch(() => ({ duration: 0 }));
      voiceDuration = Number(voiceProbe.duration) || 0;
      voiceProcessedDur = processedVoiceDuration(voiceDuration, voiceSpeed);
      baseMono = Number(voiceProbe.audioChannels) === 1;
      // tpad 判断与补帧量统一按应用 voiceSpeed 后的人声实际时长计算；超过 20s 时只把补帧目标截断到 20s（不再整段跳过补帧）
      if (voiceProcessedDur > videoDuration + 0.3) {
        const padTarget = Math.min(voiceProcessedDur, 20);
        if (padTarget > videoDuration + 0.3) {
          const extra = Math.ceil(padTarget - videoDuration + 0.4);
          filterParts.push(`[0:v]tpad=stop_mode=clone:stop_duration=${extra}[vpad]`);
          videoLabel = '[vpad]';
          videoTimelineDuration = videoDuration + extra;
        }
      }
    } else if (bgmPath) {
      const bgmProbe = await probe(bgmPath).catch(() => ({ audioChannels: 0 }));
      baseMono = Number(bgmProbe.audioChannels) === 1;
    }
    // BGM 淡出锚点按实际输出音频时长计算：不超过实际视频时间轴时长，也不超过变速后的人声时长（-shortest 会按二者较短者截断）
    const audioTargetDuration = voicePath && voiceProcessedDur > 0
      ? Math.min(videoTimelineDuration, voiceProcessedDur)
      : videoTimelineDuration;

    if (useAss) {
      const srcTag = videoLabel === '0:v:0' ? '[0:v]' : videoLabel;
      filterParts.push(`${srcTag}ass='${escapeFilterPath(assPath)}'[vsub]`);
      videoLabel = '[vsub]';
    }
    if (watermarkIdx !== -1) {
      videoLabel = appendWatermarkOverlay(filterParts, {
        videoMap: videoLabel,
        watermarkIdx,
        width: info.width || 720,
        position: watermarkPosition,
        opacity: watermarkOpacity,
      });
    }

    const audioLabel = appendAudioMixFilters(filterParts, {
      voiceIdx,
      bgmIdx,
      bgmDucking,
      hasSidechain: caps.sidechaincompress,
      staticBgmVol: 0.16,
      voiceSpeed,
      normalizeLoudness,
      hasLoudnorm: caps.loudnorm,
      hasAtempo: caps.atempo,
      targetDuration: audioTargetDuration,
      bgmFadeInSec,
      bgmFadeOutSec,
      sfx: sfxEvents,
      baseMono,
      hasAmixNormalize: caps.amixNormalize !== false,
    });

    if (filterParts.length) {
      args.push('-filter_complex', filterParts.join(';'));
    }
    args.push('-map', videoLabel);
    if (audioLabel) {
      args.push('-map', audioLabel);
    } else if (info.hasAudio) {
      args.push('-map', '0:a:0');
    }

    if (videoLabel === '0:v:0') {
      args.push('-c:v', 'copy');
    } else {
      args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p');
    }
    if (audioLabel) {
      args.push('-c:a', 'aac', '-b:a', '128k', '-shortest');
    } else if (info.hasAudio) {
      args.push('-c:a', 'copy');
    } else {
      args.push('-an');
    }
    args.push('-movflags', '+faststart', String(outputPath));
    await runBinary('ffmpeg', args, 180_000);
    return outputPath;
  }

  async function concatRealClips({
    clipPaths,
    voicePath = null,
    bgmPath = null,
    outputPath,
    ratio = '9:16',
    maxDuration = 15,
    assPath = null,
    transition = 'fade',
    transitionDuration = 0.35,
    bgmDucking = true,
    voiceSpeed = 1.0,
    normalizeLoudness = true,
    watermarkPath = null,
    watermarkPosition = 'top_right',
    watermarkOpacity = 0.85,
    bgmFadeInSec,
    bgmFadeOutSec,
    sfx = [],
  }) {
    if (!Array.isArray(clipPaths) || clipPaths.length === 0) {
      throw new Error('请至少上传 1 段实拍视频素材');
    }
    const needVoiceDuration = Boolean(voicePath) && hasBgmFadeOptions(bgmFadeInSec, bgmFadeOutSec);
    const needBgmChannels = !voicePath && Boolean(bgmPath);
    const [caps, probes, voiceProbe, bgmProbe] = await Promise.all([
      checkCapabilities(),
      Promise.all(clipPaths.map((p) => probe(p).catch(() => ({ duration: 0 })))),
      voicePath ? probe(voicePath).catch(() => ({ duration: 0 })) : Promise.resolve({ duration: 0 }),
      needBgmChannels ? probe(bgmPath).catch(() => ({ audioChannels: 0 })) : Promise.resolve({ audioChannels: 0 }),
    ]);
    const voiceDuration = needVoiceDuration ? Number(voiceProbe?.duration) || 0 : 0;
    const baseMono = voicePath
      ? Number(voiceProbe?.audioChannels) === 1
      : Number(bgmProbe?.audioChannels) === 1;
    const dims = RATIO_DIMENSIONS[ratio] ?? RATIO_DIMENSIONS['9:16'];
    const args = ['-y'];
    for (const clip of clipPaths) {
      args.push('-i', String(clip));
    }
    const voiceIdx = voicePath ? clipPaths.length : -1;
    if (voicePath) args.push('-i', String(voicePath));
    const bgmIdx = bgmPath ? clipPaths.length + (voicePath ? 1 : 0) : -1;
    if (bgmPath) args.push('-stream_loop', '-1', '-i', String(bgmPath));
    const watermarkIdx = watermarkPath ? clipPaths.length + (voicePath ? 1 : 0) + (bgmPath ? 1 : 0) : -1;
    if (watermarkPath) args.push('-i', String(watermarkPath));
    const nextInputIdx = clipPaths.length + (voicePath ? 1 : 0) + (bgmPath ? 1 : 0) + (watermarkPath ? 1 : 0);
    const sfxEvents = appendSfxInputs(args, sfx, nextInputIdx, Array.isArray(sfx) && sfx.length > 0);

    const filterParts = [];
    const perClipSec = Math.max(2, Math.min(5, maxDuration / clipPaths.length));
    const vTags = [];
    const effectiveDurations = [];
    for (let i = 0; i < clipPaths.length; i += 1) {
      const tag = `v${i}`;
      const actual = Number(probes[i]?.duration) || perClipSec;
      const eff = Math.min(perClipSec, actual);
      effectiveDurations.push(eff);
      filterParts.push(
        `[${i}:v]trim=duration=${perClipSec.toFixed(2)},setpts=PTS-STARTPTS,` +
        `scale=${dims.width}:${dims.height}:force_original_aspect_ratio=increase,` +
        `crop=${dims.width}:${dims.height},setsar=1,fps=30,settb=1/30,format=yuv420p[${tag}]`,
      );
      vTags.push(`[${tag}]`);
    }

    let videoMap = appendVideoConcatOrXfade(filterParts, {
      vTags,
      clipDurations: effectiveDurations,
      transition,
      transitionDuration,
      hasXfade: caps.xfade,
    });

    if (assPath && caps.ass) {
      filterParts.push(`${videoMap}ass='${escapeFilterPath(assPath)}'[vsub]`);
      videoMap = '[vsub]';
    }
    if (watermarkIdx !== -1) {
      videoMap = appendWatermarkOverlay(filterParts, {
        videoMap,
        watermarkIdx,
        width: dims.width,
        position: watermarkPosition,
        opacity: watermarkOpacity,
      });
    }

    const td = Math.max(0.15, Math.min(1.0, Number(transitionDuration) || 0.35));
    const appliedXfade = canApplyXfade({ clipDurations: effectiveDurations, transition, transitionDuration: td, hasXfade: caps.xfade });
    const rawTotalDur = effectiveDurations.reduce((a, b) => a + b, 0);
    const netTargetDur = appliedXfade
      ? Math.max(0.5, rawTotalDur - (effectiveDurations.length - 1) * td)
      : rawTotalDur;
    const audioMap = appendAudioMixFilters(filterParts, {
      voiceIdx,
      bgmIdx,
      bgmDucking,
      hasSidechain: caps.sidechaincompress,
      staticBgmVol: 0.18,
      voiceSpeed,
      normalizeLoudness,
      hasLoudnorm: caps.loudnorm,
      hasAtempo: caps.atempo,
      targetDuration: voicePath && voiceDuration > 0
        ? Math.min(netTargetDur, processedVoiceDuration(voiceDuration, voiceSpeed))
        : netTargetDur,
      bgmFadeInSec,
      bgmFadeOutSec,
      sfx: sfxEvents,
      baseMono,
      hasAmixNormalize: caps.amixNormalize !== false,
    });

    args.push('-filter_complex', filterParts.join(';'));
    args.push('-map', videoMap);
    if (audioMap) {
      args.push('-map', audioMap, '-c:a', 'aac', '-b:a', '128k', '-shortest');
    } else {
      args.push('-an');
    }
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', String(outputPath));
    await runBinary('ffmpeg', args, 180_000);
    return outputPath;
  }

  async function assembleMultiShotVideo({
    clipPaths,
    voicePath = null,
    bgmPath = null,
    outputPath,
    ratio = '9:16',
    shotDurations = [],
    shotTrims = [],
    assPath = null,
    transition = 'fade',
    transitionDuration = 0.35,
    bgmDucking = true,
    voiceSpeed = 1.0,
    normalizeLoudness = true,
    watermarkPath = null,
    watermarkPosition = 'top_right',
    watermarkOpacity = 0.85,
    bgmFadeInSec,
    bgmFadeOutSec,
    sfx = [],
  } = {}) {
    if (!Array.isArray(clipPaths) || clipPaths.length < 1) {
      throw new Error('多镜拼接至少需要 1 段视频素材，请先上传分镜视频');
    }
    for (const clip of clipPaths) {
      if (!clip) throw new Error('多镜拼接的素材路径不能为空');
    }
    if (!outputPath) throw new Error('多镜拼接缺少输出路径 outputPath');

    const needVoiceDuration = Boolean(voicePath) && hasBgmFadeOptions(bgmFadeInSec, bgmFadeOutSec);
    const needBgmChannels = !voicePath && Boolean(bgmPath);
    const [caps, probes, voiceProbe, bgmProbe] = await Promise.all([
      checkCapabilities(),
      Promise.all(clipPaths.map((p) => probe(p).catch(() => ({ duration: 0 })))),
      voicePath ? probe(voicePath).catch(() => ({ duration: 0 })) : Promise.resolve({ duration: 0 }),
      needBgmChannels ? probe(bgmPath).catch(() => ({ audioChannels: 0 })) : Promise.resolve({ audioChannels: 0 }),
    ]);
    const voiceDuration = needVoiceDuration ? Number(voiceProbe?.duration) || 0 : 0;
    const baseMono = voicePath
      ? Number(voiceProbe?.audioChannels) === 1
      : Number(bgmProbe?.audioChannels) === 1;
    const dims = RATIO_DIMENSIONS[ratio] ?? RATIO_DIMENSIONS['9:16'];
    const args = ['-y'];
    for (const clip of clipPaths) {
      args.push('-i', String(clip));
    }
    const voiceIdx = voicePath ? clipPaths.length : -1;
    if (voicePath) args.push('-i', String(voicePath));
    const bgmIdx = bgmPath ? clipPaths.length + (voicePath ? 1 : 0) : -1;
    if (bgmPath) args.push('-stream_loop', '-1', '-i', String(bgmPath));
    const watermarkIdx = watermarkPath ? clipPaths.length + (voicePath ? 1 : 0) + (bgmPath ? 1 : 0) : -1;
    if (watermarkPath) args.push('-i', String(watermarkPath));
    const nextInputIdx = clipPaths.length + (voicePath ? 1 : 0) + (bgmPath ? 1 : 0) + (watermarkPath ? 1 : 0);
    const sfxEvents = appendSfxInputs(args, sfx, nextInputIdx, Array.isArray(sfx) && sfx.length > 0);

    const filterParts = [];
    const vTags = [];
    const effectiveDurations = [];
    for (let i = 0; i < clipPaths.length; i += 1) {
      const tag = `v${i}`;
      const sec = Number(shotDurations?.[i] ?? 0);
      const actual = Number(probes[i]?.duration) || 0;
      const trim = shotTrims?.[i] && typeof shotTrims[i] === 'object' ? shotTrims[i] : null;
      const trimStart = Math.max(0, Number(trim?.start) || 0);
      const rawEnd = trim?.end !== undefined && trim?.end !== null && trim?.end !== '' ? Number(trim.end) : 0;
      const trimEnd = Number.isFinite(rawEnd) && rawEnd > trimStart ? rawEnd : 0;

      let timeFilters = 'setpts=PTS-STARTPTS';
      let eff = actual;
      if (trimEnd > trimStart) {
        const clampedEnd = actual > 0 ? Math.min(trimEnd, actual) : trimEnd;
        const clampedStart = Math.min(trimStart, Math.max(0, clampedEnd - 0.2));
        eff = Math.max(0.2, clampedEnd - clampedStart);
        timeFilters = `trim=start=${clampedStart.toFixed(3)}:end=${clampedEnd.toFixed(3)},setpts=PTS-STARTPTS`;
      } else if (trimStart > 0) {
        const clampedStart = actual > 0 ? Math.min(trimStart, Math.max(0, actual - 0.2)) : trimStart;
        const availAfterStart = actual > 0 ? Math.max(0.2, actual - clampedStart) : 0;
        if (sec > 0) {
          eff = availAfterStart > 0 ? Math.min(sec, availAfterStart) : sec;
          timeFilters = `trim=start=${clampedStart.toFixed(3)}:duration=${eff.toFixed(3)},setpts=PTS-STARTPTS`;
        } else {
          eff = availAfterStart;
          timeFilters = `trim=start=${clampedStart.toFixed(3)},setpts=PTS-STARTPTS`;
        }
      } else if (sec > 0) {
        eff = actual > 0 ? Math.min(sec, actual) : sec;
        timeFilters = `trim=duration=${sec.toFixed(3)},setpts=PTS-STARTPTS`;
      }
      effectiveDurations.push(eff);
      filterParts.push(
        `[${i}:v]${timeFilters},` +
        `scale=${dims.width}:${dims.height}:force_original_aspect_ratio=increase,` +
        // setsar=1 统一像素宽高比，settb=1/30 统一时间基，确保 concat 与 xfade 均稳定执行
        `crop=${dims.width}:${dims.height},setsar=1,fps=30,settb=1/30,format=yuv420p[${tag}]`,
      );
      vTags.push(`[${tag}]`);
    }

    let videoMap = appendVideoConcatOrXfade(filterParts, {
      vTags,
      clipDurations: effectiveDurations,
      transition,
      transitionDuration,
      hasXfade: caps.xfade,
    });

    if (assPath && caps.ass) {
      filterParts.push(`${videoMap}ass='${escapeFilterPath(assPath)}'[vsub]`);
      videoMap = '[vsub]';
    }
    if (watermarkIdx !== -1) {
      videoMap = appendWatermarkOverlay(filterParts, {
        videoMap,
        watermarkIdx,
        width: dims.width,
        position: watermarkPosition,
        opacity: watermarkOpacity,
      });
    }

    const td2 = Math.max(0.15, Math.min(1.0, Number(transitionDuration) || 0.35));
    const appliedXfade2 = canApplyXfade({ clipDurations: effectiveDurations, transition, transitionDuration: td2, hasXfade: caps.xfade });
    const rawTotalDur2 = effectiveDurations.reduce((a, b) => a + b, 0);
    const netTargetDur2 = appliedXfade2
      ? Math.max(0.5, rawTotalDur2 - (effectiveDurations.length - 1) * td2)
      : rawTotalDur2;
    const audioMap = appendAudioMixFilters(filterParts, {
      voiceIdx,
      bgmIdx,
      bgmDucking,
      hasSidechain: caps.sidechaincompress,
      staticBgmVol: 0.16,
      voiceSpeed,
      normalizeLoudness,
      hasLoudnorm: caps.loudnorm,
      hasAtempo: caps.atempo,
      targetDuration: voicePath && voiceDuration > 0
        ? Math.min(netTargetDur2, processedVoiceDuration(voiceDuration, voiceSpeed))
        : netTargetDur2,
      bgmFadeInSec,
      bgmFadeOutSec,
      sfx: sfxEvents,
      baseMono,
      hasAmixNormalize: caps.amixNormalize !== false,
    });

    args.push('-filter_complex', filterParts.join(';'));
    args.push('-map', videoMap);
    if (audioMap) {
      args.push('-map', audioMap, '-c:a', 'aac', '-b:a', '128k', '-shortest');
    } else {
      args.push('-an');
    }
    args.push(
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22',
      '-pix_fmt', 'yuv420p', '-movflags', '+faststart', String(outputPath),
    );
    await runBinary('ffmpeg', args, 300_000);
    return outputPath;
  }

  async function extractThumbnail(videoPath, outputPath, timestampSec = null) {
    const info = await probe(videoPath).catch(() => ({ duration: 0 }));
    const rawTs = timestampSec !== null && timestampSec !== undefined && timestampSec !== ''
      ? Number(timestampSec)
      : (info.duration > 0.8 ? 0.5 : 0.05);
    const maxTs = info.duration > 0.15 ? Math.max(0, info.duration - 0.1) : 600;
    const clamped = Number.isFinite(rawTs) ? Math.max(0, Math.min(rawTs, maxTs)) : 0.5;
    await runBinary(
      'ffmpeg',
      ['-y', '-ss', clamped.toFixed(3), '-i', String(videoPath), '-frames:v', '1', '-q:v', '3', String(outputPath)],
      20_000,
    );
    return outputPath;
  }

  async function renderCoverCard({ videoPath, outputPath, assPath = null, ratio = '9:16', timestampSec = null }) {
    const [info, caps] = await Promise.all([
      probe(videoPath).catch(() => ({ duration: 0 })),
      checkCapabilities(),
    ]);
    if (!assPath || !caps.ass) {
      return extractThumbnail(videoPath, outputPath, timestampSec);
    }
    const dims = RATIO_DIMENSIONS[ratio] ?? RATIO_DIMENSIONS['9:16'];
    const rawTs = timestampSec !== null && timestampSec !== undefined && timestampSec !== ''
      ? Number(timestampSec)
      : (info.duration > 0.8 ? 0.5 : 0.05);
    const maxTs = info.duration > 0.15 ? Math.max(0, info.duration - 0.1) : 600;
    const seekSec = (Number.isFinite(rawTs) ? Math.max(0, Math.min(rawTs, maxTs)) : 0.5).toFixed(3);
    const vf = [
      `scale=${dims.width}:${dims.height}:force_original_aspect_ratio=increase`,
      `crop=${dims.width}:${dims.height}`,
      'setsar=1',
      `ass='${escapeFilterPath(assPath)}'`,
    ].join(',');
    try {
      await runBinary(
        'ffmpeg',
        ['-y', '-ss', seekSec, '-i', String(videoPath), '-vf', vf, '-frames:v', '1', '-q:v', '2', String(outputPath)],
        25_000,
      );
      return outputPath;
    } catch {
      return extractThumbnail(videoPath, outputPath, timestampSec);
    }
  }

  async function renderImageCard({
    backgroundImagePath = null,
    outputPath,
    assPath = null,
    width = 900,
    height = 1200,
    bgColor = '0x221612',
    darken = true,
  } = {}) {
    const caps = await checkCapabilities();
    if (assPath && !caps.ass) {
      throw Object.assign(new Error('当前 ffmpeg 缺少 libass 字幕滤镜，无法渲染图文卡片文字层'), {
        code: 'FFMPEG_NO_ASS',
        status: 400,
      });
    }
    const safeBgColor = /^(?:0x[0-9a-fA-F]{6}|#[0-9a-fA-F]{6}|[a-zA-Z]{3,20})$/.test(String(bgColor || '').trim())
      ? String(bgColor).trim()
      : '0x1a1625';
    const w = Math.max(320, Math.min(2400, Number(width) || 900));
    const h = Math.max(320, Math.min(2400, Number(height) || 1200));
    const args = ['-y'];
    const filters = [];
    if (backgroundImagePath) {
      args.push('-i', String(backgroundImagePath));
      filters.push(`scale=${w}:${h}:force_original_aspect_ratio=increase`, `crop=${w}:${h}`, 'setsar=1');
      if (darken) filters.push('eq=brightness=-0.16:saturation=1.06');
    } else {
      args.push('-f', 'lavfi', '-i', `color=c=${safeBgColor}:s=${w}x${h}:d=1`);
    }
    if (assPath && caps.ass) {
      filters.push(`ass='${escapeFilterPath(assPath)}'`);
    }
    if (filters.length) {
      args.push('-vf', filters.join(','));
    }
    args.push('-frames:v', '1', '-q:v', '2', String(outputPath));
    try {
      await runBinary('ffmpeg', args, 25_000);
      return outputPath;
    } catch (err) {
      if (backgroundImagePath) {
        const fallbackArgs = ['-y', '-f', 'lavfi', '-i', `color=c=${safeBgColor}:s=${w}x${h}:d=1`];
        if (assPath && caps.ass) {
          fallbackArgs.push('-vf', `ass='${escapeFilterPath(assPath)}'`);
        }
        fallbackArgs.push('-frames:v', '1', '-q:v', '2', String(outputPath));
        await runBinary('ffmpeg', fallbackArgs, 20_000);
        return outputPath;
      }
      throw err;
    }
  }

  async function transcodeAspectRatio({ videoPath, outputPath, ratio = '1:1', fitMode = 'blur_pad' } = {}) {
    const dims = RATIO_DIMENSIONS[ratio] ?? RATIO_DIMENSIONS['1:1'];
    const info = await probe(videoPath).catch(() => ({ hasAudio: false }));
    const args = ['-y', '-i', String(videoPath)];
    if (fitMode === 'crop') {
      args.push(
        '-vf',
        `scale=${dims.width}:${dims.height}:force_original_aspect_ratio=increase,crop=${dims.width}:${dims.height},setsar=1,format=yuv420p`,
      );
    } else {
      const filter = [
        `[0:v]split=2[bg][fg]`,
        `[bg]scale=${dims.width}:${dims.height}:force_original_aspect_ratio=increase,crop=${dims.width}:${dims.height},gblur=sigma=22[bgb]`,
        `[fg]scale=${dims.width}:${dims.height}:force_original_aspect_ratio=decrease[fgs]`,
        `[bgb][fgs]overlay=(W-w)/2:(H-h)/2,setsar=1,format=yuv420p[vout]`,
      ].join(';');
      args.push('-filter_complex', filter, '-map', '[vout]');
      if (info.hasAudio) args.push('-map', '0:a:0');
    }
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p');
    if (info.hasAudio) {
      args.push('-c:a', 'copy');
    } else {
      args.push('-an');
    }
    args.push('-movflags', '+faststart', String(outputPath));
    await runBinary('ffmpeg', args, 180_000);
    return outputPath;
  }

  /** 对单段人声音频执行本地 FFmpeg 语速调整（atempo 0.8–1.4）。 */
  async function applyAudioSpeed({ audioPath, outputPath, voiceSpeed = 1.0 } = {}) {
    const num = Number(voiceSpeed);
    const speed = Number.isFinite(num) ? Math.max(0.8, Math.min(1.4, num)) : 1.0;
    await runBinary(
      'ffmpeg',
      ['-y', '-i', String(audioPath), '-af', `aresample=44100,atempo=${speed.toFixed(2)}`, '-c:a', 'pcm_s16le', String(outputPath)],
      60_000,
    );
    return outputPath;
  }

  /** 在受 activeChildren / signal / timeout 管控下执行 FFmpeg 黑屏与静音质检探测。 */
  function detectQualityMetrics(videoPath, hasAudio = true, timeoutMs = 15_000) {
    return new Promise((resolve) => {
      const args = ['-hide_banner', '-i', String(videoPath), '-vf', 'blackdetect=d=0.6:pix_th=0.10'];
      if (hasAudio) {
        args.push('-af', 'silencedetect=noise=-45dB:d=1.5');
      } else {
        args.push('-an');
      }
      args.push('-f', 'null', '-');

      let settled = false;
      const chunks = [];
      const child = spawn('ffmpeg', args, { shell: false, windowsHide: true });
      activeChildren.add(child);

      const finish = (ok, stderr) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        activeChildren.delete(child);
        context.signal?.removeEventListener('abort', onAbort);
        resolve({ ok, stderr });
      };

      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        finish(false, Buffer.concat(chunks).toString('utf8'));
      }, timeoutMs);
      timer.unref?.();

      const onAbort = () => {
        try { child.kill('SIGKILL'); } catch {}
        finish(false, Buffer.concat(chunks).toString('utf8'));
      };
      context.signal?.addEventListener('abort', onAbort, { once: true });

      child.stderr?.on('data', (c) => chunks.push(c));
      child.on('error', () => finish(false, ''));
      child.on('close', (code) => finish(code === 0, Buffer.concat(chunks).toString('utf8')));
    });
  }


  /**
   * v3.4 从上一段视频末尾 0.3s 抽取清晰尾帧，供 MiniMax H3 链式尾帧接力使用。
   */
  async function extractCleanLastFrame(videoPath, outputImagePath) {
    if (!videoPath || !outputImagePath) return false;
    const info = await probe(videoPath).catch(() => null);
    const dur = Number(info?.duration || 0);
    const seekSec = dur > 0.25 ? Math.max(0, dur - 0.18) : 0;
    const args = seekSec > 0
      ? ['-y', '-ss', seekSec.toFixed(2), '-i', videoPath, '-frames:v', '1', '-q:v', '2', outputImagePath]
      : ['-y', '-sseof', '-0.18', '-i', videoPath, '-frames:v', '1', '-q:v', '2', outputImagePath];
    try {
      await runBinary('ffmpeg', args, 20000);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * v3.4 构建多角色对白 + J-Cut 跨段桥接音频滤镜（含响度归一化 loudnorm）。
   */
  function buildJCutAudioFilter({ voiceTracks = [], jCutLeadSec = 0.3 } = {}) {
    const valid = (Array.isArray(voiceTracks) ? voiceTracks : []).filter((t) => Number.isFinite(Number(t?.startSec)));
    if (!valid.length) return '';
    const lead = Math.max(0, Math.min(0.8, Number(jCutLeadSec) || 0));
    const chains = valid.map((t, idx) => {
      const startMs = Math.max(0, Math.round((Number(t.startSec) - (idx > 0 ? lead * 0.25 : 0)) * 1000));
      return `[${idx}:a]adelay=${startMs}|${startMs}[v${idx}]`;
    });
    const labels = valid.map((_, idx) => `[v${idx}]`).join('');
    return `${chains.join(';')};${labels}amix=inputs=${valid.length}:duration=longest:dropout_transition=2,loudnorm=I=-16:TP=-1.5:LRA=11[aout]`;
  }

  function dispose() {
    for (const child of activeChildren) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore cleanup failure.
      }
    }
    activeChildren.clear();
  }

  return {
    checkAvailable,
    checkCapabilities,
    probe,
    shrinkForUnderstanding,
    muxVideoWithAudio,
    concatRealClips,
    assembleMultiShotVideo,
    extractThumbnail,
    renderCoverCard,
    renderImageCard,
    transcodeAspectRatio,
    applyAudioSpeed,
    detectQualityMetrics,
    extractCleanLastFrame,
    buildJCutAudioFilter,
    dispose,
  };
}
