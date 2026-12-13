// A PNG encoder for the tests: every filter type, any chunk layout.

import { deflateSync } from "node:zlib";
import { crc32 } from "../src/zip.js";

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function paeth(a, b, c) {
  const pa = Math.abs(b - c);
  const pb = Math.abs(a - c);
  const pc = Math.abs(a + b - 2 * c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/**
 * rows: array of Uint8Array scanlines (raw samples, packed, big-endian 16-bit).
 * filters: function y -> filter type. idatSize: bytes per IDAT chunk.
 */
export function encodePng({
  width,
  height,
  colorType,
  bitDepth,
  rows,
  palette,
  trns,
  filters = (y) => y % 5,
  idatSize = 1 << 16,
  extraChunks = [],
}) {
  const bits = CHANNELS[colorType] * bitDepth;
  const bpp = Math.max(1, bits >> 3);
  const rowBytes = Math.ceil((width * bits) / 8);
  const raw = Buffer.alloc(height * (rowBytes + 1));
  let prev = new Uint8Array(rowBytes);
  for (let y = 0; y < height; y++) {
    const line = rows[y];
    const f = filters(y);
    const o = y * (rowBytes + 1);
    raw[o] = f;
    for (let i = 0; i < rowBytes; i++) {
      const a = i >= bpp ? line[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      const pred = [0, a, b, (a + b) >> 1, paeth(a, b, c)][f];
      raw[o + 1 + i] = (line[i] - pred) & 255;
    }
    prev = line;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  const parts = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr)];
  for (const [type, data] of extraChunks) parts.push(chunk(type, data));
  if (palette) parts.push(chunk("PLTE", palette));
  if (trns) parts.push(chunk("tRNS", trns));
  const z = deflateSync(raw);
  for (let i = 0; i < z.length; i += idatSize) parts.push(chunk("IDAT", z.subarray(i, i + idatSize)));
  parts.push(chunk("IEND", Buffer.alloc(0)));
  return new File([Buffer.concat(parts)], "test.png", { type: "image/png" });
}

/** Random scanlines for a given format. */
export function randomRows(width, height, colorType, bitDepth, seed = 1) {
  let state = seed;
  const rand = () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state >> 7;
  };
  const rowBytes = Math.ceil((width * CHANNELS[colorType] * bitDepth) / 8);
  return Array.from({ length: height }, () => Uint8Array.from({ length: rowBytes }, () => rand() & 255));
}
