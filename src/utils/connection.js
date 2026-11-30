export function parseConnectionUrl(input) {
  const s = (input || '').trim();
  if (!s) return null;
  try {
    const url = s.startsWith('http')
      ? new URL(s)
      : new URL('https://dummy?' + s.replace(/^[?&]/, '?'));
    const deviceId = url.searchParams.get('deviceId');
    const secret = url.searchParams.get('secret');
    const apiBase = url.searchParams.get('apiBase') || (s.startsWith('http') ? url.origin : '');
    // No server address means no usable connection: "localhost" on a tablet
    // is the tablet itself.
    const base = apiBase || import.meta.env.VITE_DEFAULT_API_BASE;
    if (!deviceId || !secret || !base) return null;
    return { deviceId, secret, apiBase: base };
  } catch (_) {
    return null;
  }
}

const STORAGE_KEY = 'concertina.connection';

// Remembered so the QR code is scanned once per device, not on every launch.
export function loadSavedConnection() {
  try {
    const c = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    return c?.deviceId && c?.secret && c?.apiBase ? c : null;
  } catch {
    return null;
  }
}

export function saveConnection({ deviceId, secret, apiBase }) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ deviceId, secret, apiBase }));
  } catch {
    /* storage unavailable — the app still works for this session */
  }
}

export function clearSavedConnection() {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* nothing to clear */
  }
}

const PROJECTS_KEY = 'concertina.projects';

// The last project list, for picking a project where there is no signal.
export function loadSavedProjects() {
  try {
    const list = JSON.parse(localStorage.getItem(PROJECTS_KEY) || '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function saveProjects(list) {
  try {
    localStorage.setItem(PROJECTS_KEY, JSON.stringify(list.slice(0, 200)));
  } catch {
    /* storage full or unavailable */
  }
}
