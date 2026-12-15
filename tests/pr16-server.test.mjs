import assert from 'node:assert/strict';
import { getDefaultResultOrder, setDefaultResultOrder } from 'node:dns';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { MCP_PATH } from '../miniapp/node/mcp.mjs';
import { createMediaStore } from '../miniapp/node/media-store.mjs';
import { isLoopbackListenHost, start } from '../miniapp/node/server.mjs';
import { createStore } from '../miniapp/node/store.mjs';

const PLUGIN_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function rawRequest(port, { hostname = '127.0.0.1', method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolveFn, rejectFn) => {
    const req = httpRequest({
      hostname,
      port,
      method,
      path,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = null;
        }
        resolveFn({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', rejectFn);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test('pr16 server guard: Origin / Host / Content-Type 校验与 M6 sellingPoints 字符串搜索', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cvs-pr16-server-'));
  const store = createStore(dataDir);
  await store.saveProject({
    id: 'proj_str_sp',
    title: '字符串卖点项目',
    sceneId: 'ugc',
    productName: '冰丝防晒衣',
    sellingPoints: '冰丝 防晒 显瘦',
    targetPlatform: 'douyin',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  const app = await start({
    pluginRoot: PLUGIN_ROOT,
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
  });
  const port = app.port;
  const base = `http://127.0.0.1:${port}`;
  const hostHeader = `127.0.0.1:${port}`;

  try {
    // 静态资源与 M6 搜索
    const studio = await fetch(`${base}/studio`);
    assert.equal(studio.status, 200);
    assert.equal(studio.headers.get('access-control-allow-origin'), null);
    assert.ok((await studio.text()).includes('带货快拍'));

    const searched = await fetch(`${base}/api/projects?q=${encodeURIComponent('冰丝')}`);
    assert.equal(searched.status, 200);
    const searchedData = await searched.json();
    assert.equal(searchedData.projects.some((p) => p.id === 'proj_str_sp'), true);

    // 1. Content-Type 校验：正文为 text/plain 的写请求返回 415
    const plain = await rawRequest(port, {
      method: 'POST',
      path: '/api/assets/import',
      headers: {
        host: hostHeader,
        'content-type': 'text/plain',
        'content-length': String(Buffer.byteLength('{}')),
      },
      body: '{}',
    });
    assert.equal(plain.status, 415);
    assert.equal(plain.json?.code, 'UNSUPPORTED_MEDIA_TYPE');

    // 缺少 Content-Type 且带请求体同样拒绝
    const noType = await rawRequest(port, {
      method: 'POST',
      path: '/api/assets/import',
      headers: {
        host: hostHeader,
        'content-length': String(Buffer.byteLength('{}')),
      },
      body: '{}',
    });
    assert.equal(noType.status, 415);

    // JSON Content-Type 正常放行
    const jsonOk = await rawRequest(port, {
      method: 'POST',
      path: '/api/schedules/tick',
      headers: {
        host: hostHeader,
        'content-type': 'application/json; charset=utf-8',
        'content-length': '2',
      },
      body: '{}',
    });
    assert.equal(jsonOk.status, 200);

    // 2. Origin 与 Host 不一致返回 403
    const badOrigin = await rawRequest(port, {
      method: 'POST',
      path: '/api/assets/import',
      headers: {
        host: hostHeader,
        origin: 'https://evil.example',
        'content-type': 'application/json',
        'content-length': '2',
      },
      body: '{}',
    });
    assert.equal(badOrigin.status, 403);
    assert.equal(badOrigin.json?.code, 'FORBIDDEN_ORIGIN');

    const nullOrigin = await rawRequest(port, {
      method: 'POST',
      path: '/api/assets/import',
      headers: {
        host: hostHeader,
        origin: 'null',
        'content-type': 'application/json',
        'content-length': '2',
      },
      body: '{}',
    });
    assert.equal(nullOrigin.status, 403);

    // 同源 Origin（host 与 Host 一致）正常放行，且不返回 ACAO 头
    const sameOrigin = await rawRequest(port, {
      method: 'POST',
      path: '/api/schedules/tick',
      headers: {
        host: hostHeader,
        origin: `http://${hostHeader}`,
        'content-type': 'application/json',
        'content-length': '2',
      },
      body: '{}',
    });
    assert.equal(sameOrigin.status, 200);
    assert.equal(sameOrigin.headers['access-control-allow-origin'], undefined);

    // 3. Host 校验（回环监听）：非白名单 Host 返回 403，含静态资源
    const badHost = await rawRequest(port, {
      method: 'POST',
      path: '/api/assets/import',
      headers: {
        host: 'evil.example',
        'content-type': 'application/json',
        'content-length': '2',
      },
      body: '{}',
    });
    assert.equal(badHost.status, 403);
    assert.equal(badHost.json?.code, 'FORBIDDEN_HOST');

    const badHostGet = await rawRequest(port, {
      method: 'GET',
      path: '/studio',
      headers: { host: 'evil.example' },
    });
    assert.equal(badHostGet.status, 403);

    const localhostHost = await rawRequest(port, {
      method: 'POST',
      path: '/api/schedules/tick',
      headers: {
        host: `localhost:${port}`,
        origin: `http://localhost:${port}`,
        'content-type': 'application/json',
        'content-length': '2',
      },
      body: '{}',
    });
    assert.equal(localhostHost.status, 200);

    const ipv6Host = await rawRequest(port, {
      method: 'POST',
      path: '/api/schedules/tick',
      headers: {
        host: `[::1]:${port}`,
        'content-type': 'application/json',
        'content-length': '2',
      },
      body: '{}',
    });
    assert.equal(ipv6Host.status, 200);

    // 4. 无请求体的写请求不拦
    const noBody = await rawRequest(port, {
      method: 'DELETE',
      path: '/api/assets/not_exists',
      headers: { host: hostHeader },
    });
    assert.equal(noBody.status, 200);

    // 空 body 的 POST（content-length: 0）也不拦
    const emptyPost = await rawRequest(port, {
      method: 'POST',
      path: '/api/projects/not_exists/qc',
      headers: { host: hostHeader, 'content-length': '0' },
    });
    assert.notEqual(emptyPost.status, 403);
    assert.notEqual(emptyPost.status, 415);

    // 5. 上传接口读取原始 body，按非 JSON Content-Type 放行
    const uploadBody = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const upload = await rawRequest(port, {
      method: 'POST',
      path: '/api/media/upload?filename=guard.png&kind=image',
      headers: {
        host: hostHeader,
        'content-type': 'application/octet-stream',
        'content-length': String(uploadBody.length),
      },
      body: uploadBody,
    });
    assert.equal(upload.status, 200);
    assert.ok(upload.json?.media?.id);

    const uploadNoType = await rawRequest(port, {
      method: 'POST',
      path: '/api/media/upload?filename=guard2.png&kind=image',
      headers: {
        host: hostHeader,
        'content-length': String(uploadBody.length),
      },
      body: uploadBody,
    });
    assert.equal(uploadNoType.status, 200);

    // 6. MCP 端点未被守卫破坏（无 Origin、Host 为 localhost/127.0.0.1、JSON Content-Type）
    const mcp = await fetch(`${base}${MCP_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(mcp.status, 200);
    const mcpData = await mcp.json();
    assert.ok(Array.isArray(mcpData.result?.tools));
  } finally {
    await app.dispose();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('pr16 server guard: 回环监听地址规范化（空串/完整 ::1/映射回环/127.0.0.2）', async (t) => {
  // 0. 监听地址判定只接受 IP 字面量：空串/主机名别名返回 false，完整与映射 IPv6 回环按实际地址识别
  assert.equal(isLoopbackListenHost(''), false);
  assert.equal(isLoopbackListenHost(undefined), false);
  assert.equal(isLoopbackListenHost('::'), false);
  assert.equal(isLoopbackListenHost('0.0.0.0'), false);
  assert.equal(isLoopbackListenHost('127.0.0.2'), true);
  assert.equal(isLoopbackListenHost('127.255.255.254'), true);
  assert.equal(isLoopbackListenHost('::1'), true);
  assert.equal(isLoopbackListenHost('0:0:0:0:0:0:0:1'), true);
  assert.equal(isLoopbackListenHost('0000:0000:0000:0000:0000:0000:0000:0001'), true);
  assert.equal(isLoopbackListenHost('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackListenHost('::ffff:127.0.0.2'), true);
  assert.equal(isLoopbackListenHost('::ffff:128.0.0.1'), false);
  assert.equal(isLoopbackListenHost('localhost'), false);
  assert.equal(isLoopbackListenHost('localhost.'), false);
  assert.equal(isLoopbackListenHost('evil.example'), false);

  const withServer = async (host, fn) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'cvs-pr16-loopback-'));
    let app = null;
    try {
      try {
        app = await start({
          pluginRoot: PLUGIN_ROOT,
          dataDir,
          listen: { host, port: 0 },
        });
      } catch (err) {
        if (['EADDRNOTAVAIL', 'EACCES', 'EPERM', 'EAFNOSUPPORT'].includes(err?.code)) {
          t.diagnostic(`当前环境无法绑定监听地址 ${JSON.stringify(host)}（${err.code}），跳过该用例`);
          return;
        }
        throw err;
      }
      await fn(app.port);
    } finally {
      if (app) await app.dispose();
      await rm(dataDir, { recursive: true, force: true });
    }
  };

  // 1. host:'' 实际绑定所有网卡，非回环监听时跳过 Host 白名单，但仍校验 Origin 与 Content-Type
  await withServer('', async (port) => {
    const lanHost = `192.168.1.10:${port}`;
    const lanRes = await rawRequest(port, {
      method: 'POST',
      path: '/api/schedules/tick',
      headers: {
        host: lanHost,
        'content-type': 'application/json',
        'content-length': '2',
      },
      body: '{}',
    });
    assert.equal(lanRes.status, 200, '空 host 监听时 LAN Host 不应被 403');

    const evilHostRes = await rawRequest(port, {
      method: 'GET',
      path: '/studio',
      headers: { host: 'evil.example' },
    });
    assert.equal(evilHostRes.status, 200);

    const badOriginRes = await rawRequest(port, {
      method: 'POST',
      path: '/api/schedules/tick',
      headers: {
        host: lanHost,
        origin: 'http://another.example',
        'content-type': 'application/json',
        'content-length': '2',
      },
      body: '{}',
    });
    assert.equal(badOriginRes.status, 403);
    assert.equal(badOriginRes.json?.code, 'FORBIDDEN_ORIGIN');

    const plainTypeRes = await rawRequest(port, {
      method: 'POST',
      path: '/api/assets/import',
      headers: {
        host: lanHost,
        'content-type': 'text/plain',
        'content-length': '2',
      },
      body: '{}',
    });
    assert.equal(plainTypeRes.status, 415);
  });

  // 2. ::ffff:127.0.0.1 可接受 IPv4 127.0.0.1 连接，按回环监听启用 Host 白名单
  await withServer('::ffff:127.0.0.1', async (port) => {
    const badHostRes = await rawRequest(port, {
      method: 'GET',
      path: '/api/projects',
      headers: { host: 'evil.example' },
    });
    assert.equal(badHostRes.status, 403);
    assert.equal(badHostRes.json?.code, 'FORBIDDEN_HOST');

    const goodHostRes = await rawRequest(port, {
      method: 'GET',
      path: '/api/projects',
      headers: { host: `127.0.0.1:${port}` },
    });
    assert.equal(goodHostRes.status, 200);

    const mappedHostRes = await rawRequest(port, {
      method: 'GET',
      path: '/api/projects',
      headers: { host: `[::ffff:127.0.0.1]:${port}` },
    });
    assert.equal(mappedHostRes.status, 200, 'Host 白名单应接受规范化后的 ::ffff:127.x');
  });

  // 3. 绑定 127.0.0.2 时，127.0.0.0/8 任意回环 Host 均可访问，非白名单仍拒绝
  await withServer('127.0.0.2', async (port) => {
    const ownHostRes = await rawRequest(port, {
      hostname: '127.0.0.2',
      method: 'GET',
      path: '/api/projects',
      headers: { host: `127.0.0.2:${port}` },
    });
    assert.equal(ownHostRes.status, 200, '绑定 127.0.0.2 时访问自身 Host 不应被 403');

    const otherLoopbackRes = await rawRequest(port, {
      hostname: '127.0.0.2',
      method: 'GET',
      path: '/api/projects',
      headers: { host: `127.0.0.1:${port}` },
    });
    assert.equal(otherLoopbackRes.status, 200);

    const badHostRes = await rawRequest(port, {
      hostname: '127.0.0.2',
      method: 'GET',
      path: '/api/projects',
      headers: { host: 'evil.example' },
    });
    assert.equal(badHostRes.status, 403);

    const nonLoopbackRes = await rawRequest(port, {
      hostname: '127.0.0.2',
      method: 'GET',
      path: '/api/projects',
      headers: { host: `128.0.0.1:${port}` },
    });
    assert.equal(nonLoopbackRes.status, 403);
  });

  // 4. 完整写法的 IPv6 回环 0:0:0:0:0:0:0:1 同样必须启用 Host 白名单
  await withServer('0:0:0:0:0:0:0:1', async (port) => {
    let probe;
    try {
      probe = await rawRequest(port, {
        hostname: '::1',
        method: 'GET',
        path: '/api/projects',
        headers: { host: 'evil.example' },
      });
    } catch (err) {
      // 部分 Windows 沙箱环境禁止连接 IPv6 回环；监听地址与 Host 规范化已由上方的直测覆盖
      if (['EACCES', 'EPERM', 'ECONNREFUSED', 'EADDRNOTAVAIL'].includes(err?.code)) {
        t.diagnostic(`当前环境无法连接 IPv6 回环（${err.code}），跳过该子用例的连接断言`);
        return;
      }
      throw err;
    }
    assert.equal(probe.status, 403);
    assert.equal(probe.json?.code, 'FORBIDDEN_HOST');

    const goodHostRes = await rawRequest(port, {
      hostname: '::1',
      method: 'GET',
      path: '/api/projects',
      headers: { host: `[0:0:0:0:0:0:0:1]:${port}` },
    });
    assert.equal(goodHostRes.status, 200, 'Host 白名单应识别完整写法的 ::1');
  });

  // 5. 在普通回环监听下，Host 白名单同样识别各种回环 Host 写法
  await withServer('127.0.0.1', async (port) => {
    for (const allowedHost of [
      `127.0.0.2:${port}`,
      `127.255.255.254:${port}`,
      `[0:0:0:0:0:0:0:1]:${port}`,
      `[::ffff:127.0.0.2]:${port}`,
      `localhost:${port}`,
    ]) {
      const res = await rawRequest(port, {
        method: 'GET',
        path: '/api/projects',
        headers: { host: allowedHost },
      });
      assert.equal(res.status, 200, `Host ${allowedHost} 应被回环白名单接受`);
    }
    for (const blockedHost of ['evil.example', `128.0.0.1:${port}`, `[::ffff:128.0.0.1]:${port}`]) {
      const res = await rawRequest(port, {
        method: 'GET',
        path: '/api/projects',
        headers: { host: blockedHost },
      });
      assert.equal(res.status, 403, `Host ${blockedHost} 应被回环白名单拒绝`);
    }
  });

  // 6. listen host 为带回尾点的 localhost. 时实际绑定仍是回环地址，Host 白名单必须生效
  const previousOrder = getDefaultResultOrder();
  setDefaultResultOrder('ipv4first');
  try {
    await withServer('localhost.', async (port) => {
      const badHost = await rawRequest(port, {
        method: 'GET',
        path: '/api/projects',
        headers: { host: 'evil.example' },
      });
      assert.equal(badHost.status, 403);
      assert.equal(badHost.json?.code, 'FORBIDDEN_HOST');

      const goodHost = await rawRequest(port, {
        method: 'GET',
        path: '/api/projects',
        headers: { host: `127.0.0.1:${port}` },
      });
      assert.equal(goodHost.status, 200);
    });
  } finally {
    setDefaultResultOrder(previousOrder);
  }
});

test('pr16 server guard: Origin 与 Host 使用同一套 hostname/port 规范化比较', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cvs-pr16-origin-'));
  let app = null;
  try {
    app = await start({
      pluginRoot: PLUGIN_ROOT,
      dataDir,
      listen: { host: '127.0.0.1', port: 0 },
    });
    const port = app.port;
    const sameOriginPairs = [
      [`[0:0:0:0:0:0:0:1]:${port}`, `http://[0:0:0:0:0:0:0:1]:${port}`],
      [`[::ffff:127.0.0.1]:${port}`, `http://[::ffff:127.0.0.1]:${port}`],
      [`localhost:${port}`, `http://localhost.:${port}`],
      [`localhost.:${port}`, `http://localhost:${port}`],
      [`127.0.0.1:${port}`, `http://127.0.0.1:${port}`],
    ];
    for (const [host, origin] of sameOriginPairs) {
      const res = await rawRequest(port, {
        method: 'POST',
        path: '/api/schedules/tick',
        headers: {
          host,
          origin,
          'content-type': 'application/json',
          'content-length': '2',
        },
        body: '{}',
      });
      assert.equal(res.status, 200, `Host=${host} 与 Origin=${origin} 应判定为同源`);
    }

    const mismatchPairs = [
      [`localhost:${port}`, `http://localhost:${port === 80 ? 81 : port + 1}`],
      [`[::ffff:127.0.0.1]:${port}`, `http://[::1]:${port}`],
    ];
    if (port !== 80) mismatchPairs.push(['localhost', `http://localhost:${port}`]);
    for (const [host, origin] of mismatchPairs) {
      const res = await rawRequest(port, {
        method: 'POST',
        path: '/api/schedules/tick',
        headers: {
          host,
          origin,
          'content-type': 'application/json',
          'content-length': '2',
        },
        body: '{}',
      });
      assert.equal(res.status, 403, `Host=${host} 与 Origin=${origin} 主机或端口不一致应拒绝`);
      assert.equal(res.json?.code, 'FORBIDDEN_ORIGIN');
    }
  } finally {
    if (app) await app.dispose();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('pr16 server guard: 监听非回环地址时跳过 Host 白名单但仍校验 Origin', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cvs-pr16-server-nonloop-'));
  let app = null;
  try {
    try {
      app = await start({
        pluginRoot: PLUGIN_ROOT,
        dataDir,
        listen: { host: '0.0.0.0', port: 0 },
      });
    } catch (err) {
      // 某些受限环境可能禁止绑定 0.0.0.0，跳过该用例
      if (err?.code === 'EADDRNOTAVAIL' || err?.code === 'EACCES' || err?.code === 'EPERM') return;
      throw err;
    }
    const res = await rawRequest(app.port, {
      method: 'POST',
      path: '/api/schedules/tick',
      headers: {
        host: 'evil.example',
        'content-type': 'application/json',
        'content-length': '2',
      },
      body: '{}',
    });
    assert.equal(res.status, 200);

    const originMismatch = await rawRequest(app.port, {
      method: 'POST',
      path: '/api/schedules/tick',
      headers: {
        host: 'evil.example',
        origin: 'http://another.example',
        'content-type': 'application/json',
        'content-length': '2',
      },
      body: '{}',
    });
    assert.equal(originMismatch.status, 403);
  } finally {
    if (app) await app.dispose();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('pr16 server I3: GET /api/projects?status= 与前端 deriveProjectStatus 对齐（draft/unknown/running/failed/done）', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cvs-pr16-status-'));
  const store = createStore(dataDir);
  const now = new Date().toISOString();
  const seedProjects = [
    { id: 'p_draft', title: '草稿项目', sceneId: 'ugc' },
    { id: 'p_unknown', title: '未知状态项目', sceneId: 'ugc', latestJobId: 'missing_job' },
    { id: 'p_running', title: '轮询中项目', sceneId: 'ugc', latestJobId: 'job_polling' },
    { id: 'p_running_other', title: '其它在飞作业项目', sceneId: 'ugc', latestJobId: 'job_completed' },
    { id: 'p_failed', title: '失败项目', sceneId: 'ugc', latestJobId: 'job_failed' },
    { id: 'p_failed_upper', title: '大写失败项目', sceneId: 'ugc', latestJobId: 'job_failed_upper' },
    { id: 'p_done', title: '已完成项目', sceneId: 'ugc', latestJobId: 'job_failed', outputVideo: { url: '/api/media/m_done' } },
  ];
  for (const project of seedProjects) {
    await store.saveProject({ ...project, createdAt: now, updatedAt: now });
  }
  await store.saveJob({ id: 'job_polling', projectId: 'p_running', status: 'polling', createdAt: now });
  await store.saveJob({ id: 'job_completed', projectId: 'p_running_other', status: 'completed', createdAt: now });
  await store.saveJob({ id: 'job_queued', projectId: 'p_running_other', status: 'queued', createdAt: now });
  await store.saveJob({ id: 'job_failed', projectId: 'p_failed', status: 'failed', createdAt: now });
  await store.saveJob({ id: 'job_failed_upper', projectId: 'p_failed_upper', status: ' FAILED ', createdAt: now });

  const app = await start({
    pluginRoot: PLUGIN_ROOT,
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
  });
  const base = `http://127.0.0.1:${app.port}`;
  const idsOf = async (status) => {
    const res = await fetch(`${base}/api/projects?status=${encodeURIComponent(status)}`);
    assert.equal(res.status, 200);
    const data = await res.json();
    return data.projects.map((p) => p.id).sort();
  };

  try {
    assert.deepEqual(await idsOf('draft'), ['p_draft']);
    assert.deepEqual(await idsOf('unknown'), ['p_unknown']);
    assert.deepEqual(await idsOf('running'), ['p_running', 'p_running_other']);
    assert.deepEqual(await idsOf('failed'), ['p_failed', 'p_failed_upper']);
    assert.deepEqual(await idsOf('done'), ['p_done']);
    // status 参数大小写归一化后同样生效
    assert.deepEqual(await idsOf('UNKNOWN'), ['p_unknown']);
  } finally {
    await app.dispose();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('pr16 server I4: analyze-reference 返回顶层 warnings 且 project 不夹带 warnings', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cvs-pr16-analyze-ref-'));
  const mediaStore = createMediaStore(dataDir);
  const refMedia = await mediaStore.saveBuffer(Buffer.from('fake-video'), {
    filename: 'ref.mp4',
    kind: 'video',
    projectId: 'proj_ref_10',
  });
  const store = createStore(dataDir);
  const now = new Date().toISOString();
  await store.saveProject({
    id: 'proj_ref_10',
    title: '十镜参考项目',
    sceneId: 'ugc',
    mode: 'remix',
    productName: '保温杯',
    sellingPoints: ['长效保温'],
    referenceVideo: { id: refMedia.id },
    createdAt: now,
    updatedAt: now,
  });
  await store.saveProject({
    id: 'proj_ref_ok',
    title: '三镜参考项目',
    sceneId: 'ugc',
    mode: 'remix',
    productName: '防晒衣',
    sellingPoints: ['冰丝透气'],
    referenceVideo: { id: refMedia.id },
    createdAt: now,
    updatedAt: now,
  });

  const agentState = { shotCount: 10 };
  const mockAgent = {
    async run() {
      const shots = Array.from({ length: agentState.shotCount }, (_, idx) => ({
        role: `第 ${idx + 1} 镜`,
        seconds: 3,
        visualCn: `展示商品细节 ${idx + 1}`,
        cameraHint: '中近景缓慢推进',
        voiceover: `口播 ${idx + 1}`,
        onScreenText: `大字 ${idx + 1}`,
      }));
      return {
        status: 'finished',
        text: JSON.stringify({ summary: '拆解总结', hooks: ['钩子一', '钩子二'], shots }),
      };
    },
  };

  const app = await start({
    pluginRoot: PLUGIN_ROOT,
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    agent: mockAgent,
  });
  const base = `http://127.0.0.1:${app.port}`;
  const analyze = async (projectId) => {
    const res = await fetch(`${base}/api/projects/${projectId}/analyze-reference`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mediaId: refMedia.id }),
    });
    assert.equal(res.status, 200);
    return res.json();
  };

  try {
    // 超过 8 镜：顶层 warnings 提示截断，project 中不再夹带 warnings 字段
    const truncated = await analyze('proj_ref_10');
    assert.equal(Array.isArray(truncated.warnings), true);
    assert.equal(truncated.warnings.length, 1);
    assert.ok(truncated.warnings[0].includes('10'));
    assert.ok(truncated.warnings[0].includes('8'));
    assert.equal(truncated.project.warnings, undefined);
    assert.equal(truncated.project.shots.length, 8);

    // 持久化项目同样不包含 warnings
    const saved = await (await fetch(`${base}/api/projects/proj_ref_10`)).json();
    assert.equal(saved.project.warnings, undefined);
    assert.equal(saved.project.shots.length, 8);

    // 未超限：warnings 为空数组
    agentState.shotCount = 3;
    const normal = await analyze('proj_ref_ok');
    assert.deepEqual(normal.warnings, []);
    assert.equal(normal.project.warnings, undefined);
    assert.equal(normal.project.shots.length, 3);
  } finally {
    await app.dispose();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('pr16 server I4 前端：analyzeRefBtn 读取顶层 warnings 并拼接 toast 提示', async () => {
  const source = await readFile(join(PLUGIN_ROOT, 'miniapp', 'client', 'js', 'views-step1.js'), 'utf8');
  const start = source.indexOf("document.getElementById('analyzeRefBtn')");
  const end = source.indexOf("document.getElementById('toStep2Btn')", start);
  assert.ok(start >= 0 && end > start, '未能定位 analyzeRefBtn 处理块');
  const block = source.slice(start, end);

  assert.match(block, /data\??\.warnings/, '应读取响应顶层 warnings');
  assert.ok(block.includes('warnings.join'), 'toast 应拼接 warnings 内容');
  const readIdx = block.indexOf('data?.warnings');
  const upsertIdx = block.indexOf('upsertProject(data.project)');
  const stepIdx = block.indexOf('state.step = 2');
  const toastIdx = block.indexOf('已完成爆款拆解并换品复刻');
  assert.ok(readIdx >= 0, '应读取 data?.warnings');
  assert.ok(upsertIdx >= 0 && stepIdx > upsertIdx, 'upsertProject(data.project) 必须早于 state.step = 2');
  assert.ok(toastIdx > stepIdx, 'toast 提示应在切换步骤之后');
  const toastLine = block.slice(block.lastIndexOf('\n', toastIdx), block.indexOf('\n', toastIdx));
  assert.ok(toastLine.includes('warnings.join'), '成功 toast 应拼接 warnings 截断提示');
});
