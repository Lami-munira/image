# Roadmap

Image Studio is **client-only** today: every pixel operation runs in the browser, nothing is
uploaded, and it deploys as a static site. Phase 1 keeps it that way. Phase 2 covers the
features that genuinely need a server or a paid AI API.

## Phase 1 — in the browser (no backend)

| Feature                            | Approach                                                                                                                                                                          |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ✅ **Pixel mode / mask selection** | `getImageData` gives a flat `Uint8ClampedArray` of `w × h × 4` (R, G, B, **A**). Build a selection mask (`Uint8Array(w·h)`), then apply any operation only where the mask is set. |
| ✅ Magic wand                      | Flood fill from a clicked pixel with a colour-distance tolerance.                                                                                                                 |
| ✅ Colour key                      | Remove every pixel near a picked colour (green-screen style).                                                                                                                     |
| ✅ Lasso / polygon / brush mask    | Rasterise the outline or brush strokes into the mask.                                                                                                                             |
| ✅ **Transparent cut-out**         | Set alpha = 0 outside the mask, export PNG/WebP (JPEG/BMP have no alpha). Edge clean-up: erode/dilate + feather.                                                                  |
| ✅ Fill the gap                    | Solid colour, another image, or **content-aware fill**: hand-written multi-scale Laplace (smooth) and PatchMatch (texture) inpainting, no OpenCV.                                 |
| ✅ Adjustments & filters           | Point ops (brightness, contrast, gamma, HSL, threshold), histogram (levels, equalise), convolution (sharpen, edges), block ops (pixelate/mosaic, posterize, dither).              |
| ✅ **Layers, merge & blend**       | One canvas per layer with transform, opacity, mask and blend mode (`globalCompositeOperation`: multiply, screen, overlay…); flatten only on export so each layer stays editable.  |
| ✅ **Images → PDF**                | `pdf-lib`: reorder pages, A4 / Letter / fit-to-image, orientation, margins; DPI sets the printed size.                                                                            |
| ✅ Batch export (ZIP compression)  | Compress many files (format, quality, max side) and download as ZIP (`fflate`), with before → after sizes.                                                                        |
| Background removal (AI)            | Open decision: `@imgly/background-removal` is **AGPL** (would force the app open-source) and ~40 MB. Alternative: `onnxruntime-web` + a permissive model (e.g. MODNet).           |
| Saved projects                     | ✅ Done: project history in IndexedDB (original → last saved). Next: persist the full layer/edit stack as JSON so a project reopens fully editable.                               |
| ✅ HEIC / HEIF input (iPhone)      | Native decode on Safari, lazy-loaded libheif WASM (`heic-to`, LGPL-3.0) elsewhere. Can't be written; exports default to JPEG.                                                     |
| ✅ DPI for every export format     | PNG pHYs, JPEG JFIF, WebP EXIF chunk, BMP header; always written (canvas re-encode drops it).                                                                                     |

### Next up (Phase 1)

1. **Manual browser QA** of the new tools (see `handoff.md`). Nothing has been clicked through end-to-end yet.
2. **Fully editable saved projects**: persist the edit stack / Compose layers as JSON + blobs in IndexedDB so a project reopens with its history.
3. **Background removal**: decide the licence route above.
4. Content-aware fill: progress + cancel for the Texture method; structure (line) continuation.
5. Batch extras: rename pattern, watermark / text, PDF → images, GIF frames.
6. Tests: there is no test runner yet; add Vitest for the pure `src/lib/*` math (mask, adjust, inpaint, encoders).

## Phase 2 — needs a backend

These break the "nothing leaves your device" model, so they should be **opt-in** and clearly
labelled in the UI.

### Generative fill for large gaps

Small holes can be inpainted in the browser (Phase 1). Filling a **large** removed area
believably — e.g. erasing a person and reconstructing the scene behind them — needs a diffusion
model.

- **Options:** a hosted image-generation API (pay per call), or a self-hosted model on a GPU server.
- **Flow:** browser sends the image + mask → API route → model → returns the filled image →
  committed as a normal history step (undoable).
- **Backend pieces:** a Next.js API route (or serverless function) that holds the API key — the
  key must never ship to the browser; per-user rate limiting; image size limits.
- **Cost:** per-request API fees, so it pairs naturally with accounts (quotas) below.

### User accounts

- Sign-in (OAuth / email magic link), e.g. Auth.js, Clerk or Supabase Auth.
- Needed for quotas on paid features, cloud save and share links.

### Cloud save & sync

- Today, project history lives in the browser's IndexedDB — it's per-device and is lost if the
  user clears site data.
- Phase 2: upload originals + exports + the edit stack to object storage (S3 / R2 / Supabase
  Storage), with project metadata in a database (Postgres). Same original → last saved model,
  available on any device.

### Share links

- A public, unguessable URL (`/s/<id>`) that shows the exported image, optionally with a
  before/after slider.
- Needs storage + a DB row (owner, expiry, view count); signed URLs for private shares.

### What Phase 2 adds to the stack

| Piece                             | Purpose                                      |
| --------------------------------- | -------------------------------------------- |
| API routes / serverless functions | Hold secrets, call AI APIs, sign upload URLs |
| Database (Postgres)               | Users, projects, share links, quotas         |
| Object storage (S3 / R2)          | Original and exported images                 |
| Auth provider                     | Sign-in, sessions                            |
| AI provider or GPU host           | Generative fill                              |

Vercel can host all of it (API routes + a managed Postgres/Blob store), so the deployment model
barely changes. Only these features would cost money to run.
