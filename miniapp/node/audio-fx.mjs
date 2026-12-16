import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * v3.2–v3.4 零依赖本地音效库与 BGM 淡入淡出滤镜模块。
 *
 * 使用纯 Node PCM WAV 合成器生成带货与短剧常用音效（无需外部音频素材包或网络下载）：
 * - whoosh: 开场转场气流扫频音（0.45s）
 * - ding: 价格/卖点弹出清脆叮咚音（0.55s）
 * - countdown: 限时抢购三拍倒计时提示音（0.90s）
 * - impact: 短剧反转重低音冲击（0.75s）
 * - record_scratch: 尴尬冷场/打断切音（0.45s）
 * - heartbeat: 悬念紧张心跳双拍（0.85s）
 */

export const SFX_PRESETS = Object.freeze([
  { id: 'none', label: '无音效' },
  { id: 'whoosh', label: '开场转场 Whoosh（气流扫频）' },
  { id: 'ding', label: '价格弹出 Ding（清脆叮咚）' },
  { id: 'countdown', label: '限时倒计时提示音（三拍节拍）' },
  { id: 'impact', label: '短剧反转重低音 Impact（打脸爽点）' },
  { id: 'record_scratch', label: '尴尬冷场切音（搞笑反差）' },
  { id: 'heartbeat', label: '悬念心跳双拍（冲突铺垫）' },
]);

const VALID_SFX_IDS = new Set(SFX_PRESETS.map((s) => s.id));

export function normalizeSfxPreset(preset) {
  const val = String(preset ?? '').trim().toLowerCase();
  return VALID_SFX_IDS.has(val) ? val : 'none';
}

function encodeMonoWav(samples, sampleRate = 24000) {
  const numSamples = samples.length;
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < numSamples; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }
  return buf;
}

/**
 * 确定性合成指定音效的 16-bit PCM WAV Buffer。
 */
export function generateSfxWavBuffer(preset = 'ding', sampleRate = 24000) {
  const type = normalizeSfxPreset(preset);
  if (type === 'none') return null;

  if (type === 'whoosh') {
    const dur = 0.45;
    const total = Math.floor(sampleRate * dur);
    const out = new Float32Array(total);
    let seed = 1337;
    let lp = 0;
    for (let i = 0; i < total; i += 1) {
      const t = i / total;
      const env = Math.sin(Math.PI * t) ** 1.4;
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const noise = ((seed / 0xffffffff) * 2 - 1);
      const alpha = 0.04 + 0.35 * Math.sin(Math.PI * t);
      lp += alpha * (noise - lp);
      const sweep = Math.sin(2 * Math.PI * (180 + 620 * t) * (i / sampleRate)) * 0.2;
      out[i] = (lp * 0.85 + sweep) * env * 0.7;
    }
    return encodeMonoWav(out, sampleRate);
  }

  if (type === 'ding') {
    const dur = 0.55;
    const total = Math.floor(sampleRate * dur);
    const out = new Float32Array(total);
    for (let i = 0; i < total; i += 1) {
      const sec = i / sampleRate;
      const attack = Math.min(1, sec / 0.008);
      const decay = Math.exp(-sec * 6.5);
      const f1 = Math.sin(2 * Math.PI * 1046.5 * sec);
      const f2 = Math.sin(2 * Math.PI * 2093.0 * sec) * 0.45;
      const f3 = Math.sin(2 * Math.PI * 3135.96 * sec) * 0.2;
      out[i] = (f1 + f2 + f3) * attack * decay * 0.55;
    }
    return encodeMonoWav(out, sampleRate);
  }

  if (type === 'impact') {
    // 反转重低音（95Hz -> 36Hz 俯冲 + 瞬态打击）
    const dur = 0.75;
    const total = Math.floor(sampleRate * dur);
    const out = new Float32Array(total);
    let phase = 0;
    let seed = 4242;
    for (let i = 0; i < total; i += 1) {
      const sec = i / sampleRate;
      const freq = 36 + 64 * Math.exp(-sec * 7.5);
      phase += (2 * Math.PI * freq) / sampleRate;
      const sub = Math.sin(phase) * Math.exp(-sec * 3.8);
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const transient = ((seed / 0xffffffff) * 2 - 1) * Math.exp(-sec * 42) * 0.45;
      out[i] = Math.tanh((sub * 0.9 + transient) * 1.4) * 0.75;
    }
    return encodeMonoWav(out, sampleRate);
  }

  if (type === 'record_scratch') {
    // 尴尬冷场黑胶急刹切音
    const dur = 0.45;
    const total = Math.floor(sampleRate * dur);
    const out = new Float32Array(total);
    let phase = 0;
    for (let i = 0; i < total; i += 1) {
      const t = i / total;
      const freq = 720 * (1 - 0.82 * t) + 180 * Math.sin(2 * Math.PI * 9 * t);
      phase += (2 * Math.PI * Math.max(80, freq)) / sampleRate;
      const env = Math.sin(Math.PI * t) ** 0.8;
      const grit = Math.sign(Math.sin(phase)) * 0.25 + Math.sin(phase) * 0.75;
      out[i] = grit * env * 0.55;
    }
    return encodeMonoWav(out, sampleRate);
  }

  if (type === 'heartbeat') {
    // 悬念紧张心跳双拍（lub-dub）
    const dur = 0.85;
    const total = Math.floor(sampleRate * dur);
    const out = new Float32Array(total);
    const pulses = [
      { start: 0.04, freq: 58, gain: 0.85 },
      { start: 0.28, freq: 48, gain: 0.62 },
    ];
    for (let i = 0; i < total; i += 1) {
      const sec = i / sampleRate;
      let sum = 0;
      for (const p of pulses) {
        const dt = sec - p.start;
        if (dt >= 0 && dt < 0.22) {
          const env = Math.min(1, dt / 0.015) * Math.exp(-dt * 15);
          sum += Math.sin(2 * Math.PI * p.freq * dt) * env * p.gain;
        }
      }
      out[i] = sum;
    }
    return encodeMonoWav(out, sampleRate);
  }

  // countdown: 3 crisp beats at 0.0s, 0.3s, 0.6s
  const dur = 0.9;
  const total = Math.floor(sampleRate * dur);
  const out = new Float32Array(total);
  const beats = [
    { start: 0.0, freq: 880 },
    { start: 0.3, freq: 880 },
    { start: 0.6, freq: 1318.5 },
  ];
  for (let i = 0; i < total; i += 1) {
    const sec = i / sampleRate;
    let sum = 0;
    for (const b of beats) {
      const dt = sec - b.start;
      if (dt >= 0 && dt < 0.16) {
        const env = Math.min(1, dt / 0.005) * Math.exp(-dt * 24);
        sum += Math.sin(2 * Math.PI * b.freq * dt) * env * 0.65;
      }
    }
    out[i] = sum;
  }
  return encodeMonoWav(out, sampleRate);
}

/**
 * 构建 BGM 节拍淡入淡出 FFmpeg 音频滤镜片段。
 */
export function buildBgmFadeFilter({ durationSec = 10, fadeInSec = 0.8, fadeOutSec = 1.2 } = {}) {
  const rawDur = Number(durationSec);
  const dur = Number.isFinite(rawDur) && rawDur > 0 ? Math.max(0.05, rawDur) : 10;
  const fin = Math.max(0, Math.min(dur * 0.35, Number(fadeInSec) || 0));
  const fout = Math.max(0, Math.min(dur * 0.4, Number(fadeOutSec) || 0));
  const parts = [];
  if (fin >= 0.01) {
    parts.push(`afade=t=in:st=0:d=${fin.toFixed(2)}`);
  }
  if (fout >= 0.01) {
    const st = Math.max(0, dur - fout);
    parts.push(`afade=t=out:st=${st.toFixed(2)}:d=${fout.toFixed(2)}`);
  }
  return parts.join(',');
}

/**
 * 将指定音效预设合成为临时 WAV 文件写入目标目录并返回路径；preset 为 none 时返回 null。
 */
export async function writeSfxWavFile(preset = 'ding', dir) {
  const type = normalizeSfxPreset(preset);
  if (type === 'none') return null;
  if (!dir) throw new Error('writeSfxWavFile 需要指定输出目录');
  const wav = generateSfxWavBuffer(type);
  if (!wav) return null;
  const targetDir = String(dir);
  await mkdir(targetDir, { recursive: true });
  const filePath = join(targetDir, `sfx-${type}-${randomUUID().slice(0, 8)}.wav`);
  await writeFile(filePath, wav);
  return filePath;
}
