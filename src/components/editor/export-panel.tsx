"use client";

import { useEffect, useMemo, useState } from "react";
import {
  dimsLabel,
  encodeImage,
  formatFileSize,
  hasTransparency,
  SUPPORTED_FORMATS,
  type ImageInfo,
  type RawImage,
} from "@/lib/image-utils";

interface ExportPanelProps {
  raw: RawImage;
  original: ImageInfo;
  busy: boolean;
  /** Called with the flatten color so the preview can show it, or null. */
  onBackgroundPreview?: (color: string | null) => void;
  /** Called after each successful download (feeds the project history). */
  onExported?: (blob: Blob, format: string, fileName: string) => void;
}

/**
 * What each format can store. Every option is shown for every format; when a
 * format can't vary something, the panel says why instead of hiding it.
 */
const FORMAT_INFO: Record<
  string,
  { summary: string; lossy: boolean; alpha: boolean; dpiWhere: string }
> = {
  png: {
    summary: "Lossless · keeps transparency · best for logos, screenshots, cut-outs.",
    lossy: false,
    alpha: true,
    dpiWhere: "PNG pHYs chunk",
  },
  jpeg: {
    summary: "Lossy · no transparency · smallest for photos.",
    lossy: true,
    alpha: false,
    dpiWhere: "JPEG JFIF header",
  },
  webp: {
    summary: "Lossy · keeps transparency · usually smaller than JPEG and PNG.",
    lossy: true,
    alpha: true,
    dpiWhere: "WebP EXIF chunk",
  },
  bmp: {
    summary:
      "Uncompressed 24-bit · no transparency · large files. Encoded directly; browsers can't write BMP.",
    lossy: false,
    alpha: false,
    dpiWhere: "BMP header (pixels per metre)",
  },
};

export function ExportPanel({
  raw,
  original,
  busy,
  onBackgroundPreview,
  onExported,
}: ExportPanelProps) {
  const [format, setFormat] = useState(
    SUPPORTED_FORMATS.includes(original.format)
      ? original.format
      : original.format === "heic"
        ? "jpeg" // iPhone photo: browsers can't write HEIC, JPEG is the natural match
        : "png"
  );
  const [quality, setQuality] = useState(92);
  const [dpi, setDpi] = useState(original.dpi);
  const [background, setBackground] = useState("#ffffff");
  /** PNG/WebP only: fill transparent areas instead of keeping them. */
  const [fillBg, setFillBg] = useState(false);
  const [name, setName] = useState(original.name);
  const [saving, setSaving] = useState(false);
  const [lastSize, setLastSize] = useState<number | null>(null);

  const info = FORMAT_INFO[format] ?? FORMAT_INFO.png;
  const transparent = useMemo(() => hasTransparency(raw), [raw]);
  /** Will transparent pixels be replaced by the background colour? */
  const flattening = !info.alpha || fillBg;

  // Mirror the background onto the preview while this panel is open, so what
  // you see is what downloads.
  useEffect(() => {
    onBackgroundPreview?.(flattening ? background : null);
  }, [flattening, background, onBackgroundPreview]);
  useEffect(() => () => onBackgroundPreview?.(null), [onBackgroundPreview]);

  const handleDownload = async () => {
    setSaving(true);
    try {
      const { blob, ext } = await encodeImage(raw, {
        format,
        quality,
        // Always written: canvas re-encoding drops the source DPI otherwise
        dpi,
        background,
        flatten: info.alpha && fillBg,
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      const fileName = `${name || original.name}.${ext}`;
      a.download = fileName;
      a.click();
      URL.revokeObjectURL(url);
      setLastSize(blob.size);
      onExported?.(blob, format, fileName);
    } catch {
      alert("Failed to encode image.");
    } finally {
      setSaving(false);
    }
  };

  const note = "mt-1.5 text-[11px] text-muted leading-snug";

  return (
    <div>
      <div className="mb-4 p-3 rounded-xl bg-raised/60 border border-border-soft text-xs text-muted font-mono">
        {dimsLabel(raw.width, raw.height)}
        {lastSize !== null && ` · last export ${formatFileSize(lastSize)}`}
      </div>

      <div className="space-y-4">
        <div>
          <label className="block text-xs text-muted mb-1">File Name</label>
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={original.name}
            className="input"
          />
        </div>

        <div>
          <label className="block text-xs text-muted mb-1">Format</label>
          <select value={format} onChange={(e) => setFormat(e.target.value)} className="input">
            {SUPPORTED_FORMATS.map((f) => (
              <option key={f} value={f}>
                {f.toUpperCase()}
              </option>
            ))}
          </select>
          <p className={note}>{info.summary}</p>
        </div>

        {/* Quality */}
        <div>
          <label className="flex justify-between text-xs text-muted mb-1">
            <span>Quality</span>
            <span className="font-mono">{info.lossy ? quality : "100 · lossless"}</span>
          </label>
          <input
            type="range"
            min={1}
            max={100}
            value={info.lossy ? quality : 100}
            disabled={!info.lossy}
            onChange={(e) => setQuality(parseInt(e.target.value))}
            className="w-full disabled:opacity-40"
          />
          {!info.lossy && (
            <p className={note}>
              {format.toUpperCase()} is lossless — every pixel is stored exactly, so there is
              nothing to trade off. Pick JPEG or WebP for a smaller file.
            </p>
          )}
        </div>

        {/* DPI */}
        <div>
          <label className="block text-xs text-muted mb-1">DPI metadata</label>
          <input
            type="number"
            min={1}
            max={2400}
            value={dpi}
            onChange={(e) => setDpi(parseInt(e.target.value) || 72)}
            className="input"
          />
          <p className={note}>
            Written into the {info.dpiWhere}. Sets the print size (
            {((raw.width / dpi) * 2.54).toFixed(1)} × {((raw.height / dpi) * 2.54).toFixed(1)} cm);
            pixel data is unchanged.
          </p>
        </div>

        {/* Background */}
        <div>
          <label className="block text-xs text-muted mb-1">Background (for transparency)</label>
          {info.alpha && (
            <div className="grid grid-cols-2 gap-1 p-1 mb-2 rounded-xl bg-raised/60 border border-border-soft">
              {(
                [
                  [false, "Keep transparent"],
                  [true, "Fill with colour"],
                ] as const
              ).map(([v, label]) => (
                <button
                  key={label}
                  onClick={() => setFillBg(v)}
                  className={`text-xs py-1.5 rounded-lg transition-colors ${
                    fillBg === v
                      ? "bg-accent/15 text-foreground font-medium"
                      : "text-muted hover:text-foreground"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          <div className={`flex items-center gap-2 ${flattening ? "" : "opacity-40"}`}>
            <input
              type="color"
              value={background}
              disabled={!flattening}
              onChange={(e) => setBackground(e.target.value)}
            />
            <span className="text-[11px] text-muted font-mono">{background}</span>
            {flattening && <span className="text-[11px] text-muted">· shown in preview</span>}
          </div>
          <p className={note}>
            {!info.alpha
              ? `${format.toUpperCase()} can't store transparency, so transparent areas are filled with this colour.`
              : fillBg
                ? "Transparent areas are filled with this colour."
                : "Transparent areas stay transparent."}
            {!transparent && " This image has no transparent pixels, so it makes no difference."}
          </p>
        </div>

        <button
          onClick={handleDownload}
          disabled={saving || busy}
          className="btn-primary w-full py-2.5 disabled:opacity-40 disabled:cursor-not-allowed"
        >
          {saving ? (
            <span className="flex items-center justify-center gap-2">
              <span className="inline-block w-4 h-4 border-2 border-accent-ink border-t-transparent rounded-full animate-spin" />
              Encoding…
            </span>
          ) : (
            "Download"
          )}
        </button>
      </div>
    </div>
  );
}
