// Videos waiting to upload. Each one is kept in IndexedDB, file and all, so a
// video picked underground survives the app being closed and uploads by
// itself once the tablet is back in signal. Every retry sends the same upload
// id, and the server stores a repeat once.

const DB_NAME = 'concertina-uploads';
const STORE = 'queue';
// Waits between attempts after a failure that may clear up (no signal, a
// server error); the last one repeats.
const RETRY_STEPS_MS = [30_000, 2 * 60_000, 5 * 60_000, 15 * 60_000];
// The device's secret was refused: nothing will upload until it is replaced.
const BLOCKING = new Set([401, 404]);
// The server rejected the file itself; retrying would get the same answer.
const PERMANENT = new Set([400, 413, 415, 422]);

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function withStore(mode, run) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = run(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req?.result);
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

const newUploadId = () =>
  globalThis.crypto?.randomUUID?.() ??
  Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

export async function addToQueue({ file, projectId }) {
  const item = {
    id: newUploadId(),
    file,
    name: file.name,
    size: file.size,
    projectId: projectId || null,
    addedAt: Date.now(),
    attempts: 0,
    nextAt: 0,
    state: 'waiting', // waiting | failed | blocked
    error: '',
  };
  await withStore('readwrite', (s) => s.put(item));
  return item;
}

export async function listQueue() {
  const items = (await withStore('readonly', (s) => s.getAll())) || [];
  return items.sort((a, b) => a.addedAt - b.addedAt);
}

export const removeFromQueue = (id) => withStore('readwrite', (s) => s.delete(id));

async function patch(id, changes) {
  const item = await withStore('readonly', (s) => s.get(id));
  if (item) await withStore('readwrite', (s) => s.put({ ...item, ...changes }));
}

/** Try a failed or waiting video again straight away. */
export const retryNow = (id) => patch(id, { state: 'waiting', nextAt: 0, error: '' });

/** Once the device has a new secret, everything held back by the old one may go. */
export async function unblockAll() {
  for (const item of await listQueue()) if (item.state === 'blocked') await retryNow(item.id);
}

let running = false;

/**
 * Upload every video that is due, oldest first. Stops at the first failure
 * that will hit the next video too (no signal, server down, secret refused).
 * `now`: the connection just came back, so skip the backoff waits.
 */
export async function runQueue(api, { onProgress, onChange, now = false } = {}) {
  if (running) return;
  running = true;
  try {
    for (const item of await listQueue()) {
      if (item.state !== 'waiting' || (!now && item.nextAt > Date.now())) continue;
      onProgress?.(item.id, 0);
      try {
        await api.uploadVideo(item.file, item.projectId, { uploadId: item.id, onProgress: (pct) => onProgress?.(item.id, pct) });
        await removeFromQueue(item.id);
        onChange?.();
      } catch (e) {
        const status = e.status ?? 0;
        if (BLOCKING.has(status)) {
          await patch(item.id, { state: 'blocked', error: 'Device secret no longer valid — scan the new QR' });
          onChange?.();
          return;
        }
        if (PERMANENT.has(status)) {
          await patch(item.id, { state: 'failed', error: e.message || 'Rejected by the server' });
          onChange?.();
          continue;
        }
        const attempts = item.attempts + 1;
        const wait = RETRY_STEPS_MS[Math.min(attempts, RETRY_STEPS_MS.length) - 1];
        await patch(item.id, { attempts, nextAt: Date.now() + wait, error: e.message || 'Upload failed' });
        onChange?.();
        return;
      } finally {
        onProgress?.(item.id, null);
      }
    }
  } finally {
    running = false;
  }
}
