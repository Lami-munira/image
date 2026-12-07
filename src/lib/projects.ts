/**
 * Project history — every image you open, persisted across reloads.
 *
 * Each project keeps the ORIGINAL upload ("before") and the LAST SAVED export
 * ("after"), plus small thumbnails for the list. Stored in IndexedDB, so it
 * stays on this device: nothing is uploaded. The newest MAX_PROJECTS are kept.
 *
 * The in-session edit trail (last 10 edits) lives in history.ts; this is the
 * longer-lived layer above it.
 */

import { decodeHeic } from "./heic";

export const MAX_PROJECTS = 30;
const DB_NAME = "image-studio";
const STORE = "projects";
const THUMB_BOX = 96;

export interface SavedImage {
  blob: Blob;
  thumb: Blob;
  width: number;
  height: number;
  format: string;
  size: number;
}

export interface ProjectRecord {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  original: SavedImage;
  /** Most recent download; undefined until the first export. */
  lastSaved?: SavedImage & { savedAt: number; fileName: string };
  exportCount: number;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") return reject(new Error("IndexedDB unavailable"));
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: "id" }).createIndex("updatedAt", "updatedAt");
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T> | void
): Promise<T | undefined> {
  const db = await openDb();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const req = fn(t.objectStore(STORE));
      let result: T | undefined;
      if (req) req.onsuccess = () => (result = req.result);
      t.oncomplete = () => resolve(result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  } finally {
    db.close();
  }
}

async function makeThumb(blob: Blob): Promise<{ thumb: Blob; width: number; height: number }> {
  // createImageBitmap can't read HEIC outside Safari — fall back to the WASM decoder
  const bmp: CanvasImageSource & { width: number; height: number; close?: () => void } =
    await createImageBitmap(blob).catch(async () => {
      const img = await decodeHeic(blob);
      return Object.assign(img, { width: img.naturalWidth, height: img.naturalHeight });
    });
  const scale = Math.min(1, THUMB_BOX / Math.max(bmp.width, bmp.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bmp.width * scale));
  canvas.height = Math.max(1, Math.round(bmp.height * scale));
  const ctx = canvas.getContext("2d")!;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  const { width, height } = bmp;
  bmp.close?.();
  const thumb = await new Promise<Blob>((res) =>
    canvas.toBlob((b) => res(b ?? new Blob()), "image/png")
  );
  return { thumb, width, height };
}

async function toSaved(blob: Blob, format: string): Promise<SavedImage> {
  const { thumb, width, height } = await makeThumb(blob);
  return { blob, thumb, width, height, format, size: blob.size };
}

export async function listProjects(): Promise<ProjectRecord[]> {
  const all = (await tx<ProjectRecord[]>("readonly", (s) => s.getAll())) ?? [];
  return all.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function getProject(id: string): Promise<ProjectRecord | undefined> {
  return tx<ProjectRecord>("readonly", (s) => s.get(id));
}

/** Record a newly opened upload; trims the oldest projects past MAX_PROJECTS. */
export async function createProject(file: File, name: string, format: string): Promise<string> {
  const id =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const now = Date.now();
  const record: ProjectRecord = {
    id,
    name,
    createdAt: now,
    updatedAt: now,
    original: await toSaved(file, format),
    exportCount: 0,
  };
  await tx("readwrite", (s) => s.put(record));

  const all = await listProjects();
  const stale = all.slice(MAX_PROJECTS);
  if (stale.length) await tx("readwrite", (s) => stale.forEach((p) => s.delete(p.id)));
  return id;
}

/** Replace the project's "last saved" image with a fresh export. */
export async function saveExport(
  id: string,
  blob: Blob,
  format: string,
  fileName: string
): Promise<void> {
  const rec = await getProject(id);
  if (!rec) return;
  const now = Date.now();
  rec.lastSaved = { ...(await toSaved(blob, format)), savedAt: now, fileName };
  rec.exportCount += 1;
  rec.updatedAt = now;
  await tx("readwrite", (s) => s.put(rec));
}

/** Bump a project to the top of the list when it's reopened. */
export async function touchProject(id: string): Promise<void> {
  const rec = await getProject(id);
  if (!rec) return;
  rec.updatedAt = Date.now();
  await tx("readwrite", (s) => s.put(rec));
}

export async function deleteProject(id: string): Promise<void> {
  await tx("readwrite", (s) => s.delete(id));
}

export async function clearProjects(): Promise<void> {
  await tx("readwrite", (s) => s.clear());
}

/** Rebuild a File from a stored image so it can be fed back into the editor. */
export function savedToFile(img: SavedImage, name: string): File {
  const ext = img.format === "jpeg" ? "jpg" : img.format;
  const type = img.blob.type || `image/${img.format}`;
  return new File([img.blob], `${name}.${ext}`, { type });
}
