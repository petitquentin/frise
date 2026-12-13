// Write a large synthetic PNG, streamed (no full image in memory), for benchmarks.
// usage: node tools/make-big-png.js out.png [width] [height] [bitDepth]

import { createWriteStream } from "node:fs";
import { once } from "node:events";
import { createDeflate } from "node:zlib";
import { crc32 } from "../src/zip.js";

const [path, width = 20000, height = 16000, bitDepth = 8] = process.argv.slice(2).map((a, i) => (i ? +a : a));
const out = createWriteStream(path);

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

out.write(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(width, 0);
ihdr.writeUInt32BE(height, 4);
ihdr[8] = bitDepth;
ihdr[9] = 2;
out.write(chunk("IHDR", ihdr));

const deflate = createDeflate({ level: 1, chunkSize: 1 << 20 });
deflate.on("data", (data) => out.write(chunk("IDAT", data)));
const bytes = bitDepth / 8;
const line = Buffer.alloc(1 + width * 3 * bytes);
const max = 2 ** bitDepth - 1;
for (let y = 0; y < height; y++) {
  line[0] = 0; // no filter
  for (let x = 0; x < width; x++) {
    const fx = x / width;
    const fy = y / height;
    const swirl = Math.sin(12 * fx + 6 * Math.sin(9 * fy)) * Math.cos(10 * fy - 4 * Math.cos(7 * fx));
    const grain = ((x * 2654435761 + y * 40503) >>> 0) / 2 ** 32 - 0.5;
    const c = [0.5 + 0.45 * swirl, 0.5 + 0.4 * Math.sin(20 * fx * fy + swirl), fy];
    for (let k = 0; k < 3; k++) {
      const v = Math.round(Math.min(1, Math.max(0, c[k] + 0.03 * grain)) * max);
      if (bytes === 2) line.writeUInt16BE(v, 1 + 6 * x + 2 * k);
      else line[1 + 3 * x + k] = v;
    }
  }
  if (!deflate.write(line)) await once(deflate, "drain");
}
deflate.end();
await once(deflate, "end");
out.write(chunk("IEND", Buffer.alloc(0)));
out.end();
await once(out, "finish");
