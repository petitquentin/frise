// Time and memory of a preview and an export on a PNG file, under Node (same engine as
// Chrome). usage: node tools/bench.js image.png [tiles]

import { openAsBlob } from "node:fs";
import { pngSource, readPngHeader, render } from "../src/core.js";

const [path, tiles = 3] = process.argv.slice(2);
const file = await openAsBlob(path);
const source = pngSource(file, await readPngHeader(file));
const { width, height, description } = source.info;
console.log(`${width} x ${height}, ${description}, ${(file.size / 2 ** 20).toFixed(0)} MiB`);

let peak = 0;
const timer = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 50);

async function run(name, job) {
  const t = performance.now();
  await render(source, job);
  peak = Math.max(peak, process.memoryUsage().rss);
  console.log(`${name}: ${((performance.now() - t) / 1000).toFixed(1)} s, peak RSS ${(peak / 2 ** 20).toFixed(0)} MiB`);
}

const scale = Math.min(2560 / width, 2560 / height);
await run("preview (box)", {
  cx: width / 2, cy: height / 2, angle: 0, width,
  outW: Math.round(width * scale), outH: Math.round(height * scale), filter: "box",
});
await run(`export ${tiles} x 1080, whole width, rotated`, {
  cx: width / 2, cy: height / 2, angle: 0.15, width: width * 0.85, outW: tiles * 1080, outH: 1080,
});
await run(`export ${tiles} x 1080, top quarter`, {
  cx: width / 2, cy: height / 8, angle: 0, width: width / 2, outW: tiles * 1080, outH: 1080,
});
clearInterval(timer);
