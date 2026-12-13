// Image decoding and resampling. Pure functions over Blob/File, no DOM: runs in the
// worker and under Node (tests).
//
// Large PNG files are decoded as a stream (native inflate, then unfiltered row by row),
// so memory stays proportional to the output, not to the image: a 20000 x 16000 PNG
// never exists in memory as a whole. Other formats go through the browser's decoder.

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const DEPTHS = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
const COLOR_NAMES = { 0: "grey", 2: "RGB", 3: "palette", 4: "grey + alpha", 6: "RGBA" };

export class FormatError extends Error {}

function chunkType(bytes, at) {
  return String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
}

async function bytesOf(blob, start, end) {
  return new Uint8Array(await blob.slice(start, end).arrayBuffer());
}

/** Read a PNG header up to its first IDAT chunk. Returns null if the file is not a PNG. */
export async function readPngHeader(file) {
  const signature = await bytesOf(file, 0, 8);
  if (signature.length < 8 || PNG_SIGNATURE.some((b, i) => signature[i] !== b)) return null;
  const header = { palette: null, trns: null };
  let offset = 8;
  while (offset + 8 <= file.size) {
    const head = await bytesOf(file, offset, offset + 8);
    const length = new DataView(head.buffer).getUint32(0);
    const type = chunkType(head, 4);
    if (type === "IDAT") {
      if (header.width === undefined) throw new FormatError("PNG without IHDR chunk");
      header.idatOffset = offset;
      return header;
    }
    if (type === "IEND") break;
    if (type === "IHDR" || type === "PLTE" || type === "tRNS") {
      const data = await bytesOf(file, offset + 8, offset + 8 + length);
      if (type === "IHDR") {
        const view = new DataView(data.buffer);
        Object.assign(header, {
          width: view.getUint32(0),
          height: view.getUint32(4),
          bitDepth: data[8],
          colorType: data[9],
          interlaced: data[12] !== 0,
        });
        const depths = DEPTHS[header.colorType];
        if (!depths || !depths.includes(header.bitDepth) || data[10] !== 0 || data[11] !== 0) {
          throw new FormatError(
            `unsupported PNG (colour type ${header.colorType}, ${header.bitDepth} bits)`,
          );
        }
        const bits = CHANNELS[header.colorType] * header.bitDepth;
        header.rowBytes = Math.ceil((header.width * bits) / 8);
        header.bytesPerPixel = Math.max(1, bits >> 3);
      } else if (type === "PLTE") {
        header.palette = data;
      } else {
        header.trns = data;
      }
    }
    offset += 12 + length;
  }
  throw new FormatError("PNG without image data");
}

/** A stream of the concatenated IDAT payloads, starting at the first IDAT chunk. */
function idatStream(file, offset) {
  const head = new Uint8Array(8);
  let state = "head";
  let filled = 0;
  let remaining = 0;
  let isIdat = false;
  return file
    .slice(offset)
    .stream()
    .pipeThrough(
      new TransformStream({
        transform(chunk, controller) {
          let i = 0;
          while (i < chunk.length && state !== "end") {
            if (state === "head") {
              const n = Math.min(8 - filled, chunk.length - i);
              head.set(chunk.subarray(i, i + n), filled);
              filled += n;
              i += n;
              if (filled < 8) break;
              filled = 0;
              remaining = new DataView(head.buffer).getUint32(0);
              const type = chunkType(head, 4);
              if (type === "IEND") {
                state = "end";
                break;
              }
              isIdat = type === "IDAT";
              state = "data";
            }
            if (state === "data") {
              const n = Math.min(remaining, chunk.length - i);
              if (isIdat && n > 0) controller.enqueue(chunk.slice(i, i + n));
              i += n;
              remaining -= n;
              if (remaining > 0) break;
              state = "crc";
              remaining = 4;
            }
            if (state === "crc") {
              const n = Math.min(remaining, chunk.length - i);
              i += n;
              remaining -= n;
              if (remaining === 0) state = "head";
            }
          }
        },
      }),
    );
}

/** Undo the PNG filter of one scanline. `cur` and `prev` hold the filter byte at index 0. */
function unfilter(cur, prev, bpp, n) {
  switch (cur[0]) {
    case 0:
      return;
    case 1:
      for (let i = 1 + bpp; i <= n; i++) cur[i] += cur[i - bpp];
      return;
    case 2:
      for (let i = 1; i <= n; i++) cur[i] += prev[i];
      return;
    case 3:
      for (let i = 1; i <= bpp; i++) cur[i] += prev[i] >> 1;
      for (let i = 1 + bpp; i <= n; i++) cur[i] += (cur[i - bpp] + prev[i]) >> 1;
      return;
    case 4:
      for (let i = 1; i <= bpp; i++) cur[i] += prev[i];
      for (let i = 1 + bpp; i <= n; i++) {
        const a = cur[i - bpp];
        const b = prev[i];
        const c = prev[i - bpp];
        const pa = Math.abs(b - c);
        const pb = Math.abs(a - c);
        const pc = Math.abs(a + b - 2 * c);
        cur[i] += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      return;
    default:
      throw new FormatError(`corrupt PNG: unknown filter ${cur[0]}`);
  }
}

/**
 * Decode the scanlines of a non-interlaced PNG, calling onRow(y, bytes) for y < yEnd.
 * `bytes` is reused between calls. Stops reading the file once yEnd is reached.
 */
export async function decodePngRows(file, header, onRow, yEnd = header.height) {
  const { rowBytes, bytesPerPixel } = header;
  const stride = rowBytes + 1;
  let cur = new Uint8Array(stride);
  let prev = new Uint8Array(stride);
  const reader = idatStream(file, header.idatOffset)
    .pipeThrough(new DecompressionStream("deflate"))
    .getReader();
  let filled = 0;
  let y = 0;
  try {
    while (y < yEnd) {
      const { value, done } = await reader.read();
      if (done) break;
      let i = 0;
      while (i < value.length && y < yEnd) {
        const n = Math.min(stride - filled, value.length - i);
        cur.set(value.subarray(i, i + n), filled);
        filled += n;
        i += n;
        if (filled === stride) {
          unfilter(cur, prev, bytesPerPixel, rowBytes);
          onRow(y, cur.subarray(1));
          [cur, prev] = [prev, cur];
          filled = 0;
          y++;
        }
      }
    }
  } catch (err) {
    if (err instanceof FormatError) throw err;
    throw new FormatError(`corrupt PNG: ${err.message}`);
  } finally {
    reader.cancel().catch(() => {});
  }
  if (y < yEnd) throw new FormatError(`truncated PNG: ${y} of ${header.height} rows`);
}

export function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

export function linearToSrgb8(l) {
  const c = l <= 0.0031308 ? 12.92 * l : 1.055 * l ** (1 / 2.4) - 0.055;
  return Math.round(Math.min(1, Math.max(0, c)) * 255);
}

/**
 * A function (line, x0, x1, out) writing pixels x0..x1-1 of a decoded scanline into
 * `out` as linear-light RGB premultiplied by alpha, 3 floats per pixel. Colour profiles
 * are ignored: samples are taken as sRGB.
 */
export function makeConverter({ colorType, bitDepth, palette, trns }) {
  const max = 2 ** bitDepth - 1;
  const lut = new Float32Array(max + 1);
  for (let v = 0; v <= max; v++) lut[v] = srgbToLinear(v / max);
  const key16 = (k) => (trns ? (trns[2 * k] << 8) | trns[2 * k + 1] : -1);
  // sample getter for 8 and 16 bits; `s` counts samples from the start of the line
  const get = bitDepth === 16 ? (line, s) => (line[2 * s] << 8) | line[2 * s + 1] : (line, s) => line[s];
  // index getter for 1, 2, 4 and 8 bits per pixel (grey and palette)
  const shift0 = 8 - bitDepth;
  const index =
    bitDepth === 16
      ? get
      : (line, x) => (line[(x * bitDepth) >> 3] >> (shift0 - ((x * bitDepth) & 7))) & max;

  switch (colorType) {
    case 0: {
      const key = key16(0);
      return (line, x0, x1, out) => {
        for (let x = x0, o = 0; x < x1; x++, o += 3) {
          const v = index(line, x);
          out[o] = out[o + 1] = out[o + 2] = v === key ? 0 : lut[v];
        }
      };
    }
    case 2: {
      const [kr, kg, kb] = [key16(0), key16(1), key16(2)];
      return (line, x0, x1, out) => {
        for (let x = x0, o = 0, s = 3 * x0; x < x1; x++, o += 3, s += 3) {
          const r = get(line, s);
          const g = get(line, s + 1);
          const b = get(line, s + 2);
          const hidden = r === kr && g === kg && b === kb;
          out[o] = hidden ? 0 : lut[r];
          out[o + 1] = hidden ? 0 : lut[g];
          out[o + 2] = hidden ? 0 : lut[b];
        }
      };
    }
    case 3: {
      if (!palette) throw new FormatError("palette PNG without PLTE chunk");
      const colors = new Float32Array(256 * 3);
      for (let k = 0; k < palette.length / 3; k++) {
        const a = trns && k < trns.length ? trns[k] / 255 : 1;
        for (let c = 0; c < 3; c++) colors[3 * k + c] = srgbToLinear(palette[3 * k + c] / 255) * a;
      }
      return (line, x0, x1, out) => {
        for (let x = x0, o = 0; x < x1; x++, o += 3) {
          const p = 3 * index(line, x);
          out[o] = colors[p];
          out[o + 1] = colors[p + 1];
          out[o + 2] = colors[p + 2];
        }
      };
    }
    case 4:
      return (line, x0, x1, out) => {
        for (let x = x0, o = 0, s = 2 * x0; x < x1; x++, o += 3, s += 2) {
          out[o] = out[o + 1] = out[o + 2] = (lut[get(line, s)] * get(line, s + 1)) / max;
        }
      };
    case 6:
      return (line, x0, x1, out) => {
        for (let x = x0, o = 0, s = 4 * x0; x < x1; x++, o += 3, s += 4) {
          const a = get(line, s + 3) / max;
          out[o] = lut[get(line, s)] * a;
          out[o + 1] = lut[get(line, s + 1)] * a;
          out[o + 2] = lut[get(line, s + 2)] * a;
        }
      };
    default:
      throw new FormatError(`unsupported colour type ${colorType}`);
  }
}

function progressReporter(onProgress) {
  let last = 0;
  return (fraction) => {
    const now = performance.now();
    if (now - last > 100 || fraction >= 1) {
      last = now;
      onProgress(Math.min(1, fraction));
    }
  };
}

/** A streamed PNG: rows are decoded from the top every time they are read. */
export function pngSource(file, header) {
  return {
    info: {
      width: header.width,
      height: header.height,
      description: `PNG, ${header.bitDepth}-bit ${COLOR_NAMES[header.colorType]}`,
      streamed: true,
    },
    header,
    async readRows(y0, y1, onRow, onProgress = () => {}) {
      const report = progressReporter(onProgress);
      await decodePngRows(
        file,
        header,
        (y, line) => {
          if (y >= y0) onRow(y, line);
          if ((y & 31) === 0) report(y / y1);
        },
        y1,
      );
      report(1);
    },
  };
}

/** An image decoded by the browser (JPEG, WebP, interlaced PNG...), read in strips. */
export function bitmapSource(bitmap, description) {
  const { width, height } = bitmap;
  return {
    info: { width, height, description, streamed: false },
    header: { colorType: 6, bitDepth: 8 },
    async readRows(y0, y1, onRow, onProgress = () => {}) {
      const report = progressReporter(onProgress);
      const strip = Math.max(1, Math.min(256, Math.floor(2 ** 24 / width)));
      const canvas = new OffscreenCanvas(width, strip);
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      for (let y = y0; y < y1; y += strip) {
        const rows = Math.min(strip, y1 - y);
        ctx.clearRect(0, 0, width, strip);
        ctx.drawImage(bitmap, 0, -y);
        const data = ctx.getImageData(0, 0, width, rows).data;
        for (let r = 0; r < rows; r++) {
          onRow(y + r, new Uint8Array(data.buffer, r * width * 4, width * 4));
        }
        report((y + rows - y0) / (y1 - y0));
      }
    },
  };
}

/** Open any image: PNG files are streamed, the rest go through createImageBitmap. */
export async function openSource(file) {
  const header = await readPngHeader(file);
  if (header && !header.interlaced) return pngSource(file, header);
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new FormatError(
      header
        ? "this interlaced PNG is too large for the browser's decoder: save it as a non-interlaced PNG"
        : "the browser cannot decode this file (too large, or not an image): save it as a PNG",
    );
  }
  const type = header ? "interlaced PNG" : file.type.replace("image/", "").toUpperCase() || "image";
  return bitmapSource(bitmap, `${type}, decoded by the browser`);
}

/** Half-open range [k0, k1) of integers k with lo <= f0 + df * k <= hi, within [k0, k1). */
function clipRange(f0, df, lo, hi, k0, k1) {
  if (df === 0) return f0 >= lo && f0 <= hi ? [k0, k1] : [0, 0];
  let a = (lo - f0) / df;
  let b = (hi - f0) / df;
  if (a > b) [a, b] = [b, a];
  return [Math.max(k0, Math.ceil(a)), Math.min(k1, Math.floor(b) + 1)];
}

/**
 * Resample a rotated rectangle of the source into an outW x outH image.
 *
 * The rectangle is centred on (cx, cy) in source pixels (y down), its width is `width`
 * source pixels, its height follows from the output aspect ratio, and it is rotated by
 * `angle` radians (clockwise on screen). Source pixels are splatted onto the output grid
 * in linear light with a tent filter one output pixel wide (anti-aliasing when the frame
 * is shrunk), or one source pixel wide when it is enlarged (bilinear interpolation).
 * filter "box" is a cheaper nearest-bin average, for previews. Areas outside the source
 * are black, and so is the background of transparent pixels.
 *
 * Returns RGBA bytes (Uint8ClampedArray, opaque).
 */
export async function render(source, job, onProgress = () => {}) {
  const { width: W, height: H } = source.info;
  const { cx, cy, angle, width, outW, outH, filter = "tent" } = job;
  const s = width / outW;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const R = filter === "box" ? 0.5 : Math.max(1, 1 / s);
  const general = R > 1;

  // rows and columns of the source that can reach the output
  const hu = (outW / 2 + R + 1) * s;
  const hv = (outH / 2 + R + 1) * s;
  const ex = Math.abs(cos) * hu + Math.abs(sin) * hv;
  const ey = Math.abs(sin) * hu + Math.abs(cos) * hv;
  const clampTo = (v, n) => Math.min(n, Math.max(0, v));
  const xa = clampTo(Math.floor(cx - ex), W);
  const xb = clampTo(Math.ceil(cx + ex), W);
  const ya = clampTo(Math.floor(cy - ey), H);
  const yb = clampTo(Math.ceil(cy + ey), H);

  // accumulator with a border of P pixels, so the 2 x 2 splats need no bounds checks
  const P = 2;
  const AW = outW + 2 * P;
  const acc = new Float32Array(AW * (outH + 2 * P) * 4);
  const convert = makeConverter(source.header);
  const row = new Float32Array(Math.max(0, xb - xa) * 3);
  const du = cos / s;
  const dv = -sin / s;

  const splat = (y, line) => {
    const py = y + 0.5 - cy;
    const px = xa + 0.5 - cx;
    const u0 = (px * cos + py * sin) / s + outW / 2;
    const v0 = (-px * sin + py * cos) / s + outH / 2;
    let [k0, k1] = clipRange(u0, du, -R, outW + R, 0, xb - xa);
    [k0, k1] = clipRange(v0, dv, -R, outH + R, k0, k1);
    if (k1 <= k0) return;
    convert(line, xa + k0, xa + k1, row);

    if (filter === "box") {
      let u = u0 + du * k0 + P;
      let v = v0 + dv * k0 + P;
      for (let k = k0, q = 0; k < k1; k++, q += 3, u += du, v += dv) {
        const idx = (Math.floor(v) * AW + Math.floor(u)) * 4;
        acc[idx] += row[q];
        acc[idx + 1] += row[q + 1];
        acc[idx + 2] += row[q + 2];
        acc[idx + 3] += 1;
      }
    } else if (!general) {
      let u = u0 + du * k0 - 0.5 + P;
      let v = v0 + dv * k0 - 0.5 + P;
      const down = AW * 4;
      for (let k = k0, q = 0; k < k1; k++, q += 3, u += du, v += dv) {
        const i = Math.floor(u);
        const j = Math.floor(v);
        const fu = u - i;
        const fv = v - j;
        const r = row[q];
        const g = row[q + 1];
        const b = row[q + 2];
        let idx = (j * AW + i) * 4;
        let w = (1 - fu) * (1 - fv);
        acc[idx] += w * r;
        acc[idx + 1] += w * g;
        acc[idx + 2] += w * b;
        acc[idx + 3] += w;
        idx += 4;
        w = fu * (1 - fv);
        acc[idx] += w * r;
        acc[idx + 1] += w * g;
        acc[idx + 2] += w * b;
        acc[idx + 3] += w;
        idx += down;
        w = fu * fv;
        acc[idx] += w * r;
        acc[idx + 1] += w * g;
        acc[idx + 2] += w * b;
        acc[idx + 3] += w;
        idx -= 4;
        w = (1 - fu) * fv;
        acc[idx] += w * r;
        acc[idx + 1] += w * g;
        acc[idx + 2] += w * b;
        acc[idx + 3] += w;
      }
    } else {
      // enlargement: each source pixel reaches every output pixel within R
      for (let k = k0, q = 0; k < k1; k++, q += 3) {
        const uc = u0 + du * k - 0.5;
        const vc = v0 + dv * k - 0.5;
        const i0 = Math.max(0, Math.ceil(uc - R));
        const i1 = Math.min(outW - 1, Math.floor(uc + R));
        const j0 = Math.max(0, Math.ceil(vc - R));
        const j1 = Math.min(outH - 1, Math.floor(vc + R));
        for (let j = j0; j <= j1; j++) {
          const wv = 1 - Math.abs(j - vc) / R;
          if (wv <= 0) continue;
          for (let i = i0; i <= i1; i++) {
            const w = wv * (1 - Math.abs(i - uc) / R);
            if (w <= 0) continue;
            const idx = ((j + P) * AW + i + P) * 4;
            acc[idx] += w * row[q];
            acc[idx + 1] += w * row[q + 1];
            acc[idx + 2] += w * row[q + 2];
            acc[idx + 3] += w;
          }
        }
      }
    }
  };

  if (yb > ya && xb > xa) await source.readRows(ya, yb, splat, onProgress);

  const pixels = new Uint8ClampedArray(outW * outH * 4);
  for (let j = 0, o = 0; j < outH; j++) {
    for (let i = 0; i < outW; i++, o += 4) {
      const idx = ((j + P) * AW + i + P) * 4;
      const w = acc[idx + 3];
      if (w > 0) {
        pixels[o] = linearToSrgb8(acc[idx] / w);
        pixels[o + 1] = linearToSrgb8(acc[idx + 1] / w);
        pixels[o + 2] = linearToSrgb8(acc[idx + 2] / w);
      }
      pixels[o + 3] = 255;
    }
  }
  return pixels;
}
