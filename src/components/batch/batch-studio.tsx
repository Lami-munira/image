"use client";

import { IMAGE_ACCEPT, displayUrl, isHeicFile, isImageFile } from "@/lib/heic";
import { useEffect, useRef, useState } from "react";
import {
  buildPdf,
  buildZip,
  compressImage,
  type CompressOptions,
  type PdfOptions,
} from "@/lib/batch";
import { aspectLabel, formatFileSize } from "@/lib/image-utils";

interface Item {
  id: string;
  file: File;
  url: string;
  width: number;
  height: number;
}

type ItemStatus =
  | { kind: "working" }
  | { kind: "error"; message: string }
  | { kind: "done"; before: number; after: number; kept: boolean; note?: string };

interface Progress {
  done: number;
  total: number;
  name: string;
}

const MAX_SIDES = [4096, 2560, 1920, 1280, 800];

let idSeq = 0;

function probe(url: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => resolve({ width: 0, height: 0 });
    img.src = url;
  });
}

function downloadBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function cleanName(name: string, fallback: string, ext: string): string {
  const base = name
    .trim()
    .replace(/[\\/:*?"<>|]+/g, "_")
    .replace(/\.(zip|pdf)$/i, "");
  return `${base || fallback}.${ext}`;
}

function savedLabel(before: number, after: number): string {
  if (before <= 0) return "";
  const pct = Math.round((1 - after / before) * 100);
  return pct >= 0 ? `−${pct}%` : `+${-pct}%`;
}

function Spinner() {
  return (
    <span className="inline-block w-4 h-4 border-2 border-accent-ink border-t-transparent rounded-full animate-spin" />
  );
}

function ProgressBar({ p }: { p: Progress }) {
  const pct = p.total ? (p.done / p.total) * 100 : 0;
  return (
    <div className="mt-3">
      <div className="flex justify-between text-[11px] text-muted font-mono mb-1">
        <span className="truncate pr-2">{p.name}</span>
        <span>
          {p.done} / {p.total}
        </span>
      </div>
      <div className="h-1.5 rounded-full bg-raised overflow-hidden">
        <div
          className="h-full bg-accent transition-all duration-200"
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

export function BatchStudio() {
  const [items, setItems] = useState<Item[]>([]);
  const [status, setStatus] = useState<Record<string, ItemStatus>>({});
  const [busy, setBusy] = useState<"zip" | "pdf" | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [overDrop, setOverDrop] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const itemsRef = useRef<Item[]>([]);

  // Compress settings
  const [format, setFormat] = useState<CompressOptions["format"]>("keep");
  const [quality, setQuality] = useState(80);
  const [maxChoice, setMaxChoice] = useState("off");
  const [customMax, setCustomMax] = useState(1600);
  const [keepDpi, setKeepDpi] = useState(true);
  const [background, setBackground] = useState("#ffffff");
  const [zipName, setZipName] = useState("images");
  const [zipSummary, setZipSummary] = useState<{ before: number; after: number; n: number } | null>(
    null
  );

  // PDF settings
  const [pageSize, setPageSize] = useState<PdfOptions["pageSize"]>("a4");
  const [orientation, setOrientation] = useState<PdfOptions["orientation"]>("auto");
  const [marginMm, setMarginMm] = useState(10);
  const [fit, setFit] = useState<PdfOptions["fit"]>("contain");
  const [pdfQuality, setPdfQuality] = useState(85);
  const [pdfName, setPdfName] = useState("images");
  const [pdfSummary, setPdfSummary] = useState<{ size: number; pages: number } | null>(null);

  useEffect(() => {
    itemsRef.current = items;
  }, [items]);

  // Revoke every thumbnail URL on unmount.
  useEffect(() => {
    return () => {
      for (const it of itemsRef.current) URL.revokeObjectURL(it.url);
    };
  }, []);

  const addFiles = async (list: FileList | File[]) => {
    const files = Array.from(list).filter(isImageFile);
    if (!files.length) return;
    const fresh: Item[] = files.map((file) => ({
      id: `b${++idSeq}`,
      file,
      url: URL.createObjectURL(file),
      width: 0,
      height: 0,
    }));
    setItems((prev) => [...prev, ...fresh]);
    setZipSummary(null);
    setPdfSummary(null);
    for (const it of fresh) {
      let url = it.url;
      if (await isHeicFile(it.file)) {
        // Non-Safari browsers can't show HEIC in <img>: swap in a decoded preview
        try {
          url = await displayUrl(it.file);
          if (url !== it.url) URL.revokeObjectURL(it.url);
        } catch {
          url = it.url;
        }
      }
      const dims = await probe(url);
      setItems((prev) => prev.map((p) => (p.id === it.id ? { ...p, url, ...dims } : p)));
    }
  };

  const removeItem = (id: string) => {
    const it = items.find((i) => i.id === id);
    if (it) URL.revokeObjectURL(it.url);
    setItems((prev) => prev.filter((i) => i.id !== id));
    setStatus((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  };

  const clearAll = () => {
    for (const it of items) URL.revokeObjectURL(it.url);
    setItems([]);
    setStatus({});
    setZipSummary(null);
    setPdfSummary(null);
  };

  const sortByName = () =>
    setItems((prev) =>
      [...prev].sort((a, b) =>
        a.file.name.localeCompare(b.file.name, undefined, { numeric: true, sensitivity: "base" })
      )
    );

  const move = (id: string, delta: number) =>
    setItems((prev) => {
      const i = prev.findIndex((p) => p.id === id);
      const j = i + delta;
      if (i < 0 || j < 0 || j >= prev.length) return prev;
      const next = [...prev];
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });

  // Pointer drag: the row under the pointer swaps places with the dragged row.
  const onHandleMove = (e: React.PointerEvent) => {
    if (!dragId) return;
    const row = document
      .elementsFromPoint(e.clientX, e.clientY)
      .map((el) => el.closest<HTMLElement>("[data-item-id]"))
      .find((el) => el);
    const overId = row?.dataset.itemId;
    if (!overId || overId === dragId) return;
    setItems((prev) => {
      const from = prev.findIndex((p) => p.id === dragId);
      const to = prev.findIndex((p) => p.id === overId);
      if (from < 0 || to < 0) return prev;
      const next = [...prev];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      return next;
    });
  };

  const maxSide =
    maxChoice === "off" ? undefined : maxChoice === "custom" ? customMax : parseInt(maxChoice);

  const runZip = async () => {
    if (!items.length || busy) return;
    setBusy("zip");
    setZipSummary(null);
    setStatus({});
    const opts: CompressOptions = { format, quality, maxSide, keepDpi, background };
    const entries: { name: string; data: Uint8Array }[] = [];
    let before = 0;
    let after = 0;
    const snapshot = items;
    for (let i = 0; i < snapshot.length; i++) {
      const it = snapshot[i];
      setProgress({ done: i, total: snapshot.length, name: it.file.name });
      setStatus((s) => ({ ...s, [it.id]: { kind: "working" } }));
      try {
        const r = await compressImage(it.file, opts);
        entries.push({ name: r.name, data: new Uint8Array(await r.blob.arrayBuffer()) });
        before += r.before;
        after += r.after;
        setStatus((s) => ({
          ...s,
          [it.id]: {
            kind: "done",
            before: r.before,
            after: r.after,
            kept: r.keptOriginal,
            note: r.note,
          },
        }));
      } catch (err) {
        const message = err instanceof Error ? err.message : "Failed";
        setStatus((s) => ({ ...s, [it.id]: { kind: "error", message } }));
      }
    }
    setProgress({ done: snapshot.length, total: snapshot.length, name: "Zipping..." });
    if (entries.length) {
      try {
        downloadBlob(buildZip(entries), cleanName(zipName, "images", "zip"));
        setZipSummary({ before, after, n: entries.length });
      } catch {
        alert("Failed to create ZIP.");
      }
    }
    setProgress(null);
    setBusy(null);
  };

  const runPdf = async () => {
    if (!items.length || busy) return;
    setBusy("pdf");
    setPdfSummary(null);
    setStatus({});
    const snapshot = items;
    setProgress({ done: 0, total: snapshot.length, name: snapshot[0].file.name });
    try {
      const blob = await buildPdf(
        snapshot.map((i) => i.file),
        {
          pageSize,
          orientation,
          marginMm,
          fit,
          quality: pdfQuality,
          title: pdfName.trim() || undefined,
        },
        {
          onProgress: (done, total, name) => setProgress({ done, total, name }),
          onError: (index, err) =>
            setStatus((s) => ({
              ...s,
              [snapshot[index].id]: { kind: "error", message: err.message },
            })),
        }
      );
      downloadBlob(blob, cleanName(pdfName, "images", "pdf"));
      setPdfSummary({ size: blob.size, pages: snapshot.length });
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to create PDF.");
    }
    setProgress(null);
    setBusy(null);
  };

  const totals = Object.values(status).reduce(
    (acc, s) =>
      s.kind === "done" ? { before: acc.before + s.before, after: acc.after + s.after } : acc,
    { before: 0, after: 0 }
  );
  const haveTotals = totals.before > 0;

  return (
    <div className="max-w-5xl mx-auto space-y-6">
      {/* Drop zone */}
      <div
        onDrop={(e) => {
          e.preventDefault();
          setOverDrop(false);
          addFiles(e.dataTransfer.files);
        }}
        onDragOver={(e) => {
          e.preventDefault();
          setOverDrop(true);
        }}
        onDragLeave={() => setOverDrop(false)}
        onClick={() => inputRef.current?.click()}
        className={`rounded-[28px] border border-dashed bg-card/40 text-center cursor-pointer transition-all duration-200 hover:border-accent/70 hover:bg-accent/[0.04] ${
          items.length ? "p-6" : "p-14"
        } ${overDrop ? "border-accent bg-accent/[0.06]" : "border-border"}`}
      >
        {!items.length && (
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
        )}
        <p className={items.length ? "font-medium" : "text-lg font-medium"}>
          {items.length ? "Add more images" : "Drop images here or click to browse"}
        </p>
        <p className="text-muted text-sm mt-1.5">Processed on your device — nothing is uploaded</p>
        <input
          ref={inputRef}
          type="file"
          accept={IMAGE_ACCEPT}
          multiple
          className="hidden"
          onChange={(e) => {
            if (e.target.files) addFiles(e.target.files);
            e.target.value = "";
          }}
        />
      </div>

      {/* File list */}
      {items.length > 0 && (
        <div className="panel p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <span className="text-sm text-muted">
              {items.length} image{items.length === 1 ? "" : "s"} ·{" "}
              {formatFileSize(items.reduce((n, i) => n + i.file.size, 0))}
            </span>
            <div className="flex gap-2">
              <button className="btn-ghost" onClick={sortByName} disabled={!!busy}>
                Sort by name
              </button>
              <button className="btn-ghost danger" onClick={clearAll} disabled={!!busy}>
                Clear all
              </button>
            </div>
          </div>

          <ul className="space-y-2">
            {items.map((it, i) => {
              const st = status[it.id];
              return (
                <li
                  key={it.id}
                  data-item-id={it.id}
                  className={`flex items-center gap-3 p-2 rounded-xl border bg-raised/60 ${
                    dragId === it.id ? "border-accent opacity-70" : "border-border-soft"
                  }`}
                >
                  <div
                    role="button"
                    aria-label="Drag to reorder"
                    title="Drag to reorder"
                    className="px-1 text-muted cursor-grab active:cursor-grabbing select-none touch-none"
                    onPointerDown={(e) => {
                      if (busy) return;
                      e.currentTarget.setPointerCapture(e.pointerId);
                      setDragId(it.id);
                    }}
                    onPointerMove={onHandleMove}
                    onPointerUp={() => setDragId(null)}
                    onPointerCancel={() => setDragId(null)}
                  >
                    ⋮⋮
                  </div>
                  <div className="checker w-12 h-12 rounded-lg overflow-hidden shrink-0">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={it.url} alt="" className="w-full h-full object-cover" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm truncate">
                      <span className="text-muted font-mono mr-2">{i + 1}.</span>
                      {it.file.name}
                    </p>
                    <p className="text-[11px] text-muted font-mono truncate">
                      {it.width
                        ? `${it.width} × ${it.height} px · ${aspectLabel(it.width, it.height)} · `
                        : ""}
                      {formatFileSize(it.file.size)}
                    </p>
                    {st?.kind === "error" && (
                      <p className="text-[11px] text-red-500 truncate">Skipped: {st.message}</p>
                    )}
                    {st?.kind === "done" && (
                      <p className="text-[11px] text-muted font-mono truncate">
                        {formatFileSize(st.before)} → {formatFileSize(st.after)}{" "}
                        {st.kept ? "(kept original)" : savedLabel(st.before, st.after)}
                        {st.note ? ` · ${st.note}` : ""}
                      </p>
                    )}
                    {st?.kind === "working" && <p className="text-[11px] text-accent">Working…</p>}
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      className="btn-ghost px-2"
                      aria-label="Move up"
                      disabled={i === 0 || !!busy}
                      onClick={() => move(it.id, -1)}
                    >
                      ↑
                    </button>
                    <button
                      className="btn-ghost px-2"
                      aria-label="Move down"
                      disabled={i === items.length - 1 || !!busy}
                      onClick={() => move(it.id, 1)}
                    >
                      ↓
                    </button>
                    <button
                      className="btn-ghost danger px-2"
                      aria-label="Remove"
                      disabled={!!busy}
                      onClick={() => removeItem(it.id)}
                    >
                      ✕
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {/* Output cards */}
      <div className="grid gap-6 md:grid-cols-2">
        <div className="panel p-5">
          <h2 className="font-medium mb-4">Compress → ZIP</h2>
          <div className="space-y-4">
            <div>
              <label className="block text-xs text-muted mb-1">Format</label>
              <select
                value={format}
                onChange={(e) => setFormat(e.target.value as CompressOptions["format"])}
                className="input"
              >
                <option value="keep">Keep original</option>
                <option value="jpeg">JPEG</option>
                <option value="webp">WebP</option>
                <option value="png">PNG</option>
              </select>
              {format === "keep" && (
                <p className="mt-1.5 text-[11px] text-muted leading-snug">
                  BMP files stay BMP and are uncompressed. Files that would grow are kept as they
                  are.
                </p>
              )}
            </div>

            {(format === "jpeg" || format === "webp" || format === "keep") && (
              <div>
                <label className="flex justify-between text-xs text-muted mb-1">
                  <span>Quality (JPEG / WebP)</span>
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

            <div>
              <label className="block text-xs text-muted mb-1">Max side</label>
              <div className="flex gap-2">
                <select
                  value={maxChoice}
                  onChange={(e) => setMaxChoice(e.target.value)}
                  className="input"
                >
                  <option value="off">Off</option>
                  {MAX_SIDES.map((s) => (
                    <option key={s} value={s}>
                      {s} px
                    </option>
                  ))}
                  <option value="custom">Custom…</option>
                </select>
                {maxChoice === "custom" && (
                  <input
                    type="number"
                    min={16}
                    max={20000}
                    value={customMax}
                    onChange={(e) => setCustomMax(parseInt(e.target.value) || 1600)}
                    className="input"
                  />
                )}
              </div>
              <p className="mt-1.5 text-[11px] text-muted leading-snug">
                Only shrinks larger images; aspect ratio is kept.
              </p>
            </div>

            <label className="flex items-center gap-2 text-xs text-muted">
              <input
                type="checkbox"
                checked={keepDpi}
                onChange={(e) => setKeepDpi(e.target.checked)}
              />
              Keep DPI metadata (PNG / JPEG)
            </label>

            {(format === "jpeg" || format === "keep") && (
              <div>
                <label className="block text-xs text-muted mb-1">
                  Background (flattens transparency for JPEG / BMP)
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="color"
                    value={background}
                    onChange={(e) => setBackground(e.target.value)}
                  />
                  <span className="text-[11px] text-muted font-mono">{background}</span>
                </div>
              </div>
            )}

            <div>
              <label className="block text-xs text-muted mb-1">ZIP file name</label>
              <input
                type="text"
                value={zipName}
                onChange={(e) => setZipName(e.target.value)}
                placeholder="images"
                className="input"
              />
            </div>

            <button
              onClick={runZip}
              disabled={!items.length || !!busy}
              className="btn-primary w-full py-2.5 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {busy === "zip" ? (
                <span className="flex items-center justify-center gap-2">
                  <Spinner />
                  Compressing…
                </span>
              ) : (
                "Compress & download ZIP"
              )}
            </button>

            {busy === "zip" && progress && <ProgressBar p={progress} />}

            {haveTotals && (
              <div className="p-3 rounded-xl bg-raised/60 border border-border-soft text-xs font-mono">
                {formatFileSize(totals.before)} → {formatFileSize(totals.after)},{" "}
                {savedLabel(totals.before, totals.after)}
                {zipSummary && busy !== "zip" && ` · ${zipSummary.n} files zipped`}
              </div>
            )}
          </div>
        </div>

        <div className="panel p-5">
          <h2 className="font-medium mb-4">Images → PDF</h2>
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs text-muted mb-1">Page size</label>
                <select
                  value={pageSize}
                  onChange={(e) => setPageSize(e.target.value as PdfOptions["pageSize"])}
                  className="input"
                >
                  <option value="a4">A4</option>
                  <option value="letter">Letter</option>
                  <option value="fit">Fit to image</option>
                </select>
              </div>
              <div>
                <label className="block text-xs text-muted mb-1">Orientation</label>
                <select
                  value={orientation}
                  onChange={(e) => setOrientation(e.target.value as PdfOptions["orientation"])}
                  disabled={pageSize === "fit"}
                  className="input disabled:opacity-40"
                >
                  <option value="auto">Auto</option>
                  <option value="portrait">Portrait</option>
                  <option value="landscape">Landscape</option>
                </select>
              </div>
            </div>
            {pageSize === "fit" && (
              <p className="text-[11px] text-muted leading-snug">
                Each page matches its image at the image&apos;s DPI (96 if unknown or invalid).
              </p>
            )}

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs text-muted mb-1">Margin (mm)</label>
                <input
                  type="number"
                  min={0}
                  max={100}
                  value={marginMm}
                  onChange={(e) => setMarginMm(Math.max(0, parseFloat(e.target.value) || 0))}
                  className="input"
                />
              </div>
              <div>
                <label className="block text-xs text-muted mb-1">Image fit</label>
                <select
                  value={fit}
                  onChange={(e) => setFit(e.target.value as PdfOptions["fit"])}
                  disabled={pageSize === "fit"}
                  className="input disabled:opacity-40"
                >
                  <option value="contain">Contain</option>
                  <option value="cover">Cover (crop)</option>
                </select>
              </div>
            </div>

            <div>
              <label className="flex justify-between text-xs text-muted mb-1">
                <span>JPEG quality</span>
                <span className="font-mono">{pdfQuality}</span>
              </label>
              <input
                type="range"
                min={1}
                max={100}
                value={pdfQuality}
                onChange={(e) => setPdfQuality(parseInt(e.target.value))}
                className="w-full"
              />
              <p className="mt-1.5 text-[11px] text-muted leading-snug">
                Used for WebP / BMP / GIF, rotated photos and images downscaled to ~300 DPI. JPEG
                and PNG files are embedded untouched when possible.
              </p>
            </div>

            <div>
              <label className="block text-xs text-muted mb-1">File name</label>
              <input
                type="text"
                value={pdfName}
                onChange={(e) => setPdfName(e.target.value)}
                placeholder="images"
                className="input"
              />
            </div>

            <button
              onClick={runPdf}
              disabled={!items.length || !!busy}
              className="btn-primary w-full py-2.5 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {busy === "pdf" ? (
                <span className="flex items-center justify-center gap-2">
                  <Spinner />
                  Building PDF…
                </span>
              ) : (
                "Create PDF"
              )}
            </button>

            {busy === "pdf" && progress && <ProgressBar p={progress} />}

            {pdfSummary && busy !== "pdf" && (
              <div className="p-3 rounded-xl bg-raised/60 border border-border-soft text-xs font-mono">
                PDF ready · {formatFileSize(pdfSummary.size)}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
