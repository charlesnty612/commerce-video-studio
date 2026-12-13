import { deflateSync } from 'node:zlib';
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SIZE = 256;

const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  crcTable[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([lenBuf, body, crcBuf]);
}

function clamp(v, min = 0, max = 255) {
  return Math.max(min, Math.min(max, Math.round(v)));
}

function mix(a, b, t) {
  return a + (b - a) * t;
}

function roundedRectSdf(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - hw + r;
  const qy = Math.abs(py - cy) - hh + r;
  const ox = Math.max(qx, 0);
  const oy = Math.max(qy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r;
}

function pointInTriangle(px, py, ax, ay, bx, by, cx, cy) {
  const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
  const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
  const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}

const raw = Buffer.alloc((SIZE * 4 + 1) * SIZE);

for (let y = 0; y < SIZE; y += 1) {
  const rowStart = y * (SIZE * 4 + 1);
  raw[rowStart] = 0;
  for (let x = 0; x < SIZE; x += 1) {
    const idx = rowStart + 1 + x * 4;
    const u = x / (SIZE - 1);
    const v = y / (SIZE - 1);

    // Outer rounded square mask
    const outerDist = roundedRectSdf(x, y, 127.5, 127.5, 114, 114, 52);
    if (outerDist > 1.2) {
      raw[idx] = 0;
      raw[idx + 1] = 0;
      raw[idx + 2] = 0;
      raw[idx + 3] = 0;
      continue;
    }

    const alphaEdge = clamp((1.2 - outerDist) * 140, 0, 255);
    const t = Math.min(1, Math.max(0, u * 0.55 + v * 0.65));

    // Warm coral-orange to sunset-peach gradient
    let r = mix(255, 255, t);
    let g = mix(92, 148, t);
    let b = mix(64, 92, t);

    // Subtle top-left glow
    const glow = Math.max(0, 1 - Math.hypot(u - 0.25, v - 0.22) * 1.4);
    r = mix(r, 255, glow * 0.25);
    g = mix(g, 220, glow * 0.25);
    b = mix(b, 175, glow * 0.25);

    // Shopping bag body in crisp white
    const bagDist = roundedRectSdf(x, y, 128, 144, 54, 48, 16);
    const inBag = bagDist <= 0;

    // Bag handle arc
    const hx = x - 128;
    const hy = y - 96;
    const handleDist = Math.hypot(hx, hy);
    const inHandle = hy <= 4 && handleDist >= 22 && handleDist <= 34;

    // Play triangle cutout inside bag
    const inPlay = pointInTriangle(x, y, 114, 124, 114, 166, 152, 145);

    if (inBag || inHandle) {
      if (inPlay && inBag) {
        r = 255;
        g = 104;
        b = 72;
      } else {
        r = 255;
        g = 255;
        b = 255;
      }
    }

    // Small sparkle dot top right
    const sparkle = Math.abs(x - 190) + Math.abs(y - 68);
    if (sparkle <= 9) {
      r = 255;
      g = 246;
      b = 180;
    }

    raw[idx] = clamp(r);
    raw[idx + 1] = clamp(g);
    raw[idx + 2] = clamp(b);
    raw[idx + 3] = alphaEdge;
  }
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // RGBA
ihdr[10] = 0;
ihdr[11] = 0;
ihdr[12] = 0;

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const idat = deflateSync(raw, { level: 9 });
const png = Buffer.concat([
  signature,
  chunk('IHDR', ihdr),
  chunk('IDAT', idat),
  chunk('IEND', Buffer.alloc(0)),
]);

const root = dirname(dirname(fileURLToPath(import.meta.url)));
await writeFile(join(root, 'icon.png'), png);
console.log(`Generated icon.png (${png.length} bytes)`);
