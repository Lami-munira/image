# Handoff — Image Studio

_Last updated 2026-12-06._

## Where things stand

- **Repo:** `~/Desktop/image`, branch `main`, remote `origin` → github.com/Lami-munira/image (deployed at image-bay-rho.vercel.app).
- **Last commit:** `82e097f Add light & dark mode with header toggle` (fast-forwarded from origin at the start of this session).
- **Everything below is UNCOMMITTED** in the working tree (~10 modified files, ~16 new files, ~7k lines). Per CLAUDE.md, only commit when the user explicitly asks.
- **Checks:** `npx tsc --noEmit`, `npm run lint`, `npx prettier --check src`, and `npm run build` all pass.
- **No browser QA yet.** Pure logic was tested with throwaway Node scripts (deleted), and HEIC decode was checked in headless Chrome via CDP. No UI flow has been clicked through end to end.
- **Plan:** [docs/ROADMAP.md](docs/ROADMAP.md) — Phase 1 status, "Next up" list, Phase 2 (backend) features.

## What was built this session

| Area                     | Files                                                         | Notes                                                                                                                                                                   |
| ------------------------ | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Aspect ratio + MP labels | `lib/image-utils.ts` (`aspectLabel`, `dimsLabel`)             | Shown in preview badge, crop/export/select panels, info cards.                                                                                                          |
| Export panel rework      | `components/editor/export-panel.tsx`                          | Every option shown for every format, with notes. Background preview on the canvas. PNG/WebP "Keep transparent / Fill with colour".                                      |
| DPI for all formats      | `lib/webp-dpi.ts`, `lib/bmp-encoder.ts`, `lib/image-utils.ts` | WebP via VP8X + EXIF chunk (validated with `webpinfo`/`dwebp`), BMP header. DPI is now always written (it was lost before when unchanged). Read back from BMP/WebP too. |
| Project history          | `lib/projects.ts`, `components/editor/projects-panel.tsx`     | IndexedDB, original → last saved, newest 30. History tab: "This session" / "All projects".                                                                              |
| Adjust & filters         | `lib/adjust.ts`, `components/editor/adjust-panel.tsx`         | Worker op `adjust`.                                                                                                                                                     |
| Select (pixel mode)      | `lib/mask.ts`, `components/select-canvas.tsx`                 | Wand, colour, brush, lasso, polygon, rect; grow/shrink/feather/invert; zoom to 32× with pixel grid; cut-out, delete, fill, crop/trim, apply filter to selection.        |
| Content-aware fill       | `lib/inpaint.ts` (+ Select action)                            | Smooth (Laplace pyramid) and Texture (PatchMatch). Worker op `inpaint`.                                                                                                 |
| Batch: ZIP + PDF         | `lib/batch.ts`, `components/batch/batch-studio.tsx`           | Deps `fflate`, `pdf-lib`.                                                                                                                                               |
| Compose (layers)         | `lib/compose.ts`, `components/compose/compose-studio.tsx`     | 20 blend/composite modes, transforms, undo, "Open in editor".                                                                                                           |
| HEIC input               | `lib/heic.ts` (+ loaders)                                     | Dep `heic-to` (LGPL-3.0), lazy-loaded ~3 MB chunk. Exports default to JPEG.                                                                                             |
| Crop editor              | `components/crop-editor.tsx`                                  | Pointer events (touch/pen).                                                                                                                                             |
| Wiring                   | `app/page.tsx`, `lib/engine.ts`, `lib/worker/processor.ts`    | Header modes Editor / Batch / Compose (kept mounted, hidden). Keyboard shortcuts gated to the active mode. New tabs Adjust, Select.                                     |
| Docs                     | `README.md`, `docs/ROADMAP.md`                                |                                                                                                                                                                         |

## Manual QA checklist (do this first)

1. Editor: upload PNG → Export as BMP/JPEG with a red background → preview shows red; downloaded file matches.
2. Export WebP at 300 DPI → re-open → DPI card shows 300.
3. Select: wand-click the cloud on the beige screenshot → Cut out → Export PNG → transparent background.
4. Select: select an object → Fill from surroundings (Texture and Smooth); ⌘Z undoes.
5. Adjust: each filter's preview matches the applied result.
6. History → All projects: export, reload page, entry shows original → saved; "Continue from saved" reopens.
7. Batch: drop several images incl. a `.heic` (thumbnail shows in Chrome) → ZIP download, check % saved → PDF with reordered pages.
8. Compose: two images, move/scale/rotate, multiply + punch-hole modes, Open in editor.
9. Mode switching: ⌘Z / Delete / arrows only affect the visible mode.
10. Touch device: crop handles, select brush, compose drag.

## Open decisions for the user

- **Commit / PR**: nothing committed yet. Ask before committing.
- **AI background removal**: the AGPL library vs building on `onnxruntime-web` with a permissive model.
- **Next feature**: see "Next up" in the roadmap (editable saved projects is the suggested next one).

## Gotchas

- Only `page.tsx` should own the global ⌘Z handler for the editor. Select and Compose register their own window key listeners, and Compose takes an `active` prop.
- `runOp` copies `src.data` before transferring to the worker. Keep that when adding ops (`PixelOp` in `worker/processor.ts` plus the `runLocal` switch in `engine.ts`).
- `loadImage` returns a `DecodedImage` (an `<img>` or an `ImageBitmap` with `naturalWidth`/`naturalHeight`). Don't assume `HTMLImageElement`.
- Headless Chrome `--dump-dom` fires on load and won't wait for async/WASM work. Use the DevTools protocol (`--remote-debugging-port` plus `Runtime.evaluate` with `awaitPromise`).
