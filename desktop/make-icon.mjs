// Generates the app icon (assets/icon.icns) and the menu-bar template image
// (assets/trayTemplate.png / @2x) from code — no binary assets in the repo.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execSync } from 'node:child_process';

const assets = path.join(import.meta.dirname, 'assets');
const iconset = path.join(assets, 'icon.iconset');
fs.mkdirSync(iconset, { recursive: true });

// --- minimal PNG (RGBA) encoder ---------------------------------------------
function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function pngEncode(w, h, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit, RGBA
  const stride = w * 4;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) rgba.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

// --- geometry shared by both icons ------------------------------------------
// Three ascending "signal" bars.
const BARS = [
  { x0: 0.30, x1: 0.405, top: 0.56 },
  { x0: 0.4475, x1: 0.5525, top: 0.44 },
  { x0: 0.595, x1: 0.70, top: 0.32 },
];
const BAR_BOTTOM = 0.72;
function inBar(nx, ny) {
  for (const b of BARS) if (nx >= b.x0 && nx <= b.x1 && ny >= b.top && ny <= BAR_BOTTOM) return true;
  return false;
}
function inRounded(nx, ny, r) {
  if ((nx >= r && nx <= 1 - r) || (ny >= r && ny <= 1 - r)) return true;
  const cx = nx < r ? r : 1 - r;
  const cy = ny < r ? r : 1 - r;
  const dx = nx - cx, dy = ny - cy;
  return dx * dx + dy * dy <= r * r;
}

// Samplers return [r,g,b,a] (0-255).
function appSampler(nx, ny) {
  if (!inRounded(nx, ny, 0.22)) return [0, 0, 0, 0];
  if (inBar(nx, ny)) return [96, 231, 210, 255]; // teal bars
  return [11, 30, 38, 255]; // dark slate background
}
function templateSampler(nx, ny) {
  return inBar(nx, ny) ? [0, 0, 0, 255] : [0, 0, 0, 0]; // black; macOS tints it
}

// 3x supersample for cheap anti-aliasing.
function render(size, sampler) {
  const ss = 3, n = ss * ss;
  const buf = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const p = sampler((x + (sx + 0.5) / ss) / size, (y + (sy + 0.5) / ss) / size);
          r += p[0]; g += p[1]; b += p[2]; a += p[3];
        }
      }
      const o = (y * size + x) * 4;
      buf[o] = Math.round(r / n); buf[o + 1] = Math.round(g / n); buf[o + 2] = Math.round(b / n); buf[o + 3] = Math.round(a / n);
    }
  }
  return pngEncode(size, size, buf);
}

// --- app icon (.icns via iconutil) ------------------------------------------
const sizes = [
  ['icon_16x16', 16], ['icon_16x16@2x', 32],
  ['icon_32x32', 32], ['icon_32x32@2x', 64],
  ['icon_128x128', 128], ['icon_128x128@2x', 256],
  ['icon_256x256', 256], ['icon_256x256@2x', 512],
  ['icon_512x512', 512], ['icon_512x512@2x', 1024],
];
for (const [name, px] of sizes) fs.writeFileSync(path.join(iconset, name + '.png'), render(px, appSampler));
fs.writeFileSync(path.join(assets, 'icon.png'), render(512, appSampler));

try {
  execSync('iconutil -c icns ' + JSON.stringify(iconset) + ' -o ' + JSON.stringify(path.join(assets, 'icon.icns')), { stdio: 'inherit' });
  console.log('  wrote assets/icon.icns');
} catch (e) {
  console.warn('  iconutil failed (' + e.message + ') — packaging will fall back to the default icon');
}

// --- menu-bar template image ------------------------------------------------
fs.writeFileSync(path.join(assets, 'trayTemplate.png'), render(16, templateSampler));
fs.writeFileSync(path.join(assets, 'trayTemplate@2x.png'), render(32, templateSampler));
console.log('  wrote assets/trayTemplate.png (+@2x)');
