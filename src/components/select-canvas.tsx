"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { RawImage } from "@/lib/image-utils";
import { engineInpaint } from "@/lib/engine";
import type { InpaintMethod } from "@/lib/inpaint";
import {
  applyMasked,
  brushStamp,
  colorRange,
  combine,
  cutOut,
  deleteSelection,
  featherMask,
  fillSelection,
  growMask,
  invertMask,
  isEmpty,
  magicWand,
  maskBounds,
  maskCount,
  polygonMask,
  rectMask,
  selectAll,
  shrinkMask,
  trimToBounds,
  trimTransparent,
  type CombineMode,
  type Mask,
  type Pt,
} from "@/lib/mask";

/**
 * Pixel mode: select pixels of the W×H×4 RGBA array and act on just those.
 *
 * The selection is a full-resolution byte mask (see lib/mask.ts). The view is
 * a pan/zoom camera over the image:
 *
 *     screen = offset + image · scale        (CSS px; scale = CSS px per image px)
 *
 * Both visible canvases are viewport-sized, so cost never depends on the
 * image size: the image is GPU-scaled from one full-res offscreen canvas, and
 * the mask tint is resampled only for the visible region at ≈ screen
 * resolution (the same idea as draw-canvas's MAX_BASE_PX cap, but it stays
 * pixel-exact when zoomed in).
 */

export interface MaskFilter {
  id: string;
  label: string;
  run: (src: RawImage) => RawImage | Promise<RawImage>;
}

interface SelectCanvasProps {
  raw: RawImage;
  version: number;
  busy: boolean;
  onCommit: (next: RawImage, label: string) => void;
  onUndo: () => void;
  canUndo: boolean;
  /** Full-image functions offered under "Apply to selection". */
  filters?: MaskFilter[];
}

type SelectTool = "wand" | "color" | "brush" | "lasso" | "polygon" | "rect" | "hand";

const TOOLS: { id: SelectTool; label: string; icon: string }[] = [
  {
    id: "wand",
    label: "Magic wand — click a region of similar colour",
    icon: "M15 4V2M15 16v-2M8 9h2M20 9h2M17.8 11.8L19 13M15 9h.01M17.8 6.2L19 5M3 21l9-9M12.2 6.2L11 5",
  },
  {
    id: "color",
    label: "Select by colour — every pixel like the clicked one",
    icon: "M12 3a9 9 0 100 18c1 0 1.5-.8 1.5-1.5 0-.4-.2-.8-.4-1-.3-.3-.4-.6-.4-1 0-.8.7-1.5 1.5-1.5H16a5 5 0 005-5c0-4.4-4-8-9-8zM7.5 12a1 1 0 100-2 1 1 0 000 2zM11 8a1 1 0 100-2 1 1 0 000 2zM16 9a1 1 0 100-2 1 1 0 000 2z",
  },
  {
    id: "brush",
    label: "Selection brush — paint to add (Alt to remove)",
    icon: "M9.06 11.9l8.07-8.06a2.85 2.85 0 114.03 4.03l-8.06 8.08M7.07 14.94c-1.66 0-3 1.35-3 3.02 0 1.33-2.5 1.52-2 2.02 1.08 1.1 2.49 2.02 4 2.02 2.2 0 4-1.8 4-4.04a3.01 3.01 0 00-3-3.02z",
  },
  {
    id: "lasso",
    label: "Lasso — drag a freehand outline",
    icon: "M7 22a5 5 0 01-2-4M3.3 14A6.8 6.8 0 012 10c0-4.4 4.5-8 10-8s10 3.6 10 8-4.5 8-10 8a12 12 0 01-5-1M5 18a2 2 0 100-4 2 2 0 000 4z",
  },
  {
    id: "polygon",
    label: "Polygon — click points, double-click / Enter to close",
    icon: "M12 3l8 6-3 11H7L4 9z",
  },
  { id: "rect", label: "Rectangle — drag a box", icon: "M4 5h16v14H4z" },
  {
    id: "hand",
    label: "Hand — drag to pan (or hold Space / middle-drag)",
    icon: "M18 11V6a2 2 0 00-4 0M14 10V4a2 2 0 00-4 0v2M10 10.5V6a2 2 0 00-4 0v8M18 8a2 2 0 114 0v6a8 8 0 01-8 8h-2c-2.8 0-4.5-.9-5.9-2.3l-3.6-3.6a2 2 0 012.8-2.8L7 15",
  },
];

const MODES: { id: CombineMode; label: string; hint: string }[] = [
  { id: "replace", label: "Replace", hint: "New selection" },
  { id: "add", label: "Add", hint: "Add to selection (hold Shift)" },
  { id: "subtract", label: "Subtract", hint: "Subtract from selection (hold Alt)" },
  { id: "intersect", label: "Intersect", hint: "Intersect with selection (hold Shift+Alt)" },
];

const MAX_SCALE = 32; // CSS px per image px
const GRID_SCALE = 8; // show the pixel grid from here up
const CLOSE_PX = 8; // polygon: click this close to the first point to close

interface View {
  scale: number;
  ox: number;
  oy: number;
  /** Image dims this view was made for; a different image re-fits. */
  key: string;
}

interface Selection {
  mask: Mask;
  w: number;
  h: number;
}

type Drag =
  | { kind: "pan"; c0: Pt; view0: View }
  | { kind: "pinch"; d0: number; m0: Pt; view0: View }
  | { kind: "brush"; last: Pt; value: number }
  | { kind: "lasso"; points: Pt[]; mode: CombineMode }
  | { kind: "rect"; start: Pt; cur: Pt; mode: CombineMode };

function fitView(w: number, h: number, vw: number, vh: number, key: string): View {
  const scale = Math.min(MAX_SCALE, Math.max(1e-3, Math.min((vw - 24) / w, (vh - 24) / h)));
  return { scale, ox: (vw - w * scale) / 2, oy: (vh - h * scale) / 2, key };
}

function hexToRgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return [203, 173, 141];
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function modeFromEvent(e: { shiftKey: boolean; altKey: boolean }, ui: CombineMode): CombineMode {
  if (e.shiftKey && e.altKey) return "intersect";
  if (e.shiftKey) return "add";
  if (e.altKey) return "subtract";
  return ui;
}

function isTypingTarget(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  const tag = t.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT" || t.isContentEditable) return true;
  if (tag !== "INPUT") return false;
  const type = (t as HTMLInputElement).type;
  return !["range", "checkbox", "radio", "color", "button"].includes(type);
}

const INPAINT_METHODS: { id: InpaintMethod; label: string; hint: string }[] = [
  {
    id: "smooth",
    label: "Smooth",
    hint: "Smooth: fast blend — best for plain or gradient backgrounds",
  },
  { id: "texture", label: "Texture", hint: "Texture: copies nearby texture and patterns (slower)" },
];

/** Tint cache: the visible region of the mask resampled to ≈ screen resolution. */
interface TintCache {
  key: string;
  mask: Mask;
  canvas: HTMLCanvasElement;
  x0: number;
  y0: number;
  step: number;
  ow: number;
  oh: number;
}

export function SelectCanvas({
  raw,
  version,
  busy,
  onCommit,
  onUndo,
  canUndo,
  filters,
}: SelectCanvasProps) {
  const W = raw.width;
  const H = raw.height;
  const dimsKey = `${W}x${H}`;

  const [tool, setTool] = useState<SelectTool>("wand");
  const [mode, setMode] = useState<CombineMode>("replace");
  const [tolerance, setTolerance] = useState(24);
  const [contiguous, setContiguous] = useState(true);
  const [brushRadius, setBrushRadius] = useState(12);
  const [opPx, setOpPx] = useState(2);
  const [fillColor, setFillColor] = useState("#ffffff");
  const [sel, setSel] = useState<Selection | null>(null);
  const [polyPts, setPolyPts] = useState<{ points: Pt[]; mode: CombineMode } | null>(null);
  const [hover, setHover] = useState<{ x: number; y: number } | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [viewState, setViewState] = useState<View | null>(null);
  const [spaceDown, setSpaceDown] = useState(false);
  const [panning, setPanning] = useState(false);
  const [working, setWorking] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fillMethod, setFillMethod] = useState<InpaintMethod>("texture");
  const [fillExpand, setFillExpand] = useState(true);

  // The mask only belongs to an image of the same dimensions — a resize/crop
  // (or any commit that changes W×H) implicitly deselects.
  const mask = sel && sel.w === W && sel.h === H ? sel.mask : null;
  const view =
    viewState && viewState.key === dimsKey
      ? viewState
      : size.w > 0
        ? fitView(W, H, size.w, size.h, dimsKey)
        : null;

  const stats = useMemo(
    () => (mask ? { count: maskCount(mask), bounds: maskBounds(mask, W, H) } : null),
    [mask, W, H]
  );

  const wrapRef = useRef<HTMLDivElement>(null);
  const imageCanvasRef = useRef<HTMLCanvasElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  const fullRef = useRef<HTMLCanvasElement | null>(null);
  const tintRef = useRef<TintCache | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const liveMaskRef = useRef<{ mask: Mask; rev: number } | null>(null);
  const pointersRef = useRef(new Map<number, Pt>());
  const cursorRef = useRef<Pt | null>(null); // last pointer pos, container CSS px
  const spaceRef = useRef(false);

  // ————— sizing —————
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      const r = entry.contentRect;
      setSize({ w: Math.round(r.width), h: Math.round(r.height) });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // ————— rendering —————

  /** Materialise the working pixels once per change; views are GPU-scaled from this. */
  useEffect(() => {
    const full = document.createElement("canvas");
    full.width = raw.width;
    full.height = raw.height;
    full.getContext("2d")!.putImageData(new ImageData(raw.data, raw.width, raw.height), 0, 0);
    fullRef.current = full;
    tintRef.current = null;
    drawImageLayer();
    drawOverlay();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- draw fns read the latest render
  }, [raw, version]);

  const prepCanvas = (c: HTMLCanvasElement) => {
    const dpr = window.devicePixelRatio || 1;
    const bw = Math.max(1, Math.round(size.w * dpr));
    const bh = Math.max(1, Math.round(size.h * dpr));
    if (c.width !== bw || c.height !== bh) {
      c.width = bw;
      c.height = bh;
    }
    const ctx = c.getContext("2d")!;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, bw, bh);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, dpr };
  };

  /** Visible image rectangle (integer pixel bounds), or null if off-screen. */
  const visibleRect = (v: View) => {
    const x0 = Math.max(0, Math.floor(-v.ox / v.scale));
    const y0 = Math.max(0, Math.floor(-v.oy / v.scale));
    const x1 = Math.min(W, Math.ceil((size.w - v.ox) / v.scale));
    const y1 = Math.min(H, Math.ceil((size.h - v.oy) / v.scale));
    return x1 > x0 && y1 > y0 ? { x0, y0, x1, y1 } : null;
  };

  const drawImageLayer = () => {
    const c = imageCanvasRef.current;
    const full = fullRef.current;
    if (!c || !full || !view || size.w === 0) return;
    const { ctx } = prepCanvas(c);
    const vis = visibleRect(view);
    if (!vis) return;
    // Smooth when minifying, nearest-neighbour when magnifying (pixels stay crisp)
    ctx.imageSmoothingEnabled = view.scale < 1;
    ctx.imageSmoothingQuality = "high";
    const { x0, y0, x1, y1 } = vis;
    ctx.drawImage(
      full,
      x0,
      y0,
      x1 - x0,
      y1 - y0,
      view.ox + x0 * view.scale,
      view.oy + y0 * view.scale,
      (x1 - x0) * view.scale,
      (y1 - y0) * view.scale
    );
  };

  /**
   * Build (or reuse) the tint image: sample the mask every `step` image px over
   * the visible rect, so the work is ≈ one sample per screen pixel. When
   * zoomed out the outline is rasterised here too (edge = selected sample with
   * an unselected 4-neighbour), drawn as alternating dark/light dashes.
   */
  const getTint = (m: Mask, rev: number, v: View, accent: string, rasterEdge: boolean) => {
    const vis = visibleRect(v);
    if (!vis) return null;
    const step = Math.max(1, Math.floor(1 / v.scale));
    const key = `${rev}|${vis.x0},${vis.y0},${vis.x1},${vis.y1}|${step}|${accent}|${rasterEdge}`;
    const cached = tintRef.current;
    if (cached && cached.mask === m && cached.key === key) return cached;

    const ow = Math.ceil((vis.x1 - vis.x0) / step);
    const oh = Math.ceil((vis.y1 - vis.y0) / step);
    const samples = new Uint8Array(ow * oh);
    for (let j = 0; j < oh; j++) {
      const row = (vis.y0 + j * step) * W + vis.x0;
      for (let i = 0; i < ow; i++) samples[j * ow + i] = m[row + i * step];
    }
    const [ar, ag, ab] = hexToRgb(accent);
    const img = new ImageData(ow, oh);
    const d = img.data;
    for (let j = 0; j < oh; j++) {
      for (let i = 0; i < ow; i++) {
        const k = j * ow + i;
        const s = samples[k];
        const p = k * 4;
        if (rasterEdge && s >= 128) {
          const out =
            i === 0 ||
            j === 0 ||
            i === ow - 1 ||
            j === oh - 1 ||
            samples[k - 1] < 128 ||
            samples[k + 1] < 128 ||
            samples[k - ow] < 128 ||
            samples[k + ow] < 128;
          // don't outline where the selection just runs off-screen
          const atViewEdge =
            (i === 0 && vis.x0 > 0) ||
            (j === 0 && vis.y0 > 0) ||
            (i === ow - 1 && vis.x0 + (ow - 1) * step < W - step) ||
            (j === oh - 1 && vis.y0 + (oh - 1) * step < H - step);
          if (out && !atViewEdge) {
            const dark = ((i + j) >> 2) & 1;
            d[p] = d[p + 1] = d[p + 2] = dark ? 20 : 250;
            d[p + 3] = 255;
            continue;
          }
        }
        if (s === 0) continue;
        d[p] = ar;
        d[p + 1] = ag;
        d[p + 2] = ab;
        d[p + 3] = Math.round(s * 0.42);
      }
    }
    const canvas = cached?.canvas ?? document.createElement("canvas");
    canvas.width = ow;
    canvas.height = oh;
    canvas.getContext("2d")!.putImageData(img, 0, 0);
    const next: TintCache = { key, mask: m, canvas, x0: vis.x0, y0: vis.y0, step, ow, oh };
    tintRef.current = next;
    return next;
  };

  const drawOverlay = () => {
    const c = overlayRef.current;
    if (!c || !view || size.w === 0) return;
    const { ctx, dpr } = prepCanvas(c);
    const v = view;
    const px = 1 / dpr; // one device pixel in CSS px
    const toS = (p: Pt): Pt => ({ x: v.ox + p.x * v.scale, y: v.oy + p.y * v.scale });
    const accent =
      getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#cbad8d";

    // Image frame
    ctx.strokeStyle = "rgba(128,128,128,0.6)";
    ctx.lineWidth = px;
    ctx.strokeRect(v.ox - px / 2, v.oy - px / 2, W * v.scale + px, H * v.scale + px);

    const live = liveMaskRef.current;
    const m = live?.mask ?? mask;
    const vis = visibleRect(v);
    const vectorEdges = v.scale >= 2;

    if (m && vis) {
      const tint = getTint(m, live?.rev ?? -1, v, accent, !vectorEdges);
      if (tint) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(v.ox, v.oy, W * v.scale, H * v.scale);
        ctx.clip();
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(
          tint.canvas,
          v.ox + tint.x0 * v.scale,
          v.oy + tint.y0 * v.scale,
          tint.ow * tint.step * v.scale,
          tint.oh * tint.step * v.scale
        );
        ctx.restore();
      }
      if (vectorEdges) {
        // Outline along pixel boundaries where selected (≥128) meets unselected
        const sel = (x: number, y: number) =>
          x >= 0 && y >= 0 && x < W && y < H && m[y * W + x] >= 128;
        ctx.beginPath();
        for (let y = vis.y0; y <= vis.y1; y++) {
          for (let x = vis.x0; x <= vis.x1; x++) {
            const here = x < vis.x1 && y < vis.y1 && sel(x, y);
            if (y < vis.y1 && here !== sel(x - 1, y)) {
              const sx = v.ox + x * v.scale;
              ctx.moveTo(sx, v.oy + y * v.scale);
              ctx.lineTo(sx, v.oy + (y + 1) * v.scale);
            }
            if (x < vis.x1 && here !== sel(x, y - 1)) {
              const sy = v.oy + y * v.scale;
              ctx.moveTo(v.ox + x * v.scale, sy);
              ctx.lineTo(v.ox + (x + 1) * v.scale, sy);
            }
          }
        }
        ctx.lineWidth = 1.5 * px;
        ctx.setLineDash([]);
        ctx.strokeStyle = "rgba(15,15,15,0.95)";
        ctx.stroke();
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = "rgba(250,250,250,0.95)";
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    // Pixel grid once individual pixels are big enough to pick
    if (v.scale >= GRID_SCALE && vis) {
      ctx.beginPath();
      for (let x = vis.x0; x <= vis.x1; x++) {
        const sx = Math.round((v.ox + x * v.scale) * dpr) / dpr + px / 2;
        ctx.moveTo(sx, v.oy + vis.y0 * v.scale);
        ctx.lineTo(sx, v.oy + vis.y1 * v.scale);
      }
      for (let y = vis.y0; y <= vis.y1; y++) {
        const sy = Math.round((v.oy + y * v.scale) * dpr) / dpr + px / 2;
        ctx.moveTo(v.ox + vis.x0 * v.scale, sy);
        ctx.lineTo(v.ox + vis.x1 * v.scale, sy);
      }
      ctx.lineWidth = px;
      ctx.strokeStyle = "rgba(128,128,128,0.35)";
      ctx.stroke();
    }

    // Tool previews
    const dashed = (draw: () => void) => {
      ctx.lineWidth = 1.5 * px;
      ctx.setLineDash([]);
      ctx.strokeStyle = "rgba(15,15,15,0.9)";
      draw();
      ctx.stroke();
      ctx.setLineDash([5, 5]);
      ctx.strokeStyle = "rgba(250,250,250,0.95)";
      ctx.stroke();
      ctx.setLineDash([]);
    };
    const drag = dragRef.current;
    if (drag?.kind === "rect") {
      const a = toS(drag.start);
      const b = toS(drag.cur);
      dashed(() => {
        ctx.beginPath();
        ctx.rect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
      });
    } else if (drag?.kind === "lasso" && drag.points.length > 1) {
      dashed(() => {
        ctx.beginPath();
        drag.points.forEach((p, i) => {
          const s = toS(p);
          if (i === 0) ctx.moveTo(s.x, s.y);
          else ctx.lineTo(s.x, s.y);
        });
      });
    }
    if (polyPts && polyPts.points.length > 0) {
      const pts = polyPts.points.map(toS);
      const cur = cursorRef.current;
      dashed(() => {
        ctx.beginPath();
        pts.forEach((s, i) => (i === 0 ? ctx.moveTo(s.x, s.y) : ctx.lineTo(s.x, s.y)));
        if (cur) ctx.lineTo(cur.x, cur.y);
      });
      ctx.fillStyle = accent;
      pts.forEach((s, i) => {
        ctx.beginPath();
        ctx.arc(s.x, s.y, i === 0 ? 4.5 : 3, 0, Math.PI * 2);
        ctx.fill();
      });
    }
    const cur = cursorRef.current;
    if (tool === "brush" && cur && !panning) {
      ctx.beginPath();
      ctx.arc(cur.x, cur.y, Math.max(2, brushRadius * v.scale), 0, Math.PI * 2);
      ctx.lineWidth = 1.5 * px;
      ctx.strokeStyle = "rgba(15,15,15,0.8)";
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cur.x, cur.y, Math.max(2, brushRadius * v.scale) - px, 0, Math.PI * 2);
      ctx.strokeStyle = "rgba(250,250,250,0.9)";
      ctx.lineWidth = px;
      ctx.stroke();
    }
  };

  // Redraw after every render; both layers are viewport-sized and the tint is cached.
  useEffect(() => {
    drawImageLayer();
    drawOverlay();
  });

  // ————— view helpers —————
  const setView = (next: Omit<View, "key">) => setViewState({ ...next, key: dimsKey });

  const zoomAt = (factor: number, cx: number, cy: number) => {
    if (!view) return;
    const fit = fitView(W, H, size.w, size.h, dimsKey).scale;
    const maxS = Math.max(MAX_SCALE, fit);
    const s = Math.min(maxS, Math.max(Math.min(fit, 1) / 4, view.scale * factor));
    const k = s / view.scale;
    setView({ scale: s, ox: cx - (cx - view.ox) * k, oy: cy - (cy - view.oy) * k });
  };

  const zoomCenter = (factor: number) => zoomAt(factor, size.w / 2, size.h / 2);

  const zoomTo = (scale: number) => {
    if (!view) return;
    zoomAt(scale / view.scale, size.w / 2, size.h / 2);
  };

  // Wheel / trackpad pinch → zoom about the cursor (non-passive so we can preventDefault)
  const wheelRef = useRef<(e: WheelEvent) => void>(() => {});
  useEffect(() => {
    wheelRef.current = (e: WheelEvent) => {
      e.preventDefault();
      const rect = wrapRef.current!.getBoundingClientRect();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
      const speed = e.ctrlKey ? 0.01 : 0.0025; // trackpad pinch arrives as ctrl+wheel
      zoomAt(Math.exp(-e.deltaY * unit * speed), e.clientX - rect.left, e.clientY - rect.top);
    };
  });
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => wheelRef.current(e);
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  // ————— selection helpers —————
  const setMask = (next: Mask | null) => {
    setError(null);
    setSel(next && !isEmpty(next) ? { mask: next, w: W, h: H } : null);
  };
  const applyNew = (fresh: Mask, m: CombineMode) => setMask(combine(mask, fresh, m));

  const closePolygon = () => {
    if (!polyPts) return;
    // drop near-duplicate points (a double-click adds two at the same spot)
    const pts: Pt[] = [];
    for (const p of polyPts.points) {
      const last = pts[pts.length - 1];
      if (!last || Math.hypot(p.x - last.x, p.y - last.y) > 0.25) pts.push(p);
    }
    if (pts.length >= 3) applyNew(polygonMask(W, H, pts), polyPts.mode);
    setPolyPts(null);
  };

  // ————— pointer handling —————
  const local = (e: { clientX: number; clientY: number }): Pt => {
    const rect = wrapRef.current!.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };
  const toImage = (p: Pt): Pt =>
    view ? { x: (p.x - view.ox) / view.scale, y: (p.y - view.oy) / view.scale } : p;

  const startPinch = () => {
    const pts = [...pointersRef.current.values()];
    if (pts.length < 2 || !view) return;
    const [a, b] = pts;
    // abandon whatever single-finger gesture was in progress
    liveMaskRef.current = null;
    dragRef.current = {
      kind: "pinch",
      d0: Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)),
      m0: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
      view0: view,
    };
    setPanning(true);
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!view) return;
    const p = local(e);
    pointersRef.current.set(e.pointerId, p);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // synthetic pointers — moves still arrive while over the element
    }
    if (pointersRef.current.size >= 2) {
      startPinch();
      return;
    }
    if (e.button === 1 || spaceRef.current || tool === "hand") {
      e.preventDefault();
      dragRef.current = { kind: "pan", c0: p, view0: view };
      setPanning(true);
      return;
    }
    if (e.button !== 0 || busy || working) return;

    const ip = toImage(p);
    const px = Math.floor(ip.x);
    const py = Math.floor(ip.y);
    const inside = px >= 0 && py >= 0 && px < W && py < H;
    const m = modeFromEvent(e, mode);

    if (tool === "wand" || tool === "color") {
      if (!inside) {
        if (m === "replace") setMask(null);
        return;
      }
      if (tool === "wand") {
        applyNew(magicWand(raw, px, py, tolerance, contiguous), m);
      } else {
        const o = (py * W + px) * 4;
        const rgba = [raw.data[o], raw.data[o + 1], raw.data[o + 2], raw.data[o + 3]];
        applyNew(colorRange(raw, rgba, tolerance), m);
      }
    } else if (tool === "brush") {
      const draft = mask ? mask.slice() : new Uint8Array(W * H);
      const value = m === "subtract" ? 0 : 255;
      brushStamp(draft, W, H, ip.x, ip.y, brushRadius, value);
      liveMaskRef.current = { mask: draft, rev: 0 };
      dragRef.current = { kind: "brush", last: ip, value };
    } else if (tool === "lasso") {
      dragRef.current = { kind: "lasso", points: [ip], mode: m };
    } else if (tool === "rect") {
      dragRef.current = { kind: "rect", start: ip, cur: ip, mode: m };
    } else if (tool === "polygon") {
      if (!polyPts) {
        setPolyPts({ points: [ip], mode: m });
      } else {
        const first = polyPts.points[0];
        const dist = Math.hypot((first.x - ip.x) * view.scale, (first.y - ip.y) * view.scale);
        if (polyPts.points.length >= 3 && dist <= CLOSE_PX) closePolygon();
        else setPolyPts({ ...polyPts, points: [...polyPts.points, ip] });
      }
    }
    drawOverlay();
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const p = local(e);
    cursorRef.current = p;
    if (pointersRef.current.has(e.pointerId)) pointersRef.current.set(e.pointerId, p);
    const ip = toImage(p);
    const hx = Math.floor(ip.x);
    const hy = Math.floor(ip.y);
    const inside = hx >= 0 && hy >= 0 && hx < W && hy < H;
    if (!inside ? hover !== null : hover?.x !== hx || hover?.y !== hy) {
      setHover(inside ? { x: hx, y: hy } : null);
    }

    const drag = dragRef.current;
    if (drag?.kind === "pan") {
      setView({
        scale: drag.view0.scale,
        ox: drag.view0.ox + p.x - drag.c0.x,
        oy: drag.view0.oy + p.y - drag.c0.y,
      });
      return;
    }
    if (drag?.kind === "pinch") {
      const pts = [...pointersRef.current.values()];
      if (pts.length < 2) return;
      const [a, b] = pts;
      const d = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y));
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const v0 = drag.view0;
      const s = Math.min(MAX_SCALE, Math.max(0.01, (v0.scale * d) / drag.d0));
      // keep the image point under the initial midpoint under the current midpoint
      const ix = (drag.m0.x - v0.ox) / v0.scale;
      const iy = (drag.m0.y - v0.oy) / v0.scale;
      setView({ scale: s, ox: mid.x - ix * s, oy: mid.y - iy * s });
      return;
    }
    if (drag?.kind === "brush" && liveMaskRef.current) {
      const live = liveMaskRef.current;
      brushStamp(live.mask, W, H, ip.x, ip.y, brushRadius, drag.value, drag.last);
      live.rev++;
      drag.last = ip;
    } else if (drag?.kind === "lasso") {
      const last = drag.points[drag.points.length - 1];
      if (view && Math.hypot(ip.x - last.x, ip.y - last.y) * view.scale >= 2) drag.points.push(ip);
    } else if (drag?.kind === "rect") {
      drag.cur = ip;
    }
    drawOverlay();
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    pointersRef.current.delete(e.pointerId);
    const drag = dragRef.current;
    if (drag?.kind === "pinch") {
      if (pointersRef.current.size === 0) {
        dragRef.current = null;
        setPanning(false);
      }
      return;
    }
    dragRef.current = null;
    if (!drag) return;
    if (drag.kind === "pan") {
      setPanning(false);
      return;
    }
    if (e.type === "pointercancel") {
      liveMaskRef.current = null;
      drawOverlay();
      return;
    }
    const ip = toImage(local(e));
    if (drag.kind === "brush") {
      const live = liveMaskRef.current;
      liveMaskRef.current = null;
      if (live) setMask(live.mask);
    } else if (drag.kind === "lasso") {
      drag.points.push(ip);
      // a click without a drag deselects (replace mode), like other editors
      if (drag.points.length >= 3) applyNew(polygonMask(W, H, drag.points), drag.mode);
      else if (drag.mode === "replace") setMask(null);
    } else if (drag.kind === "rect") {
      const x0 = Math.round(Math.min(drag.start.x, ip.x));
      const y0 = Math.round(Math.min(drag.start.y, ip.y));
      const x1 = Math.round(Math.max(drag.start.x, ip.x));
      const y1 = Math.round(Math.max(drag.start.y, ip.y));
      if (x1 > x0 && y1 > y0) {
        applyNew(rectMask(W, H, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }), drag.mode);
      } else if (drag.mode === "replace") setMask(null);
    }
    drawOverlay();
  };

  const onPointerLeave = () => {
    cursorRef.current = null;
    if (hover) setHover(null);
    drawOverlay();
  };

  // ————— keyboard —————
  const keyRef = useRef<(e: KeyboardEvent, down: boolean) => void>(() => {});
  useEffect(() => {
    keyRef.current = (e, down) => {
      if (e.key === " " || e.code === "Space") {
        if (isTypingTarget(e.target)) return;
        e.preventDefault(); // no page scroll / button activation
        spaceRef.current = down;
        setSpaceDown(down);
        return;
      }
      if (!down || isTypingTarget(e.target)) return;
      const mod = e.metaKey || e.ctrlKey;
      if (e.key === "Escape") {
        if (polyPts) setPolyPts(null);
        else setMask(null);
      } else if (e.key === "Enter" && polyPts) {
        e.preventDefault();
        closePolygon();
      } else if (e.key === "Backspace" && polyPts) {
        e.preventDefault();
        const pts = polyPts.points.slice(0, -1);
        setPolyPts(pts.length ? { ...polyPts, points: pts } : null);
      } else if (mod && !e.shiftKey && e.key.toLowerCase() === "a") {
        e.preventDefault();
        setMask(selectAll(W, H));
      } else if (mod && e.shiftKey && e.key.toLowerCase() === "i") {
        e.preventDefault();
        setMask(mask ? invertMask(mask) : selectAll(W, H));
      } else if (mod && !e.shiftKey && e.key.toLowerCase() === "d") {
        e.preventDefault();
        setMask(null);
      }
    };
  });
  useEffect(() => {
    const kd = (e: KeyboardEvent) => keyRef.current(e, true);
    const ku = (e: KeyboardEvent) => keyRef.current(e, false);
    const blur = () => {
      spaceRef.current = false;
      setSpaceDown(false);
    };
    window.addEventListener("keydown", kd);
    window.addEventListener("keyup", ku);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keydown", kd);
      window.removeEventListener("keyup", ku);
      window.removeEventListener("blur", blur);
    };
  }, []);

  // ————— actions —————
  const disabled = busy || working;

  const commit = (fn: () => RawImage, label: string) => {
    if (disabled) return;
    try {
      setError(null);
      onCommit(fn(), label);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const runFilter = async (f: MaskFilter) => {
    setMenuOpen(false);
    if (!mask || disabled) return;
    const src = raw;
    const m = mask;
    setWorking(true);
    setError(null);
    try {
      const processed = await f.run(src);
      onCommit(applyMasked(src, processed, m), `${f.label} (selection)`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setWorking(false);
    }
  };

  /** Content-aware fill: rebuild the selection from its surroundings (in the worker). */
  const runInpaint = async () => {
    if (!mask || disabled) return;
    const src = raw;
    setWorking(true);
    setError(null);
    try {
      const m = fillExpand ? growMask(mask, W, H, 2) : mask;
      const next = await engineInpaint(src, m, fillMethod);
      onCommit(next, `Content-aware fill (${fillMethod})`);
      setSel(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setWorking(false);
    }
  };

  const fillRgba = () => [...hexToRgb(fillColor), 255];

  // ————— readouts —————
  const hoverPx =
    hover && hover.x < W && hover.y < H
      ? (() => {
          const o = (hover.y * W + hover.x) * 4;
          return {
            ...hover,
            rgba: [raw.data[o], raw.data[o + 1], raw.data[o + 2], raw.data[o + 3]],
            m: mask ? mask[hover.y * W + hover.x] : 0,
          };
        })()
      : null;

  const zoomPct = view ? Math.round(view.scale * 100) : 100;
  const cursor =
    panning || spaceDown || tool === "hand"
      ? panning
        ? "cursor-grabbing"
        : "cursor-grab"
      : tool === "brush"
        ? "cursor-none"
        : "cursor-crosshair";

  const toolHint: Record<SelectTool, string> = {
    wand: "Click a region to select similar neighbouring colours (untick Contiguous for every match).",
    color: "Click a pixel to select every pixel of that colour, anywhere in the image.",
    brush: "Paint to add to the selection; hold Alt (or Subtract mode) to remove.",
    lasso: "Drag a freehand outline; release to close it.",
    polygon:
      "Click points; click the first point, double-click or press Enter to close. Backspace removes a point.",
    rect: "Drag a rectangle. Click without dragging to deselect.",
    hand: "Drag to pan. Scroll / pinch to zoom.",
  };

  return (
    <div>
      {/* Toolbar: tools, combine mode, tool options */}
      <div className="flex flex-wrap items-center gap-1.5 mb-2">
        {TOOLS.map((t) => (
          <button
            key={t.id}
            title={t.label}
            onClick={() => {
              setTool(t.id);
              if (t.id !== "polygon") setPolyPts(null);
            }}
            className={`btn-soft w-8 h-8 p-0 ${tool === t.id ? "on" : ""}`}
          >
            <svg
              width="14"
              height="14"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              viewBox="0 0 24 24"
            >
              <path strokeLinecap="round" strokeLinejoin="round" d={t.icon} />
            </svg>
          </button>
        ))}
        <span className="w-px h-5 bg-border mx-1" />
        {MODES.map((m) => (
          <button
            key={m.id}
            title={m.hint}
            onClick={() => setMode(m.id)}
            className={`chip ${mode === m.id ? "on" : ""}`}
          >
            {m.label}
          </button>
        ))}
        <span className="w-px h-5 bg-border mx-1" />
        {(tool === "wand" || tool === "color") && (
          <label className="text-[11px] text-muted flex items-center gap-1.5" title="Tolerance">
            tol
            <input
              type="range"
              min={0}
              max={100}
              value={tolerance}
              onChange={(e) => setTolerance(parseInt(e.target.value))}
              className="w-24"
            />
            <span className="w-6 font-mono">{tolerance}</span>
          </label>
        )}
        {tool === "wand" && (
          <label className="text-[11px] text-muted flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={contiguous}
              onChange={(e) => setContiguous(e.target.checked)}
            />
            Contiguous
          </label>
        )}
        {tool === "brush" && (
          <label
            className="text-[11px] text-muted flex items-center gap-1.5"
            title="Radius (image px)"
          >
            r
            <input
              type="range"
              min={1}
              max={200}
              value={brushRadius}
              onChange={(e) => setBrushRadius(parseInt(e.target.value))}
              className="w-24"
            />
            <span className="w-7 font-mono">{brushRadius}</span>
          </label>
        )}
        {tool === "polygon" && polyPts && (
          <>
            <button onClick={closePolygon} className="btn-ghost">
              Close ({polyPts.points.length})
            </button>
            <button onClick={() => setPolyPts(null)} className="btn-ghost">
              Cancel
            </button>
          </>
        )}
      </div>

      {/* Mask ops + zoom */}
      <div className="flex flex-wrap items-center gap-1.5 mb-2">
        <button
          className="btn-ghost"
          title="Select all (⌘A)"
          onClick={() => setMask(selectAll(W, H))}
        >
          All
        </button>
        <button
          className="btn-ghost"
          title="Deselect (Esc)"
          disabled={!mask}
          onClick={() => setMask(null)}
        >
          None
        </button>
        <button
          className="btn-ghost"
          title="Invert selection (⌘⇧I)"
          onClick={() => setMask(mask ? invertMask(mask) : selectAll(W, H))}
        >
          Invert
        </button>
        <span className="w-px h-5 bg-border mx-1" />
        <label className="text-[11px] text-muted flex items-center gap-1.5">
          <input
            type="number"
            min={1}
            max={500}
            value={opPx}
            onChange={(e) => setOpPx(Math.max(1, Math.min(500, parseInt(e.target.value) || 1)))}
            className="input w-14 py-1! px-2! text-xs!"
          />
          px
        </label>
        <button
          className="btn-ghost"
          disabled={!mask}
          title={`Grow the selection by ${opPx} px`}
          onClick={() => mask && setMask(growMask(mask, W, H, opPx))}
        >
          Grow
        </button>
        <button
          className="btn-ghost"
          disabled={!mask}
          title={`Shrink the selection by ${opPx} px`}
          onClick={() => mask && setMask(shrinkMask(mask, W, H, opPx))}
        >
          Shrink
        </button>
        <button
          className="btn-ghost"
          disabled={!mask}
          title={`Soften the selection edge by ${opPx} px`}
          onClick={() => mask && setMask(featherMask(mask, W, H, opPx))}
        >
          Feather
        </button>
        <span className="w-px h-5 bg-border mx-1" />
        <button className="btn-ghost" title="Zoom out" onClick={() => zoomCenter(1 / Math.SQRT2)}>
          −
        </button>
        <span className="text-[11px] font-mono text-muted w-12 text-center">{zoomPct}%</span>
        <button className="btn-ghost" title="Zoom in" onClick={() => zoomCenter(Math.SQRT2)}>
          +
        </button>
        <button className="btn-ghost" title="Fit to view" onClick={() => setViewState(null)}>
          Fit
        </button>
        <button className="btn-ghost" title="Actual pixels" onClick={() => zoomTo(1)}>
          1:1
        </button>
        <button className="btn-ghost" title="Pixel view (16×)" onClick={() => zoomTo(16)}>
          16×
        </button>
        <span className="w-px h-5 bg-border mx-1" />
        <button
          onClick={onUndo}
          disabled={!canUndo || disabled}
          className="btn-ghost"
          title="Undo last edit (⌘Z)"
        >
          Undo
        </button>
      </div>

      {/* Viewport */}
      <div
        ref={wrapRef}
        className={`checker relative h-[56vh] min-h-64 rounded-2xl border border-border-soft overflow-hidden select-none ${cursor}`}
        style={{ touchAction: "none" }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onPointerLeave={onPointerLeave}
        onDoubleClick={() => tool === "polygon" && closePolygon()}
        onContextMenu={(e) => e.preventDefault()}
      >
        <canvas
          ref={imageCanvasRef}
          className="pixelated absolute inset-0 w-full h-full pointer-events-none"
        />
        <canvas ref={overlayRef} className="absolute inset-0 w-full h-full pointer-events-none" />
        {(busy || working) && (
          <div className="absolute inset-0 bg-background/60 flex items-center justify-center">
            <span className="inline-block w-7 h-7 border-2 border-accent border-t-transparent rounded-full animate-spin" />
          </div>
        )}
      </div>

      {/* Readout */}
      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-[10px] font-mono text-muted">
        <span>
          {hoverPx ? (
            <>
              x {hoverPx.x}, y {hoverPx.y} · R {hoverPx.rgba[0]} G {hoverPx.rgba[1]} B{" "}
              {hoverPx.rgba[2]} A {hoverPx.rgba[3]}
              {mask ? ` · sel ${Math.round((hoverPx.m / 255) * 100)}%` : ""}
            </>
          ) : (
            `${W} × ${H} px`
          )}
        </span>
        <span>
          {stats && stats.bounds
            ? `${stats.count.toLocaleString()} px selected · ${stats.bounds.w}×${stats.bounds.h} at ${stats.bounds.x},${stats.bounds.y}`
            : "No selection"}
        </span>
      </div>

      {/* Actions */}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          className="btn-primary"
          disabled={!mask || disabled}
          title="Keep the selection, make everything else transparent"
          onClick={() => mask && commit(() => cutOut(raw, mask), "Cut out selection")}
        >
          Cut out (transparent bg)
        </button>
        <button
          className="btn-ghost danger"
          disabled={!mask || disabled}
          title="Make the selected pixels transparent"
          onClick={() => mask && commit(() => deleteSelection(raw, mask), "Delete selection")}
        >
          Delete selection
        </button>
        <span className="inline-flex items-center gap-1.5">
          <input
            type="color"
            value={fillColor}
            onChange={(e) => setFillColor(e.target.value)}
            title="Fill colour"
          />
          <button
            className="btn-ghost"
            disabled={!mask || disabled}
            onClick={() =>
              mask && commit(() => fillSelection(raw, mask, fillRgba()), "Fill selection")
            }
          >
            Fill
          </button>
        </span>
        <span className="inline-flex items-center gap-1.5">
          <button
            className="btn-ghost"
            disabled={!mask || disabled}
            title="Remove the selected pixels and rebuild them from the background around the selection (content-aware fill)"
            onClick={runInpaint}
          >
            Fill from surroundings
          </button>
          {INPAINT_METHODS.map((im) => (
            <button
              key={im.id}
              title={im.hint}
              onClick={() => setFillMethod(im.id)}
              className={`chip ${fillMethod === im.id ? "on" : ""}`}
            >
              {im.label}
            </button>
          ))}
          <label
            className="text-[11px] text-muted flex items-center gap-1"
            title="Grow the selection by 2 px before filling so the object's edge pixels are replaced too"
          >
            <input
              type="checkbox"
              checked={fillExpand}
              onChange={(e) => setFillExpand(e.target.checked)}
            />
            Expand selection 2 px
          </label>
        </span>
        <button
          className="btn-ghost"
          disabled={!mask || disabled}
          title="Crop the image to the selection's bounding box"
          onClick={() => mask && commit(() => trimToBounds(raw, mask), "Crop to selection")}
        >
          Crop to selection
        </button>
        <button
          className="btn-ghost"
          disabled={disabled}
          title="Crop away fully transparent borders"
          onClick={() => commit(() => trimTransparent(raw), "Trim transparent edges")}
        >
          Trim transparent edges
        </button>
        {filters && filters.length > 0 && (
          <span className="relative">
            <button
              className={`btn-ghost ${menuOpen ? "on" : ""}`}
              disabled={!mask || disabled}
              onClick={() => setMenuOpen((o) => !o)}
            >
              Apply to selection ▸
            </button>
            {menuOpen && mask && (
              <div className="absolute z-20 left-0 bottom-full mb-1.5 min-w-44 p-1 rounded-xl border border-border-soft bg-raised shadow-lg flex flex-col">
                {filters.map((f) => (
                  <button
                    key={f.id}
                    className="text-left text-xs px-3 py-1.5 rounded-lg hover:bg-card-hover hover:text-accent"
                    onClick={() => runFilter(f)}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            )}
          </span>
        )}
      </div>

      {error && <p className="mt-2 text-xs text-danger">{error}</p>}
      {mask && (
        <p className="mt-1.5 text-[10px] text-muted">
          Fill from surroundings works best when the selection is slightly larger than the object
          (Grow 2–4 px) so no edge fringe is copied back in.
        </p>
      )}
      <p className="mt-1.5 text-[10px] text-muted">
        {toolHint[tool]} Shift adds, Alt subtracts. Scroll/pinch to zoom, Space-drag or middle-drag
        to pan; from {GRID_SCALE * 100}% a pixel grid appears.
      </p>
    </div>
  );
}
