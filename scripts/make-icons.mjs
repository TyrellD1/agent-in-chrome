// Draws the extension icon (a purple rounded square with a white cursor) as PNGs, with no dependencies.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const out = process.argv[2] ?? 'extension/icons';
fs.mkdirSync(out, { recursive: true });

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++)
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function png(size, pixel) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = pixel(x, y);
      const i = y * (size * 4 + 1) + 1 + x * 4;
      raw[i] = r; raw[i + 1] = g; raw[i + 2] = b; raw[i + 3] = a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// Shapes in a 0..1 unit square.
function inRoundRect(u, v, r = 0.22) {
  const dx = Math.max(r - u, 0, u - (1 - r));
  const dy = Math.max(r - v, 0, v - (1 - r));
  return dx * dx + dy * dy <= r * r;
}
const cursor = [[0.30, 0.20], [0.76, 0.52], [0.55, 0.57], [0.67, 0.80], [0.58, 0.85], [0.46, 0.62], [0.30, 0.76]];
function inPolygon(u, v, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > v) !== (yj > v) && u < ((xj - xi) * (v - yi)) / (yj - yi) + xi)
      inside = !inside;
  }
  return inside;
}

for (const size of [16, 32, 48, 128]) {
  const ss = 4;
  const data = png(size, (x, y) => {
    let r = 0, g = 0, b = 0, a = 0;
    for (let sy = 0; sy < ss; sy++) {
      for (let sx = 0; sx < ss; sx++) {
        const u = (x + (sx + 0.5) / ss) / size;
        const v = (y + (sy + 0.5) / ss) / size;
        if (!inRoundRect(u, v))
          continue;
        let c;
        if (inPolygon(u, v, cursor))
          c = [255, 255, 255];
        else {
          const t = (u + v) / 2;
          c = [Math.round(124 + (79 - 124) * t), Math.round(58 + (70 - 58) * t), Math.round(237 + (229 - 237) * t)];
        }
        r += c[0]; g += c[1]; b += c[2]; a += 255;
      }
    }
    const n = ss * ss;
    const alpha = a / n;
    return alpha ? [Math.round(r / (a / 255)), Math.round(g / (a / 255)), Math.round(b / (a / 255)), Math.round(alpha)] : [0, 0, 0, 0];
  });
  fs.writeFileSync(path.join(out, `icon-${size}.png`), data);
}
console.log(`icons written to ${out}`);
