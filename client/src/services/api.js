/**
 * API Service — Axios client + Async SSE extraction for backend
 */
import axios from 'axios';

const CONFIGURED_API_ORIGIN = (import.meta?.env?.VITE_API_URL || '').replace(/\/+$/, '');
export const LOCAL_ENGINE_ORIGIN = (import.meta?.env?.VITE_LOCAL_ENGINE_URL || 'http://localhost:3001').replace(/\/+$/, '');
const ENGINE_PREF_KEY = 'vidslides_engine';

let apiOrigin = CONFIGURED_API_ORIGIN;

const api = axios.create({
  baseURL: `${apiOrigin}/api`,
  timeout: 600000, // 10 min fallback timeout
  headers: { 'Content-Type': 'application/json' },
});

export function getApiOrigin() {
  return apiOrigin;
}

function setApiOrigin(origin) {
  apiOrigin = origin;
  api.defaults.baseURL = `${apiOrigin}/api`;
}

function isServedFromLocalhost() {
  if (typeof window === 'undefined') return false;
  return ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);
}

/**
 * True when this page talks to a cloud backend and could instead use a VidSlides engine
 * running on the user's own machine (home IP + local CPU: no YouTube bot checks, no queue).
 */
export function canUseLocalEngine() {
  return !isServedFromLocalhost();
}

export function getEnginePreference() {
  try {
    return localStorage.getItem(ENGINE_PREF_KEY) === 'local' ? 'local' : 'cloud';
  } catch {
    return 'cloud';
  }
}

async function probeHealth(origin, timeoutMs = 1500) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${origin}/api/health`, { signal: ctrl.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve which backend to use. Probing localhost is opt-in: browsers ask the user for
 * local-network permission, so it only happens after they choose "Local engine".
 * Returns { mode: 'local' | 'cloud', origin, available }.
 */
export async function initEngine(preference = getEnginePreference()) {
  if (canUseLocalEngine()) {
    try { localStorage.setItem(ENGINE_PREF_KEY, preference); } catch { /* ignore */ }
    if (preference === 'local') {
      const health = await probeHealth(LOCAL_ENGINE_ORIGIN);
      if (health?.status === 'ok') {
        setApiOrigin(LOCAL_ENGINE_ORIGIN);
        return { mode: 'local', origin: LOCAL_ENGINE_ORIGIN, localUnavailable: false };
      }
      setApiOrigin(CONFIGURED_API_ORIGIN);
      const fallback = await probeHealth(CONFIGURED_API_ORIGIN, 4000);
      return { mode: fallback?.engine === 'local' ? 'local' : 'cloud', origin: CONFIGURED_API_ORIGIN, localUnavailable: true };
    }
  }
  setApiOrigin(CONFIGURED_API_ORIGIN);
  const health = await probeHealth(CONFIGURED_API_ORIGIN, 4000);
  return { mode: health?.engine === 'local' ? 'local' : 'cloud', origin: CONFIGURED_API_ORIGIN, localUnavailable: false };
}

export function resolveAssetUrl(assetPath) {
  if (!assetPath || typeof assetPath !== 'string') return assetPath;
  if (assetPath.startsWith('http://') || assetPath.startsWith('https://')) return assetPath;
  if (assetPath.startsWith('/') && apiOrigin) {
    return `${apiOrigin}${assetPath}`;
  }
  return assetPath;
}

function isTransientProxyError(err) {
  if (err?.code === 'ECONNABORTED') return false;
  if (!err?.response) return true;
  return err.response.status >= 500 && !err.response.data?.error;
}

function unreachableMessage() {
  if (apiOrigin === LOCAL_ENGINE_ORIGIN || (!apiOrigin && isServedFromLocalhost())) {
    return 'The VidSlides engine on this computer is not running. Start it from the project folder with "npm run dev" (or open the desktop app), then retry.';
  }
  return 'The VidSlides server is unreachable or waking up (free hosting sleeps when idle). Wait ~30 seconds and retry.';
}

api.interceptors.response.use(
  (response) => response,
  (err) => {
    if (isTransientProxyError(err)) {
      err.message = unreachableMessage();
    }
    return Promise.reject(err);
  }
);

async function postWithTransientRetry(url, payload, maxAttempts = 3) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const { data } = await api.post(url, payload);
      return data;
    } catch (err) {
      if (attempt === maxAttempts || !isTransientProxyError(err)) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 1500 * attempt));
    }
  }
}

/**
 * Extract a human-readable message from an axios error (JSON or Blob bodies).
 */
export async function getErrorMessage(err, fallback = 'Request failed') {
  const data = err?.response?.data;
  if (data instanceof Blob) {
    try {
      const parsed = JSON.parse(await data.text());
      return parsed?.error?.message || fallback;
    } catch {
      return fallback;
    }
  }
  return data?.error?.message || err?.message || fallback;
}

/**
 * Pre-flight: Get video metadata instantly (no download)
 * Retries briefly if backend/proxy resets connection during dev server startup or restart
 */
export async function preflightVideo(videoUrl, options = undefined) {
  return postWithTransientRetry('/preflight', options ? { videoUrl, options } : { videoUrl });
}

/**
 * Legacy sync extract endpoint (kept for direct callers)
 */
export async function extractSlides(videoUrl, options = undefined) {
  const { data } = await api.post('/extract-slides', options ? { videoUrl, options } : { videoUrl });
  return data;
}

/**
 * Subscribe to a server job over SSE with a polling fallback.
 * `onUpdate(job)` receives every snapshot; resolves/rejects via `isDone(job)` → 'resolve' | 'reject' | null.
 */
function followJob(statusPath, resultPath, onUpdate, isDone) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let es = null;
    let pollTimer = null;

    const cleanup = () => {
      if (es) {
        try { es.close(); } catch { /* ignore */ }
        es = null;
      }
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    };

    const handle = (job) => {
      if (settled || !job) return;
      onUpdate?.(job);
      const verdict = isDone(job);
      if (verdict === 'resolve') {
        settled = true;
        cleanup();
        resolve(job);
      } else if (verdict === 'reject') {
        settled = true;
        cleanup();
        reject(new Error(job.error || 'Job failed'));
      }
    };

    const startPolling = () => {
      if (pollTimer || settled) return;
      const pollOnce = async () => {
        if (settled) return;
        try {
          const { data } = await api.get(resultPath);
          handle(data?.data);
        } catch (err) {
          if (err?.response?.status === 404 || !isTransientProxyError(err)) {
            if (!settled) {
              settled = true;
              cleanup();
              reject(new Error(err.response?.data?.error?.message || err.message || 'Job failed'));
            }
          }
        }
      };
      pollOnce();
      pollTimer = setInterval(pollOnce, 2000);
    };

    if (typeof EventSource !== 'undefined') {
      es = new EventSource(`${apiOrigin}/api${statusPath}`);
      es.addEventListener('status', (ev) => {
        try {
          handle(JSON.parse(ev.data));
        } catch { /* ignore malformed frame */ }
      });
      es.onerror = () => {
        if (settled) return;
        if (es) {
          try { es.close(); } catch { /* ignore */ }
          es = null;
        }
        startPolling();
      };
    } else {
      startPolling();
    }
  });
}

/**
 * Async slide extraction via /api/extract/start + SSE /status with polling fallback.
 * Streams progress, remote logs, and incremental partialSlides live to onProgress.
 */
export async function extractSlidesWithProgress(videoUrl, onProgress, options = undefined) {
  const payload = options ? { videoUrl, options } : { videoUrl };
  const startData = await postWithTransientRetry('/extract/start', payload);

  if (startData.cached && startData.result) {
    return {
      success: true,
      cached: true,
      ...startData.result,
    };
  }

  const job = await followJob(
    `/extract/${startData.jobId}/status`,
    `/extract/${startData.jobId}/result`,
    (j) => {
      if (typeof onProgress === 'function' && (j.progress || j.partialSlides || j.logs)) onProgress(j);
    },
    (j) => {
      if (j.status === 'finished' && j.result) return 'resolve';
      if (j.status === 'error') return 'reject';
      return null;
    }
  );
  return { success: true, cached: Boolean(job.cached), ...job.result };
}

/**
 * Capture a single frame on demand at timestampSeconds (for Timeline / Press C).
 */
export async function captureFrame(videoUrl, timestampSeconds, quality = 720) {
  const { data } = await api.post('/capture-frame', { videoUrl, timestampSeconds, quality });
  return data;
}

/**
 * Fetch timestamped captions/transcript for a YouTube video.
 */
export async function fetchTranscript(videoUrl) {
  const { data } = await api.post('/transcript', { videoUrl });
  return data;
}

async function downloadBlob(path, body, filename) {
  const response = await api.post(path, body, { responseType: 'blob' });
  const url = window.URL.createObjectURL(new Blob([response.data]));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => window.URL.revokeObjectURL(url), 1000);
}

/**
 * Download slides as PDF
 */
export async function exportPdf(videoId, title, slides) {
  await downloadBlob('/export/pdf', { videoId, title, slides }, `${sanitize(title)}_slides.pdf`);
}

/**
 * Download slides as PPT
 */
export async function exportPpt(videoId, title, slides) {
  await downloadBlob('/export/ppt', { videoId, title, slides }, `${sanitize(title)}_slides.pptx`);
}

// ── Video downloader ───────────────────────────────────

export async function getDownloadInfo(url) {
  const data = await postWithTransientRetry('/downloader/info', { url });
  return data.data;
}

/**
 * Start a server-side download and follow it until the MP4 is ready.
 * Resolves with the finished job; the file is then available at downloadFileUrl(job.id).
 */
export async function downloadVideo(url, quality, title, onProgress) {
  const start = await postWithTransientRetry('/downloader/start', { url, quality, title });
  const jobId = start.data.jobId;
  return followJob(
    `/downloader/${jobId}/status`,
    `/downloader/${jobId}/result`,
    onProgress,
    (j) => {
      if (j.status === 'finished') return 'resolve';
      if (j.status === 'error') return 'reject';
      return null;
    }
  );
}

export function downloadFileUrl(jobId) {
  return `${apiOrigin}/api/downloader/${jobId}/file`;
}

function sanitize(name) {
  return (name || 'VidSlides').replace(/[^a-zA-Z0-9\s_-]/g, '').replace(/\s+/g, '_').substring(0, 60);
}

export default api;
