"use client";

import { useEffect, useRef, useState } from "react";
import type { RawImage } from "@/lib/image-utils";
import {
  DEFAULT_ADJUST,
  FILTERS,
  applyAdjust,
  describeAdjust,
  isIdentity,
  type AdjustParams,
} from "@/lib/adjust";
import { downscaleFast } from "@/lib/resample";

const PREVIEW_MAX = 560; // downscaled working copy used for the live preview
const DEBOUNCE_MS = 100;

type NumericKey = Exclude<keyof AdjustParams, "filter">;

interface SliderDef {
  key: NumericKey;
  label: string;
  min: number;
  max: number;
  step: number;
  format: (v: number) => string;
}

const signed = (v: number, d = 0) => (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(d);

const SLIDERS: SliderDef[] = [
  {
    key: "brightness",
    label: "Brightness",
    min: -100,
    max: 100,
    step: 1,
    format: (v) => signed(v),
  },
  { key: "contrast", label: "Contrast", min: -100, max: 100, step: 1, format: (v) => signed(v) },
  { key: "exposure", label: "Exposure", min: -2, max: 2, step: 0.05, format: (v) => signed(v, 2) },
  { key: "gamma", label: "Gamma", min: 0.2, max: 3, step: 0.05, format: (v) => v.toFixed(2) },
  {
    key: "saturation",
    label: "Saturation",
    min: -100,
    max: 100,
    step: 1,
    format: (v) => signed(v),
  },
  { key: "hue", label: "Hue", min: -180, max: 180, step: 1, format: (v) => `${signed(v)}°` },
  {
    key: "temperature",
    label: "Temperature",
    min: -100,
    max: 100,
    step: 1,
    format: (v) => signed(v),
  },
];

interface AdjustPanelProps {
  raw: RawImage;
  busy: boolean;
  onApply: (p: AdjustParams, label: string) => void;
}

export function AdjustPanel({ raw, busy, onApply }: AdjustPanelProps) {
  const [params, setParams] = useState<AdjustParams>(DEFAULT_ADJUST);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // downscaled copy is cached per source image so slider drags only re-run the math
  const smallRef = useRef<{ src: RawImage; small: RawImage; scale: number } | null>(null);

  useEffect(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      let cached = smallRef.current;
      if (!cached || cached.src !== raw) {
        const scale = Math.min(1, PREVIEW_MAX / Math.max(raw.width, raw.height));
        const pw = Math.max(1, Math.round(raw.width * scale));
        const ph = Math.max(1, Math.round(raw.height * scale));
        cached = { src: raw, small: downscaleFast(raw, pw, ph), scale };
        smallRef.current = cached;
      }
      // pixelate block size is in image pixels: scale it down to match the preview
      const out = applyAdjust(cached.small, params, { pixelScale: cached.scale });
      canvas.width = out.width;
      canvas.height = out.height;
      const ctx = canvas.getContext("2d");
      if (ctx) ctx.putImageData(new ImageData(out.data, out.width, out.height), 0, 0);
    }, DEBOUNCE_MS);
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [raw, params]);

  const set = <K extends keyof AdjustParams>(key: K, value: AdjustParams[K]) =>
    setParams((p) => ({ ...p, [key]: value }));

  const pickFilter = (id: AdjustParams["filter"]) => {
    const info = FILTERS.find((f) => f.id === id)!;
    setParams((p) => ({ ...p, filter: id, amount: info.defaultAmount }));
  };

  const activeFilter = FILTERS.find((f) => f.id === params.filter)!;
  const identity = isIdentity(params);

  const apply = () => {
    onApply(params, describeAdjust(params));
    setParams(DEFAULT_ADJUST);
  };

  return (
    <div>
      <p className="text-xs text-muted leading-snug mb-3">
        Point ops are baked into one 256-entry lookup table per channel; saturation and hue are a
        single YIQ matrix. Double-click a slider to reset it.
      </p>

      <div className="space-y-2">
        {SLIDERS.map((s) => {
          const value = params[s.key];
          return (
            <div key={s.key} onDoubleClick={() => set(s.key, DEFAULT_ADJUST[s.key])}>
              <div className="flex items-center justify-between text-xs">
                <span className="text-muted">{s.label}</span>
                <span className="font-mono">{s.format(value)}</span>
              </div>
              <input
                type="range"
                min={s.min}
                max={s.max}
                step={s.step}
                value={value}
                onChange={(e) => set(s.key, parseFloat(e.target.value))}
                className="w-full"
              />
            </div>
          );
        })}
      </div>

      <p className="text-xs text-muted mt-4 mb-1">Filter</p>
      <div className="grid grid-cols-3 gap-1.5">
        {FILTERS.map((f) => (
          <button
            key={f.id}
            type="button"
            onClick={() => pickFilter(f.id)}
            className={`btn-ghost text-xs px-1.5 py-1 border ${
              params.filter === f.id ? "border-border-soft bg-raised" : "border-transparent"
            }`}
          >
            {f.label}
          </button>
        ))}
      </div>

      {activeFilter.usesAmount && (
        <div className="mt-3" onDoubleClick={() => set("amount", activeFilter.defaultAmount)}>
          <div className="flex items-center justify-between text-xs">
            <span className="text-muted">{activeFilter.amountLabel}</span>
            <span className="font-mono">
              {params.filter === "threshold" && params.amount === 0
                ? "auto"
                : Math.round(params.amount)}
            </span>
          </div>
          <input
            type="range"
            min={0}
            max={100}
            step={1}
            value={params.amount}
            onChange={(e) => set("amount", parseFloat(e.target.value))}
            className="w-full"
          />
        </div>
      )}

      <canvas
        ref={canvasRef}
        className="mt-3 w-full rounded-xl border border-border-soft bg-background"
      />
      <p className="mt-1 text-[10px] text-muted">Live preview (downscaled copy)</p>

      <div className="mt-4 flex gap-2">
        <button
          type="button"
          onClick={() => setParams(DEFAULT_ADJUST)}
          className="btn-ghost flex-1"
        >
          Reset
        </button>
        <button
          type="button"
          onClick={apply}
          disabled={identity || busy}
          className="btn-primary flex-1 disabled:opacity-40 disabled:cursor-not-allowed"
        >
          {busy ? "Processing…" : "Apply"}
        </button>
      </div>
    </div>
  );
}
