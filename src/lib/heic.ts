/**
 * HEIC / HEIF input (the iPhone camera format).
 *
 * HEIC is an HEVC (H.265) still image inside an ISO-BMFF container. Only
 * Safari decodes it natively; Chrome, Firefox and Edge don't, because HEVC is
 * patent-encumbered. So:
 *  1. Detect it from the bytes ("ftyp" box with a HEIF brand), not the
 *     extension — files are often renamed and Windows reports no MIME type.
 *  2. Try the browser's own decoder first (free and fast on Safari).
 *  3. Otherwise decode with libheif compiled to WebAssembly (the `heic-to`
 *     package, LGPL-3.0). It's ~3 MB, so it's loaded lazily, only the first
 *     time a HEIC file shows up. The rest of the app never pays for it.
 *
 * Output only: browsers can't ENCODE HEIC (and a WASM HEVC encoder would be
 * GPL and huge), so HEIC files are converted on export — JPEG by default.
 */

const HEIF_BRANDS = new Set([
  "heic",
  "heix",
  "heim",
  "heis",
  "hevc",
  "hevx",
  "mif1",
  "msf1",
  "avci",
]);

/** True if the bytes start with an ISO-BMFF "ftyp" box naming a HEIF brand. */
export function isHeicBytes(head: Uint8Array): boolean {
  if (head.length < 12) return false;
  const str = (o: number) => String.fromCharCode(head[o], head[o + 1], head[o + 2], head[o + 3]);
  if (str(4) !== "ftyp") return false;
  // major brand at 8, then compatible brands after the minor version (16..box end)
  if (HEIF_BRANDS.has(str(8))) return !isAvif(head);
  const boxEnd = Math.min(
    head.length,
    (head[0] << 24) | (head[1] << 16) | (head[2] << 8) | head[3]
  );
  for (let o = 16; o + 4 <= boxEnd; o += 4) if (HEIF_BRANDS.has(str(o))) return !isAvif(head);
  return false;
}

/** AVIF shares the container ("mif1" brand) but browsers decode it natively. */
function isAvif(head: Uint8Array): boolean {
  const s = String.fromCharCode(...head.subarray(8, Math.min(head.length, 64)));
  return s.includes("avif") || s.includes("avis");
}

export function looksLikeHeicName(file: File): boolean {
  return /\.(heic|heif)$/i.test(file.name) || /image\/hei[cf]/i.test(file.type);
}

export async function isHeicFile(file: File): Promise<boolean> {
  const head = new Uint8Array(await file.slice(0, 64).arrayBuffer());
  return isHeicBytes(head);
}

/** Accept images by MIME *or* extension — HEIC often arrives with an empty type. */
export function isImageFile(file: File): boolean {
  return file.type.startsWith("image/") || looksLikeHeicName(file);
}

/** `accept` attribute for file inputs: all images plus HEIC by extension. */
export const IMAGE_ACCEPT = "image/*,.heic,.heif";

/** Something drawable with natural dimensions — an <img> or a decoded bitmap. */
export type DecodedImage = CanvasImageSource & { naturalWidth: number; naturalHeight: number };

function tryNative(file: Blob): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img.naturalWidth > 0 ? img : null);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(null);
    };
    img.src = url;
  });
}

/**
 * Decode a HEIC file to something drawable. Applies the file's rotation
 * (iPhone portrait photos are stored sideways with a rotate instruction).
 */
export async function decodeHeic(file: Blob): Promise<DecodedImage> {
  const native = await tryNative(file);
  if (native) return native;
  let heicTo: typeof import("heic-to").heicTo;
  try {
    ({ heicTo } = await import("heic-to"));
  } catch {
    throw new Error("Couldn't load the HEIC decoder — check your connection and try again.");
  }
  const bitmap = await heicTo({ blob: file, type: "bitmap" });
  return Object.assign(bitmap, { naturalWidth: bitmap.width, naturalHeight: bitmap.height });
}

/**
 * A URL that an <img> can display for any supported file: the file itself,
 * or for HEIC on non-Safari browsers a small decoded JPEG preview.
 */
export async function displayUrl(file: File, maxSide = 512): Promise<string> {
  if (!(await isHeicFile(file)) || (await tryNative(file))) return URL.createObjectURL(file);
  const img = await decodeHeic(file);
  const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(img.naturalWidth * scale));
  c.height = Math.max(1, Math.round(img.naturalHeight * scale));
  c.getContext("2d")!.drawImage(img, 0, 0, c.width, c.height);
  const blob = await new Promise<Blob>((r) =>
    c.toBlob((b) => r(b ?? new Blob()), "image/jpeg", 0.85)
  );
  return URL.createObjectURL(blob);
}
