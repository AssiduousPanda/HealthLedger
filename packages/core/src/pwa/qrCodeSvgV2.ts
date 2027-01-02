/**
 * Zero-dependency ISO/IEC 18004 QR Code encoder & SVG renderer (Byte mode, ECC Level L,
 * Versions 1..20, up to 858 UTF-8 bytes) for HealthLedger 1-QR Companion pairing (`M5b`).
 */

export interface QrCodeMatrix {
  version: number;
  size: number;
  modules: boolean[][];
}

// [totalCodewords, ecPerBlock, g1Blocks, g1DataCw, g2Blocks, g2DataCw] for ECC Level L (ISO/IEC 18004 Table 9)
const LEVEL_L_SPECS: ReadonlyArray<readonly [number, number, number, number, number, number]> = [
  [0, 0, 0, 0, 0, 0], // placeholder for 1-indexing
  [26, 7, 1, 19, 0, 0],
  [44, 10, 1, 34, 0, 0],
  [70, 15, 1, 55, 0, 0],
  [100, 20, 1, 80, 0, 0],
  [134, 26, 1, 108, 0, 0],
  [172, 18, 2, 68, 0, 0],
  [196, 20, 2, 78, 0, 0],
  [242, 24, 2, 97, 0, 0],
  [292, 30, 2, 116, 0, 0],
  [346, 18, 2, 68, 2, 69],
  [404, 20, 4, 81, 0, 0],
  [466, 24, 2, 92, 2, 93],
  [532, 26, 4, 107, 0, 0],
  [581, 30, 3, 115, 1, 116],
  [655, 22, 5, 87, 1, 88],
  [733, 24, 5, 98, 1, 99],
  [815, 28, 1, 107, 5, 108],
  [901, 30, 5, 120, 1, 121],
  [991, 28, 3, 113, 4, 114],
  [1085, 28, 3, 107, 5, 108],
];

const ALIGN_COORDS: ReadonlyArray<readonly number[]> = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
  [6, 26, 48, 70],
  [6, 26, 50, 74],
  [6, 30, 54, 78],
  [6, 30, 56, 82],
  [6, 30, 58, 86],
  [6, 34, 62, 90],
];

function gfMul(a: number, b: number): number {
  let res = 0;
  let x = a;
  let y = b;
  while (y > 0) {
    if (y & 1) res ^= x;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
    y >>= 1;
  }
  return res;
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let gen = new Uint8Array([1]);
  let root = 1;
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(gen.length + 1);
    for (let j = 0; j < gen.length; j++) {
      next[j] ^= gen[j];
      next[j + 1] ^= gfMul(gen[j], root);
    }
    gen = next;
    root = gfMul(root, 2);
  }
  return gen;
}

function rsRemainder(data: Uint8Array, ecLen: number): Uint8Array {
  const gen = rsGeneratorPoly(ecLen);
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    for (let j = 0; j < ecLen; j++) {
      rem[j] ^= gfMul(gen[j + 1], factor);
    }
  }
  return rem;
}

function selectVersion(byteLen: number): number {
  for (let v = 1; v <= 20; v++) {
    const [, , g1b, g1d, g2b, g2d] = LEVEL_L_SPECS[v];
    const dataBytes = g1b * g1d + g2b * g2d;
    const countBits = v <= 9 ? 8 : 16;
    const totalBitsNeeded = 4 + countBits + byteLen * 8;
    if (totalBitsNeeded <= dataBytes * 8) return v;
  }
  throw new RangeError(`QR payload too large (${byteLen} bytes, max 858 bytes for Version 20-L)`);
}

function encodeDataCodewords(bytes: Uint8Array, version: number): Uint8Array {
  const [, , g1b, g1d, g2b, g2d] = LEVEL_L_SPECS[version];
  const dataCap = g1b * g1d + g2b * g2d;
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };

  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (let i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);

  const maxBits = dataCap * 8;
  pushBits(0, Math.min(4, maxBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);

  const out = new Uint8Array(dataCap);
  let pos = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    out[pos++] = b;
  }
  let padToggle = true;
  while (pos < dataCap) {
    out[pos++] = padToggle ? 0xec : 0x11;
    padToggle = !padToggle;
  }
  return out;
}

function buildInterleavedCodewords(data: Uint8Array, version: number): Uint8Array {
  const [totalCw, ecLen, g1b, g1d, g2b, g2d] = LEVEL_L_SPECS[version];
  const blocks: Uint8Array[] = [];
  const eccs: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < g1b; i++) {
    const slice = data.subarray(offset, offset + g1d);
    blocks.push(slice);
    eccs.push(rsRemainder(slice, ecLen));
    offset += g1d;
  }
  for (let i = 0; i < g2b; i++) {
    const slice = data.subarray(offset, offset + g2d);
    blocks.push(slice);
    eccs.push(rsRemainder(slice, ecLen));
    offset += g2d;
  }
  const out = new Uint8Array(totalCw);
  let pos = 0;
  const maxDataLen = Math.max(g1d, g2d);
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of blocks) {
      if (i < blk.length) out[pos++] = blk[i];
    }
  }
  for (let i = 0; i < ecLen; i++) {
    for (const ec of eccs) out[pos++] = ec[i];
  }
  return out;
}

function bchFormatBits(mask: number): number {
  const data = (0b01 << 3) | mask; // ECC Level L = 01
  let d = data << 10;
  while ((d >>> 0) >= 0x400) {
    const shift = Math.floor(Math.log2(d)) - 10;
    d ^= 0x537 << shift;
  }
  return ((data << 10) | d) ^ 0x5412;
}

function bchVersionBits(version: number): number {
  let d = version << 12;
  while ((d >>> 0) >= 0x1000) {
    const shift = Math.floor(Math.log2(d)) - 12;
    d ^= 0x1f25 << shift;
  }
  return (version << 12) | d;
}

function buildFunctionGrid(version: number): {
  size: number;
  modules: boolean[][];
  isFunc: boolean[][];
} {
  const size = 17 + version * 4;
  const modules: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false));
  const isFunc: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false));
  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    modules[r][c] = dark;
    isFunc[r][c] = true;
  };
  const placeFinder = (tr: number, tc: number) => {
    for (let dy = -1; dy <= 7; dy++) {
      for (let dx = -1; dx <= 7; dx++) {
        const inside = dx >= 0 && dx <= 6 && dy >= 0 && dy <= 6;
        const border = dx === 0 || dx === 6 || dy === 0 || dy === 6;
        const center = dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4;
        setFunc(tr + dy, tc + dx, inside && (border || center));
      }
    }
  };
  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }
  setFunc(size - 8, 8, true); // dark module

  const coords = ALIGN_COORDS[version];
  for (const r of coords) {
    for (const c of coords) {
      if (isFunc[r][c]) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy));
          setFunc(r + dy, c + dx, dist !== 1);
        }
      }
    }
  }

  // Reserve format info cells
  for (let i = 0; i <= 8; i++) {
    if (!isFunc[8][i]) setFunc(8, i, false);
    if (!isFunc[i][8]) setFunc(i, 8, false);
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, size - 1 - i, false);
    if (i < 7) setFunc(size - 1 - i, 8, false);
  }

  // Version info (V >= 7)
  if (version >= 7) {
    const bits = bchVersionBits(version);
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(a, b, dark);
      setFunc(b, a, dark);
    }
  }
  return { size, modules, isFunc };
}

function drawFormatBits(modules: boolean[][], size: number, mask: number): void {
  const bits = bchFormatBits(mask);
  const bit = (i: number) => ((bits >>> i) & 1) === 1;
  for (let i = 0; i <= 5; i++) modules[8][i] = bit(i);
  modules[8][7] = bit(6);
  modules[8][8] = bit(7);
  modules[7][8] = bit(8);
  for (let i = 9; i < 15; i++) modules[14 - i][8] = bit(i);
  for (let i = 0; i < 8; i++) modules[size - 1 - i][8] = bit(i);
  for (let i = 8; i < 15; i++) modules[8][size - 15 + i] = bit(i);
}

function maskMatches(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function penaltyScore(modules: boolean[][], size: number): number {
  let score = 0;
  const evalLine = (getCell: (i: number) => boolean) => {
    let run = 1;
    let prev = getCell(0);
    for (let i = 1; i < size; i++) {
      const cur = getCell(i);
      if (cur === prev) {
        run += 1;
      } else {
        if (run >= 5) score += 3 + (run - 5);
        run = 1;
        prev = cur;
      }
    }
    if (run >= 5) score += 3 + (run - 5);
  };
  for (let i = 0; i < size; i++) {
    evalLine((c) => modules[i][c]);
    evalLine((r) => modules[r][i]);
  }
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r][c];
      if (modules[r][c + 1] === v && modules[r + 1][c] === v && modules[r + 1][c + 1] === v) {
        score += 3;
      }
    }
  }
  return score;
}

export function encodeQrCodeMatrixV2(text: string): QrCodeMatrix {
  const bytes = new TextEncoder().encode(text);
  const version = selectVersion(bytes.length);
  const data = encodeDataCodewords(bytes, version);
  const codewords = buildInterleavedCodewords(data, version);
  const { size, modules: base, isFunc } = buildFunctionGrid(version);

  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let right = size - 1;
  while (right >= 1) {
    if (right === 6) right -= 1;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        const upward = ((right + 1) & 2) === 0;
        const r = upward ? size - 1 - vert : vert;
        if (!isFunc[r][c] && bitIdx < totalBits) {
          const cw = codewords[bitIdx >>> 3];
          base[r][c] = ((cw >>> (7 - (bitIdx & 7))) & 1) === 1;
          bitIdx += 1;
        }
      }
    }
    right -= 2;
  }

  let bestMask = 0;
  let bestScore = Number.POSITIVE_INFINITY;
  let bestGrid = base;
  for (let m = 0; m < 8; m++) {
    const candidate = base.map((row, r) =>
      row.map((val, c) => (isFunc[r][c] ? val : maskMatches(m, r, c) ? !val : val)),
    );
    drawFormatBits(candidate, size, m);
    const score = penaltyScore(candidate, size);
    if (score < bestScore) {
      bestScore = score;
      bestMask = m;
      bestGrid = candidate;
    }
  }
  drawFormatBits(bestGrid, size, bestMask);
  return { version, size, modules: bestGrid };
}

export function renderQrCodeSvgV2(
  text: string,
  opts?: { quietZone?: number; fgColor?: string; bgColor?: string; pixelSize?: number },
): string {
  const { size, modules } = encodeQrCodeMatrixV2(text);
  const border = opts?.quietZone ?? 4;
  const dim = size + border * 2;
  const fg = opts?.fgColor ?? '#000000';
  const bg = opts?.bgColor ?? '#ffffff';
  const px = opts?.pixelSize ?? 220;

  const paths: string[] = [];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) paths.push(`M${c + border},${r + border}h1v1h-1z`);
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="${px}" height="${px}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="${bg}"/><path d="${paths.join('')}" fill="${fg}"/></svg>`;
}
