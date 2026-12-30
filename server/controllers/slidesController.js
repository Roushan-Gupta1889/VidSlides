/**
 * Slides Controller — Async Job + Live Partial-Slide SSE + Options + On-Demand Frame Capture
 */

const { randomUUID } = require('crypto');
const path = require('path');
const fs = require('fs');

const { extractVideoId, isValidYouTubeUrl, buildUrl } = require('../utils/urlParser');
const {
  getVideoMeta,
  downloadVideo,
  findCachedFullVideo,
  getDirectStreamUrl,
  getTranscript,
} = require('../services/videoService');
const {
  extractFrames,
  removeDuplicates,
  captureSingleFrame,
} = require('../services/frameService');
const { createError } = require('../middleware/errorHandler');
const {
  resolveRequestAuth: sanitizeAuth,
  cleanupTempFile,
  recordTimingEntry,
  readRecentTimings,
} = require('../utils/ytdlp');
const { heavyJobs } = require('../utils/jobQueue');
const { dataPath } = require('../utils/paths');

const FRAMES_DIR = dataPath('frames');
const JOB_TTL_MS = 60 * 60 * 1000;
const RESULTS_CACHE_MAX = 300;
const BROADCAST_INTERVAL_MS = 300;
// 0 = unlimited. Hosted deployments can cap very long videos to protect shared CPU.
const MAX_VIDEO_DURATION_SEC = Number(process.env.MAX_VIDEO_DURATION_SEC) || 0;

const resultsCache = new Map();
const pendingJobs = new Map();
const jobsById = new Map();

function toFiniteOrNull(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function normalizeOptions(raw = {}) {
  const opts = raw && typeof raw === 'object' ? raw : {};
  const mode = opts.mode === 'interval' ? 'interval' : 'smart';
  const density = ['sparse', 'default', 'dense'].includes(opts.density) ? opts.density : 'default';
  const preset = ['auto', 'slides', 'whiteboard', 'strict'].includes(opts.preset) ? opts.preset : 'auto';
  const quality = [480, 720, 1080].includes(Number(opts.quality))
    ? Number(opts.quality)
    : (Number(process.env.SLIDE_MAX_HEIGHT) || 720);
  const intervalRaw = toFiniteOrNull(opts.intervalSeconds);
  const intervalSeconds = mode === 'interval' ? Math.max(1, Math.min(120, Math.round(intervalRaw ?? 15))) : null;
  const startRaw = toFiniteOrNull(opts.startTime);
  const startTime = startRaw !== null && startRaw > 0 ? Math.floor(startRaw) : null;
  const endRaw = toFiniteOrNull(opts.endTime);
  const endTime = endRaw !== null && endRaw > 0 ? Math.max((startTime ?? 0) + 1, Math.floor(endRaw)) : null;
  const ignoreWebcam = Boolean(opts.ignoreWebcam);
  const force = Boolean(opts.force);

  return { mode, density, preset, quality, intervalSeconds, startTime, endTime, ignoreWebcam, force };
}

function rememberResult(cacheKey, result) {
  resultsCache.delete(cacheKey);
  resultsCache.set(cacheKey, result);
  while (resultsCache.size > RESULTS_CACHE_MAX) {
    resultsCache.delete(resultsCache.keys().next().value);
  }
}

function buildCacheKey(videoId, options) {
  return `${videoId}::${JSON.stringify({
    mode: options.mode,
    density: options.density,
    preset: options.preset,
    quality: options.quality,
    intervalSeconds: options.intervalSeconds,
    startTime: options.startTime,
    endTime: options.endTime,
    ignoreWebcam: options.ignoreWebcam,
  })}`;
}

function hasCachedFramesOnDisk(result) {
  if (!result || !Array.isArray(result.slides) || result.slides.length === 0) return false;
  const firstImage = result.slides[0]?.image;
  if (!firstImage) return false;
  const filePath = path.join(FRAMES_DIR, result.videoId, path.basename(firstImage));
  return fs.existsSync(filePath);
}

function pruneExpiredJobs() {
  const cutoff = Date.now() - JOB_TTL_MS;
  for (const [id, job] of jobsById.entries()) {
    if ((job.status === 'finished' || job.status === 'error') && job.updatedAt < cutoff) {
      jobsById.delete(id);
    }
  }
}

function appendLog(job, phase, text) {
  const entry = {
    at: new Date().toISOString().slice(11, 19),
    phase,
    text,
  };
  job.logs.push(entry);
  if (job.logs.length > 40) job.logs.shift();
}

function publicJob(job) {
  return {
    id: job.id,
    videoId: job.videoId,
    options: job.options,
    status: job.status,
    cached: job.cached,
    meta: job.meta,
    tier: job.tier,
    progress: job.progress,
    partialSlides: job.partialSlides,
    logs: job.logs,
    timings: job.timings || job.result?.timings || null,
    result: job.result,
    error: job.error,
  };
}

function sendJob(job) {
  if (job.sseClients.size === 0) return;
  const payload = `event: status\ndata: ${JSON.stringify(publicJob(job))}\n\n`;
  for (const client of job.sseClients) {
    try {
      client.res.write(payload);
    } catch {
      /* dead client */
    }
  }
}

/**
 * Progress events arrive many times per second and each SSE frame carries the full slide list,
 * so intermediate updates are coalesced; terminal states are sent immediately.
 */
function broadcastJob(job) {
  job.updatedAt = Date.now();
  const terminal = job.status === 'finished' || job.status === 'error';
  if (terminal) {
    if (job.broadcastTimer) {
      clearTimeout(job.broadcastTimer);
      job.broadcastTimer = null;
    }
    sendJob(job);
    return;
  }
  if (job.broadcastTimer) return;
  job.broadcastTimer = setTimeout(() => {
    job.broadcastTimer = null;
    sendJob(job);
  }, BROADCAST_INTERVAL_MS);
}

function resolveRequestAuth(body) {
  return sanitizeAuth(body?.auth);
}

/**
 * Run download -> frame extraction -> live tiled deduplication pipeline
 */
async function processVideoJob(job, canonicalUrl, auth, tempCookiesPath) {
  const { videoId, cacheKey, options } = job;
  const jobStart = Date.now();
  let releaseSlot = null;

  try {
    // 1. Pre-flight metadata (instant if already cached by preflight endpoint)
    job.status = 'preflight';
    job.progress = { step: 'Checking video...', percent: 10, message: '', phase: 'preflight' };
    appendLog(job, 'preflight', `Fetching metadata for ${videoId}...`);
    broadcastJob(job);

    console.log(`[slides] Pre-flight: ${videoId}`);
    const tPreflight = Date.now();
    const meta = await getVideoMeta(canonicalUrl, auth);
    const preflightMs = Date.now() - tPreflight;
    job.meta = meta;
    job.tier = getTier(meta.duration);
    appendLog(
      job,
      'preflight',
      `Ready: "${meta.title}" (${Math.round(meta.duration)}s) · ${options.preset}/${options.density} @ ${options.quality}p (${(preflightMs / 1000).toFixed(2)}s)`
    );

    const duration = Number(meta.duration) || 0;
    if (duration > 0 && options.startTime !== null && options.startTime >= duration) {
      throw createError(`Start time is beyond the end of the video (${Math.round(duration)}s).`, 400);
    }
    const scanSpan = duration > 0
      ? Math.min(options.endTime ?? duration, duration) - (options.startTime ?? 0)
      : 0;
    if (MAX_VIDEO_DURATION_SEC > 0 && scanSpan > MAX_VIDEO_DURATION_SEC) {
      throw createError(
        `This server processes up to ${Math.round(MAX_VIDEO_DURATION_SEC / 60)} minutes per job. ` +
        'Pick a time range, or run VidSlides locally for unlimited length.',
        413
      );
    }

    // Heavy work (download + ffmpeg) runs through the shared queue
    if (heavyJobs.stats().active >= heavyJobs.max) {
      job.status = 'queued';
      appendLog(job, 'queued', 'Server busy — waiting for a free worker...');
    }
    releaseSlot = await heavyJobs.acquire((position) => {
      job.status = 'queued';
      job.progress = { step: `Queued (#${position})`, percent: 12, message: 'Waiting for a free worker...', phase: 'queued' };
      broadcastJob(job);
    });

    // 2. Download video-only stream (or reuse cached MP4 on disk)
    job.status = 'downloading';
    job.progress = {
      step: 'Downloading video...',
      percent: 15,
      message: `${job.tier.label} video · ${options.quality}p`,
      phase: 'downloading',
    };
    appendLog(job, 'downloading', `Acquiring ${options.quality}p stream${options.startTime !== null ? ` (${options.startTime}s–${options.endTime ?? 'end'}s)` : ''}...`);
    broadcastJob(job);

    console.log(`[slides] Downloading: ${meta.title} (${meta.duration}s)`);
    const tDownload = Date.now();
    let lastLoggedPct = -15;
    const dlResult = await downloadVideo(
      canonicalUrl,
      videoId,
      { auth, quality: options.quality, startTime: options.startTime, endTime: options.endTime },
      (dl) => {
        const pct = Math.min(80, Math.max(15, Math.round(15 + (dl.percent || 0) * 0.65)));
        const parts = [dl.size, dl.speed, dl.eta ? `ETA ${dl.eta}` : null].filter(Boolean);
        job.progress = {
          step: dl.cachedVideo ? 'Using cached video...' : `Downloading video... ${Math.round(dl.percent || 0)}%`,
          percent: pct,
          message: parts.join(' · '),
          phase: 'downloading',
        };
        if (!dl.cachedVideo && Math.floor(dl.percent || 0) >= lastLoggedPct + 20) {
          lastLoggedPct = Math.floor(dl.percent || 0);
          appendLog(job, 'downloading', `Download ${lastLoggedPct}%${parts.length ? ` (${parts.join(' · ')})` : ''}`);
        }
        broadcastJob(job);
      }
    );
    const downloadMs = Date.now() - tDownload;
    const videoPath = typeof dlResult === 'string' ? dlResult : dlResult.videoPath;
    const isRangeClipped = Boolean(typeof dlResult === 'object' && dlResult.isRangeClipped);
    const cachedVideo = Boolean(typeof dlResult === 'object' && dlResult.cachedVideo);
    appendLog(
      job,
      'downloading',
      cachedVideo
        ? `Reused cached video (${(downloadMs / 1000).toFixed(2)}s)`
        : `Downloaded video in ${(downloadMs / 1000).toFixed(2)}s`
    );

    // 3. Extract frames + live tiled dedup streaming
    job.status = 'extracting';
    job.progress = { step: 'Extracting key frames...', percent: 82, message: '', phase: 'extracting' };
    appendLog(job, 'extracting', `Starting ${options.mode} extraction (${options.preset} preset, ${options.density} density)...`);
    broadcastJob(job);

    console.log(`[slides] Extracting frames...`);
    const tExtract = Date.now();
    let lastExtractLogPct = 0;
    let lastLoggedSlides = 0;

    const rawOrDeduped = await extractFrames(
      videoPath,
      videoId,
      {
        videoDuration: meta.duration,
        mode: options.mode,
        density: options.density,
        preset: options.preset,
        intervalSeconds: options.intervalSeconds,
        startTime: options.startTime ?? 0,
        endTime: options.endTime,
        ignoreWebcam: options.ignoreWebcam,
        isRangeClipped,
        runToken: job.id.slice(0, 6),
      },
      (ex) => {
        const pct = Math.min(98, Math.max(82, Math.round(82 + (ex.percent || 0) * 0.16)));
        job.progress = {
          step: 'Extracting & filtering slides...',
          percent: pct,
          message: ex.message || '',
          phase: 'extracting',
        };
        if ((ex.percent || 0) >= lastExtractLogPct + 25) {
          lastExtractLogPct = ex.percent || 0;
          appendLog(job, 'extracting', ex.message || `Extracting ${lastExtractLogPct}%`);
        }
        broadcastJob(job);
      },
      (snapshot, scannedCount) => {
        const added = snapshot.length - job.partialSlides.length;
        job.partialSlides = snapshot;
        if (added > 0 && snapshot.length - lastLoggedSlides >= 25) {
          lastLoggedSlides = snapshot.length;
          appendLog(job, 'extracting', `${snapshot.length} slides so far (${scannedCount} frames scanned)`);
        }
        broadcastJob(job);
      }
    );
    const extractMs = Date.now() - tExtract;

    if (rawOrDeduped.length === 0) {
      throw createError('Could not extract any slides from this video. The video may have very few scene changes.', 422);
    }

    // 4. Final dedup pass (no-op if extractFrames already ran incremental dedup)
    const tDedup = Date.now();
    let slides = rawOrDeduped;
    if (!rawOrDeduped._alreadyDeduped) {
      job.status = 'deduplicating';
      job.progress = {
        step: 'Removing duplicates...',
        percent: 93,
        message: `Comparing ${rawOrDeduped.length} frames...`,
        phase: 'deduplicating',
      };
      broadcastJob(job);
      console.log(`[slides] Deduplicating ${rawOrDeduped.length} frames...`);
      slides = await removeDuplicates(rawOrDeduped, options, (dd) => {
        const pct = Math.min(98, Math.max(93, Math.round(93 + (dd.percent || 0) * 0.05)));
        job.progress = {
          step: 'Removing duplicates...',
          percent: pct,
          message: `${dd.kept} unique slides so far`,
          phase: 'deduplicating',
        };
        broadcastJob(job);
      });
    }
    const dedupMs = Date.now() - tDedup;
    const totalMs = Date.now() - jobStart;

    const timings = { preflightMs, downloadMs, extractMs, dedupMs, totalMs };

    // 5. Build final sorted result
    const finalSlides = slides
      .map(({ image, timestamp, timestampSeconds }) => ({
        image,
        timestamp,
        timestampSeconds,
      }))
      .sort((a, b) => (a.timestampSeconds || 0) - (b.timestampSeconds || 0));

    const result = {
      videoId,
      options,
      meta: {
        title: meta.title,
        duration: meta.duration,
        thumbnail: meta.thumbnail,
        uploader: meta.uploader,
      },
      slides: finalSlides,
      totalSlides: finalSlides.length,
      timings,
      processedAt: new Date().toISOString(),
    };

    rememberResult(cacheKey, result);
    recordTimingEntry({
      type: 'slides',
      videoId,
      title: meta.title,
      durationSec: meta.duration,
      slidesCount: finalSlides.length,
      cachedVideo,
      options,
      timings,
    });

    const fmtSec = (ms) => `${(ms / 1000).toFixed(2)}s`;
    appendLog(
      job,
      'finished',
      `Complete: ${finalSlides.length} slides in ${fmtSec(totalMs)} (preflight ${fmtSec(preflightMs)} · dl ${fmtSec(downloadMs)} · extract ${fmtSec(extractMs)} · dedup ${fmtSec(dedupMs)})`
    );
    console.log(
      `[slides] Success: ${finalSlides.length} slides from "${meta.title}" in ${fmtSec(totalMs)} ` +
      `(preflight ${fmtSec(preflightMs)} · download ${fmtSec(downloadMs)} · extract ${fmtSec(extractMs)} · dedup ${fmtSec(dedupMs)})`
    );

    job.timings = timings;
    job.partialSlides = finalSlides;
    job.status = 'finished';
    job.result = result;
    job.progress = { step: 'Complete!', percent: 100, message: `Done in ${fmtSec(totalMs)}`, phase: 'finished' };
    broadcastJob(job);
    return result;
  } catch (err) {
    appendLog(job, 'error', err.message || 'Failed to process video');
    job.status = 'error';
    job.error = err.message || 'Failed to process video';
    job.progress = { step: 'Failed', percent: 0, message: job.error, phase: 'error' };
    broadcastJob(job);
    throw err;
  } finally {
    releaseSlot?.();
    pendingJobs.delete(cacheKey);
    cleanupTempFile(tempCookiesPath);
    for (const client of job.sseClients) {
      try { client.res.end(); } catch { /* ignore */ }
    }
    job.sseClients.clear();
  }
}

function getOrStartJob(videoId, canonicalUrl, options, auth, tempCookiesPath) {
  pruneExpiredJobs();
  const cacheKey = buildCacheKey(videoId, options);

  if (!options.force && resultsCache.has(cacheKey)) {
    const cachedResult = resultsCache.get(cacheKey);
    if (hasCachedFramesOnDisk(cachedResult)) {
      cleanupTempFile(tempCookiesPath);
      const jobId = randomUUID();
      const job = {
        id: jobId,
        videoId,
        cacheKey,
        options,
        status: 'finished',
        cached: true,
        meta: cachedResult.meta,
        tier: getTier(cachedResult.meta.duration),
        progress: { step: 'Complete!', percent: 100, message: 'Loaded from cache', phase: 'finished' },
        partialSlides: cachedResult.slides,
        logs: [{ at: new Date().toISOString().slice(11, 19), phase: 'finished', text: 'Loaded from cache' }],
        timings: cachedResult.timings,
        result: cachedResult,
        error: null,
        sseClients: new Set(),
        updatedAt: Date.now(),
        promise: Promise.resolve(cachedResult),
      };
      jobsById.set(jobId, job);
      return job;
    }
    resultsCache.delete(cacheKey);
  }

  const existing = pendingJobs.get(cacheKey);
  if (existing) {
    cleanupTempFile(tempCookiesPath);
    console.log(`[slides] Joining in-flight job: ${videoId}`);
    return existing;
  }

  const jobId = randomUUID();
  const job = {
    id: jobId,
    videoId,
    cacheKey,
    options,
    status: 'queued',
    cached: false,
    meta: null,
    tier: null,
    progress: { step: 'Starting...', percent: 5, message: '', phase: 'queued' },
    partialSlides: [],
    logs: [{ at: new Date().toISOString().slice(11, 19), phase: 'queued', text: 'Queued job on server' }],
    timings: null,
    result: null,
    error: null,
    sseClients: new Set(),
    updatedAt: Date.now(),
    promise: null,
  };

  pendingJobs.set(cacheKey, job);
  jobsById.set(jobId, job);
  job.promise = processVideoJob(job, canonicalUrl, auth, tempCookiesPath);
  job.promise.catch(() => {});

  return job;
}

/**
 * POST /api/extract/start
 */
function startExtract(req, res, next) {
  let tempCookiesPath = null;
  try {
    const { videoUrl, options: rawOpts } = req.body || {};

    if (!videoUrl || !isValidYouTubeUrl(videoUrl)) {
      throw createError('Please enter a valid YouTube URL', 400);
    }

    const videoId = extractVideoId(videoUrl);
    const canonicalUrl = buildUrl(videoId);
    const options = normalizeOptions(rawOpts);
    const resolved = resolveRequestAuth(req.body);
    tempCookiesPath = resolved.tempCookiesPath;

    const job = getOrStartJob(videoId, canonicalUrl, options, resolved.auth, tempCookiesPath);
    tempCookiesPath = null;

    res.json({
      success: true,
      jobId: job.id,
      videoId,
      options,
      cached: job.cached,
      status: job.status,
      ...(job.cached ? { result: job.result } : {}),
    });
  } catch (err) {
    cleanupTempFile(tempCookiesPath);
    next(err);
  }
}

/**
 * GET /api/extract/:jobId/status (SSE)
 */
function streamExtractStatus(req, res) {
  const job = jobsById.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({
      success: false,
      error: { message: 'Extraction job not found', type: 'NOT_FOUND' },
    });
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
}

/**
 * GET /api/extract/:jobId/result
 */
function getExtractResult(req, res) {
  const job = jobsById.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({
      success: false,
      error: { message: 'Extraction job not found', type: 'NOT_FOUND' },
    });
  }

  res.json({
    success: true,
    data: publicJob(job),
  });
}

/**
 * POST /api/extract-slides (legacy sync compatibility)
 */
async function extract(req, res, next) {
  let tempCookiesPath = null;
  try {
    const { videoUrl, options: rawOpts } = req.body || {};

    if (!videoUrl || !isValidYouTubeUrl(videoUrl)) {
      throw createError('Please enter a valid YouTube URL', 400);
    }

    const videoId = extractVideoId(videoUrl);
    const canonicalUrl = buildUrl(videoId);
    const options = normalizeOptions(rawOpts);
    const resolved = resolveRequestAuth(req.body);
    tempCookiesPath = resolved.tempCookiesPath;

    const job = getOrStartJob(videoId, canonicalUrl, options, resolved.auth, tempCookiesPath);
    tempCookiesPath = null;

    if (job.cached) {
      return res.json({
        success: true,
        cached: true,
        message: 'Loaded instantly (already processed)',
        ...job.result,
      });
    }

    const result = await job.promise;

    res.json({
      success: true,
      cached: false,
      ...result,
    });
  } catch (err) {
    cleanupTempFile(tempCookiesPath);
    next(err);
  }
}

/**
 * POST /api/preflight
 */
async function preflight(req, res, next) {
  let tempCookiesPath = null;
  try {
    const { videoUrl, options: rawOpts } = req.body || {};

    if (!videoUrl || !isValidYouTubeUrl(videoUrl)) {
      throw createError('Please enter a valid YouTube URL', 400);
    }

    const videoId = extractVideoId(videoUrl);
    const canonicalUrl = buildUrl(videoId);
    const options = normalizeOptions(rawOpts);
    const cacheKey = buildCacheKey(videoId, options);
    const resolved = resolveRequestAuth(req.body);
    tempCookiesPath = resolved.tempCookiesPath;

    const cachedResult = resultsCache.get(cacheKey);
    const isCached = Boolean(cachedResult && hasCachedFramesOnDisk(cachedResult));
    if (cachedResult && !isCached) {
      resultsCache.delete(cacheKey);
    }

    const t0 = Date.now();
    const meta = await getVideoMeta(canonicalUrl, resolved.auth);
    const tier = getTier(meta.duration);

    res.json({
      success: true,
      videoId,
      cached: isCached,
      cachedVideoOnDisk: Boolean(findCachedFullVideo(videoId, options.quality)),
      meta: {
        title: meta.title,
        duration: meta.duration,
        thumbnail: meta.thumbnail,
        uploader: meta.uploader,
      },
      tier,
      timings: { preflightMs: Date.now() - t0 },
    });
  } catch (err) {
    next(err);
  } finally {
    cleanupTempFile(tempCookiesPath);
  }
}

/**
 * POST /api/capture-frame — Grab one exact HD frame at timestampSeconds
 * Uses local cached MP4 if available (~50ms), else HTTP Range seeks remote YouTube stream!
 */
async function captureFrame(req, res, next) {
  let tempCookiesPath = null;
  try {
    const { videoUrl, timestampSeconds, quality } = req.body || {};
    if (!videoUrl || !isValidYouTubeUrl(videoUrl)) {
      throw createError('Please enter a valid YouTube URL', 400);
    }
    const ts = Math.max(0, Number(timestampSeconds) || 0);
    const videoId = extractVideoId(videoUrl);
    const canonicalUrl = buildUrl(videoId);
    const height = [480, 720, 1080].includes(Number(quality)) ? Number(quality) : 720;
    const resolved = resolveRequestAuth(req.body);
    tempCookiesPath = resolved.tempCookiesPath;

    const t0 = Date.now();
    let source = findCachedFullVideo(videoId, height) || findCachedFullVideo(videoId, 480);
    let sourceType = 'cached-video';
    if (!source) {
      source = await getDirectStreamUrl(canonicalUrl, height, resolved.auth);
      sourceType = 'remote-range-seek';
    }

    const slide = await captureSingleFrame(source, videoId, ts);
    res.json({
      success: true,
      source: sourceType,
      captureMs: Date.now() - t0,
      slide: {
        image: slide.image,
        timestamp: slide.timestamp,
        timestampSeconds: slide.timestampSeconds,
      },
    });
  } catch (err) {
    next(err);
  } finally {
    cleanupTempFile(tempCookiesPath);
  }
}

/**
 * POST /api/transcript — Fetch timestamped YouTube captions
 */
async function fetchTranscript(req, res, next) {
  let tempCookiesPath = null;
  try {
    const { videoUrl } = req.body || {};
    if (!videoUrl || !isValidYouTubeUrl(videoUrl)) {
      throw createError('Please enter a valid YouTube URL', 400);
    }
    const videoId = extractVideoId(videoUrl);
    const canonicalUrl = buildUrl(videoId);
    const resolved = resolveRequestAuth(req.body);
    tempCookiesPath = resolved.tempCookiesPath;

    const t0 = Date.now();
    const data = await getTranscript(canonicalUrl, resolved.auth);
    res.json({
      success: true,
      videoId,
      available: data.available,
      transcript: data.transcript,
      transcriptMs: Date.now() - t0,
    });
  } catch (err) {
    next(err);
  } finally {
    cleanupTempFile(tempCookiesPath);
  }
}

/**
 * GET /api/timings — Recent persisted slide & download timing records
 */
function getTimings(_req, res) {
  res.json({
    success: true,
    timings: readRecentTimings(30),
  });
}

function getTier(durationSeconds) {
  if (durationSeconds <= 1800) {
    return { level: 1, label: 'Short', chunks: 1, estimatedTime: '1-3 min' };
  }
  if (durationSeconds <= 7200) {
    const chunks = Math.ceil(durationSeconds / 1800);
    return { level: 2, label: 'Medium', chunks, estimatedTime: '5-15 min' };
  }
  if (durationSeconds <= 21600) {
    const chunks = Math.ceil(durationSeconds / 3600);
    return { level: 3, label: 'Long', chunks, estimatedTime: '10-30 min' };
  }
  const chunks = Math.ceil(durationSeconds / 3600);
  return { level: 4, label: 'Ultra Long', chunks, estimatedTime: '20-60 min' };
}

module.exports = {
  extract,
  preflight,
  startExtract,
  streamExtractStatus,
  getExtractResult,
  captureFrame,
  fetchTranscript,
  getTimings,
};
