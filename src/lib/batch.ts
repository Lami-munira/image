import {
  PDFDocument,
  clip,
  endPath,
  popGraphicsState,
  pushGraphicsState,
  rectangle,
} from "pdf-lib";
import type { PDFImage } from "pdf-lib";
import { zipSync, type Zippable } from "fflate";
import { engineResize } from "./engine";
import { encodeImage, extractDpi, imgToRaw, loadImage } from "./image-utils";
import { isHeicBytes } from "./heic";

/* ------------------------------------------------------------------ */
/* Shared helpers                                                      */
/* ------------------------------------------------------------------ */

type SrcFormat = "jpeg" | "png" | "webp" | "bmp" | "heic" | "other";

function splitName(name: string): { base: string; ext: string } {
  const i = name.lastIndexOf(".");
  if (i <= 0) return { base: name, ext: "" };
  return { base: name.slice(0, i), ext: name.slice(i + 1) };
}

/** Sniff the real format from magic bytes, falling back to MIME / extension. */
function sniffFormat(head: Uint8Array, file: File): SrcFormat {
  if (head[0] === 0xff && head[1] === 0xd8) return "jpeg";
  if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return "png";
  if (head[0] === 0x42 && head[1] === 0x4d) return "bmp";
  if (isHeicBytes(head)) return "heic";
  if (
    head[0] === 0x52 &&
    head[1] === 0x49 &&
    head[8] === 0x57 &&
    head[9] === 0x45 &&
    head[10] === 0x42 &&
    head[11] === 0x50
  )
    return "webp";
  const t = file.type.toLowerCase();
  const ext = splitName(file.name).ext.toLowerCase();
  if (t === "image/jpeg" || ext === "jpg" || ext === "jpeg") return "jpeg";
  if (t === "image/png" || ext === "png") return "png";
  if (t === "image/webp" || ext === "webp") return "webp";
  if (t === "image/bmp" || ext === "bmp") return "bmp";
  return "other";
}

function safeDpi(buffer: ArrayBuffer): number {
  try {
    return extractDpi(buffer);
  } catch {
    return 72;
  }
}

function hasTransparency(data: Uint8ClampedArray): boolean {
  for (let i = 3; i < data.length; i += 4) if (data[i] < 255) return true;
  return false;
}

function toBlob(data: Uint8Array, type: string): Blob {
  return new Blob([data as BlobPart], { type });
}

/* ------------------------------------------------------------------ */
/* Compress                                                            */
/* ------------------------------------------------------------------ */

export interface CompressOptions {
  format: "keep" | "jpeg" | "webp" | "png";
  /** 1..100, used for JPEG / WebP output. */
  quality: number;
  /** Longest side limit in px. Only ever downscales; aspect is kept. */
  maxSide?: number;
  /** Carry the source DPI into PNG / JPEG output. */
  keepDpi: boolean;
  /** CSS color used to flatten transparency when writing JPEG / BMP. */
  background: string;
}

export interface CompressResult {
  blob: Blob;
  name: string;
  width: number;
  height: number;
  before: number;
  after: number;
  /** True when re-encoding would have grown the file, so the original bytes were kept. */
  keptOriginal: boolean;
  /** Human-readable caveat (BMP uncompressed, GIF flattened, ...). */
  note?: string;
}

export async function compressImage(file: File, opts: CompressOptions): Promise<CompressResult> {
  const { img, buffer } = await loadImage(file);
  const srcFormat = sniffFormat(new Uint8Array(buffer, 0, Math.min(64, buffer.byteLength)), file);
  const before = file.size;

  let target: "jpeg" | "webp" | "png" | "bmp";
  let note: string | undefined;
  if (opts.format === "keep") {
    if (srcFormat === "heic") {
      // Browsers can't encode HEIC; JPEG is the closest (photo, no transparency)
      target = "jpeg";
      note = "HEIC can't be written in the browser, saved as JPEG";
    } else if (srcFormat === "other") {
      target = "png";
      note = "Unsupported source format, saved as PNG";
    } else {
      target = srcFormat;
      if (srcFormat === "bmp")
        note = "BMP is uncompressed, so it stays large. Pick PNG or JPEG to shrink it";
    }
  } else {
    target = opts.format;
  }

  let raw = imgToRaw(img);
  let resized = false;
  if (opts.maxSide && opts.maxSide > 0 && Math.max(raw.width, raw.height) > opts.maxSide) {
    const s = opts.maxSide / Math.max(raw.width, raw.height);
    const nw = Math.max(1, Math.round(raw.width * s));
    const nh = Math.max(1, Math.round(raw.height * s));
    raw = await engineResize(raw, nw, nh, "auto");
    resized = true;
  }

  const { blob, ext } = await encodeImage(raw, {
    format: target,
    quality: opts.quality,
    dpi: opts.keepDpi ? safeDpi(buffer) : undefined,
    background: opts.background,
  });

  const formatChanged = target !== srcFormat;
  if (!resized && !formatChanged && blob.size >= before) {
    return {
      blob: file,
      name: file.name,
      width: raw.width,
      height: raw.height,
      before,
      after: before,
      keptOriginal: true,
      note,
    };
  }

  return {
    blob,
    name: `${splitName(file.name).base}.${ext}`,
    width: raw.width,
    height: raw.height,
    before,
    after: blob.size,
    keptOriginal: false,
    note,
  };
}

/* ------------------------------------------------------------------ */
/* ZIP                                                                 */
/* ------------------------------------------------------------------ */

/** `a.jpg, a.jpg` -> `a.jpg, a (2).jpg`. Case-insensitive, like most file systems. */
export function dedupeNames(names: string[]): string[] {
  const used = new Set<string>();
  return names.map((name) => {
    let candidate = name;
    if (used.has(candidate.toLowerCase())) {
      const { base, ext } = splitName(name);
      let n = 2;
      do {
        candidate = ext ? `${base} (${n}).${ext}` : `${base} (${n})`;
        n++;
      } while (used.has(candidate.toLowerCase()));
    }
    used.add(candidate.toLowerCase());
    return candidate;
  });
}

export function zipLevel(name: string): 0 | 6 {
  const ext = splitName(name).ext.toLowerCase();
  return ext === "jpg" || ext === "jpeg" || ext === "webp" || ext === "png" ? 0 : 6;
}

export function buildZip(entries: { name: string; data: Uint8Array }[]): Blob {
  const names = dedupeNames(entries.map((e) => e.name));
  const zippable: Zippable = {};
  entries.forEach((e, i) => {
    zippable[names[i]] = [e.data, { level: zipLevel(names[i]) }];
  });
  return toBlob(zipSync(zippable), "application/zip");
}

/* ------------------------------------------------------------------ */
/* PDF                                                                 */
/* ------------------------------------------------------------------ */

export interface PdfOptions {
  pageSize: "fit" | "a4" | "letter";
  orientation: "auto" | "portrait" | "landscape";
  marginMm: number;
  fit: "contain" | "cover";
  /** 1..100, used when an image has to be re-encoded as JPEG. */
  quality: number;
  title?: string;
}

export interface PdfHooks {
  onProgress?: (done: number, total: number, name: string) => void;
  /** A file that failed is skipped; this reports why. `index` is its position in `files`. */
  onError?: (index: number, error: Error) => void;
}

export const A4_PT = { w: 595.28, h: 841.89 };
export const LETTER_PT = { w: 612, h: 792 };
/** PDF viewers cap page size around 200 inches. */
export const MAX_PAGE_PT = 14400;
const PRINT_DPI = 300;

export const mmToPt = (mm: number) => (mm / 25.4) * 72;
export const pxToPt = (px: number, dpi: number) => (px / dpi) * 72;

/** Image DPI metadata is sometimes 0 or nonsense; fall back to 96 then. */
export function resolveDpi(dpi: number): number {
  return Number.isFinite(dpi) && dpi >= 30 && dpi <= 1200 ? dpi : 96;
}

export interface PageLayout {
  pageW: number;
  pageH: number;
  /** Where the image is drawn (PDF origin is bottom-left). */
  x: number;
  y: number;
  w: number;
  h: number;
  /** Clip rect for cover mode. */
  clip: { x: number; y: number; w: number; h: number } | null;
}

/**
 * In "fit" mode the page is the image's physical size at its DPI, plus the
 * margin on every side.
 */
export function computeLayout(
  imgW: number,
  imgH: number,
  dpi: number,
  opts: Pick<PdfOptions, "pageSize" | "orientation" | "marginMm" | "fit">
): PageLayout {
  if (opts.pageSize === "fit") {
    const d = resolveDpi(dpi);
    const m = Math.max(0, mmToPt(opts.marginMm));
    let w = pxToPt(imgW, d);
    let h = pxToPt(imgH, d);
    let margin = m;
    const k = Math.min(1, MAX_PAGE_PT / Math.max(w + 2 * m, h + 2 * m));
    w *= k;
    h *= k;
    margin *= k;
    return { pageW: w + 2 * margin, pageH: h + 2 * margin, x: margin, y: margin, w, h, clip: null };
  }

  const base = opts.pageSize === "a4" ? A4_PT : LETTER_PT;
  const landscape = opts.orientation === "auto" ? imgW > imgH : opts.orientation === "landscape";
  const pageW = landscape ? base.h : base.w;
  const pageH = landscape ? base.w : base.h;
  const margin = Math.min(Math.max(0, mmToPt(opts.marginMm)), Math.min(pageW, pageH) * 0.4);
  const cw = pageW - 2 * margin;
  const ch = pageH - 2 * margin;
  const s = opts.fit === "cover" ? Math.max(cw / imgW, ch / imgH) : Math.min(cw / imgW, ch / imgH);
  const w = imgW * s;
  const h = imgH * s;
  return {
    pageW,
    pageH,
    x: margin + (cw - w) / 2,
    y: margin + (ch - h) / 2,
    w,
    h,
    clip: opts.fit === "cover" ? { x: margin, y: margin, w: cw, h: ch } : null,
  };
}

/** EXIF orientation tag (1..8) of a JPEG, or 1 when absent. */
export function jpegOrientation(b: Uint8Array): number {
  if (b[0] !== 0xff || b[1] !== 0xd8) return 1;
  let o = 2;
  while (o + 4 < b.length) {
    if (b[o] !== 0xff) {
      o++;
      continue;
    }
    const m = b[o + 1];
    if (m === 0xff) {
      o++;
      continue;
    }
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
      o += 2;
      continue;
    }
    if (m === 0xda || m === 0xd9) break;
    const len = (b[o + 2] << 8) | b[o + 3];
    // APP1 "Exif\0\0"
    if (
      m === 0xe1 &&
      b[o + 4] === 0x45 &&
      b[o + 5] === 0x78 &&
      b[o + 6] === 0x69 &&
      b[o + 7] === 0x66
    ) {
      const t = o + 10;
      const le = b[t] === 0x49;
      const r16 = (p: number) => (le ? b[p] | (b[p + 1] << 8) : (b[p] << 8) | b[p + 1]);
      const r32 = (p: number) => (le ? r16(p) + r16(p + 2) * 65536 : r16(p) * 65536 + r16(p + 2));
      const ifd = t + r32(t + 4);
      const n = Math.min(r16(ifd), 64);
      for (let i = 0; i < n; i++) {
        const e = ifd + 2 + i * 12;
        if (r16(e) === 0x0112) return r16(e + 8) || 1;
      }
      return 1;
    }
    o += 2 + len;
  }
  return 1;
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

async function embedFile(
  doc: PDFDocument,
  file: File,
  opts: PdfOptions
): Promise<{ image: PDFImage; layout: PageLayout }> {
  const { img, buffer } = await loadImage(file);
  const bytes = new Uint8Array(buffer);
  const fmt = sniffFormat(bytes, file);
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  const dpi = safeDpi(buffer);
  const layout = computeLayout(w, h, dpi, opts);

  // Downscale only when the image carries well over 300 DPI at its printed size.
  const maxPx = Math.ceil((layout.w / 72) * PRINT_DPI);
  const tooBig = w > maxPx * 1.05;
  const rotated = fmt === "jpeg" && jpegOrientation(bytes) !== 1;

  if (!tooBig && !rotated) {
    if (fmt === "jpeg") return { image: await doc.embedJpg(bytes), layout };
    if (fmt === "png") return { image: await doc.embedPng(bytes), layout };
  }

  // Re-encode through a canvas. The browser applies EXIF rotation here.
  let raw = imgToRaw(img);
  if (tooBig) {
    const tw = Math.max(1, maxPx);
    const th = Math.max(1, Math.round((h * tw) / w));
    raw = await engineResize(raw, tw, th, "auto");
  }
  const alpha = fmt !== "jpeg" && hasTransparency(raw.data);
  const { blob } = await encodeImage(raw, {
    format: alpha ? "png" : "jpeg",
    quality: opts.quality,
    background: "#ffffff",
  });
  const out = new Uint8Array(await blob.arrayBuffer());
  const image = alpha ? await doc.embedPng(out) : await doc.embedJpg(out);
  return { image, layout };
}

export async function buildPdf(
  files: File[],
  opts: PdfOptions,
  hooks: PdfHooks = {}
): Promise<Blob> {
  const doc = await PDFDocument.create();
  doc.setTitle(opts.title || "Images");
  doc.setCreator("Image Studio");
  doc.setProducer("Image Studio (pdf-lib)");

  let pages = 0;
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    await tick();
    try {
      const { image, layout } = await embedFile(doc, file, opts);
      const page = doc.addPage([layout.pageW, layout.pageH]);
      if (layout.clip) {
        const c = layout.clip;
        page.pushOperators(pushGraphicsState(), rectangle(c.x, c.y, c.w, c.h), clip(), endPath());
      }
      page.drawImage(image, { x: layout.x, y: layout.y, width: layout.w, height: layout.h });
      if (layout.clip) page.pushOperators(popGraphicsState());
      pages++;
    } catch (err) {
      hooks.onError?.(i, err instanceof Error ? err : new Error(String(err)));
    }
    hooks.onProgress?.(i + 1, files.length, file.name);
  }

  if (pages === 0) throw new Error("No images could be added to the PDF");
  return toBlob(await doc.save(), "application/pdf");
}
