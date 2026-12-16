import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { decodeHostConnectorValue } from '../miniapp/node/host-connector-value.mjs';
import { createProviderUploader, createUploadSignal } from '../miniapp/node/provider-upload.mjs';
import { parseQcStderr, runVideoQc } from '../miniapp/node/qc.mjs';

/* ------------------------------------------------------------------ */
/* P3-3 host-connector-value.mjs                                       */
/* ------------------------------------------------------------------ */

test('P3-3 host-connector-value: 信封拆包、多层 JSON 上限与畸形/非信封透传', () => {
  // 非信封原样返回
  assert.equal(decodeHostConnectorValue(null), null);
  assert.equal(decodeHostConnectorValue('plain'), 'plain');
  assert.deepEqual(decodeHostConnectorValue([]), []);
  assert.deepEqual(decodeHostConnectorValue([{ type: 'text', text: '{"a":1}' }, { type: 'text', text: 'x' }]).length, 2);
  assert.deepEqual(decodeHostConnectorValue([{ type: 'text', text: '{"a":1}', extra: true }]), [{ type: 'text', text: '{"a":1}', extra: true }]);
  assert.deepEqual(decodeHostConnectorValue([{ type: 'image', text: '{"a":1}' }]), [{ type: 'image', text: '{"a":1}' }]);
  assert.deepEqual(decodeHostConnectorValue([{ type: 'text', text: 123 }]), [{ type: 'text', text: 123 }]);
  assert.deepEqual(decodeHostConnectorValue([null]), [null]);

  // 单层信封解包
  assert.deepEqual(decodeHostConnectorValue([{ type: 'text', text: '{"ok":true}' }]), { ok: true });
  assert.deepEqual(decodeHostConnectorValue([{ type: 'text', text: '[1,2]' }]), [1, 2]);
  assert.equal(decodeHostConnectorValue([{ type: 'text', text: '  plain text' }]), '  plain text');

  // 多层 JSON 字符串：4 层允许
  const obj = { nested: true };
  let fourLayers = obj;
  for (let i = 0; i < 4; i += 1) fourLayers = JSON.stringify(fourLayers);
  assert.deepEqual(decodeHostConnectorValue([{ type: 'text', text: fourLayers }]), obj);

  // 第 5 层抛嵌套超限
  const fiveLayers = JSON.stringify(fourLayers);
  assert.throws(
    () => decodeHostConnectorValue([{ type: 'text', text: fiveLayers }]),
    { code: 'HOST_CONNECTOR_VALUE_NESTING_EXCEEDED' },
  );

  // 畸形 JSON 抛 MALFORMED_JSON
  assert.throws(
    () => decodeHostConnectorValue([{ type: 'text', text: '{broken' }]),
    { code: 'HOST_CONNECTOR_VALUE_MALFORMED_JSON' },
  );
  assert.throws(
    () => decodeHostConnectorValue([{ type: 'text', text: '"unterminated' }]),
    { code: 'HOST_CONNECTOR_VALUE_MALFORMED_JSON' },
  );
});

/* ------------------------------------------------------------------ */
/* P3-3 qc.mjs                                                         */
/* ------------------------------------------------------------------ */

test('P3-3 qc: 无文件/探针失败/合规风险/默认 ffmpeg 检测进程与 spawn 失败降级', async () => {
  // parseQcStderr 正常解析 + 非法数字忽略
  const parsed = parseQcStderr('silence_duration: 2.345\nsilence_duration: x\nsilence_duration: 0.5\nblack_duration: 1.234\nblack_duration: bad');
  assert.equal(parsed.maxSilenceSec, 2.35);
  assert.equal(parsed.silenceCount, 2);
  assert.equal(parsed.maxBlackSec, 1.23);
  assert.equal(parsed.blackCount, 1);

  // 空 videoPath / 无 ffmpeg：invalid_duration + missing_audio + 时长过短提示路径
  const noFfmpeg = await runVideoQc({ videoPath: '', project: { duration: 5 } });
  assert.equal(noFfmpeg.status, 'warn');
  assert.ok(noFfmpeg.issues.some((i) => i.code === 'invalid_duration'));
  assert.ok(noFfmpeg.issues.some((i) => i.code === 'missing_audio'));
  assert.equal(noFfmpeg.metrics.duration, 0);
  assert.equal(noFfmpeg.metrics.maxSilenceSec, 0);

  // probe 抛错时降级为 0 时长
  const probeFail = await runVideoQc({
    videoPath: '/no/such/file.mp4',
    ffmpeg: { probe: async () => { throw new Error('probe failed'); } },
  });
  assert.ok(probeFail.issues.some((i) => i.code === 'invalid_duration'));

  // 时长过短 + 显著短于目标时长 + compliance 风险
  const shortRes = await runVideoQc({
    videoPath: '/no/such/file.mp4',
    project: { duration: 8, compliance: { passed: false, hits: [{ word: 'a' }, { word: 'b' }] } },
    ffmpeg: {
      probe: async () => ({ duration: 1.2, width: 720, height: 1280, hasAudio: false, bytes: 10 }),
      checkAvailable: async () => ({ available: false }),
    },
  });
  const codes = shortRes.issues.map((i) => i.code);
  assert.ok(codes.includes('video_too_short'));
  assert.ok(codes.includes('duration_shorter_than_expected'));
  assert.ok(codes.includes('missing_audio'));
  assert.ok(codes.includes('compliance_risk'));
  assert.ok(shortRes.score < 100);

  // 未注入 detectQualityMetrics 时走内置 runFfmpegDetect spawn 路径（文件为占位，ffmpeg 失败也会走 close 分支）
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr18-qc-'));
  try {
    const dummy = join(dir, 'dummy.mp4');
    await writeFile(dummy, Buffer.alloc(64, 0x41));
    const spawned = await runVideoQc({
      videoPath: dummy,
      project: { duration: 6, compliance: { passed: false, hits: [] } },
      ffmpeg: {
        probe: async () => ({ duration: 6, width: 720, height: 1280, hasAudio: true, bytes: 64 }),
        checkAvailable: async () => ({ available: true }),
      },
    });
    assert.ok(spawned.issues.some((i) => i.code === 'compliance_risk'));
    assert.equal(spawned.metrics.hasAudio, true);
    assert.ok(spawned.summary.includes('质检发现'));

    // 无音轨时走 -an 分支且 checkAvailable 抛错降级为不可用
    const noAudio = await runVideoQc({
      videoPath: dummy,
      ffmpeg: {
        probe: async () => ({ duration: 6, width: 720, height: 1280, hasAudio: false, bytes: 64 }),
        checkAvailable: async () => { throw new Error('ffmpeg unavailable'); },
      },
    });
    assert.ok(noAudio.issues.some((i) => i.code === 'missing_audio'));
    // 无音轨 + checkAvailable 可用：覆盖 runFfmpegDetect 的 -an 分支
    const noAudioDetect = await runVideoQc({
      videoPath: dummy,
      ffmpeg: {
        probe: async () => ({ duration: 6, width: 720, height: 1280, hasAudio: false, bytes: 64 }),
        checkAvailable: async () => ({ available: true }),
      },
    });
    assert.ok(noAudioDetect.issues.some((i) => i.code === 'missing_audio'));
    // 注入 detectQualityMetrics：命中长静音与黑屏提醒分支
    const detections = await runVideoQc({
      videoPath: dummy,
      project: null,
      ffmpeg: {
        probe: async () => ({ duration: 6, width: 720, height: 1280, hasAudio: true, bytes: 64 }),
        checkAvailable: async () => ({ available: true }),
        detectQualityMetrics: async () => ({ ok: true, stderr: 'silence_duration: 3.25\nblack_duration: 1.4' }),
      },
    });
    assert.ok(detections.issues.some((i) => i.code === 'long_silence'));
    assert.ok(detections.issues.some((i) => i.code === 'black_screen'));
    assert.equal(detections.metrics.maxSilenceSec, 3.25);
    assert.equal(detections.metrics.maxBlackSec, 1.4);

    // spawn 触发 error（找不到可执行文件）时 resolve {ok:false,stderr:''} 而不是 reject
    const origPath = process.env.PATH;
    const origPathAlt = process.env.Path;
    try {
      process.env.PATH = join(dir, 'empty-path');
      if (origPathAlt !== undefined) process.env.Path = join(dir, 'empty-path');
      const noSpawn = await runVideoQc({
        videoPath: dummy,
        ffmpeg: {
          probe: async () => ({ duration: 6, width: 720, height: 1280, hasAudio: true, bytes: 64 }),
          checkAvailable: async () => ({ available: true }),
        },
      });
      assert.equal(noSpawn.status, 'pass');
    } finally {
      if (origPath !== undefined) process.env.PATH = origPath;
      else delete process.env.PATH;
      if (origPathAlt !== undefined) process.env.Path = origPathAlt;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* P3-3 provider-upload.mjs                                            */
/* ------------------------------------------------------------------ */

function startFormServer({ status = 200, hang = false } = {}) {
  const seen = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      if (hang) return;
      res.writeHead(status, { 'content-type': 'text/plain' });
      res.end(status === 200 ? 'ok' : 'err');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        seen,
        async close() {
          server.closeAllConnections?.();
          await new Promise((r) => server.close(r));
        },
      });
    });
  });
}

test('P3-3 provider-upload: createUploadSignal 的 any 分支、旧版回退、父信号中止与超时', async () => {
  // 无父信号：仅超时信号
  {
    const { signal, cleanup } = createUploadSignal(null, 15);
    assert.equal(signal.aborted, false);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(signal.aborted, true);
    cleanup();
  }

  // Node 20+：AbortSignal.any 分支
  {
    const parent = new AbortController();
    const { signal, cleanup } = createUploadSignal(parent.signal, 10_000);
    assert.equal(signal.aborted, false);
    parent.abort(new Error('parent-abort'));
    assert.equal(signal.aborted, true);
    cleanup();
  }

  // 模拟无 AbortSignal.any（Node 18 回退实现）
  const anyDesc = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
  let overridden = false;
  try {
    Object.defineProperty(AbortSignal, 'any', { configurable: true, value: undefined });
    overridden = true;
  } catch {}

  if (overridden) {
    try {
      // 父信号未中止 -> 监听 abort
      const parent = new AbortController();
      const first = createUploadSignal(parent.signal, 10_000);
      assert.equal(first.signal.aborted, false);
      parent.abort(new Error('custom-reason'));
      assert.equal(first.signal.aborted, true);
      assert.equal(first.signal.reason?.message, 'custom-reason');
      first.cleanup();

      // 父信号已中止 -> 立即同步中止
      const already = new AbortController();
      already.abort(new Error('already'));
      const second = createUploadSignal(already.signal, 10_000);
      assert.equal(second.signal.aborted, true);
      assert.equal(second.signal.reason?.message, 'already');
      second.cleanup();

      // 父信号无 reason -> 使用 AbortError 兜底
      const bare = new AbortController();
      bare.abort();
      const third = createUploadSignal(bare.signal, 10_000);
      assert.equal(third.signal.aborted, true);
      assert.equal(third.signal.reason?.name, 'AbortError');

      // 超时分支
      const fourthParent = new AbortController();
      const fourth = createUploadSignal(fourthParent.signal, 15);
      await new Promise((r) => setTimeout(r, 45));
      assert.equal(fourth.signal.aborted, true);
      assert.equal(fourth.signal.reason?.name, 'TimeoutError');
      fourth.cleanup();
    } finally {
      if (anyDesc) Object.defineProperty(AbortSignal, 'any', anyDesc);
      else delete AbortSignal.any;
    }
  }
});

test('P3-3 provider-upload: 正常上传、信封解包与各异常分支（凭证/上限/超时/非2xx/连接失败）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr18-uploader-'));
  const filePath = join(dir, 'sample.mp4');
  await writeFile(filePath, Buffer.from('fake-video-bytes'));
  const okServer = await startFormServer({ status: 200 });
  const errServer = await startFormServer({ status: 500 });
  const hangServer = await startFormServer({ hang: true });
  try {
    const base = `http://127.0.0.1:${okServer.port}`;
    const makeSigned = (overrides = {}) => ({
      upload_host: base,
      temp_url: 'https://cdn.example.test/temp/sample.mp4',
      fields: { token: 'abc', ignored: 123 },
      file_field_name: 'upload',
      max_bytes: 1024,
      ...overrides,
    });

    // 1) 正常上传：走 suffix 匹配工具名、表单字段只保留字符串、自定义文件名
    const calls = [];
    const ctx = {
      signal: new AbortController().signal,
      connector: {
        async list() {
          return { tools: [{ name: 'matrix__upload_temp_url', toolRef: 'ref_up' }] };
        },
        async call(ref, args, opts) {
          calls.push({ ref, args, opts });
          return { value: [{ type: 'text', text: JSON.stringify(makeSigned()) }] };
        },
      },
    };
    const uploader = createProviderUploader(ctx);
    assert.equal(await uploader.available(), true);
    const uploaded = await uploader.upload(filePath);
    assert.deepEqual(uploaded, { url: 'https://cdn.example.test/temp/sample.mp4', tool: 'matrix__upload_temp_url' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].args.filename, 'sample.mp4');
    assert.equal(calls[0].args.mime_type, 'video/mp4');
    assert.equal(calls[0].opts.signal, ctx.signal);
    assert.equal(okServer.seen.length, 1);
    const bodyText = okServer.seen[0].body.toString('utf8');
    assert.ok(bodyText.includes('fake-video-bytes'));
    assert.ok(bodyText.includes('name="token"'));
    assert.ok(!bodyText.includes('name="ignored"'));

    // 2) result_json 双层编码 & 字符串 JSON & 畸形 result_json 保留外层对象
    const contexts = [
      { value: { result_json: JSON.stringify(makeSigned()) } },
      { value: JSON.stringify(makeSigned()) },
      { value: { result_json: '{bad-json', ...makeSigned() } },
    ];
    for (const result of contexts) {
      const c = { connector: { async list() { return { tools: [{ name: 'upload_temp_url', toolRef: 'r' }] }; }, async call() { return result; } } };
      assert.equal(await createProviderUploader(c).upload(filePath).then((r) => r.tool), 'upload_temp_url');
    }

    // 3) 无连接器 / 无上传工具 / list 抛错后重试恢复
    {
      const none = createProviderUploader({});
      assert.equal(await none.available(), false);
      assert.equal(await none.upload(filePath), null);
    }
    {
      let fail = true;
      const c = {
        connector: {
          async list() {
            if (fail) throw new Error('list down');
            return { tools: [{ name: 'matrix__upload_temp_url', toolRef: 'r' }] };
          },
          async call() { return { value: makeSigned() }; },
        },
      };
      const up = createProviderUploader(c);
      assert.equal(await up.available(), false);
      fail = false;
      assert.equal(await up.available(), true, 'list 失败后不应缓存失败结果');
    }
    {
      const up = createProviderUploader({ connector: { async list() { return { tools: [] }; } } });
      assert.equal(await up.upload(filePath), null);
    }

    // 4) api.call 抛错
    {
      const up = createProviderUploader({
        connector: { async list() { return { tools: [{ name: 'upload_temp_url', toolRef: 'r' }] }; }, async call() { throw new Error('connector down'); } },
      });
      await assert.rejects(() => up.upload(filePath), (err) => err.code === 'PROVIDER_UPLOAD_FAILED' && /上传素材到云端临时空间失败：connector down/.test(err.message));
      await assert.rejects(() => up.upload(filePath), /connector down/);
    }

    // 5) 凭证解析异常：非法 JSON / 空 / code!=0 有/无 message / 缺字段 / 非 https 非回环 / 超过 max_bytes
    const badValues = [
      ['not-json', /provider 没有返回可用的上传表单/],
      [{ code: 1001, message: 'denied' }, /上传凭证申请被拒绝：denied/],
      [{ code: 1002 }, /上传凭证申请被拒绝/],
      [{ upload_host: base }, /上传表单不完整/],
      [makeSigned({ upload_host: 'http://example.com/upload' }), /不是安全的 https/],
      [makeSigned({ max_bytes: 2 }), /超过云端单文件上传上限/],
    ];
    for (const [value, pattern] of badValues) {
      const c = { connector: { async list() { return { tools: [{ name: 'upload_temp_url', toolRef: 'r' }] }; }, async call() { return { value }; } } };
      await assert.rejects(() => createProviderUploader(c).upload(filePath), (err) => pattern.test(err.message));
    }

    // 6) 非 2xx 响应
    {
      const c = { connector: { async list() { return { tools: [{ name: 'upload_temp_url', toolRef: 'r' }] }; }, async call() { return { value: makeSigned({ upload_host: `http://127.0.0.1:${errServer.port}` }) }; } } };
      await assert.rejects(() => createProviderUploader(c).upload(filePath), /上传素材失败：HTTP 500/);
    }

    // 7) fetch 抛非超时错误（连接拒绝）
    {
      const c = { connector: { async list() { return { tools: [{ name: 'upload_temp_url', toolRef: 'r' }] }; }, async call() { return { value: makeSigned({ upload_host: 'http://127.0.0.1:1' }) }; } } };
      await assert.rejects(() => createProviderUploader(c).upload(filePath), (err) => err.code === 'PROVIDER_UPLOAD_FAILED' && /上传素材失败：/.test(err.message));
    }

    // 8) 上传超时（服务端挂起不响应）
    {
      const c = { connector: { async list() { return { tools: [{ name: 'upload_temp_url', toolRef: 'r' }] }; }, async call() { return { value: makeSigned({ upload_host: `http://127.0.0.1:${hangServer.port}` }) }; } } };
      await assert.rejects(
        () => createProviderUploader(c, { timeoutMs: 40 }).upload(filePath),
        (err) => err.code === 'PROVIDER_UPLOAD_FAILED' && /上传超时，请重试/.test(err.message),
      );
    }

    // 9) 未知扩展名 mimeType 回落
    const txtPath = join(dir, 'noext.bin');
    await writeFile(txtPath, Buffer.from('abc'));
    {
      const c = { connector: { async list() { return { tools: [{ name: 'upload_temp_url', toolRef: 'r' }] }; }, async call(ref, args) {
        assert.equal(args.mime_type, 'application/octet-stream');
        return { value: makeSigned() };
      } } };
      await createProviderUploader(c).upload(txtPath);
    }
  } finally {
    await okServer.close();
    await errServer.close();
    await hangServer.close();
    await rm(dir, { recursive: true, force: true });
  }
});