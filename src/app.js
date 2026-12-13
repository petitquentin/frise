// The page: a preview of the image with the carousel frame on top. Decoding and
// resampling happen in worker.js; this file only handles the frame and the output.

import { makeZip } from "./zip.js";

const $ = (id) => document.getElementById(id);
const PREVIEW_SIZE = 2560; // longest side of the preview, in pixels
const MAX_TILES = 20;
const HANDLE = 28; // distance of the rotation handle from the frame, CSS pixels
const HIT = 11; // grab radius of the handles, CSS pixels
const MIN_TILE = 320; // narrowest tile, in pixels
const MAX_ORIGINAL = 50e6; // largest tile at original resolution, in pixels
const PASS_BUDGET = 32e6; // output pixels rendered in one pass over the file
const rad = (deg) => (deg * Math.PI) / 180;
const fmt = (n) => Math.round(n).toLocaleString();

class Cancelled extends Error {}

/** The worker, with promises. A cancel kills it and starts a fresh one. */
class Engine {
  constructor(file) {
    this.file = file;
    this.seq = 0;
    this.pending = new Map();
    this.start();
  }

  start() {
    this.worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
    this.worker.onmessage = ({ data }) => {
      const call = this.pending.get(data.id);
      if (!call) return;
      if (data.type === "progress") {
        call.onProgress?.(data.fraction);
        return;
      }
      this.pending.delete(data.id);
      if (data.type === "done") call.resolve(data.result);
      else call.reject(new Error(data.message));
    };
    this.worker.onerror = (event) => {
      event.preventDefault();
      this.failAll(new Error(event.message || "the worker stopped (out of memory?)"));
    };
    this.ready = this.call({ type: "open", file: this.file });
    this.ready.catch(() => {});
  }

  call(msg, onProgress) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, onProgress });
      this.worker.postMessage({ ...msg, id });
    });
  }

  async render(job, onProgress) {
    await this.ready;
    return this.call({ type: "render", job }, onProgress);
  }

  failAll(error) {
    for (const call of this.pending.values()) call.reject(error);
    this.pending.clear();
  }

  cancel() {
    this.worker.terminate();
    this.failAll(new Cancelled());
    this.start();
  }

  dispose() {
    this.worker.terminate();
    this.failAll(new Cancelled());
  }
}

const state = {
  engine: null,
  file: null,
  info: null, // { width, height, description }
  preview: null, // ImageBitmap
  frame: null, // { cx, cy, w, angle }: centre and width in image pixels, angle in degrees
  results: null, // [{ name, blob, url }]
  busy: false,
};

const settings = {
  tiles: 3,
  ratio: 1, // tile height / tile width
  tileWidth: 1080,
  quality: 0.95,
  inside: true,
  original: false, // tiles as large as the source pixels they cover, not tileWidth
};

// ---------------------------------------------------------------- frame geometry

const tileHeight = () => Math.round(settings.tileWidth * settings.ratio);
const frameHeight = (w = state.frame.w) => (w * tileHeight()) / (settings.tiles * settings.tileWidth);

/**
 * Size of the output tiles. The frame's shape always follows tileWidth and ratio; at
 * original resolution, the tiles take the size of the source area they cover, within
 * MAX_ORIGINAL pixels.
 */
function outputTile() {
  if (!settings.original || !state.frame) return { tw: settings.tileWidth, th: tileHeight(), capped: false };
  let tw = Math.max(MIN_TILE, Math.round(state.frame.w / settings.tiles));
  const capped = tw * tw * settings.ratio > MAX_ORIGINAL;
  if (capped) tw = Math.floor(Math.sqrt(MAX_ORIGINAL / settings.ratio));
  return { tw, th: Math.round(tw * settings.ratio), capped };
}

function axes(angle = state.frame.angle) {
  const a = rad(angle);
  return [Math.cos(a), Math.sin(a)];
}

/** Image coordinates of a point given in the frame's own axes (origin at its centre). */
function fromFrame(lx, ly) {
  const [c, s] = axes();
  return { x: state.frame.cx + lx * c - ly * s, y: state.frame.cy + lx * s + ly * c };
}

function toFrame(p) {
  const [c, s] = axes();
  const dx = p.x - state.frame.cx;
  const dy = p.y - state.frame.cy;
  return { x: dx * c + dy * s, y: -dx * s + dy * c };
}

function corners() {
  const w = state.frame.w / 2;
  const h = frameHeight() / 2;
  return [fromFrame(-w, -h), fromFrame(w, -h), fromFrame(w, h), fromFrame(-w, h)];
}

/** Half extents of the frame's bounding box. */
function extents(w = state.frame.w, angle = state.frame.angle) {
  const [c, s] = axes(angle).map(Math.abs);
  const h = frameHeight(w);
  return [(w * c + h * s) / 2, (w * s + h * c) / 2];
}

/** Width of the largest frame at this angle that fits in the image. */
function largestWidth(angle = state.frame.angle) {
  const [c, s] = axes(angle).map(Math.abs);
  const r = tileHeight() / (settings.tiles * settings.tileWidth);
  return Math.min(state.info.width / (c + r * s), state.info.height / (s + r * c));
}

function isInside() {
  const { width, height } = state.info;
  const [ex, ey] = extents();
  const { cx, cy } = state.frame;
  const tol = 0.5;
  return cx - ex >= -tol && cy - ey >= -tol && cx + ex <= width + tol && cy + ey <= height + tol;
}

function constrain() {
  const f = state.frame;
  const { width, height } = state.info;
  const minWidth = 16 * settings.tiles;
  const maxWidth = settings.inside ? largestWidth() : 4 * Math.hypot(width, height);
  f.w = Math.min(Math.max(f.w, minWidth), Math.max(minWidth, maxWidth));
  if (settings.inside) {
    const [ex, ey] = extents();
    f.cx = ex * 2 <= width ? Math.min(Math.max(f.cx, ex), width - ex) : width / 2;
    f.cy = ey * 2 <= height ? Math.min(Math.max(f.cy, ey), height - ey) : height / 2;
  }
  f.angle = ((((f.angle + 180) % 360) + 360) % 360) - 180;
}

function fill() {
  state.frame.cx = state.info.width / 2;
  state.frame.cy = state.info.height / 2;
  state.frame.w = largestWidth();
  changed();
}

// ---------------------------------------------------------------- view

const canvas = $("view");
const ctx = canvas.getContext("2d");
const view = { k: 1, ox: 0, oy: 0, dpr: 1, width: 0, height: 0 };

function layout() {
  const rect = canvas.getBoundingClientRect();
  view.dpr = window.devicePixelRatio || 1;
  view.width = rect.width;
  view.height = rect.height;
  canvas.width = Math.round(rect.width * view.dpr);
  canvas.height = Math.round(rect.height * view.dpr);
  if (state.info) {
    const margin = 32;
    const { width, height } = state.info;
    view.k = Math.min((rect.width - 2 * margin) / width, (rect.height - 2 * margin) / height);
    view.ox = (rect.width - width * view.k) / 2;
    view.oy = (rect.height - height * view.k) / 2;
  }
  draw();
}

const toScreen = (p) => ({ x: view.ox + p.x * view.k, y: view.oy + p.y * view.k });
const toImage = (p) => ({ x: (p.x - view.ox) / view.k, y: (p.y - view.oy) / view.k });

function draw() {
  ctx.setTransform(view.dpr, 0, 0, view.dpr, 0, 0);
  ctx.clearRect(0, 0, view.width, view.height);
  if (!state.preview || !state.frame) return;
  const { width, height } = state.info;
  const iw = width * view.k;
  const ih = height * view.k;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(state.preview, view.ox, view.oy, iw, ih);

  const pts = corners().map(toScreen);
  const outline = () => {
    ctx.beginPath();
    pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    ctx.closePath();
  };

  // dim everything outside the frame
  ctx.beginPath();
  ctx.rect(Math.min(view.ox, 0), Math.min(view.oy, 0), Math.max(iw, view.width) + Math.abs(view.ox), Math.max(ih, view.height) + Math.abs(view.oy));
  pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
  ctx.closePath();
  ctx.fillStyle = "rgb(11 13 18 / 0.66)";
  ctx.fill("evenodd");

  // seams between the tiles
  const w = state.frame.w;
  const h = frameHeight();
  ctx.setLineDash([5, 4]);
  ctx.lineWidth = 1;
  ctx.strokeStyle = "rgb(255 255 255 / 0.75)";
  for (let i = 1; i < settings.tiles; i++) {
    const a = toScreen(fromFrame(-w / 2 + (i * w) / settings.tiles, -h / 2));
    const b = toScreen(fromFrame(-w / 2 + (i * w) / settings.tiles, h / 2));
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }
  ctx.setLineDash([]);

  const color = isInside() ? "#ffffff" : "#f5c071";
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = color;
  outline();
  ctx.stroke();

  // rotation handle
  const top = toScreen(fromFrame(0, -h / 2));
  const knob = rotationKnob();
  ctx.beginPath();
  ctx.moveTo(top.x, top.y);
  ctx.lineTo(knob.x, knob.y);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(knob.x, knob.y, 6, 0, 2 * Math.PI);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.strokeStyle = "#0b0d12";
  ctx.stroke();

  // corner handles
  for (const p of pts) {
    ctx.fillStyle = color;
    ctx.strokeStyle = "#0b0d12";
    ctx.fillRect(p.x - 4.5, p.y - 4.5, 9, 9);
    ctx.strokeRect(p.x - 4.5, p.y - 4.5, 9, 9);
  }

  if (drag?.mode === "rotate") {
    ctx.font = "600 13px system-ui, sans-serif";
    ctx.fillStyle = "#ffffff";
    ctx.textAlign = "center";
    ctx.fillText(`${state.frame.angle.toFixed(1)}°`, knob.x, knob.y - 14);
  }
}

function rotationKnob() {
  const h = frameHeight();
  return toScreen(fromFrame(0, -h / 2 - HANDLE / view.k));
}

let frameRequested = false;
function redraw() {
  if (frameRequested) return;
  frameRequested = true;
  requestAnimationFrame(() => {
    frameRequested = false;
    draw();
  });
}

new ResizeObserver(layout).observe(canvas);

// ---------------------------------------------------------------- interaction

let drag = null;

function pointer(event) {
  const rect = canvas.getBoundingClientRect();
  return { x: event.clientX - rect.left, y: event.clientY - rect.top };
}

function hitTest(screen) {
  if (!state.frame) return null;
  const near = (p) => Math.hypot(p.x - screen.x, p.y - screen.y) <= HIT;
  if (near(rotationKnob())) return { mode: "rotate" };
  const pts = corners().map(toScreen);
  const corner = pts.findIndex(near);
  if (corner >= 0) return { mode: "resize", corner };
  const local = toFrame(toImage(screen));
  if (Math.abs(local.x) <= state.frame.w / 2 && Math.abs(local.y) <= frameHeight() / 2) return { mode: "move" };
  return null;
}

const CURSORS = { rotate: "grab", resize: "nwse-resize", move: "move" };

canvas.addEventListener("pointerdown", (event) => {
  if (state.busy || !state.frame || event.button !== 0) return;
  const screen = pointer(event);
  const hit = hitTest(screen);
  if (!hit) return;
  canvas.setPointerCapture(event.pointerId);
  canvas.focus();
  drag = { ...hit, start: toImage(screen), frame: { ...state.frame } };
  if (hit.mode === "rotate") canvas.style.cursor = "grabbing";
  redraw();
});

canvas.addEventListener("pointermove", (event) => {
  const screen = pointer(event);
  if (!drag) {
    const hit = hitTest(screen);
    canvas.style.cursor = hit && !state.busy ? CURSORS[hit.mode] : "default";
    return;
  }
  const p = toImage(screen);
  const f = state.frame;
  if (drag.mode === "move") {
    f.cx = drag.frame.cx + p.x - drag.start.x;
    f.cy = drag.frame.cy + p.y - drag.start.y;
  } else if (drag.mode === "resize") {
    const local = toFrame(p);
    const ratio = f.w / frameHeight();
    f.w = 2 * Math.max(Math.abs(local.x), Math.abs(local.y) * ratio);
  } else {
    let angle = (Math.atan2(p.y - f.cy, p.x - f.cx) * 180) / Math.PI + 90;
    angle = ((((angle + 180) % 360) + 360) % 360) - 180;
    if (event.shiftKey) angle = Math.round(angle / 15) * 15;
    else if (Math.abs(angle) < 0.75) angle = 0;
    f.angle = angle;
  }
  changed();
});

function endDrag() {
  if (!drag) return;
  drag = null;
  canvas.style.cursor = "default";
  redraw();
}
canvas.addEventListener("pointerup", endDrag);
canvas.addEventListener("pointercancel", endDrag);

canvas.addEventListener(
  "wheel",
  (event) => {
    if (!state.frame || state.busy) return;
    event.preventDefault();
    const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
    state.frame.w *= Math.exp(delta * 0.0015);
    changed();
  },
  { passive: false },
);

document.addEventListener("keydown", (event) => {
  if (!state.frame || state.busy) return;
  if (event.target.closest("input, select, textarea") || event.metaKey || event.ctrlKey || event.altKey) return;
  const f = state.frame;
  const step = (event.shiftKey ? 10 : 1) / view.k;
  const turn = event.shiftKey ? 5 : 0.5;
  const actions = {
    ArrowLeft: () => (f.cx -= step),
    ArrowRight: () => (f.cx += step),
    ArrowUp: () => (f.cy -= step),
    ArrowDown: () => (f.cy += step),
    "+": () => (f.w *= 1.05),
    "=": () => (f.w *= 1.05),
    "-": () => (f.w /= 1.05),
    "[": () => (f.angle -= turn),
    "{": () => (f.angle -= turn),
    "]": () => (f.angle += turn),
    "}": () => (f.angle += turn),
    0: () => (f.angle = 0),
    f: () => fill(),
    c: () => {
      f.cx = state.info.width / 2;
      f.cy = state.info.height / 2;
    },
    Enter: () => cut(),
  };
  const action = actions[event.key];
  if (!action) return;
  event.preventDefault();
  action();
  if (event.key !== "Enter") changed();
});

// ---------------------------------------------------------------- panel

function changed() {
  if (!state.frame) return;
  constrain();
  dropResults();
  $("angle").value = state.frame.angle.toFixed(1);
  $("angle-range").value = state.frame.angle;
  updateStats();
  redraw();
}

function updateStats() {
  const f = state.frame;
  const perTile = f.w / settings.tiles;
  const { tw, th, capped } = outputTile();
  const scale = perTile / tw;
  $("stats").innerHTML = "";
  const line = (label, value) => {
    const div = document.createElement("div");
    div.append(`${label} `);
    const b = document.createElement("b");
    b.textContent = value;
    div.append(b);
    $("stats").append(div);
  };
  line("Each image covers", `${fmt(perTile)} × ${fmt(perTile * settings.ratio)} px of the original`);
  const resize = Math.abs(scale - 1) < 0.005 ? "original resolution" : scale >= 1 ? `reduced ${scale.toFixed(2)}×` : `enlarged ${(1 / scale).toFixed(2)}×`;
  line("Output", `${settings.tiles} × ${fmt(tw)} × ${fmt(th)} px, ${resize}`);

  const warnings = [];
  if (perTile < tw - 0.5) {
    warnings.push(
      `Each image covers only ${fmt(perTile)} px of the original, less than ${fmt(tw)}: it will be enlarged and look soft. Make the frame larger.`,
    );
  }
  if (capped) {
    warnings.push(`At original resolution each image would exceed ${MAX_ORIGINAL / 1e6} megapixels: it is reduced to ${fmt(tw)} × ${fmt(th)} px.`);
  }
  if (!isInside()) warnings.push("The frame goes past the edge of the image: that part will be black.");
  $("warnings").replaceChildren(
    ...warnings.map((text) => {
      const p = document.createElement("p");
      p.className = "warning";
      p.textContent = text;
      return p;
    }),
  );
  $("generate").textContent = `Cut into ${settings.tiles} image${settings.tiles > 1 ? "s" : ""}`;
}

function readSettings({ keepHeight = false } = {}) {
  const old = state.frame ? frameHeight() : null;
  const tiles = Math.round(Number($("tiles").value));
  settings.tiles = Number.isFinite(tiles) ? Math.min(MAX_TILES, Math.max(1, tiles)) : settings.tiles;
  settings.ratio = Number($("shape").value);
  const width = Math.round(Number($("tile-width").value));
  settings.tileWidth = Number.isFinite(width) ? Math.min(4096, Math.max(320, width)) : settings.tileWidth;
  settings.quality = Number($("quality").value);
  settings.inside = $("inside").checked;
  settings.original = $("original").checked;
  $("tile-width").disabled = settings.original;
  $("quality-value").textContent = Math.round(settings.quality * 100);
  // more images extend the strip sideways instead of shrinking it
  if (state.frame && keepHeight) state.frame.w = (old * settings.tiles * settings.tileWidth) / tileHeight();
  changed();
}

$("tiles").addEventListener("input", () => readSettings({ keepHeight: true }));
$("tiles").addEventListener("change", () => ($("tiles").value = settings.tiles));
$("shape").addEventListener("change", () => readSettings());
$("tile-width").addEventListener("change", () => {
  readSettings();
  $("tile-width").value = settings.tileWidth;
});
$("quality").addEventListener("input", () => readSettings());
$("inside").addEventListener("change", () => readSettings());
$("original").addEventListener("change", () => readSettings());

for (const id of ["angle", "angle-range"]) {
  $(id).addEventListener("input", () => {
    const angle = Number($(id).value);
    if (!state.frame || !Number.isFinite(angle)) return;
    state.frame.angle = angle;
    changed();
  });
}

$("fit").addEventListener("click", fill);
$("center").addEventListener("click", () => {
  state.frame.cx = state.info.width / 2;
  state.frame.cy = state.info.height / 2;
  changed();
});
$("level").addEventListener("click", () => {
  state.frame.angle = 0;
  changed();
});

function showError(message) {
  $("error").textContent = message;
  $("error").hidden = !message;
}

function setBusy(busy) {
  state.busy = busy;
  $("controls").disabled = busy || !state.frame;
}

// ---------------------------------------------------------------- opening

async function open(file) {
  state.engine?.dispose();
  dropResults();
  showError("");
  Object.assign(state, { file, info: null, preview: null, frame: null });
  setBusy(true);
  draw();
  $("welcome").hidden = true;
  $("file-button").textContent = file.name;
  $("file-info").textContent = `${(file.size / 2 ** 20).toFixed(1)} MB`;
  const engine = (state.engine = new Engine(file));
  $("loading").hidden = false;
  $("loading-bar").value = 0;
  $("loading-text").textContent = "Reading the image…";
  try {
    const info = await engine.ready;
    $("file-info").textContent = `${fmt(info.width)} × ${fmt(info.height)} px, ${info.description}, ${(file.size / 2 ** 20).toFixed(1)} MB`;
    const scale = Math.min(1, PREVIEW_SIZE / Math.max(info.width, info.height));
    const pw = Math.max(1, Math.round(info.width * scale));
    const ph = Math.max(1, Math.round(info.height * scale));
    const pixels = await engine.render(
      { cx: info.width / 2, cy: info.height / 2, angle: 0, width: info.width, outW: pw, outH: ph, filter: scale < 0.5 ? "box" : "tent" },
      (fraction) => {
        $("loading-bar").value = fraction;
        $("loading-text").textContent = `Reading the image… ${Math.round(fraction * 100)} %`;
      },
    );
    if (state.engine !== engine) return;
    state.preview = await createImageBitmap(new ImageData(pixels, pw, ph));
    state.info = info;
    state.frame = { cx: info.width / 2, cy: info.height / 2, w: 0, angle: 0 };
    state.frame.w = largestWidth();
    layout();
    changed();
  } catch (err) {
    if (err instanceof Cancelled || state.engine !== engine) return;
    showError(`Cannot open ${file.name}: ${err.message}`);
    $("welcome").hidden = false;
  } finally {
    if (state.engine === engine) {
      $("loading").hidden = true;
      setBusy(false);
    }
  }
}

$("file").addEventListener("change", () => {
  const [file] = $("file").files;
  if (file) open(file);
  $("file").value = "";
});

const stage = $("stage");
let dragDepth = 0;
for (const target of [document.body]) {
  target.addEventListener("dragenter", (event) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    dragDepth++;
    stage.classList.add("dragging");
  });
  target.addEventListener("dragleave", () => {
    if (--dragDepth <= 0) {
      dragDepth = 0;
      stage.classList.remove("dragging");
    }
  });
  target.addEventListener("dragover", (event) => event.preventDefault());
  target.addEventListener("drop", (event) => {
    event.preventDefault();
    dragDepth = 0;
    stage.classList.remove("dragging");
    const file = [...(event.dataTransfer?.files || [])].find((f) => f.type.startsWith("image/") || /\.png$/i.test(f.name));
    if (file) open(file);
  });
}

// ---------------------------------------------------------------- cutting

function baseName() {
  return state.file.name.replace(/\.[^.]+$/, "") || "image";
}

function dropResults() {
  if (!state.results) return;
  for (const r of state.results) URL.revokeObjectURL(r.url);
  state.results = null;
  $("result").hidden = true;
}

/** Tile i of a strip of `count` tiles as an ImageData (a copy unless it is the only one). */
function tileImage(pixels, count, i, tw, th) {
  if (count === 1) return new ImageData(pixels, tw, th);
  const outW = count * tw;
  const tile = new ImageData(tw, th);
  for (let y = 0; y < th; y++) {
    const from = (y * outW + i * tw) * 4;
    tile.data.set(pixels.subarray(from, from + tw * 4), y * tw * 4);
  }
  return tile;
}

async function cut() {
  if (!state.frame || state.busy) return;
  const f = state.frame;
  const { tw, th } = outputTile();
  const n = settings.tiles;
  // Consecutive tiles are rendered together, as long as they fit in PASS_BUDGET: each
  // pass reads the file again, but memory stays bounded however large the tiles are.
  const perPass = Math.max(1, Math.min(n, Math.floor(PASS_BUDGET / (tw * th))));
  const passes = Math.ceil(n / perPass);
  dropResults();
  showError("");
  setBusy(true);
  $("progress").hidden = false;
  $("progress-bar").value = 0;
  $("progress-text").textContent = "Reading the image…";
  const engine = state.engine;
  try {
    const digits = n >= 10 ? 2 : 1;
    const canvas = new OffscreenCanvas(tw, th);
    const tileCtx = canvas.getContext("2d");
    const results = [];
    for (let pass = 0; pass < passes; pass++) {
      const first = pass * perPass;
      const count = Math.min(perPass, n - first);
      // the strip of tiles first .. first + count - 1, centred along the frame's width
      const centre = fromFrame(-f.w / 2 + ((first + count / 2) * f.w) / n, 0);
      const job = { cx: centre.x, cy: centre.y, angle: rad(f.angle), width: (count * f.w) / n, outW: count * tw, outH: th };
      const label = passes > 1 ? `Reading the image (${pass + 1}/${passes})…` : "Reading the image…";
      $("progress-text").textContent = label;
      let pixels = await engine.render(job, (fraction) => {
        $("progress-bar").value = (pass + fraction) / passes;
        $("progress-text").textContent = `${label} ${Math.round(fraction * 100)} %`;
      });
      $("progress-text").textContent = "Encoding…";
      for (let i = 0; i < count; i++) {
        tileCtx.putImageData(tileImage(pixels, count, i, tw, th), 0, 0);
        const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: settings.quality });
        const name = `${baseName()}_${String(first + i + 1).padStart(digits, "0")}.jpg`;
        results.push({ name, blob, url: URL.createObjectURL(blob) });
      }
      pixels = null;
    }
    state.results = results;
    showResults();
  } catch (err) {
    if (!(err instanceof Cancelled)) showError(`Could not cut the image: ${err.message}`);
  } finally {
    $("progress").hidden = true;
    setBusy(false);
  }
}

function showResults() {
  const results = state.results;
  $("thumbs").replaceChildren(
    ...results.map((r) => {
      const a = document.createElement("a");
      a.href = r.url;
      a.download = r.name;
      a.title = `${r.name}: click to download this image alone`;
      const img = document.createElement("img");
      img.src = r.url;
      img.alt = r.name;
      a.append(img);
      return a;
    }),
  );
  const size = results.reduce((s, r) => s + r.blob.size, 0);
  $("download").textContent = results.length > 1 ? `Download ${results.length} images (.zip)` : "Download the image";
  $("result-info").textContent = `${results.map((r) => r.name).join(", ")}: ${(size / 2 ** 20).toFixed(1)} MB. Post them in this order.`;
  $("save").hidden = !("showDirectoryPicker" in window);
  $("result").hidden = false;
}

function download(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

$("download").addEventListener("click", async () => {
  const results = state.results;
  if (!results) return;
  if (results.length === 1) download(results[0].blob, results[0].name);
  else download(await makeZip(results), `${baseName()}_carousel.zip`);
});

$("save").addEventListener("click", async () => {
  const results = state.results;
  if (!results) return;
  try {
    const dir = await window.showDirectoryPicker({ id: "frise-output", mode: "readwrite" });
    const existing = [];
    for (const r of results) {
      try {
        await dir.getFileHandle(r.name);
        existing.push(r.name);
      } catch {
        // does not exist yet
      }
    }
    if (existing.length && !window.confirm(`Replace ${existing.join(", ")} in ${dir.name}?`)) return;
    for (const r of results) {
      const handle = await dir.getFileHandle(r.name, { create: true });
      const writable = await handle.createWritable();
      await writable.write(r.blob);
      await writable.close();
    }
    $("result-info").textContent = `Saved ${results.length} image${results.length > 1 ? "s" : ""} in ${dir.name}.`;
  } catch (err) {
    if (err.name !== "AbortError") showError(`Could not save: ${err.message}`);
  }
});

$("generate").addEventListener("click", cut);
$("cancel").addEventListener("click", () => state.engine?.cancel());

readSettings();
layout();
