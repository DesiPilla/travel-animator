// Per-stop photos. Images are downscaled on import, stored as JPEG blobs in IndexedDB
// (localStorage is far too small for images) and kept decoded in memory as ImageBitmaps
// so the renderer can draw them synchronously, frame by frame.

const DB_NAME = 'travel-animator-photos';
const STORE = 'photos';
const MAX_SIDE = 2048; // long side after import; plenty for a 1080p video
const JPEG_QUALITY = 0.9;

const blobs = new Map(); // id -> Blob
const bitmaps = new Map(); // id -> ImageBitmap
const thumbs = new Map(); // id -> object URL (for the sidebar)

let dbPromise = null;
function db() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function tx(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(STORE, mode);
    const store = t.objectStore(STORE);
    const out = fn(store);
    t.oncomplete = () => resolve(out?.result);
    t.onerror = () => reject(t.error);
  });
}

const newId = () => `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

async function remember(id, blob) {
  blobs.set(id, blob);
  bitmaps.set(id, await createImageBitmap(blob));
  thumbs.set(id, URL.createObjectURL(blob));
}

/** Decode, downscale and store an image file. Returns the new photo id. */
export async function addPhotoFile(file) {
  let bmp;
  try {
    bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    throw new Error(`${file.name}: this browser can't read that image format (try JPEG or PNG)`);
  }
  const k = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * k));
  const h = Math.max(1, Math.round(bmp.height * k));
  const c = new OffscreenCanvas(w, h);
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close();
  const blob = await c.convertToBlob({ type: 'image/jpeg', quality: JPEG_QUALITY });
  const id = newId();
  await tx('readwrite', (s) => s.put(blob, id));
  await remember(id, blob);
  return id;
}

/** Load the given ids from IndexedDB into memory (missing ones are ignored). */
export async function loadPhotos(ids) {
  const todo = [...new Set(ids)].filter((id) => !bitmaps.has(id));
  await Promise.all(todo.map(async (id) => {
    const blob = await tx('readonly', (s) => s.get(id));
    if (blob) await remember(id, blob);
  }));
}

/** Delete stored photos that no longer belong to any stop. */
export async function prunePhotos(keepIds) {
  const keep = new Set(keepIds);
  const all = await tx('readonly', (s) => s.getAllKeys());
  const drop = (all || []).filter((id) => !keep.has(id));
  if (!drop.length) return;
  await tx('readwrite', (s) => { drop.forEach((id) => s.delete(id)); });
  drop.forEach(forget);
}

function forget(id) {
  bitmaps.get(id)?.close();
  bitmaps.delete(id);
  blobs.delete(id);
  if (thumbs.has(id)) URL.revokeObjectURL(thumbs.get(id));
  thumbs.delete(id);
}

export const photoBitmap = (id) => bitmaps.get(id) || null;
export const photoThumb = (id) => thumbs.get(id) || null;

const blobToDataUrl = (blob) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(r.result);
  r.onerror = () => reject(r.error);
  r.readAsDataURL(blob);
});

/** { id: dataURL } for embedding photos in a saved trip file. */
export async function exportPhotos(ids) {
  const out = {};
  for (const id of new Set(ids)) {
    const blob = blobs.get(id);
    if (blob) out[id] = await blobToDataUrl(blob);
  }
  return out;
}

/** Store photos embedded in a loaded trip file. */
export async function importPhotos(map) {
  for (const [id, url] of Object.entries(map || {})) {
    if (typeof url !== 'string' || !url.startsWith('data:image/')) continue;
    const blob = await (await fetch(url)).blob();
    await tx('readwrite', (s) => s.put(blob, id));
    if (bitmaps.has(id)) forget(id);
    await remember(id, blob);
  }
}
