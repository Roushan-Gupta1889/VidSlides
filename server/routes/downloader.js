/**
 * Unified Downloader Routes (/api/downloader/*)
 */

const express = require('express');
const fs = require('fs');
const { randomUUID } = require('crypto');

const { isValidYouTubeUrl, extractVideoId, buildUrl } = require('../utils/urlParser');
const {
  SUPPORTED_BROWSERS,
  ALLOW_BROWSER_COOKIES,
  resolveRequestAuth,
  cleanupTempFile,
  createDownloadTimer,
  recordTimingEntry,
} = require('../utils/ytdlp');
const {
  getDownloadInfo,
  downloadVideoAtQuality,
  streamFileToResponse,
  formatBytes,
} = require('../services/downloaderService');
const { heavyJobs } = require('../utils/jobQueue');

const router = express.Router();

const JOB_TTL_MS = 60 * 60 * 1000;
const MAX_DOWNLOAD_HEIGHT = Number(process.env.MAX_DOWNLOAD_HEIGHT) || 4320;
const jobs = new Map();

function pruneExpiredJobs() {
  const cutoff = Date.now() - JOB_TTL_MS;
  for (const [id, job] of jobs.entries()) {
    if ((job.status === 'finished' || job.status === 'error') && job.createdAt < cutoff) {
      if (job.file?.path) cleanupTempFile(job.file.path);
      jobs.delete(id);
    }
  }
}

function resolveAuth(body) {
  return resolveRequestAuth(body?.auth);
}

function publicJob(job) {
  const { sseClients, tempCookiesPath, auth, ...rest } = job;
  if (rest.file) {
    const { path: _diskPath, ...file } = rest.file;
    rest.file = file;
  }
  return rest;
}

function broadcast(job) {
  const payload = `event: status\ndata: ${JSON.stringify(publicJob(job))}\n\n`;
  for (const client of job.sseClients) {
    try { client.res.write(payload); } catch { /* dead client */ }
  }
}

/**
 * POST /api/downloader/info
 */
router.post('/info', async (req, res, next) => {
  let tempCookiesPath = null;
  try {
    const { url } = req.body || {};
    if (!url || !isValidYouTubeUrl(url)) {
      return res.status(400).json({
        success: false,
        error: { message: 'Please provide a valid YouTube URL.' },
      });
    }
    const canonicalUrl = buildUrl(extractVideoId(url));
    const resolved = resolveAuth(req.body);
    tempCookiesPath = resolved.tempCookiesPath;

    const t0 = Date.now();
    const meta = await getDownloadInfo(canonicalUrl, resolved.auth);
    res.json({ success: true, data: meta, timings: { infoMs: Date.now() - t0 } });
  } catch (err) {
    next(err);
  } finally {
    cleanupTempFile(tempCookiesPath);
  }
});

/**
 * POST /api/downloader/start
 */
router.post('/start', (req, res) => {
  pruneExpiredJobs();

  const { url, quality, title } = req.body || {};
  if (!url || !isValidYouTubeUrl(url)) {
    return res.status(400).json({
      success: false,
      error: { message: 'Please provide a valid YouTube URL.' },
    });
  }

  const qualityNum = Number(quality);
  if (!qualityNum || qualityNum < 144 || qualityNum > 4320) {
    return res.status(400).json({
      success: false,
      error: { message: 'Quality must be a video height (e.g. 360, 720, 1080, 1440, 2160).' },
    });
  }
  if (qualityNum > MAX_DOWNLOAD_HEIGHT) {
    return res.status(400).json({
      success: false,
      error: { message: `This server allows downloads up to ${MAX_DOWNLOAD_HEIGHT}p. Run VidSlides locally for higher quality.` },
    });
  }

  const canonicalUrl = buildUrl(extractVideoId(url));
  const { auth, tempCookiesPath } = resolveAuth(req.body);
  const jobId = randomUUID();

  const job = {
    id: jobId,
    url: canonicalUrl,
    quality: qualityNum,
    titleHint: title || null,
    auth,
    tempCookiesPath,
    status: 'starting',
    progress: { percent: 0, phase: 'queued', speed: null, eta: null, size: null },
    file: null,
    timings: null,
    error: null,
    createdAt: Date.now(),
    sseClients: new Set(),
  };
  jobs.set(jobId, job);

  let timer = null;
  let releaseSlot = null;

  heavyJobs.acquire((position) => {
    job.status = 'queued';
    job.progress = { ...job.progress, phase: 'queued', queuePosition: position };
    broadcast(job);
  })
    .then((release) => {
      releaseSlot = release;
      timer = createDownloadTimer();
      job.status = 'downloading';
      return downloadVideoAtQuality(
        job.url,
        { jobId, quality: job.quality, titleHint: job.titleHint, auth: job.auth },
        (progress) => {
          timer.onPhase(progress.phase);
          job.progress = { ...job.progress, ...progress };
          job.status = progress.phase === 'merging' ? 'merging' : 'downloading';
          broadcast(job);
        }
      );
    })
    .then((file) => {
      const timings = timer.finish();
      job.timings = timings;
      job.file = { path: file.filePath, filename: file.filename, sizeBytes: file.sizeBytes };
      job.status = 'finished';
      job.progress = { percent: 100, phase: 'finished', speed: null, eta: null, size: formatBytes(file.sizeBytes) };
      recordTimingEntry({
        type: 'download',
        url: job.url,
        quality: job.quality,
        filename: file.filename,
        sizeBytes: file.sizeBytes,
        timings,
      });
      console.log(
        `[downloader] Completed ${file.filename} (${formatBytes(file.sizeBytes)}) in ${(timings.totalMs / 1000).toFixed(2)}s ` +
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
      releaseSlot?.();
      cleanupTempFile(job.tempCookiesPath);
      job.tempCookiesPath = null;
      for (const client of job.sseClients) {
        try { client.res.end(); } catch { /* ignore */ }
      }
      job.sseClients.clear();
    });

  res.json({ success: true, data: { jobId } });
});

/**
 * GET /api/downloader/:jobId/status (SSE)
 */
router.get('/:jobId/status', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ success: false, error: { message: 'Download job not found.' } });
  }

  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  res.write(`event: status\ndata: ${JSON.stringify(publicJob(job))}\n\n`);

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
 * GET /api/downloader/:jobId/result (polling fallback)
 */
router.get('/:jobId/result', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ success: false, error: { message: 'Download job not found.' } });
  }
  res.json({ success: true, data: publicJob(job) });
});

/**
 * GET /api/downloader/:jobId/file
 */
router.get('/:jobId/file', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job || !job.file) {
    return res.status(404).json({ success: false, error: { message: 'File not ready.' } });
  }
  if (!fs.existsSync(job.file.path)) {
    return res.status(410).json({ success: false, error: { message: 'File no longer exists on the server.' } });
  }
  streamFileToResponse(req, res, job.file.path, job.file.filename);
});

/**
 * GET /api/downloader/browsers
 */
router.get('/browsers', (_req, res) => {
  res.json({ success: true, data: ALLOW_BROWSER_COOKIES ? [...SUPPORTED_BROWSERS] : [] });
});

module.exports = router;
