// End-to-end check in headless Chrome, over the DevTools protocol: open an image, move,
// resize and turn the frame, cut, download the zip; also checks that the page cannot
// send anything. Prints timings and the peak memory of all Chrome processes.
// usage: node tools/serve.js &  node tools/e2e.js image.png outdir
// Set CHROME to the browser binary if it is not in the default macOS location.
import { spawn, execSync } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const [image, out] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const profile = join(out, "profile");
rmSync(profile, { recursive: true, force: true });
const chrome = spawn(process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", [
  "--headless=new", "--remote-debugging-port=9333", `--user-data-dir=${profile}`,
  "--window-size=1400,900", "--no-first-run", "about:blank",
], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let targets;
for (let i = 0; i < 50; i++) {
  try { targets = await (await fetch("http://127.0.0.1:9333/json/list")).json(); if (targets.length) break; } catch {}
  await sleep(200);
}
const page = targets.find((t) => t.type === "page");
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let seq = 0;
const waiting = new Map();
const logs = [];
ws.onmessage = ({ data }) => {
  const msg = JSON.parse(data);
  if (msg.id && waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); return; }
  if (msg.method === "Runtime.consoleAPICalled") logs.push(`console.${msg.params.type}: ${msg.params.args.map((a) => a.value ?? a.description).join(" ")}`);
  if (msg.method === "Runtime.exceptionThrown") logs.push(`exception: ${msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text}`);
  if (msg.method === "Log.entryAdded") logs.push(`log ${msg.params.entry.level}: ${msg.params.entry.text}`);
};
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++seq;
  waiting.set(id, (msg) => (msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result)));
  ws.send(JSON.stringify({ id, method, params }));
});
const evaluate = async (expression) => (await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result.value;
const shot = async (name) => writeFileSync(join(out, name), Buffer.from((await send("Page.captureScreenshot")).data, "base64"));
const waitFor = async (expression, timeout = 120000) => {
  const t = Date.now();
  while (Date.now() - t < timeout) { if (await evaluate(expression)) return (Date.now() - t) / 1000; await sleep(100); }
  throw new Error(`timeout: ${expression}`);
};
let peak = 0;
const sampler = setInterval(() => {
  try {
    const rss = execSync(`ps -axo rss,command | grep -F -- '${profile}' | grep -v grep | awk '{s+=$1} END {print s}'`).toString();
    peak = Math.max(peak, Number(rss) * 1024);
  } catch {}
}, 200);

await send("Page.enable"); await send("Runtime.enable"); await send("Log.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
await send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: out }).catch(() => send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: out }));
await send("Page.navigate", { url: "http://127.0.0.1:8080/" });
await waitFor("document.readyState === 'complete'");
await shot("0-empty.png");
console.log("fonts:", await evaluate("document.fonts.ready.then(() => [...document.fonts].map((f) => f.family + ' ' + f.status).join(', '))"));
const blocked = await evaluate("fetch('/index.html').then(() => 'sent', () => 'blocked')");
console.log(`network from the page: ${blocked}`);
if (blocked !== "blocked") process.exitCode = 1;

const { root } = await send("DOM.getDocument");
const { nodeId } = await send("DOM.querySelector", { nodeId: root.nodeId, selector: "#file" });
const t0 = Date.now();
await send("DOM.setFileInputFiles", { nodeId, files: [image] });
await waitFor("!document.getElementById('controls').disabled && document.getElementById('loading').hidden", 300000);
console.log(`opened in ${((Date.now() - t0) / 1000).toFixed(1)} s; peak Chrome RSS so far ${(peak / 2 ** 20).toFixed(0)} MiB`);
console.log("file info:", await evaluate("document.getElementById('file-info').textContent"));
console.log("stats:", await evaluate("document.getElementById('stats').innerText.replace(/\\n/g, ' | ')"));
await shot("1-opened.png");

const box = await evaluate("JSON.stringify(document.getElementById('view').getBoundingClientRect())").then(JSON.parse);
const mouse = async (type, x, y, extra = {}) => send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1, ...extra });
const cx = box.x + box.width / 2;
const cy = box.y + box.height / 2;
// shrink with the wheel, then move by dragging the inside
await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: cx, y: cy, deltaX: 0, deltaY: -300 });
await sleep(100);
await mouse("mousePressed", cx, cy);
for (let i = 1; i <= 10; i++) await mouse("mouseMoved", cx + 6 * i, cy - 4 * i);
await mouse("mouseReleased", cx + 60, cy - 40);
await sleep(100);
console.log("after wheel + move:", await evaluate("document.getElementById('stats').innerText.replace(/\\n/g, ' | ')"));
await shot("2-moved.png");

// type an angle
await evaluate("(() => { const a = document.getElementById('angle'); a.value = '12'; a.dispatchEvent(new Event('input')); })()");
await sleep(100);
console.log("angle field:", await evaluate("document.getElementById('angle').value"), "warnings:", await evaluate("document.getElementById('warnings').innerText"));
await shot("3-rotated.png");

// 4 tiles, portrait
await evaluate("(() => { const t = document.getElementById('tiles'); t.value = '4'; t.dispatchEvent(new Event('input')); const s = document.getElementById('shape'); s.value = '1.25'; s.dispatchEvent(new Event('change')); })()");
await sleep(100);
await shot("4-four-portrait.png");
console.log("4 portrait:", await evaluate("document.getElementById('stats').innerText.replace(/\\n/g, ' | ')"));

const t1 = Date.now();
await evaluate("document.getElementById('generate').click()");
await waitFor("!document.getElementById('result').hidden || !document.getElementById('error').hidden", 300000);
console.log(`cut in ${((Date.now() - t1) / 1000).toFixed(1)} s; peak Chrome RSS ${(peak / 2 ** 20).toFixed(0)} MiB`);
console.log("error:", await evaluate("document.getElementById('error').textContent"));
console.log("result:", await evaluate("document.getElementById('result-info').textContent"));
await waitFor("[...document.querySelectorAll('#thumbs img')].every((i) => i.complete)");
console.log("tile sizes:", await evaluate("JSON.stringify([...document.querySelectorAll('#thumbs img')].map((i) => [i.naturalWidth, i.naturalHeight]))"));
await shot("5-result.png");

await evaluate("document.getElementById('download').click()");
for (let i = 0; i < 50 && !readdirSync(out).some((f) => f.endsWith(".zip")); i++) await sleep(200);
console.log("downloads:", readdirSync(out).filter((f) => f.endsWith(".zip")));

// an extreme frame: tiny and enlarged
await evaluate("(() => { const t = document.getElementById('tiles'); t.value = '2'; t.dispatchEvent(new Event('input')); })()");
for (let i = 0; i < 25; i++) await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: cx, y: cy, deltaX: 0, deltaY: -300 });
await sleep(100);
console.log("tiny frame warnings:", await evaluate("document.getElementById('warnings').innerText"));
await shot("6-tiny.png");

// original resolution: the largest frame, tiles as large as what they cover
await evaluate("(() => { const t = document.getElementById('tiles'); t.value = '3'; t.dispatchEvent(new Event('input')); const s = document.getElementById('shape'); s.value = '1'; s.dispatchEvent(new Event('change')); document.getElementById('angle').value = '0'; document.getElementById('angle').dispatchEvent(new Event('input')); document.getElementById('fit').click(); const o = document.getElementById('original'); o.checked = true; o.dispatchEvent(new Event('change')); })()");
await sleep(100);
console.log("original:", await evaluate("document.getElementById('stats').innerText.replace(/\\n/g, ' | ')"), "warnings:", await evaluate("document.getElementById('warnings').innerText"));
const t2 = Date.now();
await evaluate("document.getElementById('generate').click()");
await waitFor("!document.getElementById('result').hidden || !document.getElementById('error').hidden", 300000);
console.log(`original cut in ${((Date.now() - t2) / 1000).toFixed(1)} s; peak Chrome RSS ${(peak / 2 ** 20).toFixed(0)} MiB`);
console.log("error:", await evaluate("document.getElementById('error').textContent"));
await waitFor("[...document.querySelectorAll('#thumbs img')].every((i) => i.complete)");
console.log("original tile sizes:", await evaluate("JSON.stringify([...document.querySelectorAll('#thumbs img')].map((i) => [i.naturalWidth, i.naturalHeight]))"));
await shot("7-original.png");

clearInterval(sampler);
console.log("logs:", logs.length ? logs : "none");
ws.close();
chrome.kill();
