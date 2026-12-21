#!/usr/bin/env node
import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SIZE = 256;

// Precompute CRC32 table for valid PNG chunk encoding
const crcTable = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  crcTable[i] = c >>> 0;
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function buildRgbaPixels(size) {
  const raw = Buffer.alloc(size * (1 + size * 4));
  const half = size / 2;

  for (let y = 0; y < size; y++) {
    const rowStart = y * (1 + size * 4);
    raw[rowStart] = 0; // filter type 0

    for (let x = 0; x < size; x++) {
      const idx = rowStart + 1 + x * 4;
      const nx = (x - half) / half;
      const ny = (y - half) / half;

      // Rounded square tile mask
      const corner = 0.72;
      const dx = Math.max(Math.abs(nx) - corner, 0);
      const dy = Math.max(Math.abs(ny) - corner, 0);
      const outsideDist = Math.hypot(dx, dy);
      const radius = 0.24;

      if (outsideDist > radius) {
        raw[idx] = 0;
        raw[idx + 1] = 0;
        raw[idx + 2] = 0;
        raw[idx + 3] = 0;
        continue;
      }

      const edgeAlpha = outsideDist > radius - 0.025
        ? Math.max(0, Math.min(1, (radius - outsideDist) / 0.025))
        : 1;

      // Deep slate-emerald gradient background
      const t = (x + y) / (2 * size);
      let r = Math.round(10 + t * 8);
      let g = Math.round(28 + t * 38);
      let b = Math.round(42 + t * 24);

      // Shield silhouette inside tile
      const sx = Math.abs(nx);
      const sy = ny;
      const inShieldTop = sy >= -0.58 && sy <= 0.06 && sx <= 0.46;
      const inShieldBottom = sy > 0.06 && sy <= 0.62 && sx <= 0.46 * (1 - Math.pow((sy - 0.06) / 0.56, 1.35));
      const inShield = inShieldTop || inShieldBottom;

      if (inShield) {
        const innerTop = sy >= -0.50 && sy <= 0.05 && sx <= 0.38;
        const innerBottom = sy > 0.05 && sy <= 0.53 && sx <= 0.38 * (1 - Math.pow((sy - 0.05) / 0.48, 1.35));
        const inInner = innerTop || innerBottom;

        if (!inInner) {
          // Bright emerald shield border
          r = 16;
          g = 185;
          b = 129;
        } else {
          // Inner medical cross + subtle vertical highlight
          const inVerticalBar = sx <= 0.085 && sy >= -0.28 && sy <= 0.24;
          const inHorizontalBar = sx <= 0.24 && sy >= -0.105 && sy <= 0.065;
          if (inVerticalBar || inHorizontalBar) {
            r = 236;
            g = 253;
            b = 245;
          } else {
            r = 12;
            g = 74;
            b = 62;
          }
        }
      }

      raw[idx] = r;
      raw[idx + 1] = g;
      raw[idx + 2] = b;
      raw[idx + 3] = Math.round(edgeAlpha * 255);
    }
  }

  return raw;
}

function encodePng(size) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = deflateSync(buildRgbaPixels(size), { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function encodeIcoFromPng(pngBuffer) {
  // Windows Vista+ supports 256x256 PNG payloads inside ICO containers (width/height = 0 encodes 256)
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: 1 = icon
  header.writeUInt16LE(1, 4); // count: 1 image

  const dirEntry = Buffer.alloc(16);
  dirEntry[0] = 0; // width 256
  dirEntry[1] = 0; // height 256
  dirEntry[2] = 0; // palette colors
  dirEntry[3] = 0; // reserved
  dirEntry.writeUInt16LE(1, 4); // color planes
  dirEntry.writeUInt16LE(32, 6); // bpp
  dirEntry.writeUInt32LE(pngBuffer.length, 8);
  dirEntry.writeUInt32LE(22, 12); // offset = 6 + 16

  return Buffer.concat([header, dirEntry, pngBuffer]);
}

const png = encodePng(SIZE);
const ico = encodeIcoFromPng(png);
writeFileSync(path.join(__dirname, 'icon.png'), png);
writeFileSync(path.join(__dirname, 'icon.ico'), ico);
console.log('Generated desktop/icon.png and desktop/icon.ico');
