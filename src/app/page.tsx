"use client";

import { IMAGE_ACCEPT } from "@/lib/heic";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CropRect,
  ImageInfo,
  RawImage,
  aspectLabel,
  dimsLabel,
  formatFileSize,
  getImageInfo,
  imgToRaw,
  loadImage,
  rawToDataUrl,
} from "@/lib/image-utils";
import { ImageHistory } from "@/lib/history";
import {
  engineBlur,
  engineCrop,
  engineFlip,
  engineResize,
  engineRotateFree,
  engineAdjust,
  engineRotateQuarter,
  runOp,
} from "@/lib/engine";
import type { MethodChoice } from "@/lib/resample";
import type { PixelOp, PixelOpParams } from "@/lib/worker/processor";
import { CropEditor } from "@/components/crop-editor";
import { DrawCanvas } from "@/components/draw-canvas";
import { ResizePanel } from "@/components/editor/resize-panel";
import { RotatePanel } from "@/components/editor/rotate-panel";
import { BlurPanel } from "@/components/editor/blur-panel";
import { ExportPanel } from "@/components/editor/export-panel";
import { AdjustPanel } from "@/components/editor/adjust-panel";
import { SelectCanvas, type MaskFilter } from "@/components/select-canvas";
import { BatchStudio } from "@/components/batch/batch-studio";
import { ComposeStudio } from "@/components/compose/compose-studio";
import { DEFAULT_ADJUST, type AdjustParams } from "@/lib/adjust";
import { HistoryPanel, type HistoryRow } from "@/components/editor/history-panel";
import { ProjectsPanel } from "@/components/editor/projects-panel";
import {
  createProject,
  saveExport,
  savedToFile,
  touchProject,
  type ProjectRecord,
} from "@/lib/projects";

type Tool =
  "resize" | "crop" | "rotate" | "adjust" | "blur" | "select" | "draw" | "export" | "history";
type Mode = "editor" | "batch" | "compose";

const MODES: { id: Mode; label: string }[] = [
  { id: "editor", label: "Editor" },
  { id: "batch", label: "Batch · ZIP & PDF" },
  { id: "compose", label: "Compose · Layers" },
];

/** Full-image functions offered in Select → "Apply to selection" (masked by the selection). */
const MASK_FILTERS: { id: string; label: string; params: Partial<AdjustParams> }[] = [
  { id: "blur", label: "Blur", params: {} },
  { id: "pixelate", label: "Pixelate", params: { filter: "pixelate", amount: 16 } },
  { id: "grayscale", label: "Grayscale", params: { filter: "grayscale", amount: 100 } },
  { id: "invert", label: "Invert colours", params: { filter: "invert", amount: 100 } },
  { id: "sepia", label: "Sepia", params: { filter: "sepia", amount: 100 } },
  { id: "sharpen", label: "Sharpen", params: { filter: "sharpen", amount: 60 } },
  { id: "brighten", label: "Brighten", params: { brightness: 30 } },
  { id: "darken", label: "Darken", params: { brightness: -30 } },
  { id: "saturate", label: "Boost saturation", params: { saturation: 50 } },
  { id: "desaturate", label: "Desaturate", params: { saturation: -60 } },
];
type Status = "idle" | "loading" | "ready";
type Theme = "dark" | "light";

/** Longest visible-preview side, in canvas pixels (CSS scales it further). */
const MAX_PREVIEW_PX = 2048;

interface HistoryRowInfo {
  index: number;
  label: string;
  thumb: RawImage;
  dims: [number, number];
  isBase: boolean;
  isCurrent: boolean;
  isFuture: boolean;
  replayable: boolean;
}

interface HistoryInfo {
  edits: number;
  capacity: number;
  canUndo: boolean;
  canRedo: boolean;
  rows: HistoryRowInfo[];
}

const TABS: { id: Tool; label: string; icon: string }[] = [
  { id: "resize", label: "Resize", icon: "M3 8V3h5M21 16v5h-5M3 3l7 7M21 21l-7-7" },
  { id: "crop", label: "Crop", icon: "M6 2v14a2 2 0 002 2h14M2 6h14a2 2 0 012 2v14" },
  { id: "rotate", label: "Rotate", icon: "M3 12a9 9 0 109-9 9.75 9.75 0 00-6.74 2.74L3 8M3 3v5h5" },
  {
    id: "adjust",
    label: "Adjust",
    icon: "M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6",
  },
  { id: "blur", label: "Blur", icon: "M12 3s6 6.5 6 11a6 6 0 11-12 0c0-4.5 6-11 6-11z" },
  {
    id: "draw",
    label: "Draw",
    icon: "M12 19l7-7 3 3-7 7-3-3zM18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z",
  },
  {
    id: "export",
    label: "Export",
    icon: "M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3",
  },
  {
    id: "select",
    label: "Select",
    icon: "M4 4h3M10 4h4M17 4h3v3M20 10v4M20 17v3h-3M14 20h-4M7 20H4v-3M4 14v-4M4 7V4",
  },
  { id: "history", label: "History", icon: "M12 8v4l3 3M21 12a9 9 0 11-18 0 9 9 0 0118 0z" },
];

export default function Home() {
  const [mode, setMode] = useState<Mode>("editor");
  const [status, setStatus] = useState<Status>("idle");
  const [theme, setTheme] = useState<Theme>("dark");
  const [original, setOriginal] = useState<ImageInfo | null>(null);
  const [tool, setTool] = useState<Tool>("resize");
  const [busy, setBusy] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [histInfo, setHistInfo] = useState<HistoryInfo>({
    edits: 0,
    capacity: 11,
    canUndo: false,
    canRedo: false,
    rows: [],
  });
  const [showCropper, setShowCropper] = useState(false);
  const [cropperSrc, setCropperSrc] = useState("");
  /** Flatten color the Export panel wants previewed (JPEG/BMP), else null. */
  const [exportBg, setExportBg] = useState<string | null>(null);
  const [historyView, setHistoryView] = useState<"session" | "projects">("session");
  /** IndexedDB id of the open project (see lib/projects.ts). */
  const [projectId, setProjectId] = useState<string | null>(null);
  const [projectsKey, setProjectsKey] = useState(0);

  const imgStateRef = useRef<RawImage | null>(null);
  const historyRef = useRef<ImageHistory | null>(null);
  const previewRef = useRef<HTMLCanvasElement>(null);
  /** Full-resolution raster of the current state, rebuilt once per commit; the
   * visible preview is GPU-scaled down from it (see MAX_PREVIEW_PX). */
  const fullCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // The boot script in layout.tsx already applied the saved theme pre-paint;
  // pick it up so the toggle icon matches.
  useEffect(() => {
    if (document.documentElement.dataset.theme === "light") setTheme("light");
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme((t) => {
      const next: Theme = t === "dark" ? "light" : "dark";
      document.documentElement.dataset.theme = next;
      try {
        localStorage.setItem("image-studio-theme", next);
      } catch {
        // private mode — session-only theme is fine
      }
      return next;
    });
  }, []);

  const syncHist = useCallback(() => {
    const h = historyRef.current;
    if (!h) return;
    const rows: HistoryRowInfo[] = h.entriesList.map((e, i) => ({
      index: i,
      label: e.label,
      thumb: e.thumb,
      dims: [e.raw.width, e.raw.height] as [number, number],
      isBase: i === 0,
      isCurrent: i === h.position,
      isFuture: i > h.position,
      replayable: !!e.op,
    }));
    setHistInfo({
      edits: h.edits,
      capacity: h.capacity,
      canUndo: h.canUndo,
      canRedo: h.canRedo,
      rows,
    });
  }, []);

  const renderPreview = useCallback(() => {
    const canvas = previewRef.current;
    const raw = imgStateRef.current;
    if (!canvas || !raw) return;

    // Materialize the full-resolution pixels once per commit
    let full = fullCanvasRef.current;
    if (!full || full.width !== raw.width || full.height !== raw.height) {
      full = document.createElement("canvas");
      full.width = raw.width;
      full.height = raw.height;
      fullCanvasRef.current = full;
    }
    const fctx = full.getContext("2d")!;
    fctx.putImageData(new ImageData(raw.data, raw.width, raw.height), 0, 0);

    // Cap the visible canvas — putImageData of a 24 MP image is a ~150 ms
    // main-thread copy, and the browser then composites that huge canvas every
    // frame. drawImage's GPU scaler makes a ≤2048 px preview visually identical.
    const scale = Math.min(1, MAX_PREVIEW_PX / Math.max(raw.width, raw.height));
    const dw = Math.max(1, Math.round(raw.width * scale));
    const dh = Math.max(1, Math.round(raw.height * scale));
    canvas.width = dw;
    canvas.height = dh;
    const ctx = canvas.getContext("2d")!;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.clearRect(0, 0, dw, dh);
    ctx.drawImage(full, 0, 0, dw, dh);
  }, []);

  // Paint the preview whenever the working image, page state, or tool changes
  // (switching tools remounts the preview canvas)
  useEffect(() => {
    if (status === "ready") renderPreview();
  }, [version, status, tool, renderPreview]);

  const handleFile = useCallback(
    async (file: File, reopen?: { projectId: string }) => {
      setStatus("loading");
      try {
        const { img, buffer } = await loadImage(file);
        const raw = imgToRaw(img);
        imgStateRef.current = raw;
        if (!historyRef.current) historyRef.current = new ImageHistory();
        historyRef.current.reset(raw);
        syncHist();
        const info = getImageInfo(file, img, buffer);
        setOriginal(info);

        // Project history is best-effort: storage failures never block editing
        if (reopen) {
          setProjectId(reopen.projectId);
          touchProject(reopen.projectId)
            .then(() => setProjectsKey((k) => k + 1))
            .catch(() => {});
        } else {
          setProjectId(null);
          createProject(file, info.name, info.format)
            .then((id) => {
              setProjectId(id);
              setProjectsKey((k) => k + 1);
            })
            .catch(() => {});
          setTool("resize");
        }
        setVersion((v) => v + 1);
        setStatus("ready");
      } catch {
        setStatus("idle");
        alert("Could not load image. Please try a different file.");
      }
    },
    [syncHist]
  );

  const onDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      const file = e.dataTransfer.files[0];
      if (file) handleFile(file);
    },
    [handleFile]
  );

  /** Commit an async (worker) operation as a new history state. */
  const commit = useCallback(
    async (label: string, p: Promise<RawImage>, op?: PixelOpParams) => {
      if (!imgStateRef.current || !historyRef.current) return;
      setBusy(label);
      try {
        const next = await p;
        imgStateRef.current = next;
        historyRef.current.push(next, { label, op });
        syncHist();
        setVersion((v) => v + 1);
      } catch (err) {
        console.error("Operation failed:", err);
        alert(
          "Operation failed. If the image is very large, the browser may have run out of memory."
        );
      } finally {
        setBusy(null);
      }
    },
    [syncHist]
  );

  /** Commit already-computed pixels (draw tool) as a new history state. */
  const commitRaw = useCallback(
    (next: RawImage, label: string) => {
      if (!historyRef.current) return;
      imgStateRef.current = next;
      historyRef.current.push(next, { label });
      syncHist();
      setVersion((v) => v + 1);
    },
    [syncHist]
  );

  /** Time-travel to a history entry and continue working from it. */
  const handleJump = useCallback(
    (index: number) => {
      const h = historyRef.current;
      if (!h) return;
      imgStateRef.current = h.jumpTo(index);
      syncHist();
      setVersion((v) => v + 1);
    },
    [syncHist]
  );

  /** Re-run a stored (replayable) edit on the current working image. */
  const handleReapply = useCallback(
    (row: HistoryRow) => {
      const h = historyRef.current;
      const cur = imgStateRef.current;
      if (!h || !cur) return;
      const entry = h.entriesList[row.index];
      if (!entry?.op) return;
      const op = entry.op;
      commit(`Again: ${entry.label}`, runOp({ ...op, src: cur } as PixelOp), op);
    },
    [commit]
  );

  const undo = useCallback(() => {
    const h = historyRef.current;
    const prev = h?.undo();
    if (h && prev) {
      imgStateRef.current = prev;
      syncHist();
      setVersion((v) => v + 1);
    }
  }, [syncHist]);

  const redo = useCallback(() => {
    const h = historyRef.current;
    const next = h?.redo();
    if (h && next) {
      imgStateRef.current = next;
      syncHist();
      setVersion((v) => v + 1);
    }
  }, [syncHist]);

  const resetToBase = useCallback(() => {
    const h = historyRef.current;
    const base = h?.resetToBase();
    if (h && base) {
      imgStateRef.current = base;
      syncHist();
      setVersion((v) => v + 1);
    }
  }, [syncHist]);

  const startOver = () => {
    setStatus("idle");
    setOriginal(null);
    imgStateRef.current = null;
    historyRef.current = null;
    setHistInfo({ edits: 0, capacity: 11, canUndo: false, canRedo: false, rows: [] });
    setShowCropper(false);
    setCropperSrc("");
    setProjectId(null);
    setExportBg(null);
    if (inputRef.current) inputRef.current.value = "";
  };

  // ⌘Z / ⌘⇧Z / ⌘Y
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT"))
        return;
      const mod = e.metaKey || e.ctrlKey;
      if (!mod || mode !== "editor") return;
      const key = e.key.toLowerCase();
      if (key === "z") {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      } else if (key === "y") {
        e.preventDefault();
        redo();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [undo, redo, mode]);

  const openCropper = () => {
    if (!imgStateRef.current) return;
    setCropperSrc(rawToDataUrl(imgStateRef.current));
    setShowCropper(true);
  };

  const handleCropApply = (crop: CropRect) => {
    setShowCropper(false);
    if (imgStateRef.current) {
      commit("Crop", engineCrop(imgStateRef.current, crop), { type: "crop", rect: crop });
    }
  };

  const handleExported = useCallback(
    (blob: Blob, format: string, fileName: string) => {
      if (!projectId) return;
      saveExport(projectId, blob, format, fileName)
        .then(() => setProjectsKey((k) => k + 1))
        .catch(() => {});
    },
    [projectId]
  );

  const openProject = useCallback(
    (p: ProjectRecord, which: "original" | "saved") => {
      const img = which === "saved" && p.lastSaved ? p.lastSaved : p.original;
      handleFile(savedToFile(img, p.name), { projectId: p.id });
    },
    [handleFile]
  );

  /** Compose → "Open in editor": load the flattened result as a new project. */
  const openFromCompose = useCallback(
    (file: File) => {
      setMode("editor");
      handleFile(file);
    },
    [handleFile]
  );

  const maskFilters: MaskFilter[] = useMemo(
    () =>
      MASK_FILTERS.map((f) => ({
        id: f.id,
        label: f.label,
        run: (src: RawImage) =>
          f.id === "blur"
            ? engineBlur(src, Math.max(2, Math.round(Math.max(src.width, src.height) / 300)))
            : engineAdjust(src, { ...DEFAULT_ADJUST, ...f.params }),
      })),
    []
  );

  const cur = imgStateRef.current;
  const previewBg = tool === "export" ? exportBg : null;

  return (
    <main className="min-h-screen p-4 md:p-8">
      <div className="max-w-6xl mx-auto">
        <header className="relative text-center mb-10">
          <button
            onClick={toggleTheme}
            title={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
            className="btn-ghost absolute right-0 top-0"
          >
            {theme === "dark" ? (
              <svg
                width="14"
                height="14"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                viewBox="0 0 24 24"
              >
                <circle cx="12" cy="12" r="4" />
                <path
                  strokeLinecap="round"
                  d="M12 2.5v2M12 19.5v2M4.6 4.6l1.4 1.4M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4L6 18M18 6l1.4-1.4"
                />
              </svg>
            ) : (
              <svg
                width="14"
                height="14"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                viewBox="0 0 24 24"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M21 12.8A9 9 0 1111.2 3a7 7 0 009.8 9.8z"
                />
              </svg>
            )}
            {theme === "dark" ? "Light" : "Dark"}
          </button>
          <h1 className="text-3xl font-semibold tracking-tight">Image Studio</h1>
          <p className="text-muted mt-1.5 text-sm">
            Resize, crop, adjust, select, draw, merge, convert — all math, all in your browser
          </p>
          <nav className="mt-5 inline-grid grid-cols-3 gap-1 p-1 rounded-2xl bg-raised/60 border border-border-soft">
            {MODES.map((m) => (
              <button
                key={m.id}
                onClick={() => setMode(m.id)}
                className={`text-xs sm:text-sm px-3 sm:px-4 py-1.5 rounded-xl transition-colors ${
                  mode === m.id
                    ? "bg-accent/15 text-foreground font-medium"
                    : "text-muted hover:text-foreground"
                }`}
              >
                {m.label}
              </button>
            ))}
          </nav>
        </header>

        {/* Batch and Compose stay mounted (hidden) so switching modes keeps their work */}
        <div className={mode === "batch" ? "" : "hidden"}>
          <BatchStudio />
        </div>
        <div className={mode === "compose" ? "" : "hidden"}>
          <ComposeStudio onSendToEditor={openFromCompose} active={mode === "compose"} />
        </div>

        <div className={mode === "editor" ? "" : "hidden"}>
          {/* Upload zone */}
          {status === "idle" && (
            <div
              onDrop={onDrop}
              onDragOver={(e) => e.preventDefault()}
              onClick={() => inputRef.current?.click()}
              className="max-w-3xl mx-auto rounded-[28px] border border-dashed border-border bg-card/40 p-14 text-center cursor-pointer transition-all duration-200 hover:border-accent/70 hover:bg-accent/[0.04] hover:shadow-[0_18px_44px_rgba(58,45,40,0.18)]"
            >
              <div className="mx-auto mb-5 w-16 h-16 rounded-full bg-raised border border-border-soft flex items-center justify-center">
                <svg
                  className="text-accent"
                  width="26"
                  height="26"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5m-13.5-9L12 3m0 0l4.5 4.5M12 3v13.5"
                  />
                </svg>
              </div>
              <p className="text-lg font-medium">Drop an image here or click to browse</p>
              <p className="text-muted text-sm mt-1.5">
                Everything is processed locally — nothing is uploaded
              </p>
              <input
                ref={inputRef}
                type="file"
                accept={IMAGE_ACCEPT}
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) handleFile(f);
                }}
              />
            </div>
          )}

          {/* Loading */}
          {status === "loading" && (
            <div className="text-center py-16">
              <div className="inline-block w-8 h-8 border-2 border-accent border-t-transparent rounded-full animate-spin" />
              <p className="mt-4 text-muted">Loading image...</p>
            </div>
          )}

          {/* Editor */}
          {status === "ready" && original && cur && (
            <div className="grid lg:grid-cols-[minmax(0,1fr)_360px] gap-6 items-start">
              {/* Main column */}
              <div className="space-y-4 min-w-0">
                {tool === "select" && mode === "editor" ? (
                  <div className="panel p-5">
                    <div className="flex items-center justify-between mb-3">
                      <h2 className="text-sm font-semibold uppercase tracking-wider text-muted">
                        Select · pixel mode
                      </h2>
                      <button onClick={startOver} className="btn-ghost danger">
                        Start Over
                      </button>
                    </div>
                    <SelectCanvas
                      raw={cur}
                      version={version}
                      busy={busy !== null}
                      onCommit={commitRaw}
                      onUndo={undo}
                      canUndo={histInfo.canUndo}
                      filters={maskFilters}
                    />
                  </div>
                ) : tool === "draw" ? (
                  <div className="panel p-5">
                    <div className="flex items-center justify-between mb-3">
                      <h2 className="text-sm font-semibold uppercase tracking-wider text-muted">
                        Draw
                      </h2>
                      <button onClick={startOver} className="btn-ghost danger">
                        Start Over
                      </button>
                    </div>
                    <DrawCanvas
                      raw={cur}
                      version={version}
                      busy={busy !== null}
                      onCommit={commitRaw}
                      onUndo={undo}
                      canUndo={histInfo.canUndo}
                    />
                  </div>
                ) : (
                  <div className="panel p-5">
                    <div className="flex items-center justify-between mb-3">
                      <h2 className="text-sm font-semibold uppercase tracking-wider text-muted">
                        Preview
                      </h2>
                      <button onClick={startOver} className="btn-ghost danger">
                        Start Over
                      </button>
                    </div>
                    <div
                      className={`relative rounded-2xl border border-border-soft overflow-hidden flex justify-center items-center min-h-[240px] ${previewBg ? "" : "checker"}`}
                      style={previewBg ? { backgroundColor: previewBg } : undefined}
                    >
                      <canvas
                        ref={previewRef}
                        className="block max-w-full max-h-[52vh] w-auto h-auto"
                      />
                      <div className="absolute bottom-3 left-3 bg-background/85 backdrop-blur-sm border border-border text-foreground text-xs px-2.5 py-1 rounded-full font-mono">
                        {dimsLabel(cur.width, cur.height)}
                        {histInfo.edits > 0 && (
                          <span className="text-muted">
                            {" "}
                            · from {original.width} × {original.height}
                          </span>
                        )}
                      </div>
                      {busy && (
                        <div className="absolute inset-0 bg-background/60 backdrop-blur-[2px] flex flex-col items-center justify-center gap-3">
                          <span className="inline-block w-8 h-8 border-2 border-accent border-t-transparent rounded-full animate-spin" />
                          <span className="text-foreground/80 text-sm">{busy}…</span>
                        </div>
                      )}
                    </div>

                    {/* History bar */}
                    <div className="mt-4 flex items-center gap-2">
                      <button
                        onClick={undo}
                        disabled={!histInfo.canUndo || busy !== null}
                        className="btn-ghost"
                      >
                        ⟲ Undo
                      </button>
                      <button
                        onClick={redo}
                        disabled={!histInfo.canRedo || busy !== null}
                        className="btn-ghost"
                      >
                        Redo ⟳
                      </button>
                      <button
                        onClick={resetToBase}
                        disabled={histInfo.edits === 0 || busy !== null}
                        className="btn-ghost danger"
                      >
                        Reset
                      </button>
                      <span className="ml-auto text-[11px] text-muted">
                        {histInfo.edits} / {histInfo.capacity - 1} edits ·{" "}
                        <button
                          onClick={() => setTool("history")}
                          className="underline hover:text-accent transition-colors"
                        >
                          view trail
                        </button>{" "}
                        · ⌘Z
                      </span>
                    </div>
                  </div>
                )}

                {/* Info chips */}
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
                  <InfoCard label="File" value={original.name} />
                  <InfoCard label="Format" value={original.format.toUpperCase()} />
                  <InfoCard
                    label="Dimensions"
                    value={`${original.width} × ${original.height} · ${aspectLabel(original.width, original.height)}`}
                  />
                  <InfoCard label="DPI" value={String(original.dpi)} />
                  <InfoCard label="Size" value={formatFileSize(original.fileSize)} />
                  <InfoCard
                    label="Current"
                    value={`${cur.width} × ${cur.height} · ${aspectLabel(cur.width, cur.height)}`}
                  />
                </div>
              </div>

              {/* Sidebar */}
              <aside className="panel p-4 lg:sticky lg:top-6">
                <div className="grid grid-cols-5 gap-1.5 mb-4">
                  {TABS.map((t) => (
                    <button
                      key={t.id}
                      onClick={() => setTool(t.id)}
                      className={`tab-btn ${tool === t.id ? "on" : ""}`}
                    >
                      <svg
                        width="15"
                        height="15"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.8"
                        viewBox="0 0 24 24"
                      >
                        <path strokeLinecap="round" strokeLinejoin="round" d={t.icon} />
                      </svg>
                      {t.label}
                    </button>
                  ))}
                </div>

                {tool === "resize" && (
                  <ResizePanel
                    raw={cur}
                    version={version}
                    busy={busy !== null}
                    onApply={(w, h, m: MethodChoice) =>
                      commit(`Resize to ${w}×${h}`, engineResize(cur, w, h, m), {
                        type: "resize",
                        dw: w,
                        dh: h,
                        method: m,
                      })
                    }
                  />
                )}

                {tool === "crop" && (
                  <div>
                    <p className="text-xs text-muted leading-snug mb-4">
                      Drag a region with aspect presets (1:1, 4:3, 16:9…), then apply. The crop
                      commits to the working image — undo anytime.
                    </p>
                    <button
                      onClick={openCropper}
                      disabled={busy !== null}
                      className="btn-primary w-full disabled:opacity-40"
                    >
                      Open Crop Editor
                    </button>
                    <div className="mt-4 p-3 rounded-xl bg-raised/60 border border-border-soft text-xs text-muted font-mono">
                      working: {dimsLabel(cur.width, cur.height)}
                    </div>
                  </div>
                )}

                {tool === "rotate" && (
                  <RotatePanel
                    busy={busy !== null}
                    onQuarter={(q) =>
                      commit(`Rotate ${(q * 90) % 360}°`, engineRotateQuarter(cur, q), {
                        type: "rotate-quarter",
                        quarter: q,
                      })
                    }
                    onFlip={(axis) =>
                      commit(
                        axis === "h" ? "Flip horizontal" : "Flip vertical",
                        engineFlip(cur, axis),
                        {
                          type: "flip",
                          axis,
                        }
                      )
                    }
                    onFree={(deg, method, fill) =>
                      commit(
                        `Rotate ${deg}°`,
                        engineRotateFree(cur, { angle: deg, method, fill }),
                        {
                          type: "rotate-free",
                          options: { angle: deg, method, fill },
                        }
                      )
                    }
                  />
                )}

                {tool === "adjust" && (
                  <AdjustPanel
                    raw={cur}
                    busy={busy !== null}
                    onApply={(params, label) =>
                      commit(label, engineAdjust(cur, params), { type: "adjust", params })
                    }
                  />
                )}

                {tool === "select" && (
                  <div className="text-xs text-muted leading-relaxed space-y-2">
                    <p>
                      Pixel mode treats the image as its W × H grid of RGBA values. Mark pixels with
                      the wand, colour, brush, lasso, polygon or rectangle tools, then act on just
                      those pixels.
                    </p>
                    <p>
                      <b className="text-foreground">Transparent logo:</b> wand-click the subject
                      (or the background, then Invert) → <i>Cut out</i> → export as PNG or WebP.
                    </p>
                    <p>
                      Shift adds, Alt subtracts. Zoom to 8× or more to see and pick single pixels.
                      Esc deselects, ⌘A selects all, ⌘⇧I inverts.
                    </p>
                    <div className="p-3 rounded-xl bg-raised/60 border border-border-soft font-mono">
                      working: {dimsLabel(cur.width, cur.height)}
                    </div>
                  </div>
                )}

                {tool === "blur" && (
                  <BlurPanel
                    raw={cur}
                    busy={busy !== null}
                    onApply={(sigma) =>
                      commit(`Blur σ${sigma}`, engineBlur(cur, sigma), { type: "blur", sigma })
                    }
                  />
                )}

                {tool === "export" && (
                  <ExportPanel
                    raw={cur}
                    original={original}
                    busy={busy !== null}
                    onBackgroundPreview={setExportBg}
                    onExported={handleExported}
                  />
                )}

                {tool === "history" && (
                  <div>
                    <div className="grid grid-cols-2 gap-1 p-1 mb-4 rounded-xl bg-raised/60 border border-border-soft">
                      {(
                        [
                          ["session", "This session"],
                          ["projects", "All projects"],
                        ] as const
                      ).map(([id, label]) => (
                        <button
                          key={id}
                          onClick={() => setHistoryView(id)}
                          className={`text-xs py-1.5 rounded-lg transition-colors ${
                            historyView === id
                              ? "bg-accent/15 text-foreground font-medium"
                              : "text-muted hover:text-foreground"
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    {historyView === "session" ? (
                      <HistoryPanel
                        rows={histInfo.rows}
                        busy={busy !== null}
                        onJump={handleJump}
                        onReapply={handleReapply}
                      />
                    ) : (
                      <ProjectsPanel
                        currentId={projectId}
                        refreshKey={projectsKey}
                        busy={busy !== null}
                        onOpen={openProject}
                      />
                    )}
                  </div>
                )}
              </aside>
            </div>
          )}

          {showCropper && cur && (
            <CropEditor
              src={cropperSrc}
              naturalWidth={cur.width}
              naturalHeight={cur.height}
              onApply={handleCropApply}
              onCancel={() => setShowCropper(false)}
            />
          )}
        </div>
      </div>
    </main>
  );
}

function InfoCard({ label, value }: { label: string; value: string }) {
  return (
    <div className="bg-raised/50 rounded-2xl border border-border-soft p-3">
      <p className="text-[11px] text-muted">{label}</p>
      <p className="text-sm font-medium mt-0.5 truncate" title={value}>
        {value}
      </p>
    </div>
  );
}
