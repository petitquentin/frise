# frise

Cut a very large image into a seamless Instagram carousel, in the browser.

**Use it at [frise.qpetit.com](https://frise.qpetit.com/).**

Open an image, choose how many posts the carousel has, then move, resize and turn the
frame over the picture. frise cuts what is inside into square (1080 × 1080) or portrait
(1080 × 1350) images that follow each other when you swipe.

- **Private.** The image never leaves your computer. The page is a few static files.
  Your browser reads the image and cuts it, and the page is not allowed to send
  anything anywhere (see [Privacy](#privacy)).
- **Huge images.** PNG files are decoded as a stream, so the whole image is never held
  in memory. A 20000 × 16000 PNG (320 megapixels) opens in about 5 s and is cut in
  about 3 s, with a few hundred megabytes of memory: an 8 GB laptop is enough.
- **Careful resampling.** frise averages in linear light with an anti-aliasing filter.
  It warns you when the frame covers fewer source pixels than the output, because the
  images would then be enlarged and look soft.

## Use

1. Open an image, or drop it on the page.
2. Set the number of images and their shape. The frame starts as large as the image
   allows.
3. Drag inside the frame to move it, drag a corner to resize it, and drag the round
   handle to turn it (hold Shift for 15° steps). The wheel resizes it, and so do
   + and −. The arrow keys move it, [ and ] turn it, F fills the image, 0 levels it.
4. **Cut**, then **Download** a zip of the images (named `name_1.jpg`, `name_2.jpg`…
   in carousel order), or **Save to a folder** (Chrome and Edge, over HTTPS or on
   localhost).

The output section sets the tile width (1080 px by default, the width Instagram
displays) and the JPEG quality. Tick **Original resolution** to keep every source pixel
instead: each image is then as large as the area it covers (up to 50 megapixels per
image), for archiving or printing. Instagram scales them down itself when you post.
Large images are cut a few at a time, which reads the file once per batch.

## Run it

The page has to be served over HTTP: browsers do not run module workers from `file://`.

```bash
node tools/serve.js          # http://127.0.0.1:8080, with the production headers
```

Any static file server works if you send the headers in [deploy/](deploy/). For a
Raspberry Pi on your network, see [deploy/Caddyfile](deploy/Caddyfile) (or
[deploy/nginx.conf](deploy/nginx.conf)). Copy `src/` to the server. There is nothing
to build.

## Privacy

The server only hands out the page's files. Nothing about your image goes back to it:

- the image is opened with a file picker and read by your browser;
- the page's Content-Security-Policy contains `connect-src 'none'` and
  `form-action 'none'`, so the browser itself refuses any request the page or its
  worker might try (fetch, XHR, WebSocket, form), even from buggy code;
- there are no third-party scripts, fonts or analytics, and no dependencies at all: the
  fonts (Instrument Sans, JetBrains Mono) are served with the page.

To check it, open the developer tools, go to the Network tab, then open and cut an
image. No request appears after the page has loaded.

The policy is also set in a `<meta>` tag, which covers the page wherever it is hosted.
The worker is covered only by the HTTP header, so serve frise with the headers from
`deploy/`.

## How it works

- `src/core.js` parses the PNG chunks and streams the image data through the browser's
  native `DecompressionStream`. It undoes the PNG filters one scanline at a time, so
  only two rows are in memory. Every PNG colour type and bit depth is supported
  (1–16 bits, palette, transparency), except interlaced files.
- Each source pixel, converted to linear light, is splatted onto the output grid with
  a tent filter. When the frame is shrunk, the filter is one output pixel wide, which
  anti-aliases. When it is enlarged, it is one source pixel wide, which amounts to
  bilinear interpolation. The preview uses the same code with a cheaper box filter.
- Nothing is cached: the file is read again for every cut. Reading stops at the last
  row the frame touches.
- Decoding runs in a worker (`src/worker.js`). The page (`src/app.js`) only draws the
  preview and the frame, and encodes the JPEG files.

**Limits.** Colour profiles are ignored: images are taken as sRGB, which is what
Instagram expects. Interlaced PNG, JPEG, WebP and the other formats go through the
browser's own decoder. That works for ordinary sizes, but not for very large images:
save those as non-interlaced PNG. Transparent areas, and parts of the frame outside the
image, come out black.

## Develop

No dependencies, no build: plain JavaScript modules. Node 20 or newer runs the tests.

```bash
npm test                                         # decoder and resampling, under Node
node tools/make-big-png.js /tmp/big.png 20000 16000 8   # a large test image
node tools/bench.js /tmp/big.png                 # time and memory, without a browser
node tools/serve.js & node tools/e2e.js /tmp/big.png /tmp/e2e   # headless Chrome
```

## License

MIT, see [LICENSE](LICENSE). The fonts in `src/fonts/` are under the SIL Open Font
License (`OFL-*.txt` next to them).
