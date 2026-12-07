import type { RawImage } from "./image-utils";
import { gaussianBlur } from "./effects";

/**
 * Adjust & Filters — colour correction and one-shot filters, all hand-written.
 *
 * Pipeline (order matters):
 *   1. POINT OPS  (brightness, contrast, exposure, gamma, temperature) — each
 *      output channel depends only on the same input channel, so the whole chain
 *      is baked into ONE 256-entry lookup table per channel: one pass, 3 loads.
 *   2. COLOUR MATRIX (saturation + hue) — a single 3×3 matrix per pixel.
 *   3. FILTER — one optional filter (grayscale … vignette), driven by `amount`.
 *
 * Alpha is never modified by steps 1–2; neighbourhood filters work on
 * premultiplied colour (or alpha-weighted luma) so transparent pixels never bleed
 * colour fringes into their neighbours.
 */

export type FilterId =
  | "none"
  | "grayscale"
  | "sepia"
  | "invert"
  | "threshold"
  | "posterize"
  | "sharpen"
  | "edges"
  | "emboss"
  | "pixelate"
  | "auto-levels"
  | "equalize"
  | "noise"
  | "vignette";

export interface AdjustParams {
  brightness: number; // -100..100 (0 = none)
  contrast: number; // -100..100
  exposure: number; // -2..2 stops
  gamma: number; // 0.2..3 (1 = none)
  saturation: number; // -100..100
  hue: number; // -180..180 degrees
  temperature: number; // -100..100 (warm/cool: shift R vs B)
  filter: FilterId; // one-shot filter, "none" default
  amount: number; // 0..100 strength for the filter where meaningful
}

export const DEFAULT_ADJUST: AdjustParams = {
  brightness: 0,
  contrast: 0,
  exposure: 0,
  gamma: 1,
  saturation: 0,
  hue: 0,
  temperature: 0,
  filter: "none",
  amount: 100,
};

/** UI metadata per filter (not required by applyAdjust itself). */
export interface FilterInfo {
  id: FilterId;
  label: string;
  usesAmount: boolean;
  amountLabel: string;
  defaultAmount: number;
}

export const FILTERS: FilterInfo[] = [
  { id: "none", label: "None", usesAmount: false, amountLabel: "", defaultAmount: 100 },
  {
    id: "grayscale",
    label: "Grayscale",
    usesAmount: true,
    amountLabel: "Strength",
    defaultAmount: 100,
  },
  { id: "sepia", label: "Sepia", usesAmount: true, amountLabel: "Strength", defaultAmount: 100 },
  { id: "invert", label: "Invert", usesAmount: true, amountLabel: "Strength", defaultAmount: 100 },
  {
    id: "threshold",
    label: "Threshold",
    usesAmount: true,
    amountLabel: "Cutoff (0 = auto)",
    defaultAmount: 0,
  },
  {
    id: "posterize",
    label: "Posterize",
    usesAmount: true,
    amountLabel: "Levels (2–16)",
    defaultAmount: 40,
  },
  { id: "sharpen", label: "Sharpen", usesAmount: true, amountLabel: "Strength", defaultAmount: 50 },
  { id: "edges", label: "Edges", usesAmount: true, amountLabel: "Strength", defaultAmount: 100 },
  { id: "emboss", label: "Emboss", usesAmount: true, amountLabel: "Strength", defaultAmount: 100 },
  {
    id: "pixelate",
    label: "Pixelate",
    usesAmount: true,
    amountLabel: "Block size (2–64 px)",
    defaultAmount: 20,
  },
  {
    id: "auto-levels",
    label: "Auto levels",
    usesAmount: true,
    amountLabel: "Strength",
    defaultAmount: 100,
  },
  {
    id: "equalize",
    label: "Equalize",
    usesAmount: true,
    amountLabel: "Strength",
    defaultAmount: 100,
  },
  { id: "noise", label: "Noise", usesAmount: true, amountLabel: "Strength", defaultAmount: 30 },
  {
    id: "vignette",
    label: "Vignette",
    usesAmount: true,
    amountLabel: "Strength",
    defaultAmount: 50,
  },
];

export function isIdentity(p: AdjustParams): boolean {
  return (
    p.brightness === 0 &&
    p.contrast === 0 &&
    p.exposure === 0 &&
    p.gamma === 1 &&
    p.saturation === 0 &&
    p.hue === 0 &&
    p.temperature === 0 &&
    p.filter === "none"
  );
}

const signed = (n: number, digits = 0) => {
  const s = Math.abs(n).toFixed(digits);
  return (n < 0 ? "−" : "+") + s;
};

/** Short history label, e.g. "Adjust: +20 bright, −10 sat" or "Filter: Sepia 80%". */
export function describeAdjust(p: AdjustParams): string {
  const parts: string[] = [];
  if (p.brightness) parts.push(`${signed(p.brightness)} bright`);
  if (p.contrast) parts.push(`${signed(p.contrast)} contrast`);
  if (p.exposure) parts.push(`${signed(p.exposure, 1)} EV`);
  if (p.gamma !== 1) parts.push(`γ ${p.gamma.toFixed(2)}`);
  if (p.saturation) parts.push(`${signed(p.saturation)} sat`);
  if (p.hue) parts.push(`${signed(p.hue)}° hue`);
  if (p.temperature) parts.push(`${signed(p.temperature)} temp`);
  let filterText = "";
  if (p.filter !== "none") {
    const info = FILTERS.find((f) => f.id === p.filter)!;
    filterText = info.label;
    if (info.usesAmount) {
      filterText +=
        p.filter === "threshold" && p.amount === 0 ? " auto" : ` ${Math.round(p.amount)}%`;
    }
  }
  if (parts.length === 0) return filterText ? `Filter: ${filterText}` : "Adjust";
  if (filterText) parts.push(filterText);
  return `Adjust: ${parts.join(", ")}`;
}

/* ───────────────────────── helpers ───────────────────────── */

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const clamp255 = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : v);
const smoothstep = (a: number, b: number, x: number) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};

/** Rec. 709 luma of gamma-encoded values: Y = 0.2126 R + 0.7152 G + 0.0722 B. */
const luma = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/* ───────────────── 1. point ops → one LUT per channel ─────────────────
 * With v = x/255 in 0..1, applied in this order:
 *   exposure     v ← v · 2^EV                       (photographic stops)
 *   brightness   v ← v + b/100 · 0.5                (additive shift)
 *   contrast     v ← (v − ½) · f + ½,
 *                f = 259(C+255) / (255(259−C)), C = 2.55·c   (classic GIMP/Photoshop curve)
 *   gamma        v ← v^(1/γ)                        (γ > 1 brightens midtones)
 *   temperature  R ← R + t/100 · 0.15,  B ← B − t/100 · 0.15  (warm = more red, less blue)
 * Values are clamped to [0,1] before gamma (a negative base has no real power).
 */
function buildLuts(p: AdjustParams): Uint8Array[] | null {
  if (!p.brightness && !p.contrast && !p.exposure && p.gamma === 1 && !p.temperature) return null;
  const C = p.contrast * 2.55;
  const f = (259 * (C + 255)) / (255 * (259 - C));
  const gain = Math.pow(2, p.exposure);
  const shift = (p.brightness / 100) * 0.5;
  const invGamma = 1 / p.gamma;
  const tShift = (p.temperature / 100) * 0.15;
  const luts: Uint8Array[] = [];
  for (let c = 0; c < 3; c++) {
    const lut = new Uint8Array(256);
    const tOff = c === 0 ? tShift : c === 2 ? -tShift : 0;
    for (let x = 0; x < 256; x++) {
      let v = (x / 255) * gain + shift;
      v = clamp01((v - 0.5) * f + 0.5);
      if (invGamma !== 1) v = Math.pow(v, invGamma);
      v = clamp01(v + tOff);
      lut[x] = Math.round(v * 255);
    }
    luts.push(lut);
  }
  return luts;
}

/* ───────────────── 2. saturation + hue → one 3×3 matrix ─────────────────
 * Go to YIQ (Y = luma, I/Q = chroma plane), rotate the chroma vector by the hue
 * angle and scale it by s = 1 + sat/100 (s = 0 → gray, s = 2 → double chroma),
 * then return to RGB:   M = YIQ⁻¹ · diag(1,s,s) · Rot(θ) · YIQ.
 * All four steps collapse into one matrix multiply per pixel.
 */
const RGB2YIQ = [0.299, 0.587, 0.114, 0.596, -0.274, -0.322, 0.211, -0.523, 0.312];
const YIQ2RGB = [1, 0.956, 0.621, 1, -0.272, -0.647, 1, -1.106, 1.703];

function mul3(a: number[], b: number[]): number[] {
  const o = new Array<number>(9).fill(0);
  for (let r = 0; r < 3; r++)
    for (let c = 0; c < 3; c++)
      for (let k = 0; k < 3; k++) o[r * 3 + c] += a[r * 3 + k] * b[k * 3 + c];
  return o;
}

function buildColourMatrix(p: AdjustParams): number[] | null {
  if (!p.saturation && !p.hue) return null;
  const s = 1 + p.saturation / 100;
  const th = (p.hue * Math.PI) / 180;
  const cs = Math.cos(th) * s;
  const sn = Math.sin(th) * s;
  const chroma = [1, 0, 0, 0, cs, -sn, 0, sn, cs];
  return mul3(YIQ2RGB, mul3(chroma, RGB2YIQ));
}

function colourStage(data: Uint8ClampedArray, p: AdjustParams): void {
  const luts = buildLuts(p);
  const m = buildColourMatrix(p);
  if (!luts && !m) return;
  for (let i = 0; i < data.length; i += 4) {
    let r = data[i],
      g = data[i + 1],
      b = data[i + 2];
    if (luts) {
      r = luts[0][r];
      g = luts[1][g];
      b = luts[2][b];
    }
    if (m) {
      const nr = m[0] * r + m[1] * g + m[2] * b;
      const ng = m[3] * r + m[4] * g + m[5] * b;
      const nb = m[6] * r + m[7] * g + m[8] * b;
      r = nr;
      g = ng;
      b = nb;
    }
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
  }
}

/* ───────────────────────── 3. filters ───────────────────────── */

/** Apply a 256-entry LUT to RGB in place. */
function applyLutAll(data: Uint8ClampedArray, luts: Uint8Array[]): void {
  for (let i = 0; i < data.length; i += 4) {
    data[i] = luts[0][data[i]];
    data[i + 1] = luts[1][data[i + 1]];
    data[i + 2] = luts[2][data[i + 2]];
  }
}

/**
 * Grayscale: Y = 0.2126 R + 0.7152 G + 0.0722 B (Rec. 709), blended with the
 * original by `a` (a = 1 → pure gray).  out = o + (Y − o)·a.
 */
function grayscale(d: Uint8ClampedArray, a: number): void {
  for (let i = 0; i < d.length; i += 4) {
    const y = luma(d[i], d[i + 1], d[i + 2]);
    d[i] += (y - d[i]) * a;
    d[i + 1] += (y - d[i + 1]) * a;
    d[i + 2] += (y - d[i + 2]) * a;
  }
}

/**
 * Sepia: the standard tone matrix (Microsoft/W3C values), blended by `a`.
 *   R' = .393R + .769G + .189B   G' = .349R + .686G + .168B   B' = .272R + .534G + .131B
 */
function sepia(d: Uint8ClampedArray, a: number): void {
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i],
      g = d[i + 1],
      b = d[i + 2];
    const sr = 0.393 * r + 0.769 * g + 0.189 * b;
    const sg = 0.349 * r + 0.686 * g + 0.168 * b;
    const sb = 0.272 * r + 0.534 * g + 0.131 * b;
    d[i] = r + (sr - r) * a;
    d[i + 1] = g + (sg - g) * a;
    d[i + 2] = b + (sb - b) * a;
  }
}

/** Invert: o' = o + (255 − 2o)·a — exactly 255 − o at a = 1 (an involution). */
function invert(d: Uint8ClampedArray, a: number): void {
  for (let i = 0; i < d.length; i += 4) {
    d[i] += (255 - 2 * d[i]) * a;
    d[i + 1] += (255 - 2 * d[i + 1]) * a;
    d[i + 2] += (255 - 2 * d[i + 2]) * a;
  }
}

/**
 * Otsu's method: choose the cutoff t that maximises the between-class variance
 *   σ²_B(t) = ω₀(t) ω₁(t) (μ₀(t) − μ₁(t))²
 * over the luma histogram (only pixels with alpha > 0 vote).
 */
function otsu(d: Uint8ClampedArray): number {
  const hist = new Float64Array(256);
  let total = 0;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] === 0) continue;
    hist[Math.round(luma(d[i], d[i + 1], d[i + 2]))]++;
    total++;
  }
  if (total === 0) return 128;
  let sumAll = 0;
  for (let t = 0; t < 256; t++) sumAll += t * hist[t];
  let w0 = 0,
    sum0 = 0,
    best = -1,
    bestT = 128;
  for (let t = 0; t < 256; t++) {
    w0 += hist[t];
    if (w0 === 0) continue;
    const w1 = total - w0;
    if (w1 === 0) break;
    sum0 += t * hist[t];
    const mu0 = sum0 / w0;
    const mu1 = (sumAll - sum0) / w1;
    const between = w0 * w1 * (mu0 - mu1) * (mu0 - mu1);
    if (between > best) {
      best = between;
      bestT = t;
    }
  }
  return bestT;
}

/** Threshold: Y > cutoff → white else black. amount 0 → Otsu, else cutoff = amount/100·255. */
function threshold(d: Uint8ClampedArray, amount: number): void {
  const cut = amount <= 0 ? otsu(d) : (amount / 100) * 255;
  for (let i = 0; i < d.length; i += 4) {
    const v = luma(d[i], d[i + 1], d[i + 2]) > cut ? 255 : 0;
    d[i] = d[i + 1] = d[i + 2] = v;
  }
}

/** Posterize: quantise to L levels, v' = round(v/255·(L−1)) · 255/(L−1); L = 2 + 14·amount/100. */
function posterize(d: Uint8ClampedArray, amount: number): void {
  const levels = Math.max(2, Math.min(16, Math.round(2 + (amount / 100) * 14)));
  const lut = new Uint8Array(256);
  for (let x = 0; x < 256; x++)
    lut[x] = Math.round((Math.round((x / 255) * (levels - 1)) * 255) / (levels - 1));
  applyLutAll(d, [lut, lut, lut]);
}

/**
 * Sharpen — unsharp mask: out = o + k · (o − blur(o)), k = 2·amount/100, σ = 1.5 px.
 * (σ is in image pixels, so the look is fixed in pixel detail, like the blur tool.)
 * The blur is the premultiplied-alpha gaussianBlur; fully transparent pixels are skipped.
 */
function sharpen(img: RawImage, a: number): RawImage {
  const blurred = gaussianBlur(img, 1.5).data;
  const d = img.data;
  const k = 2 * a;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] === 0) continue;
    d[i] += k * (d[i] - blurred[i]);
    d[i + 1] += k * (d[i + 1] - blurred[i + 1]);
    d[i + 2] += k * (d[i + 2] - blurred[i + 2]);
  }
  return img;
}

/** Alpha-weighted luma plane (Y·α/255): transparent pixels read as 0, so no colour fringes. */
function lumaPlane(img: RawImage): Float32Array {
  const { data: d, width: w, height: h } = img;
  const out = new Float32Array(w * h);
  for (let p = 0, i = 0; p < out.length; p++, i += 4) {
    out[p] = (luma(d[i], d[i + 1], d[i + 2]) * d[i + 3]) / 255;
  }
  return out;
}

/**
 * Run a 3×3 kernel over the luma plane (edges clamp to the border) and map the
 * response through `shade` to a gray value which is blended into the image by `a`.
 */
function convolve3x3Luma(
  img: RawImage,
  kernel: number[],
  shade: (gx: number, gy: number) => number,
  kernelY: number[] | null,
  a: number
): RawImage {
  const { data: d, width: w, height: h } = img;
  const L = lumaPlane(img);
  for (let y = 0; y < h; y++) {
    const y0 = (y > 0 ? y - 1 : 0) * w;
    const y1 = y * w;
    const y2 = (y < h - 1 ? y + 1 : h - 1) * w;
    for (let x = 0; x < w; x++) {
      const x0 = x > 0 ? x - 1 : 0;
      const x2 = x < w - 1 ? x + 1 : w - 1;
      const n = [
        L[y0 + x0],
        L[y0 + x],
        L[y0 + x2],
        L[y1 + x0],
        L[y1 + x],
        L[y1 + x2],
        L[y2 + x0],
        L[y2 + x],
        L[y2 + x2],
      ];
      let gx = 0,
        gy = 0;
      for (let k = 0; k < 9; k++) {
        gx += kernel[k] * n[k];
        if (kernelY) gy += kernelY[k] * n[k];
      }
      const g = clamp255(shade(gx, gy));
      const i = (y * w + x) * 4;
      d[i] += (g - d[i]) * a;
      d[i + 1] += (g - d[i + 1]) * a;
      d[i + 2] += (g - d[i + 2]) * a;
    }
  }
  return img;
}

/** Edges — Sobel: Gx = [[-1,0,1],[-2,0,2],[-1,0,1]], Gy = Gxᵀ, magnitude √(Gx²+Gy²). */
function edges(img: RawImage, a: number): RawImage {
  return convolve3x3Luma(
    img,
    [-1, 0, 1, -2, 0, 2, -1, 0, 1],
    (gx, gy) => Math.sqrt(gx * gx + gy * gy),
    [-1, -2, -1, 0, 0, 0, 1, 2, 1],
    a
  );
}

/** Emboss — directional kernel [[-2,-1,0],[-1,1,1],[0,1,2]] on luma, offset by mid-gray 128. */
function emboss(img: RawImage, a: number): RawImage {
  return convolve3x3Luma(img, [-2, -1, 0, -1, 1, 1, 0, 1, 2], (gx) => gx + 128, null, a);
}

/**
 * Pixelate — average each bs×bs block (premultiplied: colour weighted by alpha)
 * and paint the block flat. bs = round(2 + 62·amount/100) image pixels, times
 * `pixelScale` so a downscaled preview matches the full-resolution result.
 */
function pixelate(img: RawImage, amount: number, pixelScale: number): RawImage {
  const { data: d, width: w, height: h } = img;
  const bs = Math.max(1, Math.round(Math.round(2 + (amount / 100) * 62) * pixelScale));
  if (bs <= 1) return img;
  for (let by = 0; by < h; by += bs) {
    const ye = Math.min(h, by + bs);
    for (let bx = 0; bx < w; bx += bs) {
      const xe = Math.min(w, bx + bs);
      let sr = 0,
        sg = 0,
        sb = 0,
        sa = 0;
      for (let y = by; y < ye; y++) {
        for (let x = bx; x < xe; x++) {
          const i = (y * w + x) * 4;
          const al = d[i + 3];
          sr += d[i] * al;
          sg += d[i + 1] * al;
          sb += d[i + 2] * al;
          sa += al;
        }
      }
      const n = (ye - by) * (xe - bx);
      const r = sa > 0 ? sr / sa : 0;
      const g = sa > 0 ? sg / sa : 0;
      const b = sa > 0 ? sb / sa : 0;
      const al = sa / n;
      for (let y = by; y < ye; y++) {
        for (let x = bx; x < xe; x++) {
          const i = (y * w + x) * 4;
          d[i] = r;
          d[i + 1] = g;
          d[i + 2] = b;
          d[i + 3] = al;
        }
      }
    }
  }
  return img;
}

/**
 * Auto-levels — per channel, find the 0.5th and 99.5th percentile (lo, hi) of the
 * histogram and stretch linearly: v' = (v − lo)·255/(hi − lo). Blended by `a`.
 */
function autoLevels(d: Uint8ClampedArray, a: number): void {
  const hist = [new Float64Array(256), new Float64Array(256), new Float64Array(256)];
  let total = 0;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] === 0) continue;
    hist[0][d[i]]++;
    hist[1][d[i + 1]]++;
    hist[2][d[i + 2]]++;
    total++;
  }
  if (total === 0) return;
  const luts: Uint8Array[] = [];
  for (let c = 0; c < 3; c++) {
    let lo = 0,
      hi = 255,
      acc = 0;
    for (let v = 0; v < 256; v++) {
      acc += hist[c][v];
      if (acc >= total * 0.005) {
        lo = v;
        break;
      }
    }
    acc = 0;
    for (let v = 255; v >= 0; v--) {
      acc += hist[c][v];
      if (acc >= total * 0.005) {
        hi = v;
        break;
      }
    }
    const lut = new Uint8Array(256);
    for (let v = 0; v < 256; v++) {
      const stretched = hi > lo ? clamp255(((v - lo) * 255) / (hi - lo)) : v;
      lut[v] = Math.round(v + (stretched - v) * a);
    }
    luts.push(lut);
  }
  applyLutAll(d, luts);
}

/**
 * Equalize — histogram equalisation of luma: Y' = 255 · (cdf(Y) − cdfmin)/(N − cdfmin),
 * which flattens the luma distribution. The change ΔY = Y' − Y is added to all three
 * channels (keeps hue roughly intact), blended by `a`.
 */
function equalize(d: Uint8ClampedArray, a: number): void {
  const hist = new Float64Array(256);
  let total = 0;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] === 0) continue;
    hist[Math.round(luma(d[i], d[i + 1], d[i + 2]))]++;
    total++;
  }
  if (total === 0) return;
  const cdf = new Float64Array(256);
  let acc = 0,
    cdfMin = 0;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    cdf[v] = acc;
    if (cdfMin === 0 && acc > 0) cdfMin = acc;
  }
  const denom = total - cdfMin;
  if (denom <= 0) return;
  const mapY = new Float32Array(256);
  for (let v = 0; v < 256; v++) mapY[v] = Math.max(0, ((cdf[v] - cdfMin) / denom) * 255);
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] === 0) continue;
    const y = Math.round(luma(d[i], d[i + 1], d[i + 2]));
    const delta = (mapY[y] - y) * a;
    d[i] += delta;
    d[i + 1] += delta;
    d[i + 2] += delta;
  }
}

/** Integer hash (xorshift/murmur-style finaliser) → [0,1). Pure function of (x, y, seed). */
function hash01(x: number, y: number, seed: number): number {
  let h = (Math.imul(x, 0x27d4eb2d) ^ Math.imul(y, 0x165667b1) ^ seed) | 0;
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/**
 * Noise — monochrome grain: n = (u₁ + u₂ − 1) is triangular-distributed in [−1,1]
 * and added to all channels scaled by 80·amount/100. The PRNG is a hash of the pixel
 * coordinate, so the same image always gets the same grain (preview == apply).
 * Grain size is one image pixel.
 */
function noise(img: RawImage, a: number): RawImage {
  const { data: d, width: w, height: h } = img;
  const strength = a * 80;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      if (d[i + 3] === 0) continue;
      const n = (hash01(x, y, 0x9e3779b9) + hash01(x, y, 0x85ebca6b) - 1) * strength;
      d[i] += n;
      d[i + 1] += n;
      d[i + 2] += n;
    }
  }
  return img;
}

/**
 * Vignette — radial darkening. With normalised coordinates n ∈ [−1,1]² the
 * distance d = √((nx² + ny²)/2) is 0 at the centre and 1 in the corners; each pixel
 * is multiplied by 1 − a·smoothstep(0.25, 1, d). (Normalised, so it is already
 * resolution-independent.)
 */
function vignette(img: RawImage, a: number): RawImage {
  const { data: d, width: w, height: h } = img;
  for (let y = 0; y < h; y++) {
    const ny = ((y + 0.5) / h) * 2 - 1;
    for (let x = 0; x < w; x++) {
      const nx = ((x + 0.5) / w) * 2 - 1;
      const dist = Math.sqrt((nx * nx + ny * ny) / 2);
      const f = 1 - a * smoothstep(0.25, 1, dist);
      const i = (y * w + x) * 4;
      d[i] *= f;
      d[i + 1] *= f;
      d[i + 2] *= f;
    }
  }
  return img;
}

export interface ApplyOptions {
  /**
   * Multiplier for pixel-unit filter parameters (pixelate block size). Pass the
   * preview downscale factor so a small preview matches the full-res result.
   */
  pixelScale?: number;
}

/** Apply colour adjustments then the chosen filter. Returns a NEW image; `src` is untouched. */
export function applyAdjust(src: RawImage, p: AdjustParams, opts: ApplyOptions = {}): RawImage {
  let img: RawImage = {
    data: new Uint8ClampedArray(src.data),
    width: src.width,
    height: src.height,
  };
  colourStage(img.data, p);

  const a = clamp01(p.amount / 100);
  switch (p.filter) {
    case "none":
      break;
    case "grayscale":
      grayscale(img.data, a);
      break;
    case "sepia":
      sepia(img.data, a);
      break;
    case "invert":
      invert(img.data, a);
      break;
    case "threshold":
      threshold(img.data, p.amount);
      break;
    case "posterize":
      posterize(img.data, p.amount);
      break;
    case "sharpen":
      img = sharpen(img, a);
      break;
    case "edges":
      img = edges(img, a);
      break;
    case "emboss":
      img = emboss(img, a);
      break;
    case "pixelate":
      img = pixelate(img, p.amount, opts.pixelScale ?? 1);
      break;
    case "auto-levels":
      autoLevels(img.data, a);
      break;
    case "equalize":
      equalize(img.data, a);
      break;
    case "noise":
      img = noise(img, a);
      break;
    case "vignette":
      img = vignette(img, a);
      break;
  }
  return img;
}
