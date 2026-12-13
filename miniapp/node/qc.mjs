import { spawn } from 'node:child_process';

const QC_TIMEOUT_MS = 15_000;

/**
 * 解析 FFmpeg silencedetect 与 blackdetect 的 stderr 输出，提取最大静音时长与最大黑屏时长。
 */
export function parseQcStderr(stderr = '') {
  const text = String(stderr ?? '');
  let maxSilenceSec = 0;
  let silenceCount = 0;
  for (const m of text.matchAll(/silence_duration:\s*([0-9.]+)/g)) {
    const val = Number(m[1]);
    if (Number.isFinite(val)) {
      silenceCount += 1;
      if (val > maxSilenceSec) maxSilenceSec = val;
    }
  }

  let maxBlackSec = 0;
  let blackCount = 0;
  for (const m of text.matchAll(/black_duration:\s*([0-9.]+)/g)) {
    const val = Number(m[1]);
    if (Number.isFinite(val)) {
      blackCount += 1;
      if (val > maxBlackSec) maxBlackSec = val;
    }
  }

  return {
    maxSilenceSec: Number(maxSilenceSec.toFixed(2)),
    silenceCount,
    maxBlackSec: Number(maxBlackSec.toFixed(2)),
    blackCount,
  };
}

function runFfmpegDetect(videoPath, hasAudio) {
  return new Promise((resolve) => {
    const args = ['-hide_banner', '-i', videoPath, '-vf', 'blackdetect=d=0.6:pix_th=0.10'];
    if (hasAudio) {
      args.push('-af', 'silencedetect=noise=-45dB:d=1.5');
    } else {
      args.push('-an');
    }
    args.push('-f', 'null', '-');

    let settled = false;
    const chunks = [];
    const child = spawn('ffmpeg', args, { shell: false, windowsHide: true });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch {}
      resolve({ ok: false, stderr: Buffer.concat(chunks).toString('utf8') });
    }, QC_TIMEOUT_MS);
    timer.unref?.();

    child.stderr?.on('data', (c) => chunks.push(c));
    child.on('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, stderr: '' });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: code === 0, stderr: Buffer.concat(chunks).toString('utf8') });
    });
  });
}

/**
 * 自动化成片质检：检查时长、音轨、长静音段、黑屏段与文案合规状态。
 */
export async function runVideoQc({ videoPath, project = null, ffmpeg }) {
  const issues = [];
  const probe = videoPath && ffmpeg?.probe
    ? await ffmpeg.probe(videoPath).catch(() => ({ duration: 0, width: 0, height: 0, hasAudio: false, bytes: 0 }))
    : { duration: 0, width: 0, height: 0, hasAudio: false, bytes: 0 };

  const duration = Number(probe.duration || 0);
  const hasAudio = Boolean(probe.hasAudio);

  if (duration <= 0) {
    issues.push({ code: 'invalid_duration', severity: 'warn', message: '无法读取有效成片时长，建议检查视频文件' });
  } else if (duration < 1.5) {
    issues.push({ code: 'video_too_short', severity: 'warn', message: `成片时长仅 ${duration.toFixed(1)} 秒，过短可能影响完播与转化` });
  }

  const expectedDuration = Number(project?.duration || 0);
  if (duration > 0 && expectedDuration >= 4 && duration < expectedDuration * 0.4) {
    issues.push({
      code: 'duration_shorter_than_expected',
      severity: 'warn',
      message: `成片时长（${duration.toFixed(1)}s）明显短于目标时长（${expectedDuration}s）`,
    });
  }

  if (!hasAudio) {
    issues.push({ code: 'missing_audio', severity: 'warn', message: '成片未检测到音频轨，建议开启口播配音或背景音乐' });
  }

  let detect = { maxSilenceSec: 0, silenceCount: 0, maxBlackSec: 0, blackCount: 0 };
  if (videoPath && duration > 0) {
    const ffAvail = ffmpeg?.checkAvailable ? await ffmpeg.checkAvailable().catch(() => ({ available: false })) : { available: false };
    if (ffAvail.available) {
      const res = typeof ffmpeg?.detectQualityMetrics === 'function'
        ? await ffmpeg.detectQualityMetrics(videoPath, hasAudio, QC_TIMEOUT_MS)
        : await runFfmpegDetect(videoPath, hasAudio);
      if (res?.stderr) detect = parseQcStderr(res.stderr);
    }
  }

  if (hasAudio && detect.maxSilenceSec >= 2.0) {
    issues.push({
      code: 'long_silence',
      severity: 'warn',
      message: `检测到连续静音片段（最长 ${detect.maxSilenceSec} 秒），建议检查口播节奏或开启 BGM`,
    });
  }

  if (detect.maxBlackSec >= 0.8) {
    issues.push({
      code: 'black_screen',
      severity: 'warn',
      message: `检测到疑似黑屏片段（最长 ${detect.maxBlackSec} 秒），建议重抽对应分镜或裁剪黑场`,
    });
  }

  if (project?.compliance && project.compliance.passed === false) {
    const hitCount = Array.isArray(project.compliance.hits) ? project.compliance.hits.length : 1;
    issues.push({
      code: 'compliance_risk',
      severity: 'warn',
      message: `脚本存在 ${hitCount} 处平台合规风险词，发布前建议点击一键合规改写`,
    });
  }

  const score = Math.max(40, 100 - issues.length * 15);
  const status = issues.length === 0 ? 'pass' : 'warn';
  const summary = status === 'pass'
    ? `质检通过（${duration.toFixed(1)}s · ${probe.width}x${probe.height} · 音画与合规正常）`
    : `质检发现 ${issues.length} 项提醒：${issues.map((i) => i.message).join('；')}`;

  return {
    status,
    score,
    summary,
    issues,
    metrics: {
      duration: Number(duration.toFixed(2)),
      width: Number(probe.width || 0),
      height: Number(probe.height || 0),
      hasAudio,
      bytes: Number(probe.bytes || 0),
      maxSilenceSec: detect.maxSilenceSec,
      maxBlackSec: detect.maxBlackSec,
    },
    checkedAt: new Date().toISOString(),
  };
}
