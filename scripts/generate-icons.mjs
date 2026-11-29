import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = resolve(here, '..', 'icons');
mkdirSync(outDir, { recursive: true });

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const name = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([name, data])), 0);
  return Buffer.concat([length, name, data, crc]);
}

function distanceToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function makePng(size, scale = 1) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const gold = [224, 186, 84];

  for (let y = 0; y < size; y++) {
    const row = y * (size * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size;
      const v = (y + 0.5) / size;
      const su = 0.5 + (u - 0.5) / scale;
      const sv = 0.5 + (v - 0.5) / scale;
      const dist = Math.hypot(su - 0.5, sv - 0.5);

      const ring = dist > 0.30 && dist < 0.345;
      const bar = su >= 0.415 && su <= 0.45 && sv >= 0.34 && sv <= 0.66;
      const upper = distanceToSegment(su, sv, 0.45, 0.5, 0.60, 0.34) < 0.026;
      const lower = distanceToSegment(su, sv, 0.45, 0.5, 0.60, 0.66) < 0.026;

      const glow = Math.max(0, 1 - Math.hypot(u - 0.5, v - 0.5) * 1.6);
      const color = ring || bar || upper || lower
        ? gold
        : [9 + Math.round(7 * glow), 10 + Math.round(7 * glow), 12 + Math.round(9 * glow)];

      const offset = row + 1 + x * 4;
      raw[offset] = color[0];
      raw[offset + 1] = color[1];
      raw[offset + 2] = color[2];
      raw[offset + 3] = 255;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

writeFileSync(resolve(outDir, 'icon-192.png'), makePng(192));
writeFileSync(resolve(outDir, 'icon-512.png'), makePng(512));
writeFileSync(resolve(outDir, 'icon-maskable-512.png'), makePng(512, 0.78));
writeFileSync(resolve(outDir, 'apple-touch-icon.png'), makePng(180));

console.log('Iconos KAMERA generados en', outDir);
