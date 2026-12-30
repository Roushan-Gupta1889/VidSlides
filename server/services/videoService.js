/**
 * Video Service — Layer 1 Core
 * Handles video metadata (pre-flight) and video-only H.264 downloading via yt-dlp
 */

const { execFile, spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const {
  getYtdlpPath,
  getFFmpegDir,
  buildYtdlpNetworkArgs,
  buildYtdlpDownloadPerfArgs,
  runWithYtdlpStrategies,
  ytdlpSpawnOptions,
} = require('../utils/ytdlp');
const { dataPath } = require('../utils/paths');

const VIDEOS_DIR = dataPath('videos');
const RAW_INFO_TTL_MS = 15 * 60 * 1000;
const RAW_INFO_MAX_ENTRIES = 50;
const rawInfoCache = new Map();

// Ensure directory exists
if (!fs.existsSync(VIDEOS_DIR)) {
  fs.mkdirSync(VIDEOS_DIR, { recursive: true });
}

function getCachedRawInfo(url) {
  const entry = rawInfoCache.get(url);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > RAW_INFO_TTL_MS) {
    rawInfoCache.delete(url);
    return null;
  }
  return entry.info;
}

function formatYtdlpError(raw, fallbackMsg) {
  const low = String(raw || '').toLowerCase();
  if (low.includes('private video') || low.includes('this video is unavailable') || low.includes('video unavailable')) {
    return 'This YouTube video is private or unavailable.';
  }
  if (low.includes('sign in to confirm') || low.includes('not a bot')) {
    return 'YouTube blocked this request with a bot check across all clients. Configure cookies in auth or server env.';
  }
  return fallbackMsg;
}

/**
 * Fetch raw yt-dlp JSON metadata WITHOUT downloading (cookieless-first waterfall)
 *
 * @param {string} url - YouTube URL
 * @param {object} [auth] - Optional yt-dlp cookie/browser auth
 * @returns {Promise<object>} Raw yt-dlp info JSON
 */
async function getRawVideoInfo(url, auth, { useCache = true } = {}) {
  const hasAuth = Boolean(auth && (auth.browser || auth.cookiesFile));
  if (useCache && !hasAuth) {
    const cached = getCachedRawInfo(url);
    if (cached) return cached;
  }

  const ytdlpPath = getYtdlpPath();

  try {
    const info = await runWithYtdlpStrategies(auth, (_strategy, networkArgs) => {
      const args = [
        '--dump-json',
        '--no-warnings',
        '--no-playlist',
        '--skip-download',
        ...networkArgs,
        url,
      ];

      return new Promise((resolve, reject) => {
        execFile(ytdlpPath, args, ytdlpSpawnOptions({ maxBuffer: 64 * 1024 * 1024, timeout: 60_000 }), (error, stdout, stderr) => {
          if (error) {
            const msg = (stderr && stderr.toString().trim()) || error.message;
            return reject(new Error(msg));
          }
          try {
            resolve(JSON.parse(stdout));
          } catch {
            reject(new Error('Failed to parse video metadata'));
          }
        });
      });
    }, 'videoService:meta');

    if (!hasAuth) {
      rawInfoCache.delete(url);
      rawInfoCache.set(url, { info, cachedAt: Date.now() });
      while (rawInfoCache.size > RAW_INFO_MAX_ENTRIES) {
        rawInfoCache.delete(rawInfoCache.keys().next().value);
      }
    }
    return info;
  } catch (err) {
    console.error('[videoService] yt-dlp meta error:', err.message);
    throw new Error(formatYtdlpError(err.message, 'Failed to fetch video metadata. Check if the URL is valid.'));
  }
}

/**
 * Pre-flight: Get normalized video metadata WITHOUT downloading
 *
 * @param {string} url - YouTube URL
 * @param {object} [auth] - Optional auth descriptor
 * @returns {Promise<{title, duration, thumbnail, videoId, uploader, uploadDate}>}
 */
async function getVideoMeta(url, auth) {
  const info = await getRawVideoInfo(url, auth);
  return {
    videoId: info.id,
    title: info.title || 'Untitled Video',
    duration: info.duration || 0,
    thumbnail: info.thumbnail || null,
    uploader: info.uploader || info.channel || 'Unknown',
    uploadDate: info.upload_date || null,
  };
}

/**
 * Video-only stream for slide extraction. H.264 at <=30fps: slides gain nothing from 60fps,
 * it halves the bytes, and H.264 keyframes scan fastest. Combined streams are the fallback
 * for clients (android_vr / web_embedded) that expose no separate video formats.
 */
function buildSlideFormatSelector(maxHeight) {
  return (
    `bestvideo[height<=${maxHeight}][fps<=30][vcodec^=avc1][ext=mp4]/` +
    `bestvideo[height<=${maxHeight}][vcodec^=avc1][ext=mp4]/` +
    `bestvideo[height<=${maxHeight}][ext=mp4]/` +
    `best[height<=${maxHeight}][ext=mp4]/` +
    `best[height<=${maxHeight}]/best`
  );
}

function downloadVideoAttempt(ytdlpPath, ffmpegDir, source, videoId, outputPath, options, networkArgs, onProgress) {
  cleanStaleFiles(videoId);
  // Download under a temp name so an interrupted transfer never looks like a cached video.
  const tmpPath = outputPath.replace(/\.mp4$/, '.dl.mp4');
  const tmpCandidates = ['.dl.mp4', '.dl.mkv', '.dl.webm'].map((ext) => outputPath.replace(/\.mp4$/, ext));
  for (const p of tmpCandidates) {
    try { fs.unlinkSync(p); } catch { /* ignore */ }
  }

  const maxHeight = Number(options.quality) || Number(process.env.SLIDE_MAX_HEIGHT) || 720;
  const outputTemplate = outputPath.replace(/\.mp4$/, '.dl.%(ext)s');
  const args = [
    '-f', buildSlideFormatSelector(maxHeight),
    '--ffmpeg-location', ffmpegDir,
    '--no-playlist',
    '--no-warnings',
    '--no-part',
    '--newline',
    ...buildYtdlpDownloadPerfArgs(),
    ...networkArgs,
    '-o', outputTemplate,
    ...(source.infoJsonPath ? ['--load-info-json', source.infoJsonPath] : [source.url]),
  ];

  return new Promise((resolve, reject) => {
    const proc = spawn(ytdlpPath, args, ytdlpSpawnOptions());
    let stderrBuf = '';
    let lastReportedPct = -1;
    let settled = false;

    const timeoutHandle = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { proc.kill('SIGKILL'); } catch { /* ignore */ }
        reject(new Error('Video download timed out'));
      }
    }, 15 * 60 * 1000);

    const parseLine = (line) => {
      const m = line.match(/\[download\]\s+(\d+\.\d+)%\s+of\s+~?([\d.]+\s*\S+)\s+at\s+([\d.]+\s*\S+)(?:\s+ETA\s+(\S+))?/);
      if (m && typeof onProgress === 'function') {
        const pct = parseFloat(m[1]);
        if (!Number.isNaN(pct) && Math.floor(pct) !== lastReportedPct) {
          lastReportedPct = Math.floor(pct);
          onProgress({
            percent: pct,
            size: m[2].trim(),
            speed: m[3].trim(),
            eta: m[4] || null,
          });
        }
      }
    };

    const handleChunk = (chunk) => {
      for (const line of chunk.toString().split(/\r?\n/)) {
        if (line.trim()) parseLine(line);
      }
    };

    proc.stdout.on('data', handleChunk);
    proc.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString();
      handleChunk(chunk);
    });

    proc.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      reject(new Error(`Failed to spawn yt-dlp: ${err.message}`));
    });

    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);

      if (code !== 0) {
        const tail = stderrBuf.split(/\r?\n/).filter(Boolean).slice(-5).join('\n');
        return reject(new Error(tail || `yt-dlp exited with code ${code}`));
      }

      const produced = tmpCandidates.find((p) => fs.existsSync(p) && fs.statSync(p).size > 0);
      if (!produced) {
        return reject(new Error('Video download completed but output file was not found.'));
      }
      if (produced !== tmpPath) {
        console.log(`[videoService] Downloaded ${path.extname(produced)} container for ${videoId}; ffmpeg reads it as-is`);
      }
      fs.renameSync(produced, outputPath);

      console.log(`[videoService] Download complete: ${videoId} (${(fs.statSync(outputPath).size / 1024 / 1024).toFixed(1)} MB)`);
      resolve(outputPath);
    });
  });
}

/**
 * Locate any already-cached full MP4 on disk at >= requested quality.
 */
function findCachedFullVideo(videoId, minHeight = 480) {
  const qualityCandidates = [1080, 720, 480, 360].filter((h) => h >= minHeight);
  for (const h of qualityCandidates) {
    const p = path.join(VIDEOS_DIR, `${videoId}_${h}.mp4`);
    if (fs.existsSync(p) && fs.statSync(p).size > 0) {
      return p;
    }
  }
  const legacyPath = path.join(VIDEOS_DIR, `${videoId}.mp4`);
  if (minHeight <= 720 && fs.existsSync(legacyPath) && fs.statSync(legacyPath).size > 0) {
    return legacyPath;
  }
  return null;
}

function touchFile(filePath) {
  try {
    const now = new Date();
    fs.utimesSync(filePath, now, now);
  } catch { /* ignore */ }
}

/**
 * Download the full video-only stream (prefer H.264 at requested quality) for slide extraction.
 * Time ranges are applied while scanning the local file: a full sequential download is several
 * times faster than yt-dlp's ffmpeg-based section download, gives exact timestamps, and is
 * reused by Resample and frame capture.
 */
async function downloadVideo(url, videoId, options = {}, onProgress) {
  const ytdlpPath = getYtdlpPath();
  const maxHeight = Number(options.quality) || Number(process.env.SLIDE_MAX_HEIGHT) || 720;

  const cachedFull = findCachedFullVideo(videoId, maxHeight);
  if (cachedFull) {
    console.log(`[videoService] Reusing cached video (${path.basename(cachedFull)}) for ${videoId}`);
    touchFile(cachedFull);
    if (typeof onProgress === 'function') {
      onProgress({ percent: 100, size: null, speed: 'cached', eta: null, cachedVideo: true });
    }
    return { videoPath: cachedFull, isRangeClipped: false, cachedVideo: true };
  }

  const targetName = `${videoId}_${maxHeight}.mp4`;
  const outputPath = path.join(VIDEOS_DIR, targetName);
  const ffmpegDir = getFFmpegDir();
  console.log(`[videoService] Downloading video-only (${maxHeight}p max): ${videoId}...`);

  // Skip a second YouTube extraction round-trip by feeding yt-dlp the metadata from preflight.
  const hasAuth = Boolean(options.auth && (options.auth.browser || options.auth.cookiesFile));
  const cachedInfo = hasAuth ? null : getCachedRawInfo(url);
  if (cachedInfo) {
    const infoJsonPath = path.join(VIDEOS_DIR, `${videoId}_${Date.now().toString(36)}.info.json`);
    try {
      fs.writeFileSync(infoJsonPath, JSON.stringify(cachedInfo));
      const resolvedPath = await downloadVideoAttempt(
        ytdlpPath, ffmpegDir, { infoJsonPath }, videoId, outputPath, options, buildYtdlpNetworkArgs(options.auth, null), onProgress
      );
      return { videoPath: resolvedPath, isRangeClipped: false, cachedVideo: false };
    } catch (err) {
      console.warn(`[videoService] Cached-info download failed, re-extracting: ${String(err.message).slice(0, 160)}`);
    } finally {
      try { fs.unlinkSync(infoJsonPath); } catch { /* ignore */ }
    }
  }

  try {
    const resolvedPath = await runWithYtdlpStrategies(options.auth, (strategy, networkArgs) => {
      console.log(`[videoService] Trying strategy=${strategy.name} for ${videoId}`);
      return downloadVideoAttempt(ytdlpPath, ffmpegDir, { url }, videoId, outputPath, options, networkArgs, onProgress);
    }, 'videoService:dl');
    return { videoPath: resolvedPath, isRangeClipped: false, cachedVideo: false };
  } catch (err) {
    cleanStaleFiles(videoId);
    for (const ext of ['.dl.mp4', '.dl.mkv', '.dl.webm']) {
      try { fs.unlinkSync(outputPath.replace(/\.mp4$/, ext)); } catch { /* ignore */ }
    }
    console.error('[videoService] Download error:', err.message);
    throw new Error(formatYtdlpError(err.message, 'Failed to download video'));
  }
}

/**
 * Resolve direct CDN video stream URL via yt-dlp -g for instant remote single-frame capture.
 */
async function getDirectStreamUrl(url, maxHeight = 720, auth) {
  const ytdlpPath = getYtdlpPath();
  const formatSelector = buildSlideFormatSelector(maxHeight);

  return runWithYtdlpStrategies(auth, (_strategy, networkArgs) => {
    const args = ['-g', '--no-playlist', '--no-warnings', '-f', formatSelector, ...networkArgs, url];
    return new Promise((resolve, reject) => {
      execFile(ytdlpPath, args, ytdlpSpawnOptions({ maxBuffer: 4 * 1024 * 1024, timeout: 30_000 }), (error, stdout, stderr) => {
        if (error) {
          return reject(new Error((stderr && stderr.toString().trim()) || error.message));
        }
        const streamUrl = String(stdout || '').split(/\r?\n/).find((line) => line.startsWith('http'));
        if (!streamUrl) return reject(new Error('No stream URL returned'));
        resolve(streamUrl.trim());
      });
    });
  }, 'videoService:stream-url');
}

function formatCueTime(sec) {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(rem)}` : `${m}:${pad(rem)}`;
}

/**
 * Fetch timestamped captions/transcript from YouTube metadata without downloading video.
 */
async function getTranscript(url, auth) {
  const info = await getRawVideoInfo(url, auth);
  const pickTrackList = (dict) => {
    if (!dict || typeof dict !== 'object') return null;
    for (const key of ['en', 'en-US', 'en-GB', 'en-orig']) {
      if (Array.isArray(dict[key]) && dict[key].length > 0) return dict[key];
    }
    const firstKey = Object.keys(dict).find((k) => k.startsWith('en') && Array.isArray(dict[k]) && dict[k].length > 0)
      || Object.keys(dict).find((k) => Array.isArray(dict[k]) && dict[k].length > 0);
    return firstKey ? dict[firstKey] : null;
  };

  const tracks = pickTrackList(info.subtitles) || pickTrackList(info.automatic_captions);
  if (!tracks) return { available: false, transcript: [] };

  const json3 = tracks.find((t) => t.ext === 'json3') || tracks[0];
  if (!json3?.url) return { available: false, transcript: [] };

  let fetchUrl = json3.url;
  if (json3.ext !== 'json3' && !fetchUrl.includes('fmt=')) {
    fetchUrl += `${fetchUrl.includes('?') ? '&' : '?'}fmt=json3`;
  }

  try {
    const resp = await fetch(fetchUrl);
    if (!resp.ok) return { available: false, transcript: [] };
    const raw = await resp.json();
    const events = Array.isArray(raw?.events) ? raw.events : [];
    const cues = [];
    for (const ev of events) {
      if (!Array.isArray(ev.segs) || typeof ev.tStartMs !== 'number') continue;
      const text = ev.segs.map((s) => s.utf8 || '').join('').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const timestampSeconds = Math.floor(ev.tStartMs / 1000);
      const prev = cues[cues.length - 1];
      if (prev && timestampSeconds - prev.timestampSeconds < 6 && prev.text.length < 110) {
        prev.text = `${prev.text} ${text}`.trim();
      } else {
        cues.push({
          timestamp: formatCueTime(timestampSeconds),
          timestampSeconds,
          text,
        });
      }
    }
    return { available: cues.length > 0, transcript: cues };
  } catch {
    return { available: false, transcript: [] };
  }
}

/**
 * Clean up stale partial/unmerged files for a videoId
 */
function cleanStaleFiles(videoId) {
  try {
    const files = fs.readdirSync(VIDEOS_DIR);
    for (const file of files) {
      if (file.startsWith(videoId) && /\.(part|ytdl|temp|tmp)$/i.test(file)) {
        const fullPath = path.join(VIDEOS_DIR, file);
        fs.unlinkSync(fullPath);
        console.log(`[videoService] Cleaned stale file: ${file}`);
      }
    }
  } catch {
    // Non-critical
  }
}

module.exports = {
  getRawVideoInfo,
  getVideoMeta,
  downloadVideo,
  findCachedFullVideo,
  getDirectStreamUrl,
  getTranscript,
};
