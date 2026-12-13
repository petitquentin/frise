import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  decodePngRows,
  FormatError,
  linearToSrgb8,
  pngSource,
  readPngHeader,
  render,
  srgbToLinear,
} from "../src/core.js";
import { makeZip } from "../src/zip.js";
import { encodePng, randomRows } from "./pngwriter.js";

const FORMATS = [
  [0, 1], [0, 2], [0, 4], [0, 8], [0, 16],
  [2, 8], [2, 16],
  [3, 1], [3, 2], [3, 4], [3, 8],
  [4, 8], [4, 16],
  [6, 8], [6, 16],
];

async function decodeAll(file) {
  const header = await readPngHeader(file);
  const rows = [];
  await decodePngRows(file, header, (y, line) => rows.push(Uint8Array.from(line)));
  return { header, rows };
}

for (const [colorType, bitDepth] of FORMATS) {
  test(`decodes colour type ${colorType}, ${bitDepth} bits, every filter`, async () => {
    const [width, height] = [37, 23];
    const rows = randomRows(width, height, colorType, bitDepth, colorType * 100 + bitDepth);
    const palette = colorType === 3 ? new Uint8Array(768).map((_, i) => i * 7) : undefined;
    const file = encodePng({ width, height, colorType, bitDepth, rows, palette });
    const out = await decodeAll(file);
    assert.equal(out.header.width, width);
    assert.equal(out.header.height, height);
    assert.deepEqual(out.rows, rows);
  });
}

test("IDAT split in tiny chunks, ancillary chunks in between", async () => {
  const [width, height] = [50, 40];
  const rows = randomRows(width, height, 2, 16, 7);
  const file = encodePng({
    width,
    height,
    colorType: 2,
    bitDepth: 16,
    rows,
    idatSize: 7,
    extraChunks: [["tEXt", Buffer.from("Comment\0hello")]],
  });
  assert.deepEqual((await decodeAll(file)).rows, rows);
});

test("stops reading at yEnd", async () => {
  const rows = randomRows(20, 100, 2, 8, 3);
  const file = encodePng({ width: 20, height: 100, colorType: 2, bitDepth: 8, rows });
  const header = await readPngHeader(file);
  let seen = 0;
  await decodePngRows(file, header, () => seen++, 10);
  assert.equal(seen, 10);
});

test("rejects truncated and non-PNG files", async () => {
  const rows = randomRows(64, 64, 2, 8, 5);
  const file = encodePng({ width: 64, height: 64, colorType: 2, bitDepth: 8, rows });
  const bytes = new Uint8Array(await file.arrayBuffer());
  const truncated = new File([bytes.slice(0, bytes.length / 2)], "t.png");
  const header = await readPngHeader(truncated);
  await assert.rejects(decodePngRows(truncated, header, () => {}), FormatError);
  assert.equal(await readPngHeader(new File([new Uint8Array(100)], "x.bin")), null);
});

test("sRGB conversion round-trips every 8-bit value", () => {
  for (let v = 0; v < 256; v++) assert.equal(linearToSrgb8(Math.fround(srgbToLinear(v / 255))), v);
});

/** An RGB8 test image: pixel (x, y) from fn(x, y) -> [r, g, b]. */
function rgbImage(width, height, fn) {
  const rows = Array.from({ length: height }, (_, y) => {
    const line = new Uint8Array(width * 3);
    for (let x = 0; x < width; x++) line.set(fn(x, y), 3 * x);
    return line;
  });
  return { file: encodePng({ width, height, colorType: 2, bitDepth: 8, rows }), rows };
}

async function open(file) {
  return pngSource(file, await readPngHeader(file));
}

const pixel = (pixels, outW, i, j) => Array.from(pixels.subarray((j * outW + i) * 4, (j * outW + i) * 4 + 3));
const noise = (x, y) => [(x * 37 + y * 11) % 256, (x * 13 + y * 71) % 256, (x * y * 7) % 256];

test("identity crop gives the source pixels back", async () => {
  const { file } = rgbImage(40, 30, noise);
  const source = await open(file);
  const out = await render(source, { cx: 20, cy: 15, angle: 0, width: 40, outW: 40, outH: 30 });
  for (let j = 0; j < 30; j++) for (let i = 0; i < 40; i++) assert.deepEqual(pixel(out, 40, i, j), noise(i, j));
});

test("offset crop", async () => {
  const { file } = rgbImage(40, 30, noise);
  const source = await open(file);
  const out = await render(source, { cx: 15, cy: 12, angle: 0, width: 10, outW: 10, outH: 6 });
  for (let j = 0; j < 6; j++) for (let i = 0; i < 10; i++) assert.deepEqual(pixel(out, 10, i, j), noise(i + 10, j + 9));
});

test("quarter turn", async () => {
  const { file } = rgbImage(20, 20, noise);
  const source = await open(file);
  const out = await render(source, { cx: 10, cy: 10, angle: Math.PI / 2, width: 20, outW: 20, outH: 20 });
  // u runs down the source (+y), v runs to the left (-x)
  for (let j = 0; j < 20; j++) for (let i = 0; i < 20; i++) assert.deepEqual(pixel(out, 20, i, j), noise(19 - j, i));
});

test("shrinking averages in linear light", async () => {
  const { file } = rgbImage(64, 64, (x, y) => ((x + y) % 2 ? [255, 255, 255] : [0, 0, 0]));
  const source = await open(file);
  const out = await render(source, { cx: 32, cy: 32, angle: 0.3, width: 16, outW: 4, outH: 4 });
  for (let j = 0; j < 4; j++) {
    for (let i = 0; i < 4; i++) {
      for (const c of pixel(out, 4, i, j)) assert.ok(Math.abs(c - linearToSrgb8(0.5)) <= 3, `${c}`);
    }
  }
});

test("a uniform image stays uniform at any angle and scale", async () => {
  const { file } = rgbImage(80, 60, () => [200, 120, 40]);
  const source = await open(file);
  for (const [width, angle] of [[30, 0.7], [7, -1.1], [60, 2.5]]) {
    const out = await render(source, { cx: 40, cy: 30, angle, width, outW: 24, outH: 12 });
    for (let j = 0; j < 12; j++) for (let i = 0; i < 24; i++) assert.deepEqual(pixel(out, 24, i, j), [200, 120, 40]);
  }
});

test("enlarging interpolates and leaves no holes", async () => {
  const { file } = rgbImage(10, 10, (x) => [x * 25, x * 25, x * 25]);
  const source = await open(file);
  const out = await render(source, { cx: 5, cy: 5, angle: 0.2, width: 4, outW: 40, outH: 40 });
  let previous = -1;
  for (let i = 0; i < 40; i++) {
    const [r] = pixel(out, 40, i, 20);
    assert.ok(r > 0 && r >= previous - 2, `column ${i}: ${r} after ${previous}`);
    previous = r;
  }
});

test("outside the image is black, transparency composites over black", async () => {
  const rows = [Uint8Array.from([255, 255, 255, 255, 255, 255, 255, 0])];
  const file = encodePng({ width: 2, height: 1, colorType: 6, bitDepth: 8, rows });
  const source = await open(file);
  const out = await render(source, { cx: 1, cy: 0.5, angle: 0, width: 4, outW: 4, outH: 2 });
  assert.deepEqual(pixel(out, 4, 0, 0), [0, 0, 0]);
  assert.deepEqual(pixel(out, 4, 1, 0), [255, 255, 255]);
  assert.deepEqual(pixel(out, 4, 2, 0), [0, 0, 0]);
});

test("tiles rendered one at a time match the whole strip", async () => {
  // what app.js does when the tiles are too large to render together
  const { file } = rgbImage(90, 60, noise);
  const source = await open(file);
  const [cx, cy, angle, width, n, tw, th] = [45, 30, 0.37, 51, 3, 23, 23];
  const strip = await render(source, { cx, cy, angle, width, outW: n * tw, outH: th });
  for (let t = 0; t < n; t++) {
    const lx = -width / 2 + ((t + 0.5) * width) / n;
    const job = { cx: cx + lx * Math.cos(angle), cy: cy + lx * Math.sin(angle), angle, width: width / n, outW: tw, outH: th };
    const tile = await render(source, job);
    for (let j = 0; j < th; j++) {
      for (let i = 0; i < tw; i++) {
        const a = pixel(tile, tw, i, j);
        const b = pixel(strip, n * tw, t * tw + i, j);
        for (let c = 0; c < 3; c++) assert.ok(Math.abs(a[c] - b[c]) <= 1, `tile ${t} (${i}, ${j}): ${a} vs ${b}`);
      }
    }
  }
});

test("box filter (preview) matches the mean", async () => {
  const { file } = rgbImage(8, 8, (x) => (x < 4 ? [0, 0, 0] : [255, 255, 255]));
  const source = await open(file);
  const out = await render(source, { cx: 4, cy: 4, angle: 0, width: 8, outW: 2, outH: 2, filter: "box" });
  assert.deepEqual(pixel(out, 2, 0, 0), [0, 0, 0]);
  assert.deepEqual(pixel(out, 2, 1, 1), [255, 255, 255]);
});

test("zip archives are valid", async () => {
  const entries = [
    { name: "a_01.jpg", blob: new Blob([new Uint8Array(1000).map((_, i) => i)]) },
    { name: "a_02.jpg", blob: new Blob(["hello"]) },
  ];
  const zip = await makeZip(entries);
  const dir = mkdtempSync(join(tmpdir(), "frise-"));
  const path = join(dir, "t.zip");
  writeFileSync(path, Buffer.from(await zip.arrayBuffer()));
  const listing = execFileSync("unzip", ["-t", path]).toString();
  assert.match(listing, /No errors detected/);
  assert.equal(execFileSync("unzip", ["-p", path, "a_02.jpg"]).toString(), "hello");
});
