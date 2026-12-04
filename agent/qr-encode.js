"use strict";

// Zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, EC Level M, Versions 1..10).
// Covers payloads up to 213 UTF-8 bytes (e.g. otpauth://totp/... URIs and URLs).

const LEVEL_M_SPECS = [
  null,
  { version: 1, size: 21, ecPerBlock: 10, blocks: [[1, 16]], align: [], remainder: 0 },
  { version: 2, size: 25, ecPerBlock: 16, blocks: [[1, 28]], align: [6, 18], remainder: 7 },
  { version: 3, size: 29, ecPerBlock: 26, blocks: [[1, 44]], align: [6, 22], remainder: 7 },
  { version: 4, size: 33, ecPerBlock: 18, blocks: [[2, 32]], align: [6, 26], remainder: 7 },
  { version: 5, size: 37, ecPerBlock: 24, blocks: [[2, 43]], align: [6, 30], remainder: 7 },
  { version: 6, size: 41, ecPerBlock: 16, blocks: [[4, 27]], align: [6, 34], remainder: 7 },
  { version: 7, size: 45, ecPerBlock: 18, blocks: [[4, 31]], align: [6, 22, 38], remainder: 0 },
  { version: 8, size: 49, ecPerBlock: 22, blocks: [[2, 38], [2, 39]], align: [6, 24, 42], remainder: 0 },
  { version: 9, size: 53, ecPerBlock: 22, blocks: [[3, 36], [2, 37]], align: [6, 26, 46], remainder: 0 },
  { version: 10, size: 57, ecPerBlock: 26, blocks: [[4, 43], [1, 44]], align: [6, 28, 50], remainder: 0 },
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function buildRsGenerator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function computeRsRemainder(dataBytes, ecCount) {
  const gen = buildRsGenerator(ecCount);
  const work = new Uint8Array(dataBytes.length + ecCount);
  work.set(dataBytes, 0);
  for (let i = 0; i < dataBytes.length; i += 1) {
    const factor = work[i];
    if (factor === 0) continue;
    for (let j = 0; j < gen.length; j += 1) {
      work[i + j] ^= gfMul(gen[j], factor);
    }
  }
  return Array.from(work.slice(dataBytes.length));
}

function bchFormatBits(mask) {
  // EC M indicator bits = 00
  const data = mask & 0x07;
  let rem = data << 10;
  const poly = 0x537;
  for (let bit = 14; bit >= 10; bit -= 1) {
    if ((rem >>> bit) & 1) rem ^= poly << (bit - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function bchVersionBits(version) {
  let rem = version << 12;
  const poly = 0x1f25;
  for (let bit = 17; bit >= 12; bit -= 1) {
    if ((rem >>> bit) & 1) rem ^= poly << (bit - 12);
  }
  return (version << 12) | rem;
}

function selectSpec(byteLength) {
  for (let v = 1; v < LEVEL_M_SPECS.length; v += 1) {
    const spec = LEVEL_M_SPECS[v];
    const totalDataCw = spec.blocks.reduce((sum, [count, cw]) => sum + count * cw, 0);
    const charCountBits = v <= 9 ? 8 : 16;
    const headerBits = 4 + charCountBits;
    if (headerBits + byteLength * 8 <= totalDataCw * 8) {
      return { spec, totalDataCw, charCountBits };
    }
  }
  throw new Error(`QR payload (${byteLength} bytes) exceeds Version 10 EC-M capacity (213 bytes)`);
}

function encodeDataCodewords(payloadBytes, totalDataCw, charCountBits) {
  const bits = [];
  const pushBits = (val, width) => {
    for (let i = width - 1; i >= 0; i -= 1) {
      bits.push((val >>> i) & 1);
    }
  };
  // Byte mode indicator = 0100
  pushBits(0b0100, 4);
  pushBits(payloadBytes.length, charCountBits);
  for (const b of payloadBytes) pushBits(b, 8);

  const maxBits = totalDataCw * 8;
  const termLen = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < termLen; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j += 1) byte = (byte << 1) | bits[i + j];
    codewords.push(byte);
  }
  let padIdx = 0;
  while (codewords.length < totalDataCw) {
    codewords.push(padIdx % 2 === 0 ? 0xec : 0x11);
    padIdx += 1;
  }
  return codewords;
}

function interleaveBlocks(dataCodewords, spec) {
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (const [count, dataCw] of spec.blocks) {
    for (let i = 0; i < count; i += 1) {
      const slice = dataCodewords.slice(offset, offset + dataCw);
      offset += dataCw;
      dataBlocks.push(slice);
      ecBlocks.push(computeRsRemainder(slice, spec.ecPerBlock));
    }
  }
  const out = [];
  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const blk of dataBlocks) {
      if (i < blk.length) out.push(blk[i]);
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const ec of ecBlocks) {
      out.push(ec[i]);
    }
  }
  return out;
}

function createEmptyGrid(size) {
  const modules = Array.from({ length: size }, () => Array(size).fill(false));
  const reserved = Array.from({ length: size }, () => Array(size).fill(false));
  return { size, modules, reserved };
}

function placeFinder(grid, topRow, leftCol) {
  for (let dr = -1; dr <= 7; dr += 1) {
    for (let dc = -1; dc <= 7; dc += 1) {
      const r = topRow + dr;
      const c = leftCol + dc;
      if (r < 0 || r >= grid.size || c < 0 || c >= grid.size) continue;
      const inOuter = dr === 0 || dr === 6 || dc === 0 || dc === 6;
      const inInner = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
      const inBorder = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
      grid.modules[r][c] = inBorder && (inOuter || inInner);
      grid.reserved[r][c] = true;
    }
  }
}

function placeAlignment(grid, centerRow, centerCol) {
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      if (grid.reserved[centerRow + dr][centerCol + dc]) return;
    }
  }
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
      grid.modules[centerRow + dr][centerCol + dc] = dark;
      grid.reserved[centerRow + dr][centerCol + dc] = true;
    }
  }
}

function setupFunctionPatterns(grid, spec) {
  const s = grid.size;
  placeFinder(grid, 0, 0);
  placeFinder(grid, 0, s - 7);
  placeFinder(grid, s - 7, 0);

  // Place alignment patterns BEFORE timing patterns so centers on row/col 6 (V7+) are never skipped
  const centers = spec.align;
  for (const r of centers) {
    for (const c of centers) {
      placeAlignment(grid, r, c);
    }
  }

  // Timing patterns
  for (let i = 8; i < s - 8; i += 1) {
    const dark = i % 2 === 0;
    if (!grid.reserved[6][i]) {
      grid.modules[6][i] = dark;
      grid.reserved[6][i] = true;
    }
    if (!grid.reserved[i][6]) {
      grid.modules[i][6] = dark;
      grid.reserved[i][6] = true;
    }
  }

  // Dark module & reserved format areas
  grid.modules[s - 8][8] = true;
  grid.reserved[s - 8][8] = true;
  for (let i = 0; i < 9; i += 1) {
    grid.reserved[8][i] = true;
    grid.reserved[i][8] = true;
  }
  for (let i = 0; i < 8; i += 1) {
    grid.reserved[8][s - 1 - i] = true;
    if (i < 7) grid.reserved[s - 1 - i][8] = true;
  }

  // Version info blocks for V >= 7
  if (spec.version >= 7) {
    const vBits = bchVersionBits(spec.version);
    for (let i = 0; i < 18; i += 1) {
      const bit = Boolean((vBits >>> i) & 1);
      const a = Math.floor(i / 3);
      const b = s - 11 + (i % 3);
      grid.modules[a][b] = bit;
      grid.reserved[a][b] = true;
      grid.modules[b][a] = bit;
      grid.reserved[b][a] = true;
    }
  }
}

function placeFormatInfo(grid, mask) {
  const fmt = bchFormatBits(mask);
  const s = grid.size;
  const setFmt = (r, c, bitIdx) => {
    grid.modules[r][c] = Boolean((fmt >>> bitIdx) & 1);
  };
  const topLeftRowCoords = [0, 1, 2, 3, 4, 5, 7, 8];
  for (let i = 0; i < 8; i += 1) {
    const bitIdx = 14 - i;
    setFmt(8, topLeftRowCoords[i], bitIdx);
    if (i < 7) setFmt(s - 1 - i, 8, bitIdx);
    else setFmt(8, s - 8, bitIdx);
  }
  const topLeftColCoords = [7, 5, 4, 3, 2, 1, 0];
  for (let j = 0; j < 7; j += 1) {
    const bitIdx = 6 - j;
    setFmt(topLeftColCoords[j], 8, bitIdx);
    setFmt(8, s - 7 + j, bitIdx);
  }
}

function maskPredicate(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function placeCodewordsZigZag(grid, finalCodewords, remainderBits, mask) {
  const s = grid.size;
  const bits = [];
  for (const cw of finalCodewords) {
    for (let i = 7; i >= 0; i -= 1) bits.push((cw >>> i) & 1);
  }
  for (let i = 0; i < remainderBits; i += 1) bits.push(0);

  let bitIdx = 0;
  let upward = true;
  for (let rightCol = s - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) rightCol = 5;
    for (let step = 0; step < s; step += 1) {
      const r = upward ? s - 1 - step : step;
      for (let dc = 0; dc <= 1; dc += 1) {
        const c = rightCol - dc;
        if (grid.reserved[r][c]) continue;
        const bit = bitIdx < bits.length ? bits[bitIdx++] : 0;
        const invert = maskPredicate(mask, r, c) ? 1 : 0;
        grid.modules[r][c] = Boolean(bit ^ invert);
      }
    }
    upward = !upward;
  }
}

function scorePenalty(modules) {
  const s = modules.length;
  let penalty = 0;

  // Rule 1: 5+ consecutive same color in rows and columns
  const countRuns = (getCell) => {
    for (let a = 0; a < s; a += 1) {
      let runColor = getCell(a, 0);
      let runLen = 1;
      for (let b = 1; b < s; b += 1) {
        const cur = getCell(a, b);
        if (cur === runColor) {
          runLen += 1;
        } else {
          if (runLen >= 5) penalty += 3 + (runLen - 5);
          runColor = cur;
          runLen = 1;
        }
      }
      if (runLen >= 5) penalty += 3 + (runLen - 5);
    }
  };
  countRuns((r, c) => modules[r][c]);
  countRuns((c, r) => modules[r][c]);

  // Rule 2: 2x2 solid blocks
  for (let r = 0; r < s - 1; r += 1) {
    for (let c = 0; c < s - 1; c += 1) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
        penalty += 3;
      }
    }
  }

  // Rule 3: 1:1:3:1:1 finder-like patterns + 4 light modules
  const isPat = (arr) =>
    (arr[0] && !arr[1] && arr[2] && arr[3] && arr[4] && !arr[5] && arr[6] && !arr[7] && !arr[8] && !arr[9] && !arr[10]) ||
    (!arr[0] && !arr[1] && !arr[2] && !arr[3] && arr[4] && !arr[5] && arr[6] && arr[7] && arr[8] && !arr[9] && arr[10]);
  for (let r = 0; r < s; r += 1) {
    for (let c = 0; c <= s - 11; c += 1) {
      const rowWin = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((d) => modules[r][c + d]);
      if (isPat(rowWin)) penalty += 40;
      const colWin = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((d) => modules[c + d][r]);
      if (isPat(colWin)) penalty += 40;
    }
  }

  // Rule 4: Dark/light ratio balance
  let darkCount = 0;
  for (let r = 0; r < s; r += 1) {
    for (let c = 0; c < s; c += 1) {
      if (modules[r][c]) darkCount += 1;
    }
  }
  const pct = (darkCount * 100) / (s * s);
  const k = Math.floor(Math.abs(pct - 50) / 5);
  penalty += k * 10;

  return penalty;
}

function encodeQrMatrix(text) {
  const bytes = Buffer.from(String(text || ""), "utf8");
  const { spec, totalDataCw, charCountBits } = selectSpec(bytes.length);
  const dataCodewords = encodeDataCodewords(bytes, totalDataCw, charCountBits);
  const finalCodewords = interleaveBlocks(dataCodewords, spec);

  let bestMask = 0;
  let bestScore = Infinity;
  let bestModules = null;

  for (let mask = 0; mask < 8; mask += 1) {
    const grid = createEmptyGrid(spec.size);
    setupFunctionPatterns(grid, spec);
    placeCodewordsZigZag(grid, finalCodewords, spec.remainder, mask);
    placeFormatInfo(grid, mask);
    const sc = scorePenalty(grid.modules);
    if (sc < bestScore) {
      bestScore = sc;
      bestMask = mask;
      bestModules = grid.modules;
    }
  }

  return {
    version: spec.version,
    size: spec.size,
    mask: bestMask,
    ecLevel: "M",
    dataCodewords,
    finalCodewords,
    spec,
    modules: bestModules,
  };
}

function renderQrSvg(text, { cellSize = 6, margin = 4 } = {}) {
  const qr = encodeQrMatrix(text);
  const dim = (qr.size + margin * 2) * cellSize;
  const parts = [];
  for (let r = 0; r < qr.size; r += 1) {
    let runStart = -1;
    for (let c = 0; c <= qr.size; c += 1) {
      const dark = c < qr.size ? qr.modules[r][c] : false;
      if (dark && runStart === -1) {
        runStart = c;
      } else if (!dark && runStart !== -1) {
        const x = (runStart + margin) * cellSize;
        const y = (r + margin) * cellSize;
        const w = (c - runStart) * cellSize;
        parts.push(`M${x},${y}h${w}v${cellSize}h-${w}z`);
        runStart = -1;
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="${dim}" height="${dim}" shape-rendering="crispEdges" role="img" aria-label="Authenticator 2FA QR Code"><rect width="100%" height="100%" fill="#ffffff"/><path fill="#000000" d="${parts.join("")}"/></svg>`;
}

function renderQrAscii(text, { margin = 2, ansi = true } = {}) {
  const qr = encodeQrMatrix(text);
  const s = qr.size;
  const total = s + margin * 2;
  const isDark = (r, c) => {
    const mr = r - margin;
    const mc = c - margin;
    if (mr < 0 || mr >= s || mc < 0 || mc >= s) return false;
    return qr.modules[mr][mc];
  };
  const lines = [];
  for (let r = 0; r < total; r += 2) {
    let line = ansi ? "\x1b[30;47m" : "";
    for (let c = 0; c < total; c += 1) {
      const top = isDark(r, c);
      const bot = r + 1 < total ? isDark(r + 1, c) : false;
      if (top && bot) line += "█";
      else if (top && !bot) line += "▀";
      else if (!top && bot) line += "▄";
      else line += " ";
    }
    if (ansi) line += "\x1b[0m";
    lines.push(line);
  }
  return lines.join("\n");
}

module.exports = {
  LEVEL_M_SPECS,
  GF_EXP,
  GF_LOG,
  gfMul,
  computeRsRemainder,
  bchFormatBits,
  bchVersionBits,
  createEmptyGrid,
  setupFunctionPatterns,
  encodeQrMatrix,
  renderQrSvg,
  renderQrAscii,
};
