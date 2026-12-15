import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http, { createServer } from 'node:http';
import test from 'node:test';

import {
  assertWebhookUrlSafe,
  sendWebhookNotification,
  validateWebhookUrl,
} from '../miniapp/node/webhook.mjs';

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(server.address().port);
    });
  });
}

async function closeServer(server) {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

function withEnv(name, value, fn) {
  const prev = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (prev === undefined) delete process.env[name];
      else process.env[name] = prev;
    });
}

test('pr16 webhook B1: 默认传输走 node:http，固定已校验地址并保留原域名 Host，只解析一次', async () => {
  const received = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      received.push({
        method: req.method,
        url: req.url,
        host: req.headers.host,
        contentType: req.headers['content-type'],
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  const port = await listen(server);
  try {
    let lookupCalls = 0;
    const lookupImpl = async () => {
      lookupCalls += 1;
      if (lookupCalls > 1) throw new Error('校验后不应再次解析 DNS');
      return [{ address: '127.0.0.1', family: 4 }];
    };
    const url = `http://hook.example.test:${port}/notify`;
    const result = await sendWebhookNotification({
      url,
      channel: 'feishu',
      allowPrivateHosts: true,
      lookupImpl,
      event: { title: '固定地址通知', status: 'completed', summary: '本地服务应收到请求' },
    });

    assert.equal(result.ok, true);
    assert.equal(result.status, 200);
    assert.equal(result.channel, 'feishu');
    assert.equal(result.url, new URL(url).toString());
    assert.equal(result.payload.msg_type, 'text');
    assert.equal(lookupCalls, 1, 'lookupImpl 只允许在校验阶段调用一次');

    assert.equal(received.length, 1);
    assert.equal(received[0].method, 'POST');
    assert.equal(received[0].url, '/notify');
    assert.equal(received[0].host, `hook.example.test:${port}`, 'Host 头应保留原域名');
    assert.ok(received[0].contentType.includes('application/json'));
    const parsedBody = JSON.parse(received[0].body);
    assert.equal(parsedBody.msg_type, 'text');
    assert.ok(parsedBody.content.text.includes('固定地址通知'));
  } finally {
    await closeServer(server);
  }
});

test('pr16 webhook B1: 默认传输不跟随 3xx 重定向', async () => {
  let targetHits = 0;
  const targetServer = createServer((req, res) => {
    targetHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  const targetPort = await listen(targetServer);

  const redirectServer = createServer((req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${targetPort}/followed` });
    res.end();
  });
  const redirectPort = await listen(redirectServer);
  try {
    const result = await sendWebhookNotification({
      url: `http://127.0.0.1:${redirectPort}/hook`,
      allowPrivateHosts: true,
      event: { title: '重定向通知' },
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 302);
    assert.equal(result.error, 'Webhook 返回重定向，已拒绝');
    assert.equal(result.channel, 'generic');
    assert.equal(result.url, `http://127.0.0.1:${redirectPort}/hook`);
    assert.ok(result.payload);
    assert.equal(targetHits, 0, '不得跟随重定向');
  } finally {
    await closeServer(redirectServer);
    await closeServer(targetServer);
  }
});

test('pr16 webhook B1: 只有显式传入 fetchImpl 时才走自定义 fetch', async () => {
  let seenUrl = '';
  let seenOptions = null;
  const result = await sendWebhookNotification({
    url: 'https://93.184.216.34/hook',
    event: { title: '自定义传输', status: 'completed' },
    fetchImpl: async (targetUrl, options) => {
      seenUrl = targetUrl;
      seenOptions = options;
      return { ok: true, status: 204 };
    },
  });
  assert.equal(seenUrl, 'https://93.184.216.34/hook');
  assert.equal(seenOptions.method, 'POST');
  assert.equal(seenOptions.redirect, 'manual');
  assert.ok(seenOptions.signal instanceof AbortSignal);
  assert.equal(result.ok, true);
  assert.equal(result.status, 204);
  assert.deepEqual(Object.keys(result).sort(), ['channel', 'ok', 'payload', 'status', 'url']);
});

test('pr16 webhook B2: 总超时覆盖 DNS 校验，DNS 挂起时按 timeoutMs 抛超时错误', async () => {
  const started = Date.now();
  await assert.rejects(
    () => sendWebhookNotification({
      url: 'https://hooks.example.com/hook',
      timeoutMs: 100,
      lookupImpl: () => new Promise(() => {}),
    }),
    (err) => {
      assert.equal(err.code, 'WEBHOOK_TIMEOUT');
      assert.match(err.message, /超时/);
      return true;
    },
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1500, `DNS 挂起应在超时后及时返回，实际耗时 ${elapsed}ms`);
});

test('pr16 webhook B2: 总超时覆盖 DoH 真实地址校验', async () => {
  const started = Date.now();
  await assert.rejects(
    () => sendWebhookNotification({
      url: 'https://hooks.example.com/hook',
      timeoutMs: 100,
      lookupImpl: async () => [{ address: '198.18.2.2', family: 4 }],
      resolveRealAddressesImpl: () => new Promise(() => {}),
    }),
    (err) => {
      assert.equal(err.code, 'WEBHOOK_TIMEOUT');
      assert.match(err.message, /超时/);
      return true;
    },
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1500, `DoH 挂起应在超时后及时返回，实际耗时 ${elapsed}ms`);
});

test('pr16 webhook B2: 总超时覆盖 HTTP 请求，服务无响应时抛超时错误', async () => {
  const server = createServer(() => {
    // 故意不响应，验证总超时生效
  });
  const port = await listen(server);
  try {
    const started = Date.now();
    await assert.rejects(
      () => sendWebhookNotification({
        url: `http://127.0.0.1:${port}/hang`,
        allowPrivateHosts: true,
        timeoutMs: 100,
        event: { title: '挂起请求' },
      }),
      (err) => {
        assert.equal(err.code, 'WEBHOOK_TIMEOUT');
        assert.match(err.message, /超时/);
        return true;
      },
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1500, `HTTP 挂起应在超时后及时返回，实际耗时 ${elapsed}ms`);
  } finally {
    await closeServer(server);
  }
});

test('pr16 webhook B5: 域名解析到 fake-IP 时必须经 DoH 校验真实地址为公网才放行', async () => {
  const publicUrl = 'https://hooks.example.com/x';
  const fakeLookup = async () => [{ address: '198.18.2.2', family: 4 }];

  const prevAllowFake = process.env.WEBHOOK_ALLOW_FAKE_IP;
  delete process.env.WEBHOOK_ALLOW_FAKE_IP;
  try {
    let seenHost = '';
    let seenOptions = null;
    const allowed = await assertWebhookUrlSafe(publicUrl, {
      lookupImpl: fakeLookup,
      resolveRealAddressesImpl: async (hostname, options) => {
        seenHost = hostname;
        seenOptions = options;
        return [{ address: '93.184.216.34', family: 4 }];
      },
    });
    assert.equal(allowed, publicUrl);
    assert.equal(typeof allowed, 'string');
    assert.equal(seenHost, 'hooks.example.com');
    assert.ok(seenOptions && 'signal' in seenOptions, 'DoH 解析器应收到 { signal } 参数');

    // DoH 返回真实回环 / 私网地址时拒绝，且错误文案不泄露具体 IP
    for (const badAddress of ['127.0.0.1', '10.0.0.5', '192.168.1.5', '169.254.169.254', '198.18.8.8']) {
      await assert.rejects(
        () => assertWebhookUrlSafe(publicUrl, {
          lookupImpl: fakeLookup,
          resolveRealAddressesImpl: async () => [{ address: badAddress, family: 4 }],
        }),
        (err) => {
          assert.equal(err.code, 'WEBHOOK_URL_BLOCKED');
          assert.equal(err.message, 'Webhook 域名解析到受限网段，已拒绝');
          assert.ok(!err.message.includes(badAddress));
          return true;
        },
        `DoH 返回 ${badAddress} 应拒绝`,
      );
    }

    // 多个真实地址中混入私网地址时同样拒绝
    await assert.rejects(() => assertWebhookUrlSafe(publicUrl, {
      lookupImpl: fakeLookup,
      resolveRealAddressesImpl: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.8', family: 4 },
      ],
    }));

    // DoH 拿不到地址或查询失败时拒绝
    await assert.rejects(() => assertWebhookUrlSafe(publicUrl, {
      lookupImpl: fakeLookup,
      resolveRealAddressesImpl: async () => [],
    }));
    await assert.rejects(() => assertWebhookUrlSafe(publicUrl, {
      lookupImpl: fakeLookup,
      resolveRealAddressesImpl: async () => {
        throw new Error('DoH unavailable');
      },
    }));

    // 字面量 198.18/15 仍然直接拒绝
    await assert.rejects(() => assertWebhookUrlSafe('http://198.18.0.1/hook'));

    // 同一域名同时解析到真实私网地址时无需 DoH 也拒绝
    let dohCalls = 0;
    await assert.rejects(() => assertWebhookUrlSafe(publicUrl, {
      lookupImpl: async () => [{ address: '198.18.2.2', family: 4 }, { address: '192.168.1.5', family: 4 }],
      resolveRealAddressesImpl: async () => {
        dohCalls += 1;
        return [{ address: '93.184.216.34', family: 4 }];
      },
    }));
    assert.equal(dohCalls, 0);

    // 显式应急开关：跳过 DoH 直接信任 fake-IP
    await withEnv('WEBHOOK_ALLOW_FAKE_IP', '1', async () => {
      let skippedDohCalls = 0;
      const trusted = await assertWebhookUrlSafe(publicUrl, {
        lookupImpl: fakeLookup,
        resolveRealAddressesImpl: async () => {
          skippedDohCalls += 1;
          return [{ address: '127.0.0.1', family: 4 }];
        },
      });
      assert.equal(trusted, publicUrl);
      assert.equal(skippedDohCalls, 0);
    });
  } finally {
    if (prevAllowFake === undefined) delete process.env.WEBHOOK_ALLOW_FAKE_IP;
    else process.env.WEBHOOK_ALLOW_FAKE_IP = prevAllowFake;
  }
});

test('pr16 webhook W1: fake-IP 经 DoH 放行后固定连接到校验过的真实公网地址而非占位地址', async () => {
  const originalRequest = http.request;
  const captured = [];
  http.request = (targetUrl, options, callback) => {
    captured.push({ targetUrl, options });
    const req = new EventEmitter();
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.resume = () => {};
      callback(res);
      res.emit('end');
    };
    return req;
  };
  try {
    await withEnv('WEBHOOK_ALLOW_FAKE_IP', undefined, async () => {
      const result = await sendWebhookNotification({
        url: 'http://hooks.example.test:18080/hook',
        timeoutMs: 2000,
        lookupImpl: async () => [{ address: '198.18.2.2', family: 4 }],
        resolveRealAddressesImpl: async () => [{ address: '93.184.216.34', family: 4 }],
        event: { title: 'fake-IP 固定真实地址' },
      });
      assert.equal(result.ok, true);
      assert.equal(result.status, 200);
      assert.equal(captured.length, 1);
      const { targetUrl, options } = captured[0];
      assert.equal(targetUrl.hostname, 'hooks.example.test', 'URL 原域名应保留用于 Host 与 TLS SNI');
      assert.equal(typeof options.lookup, 'function', '默认传输必须把连接固定到已校验地址');

      const all = await new Promise((resolve, reject) => {
        options.lookup('hooks.example.test', { all: true }, (err, list) => (err ? reject(err) : resolve(list)));
      });
      assert.deepEqual(all, [{ address: '93.184.216.34', family: 4 }], '固定 lookup 应返回 DoH 校验过的公网 IP');
      assert.ok(!all.some((entry) => String(entry.address).startsWith('198.18.')), '不得再返回 198.18/15 占位地址');

      const single = await new Promise((resolve, reject) => {
        options.lookup('hooks.example.test', {}, (err, address, family) => (err ? reject(err) : resolve({ address, family })));
      });
      assert.deepEqual(single, { address: '93.184.216.34', family: 4 });
    });
  } finally {
    http.request = originalRequest;
  }
});

test('pr16 webhook W1: WEBHOOK_ALLOW_FAKE_IP=1 显式逃生阀跳过 DoH 并保留 fake-IP 交给代理', async () => {
  const originalRequest = http.request;
  let capturedLookup = null;
  let dohCalls = 0;
  http.request = (_targetUrl, options, callback) => {
    capturedLookup = options.lookup;
    const req = new EventEmitter();
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.resume = () => {};
      callback(res);
      res.emit('end');
    };
    return req;
  };
  try {
    await withEnv('WEBHOOK_ALLOW_FAKE_IP', '1', async () => {
      const result = await sendWebhookNotification({
        url: 'http://hooks.example.test:18080/hook',
        timeoutMs: 2000,
        lookupImpl: async () => [{ address: '198.18.2.2', family: 4 }],
        resolveRealAddressesImpl: async () => {
          dohCalls += 1;
          return [{ address: '93.184.216.34', family: 4 }];
        },
        event: { title: 'fake-IP 逃生阀' },
      });
      assert.equal(result.ok, true);
      assert.equal(dohCalls, 0, '逃生阀应跳过 DoH');
      const addresses = await new Promise((resolve, reject) => {
        capturedLookup('hooks.example.test', { all: true }, (err, list) => (err ? reject(err) : resolve(list)));
      });
      assert.deepEqual(addresses, [{ address: '198.18.2.2', family: 4 }]);
    });
  } finally {
    http.request = originalRequest;
  }
});

test('pr16 webhook W1: 本地服务验证 DoH 回环拒绝，以及 allowPrivateHosts 下固定地址确实生效', async () => {
  const hits = [];
  const server = createServer((req, res) => {
    hits.push({ host: req.headers.host, url: req.url });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  const port = await listen(server);
  try {
    await withEnv('WEBHOOK_ALLOW_PRIVATE_HOSTS', undefined, async () => {
      // DoH 返回 127.0.0.1 时必须拒绝，且不能发起任何连接
      await assert.rejects(() => sendWebhookNotification({
        url: `http://hooks.example.test:${port}/hook`,
        timeoutMs: 2000,
        lookupImpl: async () => [{ address: '198.18.2.2', family: 4 }],
        resolveRealAddressesImpl: async () => [{ address: '127.0.0.1', family: 4 }],
        event: { title: 'DoH 回环拒绝' },
      }), (err) => {
        assert.equal(err.code, 'WEBHOOK_URL_BLOCKED');
        return true;
      });
      assert.equal(hits.length, 0);

      // 用 allowPrivateHosts 配合真实本地服务验证固定 lookup 地址确实生效（连接落到该地址，Host 保留原域名）
      let lookupCalls = 0;
      const result = await sendWebhookNotification({
        url: `http://pin.example.test:${port}/pinned`,
        allowPrivateHosts: true,
        lookupImpl: async () => {
          lookupCalls += 1;
          return [{ address: '127.0.0.1', family: 4 }];
        },
        event: { title: '固定地址本地验证' },
      });
      assert.equal(result.ok, true);
      assert.equal(lookupCalls, 1, '校验后不得再次解析 DNS');
      assert.equal(hits.length, 1);
      assert.equal(hits[0].host, `pin.example.test:${port}`, 'Host 头应保留原域名');
      assert.equal(hits[0].url, '/pinned');
    });
  } finally {
    await closeServer(server);
  }
});

test('pr16 webhook B5: fake-IP 域名经 DoH 判定为私网时，发送前即拒绝且不发起连接', async () => {
  let serverHits = 0;
  const server = createServer((req, res) => {
    serverHits += 1;
    res.writeHead(200);
    res.end('{}');
  });
  const port = await listen(server);
  try {
    const prevAllowPrivate = process.env.WEBHOOK_ALLOW_PRIVATE_HOSTS;
    delete process.env.WEBHOOK_ALLOW_PRIVATE_HOSTS;
    try {
      await assert.rejects(() => sendWebhookNotification({
        url: `http://hooks.example.test:${port}/hook`,
        timeoutMs: 2000,
        lookupImpl: async () => [{ address: '198.18.2.2', family: 4 }],
        resolveRealAddressesImpl: async () => [{ address: '127.0.0.1', family: 4 }],
        event: { title: 'fake-IP 内网目标' },
      }), (err) => {
        assert.equal(err.code, 'WEBHOOK_URL_BLOCKED');
        assert.ok(!err.message.includes('127.0.0.1'));
        return true;
      });
    } finally {
      if (prevAllowPrivate === undefined) delete process.env.WEBHOOK_ALLOW_PRIVATE_HOSTS;
      else process.env.WEBHOOK_ALLOW_PRIVATE_HOSTS = prevAllowPrivate;
    }
    assert.equal(serverHits, 0);
  } finally {
    await closeServer(server);
  }
});

test('pr16 webhook B6: 补齐的 IPv6 受限网段字面量被拒绝，公网地址仍放行', async () => {
  const blocked = [
    'http://[64:ff9b::7f00:1]/hook',
    'http://[64:ff9b:1::7f00:1]/hook',
    'http://[64:ff9b:1::a9fe:a9fe]/hook',
    'http://[100::1]/hook',
    'http://[2001:2::1]/hook',
    'http://[2001:20::1]/hook',
    'http://[2001:2f::1]/hook',
    'http://[3fff::1]/hook',
    'http://[3fff:fff::1]/hook',
    'http://[5f00::1]/hook',
  ];
  for (const url of blocked) {
    await assert.rejects(() => assertWebhookUrlSafe(url), (err) => {
      assert.equal(err.code, 'WEBHOOK_URL_BLOCKED');
      return true;
    }, `应拒绝 ${url}`);
  }
  for (const url of ['https://[2606:4700:4700::1111]/hook', 'https://[2a00:1450:4001:80b::200e]/hook']) {
    assert.equal(await assertWebhookUrlSafe(url), new URL(url).toString());
  }
});

test('pr16 webhook B7: 域名解析到受限网段的错误不回显 IP，仅 WEBHOOK_DEBUG=1 时输出日志', async () => {
  const publicUrl = 'https://hooks.example.com/x';
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    await withEnv('WEBHOOK_DEBUG', undefined, async () => {
      await assert.rejects(() => assertWebhookUrlSafe(publicUrl, {
        lookupImpl: async () => [{ address: '10.0.0.5', family: 4 }],
      }), (err) => {
        assert.equal(err.code, 'WEBHOOK_URL_BLOCKED');
        assert.equal(err.message, 'Webhook 域名解析到受限网段，已拒绝');
        assert.ok(!err.message.includes('10.0.0.5'));
        return true;
      });

      await assert.rejects(() => assertWebhookUrlSafe(publicUrl, {
        lookupImpl: async () => [{ address: '198.18.2.2', family: 4 }],
        resolveRealAddressesImpl: async () => [{ address: '172.16.0.9', family: 4 }],
      }), (err) => {
        assert.equal(err.code, 'WEBHOOK_URL_BLOCKED');
        assert.equal(err.message, 'Webhook 域名解析到受限网段，已拒绝');
        assert.ok(!err.message.includes('172.16.0.9'));
        return true;
      });
      assert.equal(warnings.length, 0, '未开启调试模式时不应输出地址日志');
    });

    await withEnv('WEBHOOK_DEBUG', '1', async () => {
      await assert.rejects(() => assertWebhookUrlSafe(publicUrl, {
        lookupImpl: async () => [{ address: '10.0.0.5', family: 4 }],
      }));
      await assert.rejects(() => assertWebhookUrlSafe(publicUrl, {
        lookupImpl: async () => [{ address: '198.18.2.2', family: 4 }],
        resolveRealAddressesImpl: async () => [{ address: '172.16.0.9', family: 4 }],
      }));
      assert.ok(warnings.some((line) => line.includes('10.0.0.5')));
      assert.ok(warnings.some((line) => line.includes('172.16.0.9')));
    });

    // URL 字面量 IP 是调用方自己传入的，提示可保留该 IP
    await assert.rejects(() => assertWebhookUrlSafe('http://10.0.0.1/hook'), (err) => {
      assert.equal(err.code, 'WEBHOOK_URL_BLOCKED');
      assert.ok(err.message.includes('10.0.0.1'));
      return true;
    });
  } finally {
    console.warn = originalWarn;
  }
});

test('pr16 webhook: validateWebhookUrl 与 assertWebhookUrlSafe 返回值契约保持不变', async () => {
  assert.throws(() => validateWebhookUrl('ftp://example.com'));
  assert.equal(validateWebhookUrl('http://127.0.0.1/hook'), 'http://127.0.0.1/hook');
  const publicUrl = 'https://hooks.example.com/x';
  const safe = await assertWebhookUrlSafe(publicUrl, {
    lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  assert.equal(typeof safe, 'string');
  assert.equal(safe, publicUrl);
});
