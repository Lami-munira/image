import type { CropRect, RawImage } from "./image-utils";
import { cropImage } from "./geometry";

/**
 * Pixel selections ("masks").
 *
 * A mask is one byte per pixel, row-major, same W×H as the image:
 *
 *     m[y·W + x] ∈ 0..255     0 = not selected, 255 = fully selected
 *
 * Values in between are partial selection (after feathering): every action
 * blends by t = m/255, so a soft edge becomes a soft cut-out / soft fill.
 *
 * Everything here is pure (no DOM), so it can run in a worker. Selection
 * builders return a NEW mask; image actions return a NEW RawImage and never
 * mutate their source. The only in-place function is `brushStamp`, which is
 * meant for live painting into a working copy.
 */

export type Mask = Uint8Array;
export type CombineMode = "replace" | "add" | "subtract" | "intersect";
export interface Pt {
  x: number;
  y: number;
}

// ————————————————————————— colour matching —————————————————————————

/**
 * Colour distance is Euclidean in RGBA space:
 *
 *     d = √(ΔR² + ΔG² + ΔB² + ΔA²),   d_max = √(4·255²) = 510
 *
 * Tolerance t ∈ 0..100 maps linearly to a radius t/100 · 510 around the seed
 * colour. We compare squared distances so the hot loop is integer-only.
 * Alpha is part of the distance, so a transparent hole never matches an
 * opaque pixel of the same RGB.
 */
function toleranceSq(tolerance: number, channels: number): number {
  const t = Math.max(0, Math.min(100, tolerance)) / 100;
  const r = t * Math.sqrt(channels) * 255;
  return r * r;
}

/** Select-by-colour: every pixel within `tolerance` of `rgba` (global, not contiguous).
 *  Pass 3 components to ignore alpha, 4 to include it. */
export function colorRange(src: RawImage, rgba: ArrayLike<number>, tolerance: number): Mask {
  const { data, width, height } = src;
  const n = width * height;
  const out = new Uint8Array(n);
  const withAlpha = rgba.length >= 4;
  const thr = toleranceSq(tolerance, withAlpha ? 4 : 3);
  const r0 = rgba[0];
  const g0 = rgba[1];
  const b0 = rgba[2];
  const a0 = withAlpha ? rgba[3] : 0;
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const dr = data[p] - r0;
    const dg = data[p + 1] - g0;
    const db = data[p + 2] - b0;
    let d = dr * dr + dg * dg + db * db;
    if (withAlpha) {
      const da = data[p + 3] - a0;
      d += da * da;
    }
    if (d <= thr) out[i] = 255;
  }
  return out;
}

/**
 * Magic wand from seed pixel (x, y).
 *
 * contiguous = false → same as colorRange with the seed's RGBA.
 * contiguous = true  → SCANLINE FLOOD FILL (iterative, explicit stack):
 *   pop a seed, walk left and right while pixels match to find the whole
 *   horizontal run, mark it, then scan the rows directly above and below that
 *   run and push ONE seed per matching sub-run. Each pixel is marked once and
 *   tested a bounded number of times, so it is O(W·H) with a small stack —
 *   no recursion, safe at 24 MP.
 */
export function magicWand(
  src: RawImage,
  x: number,
  y: number,
  tolerance: number,
  contiguous: boolean
): Mask {
  const { data, width: w, height: h } = src;
  const sx = Math.floor(x);
  const sy = Math.floor(y);
  if (sx < 0 || sy < 0 || sx >= w || sy >= h) return new Uint8Array(w * h);
  const p0 = (sy * w + sx) * 4;
  const seed = [data[p0], data[p0 + 1], data[p0 + 2], data[p0 + 3]];
  if (!contiguous) return colorRange(src, seed, tolerance);

  const thr = toleranceSq(tolerance, 4);
  const [r0, g0, b0, a0] = seed;
  const out = new Uint8Array(w * h);
  const match = (i: number): boolean => {
    if (out[i] !== 0) return false; // already filled
    const p = i * 4;
    const dr = data[p] - r0;
    const dg = data[p + 1] - g0;
    const db = data[p + 2] - b0;
    const da = data[p + 3] - a0;
    return dr * dr + dg * dg + db * db + da * da <= thr;
  };

  // Growable Int32 stack of pixel indices
  let stack = new Int32Array(1024);
  let sp = 0;
  const push = (i: number) => {
    if (sp === stack.length) {
      const bigger = new Int32Array(stack.length * 2);
      bigger.set(stack);
      stack = bigger;
    }
    stack[sp++] = i;
  };

  // Push the start of every matching run in row `ry` within [lx, rx]
  const scanRow = (ry: number, lx: number, rx: number) => {
    const base = ry * w;
    let inRun = false;
    for (let cx = lx; cx <= rx; cx++) {
      if (match(base + cx)) {
        if (!inRun) {
          push(base + cx);
          inRun = true;
        }
      } else inRun = false;
    }
  };

  push(sy * w + sx);
  while (sp > 0) {
    const i = stack[--sp];
    if (!match(i)) continue; // filled via another run since it was pushed
    const row = (i / w) | 0;
    const base = row * w;
    let lx = i - base;
    let rx = lx;
    while (lx > 0 && match(base + lx - 1)) lx--;
    while (rx < w - 1 && match(base + rx + 1)) rx++;
    out.fill(255, base + lx, base + rx + 1);
    if (row > 0) scanRow(row - 1, lx, rx);
    if (row < h - 1) scanRow(row + 1, lx, rx);
  }
  return out;
}

// ————————————————————————— geometric selections —————————————————————————

/**
 * Fill a polygon (lasso / polygon tool) with the EVEN-ODD rule.
 *
 * For each pixel row we sample at the pixel centre y + ½, intersect that
 * horizontal line with every edge, sort the crossing x's, and fill between
 * pairs (x₀,x₁), (x₂,x₃)… A pixel is inside when its centre x + ½ lies in a
 * span, so an axis-aligned rectangle with integer corners covers exactly
 * w·h pixels.
 */
export function polygonMask(w: number, h: number, points: Pt[]): Mask {
  const out = new Uint8Array(w * h);
  const n = points.length;
  if (n < 3) return out;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  const y0 = Math.max(0, Math.floor(minY));
  const y1 = Math.min(h - 1, Math.ceil(maxY));
  const xs: number[] = [];
  for (let y = y0; y <= y1; y++) {
    const cy = y + 0.5;
    xs.length = 0;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const a = points[j];
      const b = points[i];
      // half-open test avoids double-counting shared vertices
      if (a.y <= cy !== b.y <= cy) {
        xs.push(a.x + ((cy - a.y) / (b.y - a.y)) * (b.x - a.x));
      }
    }
    xs.sort((p, q) => p - q);
    const base = y * w;
    for (let k = 0; k + 1 < xs.length; k += 2) {
      // pixel cx is inside when xs[k] ≤ cx + ½ < xs[k+1]
      const from = Math.max(0, Math.ceil(xs[k] - 0.5));
      const to = Math.min(w, Math.ceil(xs[k + 1] - 0.5));
      if (to > from) out.fill(255, base + from, base + to);
    }
  }
  return out;
}

/** Axis-aligned rectangle selection (clamped to the image). */
export function rectMask(w: number, h: number, rect: CropRect): Mask {
  const out = new Uint8Array(w * h);
  const x0 = Math.max(0, Math.round(rect.x));
  const y0 = Math.max(0, Math.round(rect.y));
  const x1 = Math.min(w, Math.round(rect.x + rect.w));
  const y1 = Math.min(h, Math.round(rect.y + rect.h));
  if (x1 <= x0) return out;
  for (let y = y0; y < y1; y++) out.fill(255, y * w + x0, y * w + x1);
  return out;
}

/**
 * Paint a filled circle of `radius` (image px) into `mask` IN PLACE.
 * value 255 adds to the selection, 0 removes from it.
 *
 * Pass the previous pointer sample as `from` to stamp along the segment
 * from → (x, y) every radius/2 px, so a fast stroke leaves no gaps.
 */
export function brushStamp(
  mask: Mask,
  w: number,
  h: number,
  x: number,
  y: number,
  radius: number,
  value: number,
  from?: Pt
): void {
  const r = Math.max(0.5, radius);
  if (from) {
    const dx = x - from.x;
    const dy = y - from.y;
    const dist = Math.hypot(dx, dy);
    const step = Math.max(0.5, r / 2);
    const steps = Math.floor(dist / step);
    for (let s = 1; s < steps; s++) {
      const t = (s * step) / dist;
      stampDisc(mask, w, h, from.x + dx * t, from.y + dy * t, r, value);
    }
  }
  stampDisc(mask, w, h, x, y, r, value);
}

function stampDisc(mask: Mask, w: number, h: number, cx: number, cy: number, r: number, v: number) {
  const r2 = r * r;
  const y0 = Math.max(0, Math.floor(cy - r));
  const y1 = Math.min(h - 1, Math.ceil(cy + r));
  for (let y = y0; y <= y1; y++) {
    const dy = y + 0.5 - cy;
    const half2 = r2 - dy * dy;
    if (half2 < 0) continue;
    const half = Math.sqrt(half2);
    const x0 = Math.max(0, Math.ceil(cx - half - 0.5));
    const x1 = Math.min(w, Math.ceil(cx + half - 0.5));
    if (x1 > x0) mask.fill(v, y * w + x0, y * w + x1);
  }
}

// ————————————————————————— boolean & morphology —————————————————————————

/**
 * Combine an existing selection `a` with a new one `b` (fuzzy set algebra):
 *   replace   → b
 *   add       → max(a, b)        (union)
 *   subtract  → min(a, 255 − b)  (a AND NOT b)
 *   intersect → min(a, b)
 * `a` may be null (no selection yet).
 */
export function combine(a: Mask | null, b: Mask, mode: CombineMode): Mask {
  if (mode === "replace" || !a) {
    return mode === "subtract" || mode === "intersect" ? new Uint8Array(b.length) : b.slice();
  }
  const out = new Uint8Array(a.length);
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (mode === "add") out[i] = x > y ? x : y;
    else if (mode === "subtract") out[i] = x < 255 - y ? x : 255 - y;
    else out[i] = x < y ? x : y;
  }
  return out;
}

export function invertMask(m: Mask): Mask {
  const out = new Uint8Array(m.length);
  for (let i = 0; i < m.length; i++) out[i] = 255 - m[i];
  return out;
}

export function selectAll(w: number, h: number): Mask {
  return new Uint8Array(w * h).fill(255);
}

export function isEmpty(m: Mask): boolean {
  for (let i = 0; i < m.length; i++) if (m[i] !== 0) return false;
  return true;
}

/** Number of pixels with any selection (m > 0). */
export function maskCount(m: Mask): number {
  let c = 0;
  for (let i = 0; i < m.length; i++) if (m[i] !== 0) c++;
  return c;
}

/** Tight bounding box of m > 0, or null for an empty mask. */
export function maskBounds(m: Mask, w: number, h: number): CropRect | null {
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < h; y++) {
    const base = y * w;
    let first = -1;
    for (let x = 0; x < w; x++) {
      if (m[base + x] !== 0) {
        first = x;
        break;
      }
    }
    if (first < 0) continue;
    let last = first;
    for (let x = w - 1; x > first; x--) {
      if (m[base + x] !== 0) {
        last = x;
        break;
      }
    }
    if (first < minX) minX = first;
    if (last > maxX) maxX = last;
    if (y < minY) minY = y;
    maxY = y;
  }
  if (maxX < 0) return null;
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

/**
 * 1-D running MAX over a window of k = 2r+1 — van Herk / Gil–Werman.
 * Split the (zero-padded) line into blocks of k; g = prefix max inside each
 * block, hh = suffix max inside each block. Any window [j, j+k−1] straddles at
 * most two blocks, so  max = max(hh[j], g[j+k−1]).  3 comparisons per sample
 * regardless of r → dilation is O(n), not O(n·r).
 */
function dilateLine(
  line: Uint8Array,
  n: number,
  r: number,
  pad: Uint8Array,
  g: Uint8Array,
  hh: Uint8Array
) {
  const k = 2 * r + 1;
  const len = n + 2 * r;
  pad.fill(0, 0, len);
  pad.set(line.subarray(0, n), r);
  for (let i = 0; i < len; i++) g[i] = i % k === 0 ? pad[i] : Math.max(g[i - 1], pad[i]);
  for (let i = len - 1; i >= 0; i--) {
    hh[i] = i === len - 1 || (i + 1) % k === 0 ? pad[i] : Math.max(hh[i + 1], pad[i]);
  }
  for (let j = 0; j < n; j++) line[j] = Math.max(hh[j], g[j + k - 1]);
}

/**
 * Dilate (grow) by `px` with a (2px+1)² square: separable, rows then columns.
 * Outside the image counts as unselected.
 */
export function growMask(m: Mask, w: number, h: number, px: number): Mask {
  const r = Math.max(0, Math.round(px));
  const out = m.slice();
  if (r === 0) return out;
  const maxLen = Math.max(w, h) + 2 * r;
  const pad = new Uint8Array(maxLen);
  const g = new Uint8Array(maxLen);
  const hh = new Uint8Array(maxLen);
  const line = new Uint8Array(Math.max(w, h));
  for (let y = 0; y < h; y++) {
    const row = out.subarray(y * w, y * w + w);
    dilateLine(row, w, r, pad, g, hh);
  }
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) line[y] = out[y * w + x];
    dilateLine(line, h, r, pad, g, hh);
    for (let y = 0; y < h; y++) out[y * w + x] = line[y];
  }
  return out;
}

/**
 * Erode (shrink) by duality: erode(m) = NOT dilate(NOT m).
 * The image border is treated as selected, so a select-all doesn't shrink
 * away from the canvas edges.
 */
export function shrinkMask(m: Mask, w: number, h: number, px: number): Mask {
  return invertMask(growMask(invertMask(m), w, h, px));
}

/** Sliding-window box blur of a byte mask along one axis (edge-clamped). */
function boxBlurMaskAxis(
  src: Uint8Array,
  dst: Uint8Array,
  w: number,
  h: number,
  r: number,
  horizontal: boolean
) {
  const len = horizontal ? w : h;
  const lines = horizontal ? h : w;
  const stride = horizontal ? 1 : w;
  const k = 2 * r + 1;
  for (let l = 0; l < lines; l++) {
    const base = horizontal ? l * w : l;
    const at = (i: number) => src[base + Math.min(len - 1, Math.max(0, i)) * stride];
    let sum = 0;
    for (let i = -r; i <= r; i++) sum += at(i);
    for (let i = 0; i < len; i++) {
      dst[base + i * stride] = (sum + (k >> 1)) / k;
      sum += at(i + r + 1) - at(i - r);
    }
  }
}

/**
 * Feather = Gaussian blur of the mask (σ = radius/2, so the soft edge spans
 * roughly ±radius). Approximated by three box passes per axis — by the
 * central limit theorem repeated box filters converge on a Gaussian — each
 * O(1) per pixel with a running sum.
 */
export function featherMask(m: Mask, w: number, h: number, radius: number): Mask {
  if (radius <= 0) return m.slice();
  const sigma = radius / 2;
  // three equal boxes of width k have variance 3·(k²−1)/12 = σ² → k = √(4σ²+1)
  const k = Math.max(1, Math.round(Math.sqrt(4 * sigma * sigma + 1)));
  const r = Math.max(1, (k - 1) >> 1);
  const a = m.slice();
  const b = new Uint8Array(m.length);
  for (let pass = 0; pass < 3; pass++) {
    boxBlurMaskAxis(a, b, w, h, r, true);
    boxBlurMaskAxis(b, a, w, h, r, false);
  }
  return a;
}

// ————————————————————————— image actions —————————————————————————

function checkDims(src: RawImage, m: Mask) {
  if (m.length !== src.width * src.height) {
    throw new Error("Mask size does not match the image");
  }
}

/**
 * Keep only the selection: α' = α · m/255. With a hard mask the background
 * becomes fully transparent — the "transparent logo" cut-out.
 */
export function cutOut(src: RawImage, m: Mask): RawImage {
  checkDims(src, m);
  const out = new Uint8ClampedArray(src.data);
  for (let i = 0, p = 3; i < m.length; i++, p += 4) out[p] = (src.data[p] * m[i] + 127) / 255;
  return { data: out, width: src.width, height: src.height };
}

/** Erase the selection: α' = α · (1 − m/255). */
export function deleteSelection(src: RawImage, m: Mask): RawImage {
  checkDims(src, m);
  const out = new Uint8ClampedArray(src.data);
  for (let i = 0, p = 3; i < m.length; i++, p += 4) {
    out[p] = (src.data[p] * (255 - m[i]) + 127) / 255;
  }
  return { data: out, width: src.width, height: src.height };
}

/**
 * Per-pixel blend src → target by t = m/255, done in PREMULTIPLIED space:
 *
 *     α' = lerp(α₀, α₁, t)
 *     C' = lerp(C₀·α₀, C₁·α₁, t) / α'
 *
 * Lerping straight-alpha colours would let the RGB of invisible pixels bleed
 * into soft edges (dark fringes); premultiplying weights each colour by how
 * much of it is actually visible.
 */
function blendMasked(
  src: Uint8ClampedArray,
  m: Mask,
  target: (p: number) => [number, number, number, number],
  out: Uint8ClampedArray
) {
  for (let i = 0, p = 0; i < m.length; i++, p += 4) {
    const v = m[i];
    if (v === 0) continue; // out already holds src
    const [r1, g1, b1, a1] = target(p);
    if (v === 255) {
      out[p] = r1;
      out[p + 1] = g1;
      out[p + 2] = b1;
      out[p + 3] = a1;
      continue;
    }
    const t = v / 255;
    const a0 = src[p + 3];
    const a = a0 + (a1 - a0) * t;
    out[p + 3] = a;
    if (a <= 0) continue;
    out[p] = (src[p] * a0 + (r1 * a1 - src[p] * a0) * t) / a;
    out[p + 1] = (src[p + 1] * a0 + (g1 * a1 - src[p + 1] * a0) * t) / a;
    out[p + 2] = (src[p + 2] * a0 + (b1 * a1 - src[p + 2] * a0) * t) / a;
  }
}

/** Fill the selection with an RGBA colour (soft edges blend). */
export function fillSelection(src: RawImage, m: Mask, rgba: ArrayLike<number>): RawImage {
  checkDims(src, m);
  const out = new Uint8ClampedArray(src.data);
  const c: [number, number, number, number] = [rgba[0], rgba[1], rgba[2], rgba[3] ?? 255];
  blendMasked(src.data, m, () => c, out);
  return { data: out, width: src.width, height: src.height };
}

/**
 * Restrict ANY full-image function to the selection:
 *     out = lerp(src, processed, m/255)   (per pixel, premultiplied)
 * Run the filter on the whole image, then keep its result only where selected.
 */
export function applyMasked(src: RawImage, processed: RawImage, m: Mask): RawImage {
  checkDims(src, m);
  if (processed.width !== src.width || processed.height !== src.height) {
    throw new Error("Filter changed the image size; it can't be applied to a selection");
  }
  const out = new Uint8ClampedArray(src.data);
  const pd = processed.data;
  blendMasked(src.data, m, (p) => [pd[p], pd[p + 1], pd[p + 2], pd[p + 3]], out);
  return { data: out, width: src.width, height: src.height };
}

/** Crop the image to the selection's bounding box (pixels are kept as-is). */
export function trimToBounds(src: RawImage, m: Mask): RawImage {
  checkDims(src, m);
  const b = maskBounds(m, src.width, src.height);
  if (!b) return { data: new Uint8ClampedArray(src.data), width: src.width, height: src.height };
  return cropImage(src, b);
}

/** Crop away fully transparent borders (α = 0). Unchanged copy if nothing to trim. */
export function trimTransparent(src: RawImage): RawImage {
  const { data, width: w, height: h } = src;
  const alpha = new Uint8Array(w * h);
  for (let i = 0, p = 3; i < alpha.length; i++, p += 4) alpha[i] = data[p];
  const b = maskBounds(alpha, w, h);
  if (!b) return { data: new Uint8ClampedArray(data), width: w, height: h };
  return cropImage(src, b);
}
