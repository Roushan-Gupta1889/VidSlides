/**
 * Downloader API routes.
 *   POST /api/info          -> metadata + quality options for a YouTube URL
 *   POST /api/download/start -> begin a download job, return {jobId}
 *   GET  /api/download/:jobId/status -> SSE stream of progress events
 *   GET  /api/download/:jobId/file   -> stream the finished file
 *
 * Both `info` and `download/start` accept an optional auth descriptor so the
 * client can pass either a cookies.txt file (multipart) or a browser name to
 * pull cookies from. Auth arguments are forwarded to yt-dlp via --cookies or
 * --cookies-from-browser.
 */

const express = require('express');
const path = require('path');
const fs = require('fs');
const { randomUUID } = require('crypto');
const multer = require('multer');

const {
  isValidYouTubeUrl,
  getMetadata,
  downloadVideo,
  streamFileToResponse,
  createDownloadTimer,
  formatBytes,
  SUPPORTED_BROWSERS,
} = require('../services/ytdlpService');

const router = express.Router();

/** In-memory job registry. Keys are jobIds, values are job objects. */
const jobs = new Map();

/**
 * Where uploaded cookies.txt files are temporarily stored.
 * Each upload gets a unique filename so concurrent requests don't collide.
 */
const COOKIES_DIR = path.join(__dirname, '..', 'tmp', 'cookies');
if (!fs.existsSync(COOKIES_DIR)) fs.mkdirSync(COOKIES_DIR, { recursive: true });

const cookiesUpload = multer({
  dest: COOKIES_DIR,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB cap is plenty for cookies
  fileFilter: (req, file, cb) => {
    const ok = /\.(txt|cookies)$/i.test(file.originalname) ||
               file.mimetype === 'text/plain' ||
               file.mimetype === 'application/octet-stream';
    cb(ok ? null : new Error('Only .txt or .cookies files are accepted.'), ok);
  },
});

/**
 * Read the auth descriptor from a request. Accepts either multipart (with a
 * cookiesFile field) or JSON (with auth.cookiesFile pointing to a server-side
 * path previously uploaded, or auth.browser for browser extraction).
 *
 *   - browser  : one of SUPPORTED_BROWSERS
 *   - cookiesFile: absolute path to a cookies.txt on disk
 */
function readAuthFromRequest(req) {
  const raw = req.body?.auth ? JSON.parse(req.body.auth) : null;
  const browser = raw?.browser ? String(raw.browser).toLowerCase() : null;
  const cookiesFile = req.file ? req.file.path : (raw?.cookiesFile || null);

  const auth = {};
  if (browser && SUPPORTED_BROWSERS.has(browser)) auth.browser = browser;
  if (cookiesFile && fs.existsSync(cookiesFile)) auth.cookiesFile = cookiesFile;
  return auth;
}

/**
 * POST /api/info  (multipart optional: field "cookiesFile")
 * Body fields: url (string), auth (JSON string: { browser?, cookiesFile? })
 */
router.post('/info', cookiesUpload.single('cookiesFile'), async (req, res, next) => {
  try {
    const { url } = req.body || {};
    if (!isValidYouTubeUrl(url)) {
      cleanupUploadedFile(req.file);
      return res.status(400).json({
        success: false,
        error: { message: 'Please provide a valid YouTube URL (youtube.com/watch?v=… or youtu.be/…).' },
      });
    }
    const auth = readAuthFromRequest(req);
    const t0 = Date.now();
    const meta = await getMetadata(url.trim(), auth);
    cleanupUploadedFile(req.file); // cookies uploaded with /info are one-shot
    res.json({ success: true, data: meta, timings: { infoMs: Date.now() - t0 } });
  } catch (err) {
    cleanupUploadedFile(req.file);
    next(err);
  }
});

/**
 * POST /api/download/start  (multipart optional: field "cookiesFile")
 * Body fields: url, quality, title, auth (JSON string)
 *
 * Cookies uploaded here are kept on disk for the lifetime of the job, so the
 * subsequent yt-dlp invocation can re-use them. They are deleted when the job
 * finishes (success or failure).
 */
router.post('/download/start', cookiesUpload.single('cookiesFile'), (req, res) => {
  const { url, quality, title } = req.body || {};
  if (!isValidYouTubeUrl(url)) {
    cleanupUploadedFile(req.file);
    return res.status(400).json({
      success: false,
      error: { message: 'Please provide a valid YouTube URL.' },
    });
  }
  const qualityNum = Number(quality);
  if (!qualityNum || qualityNum < 144 || qualityNum > 4320) {
    cleanupUploadedFile(req.file);
    return res.status(400).json({
      success: false,
      error: { message: 'Quality must be a video height (e.g. 360, 720, 1080, 1440, 2160).' },
    });
  }

  const jobId = randomUUID();
  const auth = readAuthFromRequest(req);
  const job = {
    id: jobId,
    url: url.trim(),
    quality: qualityNum,
    titleHint: title || null,
    auth,                                  // includes possibly-uploaded cookies file path
    uploadedCookiesPath: req.file?.path || null,
    status: 'starting',
    progress: { percent: 0, phase: 'queued', speed: null, eta: null, size: null },
    file: null,
    timings: null,
    error: null,
    createdAt: Date.now(),
    sseClients: new Set(),
  };
  jobs.set(jobId, job);

  const timer = createDownloadTimer();

  downloadVideo(
    job.url,
    { quality: job.quality, titleHint: job.titleHint, auth: job.auth },
    (progress) => {
      timer.onPhase(progress.phase);
      job.progress = { ...job.progress, ...progress };
      job.status = progress.phase === 'merging' ? 'merging' : 'downloading';
      broadcast(job);
    }
  )
    .then((file) => {
      const timings = timer.finish();
      job.timings = timings;
      job.file = { path: file.filePath, filename: file.filename, sizeBytes: file.sizeBytes };
      job.status = 'finished';
      job.progress = { percent: 100, phase: 'finished', speed: null, eta: null, size: formatBytes(file.sizeBytes) };
      console.log(
        `[download-api] Completed ${file.filename} (${formatBytes(file.sizeBytes)}) in ${(timings.totalMs / 1000).toFixed(2)}s ` +
        `(download ${(timings.downloadMs / 1000).toFixed(2)}s${timings.mergeMs ? ` · merge ${(timings.mergeMs / 1000).toFixed(2)}s` : ''})`
      );
      broadcast(job);
    })
    .catch((err) => {
      job.status = 'error';
      job.error = err.message || 'Download failed';
      broadcast(job);
    })
    .finally(() => {
      // Drop any uploaded cookies file once the job is done.
      if (job.uploadedCookiesPath) {
        cleanupUploadedFile({ path: job.uploadedCookiesPath });
        job.uploadedCookiesPath = null;
      }
    });

  res.json({ success: true, data: { jobId } });
});

/**
 * GET /api/download/:jobId/status
 * Server-Sent Events stream of job updates.
 */
router.get('/download/:jobId/status', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ success: false, error: { message: 'Job not found.' } });
  }

  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  writeEvent(res, 'status', publicJob(job));

  if (job.status === 'finished' || job.status === 'error') {
    res.end();
    return;
  }

  const client = { res };
  job.sseClients.add(client);

  const heartbeat = setInterval(() => {
    try { res.write(': ping\n\n'); } catch { /* ignore */ }
  }, 15_000);

  req.on('close', () => {
    clearInterval(heartbeat);
    job.sseClients.delete(client);
  });
});

/**
 * GET /api/download/:jobId/file
 * Streams the finished file to the client as an attachment download.
 */
router.get('/download/:jobId/file', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job || !job.file) {
    return res.status(404).json({ success: false, error: { message: 'File not ready.' } });
  }
  if (!fs.existsSync(job.file.path)) {
    return res.status(410).json({ success: false, error: { message: 'File no longer exists on the server.' } });
  }
  streamFileToResponse(res, job.file.path, job.file.filename);
});

/**
 * GET /api/browsers
 * Returns the list of browsers the server can pull cookies from. The frontend
 * uses this to populate the dropdown.
 */
router.get('/browsers', (_req, res) => {
  res.json({ success: true, data: [...SUPPORTED_BROWSERS] });
});

// ─── helpers ─────────────────────────────────────────────

function publicJob(job) {
  const { sseClients, uploadedCookiesPath, auth, ...rest } = job;
  return rest;
}

function broadcast(job) {
  const payload = `event: status\ndata: ${JSON.stringify(publicJob(job))}\n\n`;
  for (const client of job.sseClients) {
    try { client.res.write(payload); } catch { /* dead client */ }
  }
}

function writeEvent(res, name, data) {
  res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
}

function cleanupUploadedFile(file) {
  if (!file?.path) return;
  try { fs.unlinkSync(file.path); } catch { /* ignore */ }
}

module.exports = router;
