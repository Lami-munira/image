"use client";

import { useEffect, useMemo, useState } from "react";
import { aspectLabel, formatFileSize } from "@/lib/image-utils";
import {
  MAX_PROJECTS,
  clearProjects,
  deleteProject,
  listProjects,
  type ProjectRecord,
  type SavedImage,
} from "@/lib/projects";

/**
 * Project history across sessions: each image you've opened, shown as
 * ORIGINAL → LAST SAVED. Reopen either one to keep editing, re-download the
 * last export, or delete. Stored locally in IndexedDB.
 */

interface ProjectsPanelProps {
  currentId: string | null;
  /** Bump to reload the list (e.g. after an export). */
  refreshKey: number;
  busy: boolean;
  onOpen: (project: ProjectRecord, which: "original" | "saved") => void;
}

function timeAgo(t: number): string {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}d ago`;
  return new Date(t).toLocaleDateString();
}

function BlobThumb({ img, label }: { img?: SavedImage; label: string }) {
  const url = useMemo(() => (img ? URL.createObjectURL(img.thumb) : null), [img]);
  useEffect(() => () => void (url && URL.revokeObjectURL(url)), [url]);
  return (
    <div className="flex flex-col items-center gap-0.5 shrink-0">
      {url ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={url}
          alt={label}
          className="w-11 h-11 object-contain rounded-lg border border-border-soft checker"
        />
      ) : (
        <div className="w-11 h-11 rounded-lg border border-dashed border-border flex items-center justify-center text-[9px] text-muted text-center leading-tight">
          not
          <br />
          saved
        </div>
      )}
      <span className="text-[9px] text-muted uppercase tracking-wide">{label}</span>
    </div>
  );
}

export function ProjectsPanel({ currentId, refreshKey, busy, onOpen }: ProjectsPanelProps) {
  const [projects, setProjects] = useState<ProjectRecord[] | null>(null);
  const [error, setError] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let alive = true;
    listProjects()
      .then((p) => alive && setProjects(p))
      .catch(() => alive && setError(true));
    return () => {
      alive = false;
    };
  }, [refreshKey, reload]);

  const download = (p: ProjectRecord) => {
    if (!p.lastSaved) return;
    const url = URL.createObjectURL(p.lastSaved.blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = p.lastSaved.fileName;
    a.click();
    URL.revokeObjectURL(url);
  };

  const remove = async (p: ProjectRecord) => {
    if (!confirm(`Remove "${p.name}" from project history?`)) return;
    await deleteProject(p.id);
    setReload((r) => r + 1);
  };

  const clearAll = async () => {
    if (!confirm("Clear the whole project history? This can't be undone.")) return;
    await clearProjects();
    setReload((r) => r + 1);
  };

  if (error)
    return (
      <p className="text-xs text-muted">
        Project history needs browser storage (IndexedDB), which isn&apos;t available here — e.g. in
        some private-browsing modes.
      </p>
    );
  if (!projects) return <p className="text-xs text-muted">Loading…</p>;

  return (
    <div>
      <p className="text-xs text-muted leading-snug mb-4">
        Every image you&apos;ve opened, as <b>original → last saved</b> (your latest download). Kept
        on this device only — the newest {MAX_PROJECTS} are remembered.
      </p>

      {projects.length === 0 && <p className="text-xs text-muted italic">No projects yet.</p>}

      <div className="space-y-1.5">
        {projects.map((p) => {
          const isCurrent = p.id === currentId;
          const o = p.original;
          const s = p.lastSaved;
          return (
            <div
              key={p.id}
              className={`p-2 rounded-xl border ${
                isCurrent ? "border-accent/50 bg-accent/10" : "border-border-soft"
              }`}
            >
              <div className="flex items-center gap-2">
                <BlobThumb img={o} label="before" />
                <span className="text-muted text-xs -mt-3">→</span>
                <BlobThumb img={s} label="saved" />
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-medium truncate" title={p.name}>
                    {p.name}
                  </p>
                  <p className="text-[10px] text-muted font-mono leading-snug">
                    {o.width}×{o.height} {o.format.toUpperCase()} · {formatFileSize(o.size)}
                  </p>
                  {s ? (
                    <p className="text-[10px] text-muted font-mono leading-snug">
                      → {s.width}×{s.height} {s.format.toUpperCase()} · {formatFileSize(s.size)} ·{" "}
                      {aspectLabel(s.width, s.height)}
                    </p>
                  ) : (
                    <p className="text-[10px] text-muted leading-snug">not exported yet</p>
                  )}
                  <p className="text-[10px] text-muted/80 leading-snug">
                    opened {timeAgo(p.createdAt)}
                    {s && ` · saved ${timeAgo(s.savedAt)} · ${p.exportCount}×`}
                  </p>
                </div>
                {isCurrent && (
                  <span className="text-[10px] font-medium text-accent border border-accent/50 bg-accent/10 rounded-full px-2 py-0.5 shrink-0 self-start">
                    Open
                  </span>
                )}
              </div>

              <div className="mt-2 flex flex-wrap gap-1">
                <button
                  disabled={busy}
                  onClick={() => onOpen(p, "original")}
                  className="btn-ghost px-2 py-0.5 text-[10px]"
                  title="Start again from the untouched upload"
                >
                  Open original
                </button>
                {s && (
                  <>
                    <button
                      disabled={busy}
                      onClick={() => onOpen(p, "saved")}
                      className="btn-ghost px-2 py-0.5 text-[10px]"
                      title="Keep editing from the last downloaded version"
                    >
                      Continue from saved
                    </button>
                    <button
                      onClick={() => download(p)}
                      className="btn-ghost px-2 py-0.5 text-[10px]"
                    >
                      ↓ Download saved
                    </button>
                  </>
                )}
                <button
                  onClick={() => remove(p)}
                  className="btn-ghost danger px-2 py-0.5 text-[10px] ml-auto"
                >
                  Delete
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {projects.length > 0 && (
        <button onClick={clearAll} className="btn-ghost danger w-full mt-3 text-[11px]">
          Clear project history
        </button>
      )}
    </div>
  );
}
