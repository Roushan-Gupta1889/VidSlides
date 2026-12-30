/**
 * YouTube Downloader — yt-dlp wrapper service.
 *
 * Responsibilities:
 *   - Fetch video metadata (title, thumbnail, duration, channel)
 *   - List available formats grouped by quality tier
 *   - Download a video at the requested quality, merging best video + best audio via ffmpeg
 *
 * All heavy lifting is delegated to the system `yt-dlp` binary. We rely on the
 * `ffmpeg-static` npm package so ffmpeg is bundled cross-platform.
 */

const { execFile, spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const FFMPEG_PATH = require('ffmpeg-static');
const FFMPEG_DIR = path.dirname(FFMPEG_PATH);
const {
  SUPPORTED_BROWSERS,
  getYtdlpPath,
  buildYtdlpDownloadPerfArgs,
  runWithYtdlpStrategies,
  createDownloadTimer,
} = require('../../../server/utils/ytdlp');

const DOWNLOADS_DIR = path.join(__dirname, '..', 'downloads');
if (!fs.existsSync(DOWNLOADS_DIR)) {
  fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
}

const YT_URL_RE = /^(https?:\/\/)?(www\.)?(youtube\.com\/(watch\?v=|shorts\/|embed\/)|youtu\.be\/)[\w-]{11}/i;

/**
 * Verify a YouTube URL is well-formed.
 */
function isValidYouTubeUrl(url) {
  return typeof url === 'string' && YT_URL_RE.test(url.trim());
}

/**
 * Strip characters that are unsafe in filenames.
 */
function sanitizeFilename(name) {
  return (name || 'video')
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120) || 'video';
}

/**
 * Format duration in seconds as `H:MM:SS` or `M:SS`.
 */
function formatDuration(seconds) {
  if (!seconds || Number.isNaN(seconds)) return '—';
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

/**
 * Format bytes as human-readable size.
 */
function formatBytes(bytes) {
  if (!bytes) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let n = bytes;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(n >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

/**
 * Run yt-dlp and return stdout as a string.
 */
function runYtdlp(args, { maxBuffer = 32 * 1024 * 1024, timeout = 60_000 } = {}) {
  const ytdlpPath = getYtdlpPath();
  return new Promise((resolve, reject) => {
    execFile(ytdlpPath, args, { maxBuffer, timeout }, (error, stdout, stderr) => {
      if (error) {
        return reject(new Error((stderr && stderr.toString().trim()) || error.message));
      }
      resolve({ stdout: stdout.toString(), stderr: stderr ? stderr.toString() : '' });
    });
  });
}

/**
 * Fetch full video metadata without downloading anything.
 * Uses cookieless-first YouTube client waterfall before any env cookies.
 */
async function getMetadata(url, auth) {
  const { stdout } = await runWithYtdlpStrategies(auth, (_strategy, networkArgs) => {
    const args = [
      '--dump-json',
      '--no-warnings',
      '--no-playlist',
      '--skip-download',
      ...networkArgs,
      url,
    ];
    return runYtdlp(args, { maxBuffer: 64 * 1024 * 1024 });
  }, 'downloader-ui:meta');

  let info;
  try {
    info = JSON.parse(stdout);
  } catch (err) {
    throw new Error('Failed to parse video metadata from yt-dlp');
  }

  const formats = Array.isArray(info.formats) ? info.formats : [];

  // Map raw yt-dlp formats to a curated list of progressive (video+audio) MP4s.
  // We prefer progressive MP4s because they download as a single file with no merge step.
  const progressive = formats
    .filter((f) => f.vcodec && f.vcodec !== 'none' && f.acodec && f.acodec !== 'none' && f.ext === 'mp4')
    .map((f) => ({
      id: f.format_id,
      label: `${f.height || '?'}p MP4`,
      height: f.height || 0,
      fps: f.fps || null,
      ext: f.ext,
      filesize: f.filesize || f.filesize_approx || null,
      tbr: f.tbr || null,
      vcodec: f.vcodec,
      acodec: f.acodec,
    }));

  // Also collect highest-res video-only MP4s so we can offer 1080p/1440p/2160p
  // when no progressive stream exists at that height.
  const videoOnly = formats
    .filter((f) => f.vcodec && f.vcodec !== 'none' && (!f.acodec || f.acodec === 'none') && f.ext === 'mp4')
    .map((f) => ({
      id: f.format_id,
      label: `${f.height || '?'}p MP4 (video-only, merges with audio)`,
      height: f.height || 0,
      fps: f.fps || null,
      ext: f.ext,
      filesize: f.filesize || f.filesize_approx || null,
      vcodec: f.vcodec,
    }));

  // Deduplicate qualities by height, keeping the highest-bitrate option per height.
  const dedupe = (list) => {
    const byHeight = new Map();
    for (const f of list) {
      const key = f.height;
      const prev = byHeight.get(key);
      if (!prev || (f.filesize || 0) > (prev.filesize || 0)) {
        byHeight.set(key, f);
      }
    }
    return [...byHeight.values()].sort((a, b) => (b.height || 0) - (a.height || 0));
  };

  const qualities = [
    ...dedupe(progressive).map((f) => ({ ...f, kind: 'progressive' })),
    ...dedupe(videoOnly)
      .filter((f) => !dedupe(progressive).some((p) => p.height === f.height))
      .map((f) => ({ ...f, kind: 'video-only', label: `${f.height}p MP4 (HD, merges with audio)` })),
  ];

  // Best audio-only stream, useful as a fallback preview / size reference.
  const bestAudio = formats
    .filter((f) => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none'))
    .sort((a, b) => (b.abr || 0) - (a.abr || 0))[0];

  return {
    id: info.id,
    title: info.title || 'Untitled Video',
    uploader: info.uploader || info.channel || 'Unknown',
    duration: info.duration || 0,
    durationFormatted: formatDuration(info.duration),
    thumbnail: info.thumbnail || null,
    webpage_url: info.webpage_url || url,
    qualities,
    bestAudio: bestAudio
      ? { id: bestAudio.format_id, label: `Audio ${Math.round(bestAudio.abr || 0)}kbps`, ext: bestAudio.ext }
      : null,
  };
}

/**
 * Build the yt-dlp format selector that targets a specific height tier.
 * Falls back gracefully when the requested tier is unavailable.
 */
function buildFormatSelector(quality) {
  const h = Number(quality);
  if (!h || Number.isNaN(h)) {
    // Best possible single-file MP4.
    return 'best[ext=mp4][acodec!=none][vcodec!=none]/best[ext=mp4]/best';
  }
  // Prefer progressive (video+audio) at the exact height, then video-only at that height
  // merged with best audio, then step down progressively.
  return (
    `bestvideo[height<=${h}][ext=mp4]+bestaudio[ext=m4a]/` +
    `best[height<=${h}][ext=mp4]/` +
    `best[height<=${h}]/best`
  );
}

function cleanAttemptFiles(outPath) {
  for (const p of [outPath, outPath.replace(/\.mp4$/, '.mkv'), outPath.replace(/\.mp4$/, '.webm')]) {
    try {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch {
      // Non-critical
    }
  }
}

function downloadVideoAttempt(ytdlpPath, url, quality, outPath, networkArgs, onProgress) {
  cleanAttemptFiles(outPath);

  return new Promise((resolve, reject) => {
    const outputTemplate = outPath.replace(/\.mp4$/, '.%(ext)s');

    const args = [
      '-f', buildFormatSelector(quality),
      '--merge-output-format', 'mp4',
      '--ffmpeg-location', FFMPEG_DIR,
      '--no-playlist',
      '--no-warnings',
      '--no-part',
      '--newline', // ensure each progress line ends with \n so we can parse line-by-line
      ...buildYtdlpDownloadPerfArgs(),
      ...networkArgs,
      '-o', outputTemplate,
      url,
    ];

    const proc = spawn(ytdlpPath, args);
    let stderrBuf = '';
    let lastReportedPct = -1;

    const parseLine = (line) => {
      // Lines look like:  "[download]  42.3% of   123.45MiB at    2.34MiB/s ETA 00:30"
      const m = line.match(/\[download\]\s+(\d+\.\d+)%\s+of\s+~?([\d.]+\s*\S+)\s+at\s+([\d.]+\s*\S+)(?:\s+ETA\s+(\S+))?/);
      if (m && typeof onProgress === 'function') {
        const pct = parseFloat(m[1]);
        const size = m[2].trim();
        const speed = m[3].trim();
        const eta = m[4] || null;
        if (!Number.isNaN(pct) && pct !== lastReportedPct) {
          lastReportedPct = pct;
          onProgress({ phase: 'download', percent: pct, size, speed, eta });
        }
      } else if (line.includes('[Merger]') && typeof onProgress === 'function') {
        onProgress({ phase: 'merging', percent: 100, size: null, speed: null, eta: null });
      }
    };

    const handleChunk = (chunk) => {
      const text = chunk.toString();
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) parseLine(line);
      }
    };

    proc.stdout.on('data', handleChunk);
    proc.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString();
      handleChunk(chunk);
    });

    proc.on('error', (err) => reject(new Error(`Failed to spawn yt-dlp: ${err.message}`)));

    proc.on('close', (code) => {
      if (code !== 0) {
        cleanAttemptFiles(outPath);
        const tail = stderrBuf.split(/\r?\n/).filter(Boolean).slice(-5).join('\n');
        return reject(new Error(`yt-dlp exited with code ${code}. ${tail}`.trim()));
      }

      // yt-dlp may emit a different extension if merge fell back to mkv/webm.
      const candidates = [outPath, outPath.replace(/\.mp4$/, '.mkv'), outPath.replace(/\.mp4$/, '.webm')];
      const found = candidates.find((p) => fs.existsSync(p) && fs.statSync(p).size > 0);
      if (!found) {
        return reject(new Error('Download finished but output file is missing.'));
      }
      // If the found file is not .mp4, rename it for consistency with the user's expectation.
      let finalPath = found;
      if (found !== outPath) {
        try {
          fs.renameSync(found, outPath);
          finalPath = outPath;
        } catch {
          finalPath = found;
        }
      }
      const size = fs.statSync(finalPath).size;
      resolve({ filePath: finalPath, filename: path.basename(finalPath), sizeBytes: size });
    });
  });
}

/**
 * Download a video at the given height tier.
 * Streams yt-dlp's progress lines through the supplied callback so the frontend
 * can show a live progress bar.
 *
 * @returns {Promise<{filePath: string, filename: string, sizeBytes: number}>}
 */
function downloadVideo(url, { quality, titleHint, auth }, onProgress) {
  const ytdlpPath = getYtdlpPath();
  const safeTitle = sanitizeFilename(titleHint || 'video');
  const suffix = Math.random().toString(36).slice(2, 6);
  const outPath = path.join(DOWNLOADS_DIR, `${safeTitle} [${quality}p]_${suffix}.mp4`);

  return runWithYtdlpStrategies(auth, (_strategy, networkArgs) => (
    downloadVideoAttempt(ytdlpPath, url, quality, outPath, networkArgs, onProgress)
  ), 'downloader-ui:dl');
}

/**
 * Stream a saved file to the HTTP response. Supports HTTP Range so the browser
 * can show a real download progress bar for large files.
 */
function streamFileToResponse(res, filePath, filename) {
  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const range = res.req.headers.range;

  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(filename)}"`);
  res.setHeader('Accept-Ranges', 'bytes');

  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : Math.min(start + 1024 * 1024 - 1, fileSize - 1);
    const chunkSize = end - start + 1;
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
    res.setHeader('Content-Length', chunkSize);
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.setHeader('Content-Length', fileSize);
    fs.createReadStream(filePath).pipe(res);
  }
}

module.exports = {
  isValidYouTubeUrl,
  formatBytes,
  formatDuration,
  getMetadata,
  downloadVideo,
  streamFileToResponse,
  createDownloadTimer,
  DOWNLOADS_DIR,
  SUPPORTED_BROWSERS,
};
