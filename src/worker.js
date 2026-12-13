// Decoding and resampling run here, off the page's thread. The worker keeps the
// opened image; it reads the file again for every render instead of holding its pixels.

import { openSource, render } from "./core.js";

let source = null;

self.onmessage = async ({ data: msg }) => {
  const { id } = msg;
  try {
    if (msg.type === "open") {
      source = await openSource(msg.file);
      self.postMessage({ id, type: "done", result: source.info });
    } else if (msg.type === "render") {
      const pixels = await render(source, msg.job, (fraction) =>
        self.postMessage({ id, type: "progress", fraction }),
      );
      self.postMessage({ id, type: "done", result: pixels }, [pixels.buffer]);
    }
  } catch (err) {
    self.postMessage({ id, type: "error", message: err.message || String(err) });
  }
};
