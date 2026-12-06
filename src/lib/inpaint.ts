import type { RawImage } from "./image-utils";
import { maskBounds, type Mask } from "./mask";

/**
 * Content-aware fill (inpainting): rebuild the selected pixels from the
 * background around them.
 *
 * The HOLE Ω is every pixel the selection touches (m > 0); everything else is
 * KNOWN and is never modified. Pixels with m ≥ 128 are fully replaced; soft
 * feather pixels (0 < m < 128) blend src → fill by t = m/128, so a feathered
 * selection fades smoothly into the untouched surroundings.
 *
 * All work happens on a cropped WINDOW around Ω and is pasted back, so cost
 * scales with the hole, not the image.
 *
 * ── smooth: membrane (Laplace) fill ──────────────────────────────────────
 * Find the smoothest surface that agrees with the boundary:
 *
 *     Δf = 0 inside Ω,   f = known pixels on ∂Ω   (Dirichlet problem)
 *
 * Discretised, every hole pixel is the mean of its 4 neighbours. Gauss–Seidel
 * relaxation (with over-relaxation ω) solves it, but information only moves
 * ~1 px per sweep, so a large hole would need O(size²) sweeps. Instead we
 * build a PYRAMID (2×2 means of known pixels; a coarse pixel is known if any
 * child is), solve the tiny top level to convergence, then bilinearly
 * upsample it as the initial guess for the next finer level and run only a
 * few sweeps there to fix high-frequency detail — a multigrid-style cascade,
 * O(|Ω|) overall. Done on PREMULTIPLIED colour so transparent neighbours
 * contribute "nothing" instead of dark RGB.
 *
 * ── texture: multi-scale PatchMatch (Wexler et al. 2007, Barnes et al. 2009)
 * Instead of a smooth surface, copy real texture. Let p×p be the patch size.
 * We seek a fill where every patch overlapping Ω looks like some patch of
 * the known region (the "source"). Expectation–maximisation per level:
 *
 *   (a) NEAREST-NEIGHBOUR FIELD: for every target patch T (one overlapping Ω)
 *       find the source patch S (fully known) minimising the SSD ‖T − S‖².
 *       PatchMatch finds approximate NNs fast: random initialisation, then
 *       PROPAGATION (if my left neighbour maps to S, try S shifted right by
 *       one — good matches come in coherent runs) and RANDOM SEARCH around
 *       the current match at radii R, R/2, R/4 … 1.
 *   (b) VOTING: each hole pixel becomes the weighted mean of what every
 *       overlapping patch's match says it should be, with weight
 *       exp(−d / 2σ²), σ² = 75th percentile of the patch distances.
 *
 * Run coarse → fine: the coarsest level is initialised with the smooth fill,
 * each finer level inherits the upsampled NN field (source position ×2), so
 * structure decided at low resolution is refined, not re-guessed. Sources are
 * restricted to a CONTEXT window (hole box grown by its own size on every
 * side, ≈ 3× the box, clamped to the image) so the fill copies the nearby
 * background, and the search stays bounded. The PRNG is seeded, so the same
 * input always gives the same output.
 */

export type InpaintMethod = "smooth" | "texture";
export interface InpaintOptions {
  method: InpaintMethod;
  /** Patch side for "texture" (odd, 3..15). Default 7. */
  patch?: number;
}

export function inpaint(src: RawImage, mask: Mask, opts: InpaintOptions): RawImage {
  const { width: W, height: H } = src;
  if (mask.length !== W * H) throw new Error("Mask size does not match the image");
  const out = new Uint8ClampedArray(src.data);
  const b = maskBounds(mask, W, H);
  if (!b) return { data: out, width: W, height: H };
  if (b.w === W && b.h === H && !hasKnown(mask)) {
    throw new Error("The selection covers the whole image — nothing around it to fill from");
  }

  if (opts.method === "texture") {
    let p = Math.round(opts.patch ?? 7);
    p = Math.max(3, Math.min(15, p | 1));
    const margin = Math.max(b.w, b.h, 8 * p);
    const win = clampRect(b.x - margin, b.y - margin, b.w + 2 * margin, b.h + 2 * margin, W, H);
    const buf = cropPremul8(src, win);
    const hole = cropHole(mask, W, win);
    patchMatchFill(buf, hole, win.w, win.h, p);
    composite(out, src.data, mask, W, win, buf, 1);
  } else {
    const win = clampRect(b.x - 2, b.y - 2, b.w + 4, b.h + 4, W, H);
    const buf = cropPremulF(src, win);
    const hole = cropHole(mask, W, win);
    membraneFill(buf, hole, win.w, win.h);
    composite(out, src.data, mask, W, win, buf, 255);
  }
  return { data: out, width: W, height: H };
}

// ————————————————————————— windows & compositing —————————————————————————

interface Win {
  x: number;
  y: number;
  w: number;
  h: number;
}

function clampRect(x: number, y: number, w: number, h: number, W: number, H: number): Win {
  const x0 = Math.max(0, x);
  const y0 = Math.max(0, y);
  const x1 = Math.min(W, x + w);
  const y1 = Math.min(H, y + h);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

function hasKnown(m: Mask): boolean {
  for (let i = 0; i < m.length; i++) if (m[i] === 0) return true;
  return false;
}

function cropHole(mask: Mask, W: number, win: Win): Uint8Array {
  const hole = new Uint8Array(win.w * win.h);
  for (let y = 0; y < win.h; y++) {
    const s = (win.y + y) * W + win.x;
    for (let x = 0; x < win.w; x++) hole[y * win.w + x] = mask[s + x] !== 0 ? 1 : 0;
  }
  return hole;
}

/** Window → premultiplied Float32 RGBA, channels in 0..255·255 (C·α). */
function cropPremulF(src: RawImage, win: Win): Float32Array {
  const out = new Float32Array(win.w * win.h * 4);
  const d = src.data;
  for (let y = 0; y < win.h; y++) {
    let p = ((win.y + y) * src.width + win.x) * 4;
    let q = y * win.w * 4;
    for (let x = 0; x < win.w; x++, p += 4, q += 4) {
      const a = d[p + 3];
      out[q] = d[p] * a;
      out[q + 1] = d[p + 1] * a;
      out[q + 2] = d[p + 2] * a;
      out[q + 3] = a * 255;
    }
  }
  return out;
}

/** Window → premultiplied 8-bit RGBA (C·α/255). */
function cropPremul8(src: RawImage, win: Win): Uint8ClampedArray {
  const out = new Uint8ClampedArray(win.w * win.h * 4);
  const d = src.data;
  for (let y = 0; y < win.h; y++) {
    let p = ((win.y + y) * src.width + win.x) * 4;
    let q = y * win.w * 4;
    for (let x = 0; x < win.w; x++, p += 4, q += 4) {
      const a = d[p + 3];
      out[q] = (d[p] * a + 127) / 255;
      out[q + 1] = (d[p + 1] * a + 127) / 255;
      out[q + 2] = (d[p + 2] * a + 127) / 255;
      out[q + 3] = a;
    }
  }
  return out;
}

/**
 * Paste the filled window back. `buf` is premultiplied with alpha scaled to
 * 0..255·scale. For every selected pixel, t = min(1, m/128):
 *     out = lerp(src, fill, t)   (premultiplied, then un-premultiplied)
 * Unselected pixels keep the bytes already copied from src.
 */
function composite(
  out: Uint8ClampedArray,
  sd: Uint8ClampedArray,
  mask: Mask,
  W: number,
  win: Win,
  buf: Float32Array | Uint8ClampedArray,
  scale: number
) {
  for (let y = 0; y < win.h; y++) {
    for (let x = 0; x < win.w; x++) {
      const i = (win.y + y) * W + win.x + x;
      const m = mask[i];
      if (m === 0) continue;
      const q = (y * win.w + x) * 4;
      const p = i * 4;
      const t = m >= 128 ? 1 : m / 128;
      const fa = buf[q + 3] / scale; // 0..255
      const a0 = sd[p + 3];
      const a = a0 + (fa - a0) * t;
      out[p + 3] = a;
      if (a <= 0) {
        out[p] = out[p + 1] = out[p + 2] = 0;
        continue;
      }
      // premultiplied channels in 0..255 units
      const k = 1 / scale;
      for (let c = 0; c < 3; c++) {
        const s = (sd[p + c] * a0) / 255;
        const f = buf[q + c] * k;
        out[p + c] = ((s + (f - s) * t) * 255) / a;
      }
    }
  }
}

// ————————————————————————— smooth: membrane fill —————————————————————————

interface FLevel {
  w: number;
  h: number;
  c: Float32Array; // premultiplied RGBA
  hole: Uint8Array; // 1 = unknown
  holes: number;
}

/** 2×2 reduction: coarse pixel known if any child is; value = mean of known children. */
function reduceF(L: FLevel): FLevel {
  const w = (L.w + 1) >> 1;
  const h = (L.h + 1) >> 1;
  const c = new Float32Array(w * h * 4);
  const hole = new Uint8Array(w * h);
  let holes = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let n = 0;
      let r = 0;
      let g = 0;
      let bl = 0;
      let a = 0;
      for (let dy = 0; dy < 2; dy++) {
        const yy = 2 * y + dy;
        if (yy >= L.h) continue;
        for (let dx = 0; dx < 2; dx++) {
          const xx = 2 * x + dx;
          if (xx >= L.w) continue;
          const j = yy * L.w + xx;
          if (L.hole[j]) continue;
          const q = j * 4;
          r += L.c[q];
          g += L.c[q + 1];
          bl += L.c[q + 2];
          a += L.c[q + 3];
          n++;
        }
      }
      const i = y * w + x;
      if (n === 0) {
        hole[i] = 1;
        holes++;
      } else {
        const q = i * 4;
        c[q] = r / n;
        c[q + 1] = g / n;
        c[q + 2] = bl / n;
        c[q + 3] = a / n;
      }
    }
  }
  return { w, h, c, hole, holes };
}

/** Bilinear sample of coarse level C into the hole pixels of fine level L. */
function upsampleIntoHole(
  C: { w: number; h: number; c: ArrayLike<number> },
  L: { w: number; h: number; c: Float32Array | Uint8ClampedArray; hole: Uint8Array }
) {
  const { w, h, c, hole } = L;
  for (let y = 0; y < h; y++) {
    const fy = Math.min(C.h - 1, Math.max(0, (y + 0.5) / 2 - 0.5));
    const y0 = Math.floor(fy);
    const y1 = Math.min(C.h - 1, y0 + 1);
    const ty = fy - y0;
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!hole[i]) continue;
      const fx = Math.min(C.w - 1, Math.max(0, (x + 0.5) / 2 - 0.5));
      const x0 = Math.floor(fx);
      const x1 = Math.min(C.w - 1, x0 + 1);
      const tx = fx - x0;
      const a = (y0 * C.w + x0) * 4;
      const b = (y0 * C.w + x1) * 4;
      const d = (y1 * C.w + x0) * 4;
      const e = (y1 * C.w + x1) * 4;
      const q = i * 4;
      for (let k = 0; k < 4; k++) {
        const top = C.c[a + k] + (C.c[b + k] - C.c[a + k]) * tx;
        const bot = C.c[d + k] + (C.c[e + k] - C.c[d + k]) * tx;
        c[q + k] = top + (bot - top) * ty;
      }
    }
  }
}

/** Gauss–Seidel / SOR sweeps of the 4-neighbour Laplace equation over the hole. */
function relax(L: FLevel, iters: number, omega: number) {
  const { w, h, c, hole } = L;
  if (L.holes === 0) return;
  // hole list + which neighbours exist (bit 1 left, 2 right, 4 up, 8 down)
  const list = new Int32Array(L.holes);
  const nb = new Uint8Array(L.holes);
  let k = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!hole[i]) continue;
      list[k] = i;
      nb[k++] = (x > 0 ? 1 : 0) | (x < w - 1 ? 2 : 0) | (y > 0 ? 4 : 0) | (y < h - 1 ? 8 : 0);
    }
  }
  const w4 = w * 4;
  for (let it = 0; it < iters; it++) {
    for (let k2 = 0; k2 < list.length; k2++) {
      const q = list[k2] * 4;
      const f = nb[k2];
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let n = 0;
      if (f & 1) {
        r += c[q - 4];
        g += c[q - 3];
        b += c[q - 2];
        a += c[q - 1];
        n++;
      }
      if (f & 2) {
        r += c[q + 4];
        g += c[q + 5];
        b += c[q + 6];
        a += c[q + 7];
        n++;
      }
      if (f & 4) {
        r += c[q - w4];
        g += c[q - w4 + 1];
        b += c[q - w4 + 2];
        a += c[q - w4 + 3];
        n++;
      }
      if (f & 8) {
        r += c[q + w4];
        g += c[q + w4 + 1];
        b += c[q + w4 + 2];
        a += c[q + w4 + 3];
        n++;
      }
      if (n === 0) continue;
      const inv = 1 / n;
      c[q] += omega * (r * inv - c[q]);
      c[q + 1] += omega * (g * inv - c[q + 1]);
      c[q + 2] += omega * (b * inv - c[q + 2]);
      c[q + 3] += omega * (a * inv - c[q + 3]);
    }
  }
}

/** In-place multi-resolution membrane fill of the hole pixels of `c` (premultiplied RGBA). */
function membraneFill(c: Float32Array, hole: Uint8Array, w: number, h: number) {
  let holes = 0;
  for (let i = 0; i < hole.length; i++) holes += hole[i];
  const levels: FLevel[] = [{ w, h, c, hole, holes }];
  for (;;) {
    const L = levels[levels.length - 1];
    if (L.holes === 0 || Math.max(L.w, L.h) <= 16) break;
    levels.push(reduceF(L));
  }

  // Coarsest: start from the mean of the known pixels, relax to convergence.
  const top = levels[levels.length - 1];
  if (top.holes > 0) {
    const mean = [0, 0, 0, 0];
    let n = 0;
    for (let i = 0; i < top.hole.length; i++) {
      if (top.hole[i]) continue;
      for (let k = 0; k < 4; k++) mean[k] += top.c[i * 4 + k];
      n++;
    }
    for (let i = 0; i < top.hole.length; i++) {
      if (!top.hole[i]) continue;
      for (let k = 0; k < 4; k++) top.c[i * 4 + k] = n ? mean[k] / n : 0;
    }
    relax(top, 300, 1.8);
  }
  // Finer levels: upsampled guess + a few sweeps (more on small levels, they're cheap)
  for (let l = levels.length - 2; l >= 0; l--) {
    const L = levels[l];
    upsampleIntoHole(levels[l + 1], L);
    relax(L, l === 0 ? 12 : l === 1 ? 20 : 40, 1.6);
  }
}

// ————————————————————————— texture: PatchMatch fill —————————————————————————

interface BLevel {
  w: number;
  h: number;
  img: Uint8ClampedArray; // premultiplied RGBA bytes
  hole: Uint8Array;
}

/** NN field over the target-centre bounding box of a level. */
interface Field {
  tx0: number;
  ty0: number;
  tw: number;
  th: number;
  nnf: Int32Array; // source centre index (in level pixels) or −1
}

/** 2×2 reduction: coarse pixel is a hole if ANY child is (so known means fully known). */
function reduceB(L: BLevel): BLevel {
  const w = (L.w + 1) >> 1;
  const h = (L.h + 1) >> 1;
  const img = new Uint8ClampedArray(w * h * 4);
  const hole = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let n = 0;
      let any = 0;
      const s = [0, 0, 0, 0];
      for (let dy = 0; dy < 2; dy++) {
        const yy = Math.min(L.h - 1, 2 * y + dy);
        for (let dx = 0; dx < 2; dx++) {
          const xx = Math.min(L.w - 1, 2 * x + dx);
          const j = yy * L.w + xx;
          if (L.hole[j]) {
            any = 1;
            continue;
          }
          for (let k = 0; k < 4; k++) s[k] += L.img[j * 4 + k];
          n++;
        }
      }
      const i = y * w + x;
      hole[i] = any;
      if (!any) for (let k = 0; k < 4; k++) img[i * 4 + k] = (s[k] + (n >> 1)) / n;
    }
  }
  return { w, h, img, hole };
}

/** Number of 1s in the (2r+1)² box around each pixel (box clipped to the image). */
function boxCount(bin: Uint8Array, w: number, h: number, r: number): Uint16Array {
  const tmp = new Uint16Array(w * h);
  const out = new Uint16Array(w * h);
  for (let y = 0; y < h; y++) {
    const base = y * w;
    let s = 0;
    for (let x = 0; x <= Math.min(w - 1, r); x++) s += bin[base + x];
    for (let x = 0; x < w; x++) {
      tmp[base + x] = s;
      if (x + r + 1 < w) s += bin[base + x + r + 1];
      if (x - r >= 0) s -= bin[base + x - r];
    }
  }
  for (let x = 0; x < w; x++) {
    let s = 0;
    for (let y = 0; y <= Math.min(h - 1, r); y++) s += tmp[y * w + x];
    for (let y = 0; y < h; y++) {
      out[y * w + x] = s;
      if (y + r + 1 < h) s += tmp[(y + r + 1) * w + x];
      if (y - r >= 0) s -= tmp[(y - r) * w + x];
    }
  }
  return out;
}

/** mulberry32 — tiny deterministic PRNG → [0,1). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Membrane fill of a byte level's hole (used to seed the coarsest level). */
function smoothFillBytes(L: BLevel) {
  const n = L.w * L.h;
  const c = new Float32Array(n * 4);
  for (let i = 0; i < c.length; i++) c[i] = L.img[i];
  membraneFill(c, L.hole, L.w, L.h);
  for (let i = 0; i < n; i++) {
    if (!L.hole[i]) continue;
    for (let k = 0; k < 4; k++) L.img[i * 4 + k] = Math.round(c[i * 4 + k]);
  }
}

function patchMatchFill(
  img0: Uint8ClampedArray,
  hole0: Uint8Array,
  w0: number,
  h0: number,
  p: number
) {
  const r = p >> 1;
  // Fallback when the window is too small to hold a single patch
  if (w0 < p + 2 || h0 < p + 2) {
    smoothFillBytes({ w: w0, h: h0, img: img0, hole: hole0 });
    return;
  }

  // Pyramid: halve while the hole is still large compared with a patch and
  // the window can still hold a ring of source patches around it.
  const levels: BLevel[] = [{ w: w0, h: h0, img: img0, hole: hole0 }];
  for (;;) {
    const L = levels[levels.length - 1];
    const hb = maskBounds(L.hole, L.w, L.h);
    if (!hb || Math.max(hb.w, hb.h) <= 2 * p || Math.min(L.w, L.h) / 2 < 4 * p) break;
    levels.push(reduceB(L));
  }

  const rng = mulberry32(0x5eed1234);
  smoothFillBytes(levels[levels.length - 1]);

  let prev: Field | null = null;
  let prevW = 0;
  for (let l = levels.length - 1; l >= 0; l--) {
    const L = levels[l];
    if (l < levels.length - 1) {
      const C = levels[l + 1];
      upsampleIntoHole({ w: C.w, h: C.h, c: C.img }, { w: L.w, h: L.h, c: L.img, hole: L.hole });
    }
    const coarsest = l === levels.length - 1;
    const em = coarsest ? 8 : l === 0 ? 2 : 4;
    const passes = l === 0 ? 1 : 2;
    const field = solveLevel(L, r, prev, prevW, em, passes, rng);
    if (field) {
      prev = field;
      prevW = L.w;
    } else {
      prev = null;
    }
  }
}

/**
 * EM at one pyramid level: [PatchMatch NN search → voting] × em.
 * Returns the NN field (for the next finer level), or null when the level
 * has no fully-known source patch (then the current fill is kept as is).
 */
function solveLevel(
  L: BLevel,
  r: number,
  prev: Field | null,
  prevW: number,
  em: number,
  passes: number,
  rng: () => number
): Field | null {
  const { w, h, img, hole } = L;
  const p = 2 * r + 1;
  const pp4 = p * p * 4;
  const hc = boxCount(hole, w, h, r);

  // Sources: centre far enough from the border AND patch free of hole.
  // Targets: centre far enough from the border AND patch touches the hole.
  const valid = new Uint8Array(w * h);
  let nSrc = 0;
  let tx0 = w;
  let ty0 = h;
  let tx1 = -1;
  let ty1 = -1;
  let nT = 0;
  for (let y = r; y < h - r; y++) {
    for (let x = r; x < w - r; x++) {
      const i = y * w + x;
      if (hc[i] === 0) {
        valid[i] = 1;
        nSrc++;
      } else {
        nT++;
        if (x < tx0) tx0 = x;
        if (x > tx1) tx1 = x;
        if (y < ty0) ty0 = y;
        if (y > ty1) ty1 = y;
      }
    }
  }
  if (nSrc === 0 || nT === 0) return null;
  const srcList = new Int32Array(nSrc);
  for (let i = 0, k = 0; i < valid.length; i++) if (valid[i]) srcList[k++] = i;
  const targets = new Int32Array(nT);
  {
    let k = 0;
    for (let y = ty0; y <= ty1; y++) {
      for (let x = tx0; x <= tx1; x++) if (hc[y * w + x] !== 0) targets[k++] = y * w + x;
    }
  }
  const tw = tx1 - tx0 + 1;
  const th = ty1 - ty0 + 1;
  const nnf = new Int32Array(tw * th).fill(-1);
  const nnd = new Float64Array(tw * th);
  const randomSrc = () => srcList[Math.floor(rng() * nSrc)];

  // SSD between patches centred at t and s, abandoning once it exceeds `best`.
  const rowLen = p * 4;
  const dist = (t: number, s: number, best: number): number => {
    let d = 0;
    let pt = (t - r * w - r) * 4;
    let ps = (s - r * w - r) * 4;
    const step = w * 4;
    for (let dy = 0; dy < p; dy++, pt += step, ps += step) {
      for (let k = 0; k < rowLen; k++) {
        const e = img[pt + k] - img[ps + k];
        d += e * e;
      }
      if (d >= best) return d;
    }
    return d;
  };

  // Initialise: inherit the coarse field (source ×2 + parity) or pick at random.
  for (let k = 0; k < nT; k++) {
    const t = targets[k];
    const x = t % w;
    const y = (t / w) | 0;
    let s = -1;
    if (prev) {
      const cx = (x >> 1) - prev.tx0;
      const cy = (y >> 1) - prev.ty0;
      if (cx >= 0 && cy >= 0 && cx < prev.tw && cy < prev.th) {
        const cs = prev.nnf[cy * prev.tw + cx];
        if (cs >= 0) {
          const sx = (cs % prevW) * 2 + (x & 1);
          const sy = ((cs / prevW) | 0) * 2 + (y & 1);
          if (sx < w && sy < h && valid[sy * w + sx]) s = sy * w + sx;
        }
      }
    }
    nnf[(y - ty0) * tw + (x - tx0)] = s >= 0 ? s : randomSrc();
  }

  // With an inherited (upsampled) field the match is already close: search
  // locally instead of across the whole window.
  const maxRad = prev ? Math.min(Math.max(w, h), 8 * p) : Math.max(w, h);
  const hb = maskBounds(hole, w, h)!;
  const acc = new Float32Array(hb.w * hb.h * 4);
  const wsum = new Float32Array(hb.w * hb.h);

  for (let it = 0; it < em; it++) {
    // (a) PatchMatch — distances are stale after every vote, so recompute first
    for (let k = 0; k < nT; k++) {
      const t = targets[k];
      const ti = (((t / w) | 0) - ty0) * tw + ((t % w) - tx0);
      nnd[ti] = dist(t, nnf[ti], Infinity);
    }
    for (let pass = 0; pass < passes; pass++) {
      const fwd = pass % 2 === 0;
      const dir = fwd ? 1 : -1;
      for (let kk = 0; kk < nT; kk++) {
        const t = targets[fwd ? kk : nT - 1 - kk];
        const x = t % w;
        const y = (t / w) | 0;
        const ti = (y - ty0) * tw + (x - tx0);
        let bs = nnf[ti];
        let bd = nnd[ti];
        // propagation from the already-visited horizontal / vertical neighbour
        const nx = x - dir;
        if (nx >= tx0 && nx <= tx1) {
          const ns = nnf[ti - dir];
          if (ns >= 0) {
            const c = ns + dir;
            if (c !== bs && c >= 0 && c < valid.length && valid[c]) {
              const d = dist(t, c, bd);
              if (d < bd) {
                bd = d;
                bs = c;
              }
            }
          }
        }
        const ny = y - dir;
        if (ny >= ty0 && ny <= ty1) {
          const ns = nnf[ti - dir * tw];
          if (ns >= 0) {
            const c = ns + dir * w;
            if (c !== bs && c >= 0 && c < valid.length && valid[c]) {
              const d = dist(t, c, bd);
              if (d < bd) {
                bd = d;
                bs = c;
              }
            }
          }
        }
        // random search around the current best at exponentially shrinking radii
        const sx = bs % w;
        const sy = (bs / w) | 0;
        for (let rad = maxRad; rad >= 1; rad >>= 1) {
          const rx = Math.min(w - 1 - r, Math.max(r, sx + Math.round((rng() * 2 - 1) * rad)));
          const ry = Math.min(h - 1 - r, Math.max(r, sy + Math.round((rng() * 2 - 1) * rad)));
          const c = ry * w + rx;
          if (c === bs || !valid[c]) continue;
          const d = dist(t, c, bd);
          if (d < bd) {
            bd = d;
            bs = c;
          }
        }
        nnf[ti] = bs;
        nnd[ti] = bd;
      }
    }

    // (b) Voting. σ² = 75th percentile of per-sample patch error (Wexler).
    const sampleN = Math.min(nT, 4096);
    const sample = new Float64Array(sampleN);
    for (let k = 0; k < sampleN; k++) {
      const t = targets[Math.floor((k * nT) / sampleN)];
      sample[k] = nnd[(((t / w) | 0) - ty0) * tw + ((t % w) - tx0)] / pp4;
    }
    sample.sort();
    const sigma2 = sample[Math.floor(sampleN * 0.75)] + 1;
    const inv2s = 1 / (2 * sigma2);

    acc.fill(0);
    wsum.fill(0);
    for (let k = 0; k < nT; k++) {
      const t = targets[k];
      const x = t % w;
      const y = (t / w) | 0;
      const ti = (y - ty0) * tw + (x - tx0);
      const s = nnf[ti];
      const wt = Math.exp(-(nnd[ti] / pp4) * inv2s) + 1e-12;
      for (let dy = -r; dy <= r; dy++) {
        const qy = y + dy;
        const ay = qy - hb.y;
        if (ay < 0 || ay >= hb.h) continue;
        for (let dx = -r; dx <= r; dx++) {
          const q = t + dy * w + dx;
          if (!hole[q]) continue;
          const a = ay * hb.w + (x + dx - hb.x);
          const so = (s + dy * w + dx) * 4;
          const a4 = a * 4;
          acc[a4] += wt * img[so];
          acc[a4 + 1] += wt * img[so + 1];
          acc[a4 + 2] += wt * img[so + 2];
          acc[a4 + 3] += wt * img[so + 3];
          wsum[a] += wt;
        }
      }
    }
    for (let y = 0; y < hb.h; y++) {
      for (let x = 0; x < hb.w; x++) {
        const a = y * hb.w + x;
        const ws = wsum[a];
        if (ws <= 0) continue;
        const q = ((hb.y + y) * w + hb.x + x) * 4;
        const inv = 1 / ws;
        img[q] = Math.round(acc[a * 4] * inv);
        img[q + 1] = Math.round(acc[a * 4 + 1] * inv);
        img[q + 2] = Math.round(acc[a * 4 + 2] * inv);
        img[q + 3] = Math.round(acc[a * 4 + 3] * inv);
      }
    }
  }
  return { tx0, ty0, tw, th, nnf };
}
