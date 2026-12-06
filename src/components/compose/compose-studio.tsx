"use client";

import { IMAGE_ACCEPT, isImageFile } from "@/lib/heic";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  BLEND_GROUPS,
  BLEND_MODES,
  canvasFromImage,
  createLayer,
  flatten,
  hitTest,
  layerBounds,
  newLayerId,
  renderDoc,
  type BlendMode,
  type Doc,
  type Layer,
  type Pt,
} from "@/lib/compose";
import {
  dimsLabel,
  encodeImage,
  formatFileSize,
  loadImage,
  SUPPORTED_FORMATS,
} from "@/lib/image-utils";

interface ComposeStudioProps {
  onSendToEditor?: (file: File) => void;
  /** False while another app mode is showing — keyboard shortcuts are ignored. */
  active?: boolean;
}

const MAX_DOC_PX = 8192;
/** Longest side of the on-screen preview canvas, in canvas pixels. */
const MAX_PREVIEW_PX = 1600;
const MAX_HISTORY = 100;

const PRESETS: { label: string; w: number; h: number }[] = [
  { label: "1080²", w: 1080, h: 1080 },
  { label: "1920×1080", w: 1920, h: 1080 },
  { label: "1080×1920", w: 1080, h: 1920 },
  { label: "A4 @150dpi", w: 1240, h: 1754 },
];

const EMPTY_DOC: Doc = { width: 1080, height: 1080, background: null, layers: [] };

interface History {
  past: Doc[];
  present: Doc;
  future: Doc[];
}

type DragMode = "move" | "scale" | "rotate";

interface Drag {
  mode: DragMode;
  id: string;
  key: string;
  start: Pt;
  layer: Layer;
  startDist: number;
  startAngle: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const round1 = (v: number) => Math.round(v * 10) / 10;

function normalizeDeg(d: number): number {
  let r = ((d % 360) + 360) % 360;
  if (r > 180) r -= 360;
  return r;
}

/** Number input that lets you type freely and only commits valid numbers. */
function NumField({
  value,
  onChange,
  min,
  max,
  step = 1,
  suffix,
}: {
  value: number;
  onChange: (n: number) => void;
  min?: number;
  max?: number;
  step?: number;
  suffix?: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <div className="relative">
      <input
        type="number"
        className="input"
        min={min}
        max={max}
        step={step}
        value={draft ?? String(round1(value))}
        onChange={(e) => {
          setDraft(e.target.value);
          const n = parseFloat(e.target.value);
          if (Number.isFinite(n)) onChange(n);
        }}
        onBlur={() => setDraft(null)}
      />
      {suffix && (
        <span className="pointer-events-none absolute right-8 top-1/2 -translate-y-1/2 text-[11px] text-muted">
          {suffix}
        </span>
      )}
    </div>
  );
}

function LayerThumb({ layer }: { layer: Layer }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const bitmap = layer.bitmap;
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const ctx = c.getContext("2d")!;
    ctx.clearRect(0, 0, c.width, c.height);
    const k = Math.min(c.width / bitmap.width, c.height / bitmap.height);
    const w = bitmap.width * k;
    const h = bitmap.height * k;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, (c.width - w) / 2, (c.height - h) / 2, w, h);
  }, [bitmap]);
  return (
    <canvas
      ref={ref}
      width={80}
      height={80}
      className="checker w-10 h-10 rounded-md border border-border-soft shrink-0"
    />
  );
}

function EyeIcon({ open }: { open: boolean }) {
  return (
    <svg
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      viewBox="0 0 24 24"
    >
      {open ? (
        <>
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"
          />
          <circle cx="12" cy="12" r="3" />
        </>
      ) : (
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          d="M17.9 17.9A10.9 10.9 0 0112 19C5 19 1 12 1 12a18.5 18.5 0 015.1-5.9M9.9 5.2A10.4 10.4 0 0112 5c7 0 11 7 11 7a18.5 18.5 0 01-2.2 3.2M1 1l22 22"
        />
      )}
    </svg>
  );
}

export function ComposeStudio({ onSendToEditor, active = true }: ComposeStudioProps) {
  const [hist, setHist] = useState<History>({ past: [], present: EMPTY_DOC, future: [] });
  const doc = hist.present;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = doc.layers.find((l) => l.id === selectedId) ?? null;

  const [editingId, setEditingId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [fileDragging, setFileDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [dispW, setDispW] = useState(0);

  const [format, setFormat] = useState("png");
  const [quality, setQuality] = useState(92);
  const [fileName, setFileName] = useState("composition");
  const [exporting, setExporting] = useState<"download" | "editor" | null>(null);
  const [lastSize, setLastSize] = useState<number | null>(null);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragRef = useRef<Drag | null>(null);
  const dragSeq = useRef(0);
  const layerDragId = useRef<string | null>(null);
  const lastKey = useRef<string | null>(null);
  const lastTime = useRef(0);

  /**
   * Commit a doc change to history. Calls that share a `key` (a drag, typing
   * in a field, holding an arrow key) collapse into a single undo step.
   */
  const apply = useCallback((fn: (d: Doc) => Doc, key?: string) => {
    const now = performance.now();
    const coalesce =
      !!key && key === lastKey.current && (key.startsWith("drag") || now - lastTime.current < 700);
    lastKey.current = key ?? null;
    lastTime.current = now;
    setHist((h) => {
      const next = fn(h.present);
      if (next === h.present) return h;
      if (coalesce && h.past.length > 0) return { ...h, present: next, future: [] };
      return { past: [...h.past.slice(-(MAX_HISTORY - 1)), h.present], present: next, future: [] };
    });
  }, []);

  const undo = useCallback(() => {
    lastKey.current = null;
    setHist((h) =>
      h.past.length === 0
        ? h
        : {
            past: h.past.slice(0, -1),
            present: h.past[h.past.length - 1],
            future: [h.present, ...h.future],
          }
    );
  }, []);

  const redo = useCallback(() => {
    lastKey.current = null;
    setHist((h) =>
      h.future.length === 0
        ? h
        : { past: [...h.past, h.present], present: h.future[0], future: h.future.slice(1) }
    );
  }, []);

  const patchLayer = useCallback(
    (id: string, patch: Partial<Layer>, key?: string) =>
      apply(
        (d) => ({ ...d, layers: d.layers.map((l) => (l.id === id ? { ...l, ...patch } : l)) }),
        key
      ),
    [apply]
  );

  const deleteLayer = useCallback(
    (id: string) => apply((d) => ({ ...d, layers: d.layers.filter((l) => l.id !== id) })),
    [apply]
  );

  const duplicateLayer = (id: string) => {
    const copy_id = newLayerId();
    apply((d) => {
      const i = d.layers.findIndex((l) => l.id === id);
      if (i < 0) return d;
      const src = d.layers[i];
      const copy: Layer = {
        ...src,
        id: copy_id,
        name: `${src.name} copy`,
        x: src.x + 20,
        y: src.y + 20,
      };
      const layers = [...d.layers];
      layers.splice(i + 1, 0, copy);
      return { ...d, layers };
    });
    setSelectedId(copy_id);
  };

  /** Move a layer to an absolute index in the bottom-to-top array. */
  const moveLayerTo = (id: string, to: number) =>
    apply((d) => {
      const from = d.layers.findIndex((l) => l.id === id);
      const dest = clamp(to, 0, d.layers.length - 1);
      if (from < 0 || from === dest) return d;
      const layers = [...d.layers];
      const [item] = layers.splice(from, 1);
      layers.splice(dest, 0, item);
      return { ...d, layers };
    });

  const setCanvasSize = (w: number, h: number) =>
    apply(
      (d) => ({
        ...d,
        width: clamp(Math.round(w), 1, MAX_DOC_PX),
        height: clamp(Math.round(h), 1, MAX_DOC_PX),
      }),
      "canvas-size"
    );

  const fitCanvasToLayers = () =>
    apply((d) => {
      if (d.layers.length === 0) return d;
      const boxes = d.layers.map((l) => layerBounds(l).aabb);
      const minX = Math.min(...boxes.map((b) => b.x));
      const minY = Math.min(...boxes.map((b) => b.y));
      const maxX = Math.max(...boxes.map((b) => b.x + b.w));
      const maxY = Math.max(...boxes.map((b) => b.y + b.h));
      return {
        ...d,
        width: clamp(Math.ceil(maxX - minX), 1, MAX_DOC_PX),
        height: clamp(Math.ceil(maxY - minY), 1, MAX_DOC_PX),
        layers: d.layers.map((l) => ({ ...l, x: l.x - minX, y: l.y - minY })),
      };
    });

  /** Decode files and add them as new top layers. */
  const addFiles = async (files: File[]) => {
    const images = files.filter(isImageFile);
    if (images.length === 0) {
      setError("No image files found.");
      return;
    }
    setError(null);
    setLoading(true);
    try {
      const loaded: { bitmap: HTMLCanvasElement; name: string }[] = [];
      for (const file of images) {
        try {
          const { img } = await loadImage(file);
          loaded.push({ bitmap: canvasFromImage(img), name: file.name.replace(/\.[^.]+$/, "") });
        } catch {
          setError(`Could not load ${file.name}.`);
        }
      }
      if (loaded.length === 0) return;
      const created: Layer[] = [];
      apply((d) => {
        // An empty document adopts the first image's size.
        const first = loaded[0].bitmap;
        const empty = d.layers.length === 0;
        const w = empty ? clamp(first.width, 1, MAX_DOC_PX) : d.width;
        const h = empty ? clamp(first.height, 1, MAX_DOC_PX) : d.height;
        created.length = 0;
        for (const item of loaded) created.push(createLayer(item.bitmap, item.name, w, h));
        return { ...d, width: w, height: h, layers: [...d.layers, ...created] };
      });
      setSelectedId(created[created.length - 1]?.id ?? null);
    } finally {
      setLoading(false);
    }
  };

  // Redraw the stage whenever the document changes.
  const previewScale = Math.min(1, MAX_PREVIEW_PX / Math.max(doc.width, doc.height));
  useEffect(() => {
    const c = canvasRef.current;
    if (c) renderDoc(doc, c, previewScale);
  }, [doc, previewScale]);

  // Track the displayed width so selection handles keep a constant on-screen size.
  useEffect(() => {
    const c = canvasRef.current;
    if (!c) return;
    const ro = new ResizeObserver(() => setDispW(c.getBoundingClientRect().width));
    ro.observe(c);
    return () => ro.disconnect();
  }, []);

  // Keyboard: undo/redo, nudge, delete.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT"))
        return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
        return;
      }
      if (mod && e.key.toLowerCase() === "y") {
        e.preventDefault();
        redo();
        return;
      }
      if (!selected || mod) return;
      if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        deleteLayer(selected.id);
        return;
      }
      const step = e.shiftKey ? 10 : 1;
      const delta: Record<string, [number, number]> = {
        ArrowLeft: [-step, 0],
        ArrowRight: [step, 0],
        ArrowUp: [0, -step],
        ArrowDown: [0, step],
      };
      const d = delta[e.key];
      if (d) {
        e.preventDefault();
        patchLayer(
          selected.id,
          { x: selected.x + d[0], y: selected.y + d[1] },
          `nudge:${selected.id}`
        );
      }
    };
    if (!active) return;
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, selected, undo, redo, deleteLayer, patchLayer]);

  /** Map a pointer event to document pixel coordinates. */
  const toDocPt = (e: React.PointerEvent): Pt => {
    const rect = canvasRef.current!.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) * doc.width) / rect.width,
      y: ((e.clientY - rect.top) * doc.height) / rect.height,
    };
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    const pt = toDocPt(e);
    const handle = (e.target as Element).getAttribute?.("data-handle");
    let layer: Layer | null = null;
    let mode: DragMode = "move";

    if (handle && selected) {
      layer = selected;
      mode = handle === "rotate" ? "rotate" : "scale";
    } else {
      layer = hitTest(doc, pt.x, pt.y);
      setSelectedId(layer?.id ?? null);
    }
    if (!layer) return;

    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // synthetic pointers can't be captured; window-level moves still reach us
    }
    dragSeq.current += 1;
    dragRef.current = {
      mode,
      id: layer.id,
      key: `drag:${dragSeq.current}`,
      start: pt,
      layer,
      startDist: Math.hypot(pt.x - layer.x, pt.y - layer.y),
      startAngle: Math.atan2(pt.y - layer.y, pt.x - layer.x),
    };
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const pt = toDocPt(e);
    const l = drag.layer;
    if (drag.mode === "move") {
      patchLayer(drag.id, { x: l.x + pt.x - drag.start.x, y: l.y + pt.y - drag.start.y }, drag.key);
    } else if (drag.mode === "scale") {
      const dist = Math.hypot(pt.x - l.x, pt.y - l.y);
      const s = drag.startDist > 1e-6 ? (l.scale * dist) / drag.startDist : l.scale;
      patchLayer(drag.id, { scale: clamp(s, 0.01, 50) }, drag.key);
    } else {
      const ang = Math.atan2(pt.y - l.y, pt.x - l.x);
      let rot = l.rotation + ((ang - drag.startAngle) * 180) / Math.PI;
      if (e.shiftKey) rot = Math.round(rot / 15) * 15;
      patchLayer(drag.id, { rotation: normalizeDeg(rot) }, drag.key);
    }
  };

  const endDrag = () => {
    dragRef.current = null;
  };

  const onDropFiles = (e: React.DragEvent) => {
    e.preventDefault();
    setFileDragging(false);
    void addFiles(Array.from(e.dataTransfer.files));
  };
  const onDragOverFiles = (e: React.DragEvent) => {
    if (Array.from(e.dataTransfer.types).includes("Files")) {
      e.preventDefault();
      setFileDragging(true);
    }
  };

  const exportBackground = doc.background ?? "#ffffff";

  const makeBlob = async (fmt: string) => {
    const raw = flatten(doc);
    return encodeImage(raw, { format: fmt, quality, background: exportBackground });
  };

  const handleDownload = async () => {
    setExporting("download");
    try {
      const { blob, ext } = await makeBlob(format);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${fileName || "composition"}.${ext}`;
      a.click();
      URL.revokeObjectURL(url);
      setLastSize(blob.size);
    } catch {
      setError("Failed to export the composition (canvas may be too large).");
    } finally {
      setExporting(null);
    }
  };

  const handleOpenInEditor = async () => {
    if (!onSendToEditor) return;
    setExporting("editor");
    try {
      const { blob } = await makeBlob("png");
      onSendToEditor(new File([blob], `${fileName || "composition"}.png`, { type: "image/png" }));
    } catch {
      setError("Failed to flatten the composition (canvas may be too large).");
    } finally {
      setExporting(null);
    }
  };

  // ---- Selection overlay geometry (document units) ----
  const k = dispW > 0 ? doc.width / dispW : 1; // document px per CSS px
  let overlay: React.ReactNode = null;
  if (selected && selected.visible) {
    const { corners } = layerBounds(selected);
    const a = (selected.rotation * Math.PI) / 180;
    const up = { x: Math.sin(a), y: -Math.cos(a) };
    const half = (selected.height * selected.scale) / 2;
    const top = { x: selected.x + up.x * half, y: selected.y + up.y * half };
    const rotPt = { x: top.x + up.x * 28 * k, y: top.y + up.y * 28 * k };
    const hs = 10 * k;
    const strokeStyle = { stroke: "var(--accent)" };
    overlay = (
      <svg
        className="absolute inset-0 w-full h-full overflow-visible pointer-events-none"
        viewBox={`0 0 ${doc.width} ${doc.height}`}
        preserveAspectRatio="none"
      >
        <polygon
          points={corners.map((c) => `${c.x},${c.y}`).join(" ")}
          fill="none"
          strokeWidth={1.5}
          vectorEffect="non-scaling-stroke"
          style={strokeStyle}
        />
        <line
          x1={top.x}
          y1={top.y}
          x2={rotPt.x}
          y2={rotPt.y}
          strokeWidth={1}
          vectorEffect="non-scaling-stroke"
          style={strokeStyle}
        />
        {corners.map((c, i) => (
          <rect
            key={i}
            data-handle="scale"
            x={c.x - hs / 2}
            y={c.y - hs / 2}
            width={hs}
            height={hs}
            fill="#fff"
            strokeWidth={1.5}
            vectorEffect="non-scaling-stroke"
            className="pointer-events-auto"
            style={{ ...strokeStyle, cursor: "nwse-resize" }}
          />
        ))}
        <circle
          data-handle="rotate"
          cx={rotPt.x}
          cy={rotPt.y}
          r={hs * 0.6}
          fill="#fff"
          strokeWidth={1.5}
          vectorEffect="non-scaling-stroke"
          className="pointer-events-auto"
          style={{ ...strokeStyle, cursor: "grab" }}
        />
      </svg>
    );
  }

  const lossy = format === "jpeg" || format === "webp";
  const reversed = [...doc.layers].reverse();
  const empty = doc.layers.length === 0;

  return (
    <div className="grid lg:grid-cols-[minmax(0,1fr)_360px] gap-6">
      <input
        ref={fileInputRef}
        type="file"
        accept={IMAGE_ACCEPT}
        multiple
        className="hidden"
        onChange={(e) => {
          void addFiles(Array.from(e.target.files ?? []));
          e.target.value = "";
        }}
      />

      {/* ---------- Stage ---------- */}
      <div className="panel p-4 min-w-0">
        <div className="flex flex-wrap items-center gap-2 mb-3">
          <button className="btn-primary" onClick={() => fileInputRef.current?.click()}>
            Add image
          </button>
          <button
            className="btn-ghost"
            onClick={undo}
            disabled={hist.past.length === 0}
            title="Undo (⌘Z)"
          >
            Undo
          </button>
          <button
            className="btn-ghost"
            onClick={redo}
            disabled={hist.future.length === 0}
            title="Redo (⌘⇧Z)"
          >
            Redo
          </button>
          {loading && (
            <span className="inline-block w-4 h-4 border-2 border-accent border-t-transparent rounded-full animate-spin" />
          )}
          <span className="ml-auto text-[11px] text-muted font-mono">
            {dimsLabel(doc.width, doc.height)}
          </span>
        </div>

        <div className="flex flex-wrap items-end gap-3 mb-3">
          <div className="w-24">
            <label className="block text-xs text-muted mb-1">Width</label>
            <NumField
              value={doc.width}
              min={1}
              max={MAX_DOC_PX}
              onChange={(n) => setCanvasSize(n, doc.height)}
            />
          </div>
          <div className="w-24">
            <label className="block text-xs text-muted mb-1">Height</label>
            <NumField
              value={doc.height}
              min={1}
              max={MAX_DOC_PX}
              onChange={(n) => setCanvasSize(doc.width, n)}
            />
          </div>
          <div className="flex flex-wrap gap-1.5">
            {PRESETS.map((p) => (
              <button key={p.label} className="btn-soft" onClick={() => setCanvasSize(p.w, p.h)}>
                {p.label}
              </button>
            ))}
            <button className="btn-soft" onClick={fitCanvasToLayers} disabled={empty}>
              Fit all layers
            </button>
          </div>
          <div className="flex items-center gap-2">
            <label className="text-xs text-muted">Background</label>
            <button
              className={`tab-btn ${doc.background === null ? "on" : ""}`}
              onClick={() => apply((d) => ({ ...d, background: null }))}
            >
              Transparent
            </button>
            <button
              className={`tab-btn ${doc.background !== null ? "on" : ""}`}
              onClick={() => apply((d) => ({ ...d, background: d.background ?? "#ffffff" }))}
            >
              Colour
            </button>
            {doc.background !== null && (
              <input
                type="color"
                value={doc.background}
                onChange={(e) => apply((d) => ({ ...d, background: e.target.value }), "bg")}
              />
            )}
          </div>
        </div>

        {error && (
          <p className="mb-3 text-xs text-danger" role="alert">
            {error}
          </p>
        )}

        <div
          className={`checker rounded-2xl border overflow-hidden flex justify-center p-4 ${
            fileDragging ? "border-accent" : "border-border-soft"
          }`}
          onDragOver={onDragOverFiles}
          onDragLeave={() => setFileDragging(false)}
          onDrop={onDropFiles}
        >
          {/* The canvas stays mounted even when empty so its ref stays valid. */}
          <div
            ref={wrapRef}
            className={`relative inline-block select-none ${empty ? "hidden" : ""}`}
            style={{ touchAction: "none" }}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
          >
            <canvas ref={canvasRef} className="block max-w-full max-h-[62vh] w-auto h-auto" />
            {overlay}
          </div>
          {empty && (
            <button
              onClick={() => fileInputRef.current?.click()}
              className="w-full min-h-72 flex flex-col items-center justify-center gap-2 text-muted text-sm bg-card/70 rounded-xl"
            >
              <span className="text-foreground font-medium">Drop images here</span>
              <span>or click to choose one or more files. Each becomes a layer.</span>
            </button>
          )}
        </div>
        <p className="mt-1.5 text-[10px] text-muted">
          Click to select, drag to move, corner handles scale, the round handle rotates (Shift snaps
          to 15°). Arrow keys nudge (Shift = 10 px), Delete removes. Drop files anywhere on the
          stage to add layers.
        </p>
      </div>

      {/* ---------- Sidebar ---------- */}
      <div className="panel p-4 min-w-0 space-y-5 self-start">
        {/* Layers */}
        <section>
          <h3 className="text-xs font-semibold uppercase tracking-wide text-muted mb-2">Layers</h3>
          {empty ? (
            <p className="text-xs text-muted">No layers yet. Add an image to start.</p>
          ) : (
            <ul className="space-y-1.5 max-h-72 overflow-y-auto pr-1">
              {reversed.map((l) => {
                const index = doc.layers.indexOf(l);
                const isSel = l.id === selectedId;
                return (
                  <li
                    key={l.id}
                    draggable={editingId !== l.id}
                    onDragStart={(e) => {
                      layerDragId.current = l.id;
                      e.dataTransfer.effectAllowed = "move";
                      e.dataTransfer.setData("application/x-layer", l.id);
                    }}
                    onDragOver={(e) => {
                      if (layerDragId.current) {
                        e.preventDefault();
                        setDragOverId(l.id);
                      }
                    }}
                    onDragLeave={() => setDragOverId((cur) => (cur === l.id ? null : cur))}
                    onDrop={(e) => {
                      if (!layerDragId.current) return;
                      e.preventDefault();
                      moveLayerTo(layerDragId.current, index);
                      layerDragId.current = null;
                      setDragOverId(null);
                    }}
                    onDragEnd={() => {
                      layerDragId.current = null;
                      setDragOverId(null);
                    }}
                    onClick={() => setSelectedId(l.id)}
                    className={`flex items-center gap-2 p-1.5 rounded-xl border cursor-pointer ${
                      isSel ? "border-accent bg-raised" : "border-border-soft bg-raised/40"
                    } ${dragOverId === l.id ? "ring-2 ring-accent" : ""} ${l.visible ? "" : "opacity-60"}`}
                  >
                    <LayerThumb layer={l} />
                    <div className="min-w-0 flex-1">
                      {editingId === l.id ? (
                        <input
                          autoFocus
                          className="input py-1"
                          defaultValue={l.name}
                          onClick={(e) => e.stopPropagation()}
                          onBlur={(e) => {
                            const name = e.target.value.trim();
                            if (name && name !== l.name) patchLayer(l.id, { name });
                            setEditingId(null);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") e.currentTarget.blur();
                            if (e.key === "Escape") setEditingId(null);
                          }}
                        />
                      ) : (
                        <div
                          className="text-sm truncate"
                          title="Double-click to rename"
                          onDoubleClick={() => setEditingId(l.id)}
                        >
                          {l.name}
                        </div>
                      )}
                      <div className="text-[10px] text-muted font-mono">
                        {l.width}×{l.height}
                      </div>
                    </div>
                    <div
                      className="flex items-center gap-0.5 shrink-0"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        className="btn-ghost px-1.5 py-1"
                        title={l.visible ? "Hide" : "Show"}
                        onClick={() => patchLayer(l.id, { visible: !l.visible })}
                      >
                        <EyeIcon open={l.visible} />
                      </button>
                      <button
                        className="btn-ghost px-1.5 py-1"
                        title="Move up"
                        disabled={index === doc.layers.length - 1}
                        onClick={() => moveLayerTo(l.id, index + 1)}
                      >
                        ▲
                      </button>
                      <button
                        className="btn-ghost px-1.5 py-1"
                        title="Move down"
                        disabled={index === 0}
                        onClick={() => moveLayerTo(l.id, index - 1)}
                      >
                        ▼
                      </button>
                      <button
                        className="btn-ghost px-1.5 py-1"
                        title="Duplicate"
                        onClick={() => duplicateLayer(l.id)}
                      >
                        ⧉
                      </button>
                      <button
                        className="btn-ghost danger px-1.5 py-1"
                        title="Delete"
                        onClick={() => deleteLayer(l.id)}
                      >
                        ✕
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {/* Properties */}
        <section className="border-t border-border-soft pt-4">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-muted mb-2">
            Selected layer
          </h3>
          {!selected ? (
            <p className="text-xs text-muted">Select a layer to edit its properties.</p>
          ) : (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-muted mb-1">X (centre)</label>
                  <NumField
                    value={selected.x}
                    onChange={(n) => patchLayer(selected.id, { x: n }, `x:${selected.id}`)}
                  />
                </div>
                <div>
                  <label className="block text-xs text-muted mb-1">Y (centre)</label>
                  <NumField
                    value={selected.y}
                    onChange={(n) => patchLayer(selected.id, { y: n }, `y:${selected.id}`)}
                  />
                </div>
                <div>
                  <label className="block text-xs text-muted mb-1">Scale %</label>
                  <NumField
                    value={selected.scale * 100}
                    min={1}
                    max={5000}
                    onChange={(n) =>
                      patchLayer(
                        selected.id,
                        { scale: clamp(n / 100, 0.01, 50) },
                        `s:${selected.id}`
                      )
                    }
                  />
                </div>
                <div>
                  <label className="block text-xs text-muted mb-1">Rotation °</label>
                  <NumField
                    value={selected.rotation}
                    onChange={(n) =>
                      patchLayer(selected.id, { rotation: normalizeDeg(n) }, `r:${selected.id}`)
                    }
                  />
                </div>
              </div>

              <div>
                <label className="flex justify-between text-xs text-muted mb-1">
                  <span>Opacity</span>
                  <span className="font-mono">{Math.round(selected.opacity * 100)}%</span>
                </label>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={Math.round(selected.opacity * 100)}
                  onChange={(e) =>
                    patchLayer(
                      selected.id,
                      { opacity: parseInt(e.target.value) / 100 },
                      `o:${selected.id}`
                    )
                  }
                  className="w-full"
                />
              </div>

              <div>
                <label className="block text-xs text-muted mb-1">Blend mode</label>
                <select
                  className="input"
                  value={selected.blend}
                  onChange={(e) => patchLayer(selected.id, { blend: e.target.value as BlendMode })}
                >
                  {BLEND_GROUPS.map((g) => (
                    <optgroup key={g} label={g}>
                      {BLEND_MODES.filter((m) => m.group === g).map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.label}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              </div>

              <div className="flex flex-wrap gap-1.5">
                <button
                  className={`btn-soft ${selected.flipX ? "on" : ""}`}
                  onClick={() => patchLayer(selected.id, { flipX: !selected.flipX })}
                >
                  Flip H
                </button>
                <button
                  className={`btn-soft ${selected.flipY ? "on" : ""}`}
                  onClick={() => patchLayer(selected.id, { flipY: !selected.flipY })}
                >
                  Flip V
                </button>
                <button
                  className="btn-soft"
                  onClick={() =>
                    patchLayer(selected.id, {
                      scale: clamp(
                        Math.min(doc.width / selected.width, doc.height / selected.height),
                        0.01,
                        50
                      ),
                      rotation: 0,
                      x: doc.width / 2,
                      y: doc.height / 2,
                    })
                  }
                >
                  Fit to canvas
                </button>
                <button
                  className="btn-soft"
                  onClick={() => patchLayer(selected.id, { x: doc.width / 2, y: doc.height / 2 })}
                >
                  Centre
                </button>
                <button
                  className="btn-soft"
                  onClick={() =>
                    patchLayer(selected.id, {
                      scale: 1,
                      rotation: 0,
                      flipX: false,
                      flipY: false,
                      x: doc.width / 2,
                      y: doc.height / 2,
                    })
                  }
                >
                  Reset transform
                </button>
              </div>
            </div>
          )}
        </section>

        {/* Export */}
        <section className="border-t border-border-soft pt-4">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-muted mb-2">Export</h3>
          <div className="mb-3 p-3 rounded-xl bg-raised/60 border border-border-soft text-xs text-muted font-mono">
            {dimsLabel(doc.width, doc.height)}
            {lastSize !== null && ` · last export ${formatFileSize(lastSize)}`}
          </div>
          <div className="space-y-3">
            <div>
              <label className="block text-xs text-muted mb-1">File name</label>
              <input
                type="text"
                className="input"
                value={fileName}
                onChange={(e) => setFileName(e.target.value)}
                placeholder="composition"
              />
            </div>
            <div>
              <label className="block text-xs text-muted mb-1">Format</label>
              <select className="input" value={format} onChange={(e) => setFormat(e.target.value)}>
                {SUPPORTED_FORMATS.map((f) => (
                  <option key={f} value={f}>
                    {f.toUpperCase()}
                  </option>
                ))}
              </select>
              {(format === "jpeg" || format === "bmp") && (
                <p className="mt-1.5 text-[11px] text-muted leading-snug">
                  Transparency is flattened onto {doc.background ? "the canvas colour" : "white"}.
                </p>
              )}
            </div>
            {lossy && (
              <div>
                <label className="flex justify-between text-xs text-muted mb-1">
                  <span>Quality</span>
                  <span className="font-mono">{quality}</span>
                </label>
                <input
                  type="range"
                  min={1}
                  max={100}
                  value={quality}
                  onChange={(e) => setQuality(parseInt(e.target.value))}
                  className="w-full"
                />
              </div>
            )}
            <button
              className="btn-primary w-full py-2.5 disabled:opacity-40 disabled:cursor-not-allowed"
              disabled={empty || exporting !== null}
              onClick={handleDownload}
            >
              {exporting === "download" ? "Encoding…" : "Download flattened image"}
            </button>
            {onSendToEditor && (
              <button
                className="btn-ghost w-full py-2.5 disabled:opacity-40 disabled:cursor-not-allowed"
                disabled={empty || exporting !== null}
                onClick={handleOpenInEditor}
              >
                {exporting === "editor" ? "Flattening…" : "Open in editor"}
              </button>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
