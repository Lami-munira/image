/**
 * DPI metadata for WebP.
 *
 * WebP has no native resolution field; tools (Photoshop, exiftool, GIMP) read
 * it from an EXIF chunk: a little TIFF structure with XResolution /
 * YResolution (RATIONAL) and ResolutionUnit (2 = inch).
 *
 * A WebP file is a RIFF container: "RIFF" <size> "WEBP" then chunks
 * (<fourcc><u32 LE size><payload, padded to even>). Metadata chunks are only
 * allowed in the "extended" layout, which starts with a VP8X chunk whose flag
 * bits announce them (EXIF = 0x08, alpha = 0x10). Browsers emit the simple
 * layout (just "VP8 " or "VP8L"), so we add VP8X when missing, set the EXIF
 * flag, append the EXIF chunk after the image data, and fix the RIFF size.
 */

const fourcc = (b: Uint8Array, o: number) =>
  String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

function isWebp(b: Uint8Array): boolean {
  return b.length >= 20 && fourcc(b, 0) === "RIFF" && fourcc(b, 8) === "WEBP";
}

interface Chunk {
  id: string;
  /** Full chunk bytes incl. header and padding. */
  bytes: Uint8Array;
  payload: Uint8Array;
}

function readChunks(b: Uint8Array): Chunk[] {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const out: Chunk[] = [];
  let o = 12;
  while (o + 8 <= b.length) {
    const id = fourcc(b, o);
    const size = v.getUint32(o + 4, true);
    const end = Math.min(b.length, o + 8 + size + (size & 1));
    out.push({ id, bytes: b.subarray(o, end), payload: b.subarray(o + 8, o + 8 + size) });
    o = end;
  }
  return out;
}

function makeChunk(id: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.length + (payload.length & 1));
  for (let i = 0; i < 4; i++) out[i] = id.charCodeAt(i);
  new DataView(out.buffer).setUint32(4, payload.length, true);
  out.set(payload, 8);
  return out;
}

/** Minimal little-endian TIFF: IFD0 with XResolution, YResolution, ResolutionUnit=inch. */
function exifResolution(dpi: number): Uint8Array {
  const buf = new Uint8Array(8 + 2 + 3 * 12 + 4 + 16);
  const v = new DataView(buf.buffer);
  buf.set([0x49, 0x49, 0x2a, 0x00]); // "II*\0"
  v.setUint32(4, 8, true); // IFD0 offset
  v.setUint16(8, 3, true); // 3 entries
  const ratOff = 8 + 2 + 3 * 12 + 4; // rationals after IFD + next-IFD pointer
  const entry = (i: number, tag: number, type: number, value: number) => {
    const o = 10 + i * 12;
    v.setUint16(o, tag, true);
    v.setUint16(o + 2, type, true);
    v.setUint32(o + 4, 1, true); // count
    v.setUint32(o + 8, value, true); // value or offset
  };
  entry(0, 0x011a, 5, ratOff); // XResolution  RATIONAL
  entry(1, 0x011b, 5, ratOff + 8); // YResolution  RATIONAL
  entry(2, 0x0128, 3, 2); // ResolutionUnit SHORT = inch
  v.setUint32(46, 0, true); // no next IFD
  for (const o of [ratOff, ratOff + 8]) {
    v.setUint32(o, Math.round(dpi), true);
    v.setUint32(o + 4, 1, true);
  }
  return buf;
}

/** Return a copy of a WebP file with DPI stored in its EXIF chunk. */
export function patchWebpDpi(buffer: ArrayBuffer, dpi: number, hasAlpha: boolean): ArrayBuffer {
  const b = new Uint8Array(buffer);
  if (!isWebp(b)) return buffer;
  const chunks = readChunks(b).filter((c) => c.id !== "EXIF");
  let vp8x = chunks.find((c) => c.id === "VP8X");

  if (!vp8x) {
    // Canvas size comes from the bitstream header of VP8 / VP8L
    const img = chunks.find((c) => c.id === "VP8 " || c.id === "VP8L");
    if (!img) return buffer;
    const p = img.payload;
    let w: number, h: number;
    if (img.id === "VP8L") {
      const bits = p[1] | (p[2] << 8) | (p[3] << 16) | (p[4] << 24);
      w = (bits & 0x3fff) + 1;
      h = ((bits >>> 14) & 0x3fff) + 1;
    } else {
      w = (p[6] | (p[7] << 8)) & 0x3fff;
      h = (p[8] | (p[9] << 8)) & 0x3fff;
    }
    const payload = new Uint8Array(10);
    payload[0] = hasAlpha ? 0x10 : 0;
    const cw = w - 1;
    const ch = h - 1;
    payload.set([cw & 255, (cw >> 8) & 255, (cw >> 16) & 255], 4);
    payload.set([ch & 255, (ch >> 8) & 255, (ch >> 16) & 255], 7);
    const bytes = makeChunk("VP8X", payload);
    vp8x = { id: "VP8X", bytes, payload: bytes.subarray(8, 18) };
    chunks.unshift(vp8x);
  }
  vp8x.payload[0] |= 0x08; // EXIF present
  chunks.push({ id: "EXIF", ...wrap(makeChunk("EXIF", exifResolution(dpi))) });

  const body = chunks.reduce((n, c) => n + c.bytes.length, 0);
  const out = new Uint8Array(12 + body);
  out.set(b.subarray(0, 12));
  new DataView(out.buffer).setUint32(4, 4 + body, true); // RIFF size = "WEBP" + chunks
  let o = 12;
  for (const c of chunks) {
    out.set(c.bytes, o);
    o += c.bytes.length;
  }
  return out.buffer;
}

function wrap(bytes: Uint8Array) {
  return { bytes, payload: bytes.subarray(8) };
}

/** Read XResolution (as DPI) from a WebP's EXIF chunk, or null. */
export function readWebpDpi(buffer: ArrayBuffer): number | null {
  const b = new Uint8Array(buffer);
  if (!isWebp(b)) return null;
  const exif = readChunks(b).find((c) => c.id === "EXIF");
  if (!exif) return null;
  let t = exif.payload;
  // Some writers keep the JPEG-style "Exif\0\0" prefix
  if (fourcc(t, 0) === "Exif") t = t.subarray(6);
  if (t.length < 8) return null;
  const v = new DataView(t.buffer, t.byteOffset, t.byteLength);
  const le = t[0] === 0x49;
  const ifd = v.getUint32(4, le);
  if (ifd + 2 > t.length) return null;
  const n = v.getUint16(ifd, le);
  let x: number | null = null;
  let unit = 2;
  for (let i = 0; i < n; i++) {
    const o = ifd + 2 + i * 12;
    if (o + 12 > t.length) break;
    const tag = v.getUint16(o, le);
    if (tag === 0x011a) {
      const off = v.getUint32(o + 8, le);
      if (off + 8 <= t.length) {
        const den = v.getUint32(off + 4, le);
        if (den) x = v.getUint32(off, le) / den;
      }
    } else if (tag === 0x0128) {
      unit = v.getUint16(o + 8, le);
    }
  }
  if (x === null) return null;
  return Math.round(unit === 3 ? x * 2.54 : x);
}
