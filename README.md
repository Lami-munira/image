# Image Studio

A browser-based image editing tool — everything is processed **locally**, nothing is uploaded.

Built with Next.js 16, React 19, and Tailwind CSS 4.

## Features

| Tool                    | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Resize**              | Real interpolation — every destination pixel is computed from its source neighborhood via inverse mapping `sc = (dc + 0.5)·Ssrc/Sdst − 0.5`, never stretched. Methods: **Nearest**, **Bilinear**, **Bicubic** (Keys, a = −0.5), **Lanczos3** (windowed sinc), **Area** (box average for strong downscales), plus **Auto**. Includes multiplier presets (×2…×10), aspect lock, and a side-by-side method comparison strip.                                                                |
| **Crop**                | Draggable crop box with 8 handles, aspect presets (1:1, 4:3, 16:9…), rule-of-thirds grid.                                                                                                                                                                                                                                                                                                                                                                                                |
| **Rotate & Flip**       | Lossless 90°/180° turns and horizontal/vertical mirrors; free-angle rotation by inverse mapping with bilinear/bicubic sampling and configurable corner fill.                                                                                                                                                                                                                                                                                                                             |
| **Blur**                | Gaussian convolution `e^(−x²/2σ²)`, two separable 1-D passes, radius ⌈3σ⌉, live preview.                                                                                                                                                                                                                                                                                                                                                                                                 |
| **Adjust**              | Brightness, contrast, exposure, gamma, saturation, hue, temperature (one LUT pass) plus filters: grayscale, sepia, invert, threshold (Otsu auto), posterize, sharpen (unsharp mask), Sobel edges, emboss, pixelate, auto-levels, histogram equalize, noise, vignette. Live preview.                                                                                                                                                                                                      |
| **Select (pixel mode)** | Treats the image as its W×H RGBA grid. Magic wand (tolerance, contiguous), select by colour, brush, lasso, polygon, rectangle; add / subtract / intersect; grow, shrink, feather, invert. Zoom to 32× with a pixel grid and RGBA readout. Actions: **cut out to a transparent background**, delete, fill, **content-aware fill from surroundings** (smooth or PatchMatch texture inpainting), crop to selection, trim transparent edges, and **apply any filter to just the selection**. |
| **Draw**                | Pen, eraser, line, rectangle, ellipse, arrow, and text — each stroke commits to the full-resolution pixels.                                                                                                                                                                                                                                                                                                                                                                              |
| **Export**              | PNG / JPEG / WebP / **real BMP** (hand-rolled 24-bit encoder). Every option is shown for every format: quality (JPEG/WebP; PNG/BMP are lossless), **DPI written for all four formats** (PNG pHYs, JPEG JFIF, WebP EXIF, BMP header) along with the resulting print size, and background colour (always applied for JPEG/BMP; optional "fill" for PNG/WebP), previewed live.                                                                                                              |
| **History**             | Two views. **This session:** the original plus the **last 10 edits**, each shown as a **before → after** thumbnail pair; click a step to jump back, and replayable edits (resize, crop, rotate, flip, blur) have **Run again**. **All projects:** every image you have opened, shown as **original → last saved** (your latest download), stored in IndexedDB on this device. You can reopen either version, re-download, or delete.                                                     |

All heavy pixel work runs in a **Web Worker** (separable kernels with precomputed
weight tables, premultiplied-alpha processing), so the UI never freezes on
large images. Undo/redo (`⌘Z` / `⌘⇧Z`) plus the visible History trail, both
backed by memory-capped snapshots (very large images may keep fewer than 10
edits to stay within the memory budget).

Dimensions are shown with their **aspect ratio** (exact like `16:9`, or nearest like `≈ 3:2`) and **pixel count** (MP). For JPEG/BMP export, the preview shows the chosen background colour behind transparent areas, so what you see is what downloads.

## iPhone photos (HEIC)

HEIC/HEIF files open in every mode (Editor, Batch, Compose). Safari decodes them natively; other browsers use libheif compiled to WebAssembly ([`heic-to`](https://www.npmjs.com/package/heic-to), LGPL-3.0). The decoder (~3 MB) is **loaded only when a HEIC file is opened**, so other users never download it. The photo's rotation is applied. Browsers can't _write_ HEIC, so exports default to **JPEG** (or pick PNG/WebP/BMP).

## Modes

- **Editor**: the single-image tools above.
- **Batch · ZIP & PDF**: drop many images, then **compress them into a ZIP** (keep / JPEG / WebP / PNG, quality, max side, before → after sizes and % saved) or **merge them into one PDF** (A4 / Letter / fit-to-image, orientation, margins, page order by drag). Uses `fflate` and `pdf-lib`, in the browser.
- **Compose · Layers**: merge and blend multiple images as layers: move, scale, rotate, flip, opacity and 20 blend / compositing modes (multiply, screen, overlay, clip, punch hole…), layer order and visibility, undo. Export the flattened result or open it in the Editor to keep editing.

## Roadmap

Planned features, including pixel-level masks, layers and blending, images → PDF, and the **Phase 2** backend features (generative fill, accounts, cloud save, share links), are in **[docs/ROADMAP.md](docs/ROADMAP.md)**.

## Fixed from the original version

- Resize used `canvas.drawImage` (browser smoothing) — replaced with real interpolation kernels.
- BMP export silently produced PNG bytes (`canvas.toBlob` doesn't support BMP).
- PNG → JPEG conversion flattened transparency to black; now uses a chosen background.
- JPEG/WebP quality was hardcoded to 0.95; now adjustable.
- Crop preview and download used two separate code paths; now one working-image state.

## Development

```bash
npm install
npm run dev           # http://localhost:3000
npm run build         # production build
npm run lint          # eslint
npm run format        # prettier — write
npm run format:check  # prettier — CI check
```

## Why pure TypeScript (not numpy/OpenCV)?

The pixel algorithms are hand-written **TypeScript array math** (`Float32Array` /
`Uint8ClampedArray` loops — the same operations numpy expresses) running in a
Web Worker. That keeps everything client-side: no uploads, no server, static
hosting. numpy lives in Python, so using it would mean adding a backend server
— a different architecture. The kernels here implement the same math directly.

## Structure

```
src/lib/
  resample.ts      # interpolation kernels + separable engine
  effects.ts       # Gaussian blur
  geometry.ts      # rotate / flip / crop / free rotation
  bmp-encoder.ts   # 24-bit BMP encoder
  engine.ts        # worker façade (promise-based ops)
  worker/processor.ts
  history.ts       # undo/redo stack
  inpaint.ts       # content-aware fill (Laplace pyramid + PatchMatch)
  projects.ts      # project history (IndexedDB: original → last saved)
  heic.ts          # HEIC detection + lazy WASM decode
  image-utils.ts   # file I/O, DPI byte-parsers, encoders
src/components/
  crop-editor.tsx  # crop modal
  draw-canvas.tsx  # annotation layer
  editor/          # tool panels (resize, rotate, blur, export, compare strip)
```
