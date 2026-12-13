import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { start } from '../miniapp/node/server.mjs';

const pluginRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const dataDir = await mkdtemp(join(tmpdir(), 'commerce-studio-dev-'));
const controller = new AbortController();

const handle = await start({
  pluginId: 'commerce-video-studio',
  pluginRoot,
  dataDir,
  listen: { host: '127.0.0.1', port: 4173 },
  signal: controller.signal,
  logger: {
    info: (event, data) => console.log('[INFO]', event, data ?? ''),
    warn: (event, data) => console.warn('[WARN]', event, data ?? ''),
    error: (event, data) => console.error('[ERROR]', event, data ?? ''),
  },
});

console.log(`带货快拍 本地预览已启动: http://127.0.0.1:${handle.port}/studio`);
console.log(`托管 MCP 端点: http://127.0.0.1:${handle.port}/mcp/commerce`);
console.log(`临时数据目录: ${dataDir}`);

process.on('SIGINT', async () => {
  controller.abort();
  await handle.dispose();
  process.exit(0);
});
