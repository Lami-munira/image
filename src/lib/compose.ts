/**
 * Compose: a small, non-destructive layer compositor built on Canvas 2D.
 *
 * WHY LAYERS ARE NON-DESTRUCTIVE
 * Each layer owns its original pixels (`bitmap`) and nothing else ever writes
 * to them. Position, scale, rotation, flips, opacity, blend mode and
 * visibility are just numbers stored beside the bitmap. The document is
 * re-rendered from scratch from those numbers every time something changes, and
 * only "flattened" into a single RGBA image when exporting. That is what makes
 * undo cheap (snapshot the numbers, share the bitmaps), and what lets you
 * change your mind about any layer at any time without resampling it twice.
 *
 * COMPOSITING (Porter-Duff)
 * Drawing a source layer S over a backdrop B uses the "over" operator:
 *     αo = αs + αb(1 − αs)
 *     Co = (αs·Cs + αb(1 − αs)·Cb) / αo
 * `globalAlpha` multiplies αs first (layer opacity). The other Porter-Duff
 * operators just change which regions of S and B survive:
 *   - source-in        keeps S only where B is opaque ("clip to below")
 *   - source-atop      draws S only on top of existing B pixels
 *   - destination-out  removes B where S is opaque ("punch hole")
 *   - xor              keeps S and B only where they do not overlap
 *
 * BLEND MODES
 * Separable blend modes replace Cs with B(Cb, Cs) inside the "over" formula
 * (channel values 0..1, a = backdrop, b = source):
 *   - multiply   a·b                       (always darker or equal)
 *   - screen     1 − (1−a)(1−b)            (always lighter or equal)
 *   - overlay    a ≤ 0.5 ? 2ab : 1 − 2(1−a)(1−b)   (multiply/screen by backdrop)
 *   - difference |a − b|
 * Non-separable modes (hue, saturation, color, luminosity) mix the HSL-like
 * components of the two colours instead of treating channels independently.
 * The browser implements all of these natively through
 * `ctx.globalCompositeOperation`, so we only choose the mode.
 *
 * COORDINATES
 * A layer's `x`/`y` are the position of its CENTRE in document pixels.
 * Scale, rotation and flips all happen about that centre, which keeps the
 * maths for hit-testing and transform handles simple. Positive rotation is
 * clockwise (canvas convention, y pointing down).
 *
 * Note: with a solid document background, the background is part of the
 * backdrop for blend modes, and `source-in`/`destination-out` act on it too.
 * Use a transparent background to composite layers purely against each other.
 */

import type { DecodedImage } from "./heic";
import type { RawImage } from "./image-utils";

export type BlendMode = GlobalCompositeOperation;

export type BlendGroup =
  "Normal" | "Darken" | "Lighten" | "Contrast" | "Inversion" | "Component" | "Compositing";

export const BLEND_MODES: { id: BlendMode; label: string; group: BlendGroup }[] = [
  { id: "source-over", label: "Normal", group: "Normal" },
  { id: "multiply", label: "Multiply", group: "Darken" },
  { id: "darken", label: "Darken", group: "Darken" },
  { id: "color-burn", label: "Color burn", group: "Darken" },
  { id: "screen", label: "Screen", group: "Lighten" },
  { id: "lighten", label: "Lighten", group: "Lighten" },
  { id: "color-dodge", label: "Color dodge", group: "Lighten" },
  { id: "overlay", label: "Overlay", group: "Contrast" },
  { id: "soft-light", label: "Soft light", group: "Contrast" },
  { id: "hard-light", label: "Hard light", group: "Contrast" },
  { id: "difference", label: "Difference", group: "Inversion" },
  { id: "exclusion", label: "Exclusion", group: "Inversion" },
  { id: "hue", label: "Hue", group: "Component" },
  { id: "saturation", label: "Saturation", group: "Component" },
  { id: "color", label: "Color", group: "Component" },
  { id: "luminosity", label: "Luminosity", group: "Component" },
  { id: "source-in", label: "Clip to below", group: "Compositing" },
  { id: "source-atop", label: "Source atop", group: "Compositing" },
  { id: "destination-out", label: "Punch hole", group: "Compositing" },
  { id: "xor", label: "XOR", group: "Compositing" },
];

export const BLEND_GROUPS: BlendGroup[] = [
  "Normal",
  "Darken",
  "Lighten",
  "Contrast",
  "Inversion",
  "Component",
  "Compositing",
];

export interface Layer {
  id: string;
  name: string;
  /** Original pixels. Never mutated after creation, so it is safe to share between history snapshots and duplicates. */
  bitmap: HTMLCanvasElement;
  width: number;
  height: number;
  /** Centre of the layer in document pixels. */
  x: number;
  y: number;
  /** Uniform scale factor (1 = native size). */
  scale: number;
  /** Degrees, clockwise. */
  rotation: number;
  /** 0..1 */
  opacity: number;
  blend: BlendMode;
  visible: boolean;
  flipX: boolean;
  flipY: boolean;
}

export interface Doc {
  width: number;
  height: number;
  /** CSS colour, or null for a transparent canvas. */
  background: string | null;
  /** Bottom to top. */
  layers: Layer[];
}

export interface Pt {
  x: number;
  y: number;
}

export interface Aabb {
  x: number;
  y: number;
  w: number;
  h: number;
}

let layerCounter = 0;

export function newLayerId(): string {
  layerCounter += 1;
  return `layer-${Date.now().toString(36)}-${layerCounter}`;
}

/** Copy a decoded image into a canvas that the layer can own. */
export function canvasFromImage(img: DecodedImage): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  canvas.getContext("2d")!.drawImage(img, 0, 0);
  return canvas;
}

/** Build a layer centred in the document; shrinks to fit if larger than the canvas. */
export function createLayer(
  bitmap: HTMLCanvasElement,
  name: string,
  docWidth: number,
  docHeight: number
): Layer {
  const scale = Math.min(1, docWidth / bitmap.width, docHeight / bitmap.height);
  return {
    id: newLayerId(),
    name,
    bitmap,
    width: bitmap.width,
    height: bitmap.height,
    x: docWidth / 2,
    y: docHeight / 2,
    scale,
    rotation: 0,
    opacity: 1,
    blend: "source-over",
    visible: true,
    flipX: false,
    flipY: false,
  };
}

/** Draw every visible layer, bottom to top, into `target` (resized to doc size × scale). */
export function renderDoc(doc: Doc, target: HTMLCanvasElement, scale = 1): void {
  const w = Math.max(1, Math.round(doc.width * scale));
  const h = Math.max(1, Math.round(doc.height * scale));
  if (target.width !== w) target.width = w;
  if (target.height !== h) target.height = h;

  const ctx = target.getContext("2d")!;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = "source-over";
  ctx.clearRect(0, 0, w, h);
  if (doc.background) {
    ctx.fillStyle = doc.background;
    ctx.fillRect(0, 0, w, h);
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  const k = w / doc.width; // exact horizontal factor after rounding
  const kv = h / doc.height;
  for (const layer of doc.layers) {
    if (!layer.visible) continue;
    ctx.save();
    ctx.globalAlpha = Math.min(1, Math.max(0, layer.opacity));
    ctx.globalCompositeOperation = layer.blend;
    ctx.setTransform(k, 0, 0, kv, 0, 0);
    ctx.translate(layer.x, layer.y);
    ctx.rotate((layer.rotation * Math.PI) / 180);
    ctx.scale(layer.scale * (layer.flipX ? -1 : 1), layer.scale * (layer.flipY ? -1 : 1));
    ctx.drawImage(layer.bitmap, -layer.width / 2, -layer.height / 2);
    ctx.restore();
  }
}

/** Render at full resolution into straight RGBA pixels. */
export function flatten(doc: Doc): RawImage {
  const canvas = document.createElement("canvas");
  renderDoc(doc, canvas, 1);
  const data = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height);
  return { data: data.data, width: data.width, height: data.height };
}

/** Rotated rectangle corners (tl, tr, br, bl) and their axis-aligned bounding box. */
export function layerBounds(layer: Layer): { corners: [Pt, Pt, Pt, Pt]; aabb: Aabb } {
  const hw = (layer.width * layer.scale) / 2;
  const hh = (layer.height * layer.scale) / 2;
  const a = (layer.rotation * Math.PI) / 180;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const at = (lx: number, ly: number): Pt => ({
    x: layer.x + lx * cos - ly * sin,
    y: layer.y + lx * sin + ly * cos,
  });
  const corners: [Pt, Pt, Pt, Pt] = [at(-hw, -hh), at(hw, -hh), at(hw, hh), at(-hw, hh)];
  const xs = corners.map((c) => c.x);
  const ys = corners.map((c) => c.y);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  return {
    corners,
    aabb: { x: minX, y: minY, w: Math.max(...xs) - minX, h: Math.max(...ys) - minY },
  };
}

/** True if the document point lies inside the layer's rectangle and on a non-transparent pixel. */
function layerContains(layer: Layer, px: number, py: number): boolean {
  const a = (layer.rotation * Math.PI) / 180;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const dx = px - layer.x;
  const dy = py - layer.y;
  let lx = (dx * cos + dy * sin) / layer.scale;
  let ly = (-dx * sin + dy * cos) / layer.scale;
  if (layer.flipX) lx = -lx;
  if (layer.flipY) ly = -ly;
  const u = lx + layer.width / 2;
  const v = ly + layer.height / 2;
  if (u < 0 || v < 0 || u >= layer.width || v >= layer.height) return false;
  try {
    const alpha = layer.bitmap.getContext("2d")!.getImageData(Math.floor(u), Math.floor(v), 1, 1)
      .data[3];
    return alpha > 0;
  } catch {
    return true; // unreadable canvas: fall back to rectangle hit
  }
}

/** Topmost visible layer under the document point, ignoring fully transparent pixels. */
export function hitTest(doc: Doc, x: number, y: number): Layer | null {
  for (let i = doc.layers.length - 1; i >= 0; i--) {
    const layer = doc.layers[i];
    if (layer.visible && layerContains(layer, x, y)) return layer;
  }
  return null;
}
