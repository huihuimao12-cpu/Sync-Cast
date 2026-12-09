/**
 * Zero-dependency ISO/IEC 18004 QR Code SVG generator (Byte mode, ECC Level M, Versions 1-10).
 * Removes the runtime requirement on Python `qrcode` so SyncCast displays invite QR codes
 * out-of-the-box with Node.js alone.
 */

// Version 1..10 tables for ECC Level M:
// [totalCodewords, ecCodewordsPerBlock, group1Blocks, group1DataCws, group2Blocks, group2DataCws]
const VERSION_M_TABLE = [
  null,
  [26, 10, 1, 16, 0, 0],     // V1  (21x21, max 14 bytes)
  [44, 16, 1, 28, 0, 0],     // V2  (25x25, max 26 bytes)
  [70, 26, 1, 44, 0, 0],     // V3  (29x29, max 42 bytes)
  [100, 18, 2, 32, 0, 0],    // V4  (33x33, max 62 bytes)
  [134, 24, 2, 43, 0, 0],    // V5  (37x37, max 84 bytes)
  [172, 16, 4, 27, 0, 0],    // V6  (41x41, max 106 bytes)
  [196, 18, 4, 31, 0, 0],    // V7  (45x45, max 122 bytes)
  [242, 22, 2, 38, 2, 39],   // V8  (49x49, max 152 bytes)
  [292, 22, 3, 36, 2, 37],   // V9  (53x53, max 180 bytes)
  [346, 26, 4, 43, 1, 44],   // V10 (57x57, max 213 bytes)
];

const ALIGNMENT_CENTERS = [
  null,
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
];

// GF(256) with primitive polynomial 0x11d (x^8 + x^4 + x^3 + x^2 + 1)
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

function rsGeneratorPoly(degree) {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j += 1) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

function chooseVersion(byteLen) {
  for (let v = 1; v < VERSION_M_TABLE.length; v += 1) {
    const [, , g1b, g1d, g2b, g2d] = VERSION_M_TABLE[v];
    const totalDataCws = g1b * g1d + g2b * g2d;
    const countBits = v <= 9 ? 8 : 16;
    const headerBits = 4 + countBits;
    const capacityBytes = Math.floor((totalDataCws * 8 - headerBits) / 8);
    if (byteLen <= capacityBytes) {
      return v;
    }
  }
  throw new Error(`QR payload too long (${byteLen} bytes, max 213 bytes)`);
}

function buildDataCodewords(bytes, version) {
  const [, , g1b, g1d, g2b, g2d] = VERSION_M_TABLE[version];
  const totalDataCws = g1b * g1d + g2b * g2d;
  const totalDataBits = totalDataCws * 8;
  const bits = [];

  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i -= 1) {
      bits.push((val >>> i) & 1);
    }
  };

  // Mode indicator: Byte mode = 0100
  pushBits(0b0100, 4);
  // Character count indicator (8 bits for V1-9, 16 bits for V10)
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  // Payload bytes
  for (let i = 0; i < bytes.length; i += 1) {
    pushBits(bytes[i], 8);
  }
  // Terminator (up to 4 zero bits)
  const termLen = Math.min(4, totalDataBits - bits.length);
  pushBits(0, termLen);
  // Pad to byte boundary
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }
  // Convert to bytes
  const codewords = new Uint8Array(totalDataCws);
  let idx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j += 1) {
      b = (b << 1) | bits[i + j];
    }
    codewords[idx++] = b;
  }
  // Pad codewords alternating 0xEC, 0x11
  const padBytes = [0xec, 0x11];
  let p = 0;
  while (idx < totalDataCws) {
    codewords[idx++] = padBytes[p & 1];
    p += 1;
  }
  return codewords;
}

function interleaveBlocks(dataCodewords, version) {
  const [totalCws, ecPerBlock, g1b, g1d, g2b, g2d] = VERSION_M_TABLE[version];
  const blocks = [];
  const eccBlocks = [];
  let offset = 0;

  for (let i = 0; i < g1b; i += 1) {
    const blk = dataCodewords.subarray(offset, offset + g1d);
    offset += g1d;
    blocks.push(blk);
    eccBlocks.push(rsComputeEcc(blk, ecPerBlock));
  }
  for (let i = 0; i < g2b; i += 1) {
    const blk = dataCodewords.subarray(offset, offset + g2d);
    offset += g2d;
    blocks.push(blk);
    eccBlocks.push(rsComputeEcc(blk, ecPerBlock));
  }

  const out = new Uint8Array(totalCws);
  let pos = 0;
  const maxDataLen = Math.max(g1d, g2d);
  for (let col = 0; col < maxDataLen; col += 1) {
    for (let b = 0; b < blocks.length; b += 1) {
      if (col < blocks[b].length) {
        out[pos++] = blocks[b][col];
      }
    }
  }
  for (let col = 0; col < ecPerBlock; col += 1) {
    for (let b = 0; b < eccBlocks.length; b += 1) {
      out[pos++] = eccBlocks[b][col];
    }
  }
  return out;
}

function computeFormatBits(maskId) {
  // ECC Level M format indicator = 00
  const data = (0b00 << 3) | (maskId & 0x7);
  let rem = data << 10;
  const poly = 0b10100110111;
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >>> i) & 1) {
      rem ^= poly << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0b101010000010010;
}

function computeVersionBits(version) {
  let rem = version << 12;
  const poly = 0b1111100100101;
  for (let i = 17; i >= 12; i -= 1) {
    if ((rem >>> i) & 1) {
      rem ^= poly << (i - 12);
    }
  }
  return (version << 12) | rem;
}

function createBaseMatrix(version) {
  const size = version * 4 + 17;
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunc = (r, c, dark) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      modules[r][c] = dark ? 1 : 0;
      isFunc[r][c] = 1;
    }
  };

  // Finder patterns + separators
  const drawFinder = (top, left) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        const dark = dist !== 2 && dist !== 4;
        setFunc(r, c, dark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Alignment patterns
  const centers = ALIGNMENT_CENTERS[version];
  for (const r of centers) {
    for (const c of centers) {
      if (isFunc[r][c]) continue;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(r + dr, c + dc, dist !== 1);
        }
      }
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Dark module
  setFunc(size - 8, 8, true);

  // Reserve format info areas
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i += 1) {
    setFunc(8, size - 1 - i, false);
  }
  for (let i = 0; i < 7; i += 1) {
    setFunc(size - 1 - i, 8, false);
  }

  // Version info (V7+)
  if (version >= 7) {
    const vBits = computeVersionBits(version);
    for (let i = 0; i < 18; i += 1) {
      const bit = ((vBits >>> i) & 1) === 1;
      const r = Math.floor(i / 3);
      const c = size - 11 + (i % 3);
      setFunc(r, c, bit);
      setFunc(c, r, bit);
    }
  }

  return { size, modules, isFunc };
}

function placeDataBits(modules, isFunc, codewords) {
  const size = modules.length;
  const totalBits = codewords.length * 8;
  let bitIdx = 0;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx += 1) {
        const c = right - dx;
        if (isFunc[r][c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
          bitIdx += 1;
        }
        modules[r][c] = bit;
      }
    }
    upward = !upward;
  }
}

function maskPredicate(maskId, r, c) {
  switch (maskId) {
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

function applyFormatBits(modules, maskId) {
  const size = modules.length;
  const bits = computeFormatBits(maskId);
  const b = (i) => (bits >>> i) & 1;

  // Top-left horizontal & vertical
  for (let i = 0; i <= 5; i += 1) modules[8][i] = b(14 - i);
  modules[8][7] = b(8);
  modules[8][8] = b(7);
  modules[7][8] = b(6);
  for (let i = 0; i <= 5; i += 1) modules[5 - i][8] = b(5 - i);

  // Bottom-left vertical & top-right horizontal
  for (let i = 0; i <= 6; i += 1) modules[size - 1 - i][8] = b(14 - i);
  for (let i = 0; i <= 7; i += 1) modules[8][size - 8 + i] = b(7 - i);
}

function computePenalty(modules) {
  const size = modules.length;
  let penalty = 0;

  // Rule 1: adjacent modules in row/column
  for (let r = 0; r < size; r += 1) {
    let runVal = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c += 1) {
      if (modules[r][c] === runVal) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runVal = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c += 1) {
    let runVal = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r += 1) {
      if (modules[r][c] === runVal) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runVal = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
        penalty += 3;
      }
    }
  }

  // Rule 3: finder-like patterns 10111010000 or 00001011101
  const matchFinderPattern = (getVal) => {
    let count = 0;
    for (let i = 0; i <= size - 11; i += 1) {
      const p1 =
        getVal(i) === 1 && getVal(i + 1) === 0 && getVal(i + 2) === 1 && getVal(i + 3) === 1 &&
        getVal(i + 4) === 1 && getVal(i + 5) === 0 && getVal(i + 6) === 1 && getVal(i + 7) === 0 &&
        getVal(i + 8) === 0 && getVal(i + 9) === 0 && getVal(i + 10) === 0;
      const p2 =
        getVal(i) === 0 && getVal(i + 1) === 0 && getVal(i + 2) === 0 && getVal(i + 3) === 0 &&
        getVal(i + 4) === 1 && getVal(i + 5) === 0 && getVal(i + 6) === 1 && getVal(i + 7) === 1 &&
        getVal(i + 8) === 1 && getVal(i + 9) === 0 && getVal(i + 10) === 1;
      if (p1 || p2) count += 1;
    }
    return count;
  };
  for (let r = 0; r < size; r += 1) {
    penalty += 40 * matchFinderPattern((c) => modules[r][c]);
  }
  for (let c = 0; c < size; c += 1) {
    penalty += 40 * matchFinderPattern((r) => modules[r][c]);
  }

  // Rule 4: balance of dark modules
  let darkCount = 0;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r][c]) darkCount += 1;
    }
  }
  const total = size * size;
  const k = Math.floor(Math.abs(darkCount * 20 - total * 10) / total);
  penalty += k * 10;

  return penalty;
}

export function encodeQrMatrix(text) {
  const bytes = new TextEncoder().encode(String(text || ''));
  if (bytes.length === 0) {
    throw new Error('QR text cannot be empty');
  }
  const version = chooseVersion(bytes.length);
  const dataCws = buildDataCodewords(bytes, version);
  const finalCws = interleaveBlocks(dataCws, version);
  const { size, modules, isFunc } = createBaseMatrix(version);
  placeDataBits(modules, isFunc, finalCws);

  let bestMask = 0;
  let bestScore = Infinity;
  let bestMatrix = null;

  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = modules.map((row) => new Uint8Array(row));
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        if (!isFunc[r][c] && maskPredicate(mask, r, c)) {
          candidate[r][c] ^= 1;
        }
      }
    }
    applyFormatBits(candidate, mask);
    const score = computePenalty(candidate);
    if (score < bestScore) {
      bestScore = score;
      bestMask = mask;
      bestMatrix = candidate;
    }
  }

  return { version, mask: bestMask, size, modules: bestMatrix };
}

export function generateQrSvgPure(text, { quietZone = 2 } = {}) {
  const { size, modules } = encodeQrMatrix(text);
  const dim = size + quietZone * 2;
  const parts = [];
  for (let r = 0; r < size; r += 1) {
    let c = 0;
    while (c < size) {
      if (!modules[r][c]) {
        c += 1;
        continue;
      }
      const start = c;
      while (c < size && modules[r][c]) c += 1;
      const runLen = c - start;
      parts.push(`M${start + quietZone},${r + quietZone}h${runLen}v1h-${runLen}z`);
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges">` +
    `<rect width="100%" height="100%" fill="#ffffff"/>` +
    `<path fill="#18182b" d="${parts.join('')}"/>` +
    `</svg>`
  );
}
