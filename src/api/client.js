/**
 * Concertina Device app – API client for the Node.js web app backend.
 * Uses the same API base (apiBase) as the web app so the mobile app can call
 * ingest, upload-video, and any other device-scoped or public endpoints.
 *
 * The app requires INTERNET permission (Android: already in AndroidManifest.xml)
 * so it can reach the backend.
 *
 * @param {{ apiBase: string, deviceId: string, secret: string }} connection – from connection URL or manual entry
 */

// A request with no answer used to leave the screen spinning for good (no
// signal underground). Long enough for a slow link, short enough to give up.
const REQUEST_TIMEOUT_MS = 20_000;

// The status rides on the error: 0 = never reached the server.
function httpError(message, status, data) {
  const err = new Error(message);
  err.status = status;
  err.data = data;
  return err;
}

function ensureNoTrailingSlash(base) {
  return (base || '').replace(/\/$/, '');
}

/**
 * @param {{ apiBase: string, deviceId: string, secret: string }} connection
 * @returns {{ request, ingest, uploadVideo, getDevice }}
 */
export function createApiClient(connection) {
  if (!connection?.apiBase || !connection?.deviceId || !connection?.secret) {
    throw new Error('API client requires connection with apiBase, deviceId, and secret.');
  }

  const base = ensureNoTrailingSlash(connection.apiBase);
  const { deviceId, secret } = connection;

  /**
   * Generic request to the Concertina backend (same API as the web app).
   * Use for any endpoint; for device-scoped endpoints that need the secret, pass it in body or headers as required.
   *
   * @param {'GET'|'POST'|'PUT'|'PATCH'|'DELETE'} method
   * @param {string} path – e.g. '/api/devices/123' (no leading slash on base; path can start with /)
   * @param {{ body?: object | FormData, headers?: Record<string, string> }} [options]
   */
  async function request(method, path, options = {}) {
    const url = path.startsWith('http') ? path : `${base}${path.startsWith('/') ? path : '/' + path}`;
    const headers = { 'X-Device-Secret': secret, ...options.headers };
    let body = options.body;
    if (body && typeof body === 'object' && !(body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(body);
    }
    // AbortController + timer rather than AbortSignal.timeout, which older
    // Android WebViews on field tablets lack.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? REQUEST_TIMEOUT_MS);
    let res;
    try {
      res = await fetch(url, { method, headers, body, signal: controller.signal });
    } catch (e) {
      throw httpError(e.name === 'AbortError' ? 'The server did not answer in time' : 'No connection to the server', 0);
    } finally {
      clearTimeout(timer);
    }
    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { message: text };
    }
    if (!res.ok) throw httpError(data.message || data.error || `HTTP ${res.status}`, res.status, data);
    return data;
  }

  /**
   * POST /api/devices/:id/ingest – send device info (battery, signal, status, serial, model, etc.).
   * Same endpoint the web app backend exposes; keeps device status online and stores reported data.
   */
  async function ingest(payload = {}) {
    return request('POST', `/api/devices/${encodeURIComponent(deviceId)}/ingest`, {
      body: { deviceSecret: secret, ...payload },
    });
  }

  /**
   * POST /api/devices/:id/upload-video – upload a video file (FormData with 'video' and deviceSecret).
   * Same endpoint as the web app; optional projectId in form.
   * @param {File} file
   * @param {string|null} [projectId]
   * @param {{ onProgress?: (percent: number) => void }} [options]
   */
  async function uploadVideo(file, projectId = null, options = {}) {
    const form = new FormData();
    form.append('video', file);
    form.append('deviceSecret', secret);
    if (projectId) form.append('projectId', projectId);
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const url = `${base}/api/devices/${encodeURIComponent(deviceId)}/upload-video`;
      xhr.open('POST', url);
      // Lets the server reject a bad secret before the video is transferred.
      xhr.setRequestHeader('X-Device-Secret', secret);
      if (options.onProgress) {
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) options.onProgress(Math.round((e.loaded / e.total) * 100));
        };
      }
      xhr.onload = () => {
        try {
          const data = JSON.parse(xhr.responseText || '{}');
          if (xhr.status >= 200 && xhr.status < 300) resolve(data);
          else reject(httpError(data.message || data.error || `HTTP ${xhr.status}`, xhr.status, data));
        } catch {
          reject(httpError('Invalid server response', xhr.status));
        }
      };
      xhr.onerror = () => reject(httpError('Network error during upload', 0));
      xhr.ontimeout = () => reject(httpError('Upload timed out', 0));
      xhr.timeout = 5 * 60 * 1000;
      xhr.send(form);
    });
  }

  /**
   * GET /api/devices/:id – fetch current device (if backend allows; may require auth).
   * Use this to check device details from the same API the web app uses.
   */
  async function getDevice() {
    return request('GET', `/api/devices/${encodeURIComponent(deviceId)}`);
  }

  /**
   * GET /api/devices/:id/projects – fetch projects assigned to this device's operator.
   * Returns projects that can be linked to uploaded videos.
   */
  async function getProjects() {
    try {
      const data = await request('GET', `/api/devices/${encodeURIComponent(deviceId)}/projects`);
      return data?.data || data?.projects || [];
    } catch {
      return [];
    }
  }

  return { request, ingest, uploadVideo, getDevice, getProjects };
}
