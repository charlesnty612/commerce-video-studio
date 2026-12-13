import { deflateRawSync } from 'node:zlib';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosTimeDate(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const dosTime = ((date.getHours() & 0x1f) << 11)
    | ((date.getMinutes() & 0x3f) << 5)
    | ((Math.floor(date.getSeconds() / 2)) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9)
    | (((date.getMonth() + 1) & 0x0f) << 5)
    | (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

/**
 * 零外部依赖 ZIP 打包器（使用 Node 内置 node:zlib）。
 * 支持 UTF-8 文件名与自动选择 Store（已压缩媒体如 mp4/jpg）或 Deflate（文本/JSON/SRT）。
 * @param {Array<{ name: string, data: Buffer|string, compress?: boolean }>} entries
 * @returns {Buffer}
 */
export function createZipBuffer(entries = []) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const { dosTime, dosDate } = toDosTimeDate(new Date());

  for (const item of entries) {
    if (!item || !item.name) continue;
    const nameStr = String(item.name).replace(/^\/+/, '').replace(/\\/g, '/');
    const nameBuf = Buffer.from(nameStr, 'utf8');
    const rawBuf = Buffer.isBuffer(item.data) ? item.data : Buffer.from(String(item.data ?? ''), 'utf8');
    const crc = crc32(rawBuf);

    const shouldCompress = item.compress !== undefined
      ? Boolean(item.compress)
      : !/\.(mp4|mov|webm|jpg|jpeg|png|webp|mp3|m4a|aac|zip)$/i.test(nameStr);

    let compBuf = rawBuf;
    let method = 0; // Store
    if (shouldCompress && rawBuf.length > 64) {
      const deflated = deflateRawSync(rawBuf, { level: 6 });
      if (deflated.length < rawBuf.length) {
        compBuf = deflated;
        method = 8; // Deflate
      }
    }

    const flags = 0x0800; // UTF-8 filename flag
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra length

    localParts.push(localHeader, nameBuf, compBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compBuf.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compBuf.length;
  }

  const centralSize = centralParts.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(centralParts.length / 2, 8);
  eocd.writeUInt16LE(centralParts.length / 2, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

/** 构造投放交付包内的发布文案清单文本。 */
export function buildPublishCopyText(project = {}) {
  const hooks = Array.isArray(project.hooks) ? project.hooks : [];
  const shots = [...(Array.isArray(project.shots) ? project.shots : [])]
    .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
  const compliance = project.compliance || {};
  const lines = [
    `项目名称：${project.title || project.productName || '带货成片'}`,
    `目标平台：${project.targetPlatform || 'douyin'}`,
    `画幅比例：${project.ratio || '9:16'}`,
    `合规状态：${compliance.passed === false ? `需修改（高危 ${compliance.highCount || 0} / 中危 ${compliance.mediumCount || 0}）` : `已通过（${compliance.score ?? 100} 分）`}`,
    '',
    '=== 发布文案 ===',
    `标题：${project.publishCopy?.title || project.title || ''}`,
    `话题：${(project.publishCopy?.hashtags || []).join(' ')}`,
    `挂车引导：${project.publishCopy?.cta || ''}`,
    '',
    '=== 黄金 3 秒开头备选 ===',
    ...(hooks.length ? hooks.map((h, i) => `${i + 1}. ${h}`) : ['（无）']),
    '',
    '=== 分镜口播全稿 ===',
    ...(shots.length
      ? shots.map((s, i) => `${i + 1}. [${s.seconds}s] (${s.role || `第${i + 1}镜`}) ${s.voiceover || ''}`)
      : ['（无）']),
  ];
  return `${lines.join('\n')}\n`;
}
