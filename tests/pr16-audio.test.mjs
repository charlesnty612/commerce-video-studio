import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { buildBgmFadeFilter, generateSfxWavBuffer, writeSfxWavFile } from '../miniapp/node/audio-fx.mjs';
import { appendAudioMixFilters, createFfmpeg } from '../miniapp/node/ffmpeg.mjs';

function buildMix(cfg) {
  const filterParts = [];
  const label = appendAudioMixFilters(filterParts, cfg);
  return { label, filterParts, graph: filterParts.join(';') };
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { shell: false, windowsHide: true });
    const chunks = [];
    child.stderr?.on('data', (c) => chunks.push(c));
    child.on('error', reject);
    child.on('close', (code) => {
      const stderr = Buffer.concat(chunks).toString('utf8');
      if (code === 0) resolve(stderr);
      else reject(new Error(stderr.slice(-400)));
    });
  });
}

async function measureMeanDb(filePath, af) {
  const stderr = await runFfmpeg(['-hide_banner', '-i', filePath, '-af', af, '-f', 'null', '-']);
  const match = stderr.match(/mean_volume:\s*(-?(?:inf|[\d.]+))\s*dB/);
  assert.ok(match, `未找到 volumedetect 输出: ${stderr.slice(-200)}`);
  return match[1].includes('inf') ? -Infinity : Number(match[1]);
}

test('pr16 unit: BGM 淡入淡出与音效混音滤镜串', () => {
  // 人声 + BGM（非闪避）：使用 buildBgmFadeFilter 同时生成淡入与淡出
  const nonDuck = buildMix({
    voiceIdx: 0,
    bgmIdx: 1,
    bgmDucking: false,
    targetDuration: 10,
    bgmFadeInSec: 0.8,
    bgmFadeOutSec: 1.2,
  });
  assert.equal(nonDuck.label, '[aout]');
  assert.match(
    nonDuck.filterParts[1],
    /^\[1:a\]aresample=44100,volume=0\.16,afade=t=in:st=0:d=0\.80,afade=t=out:st=8\.80:d=1\.20\[ba\]$/,
  );
  assert.ok(!nonDuck.filterParts[0].includes('afade'), '人声链不应应用 BGM 淡入淡出');

  // 人声 + BGM（sidechain 闪避）：淡入淡出加在 BGM 原始链上
  const duck = buildMix({
    voiceIdx: 0,
    bgmIdx: 1,
    bgmDucking: true,
    hasSidechain: true,
    targetDuration: 10,
    bgmFadeInSec: 0.8,
    bgmFadeOutSec: 1.2,
  });
  assert.match(
    duck.filterParts[1],
    /^\[1:a\]aresample=44100,aformat=channel_layouts=stereo,volume=0\.28,afade=t=in:st=0:d=0\.80,afade=t=out:st=8\.80:d=1\.20\[ba_raw\]$/,
  );
  assert.ok(duck.graph.includes('[va_mix][ba_duck]amix=inputs=2:duration=first:dropout_transition=2,alimiter=limit=0.95:level=0[aout]'));

  // 输出时长未知时只做淡入
  const unknownDur = buildMix({
    voiceIdx: 0,
    bgmIdx: 1,
    bgmDucking: false,
    targetDuration: 0,
    bgmFadeInSec: 1,
    bgmFadeOutSec: 2,
  });
  assert.ok(unknownDur.graph.includes('afade=t=in:st=0:d=1.00'));
  assert.ok(!unknownDur.graph.includes('afade=t=out'));

  // 仅 BGM + 显式淡入淡出参数：按成片时长裁剪并应用淡入淡出
  const bgmOnly = buildMix({
    voiceIdx: -1,
    bgmIdx: 0,
    targetDuration: 8,
    bgmFadeInSec: 0.8,
    bgmFadeOutSec: 1.2,
  });
  assert.match(
    bgmOnly.filterParts[0],
    /^\[0:a\]aresample=44100,atrim=0:8\.00,asetpts=PTS-STARTPTS,volume=0\.35,afade=t=in:st=0:d=0\.80,afade=t=out:st=6\.80:d=1\.20\[aout\]$/,
  );

  // 未传淡入淡出参数时保持旧行为：人声+BGM 无 fade；仅 BGM 保留 0.4 秒淡出
  const legacyVoiceBgm = buildMix({ voiceIdx: 0, bgmIdx: 1, bgmDucking: false, targetDuration: 10 });
  assert.ok(!legacyVoiceBgm.graph.includes('afade'));
  const legacyBgmOnly = buildMix({ voiceIdx: -1, bgmIdx: 0, targetDuration: 8 });
  assert.ok(legacyBgmOnly.graph.includes('afade=t=out:st=7.60:d=0.40'));
  assert.ok(!legacyBgmOnly.graph.includes('afade=t=in'));
  const legacyBgmNoDur = buildMix({ voiceIdx: -1, bgmIdx: 0, targetDuration: 0 });
  assert.equal(legacyBgmNoDur.filterParts[0], '[0:a]aresample=44100,volume=0.35[aout]');

  // 单音效事件：基础轨先显式转立体声 + aresample/aformat/volume/adelay 链 + 最终 amix（normalize=0，不再 volume=2 预补偿）+ alimiter（level=0 关闭自动电平补偿）
  const sfxSingle = buildMix({
    voiceIdx: 0,
    bgmIdx: 1,
    bgmDucking: true,
    hasSidechain: true,
    targetDuration: 10,
    bgmFadeInSec: 0.5,
    bgmFadeOutSec: 1,
    sfx: [{ idx: 2, atSec: 1.25, gain: 0.8 }],
  });
  assert.equal(sfxSingle.label, '[aout]');
  assert.ok(sfxSingle.graph.includes('[2:a]aresample=44100,aformat=channel_layouts=stereo,volume=0.8,adelay=1250:all=1[sx0]'));
  assert.ok(sfxSingle.graph.includes('[sx0]anull[sfx]'));
  assert.ok(!sfxSingle.graph.includes('volume=2'), '不应再使用 volume=2 预补偿');
  assert.ok(!sfxSingle.graph.includes('abase_x2'));
  assert.ok(sfxSingle.graph.includes('[abase]aformat=channel_layouts=stereo[abase_st]'));
  assert.ok(sfxSingle.graph.includes('[abase_st][sfx]amix=inputs=2:duration=first:dropout_transition=2:normalize=0,alimiter=limit=0.95:level=0[aout]'));
  assert.ok(sfxSingle.graph.includes('[va_mix][ba_duck]amix=inputs=2:duration=first:dropout_transition=2[abase]'));
  assert.equal((sfxSingle.graph.match(/alimiter=limit=0\.95/g) || []).length, 1);

  // 多音效事件：先混成一条音效轨（显式 normalize=0 保留各事件原始增益），再与基础混音合并
  const sfxMulti = buildMix({
    voiceIdx: 0,
    bgmIdx: -1,
    sfx: [
      { idx: 1, atSec: 0.5, gain: 1 },
      { idx: 2, atSec: 2, gain: 0.5 },
    ],
  });
  assert.ok(sfxMulti.graph.includes('[1:a]aresample=44100,aformat=channel_layouts=stereo,volume=1,adelay=500:all=1[sx0]'));
  assert.ok(sfxMulti.graph.includes('[2:a]aresample=44100,aformat=channel_layouts=stereo,volume=0.5,adelay=2000:all=1[sx1]'));
  assert.ok(sfxMulti.graph.includes('[sx0][sx1]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0[sfx]'));
  assert.ok(!sfxMulti.graph.includes('volume=2'), '多事件音效轨同样不应再使用 volume=2 预补偿');
  assert.ok(sfxMulti.graph.includes('[abase]aformat=channel_layouts=stereo[abase_st]'));
  assert.ok(sfxMulti.graph.includes('[abase_st][sfx]amix=inputs=2:duration=first:dropout_transition=2:normalize=0,alimiter=limit=0.95:level=0[aout]'));

  // 仅 BGM + 音效：基础链输出到 [abase] 后再与音效轨合并
  const bgmSfx = buildMix({
    voiceIdx: -1,
    bgmIdx: 0,
    targetDuration: 6,
    sfx: [{ idx: 1, atSec: 0, gain: 1 }],
  });
  assert.ok(bgmSfx.graph.includes('[0:a]aresample=44100,atrim=0:6.00,asetpts=PTS-STARTPTS,volume=0.35,afade=t=out:st=5.60:d=0.40[abase]'));
  assert.ok(bgmSfx.graph.includes('[1:a]aresample=44100,aformat=channel_layouts=stereo,volume=1,adelay=0:all=1[sx0]'));
  assert.ok(bgmSfx.graph.includes('[abase]aformat=channel_layouts=stereo[abase_st]'));

  // baseMono=true：基础轨用 pan 复制原幅成立体声（而非 aformat 隐式升混的 -3dB），且闪避分支本身已立体声时不再 pan
  const bgmMonoSfx = buildMix({
    voiceIdx: -1,
    bgmIdx: 0,
    targetDuration: 6,
    baseMono: true,
    sfx: [{ idx: 1, atSec: 0, gain: 1 }],
  });
  assert.ok(bgmMonoSfx.graph.includes('[abase]pan=stereo|c0=c0|c1=c0[abase_st]'));
  const sidechainMonoVoice = buildMix({
    voiceIdx: 0,
    bgmIdx: 1,
    bgmDucking: true,
    hasSidechain: true,
    targetDuration: 10,
    baseMono: true,
    sfx: [{ idx: 2, atSec: 1, gain: 1 }],
  });
  assert.ok(sidechainMonoVoice.graph.includes('[abase]aformat=channel_layouts=stereo[abase_st]'));

  // 无基础音轨（既无人声也无 BGM）但有 sfx 时用静音基础轨混音，sfx 不丢弃（v3.4 短剧逐句 TTS 依赖此行为）
  const noBaseParts = [];
  const noBaseLabel = appendAudioMixFilters(noBaseParts, {
    voiceIdx: -1,
    bgmIdx: -1,
    targetDuration: 6,
    sfx: [{ idx: 0, atSec: 1, gain: 1 }],
  });
  assert.equal(noBaseLabel, '[aout]');
  assert.ok(noBaseParts.join(';').includes('anullsrc'));
  // 无基础音轨且无 sfx 时仍返回 null
  const emptyParts = [];
  assert.equal(appendAudioMixFilters(emptyParts, { voiceIdx: -1, bgmIdx: -1, sfx: [] }), null);
  assert.equal(emptyParts.length, 0);
});

test('pr16 unit: writeSfxWavFile 写出临时 WAV 文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-sfx-'));
  try {
    assert.equal(await writeSfxWavFile('none', dir), null);
    assert.equal(await writeSfxWavFile('not-a-preset', dir), null);

    const nested = join(dir, 'nested', 'sfx');
    const filePath = await writeSfxWavFile('ding', nested);
    assert.ok(filePath && filePath.endsWith('.wav'));
    const buf = await readFile(filePath);
    const expected = generateSfxWavBuffer('ding');
    assert.equal(buf.length, expected.length);
    assert.equal(buf.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(buf.subarray(8, 12).toString('ascii'), 'WAVE');
    assert.ok(buf.equals(expected), '写出的 WAV 内容应与 generateSfxWavBuffer 一致');

    const secondPath = await writeSfxWavFile('whoosh', nested);
    assert.ok(secondPath && secondPath !== filePath);
    assert.ok((await stat(secondPath)).size > 4000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 E2E: 真实 ffmpeg 合成 BGM 淡入淡出 + 音效混音', async (t) => {
  const ff = createFfmpeg();
  const avail = await ff.checkAvailable();
  if (!avail.available) {
    t.skip('ffmpeg 不可用，跳过真实合成测试');
    return;
  }

  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-e2e-'));
  const runFf = (args) => new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { shell: false, windowsHide: true });
    const errs = [];
    child.stderr?.on('data', (c) => errs.push(c));
    child.on('error', reject);
    child.on('close', (code) => {
      const stderr = Buffer.concat(errs).toString('utf8');
      if (code === 0) resolve(stderr);
      else reject(new Error(stderr.slice(-400)));
    });
  });

  try {
    const videoPath = join(dir, 'video.mp4');
    const voicePath = join(dir, 'voice_silent.wav');
    const bgmPath = join(dir, 'bgm.wav');
    await Promise.all([
      runFf([
        '-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
        '-i', 'color=c=0x1e293b:s=320x480:r=30:d=4', '-c:v', 'libx264', '-preset', 'ultrafast',
        '-pix_fmt', 'yuv420p', videoPath,
      ]),
      runFf([
        '-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
        '-i', 'anullsrc=r=44100:cl=mono', '-t', '4', '-c:a', 'pcm_s16le', voicePath,
      ]),
      runFf([
        '-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
        '-i', 'sine=frequency=220:sample_rate=44100:duration=4', '-ac', '2', bgmPath,
      ]),
    ]);
    const sfxPath = await writeSfxWavFile('ding', dir);
    assert.ok(sfxPath);

    const outPath = join(dir, 'mixed.mp4');
    await ff.muxVideoWithAudio({
      videoPath,
      voicePath,
      bgmPath,
      outputPath: outPath,
      bgmDucking: false,
      normalizeLoudness: false,
      bgmFadeInSec: 1.0,
      bgmFadeOutSec: 1.0,
      sfx: [{ path: sfxPath, atSec: 1.5, gain: 1 }],
    });
    const info = await ff.probe(outPath);
    assert.equal(info.hasAudio, true);
    assert.ok(info.duration >= 3.5 && info.duration <= 4.3, `输出时长异常: ${info.duration}`);

    const measureMeanDb = async (af) => {
      const stderr = await runFf(['-hide_banner', '-i', outPath, '-af', af, '-f', 'null', '-']);
      const match = stderr.match(/mean_volume:\s*(-?(?:inf|[\d.]+))\s*dB/);
      assert.ok(match, `未找到 volumedetect 输出: ${stderr.slice(-200)}`);
      return match[1].includes('inf') ? -Infinity : Number(match[1]);
    };
    // BGM 淡入/淡出：首尾窗口明显低于中段
    const startDb = await measureMeanDb('atrim=0.05:0.15,asetpts=PTS-STARTPTS,volumedetect');
    const midDb = await measureMeanDb('atrim=1.8:2.2,asetpts=PTS-STARTPTS,volumedetect');
    const endDb = await measureMeanDb('atrim=3.85:3.95,asetpts=PTS-STARTPTS,volumedetect');
    assert.ok(startDb < midDb - 15, `BGM 淡入未生效: start=${startDb}dB mid=${midDb}dB`);
    assert.ok(endDb < midDb - 15, `BGM 淡出未生效: end=${endDb}dB mid=${midDb}dB`);
    // 音效时间点：用 highpass 滤掉 220Hz BGM，仅保留 atSec=1.5s 的 Ding 高频
    const sfxDb = await measureMeanDb('atrim=1.45:1.75,asetpts=PTS-STARTPTS,highpass=f=800,volumedetect');
    const afterDb = await measureMeanDb('atrim=2.6:2.9,asetpts=PTS-STARTPTS,highpass=f=800,volumedetect');
    assert.ok(sfxDb > -40, `音效时间点应可听见: ${sfxDb}dB`);
    assert.ok(sfxDb > afterDb + 15, `音效应集中在 atSec 附近: sfx=${sfxDb}dB after=${afterDb}dB`);

    // 无基础音轨但有 sfx 时仍混入音效并生成音轨（v3.4 短剧逐句 TTS 依赖此行为）
    const noAudioOut = join(dir, 'sfx_only.mp4');
    await ff.muxVideoWithAudio({
      videoPath,
      outputPath: noAudioOut,
      sfx: [{ path: sfxPath, atSec: 1, gain: 1 }],
    });
    const noAudioInfo = await ff.probe(noAudioOut);
    assert.equal(noAudioInfo.hasAudio, true);
    assert.ok(noAudioInfo.duration >= 3.5 && noAudioInfo.duration <= 4.3, `sfx-only 输出时长异常: ${noAudioInfo.duration}`);

    // concatRealClips 与 assembleMultiShotVideo 的音效输入索引与淡入淡出参数接线
    const concatOut = join(dir, 'concat.mp4');
    await ff.concatRealClips({
      clipPaths: [videoPath],
      voicePath,
      bgmPath,
      outputPath: concatOut,
      ratio: '9:16',
      maxDuration: 2,
      transition: 'none',
      bgmFadeInSec: 0.5,
      bgmFadeOutSec: 0.7,
      sfx: [{ path: sfxPath, atSec: 0.8, gain: 1 }],
    });
    const concatInfo = await ff.probe(concatOut);
    assert.equal(concatInfo.hasAudio, true);
    assert.ok(concatInfo.duration >= 1.6 && concatInfo.duration <= 2.4, `拼接输出时长异常: ${concatInfo.duration}`);

    const multiOut = join(dir, 'multi.mp4');
    await ff.assembleMultiShotVideo({
      clipPaths: [videoPath],
      voicePath,
      bgmPath,
      outputPath: multiOut,
      ratio: '9:16',
      shotDurations: [2],
      transition: 'none',
      bgmFadeInSec: 0.5,
      bgmFadeOutSec: 0.7,
      sfx: [{ path: sfxPath, atSec: 0.8, gain: 1 }],
    });
    const multiInfo = await ff.probe(multiOut);
    assert.equal(multiInfo.hasAudio, true);
    assert.ok(multiInfo.duration >= 1.6 && multiInfo.duration <= 2.4, `多镜输出时长异常: ${multiInfo.duration}`);
  } finally {
    ff.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 C1 E2E: 真实 ffmpeg 音效混音不压低基础音轨，且同一声效事件在不同事件总数下音量一致', async (t) => {
  const ff = createFfmpeg();
  const avail = await ff.checkAvailable();
  if (!avail.available) {
    t.skip('ffmpeg 不可用，跳过真实响度测试');
    return;
  }

  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-sfx-level-'));
  try {
    const voicePath = join(dir, 'voice.wav');
    const sfxClipPath = join(dir, 'sfx_tone.wav');
    await Promise.all([
      runFfmpeg([
        '-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
        '-i', 'sine=frequency=440:sample_rate=44100:duration=7', '-ac', '2', '-c:a', 'pcm_s16le', voicePath,
      ]),
      runFfmpeg([
        '-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
        '-i', 'sine=frequency=1000:sample_rate=44100:duration=0.15', '-c:a', 'pcm_s16le', sfxClipPath,
      ]),
    ]);

    const renderMix = async (events, outName) => {
      const filterParts = [];
      const label = appendAudioMixFilters(filterParts, {
        voiceIdx: 0,
        bgmIdx: -1,
        normalizeLoudness: false,
        targetDuration: 7,
        sfx: events.map((ev, i) => ({ idx: i + 1, atSec: ev.atSec, gain: ev.gain ?? 0.6 })),
      });
      assert.equal(label, '[aout]');
      const outPath = join(dir, outName);
      const args = ['-y', '-hide_banner', '-loglevel', 'error', '-i', voicePath];
      for (let i = 0; i < events.length; i += 1) args.push('-i', sfxClipPath);
      args.push('-filter_complex', filterParts.join(';'), '-map', '[aout]', '-c:a', 'pcm_s16le', outPath);
      await runFfmpeg(args);
      return outPath;
    };

    const voiceOnly = await renderMix([], 'mix_none.wav');
    const oneEvent = await renderMix([{ atSec: 3.0 }], 'mix_1.wav');
    const twoEvents = await renderMix([{ atSec: 1.0 }, { atSec: 3.0 }], 'mix_2.wav');
    const eightEvents = await renderMix(
      [0.5, 1.0, 1.5, 2.0, 2.5, 3.0, 3.5, 4.0].map((atSec) => ({ atSec })),
      'mix_8.wav',
    );

    // 基础音轨（440Hz 人声）用低通隔离出声效频段，取无音效事件窗口 5.5–6.5s 测量
    const baseAf = 'lowpass=f=700,atrim=5.5:6.5,asetpts=PTS-STARTPTS,volumedetect';
    const baseRefDb = await measureMeanDb(voiceOnly, baseAf);
    for (const [name, file] of [['1 事件', oneEvent], ['2 事件', twoEvents], ['8 事件', eightEvents]]) {
      const db = await measureMeanDb(file, baseAf);
      t.diagnostic(`C1 基础音轨 ${name}: ${db}dB (无音效 ${baseRefDb}dB)`);
      // 末尾 alimiter 已关闭自动电平补偿（level=0），开启音效前后基础音轨逐声道电平应一致
      assert.ok(Math.abs(db - baseRefDb) < 0.3, `开启${name}后基础音轨电平应与无音效一致: ${db}dB vs ${baseRefDb}dB`);
    }

    // 音效轨（1000Hz，事件位于 3.0s）用 24dB/oct 高通滤掉 440Hz 人声后再测量
    const sfxAf = 'highpass=f=850,highpass=f=850,atrim=3.02:3.13,asetpts=PTS-STARTPTS,volumedetect';
    const sfxRefDb = await measureMeanDb(oneEvent, sfxAf);
    assert.ok(sfxRefDb > -60, `音效参考事件应可测量: ${sfxRefDb}dB`);
    for (const [name, file] of [['2 事件', twoEvents], ['8 事件', eightEvents]]) {
      const db = await measureMeanDb(file, sfxAf);
      t.diagnostic(`C1 音效@3.0s ${name}: ${db}dB (1 事件 ${sfxRefDb}dB)`);
      assert.ok(Math.abs(db - sfxRefDb) < 0.8, `同一音效事件在${name}下音量应一致: ${db}dB vs ${sfxRefDb}dB`);
    }
    // 8 个事件时首个事件（0.5s）也应与单事件同音量；旧实现会被 1/8 归一化压低约 18dB
    const firstEventDb = await measureMeanDb(
      eightEvents,
      'highpass=f=850,highpass=f=850,atrim=0.52:0.63,asetpts=PTS-STARTPTS,volumedetect',
    );
    t.diagnostic(`C1 8 事件首个音效@0.5s: ${firstEventDb}dB`);
    assert.ok(Math.abs(firstEventDb - sfxRefDb) < 0.8, `多事件首个音效应与单事件同音量: ${firstEventDb}dB vs ${sfxRefDb}dB`);
  } finally {
    ff.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 C2 E2E: voiceSpeed=1.2 且配音长于视频时 BGM 结尾淡出锚定实际输出时长', async (t) => {
  const ff = createFfmpeg();
  const avail = await ff.checkAvailable();
  if (!avail.available) {
    t.skip('ffmpeg 不可用，跳过 BGM 淡出测试');
    return;
  }

  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-fade-dur-'));
  try {
    const videoPath = join(dir, 'video_3s.mp4');
    const voicePath = join(dir, 'voice_6s.wav');
    const bgmPath = join(dir, 'bgm_8s.wav');
    await Promise.all([
      runFfmpeg([
        '-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
        '-i', 'color=c=0x1e293b:s=320x480:r=30:d=3', '-c:v', 'libx264', '-preset', 'ultrafast',
        '-pix_fmt', 'yuv420p', videoPath,
      ]),
      runFfmpeg([
        '-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
        '-i', 'anullsrc=r=44100:cl=mono', '-t', '6', '-c:a', 'pcm_s16le', voicePath,
      ]),
      runFfmpeg([
        '-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
        '-i', 'sine=frequency=220:sample_rate=44100:duration=8', '-ac', '2', bgmPath,
      ]),
    ]);

    // 1) muxVideoWithAudio：原始配音 6s > 视频 3s，speed=1.2 后实际音频 5s；tpad 补到 6s，淡出应锚定 min(6s, 5s)=5s
    const muxOut = join(dir, 'mux_speed.mp4');
    await ff.muxVideoWithAudio({
      videoPath,
      voicePath,
      bgmPath,
      outputPath: muxOut,
      voiceSpeed: 1.2,
      bgmDucking: false,
      normalizeLoudness: false,
      bgmFadeInSec: 0.3,
      bgmFadeOutSec: 1.2,
    });
    const muxInfo = await ff.probe(muxOut);
    t.diagnostic(`C2 mux duration=${muxInfo.duration}s`);
    assert.ok(muxInfo.duration >= 4.8 && muxInfo.duration <= 5.4, `mux 输出时长应接近变速后配音 5s: ${muxInfo.duration}`);
    const muxMidDb = await measureMeanDb(muxOut, 'atrim=1.0:1.5,asetpts=PTS-STARTPTS,volumedetect');
    const muxEndDb = await measureMeanDb(muxOut, 'atrim=4.8:4.95,asetpts=PTS-STARTPTS,volumedetect');
    t.diagnostic(`C2 mux BGM mid=${muxMidDb}dB end=${muxEndDb}dB`);
    assert.ok(muxEndDb < muxMidDb - 12, `mux 结尾 BGM 淡出应生效: end=${muxEndDb}dB mid=${muxMidDb}dB`);

    // 2) concatRealClips：成片 3s，配音 6s / speed=1.2 后 5s；淡出锚定 min(3s, 5s)=3s，从 1.8s 开始
    const concatOut = join(dir, 'concat_speed.mp4');
    await ff.concatRealClips({
      clipPaths: [videoPath],
      voicePath,
      bgmPath,
      outputPath: concatOut,
      ratio: '9:16',
      maxDuration: 3,
      transition: 'none',
      voiceSpeed: 1.2,
      bgmDucking: false,
      normalizeLoudness: false,
      bgmFadeInSec: 0.2,
      bgmFadeOutSec: 1.2,
    });
    const concatInfo = await ff.probe(concatOut);
    t.diagnostic(`C2 concat duration=${concatInfo.duration}s`);
    assert.ok(concatInfo.duration >= 2.8 && concatInfo.duration <= 3.4, `concat 输出时长应接近视频 3s: ${concatInfo.duration}`);
    const concatMidDb = await measureMeanDb(concatOut, 'atrim=0.9:1.4,asetpts=PTS-STARTPTS,volumedetect');
    const concatEndDb = await measureMeanDb(concatOut, 'atrim=2.8:2.95,asetpts=PTS-STARTPTS,volumedetect');
    t.diagnostic(`C2 concat BGM mid=${concatMidDb}dB end=${concatEndDb}dB`);
    assert.ok(concatEndDb < concatMidDb - 12, `concat 结尾 BGM 淡出应生效: end=${concatEndDb}dB mid=${concatMidDb}dB`);

    // 3) assembleMultiShotVideo：多镜路径同上
    const multiOut = join(dir, 'multi_speed.mp4');
    await ff.assembleMultiShotVideo({
      clipPaths: [videoPath],
      voicePath,
      bgmPath,
      outputPath: multiOut,
      ratio: '9:16',
      shotDurations: [3],
      transition: 'none',
      voiceSpeed: 1.2,
      bgmDucking: false,
      normalizeLoudness: false,
      bgmFadeInSec: 0.2,
      bgmFadeOutSec: 1.2,
    });
    const multiInfo = await ff.probe(multiOut);
    t.diagnostic(`C2 assemble duration=${multiInfo.duration}s`);
    assert.ok(multiInfo.duration >= 2.8 && multiInfo.duration <= 3.4, `assemble 输出时长应接近视频 3s: ${multiInfo.duration}`);
    const multiMidDb = await measureMeanDb(multiOut, 'atrim=0.9:1.4,asetpts=PTS-STARTPTS,volumedetect');
    const multiEndDb = await measureMeanDb(multiOut, 'atrim=2.8:2.95,asetpts=PTS-STARTPTS,volumedetect');
    t.diagnostic(`C2 assemble BGM mid=${multiMidDb}dB end=${multiEndDb}dB`);
    assert.ok(multiEndDb < multiMidDb - 12, `assemble 结尾 BGM 淡出应生效: end=${multiEndDb}dB mid=${multiMidDb}dB`);
  } finally {
    ff.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 F5 unit: 不支持 amix normalize 时生成兼容混音图', () => {
  const compat = buildMix({
    voiceIdx: 0,
    bgmIdx: -1,
    targetDuration: 7,
    baseMono: true,
    hasAmixNormalize: false,
    sfx: [{ idx: 1, atSec: 0.5, gain: 1 }, { idx: 2, atSec: 2, gain: 0.5 }],
  });
  assert.equal(compat.label, '[aout]');
  assert.ok(!compat.graph.includes('normalize='), '兼容路径不应使用 normalize 选项');
  assert.ok(compat.graph.includes('[abase]pan=stereo|c0=c0|c1=c0[abase_st]'));
  assert.ok(compat.graph.includes('[abase_st]volume=2[cb0]'));
  assert.ok(compat.graph.includes('[sx0]apad,volume=2[cs0]'));
  assert.ok(compat.graph.includes('[cb0][cs0]amix=inputs=2:duration=first:dropout_transition=2[cmix0]'));
  assert.ok(compat.graph.includes('[cmix0]volume=2[cb1]'));
  assert.ok(compat.graph.includes('[sx1]apad,volume=2[cs1]'));
  assert.ok(compat.graph.includes('[cb1][cs1]amix=inputs=2:duration=first:dropout_transition=2,alimiter=limit=0.95:level=0[aout]'));
  assert.equal((compat.graph.match(/alimiter=limit=0\.95:level=0/g) || []).length, 1);
  assert.ok(!compat.graph.includes('whole_len'), '兼容路径应使用无界 apad，不按 targetDuration 截断音效轨');

  // 无 targetDuration 时同样用无界 apad 保持音效轨全程活跃（amix duration=first 以基础轨结束）
  const noDur = buildMix({
    voiceIdx: 0,
    bgmIdx: -1,
    hasAmixNormalize: false,
    sfx: [{ idx: 1, atSec: 0.5, gain: 1 }],
  });
  assert.ok(!noDur.graph.includes('normalize='));
  assert.ok(noDur.graph.includes('[sx0]apad,volume=2[cs0]'));
  assert.ok(noDur.graph.includes('amix=inputs=2:duration=first:dropout_transition=2,alimiter=limit=0.95:level=0[aout]'));
});

test('pr16 F4 unit: buildBgmFadeFilter 对不足 1 秒的成片使用真实时长（下限 0.05 秒）', () => {
  assert.equal(
    buildBgmFadeFilter({ durationSec: 0.5, fadeInSec: 0.2, fadeOutSec: 0.4 }),
    'afade=t=in:st=0:d=0.17,afade=t=out:st=0.30:d=0.20',
  );
  assert.equal(
    buildBgmFadeFilter({ durationSec: 0.05, fadeInSec: 0, fadeOutSec: 0.02 }),
    'afade=t=out:st=0.03:d=0.02',
  );
});

test('pr16 F1 E2E: mux 的 tpad 按处理后人声时长判断与补帧，结尾口播不被截断', async (t) => {
  const ff = createFfmpeg();
  const avail = await ff.checkAvailable();
  if (!avail.available) {
    t.skip('ffmpeg 不可用，跳过 F1 补帧测试');
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-f1-'));
  try {
    const makeVideo = async (name, seconds) => {
      const out = join(dir, name);
      await runFfmpeg([
        '-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
        '-i', `color=c=0x1e293b:s=320x480:r=30:d=${seconds}`, '-c:v', 'libx264', '-preset', 'ultrafast',
        '-pix_fmt', 'yuv420p', out,
      ]);
      return out;
    };
    const makeTone = async (name, seconds) => {
      const out = join(dir, name);
      await runFfmpeg([
        '-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
        '-i', `sine=frequency=440:sample_rate=44100:duration=${seconds}`, '-ac', '1', '-c:a', 'pcm_s16le', out,
      ]);
      return out;
    };
    const [v4, v5, v3, v10, voice6, voice65, voice22, voice18] = await Promise.all([
      makeVideo('v4.mp4', 4),
      makeVideo('v5.mp4', 5),
      makeVideo('v3.mp4', 3),
      makeVideo('v10.mp4', 10),
      makeTone('voice6.wav', 6),
      makeTone('voice65.wav', 6.5),
      makeTone('voice22.wav', 22),
      makeTone('voice18.wav', 18),
    ]);

    const cases = [
      { name: 'speed0.8', video: v4, voice: voice6, speed: 0.8, expect: 6 / 0.8 },
      { name: 'speed0.85', video: v5, voice: voice65, speed: 0.85, expect: 6.5 / 0.85 },
      { name: 'raw22-speed1.4', video: v3, voice: voice22, speed: 1.4, expect: 22 / 1.4 },
    ];
    for (const c of cases) {
      const outPath = join(dir, `f1_${c.name}.mp4`);
      await ff.muxVideoWithAudio({
        videoPath: c.video,
        voicePath: c.voice,
        outputPath: outPath,
        voiceSpeed: c.speed,
        normalizeLoudness: false,
      });
      const info = await ff.probe(outPath);
      t.diagnostic(`F1 ${c.name} duration=${info.duration}s expect=${c.expect.toFixed(3)}s`);
      assert.ok(
        Math.abs(info.duration - c.expect) < 0.2,
        `${c.name} 输出时长应接近处理后人声时长 ${c.expect.toFixed(2)}s: ${info.duration}`,
      );
      // 结尾口播（持续 440Hz 人声）不应被 -shortest 截断
      const endStart = Math.max(0, c.expect - 0.4).toFixed(2);
      const endStop = Math.max(0, c.expect - 0.1).toFixed(2);
      const endDb = await measureMeanDb(outPath, `atrim=${endStart}:${endStop},asetpts=PTS-STARTPTS,volumedetect`);
      assert.ok(endDb > -40, `${c.name} 结尾口播不应被截断: ${endDb}dB`);
    }

    // 20 秒上限是对补帧目标的截断：raw 18s + speed 0.8 => 处理后 22.5s，padTarget=min(22.5,20)=20
    // video3 => extra=ceil(20-3+0.4)=18 => 时间轴 21s；video10 => extra=ceil(20-10+0.4)=11 => 时间轴 21s
    // 修复前 voiceProcessedDur>20 会整段跳过补帧，退化为原始视频时长（3s / 10s）
    for (const capCase of [
      { name: 'cap_v3', video: v3, rawVideo: 3 },
      { name: 'cap_v10', video: v10, rawVideo: 10 },
    ]) {
      const capOut = join(dir, `f1_${capCase.name}.mp4`);
      await ff.muxVideoWithAudio({
        videoPath: capCase.video,
        voicePath: voice18,
        outputPath: capOut,
        voiceSpeed: 0.8,
        normalizeLoudness: false,
      });
      const capInfo = await ff.probe(capOut);
      t.diagnostic(`F1 ${capCase.name} duration=${capInfo.duration}s (raw video=${capCase.rawVideo}s)`);
      assert.ok(
        capInfo.duration >= 19.5 && capInfo.duration <= 21.8,
        `${capCase.name} 超过 20s 时补帧目标应截断到 20s（输出约 21s），而不是退化为视频 ${capCase.rawVideo}s: ${capInfo.duration}`,
      );
      // 尾部 19.5–20.5s 应仍有口播能量，voice 区间内不被 -shortest 截断成视频原长
      const capTailDb = await measureMeanDb(capOut, 'atrim=19.5:20.5,asetpts=PTS-STARTPTS,volumedetect');
      t.diagnostic(`F1 ${capCase.name} tail(19.5-20.5s)=${capTailDb}dB`);
      assert.ok(capTailDb > -40, `${capCase.name} 尾部 19.5–20.5s 应有口播能量: ${capTailDb}dB`);
    }
  } finally {
    ff.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 F2 E2E: mux 的 BGM 淡出锚定实际视频时间轴时长（voiceSpeed 0.85 与仅 BGM targetDuration>视频）', async (t) => {
  const ff = createFfmpeg();
  const avail = await ff.checkAvailable();
  if (!avail.available) {
    t.skip('ffmpeg 不可用，跳过 F2 淡出测试');
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-f2-'));
  try {
    const video5 = join(dir, 'video5.mp4');
    const video3 = join(dir, 'video3.mp4');
    const silentVoice = join(dir, 'voice_silent.wav');
    const bgmPath = join(dir, 'bgm.wav');
    await Promise.all([
      runFfmpeg([
        '-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
        '-i', 'color=c=0x1e293b:s=320x480:r=30:d=5', '-c:v', 'libx264', '-preset', 'ultrafast',
        '-pix_fmt', 'yuv420p', video5,
      ]),
      runFfmpeg([
        '-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
        '-i', 'color=c=0x1e293b:s=320x480:r=30:d=3', '-c:v', 'libx264', '-preset', 'ultrafast',
        '-pix_fmt', 'yuv420p', video3,
      ]),
      runFfmpeg([
        '-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
        '-i', 'anullsrc=r=44100:cl=mono', '-t', '6.5', '-c:a', 'pcm_s16le', silentVoice,
      ]),
      runFfmpeg([
        '-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
        '-i', 'sine=frequency=220:sample_rate=44100:duration=8', '-ac', '2', '-c:a', 'pcm_s16le', bgmPath,
      ]),
    ]);

    // 1) voiceSpeed 0.85 且配音长于视频：处理后 7.647s，淡出应锚定 7.647s 而非 raw+0.3=6.8s
    const outVoice = join(dir, 'f2_voice085.mp4');
    await ff.muxVideoWithAudio({
      videoPath: video5,
      voicePath: silentVoice,
      bgmPath,
      outputPath: outVoice,
      voiceSpeed: 0.85,
      bgmDucking: false,
      normalizeLoudness: false,
      bgmFadeInSec: 0.8,
      bgmFadeOutSec: 1.2,
    });
    const outInfo = await ff.probe(outVoice);
    const processed = 6.5 / 0.85;
    t.diagnostic(`F2 voice085 duration=${outInfo.duration}s processed=${processed.toFixed(3)}s`);
    assert.ok(Math.abs(outInfo.duration - processed) < 0.2, `输出时长应接近处理后人声 ${processed.toFixed(2)}s: ${outInfo.duration}`);
    const midDb = await measureMeanDb(outVoice, 'atrim=2.0:2.5,asetpts=PTS-STARTPTS,volumedetect');
    const tailWindowDb = await measureMeanDb(outVoice, 'atrim=7.0:7.3,asetpts=PTS-STARTPTS,volumedetect');
    const endDb = await measureMeanDb(outVoice, 'atrim=7.5:7.6,asetpts=PTS-STARTPTS,volumedetect');
    t.diagnostic(`F2 voice085 BGM mid=${midDb}dB tail=${tailWindowDb}dB end=${endDb}dB`);
    assert.ok(tailWindowDb > -70, `淡出结束前 BGM 不应提前归零（旧实现 6.8s 后静音）: ${tailWindowDb}dB`);
    assert.ok(endDb < midDb - 12, `结尾 BGM 淡出应生效: end=${endDb}dB mid=${midDb}dB`);

    // 2) 仅 BGM 且 targetDuration 大于视频：淡出锚点应为实际视频 3s，而非请求的 10s
    const outBgm = join(dir, 'f2_bgm_target.mp4');
    await ff.muxVideoWithAudio({
      videoPath: video3,
      bgmPath,
      targetDuration: 10,
      outputPath: outBgm,
      normalizeLoudness: false,
      bgmFadeInSec: 0.2,
      bgmFadeOutSec: 1.2,
    });
    const bgmInfo = await ff.probe(outBgm);
    t.diagnostic(`F2 bgm-only duration=${bgmInfo.duration}s`);
    assert.ok(bgmInfo.duration >= 2.8 && bgmInfo.duration <= 3.2, `仅 BGM 输出应为视频时长 3s: ${bgmInfo.duration}`);
    const bgmMidDb = await measureMeanDb(outBgm, 'atrim=0.8:1.2,asetpts=PTS-STARTPTS,volumedetect');
    const bgmEndDb = await measureMeanDb(outBgm, 'atrim=2.8:2.98,asetpts=PTS-STARTPTS,volumedetect');
    t.diagnostic(`F2 bgm-only mid=${bgmMidDb}dB end=${bgmEndDb}dB`);
    assert.ok(bgmEndDb < bgmMidDb - 12, `targetDuration 大于视频时结尾 BGM 淡出仍应生效: end=${bgmEndDb}dB mid=${bgmMidDb}dB`);
  } finally {
    ff.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 F3 E2E: 单声道/立体声人声与仅 BGM 开启音效后的声道数与逐声道电平一致', async (t) => {
  const ff = createFfmpeg();
  const avail = await ff.checkAvailable();
  if (!avail.available) {
    t.skip('ffmpeg 不可用，跳过 F3 声道电平测试');
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-f3-'));
  try {
    const videoPath = join(dir, 'video_4s.mp4');
    const monoVoice = join(dir, 'voice_mono.wav');
    const stereoVoice = join(dir, 'voice_stereo.wav');
    const monoBgm = join(dir, 'bgm_mono.wav');
    const stereoBgm = join(dir, 'bgm_stereo.wav');
    const sfxPath = await writeSfxWavFile('ding', dir);
    assert.ok(sfxPath);
    await Promise.all([
      runFfmpeg([
        '-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
        '-i', 'color=c=0x1e293b:s=320x480:r=30:d=4', '-c:v', 'libx264', '-preset', 'ultrafast',
        '-pix_fmt', 'yuv420p', videoPath,
      ]),
      runFfmpeg([
        '-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
        '-i', 'sine=frequency=440:sample_rate=44100:duration=4', '-ac', '1', '-c:a', 'pcm_s16le', monoVoice,
      ]),
      runFfmpeg([
        '-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
        '-i', 'sine=frequency=440:sample_rate=44100:duration=4', '-ac', '2', '-c:a', 'pcm_s16le', stereoVoice,
      ]),
      runFfmpeg([
        '-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
        '-i', 'sine=frequency=220:sample_rate=44100:duration=4', '-ac', '1', '-c:a', 'pcm_s16le', monoBgm,
      ]),
      runFfmpeg([
        '-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
        '-i', 'sine=frequency=220:sample_rate=44100:duration=4', '-ac', '2', '-c:a', 'pcm_s16le', stereoBgm,
      ]),
    ]);

    const cases = [
      { name: 'mono-voice', opts: { voicePath: monoVoice }, offChannels: 1, onChannels: 2, window: [0.5, 2.5] },
      { name: 'stereo-voice', opts: { voicePath: stereoVoice }, offChannels: 2, onChannels: 2, window: [0.5, 2.5] },
      {
        name: 'mono-bgm',
        opts: { bgmPath: monoBgm, bgmFadeInSec: 0.2, bgmFadeOutSec: 0.4 },
        offChannels: 1,
        onChannels: 2,
        window: [0.8, 2.5],
      },
      {
        name: 'mono-voice-stereo-bgm',
        opts: { voicePath: monoVoice, bgmPath: stereoBgm },
        offChannels: 1,
        onChannels: 2,
        window: [0.5, 2.5],
      },
    ];
    const sfxEvent = [{ path: sfxPath, atSec: 3.0, gain: 0.6 }];
    const measureChannel = async (filePath, ch, [start, end]) => {
      const stderr = await runFfmpeg([
        '-hide_banner', '-i', filePath, '-af',
        `pan=mono|c0=c${ch},atrim=${start}:${end},asetpts=PTS-STARTPTS,volumedetect`,
        '-f', 'null', '-',
      ]);
      const match = stderr.match(/mean_volume:\s*(-?(?:inf|[\d.]+))\s*dB/);
      assert.ok(match, `未找到 volumedetect 输出: ${stderr.slice(-200)}`);
      return match[1].includes('inf') ? -Infinity : Number(match[1]);
    };

    for (const c of cases) {
      const offPath = join(dir, `f3_${c.name}_off.mp4`);
      const onPath = join(dir, `f3_${c.name}_on.mp4`);
      const baseOpts = { videoPath, normalizeLoudness: false, bgmDucking: false, ...c.opts };
      await ff.muxVideoWithAudio({ ...baseOpts, outputPath: offPath });
      await ff.muxVideoWithAudio({ ...baseOpts, outputPath: onPath, sfx: sfxEvent });
      const offInfo = await ff.probe(offPath);
      const onInfo = await ff.probe(onPath);
      assert.equal(offInfo.audioChannels, c.offChannels, `${c.name} 关闭音效声道数`);
      assert.equal(onInfo.audioChannels, c.onChannels, `${c.name} 开启音效声道数`);
      const offL = await measureChannel(offPath, 0, c.window);
      const offR = c.offChannels === 2 ? await measureChannel(offPath, 1, c.window) : offL;
      const onL = await measureChannel(onPath, 0, c.window);
      const onR = await measureChannel(onPath, 1, c.window);
      t.diagnostic(`F3 ${c.name}: off=(${offL}dB,${offR}dB) on=(${onL}dB,${onR}dB) channels ${offInfo.audioChannels}->${onInfo.audioChannels}`);
      assert.ok(Math.abs(onL - offL) < 0.3, `${c.name} 左声道电平应一致: on=${onL}dB off=${offL}dB`);
      assert.ok(Math.abs(onR - offR) < 0.3, `${c.name} 右声道电平应一致: on=${onR}dB off=${offR}dB`);
    }
  } finally {
    ff.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 F4 E2E: 0.5 秒 trim 成片结尾 BGM 淡出电平下降', async (t) => {
  const ff = createFfmpeg();
  const avail = await ff.checkAvailable();
  if (!avail.available) {
    t.skip('ffmpeg 不可用，跳过 F4 短成片淡出测试');
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-f4-'));
  try {
    const clip = join(dir, 'clip_3s.mp4');
    const voice = join(dir, 'voice_10s.wav');
    const bgm = join(dir, 'bgm_8s.wav');
    await Promise.all([
      runFfmpeg([
        '-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
        '-i', 'color=c=0x1e293b:s=320x480:r=30:d=3', '-c:v', 'libx264', '-preset', 'ultrafast',
        '-pix_fmt', 'yuv420p', clip,
      ]),
      runFfmpeg([
        '-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
        '-i', 'anullsrc=r=44100:cl=mono', '-t', '10', '-c:a', 'pcm_s16le', voice,
      ]),
      runFfmpeg([
        '-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
        '-i', 'sine=frequency=220:sample_rate=44100:duration=8', '-ac', '2', '-c:a', 'pcm_s16le', bgm,
      ]),
    ]);
    const outPath = join(dir, 'trimmed_05s.mp4');
    await ff.assembleMultiShotVideo({
      clipPaths: [clip],
      voicePath: voice,
      bgmPath: bgm,
      outputPath: outPath,
      ratio: '9:16',
      shotDurations: [3],
      shotTrims: [{ start: 0, end: 0.5 }],
      transition: 'none',
      bgmDucking: false,
      normalizeLoudness: false,
      bgmFadeInSec: 0.2,
      bgmFadeOutSec: 0.4,
    });
    const info = await ff.probe(outPath);
    t.diagnostic(`F4 输出时长=${info.duration}s`);
    assert.ok(info.duration >= 0.4 && info.duration <= 0.65, `trim 后成片时长应约 0.5s: ${info.duration}`);
    const midDb = await measureMeanDb(outPath, 'atrim=0.18:0.28,asetpts=PTS-STARTPTS,volumedetect');
    const endDb = await measureMeanDb(outPath, 'atrim=0.42:0.49,asetpts=PTS-STARTPTS,volumedetect');
    t.diagnostic(`F4 BGM mid=${midDb}dB end=${endDb}dB`);
    assert.ok(endDb < midDb - 6, `0.5 秒成片结尾 BGM 淡出应生效: end=${endDb}dB mid=${midDb}dB`);
  } finally {
    ff.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 F5 E2E: 真实 ffmpeg 兼容混音图响度与 normalize=0 路径一致', async (t) => {
  const ff = createFfmpeg();
  const avail = await ff.checkAvailable();
  if (!avail.available) {
    t.skip('ffmpeg 不可用，跳过 F5 兼容混音测试');
    return;
  }
  const caps = await ff.checkCapabilities();
  assert.equal(caps.amixNormalize, true, '本机 ffmpeg 应探测到 amix normalize 能力');
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-f5-'));
  try {
    const voicePath = join(dir, 'voice.wav');
    const sfxClipPath = join(dir, 'sfx_tone.wav');
    await Promise.all([
      runFfmpeg([
        '-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
        '-i', 'sine=frequency=440:sample_rate=44100:duration=7', '-ac', '2', '-c:a', 'pcm_s16le', voicePath,
      ]),
      runFfmpeg([
        '-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
        '-i', 'sine=frequency=1000:sample_rate=44100:duration=0.15', '-c:a', 'pcm_s16le', sfxClipPath,
      ]),
    ]);
    const render = async (name, { events, hasAmixNormalize, targetDuration = 7 }) => {
      const filterParts = [];
      const label = appendAudioMixFilters(filterParts, {
        voiceIdx: 0,
        bgmIdx: -1,
        normalizeLoudness: false,
        targetDuration,
        hasAmixNormalize,
        sfx: events.map((ev, i) => ({ idx: i + 1, atSec: ev.atSec, gain: ev.gain ?? 0.6 })),
      });
      assert.equal(label, '[aout]');
      const outPath = join(dir, name);
      const args = ['-y', '-hide_banner', '-loglevel', 'error', '-i', voicePath];
      for (let i = 0; i < events.length; i += 1) args.push('-i', sfxClipPath);
      args.push('-filter_complex', filterParts.join(';'), '-map', '[aout]', '-c:a', 'pcm_s16le', outPath);
      await runFfmpeg(args);
      return outPath;
    };
    const events = [{ atSec: 1.0 }, { atSec: 3.0 }];
    const noSfxPath = await render('f5_no_sfx.wav', { events: [], hasAmixNormalize: true });
    const normalizePath = await render('f5_normalize.wav', { events, hasAmixNormalize: true });
    const compatPath = await render('f5_compat.wav', { events, hasAmixNormalize: false });

    const baseAf = 'lowpass=f=700,atrim=5.5:6.5,asetpts=PTS-STARTPTS,volumedetect';
    const refDb = await measureMeanDb(noSfxPath, baseAf);
    const normBaseDb = await measureMeanDb(normalizePath, baseAf);
    const compatBaseDb = await measureMeanDb(compatPath, baseAf);
    t.diagnostic(`F5 base no-sfx=${refDb}dB normalize=${normBaseDb}dB compat=${compatBaseDb}dB`);
    assert.ok(Math.abs(compatBaseDb - refDb) < 0.3, `兼容路径基础轨电平应与无音效一致: compat=${compatBaseDb}dB ref=${refDb}dB`);
    assert.ok(Math.abs(compatBaseDb - normBaseDb) < 0.3, `兼容路径基础轨电平应与 normalize=0 一致: compat=${compatBaseDb}dB norm=${normBaseDb}dB`);

    const sfxAf = 'highpass=f=850,highpass=f=850,atrim=3.02:3.13,asetpts=PTS-STARTPTS,volumedetect';
    const normSfxDb = await measureMeanDb(normalizePath, sfxAf);
    const compatSfxDb = await measureMeanDb(compatPath, sfxAf);
    t.diagnostic(`F5 音效@3s normalize=${normSfxDb}dB compat=${compatSfxDb}dB`);
    assert.ok(Math.abs(compatSfxDb - normSfxDb) < 0.3, `兼容路径音效电平应与 normalize=0 一致: compat=${compatSfxDb}dB norm=${normSfxDb}dB`);

    const firstAf = 'highpass=f=850,highpass=f=850,atrim=1.02:1.13,asetpts=PTS-STARTPTS,volumedetect';
    const normFirstDb = await measureMeanDb(normalizePath, firstAf);
    const compatFirstDb = await measureMeanDb(compatPath, firstAf);
    assert.ok(Math.abs(compatFirstDb - normFirstDb) < 0.3, `兼容路径多事件首个音效电平应与 normalize=0 一致: compat=${compatFirstDb}dB norm=${normFirstDb}dB`);

    const compatInfo = await ff.probe(compatPath);
    assert.ok(Math.abs(compatInfo.duration - 7) < 0.1, `兼容路径输出时长应保持 7s: ${compatInfo.duration}`);

    // F7 回归：基础轨（人声 7s）长于 targetDuration（6s）时，兼容图应使用无界 apad 让音效轨持续到基础轨 EOF，
    // 尾部基础轨不会被 amix dropout 重归一化放大（旧实现此处约 +6dB）
    const compatShortTargetPath = await render('f5_compat_short_target.wav', {
      events,
      hasAmixNormalize: false,
      targetDuration: 6,
    });
    const compatShortTargetInfo = await ff.probe(compatShortTargetPath);
    t.diagnostic(`F5 F7 compat(target=6) duration=${compatShortTargetInfo.duration}s`);
    assert.ok(
      Math.abs(compatShortTargetInfo.duration - 7) < 0.1,
      `targetDuration 短于基础轨时兼容路径输出时长仍应约 7s: ${compatShortTargetInfo.duration}`,
    );
    const tailRefDb = await measureMeanDb(noSfxPath, 'lowpass=f=700,atrim=6.2:6.8,asetpts=PTS-STARTPTS,volumedetect');
    const tailCompatDb = await measureMeanDb(compatShortTargetPath, 'lowpass=f=700,atrim=6.2:6.8,asetpts=PTS-STARTPTS,volumedetect');
    t.diagnostic(`F5 F7 base tail(6.2-6.8s) no-sfx=${tailRefDb}dB compat(target=6)=${tailCompatDb}dB`);
    assert.ok(
      Math.abs(tailCompatDb - tailRefDb) < 0.3,
      `targetDuration 短于基础轨时尾部基础轨不应被 dropout 重归一化放大: compat=${tailCompatDb}dB ref=${tailRefDb}dB`,
    );
    const midRefDb = await measureMeanDb(noSfxPath, 'lowpass=f=700,atrim=5.0:5.8,asetpts=PTS-STARTPTS,volumedetect');
    const midCompatShortDb = await measureMeanDb(compatShortTargetPath, 'lowpass=f=700,atrim=5.0:5.8,asetpts=PTS-STARTPTS,volumedetect');
    t.diagnostic(`F5 F7 base mid(5.0-5.8s) no-sfx=${midRefDb}dB compat(target=6)=${midCompatShortDb}dB`);
    assert.ok(
      Math.abs(midCompatShortDb - midRefDb) < 0.3,
      `基础轨中段（5.0–5.8s）电平应保持不变: compat=${midCompatShortDb}dB ref=${midRefDb}dB`,
    );
    const shortTargetSfxDb = await measureMeanDb(compatShortTargetPath, sfxAf);
    t.diagnostic(`F5 F7 音效@3s compat(target=6)=${shortTargetSfxDb}dB normalize=${normSfxDb}dB`);
    assert.ok(
      Math.abs(shortTargetSfxDb - normSfxDb) < 0.3,
      `targetDuration 短于基础轨时音效电平仍应与 normalize=0 一致: compat=${shortTargetSfxDb}dB norm=${normSfxDb}dB`,
    );
  } finally {
    ff.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
