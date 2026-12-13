#!/usr/bin/env node
// Copyright 2026 Dale Phurrough
// SPDX-License-Identifier: Apache-2.0
//
// Generates the extension icon PNGs with no dependencies: a white house with a
// plug cut out of it, on a teal rounded square. Shapes are signed-distance
// functions in a unit square (y down), rendered with 8x8 supersampling.
// Usage: node scripts/make-icon.js   (writes icon.png and assets/icon-*.png)
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ROOT = path.join(__dirname, '..');
const TOP = [20, 184, 166];    // #14B8A6
const BOTTOM = [15, 118, 110]; // #0F766E
const WHITE = [255, 255, 255];

// ---- signed-distance helpers (negative = inside) ----
function sdRoundRect(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - hw + r;
  const qy = Math.abs(py - cy) - hh + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function sdPolygon(px, py, pts) {
  let d = Infinity;
  let sign = 1;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [ax, ay] = pts[j];
    const [bx, by] = pts[i];
    const ex = bx - ax, ey = by - ay;
    const wx = px - ax, wy = py - ay;
    const t = Math.max(0, Math.min(1, (wx * ex + wy * ey) / (ex * ex + ey * ey)));
    d = Math.min(d, Math.hypot(wx - ex * t, wy - ey * t));
    const c1 = py >= ay, c2 = py < by, c3 = ex * wy > ey * wx;
    if ((c1 && c2 && c3) || (!c1 && !c2 && !c3)) sign = -sign;
  }
  return sign * d;
}

// ---- the design ----
const ROUND = 0.03; // corner rounding of the house
const HOUSE = [
  [0.5, 0.18], [0.84, 0.47], [0.75, 0.47], [0.75, 0.81],
  [0.25, 0.81], [0.25, 0.47], [0.16, 0.47],
];

const inBackground = (x, y) => sdRoundRect(x, y, 0.5, 0.5, 0.5, 0.5, 0.22) <= 0;
const inHouse = (x, y) => sdPolygon(x, y, HOUSE) - ROUND <= 0;
const inPlug = (x, y) =>
  sdRoundRect(x, y, 0.5, 0.635, 0.105, 0.07, 0.035) <= 0 ||        // plug body
  sdRoundRect(x, y, 0.445, 0.535, 0.019, 0.05, 0.012) <= 0 ||      // left prong
  sdRoundRect(x, y, 0.555, 0.535, 0.019, 0.05, 0.012) <= 0 ||      // right prong
  sdRoundRect(x, y, 0.5, 0.79, 0.022, 0.1, 0.0) <= 0;              // cord through the floor

function sample(x, y) {
  if (!inBackground(x, y)) return null;
  if (inHouse(x, y) && !inPlug(x, y)) return WHITE;
  return TOP.map((c, i) => c + (BOTTOM[i] - c) * y);
}

// ---- rasterize ----
function render(size, ss = 8) {
  const rgba = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const c = sample((px + (sx + 0.5) / ss) / size, (py + (sy + 0.5) / ss) / size);
          if (c) { r += c[0]; g += c[1]; b += c[2]; a++; }
        }
      }
      const o = (py * size + px) * 4;
      if (a) {
        rgba[o] = Math.round(r / a);
        rgba[o + 1] = Math.round(g / a);
        rgba[o + 2] = Math.round(b / a);
        rgba[o + 3] = Math.round((a / (ss * ss)) * 255);
      }
    }
  }
  return rgba;
}

// ---- minimal PNG encoder (8-bit RGBA, no interlace) ----
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function encodePNG(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // color type RGBA
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---- write files ----
fs.mkdirSync(path.join(ROOT, 'assets'), { recursive: true });
for (const size of [16, 32, 48, 64, 128, 256, 512]) {
  const png = encodePNG(size, render(size));
  const file = size === 512 ? path.join(ROOT, 'icon.png') : path.join(ROOT, 'assets', `icon-${size}.png`);
  fs.writeFileSync(file, png);
  console.log(`${path.relative(ROOT, file)} (${png.length} bytes)`);
}
