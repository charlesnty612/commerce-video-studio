import { spawn } from 'node:child_process';
import { stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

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

/**
 * Local ffmpeg/ffprobe runner using strict argument arrays and `shell: false`.
 */
export function createFfmpeg(context = {}) {
  const activeChildren = new Set();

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

  async function probe(filePath) {
    const fileInfo = await stat(filePath);
    const { stdout } = await runBinary(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'stream=codec_type,width,height,avg_frame_rate,duration:format=duration',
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
    const duration = Number(parsed.format?.duration ?? videoStream?.duration ?? 0) || 0;
    return {
      bytes: fileInfo.size,
      width: Number(videoStream?.width ?? 0) || 0,
      height: Number(videoStream?.height ?? 0) || 0,
      fps: parseFrameRate(videoStream?.avg_frame_rate),
      duration,
      hasAudio: Boolean(audioStream),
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

  async function muxVideoWithAudio({ videoPath, voicePath = null, bgmPath = null, outputPath, targetDuration = 0 }) {
    const info = await probe(videoPath);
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

    if (!voicePath && !bgmPath) {
      args.push('-c:v', 'copy', '-c:a', 'copy', '-movflags', '+faststart', String(outputPath));
      await runBinary('ffmpeg', args, 120_000);
      return outputPath;
    }

    const voiceIdx = inputs.indexOf('voice');
    const bgmIdx = inputs.indexOf('bgm');
    const filterParts = [];
    let audioLabel = '';

    if (voiceIdx !== -1 && bgmIdx !== -1) {
      filterParts.push(`[${voiceIdx}:a]aresample=44100,volume=1.0[v_a]`);
      filterParts.push(`[${bgmIdx}:a]aresample=44100,volume=0.16[b_a]`);
      filterParts.push('[v_a][b_a]amix=inputs=2:duration=first:dropout_transition=2[aout]');
      audioLabel = '[aout]';
    } else if (voiceIdx !== -1) {
      filterParts.push(`[${voiceIdx}:a]aresample=44100,volume=1.0[aout]`);
      audioLabel = '[aout]';
    } else if (bgmIdx !== -1) {
      filterParts.push(`[${bgmIdx}:a]aresample=44100,volume=0.35[aout]`);
      audioLabel = '[aout]';
    }

    let videoMap = '0:v:0';
    // Extend last frame gently if voiceover is slightly longer than generated clip.
    let totalDuration = info.duration || 6;
    if (voicePath) {
      const voiceProbe = await probe(voicePath).catch(() => ({ duration: 0 }));
      if (voiceProbe.duration > totalDuration + 0.3 && voiceProbe.duration <= 20) {
        const extra = Math.ceil(voiceProbe.duration - totalDuration + 0.4);
        filterParts.unshift(`[0:v]tpad=stop_mode=clone:stop_duration=${extra}[vout]`);
        videoMap = '[vout]';
        totalDuration = voiceProbe.duration + 0.3;
      }
    }
    if (targetDuration > 0 && targetDuration > totalDuration) {
      totalDuration = targetDuration;
    }

    if (filterParts.length) {
      args.push('-filter_complex', filterParts.join(';'));
    }
    args.push('-map', videoMap, '-map', audioLabel);
    if (videoMap === '0:v:0') {
      args.push('-c:v', 'copy');
    } else {
      args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p');
    }
    args.push('-c:a', 'aac', '-b:a', '128k', '-shortest', '-movflags', '+faststart', String(outputPath));
    await runBinary('ffmpeg', args, 180_000);
    return outputPath;
  }

  async function concatRealClips({ clipPaths, voicePath = null, bgmPath = null, outputPath, ratio = '9:16', maxDuration = 15 }) {
    if (!Array.isArray(clipPaths) || clipPaths.length === 0) {
      throw new Error('请至少上传 1 段实拍视频素材');
    }
    const dims = RATIO_DIMENSIONS[ratio] ?? RATIO_DIMENSIONS['9:16'];
    const args = ['-y'];
    for (const clip of clipPaths) {
      args.push('-i', String(clip));
    }
    const voiceIdx = voicePath ? clipPaths.length : -1;
    if (voicePath) args.push('-i', String(voicePath));
    const bgmIdx = bgmPath ? clipPaths.length + (voicePath ? 1 : 0) : -1;
    if (bgmPath) args.push('-stream_loop', '-1', '-i', String(bgmPath));

    const filterParts = [];
    const perClipSec = Math.max(2, Math.min(5, maxDuration / clipPaths.length));
    const vTags = [];
    for (let i = 0; i < clipPaths.length; i += 1) {
      const tag = `v${i}`;
      filterParts.push(
        `[${i}:v]trim=duration=${perClipSec.toFixed(2)},setpts=PTS-STARTPTS,` +
        `scale=${dims.width}:${dims.height}:force_original_aspect_ratio=increase,` +
        `crop=${dims.width}:${dims.height},setsar=1,fps=30,format=yuv420p[${tag}]`,
      );
      vTags.push(`[${tag}]`);
    }
    filterParts.push(`${vTags.join('')}concat=n=${clipPaths.length}:v=1:a=0[vconcat]`);

    let audioMap = null;
    if (voiceIdx !== -1 && bgmIdx !== -1) {
      filterParts.push(`[${voiceIdx}:a]aresample=44100,volume=1.0[va]`);
      filterParts.push(`[${bgmIdx}:a]aresample=44100,volume=0.18[ba]`);
      filterParts.push('[va][ba]amix=inputs=2:duration=first:dropout_transition=2[aout]');
      audioMap = '[aout]';
    } else if (voiceIdx !== -1) {
      filterParts.push(`[${voiceIdx}:a]aresample=44100,volume=1.0[aout]`);
      audioMap = '[aout]';
    } else if (bgmIdx !== -1) {
      filterParts.push(`[${bgmIdx}:a]aresample=44100,volume=0.35[aout]`);
      audioMap = '[aout]';
    }

    args.push('-filter_complex', filterParts.join(';'));
    args.push('-map', '[vconcat]');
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
  } = {}) {
    if (!Array.isArray(clipPaths) || clipPaths.length < 1) {
      throw new Error('多镜拼接至少需要 1 段视频素材，请先上传分镜视频');
    }
    for (const clip of clipPaths) {
      if (!clip) throw new Error('多镜拼接的素材路径不能为空');
    }
    if (!outputPath) throw new Error('多镜拼接缺少输出路径 outputPath');

    const dims = RATIO_DIMENSIONS[ratio] ?? RATIO_DIMENSIONS['9:16'];
    const args = ['-y'];
    for (const clip of clipPaths) {
      args.push('-i', String(clip));
    }
    const voiceIdx = voicePath ? clipPaths.length : -1;
    if (voicePath) args.push('-i', String(voicePath));
    const bgmIdx = bgmPath ? clipPaths.length + (voicePath ? 1 : 0) : -1;
    if (bgmPath) args.push('-stream_loop', '-1', '-i', String(bgmPath));

    const filterParts = [];
    const vTags = [];
    for (let i = 0; i < clipPaths.length; i += 1) {
      const tag = `v${i}`;
      const sec = Number(shotDurations?.[i] ?? 0);
      const timeFilters = sec > 0
        ? `trim=duration=${sec.toFixed(3)},setpts=PTS-STARTPTS`
        : 'setpts=PTS-STARTPTS';
      filterParts.push(
        `[${i}:v]${timeFilters},` +
        `scale=${dims.width}:${dims.height}:force_original_aspect_ratio=increase,` +
        // setsar=1 统一像素宽高比，避免不同比例素材拼接时 concat 因 SAR 不一致失败
        `crop=${dims.width}:${dims.height},setsar=1,fps=30,format=yuv420p[${tag}]`,
      );
      vTags.push(`[${tag}]`);
    }
    // 全部片段丢弃原片杂音（concat 仅取视频轨），成片声音只来自人声 / BGM。
    filterParts.push(`${vTags.join('')}concat=n=${clipPaths.length}:v=1:a=0[vconcat]`);

    let audioMap = null;
    if (voiceIdx !== -1 && bgmIdx !== -1) {
      filterParts.push(`[${voiceIdx}:a]aresample=44100,volume=1.0[va]`);
      filterParts.push(`[${bgmIdx}:a]aresample=44100,volume=0.16[ba]`);
      filterParts.push('[va][ba]amix=inputs=2:duration=first:dropout_transition=2[aout]');
      audioMap = '[aout]';
    } else if (voiceIdx !== -1) {
      filterParts.push(`[${voiceIdx}:a]aresample=44100,volume=1.0[aout]`);
      audioMap = '[aout]';
    } else if (bgmIdx !== -1) {
      filterParts.push(`[${bgmIdx}:a]aresample=44100,volume=0.35[aout]`);
      audioMap = '[aout]';
    }

    args.push('-filter_complex', filterParts.join(';'));
    args.push('-map', '[vconcat]');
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

  async function extractThumbnail(videoPath, outputPath) {
    await runBinary(
      'ffmpeg',
      ['-y', '-ss', '00:00:00.500', '-i', String(videoPath), '-frames:v', '1', '-q:v', '3', String(outputPath)],
      20_000,
    );
    return outputPath;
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
    probe,
    shrinkForUnderstanding,
    muxVideoWithAudio,
    concatRealClips,
    assembleMultiShotVideo,
    extractThumbnail,
    dispose,
  };
}
