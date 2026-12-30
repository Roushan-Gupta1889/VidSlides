/**
 * Unified Video Downloader Service
 * Reuses shared yt-dlp / ffmpeg / auth helpers from VidSlides server.
 */

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { getRawVideoInfo } = require('./videoService');
const { dataPath } = require('../utils/paths');
const {
  getYtdlpPath,
  getFFmpegDir,
  buildYtdlpDownloadPerfArgs,
  runWithYtdlpStrategies,
  ytdlpSpawnOptions,
} = require('../utils/ytdlp');

const DOWNLOADS_DIR = dataPath('downloads');
if (!fs.existsSync(DOWNLOADS_DIR)) {
  fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
}

function sanitizeFilename(name) {
  return (name || 'video')
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120) || 'video';
}

function formatDuration(seconds) {
  if (!seconds || Number.isNaN(seconds)) return '—';
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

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
 * Fetch metadata and available downloadable MP4 quality tiers.
 */
async function getDownloadInfo(url, auth) {
  const info = await getRawVideoInfo(url, auth);
  const formats = Array.isArray(info.formats) ? info.formats : [];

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
    }));

  const videoOnly = formats
    .filter((f) => f.vcodec && f.vcodec !== 'none' && (!f.acodec || f.acodec === 'none') && f.ext === 'mp4')
    .map((f) => ({
      id: f.format_id,
      label: `${f.height || '?'}p MP4 (HD, merges with audio)`,
      height: f.height || 0,
      fps: f.fps || null,
      ext: f.ext,
      filesize: f.filesize || f.filesize_approx || null,
    }));

  const dedupe = (list) => {
    const byHeight = new Map();
    for (const f of list) {
      const prev = byHeight.get(f.height);
      if (!prev || (f.filesize || 0) > (prev.filesize || 0)) {
        byHeight.set(f.height, f);
      }
    }
    return [...byHeight.values()].sort((a, b) => (b.height || 0) - (a.height || 0));
  };

  const progList = dedupe(progressive);
  const progHeights = new Set(progList.map((p) => p.height));

  const qualities = [
    ...progList.map((f) => ({ ...f, kind: 'progressive' })),
    ...dedupe(videoOnly)
      .filter((f) => !progHeights.has(f.height))
      .map((f) => ({ ...f, kind: 'video-only', label: `${f.height}p MP4 (HD, merges with audio)` })),
  ].sort((a, b) => (b.height || 0) - (a.height || 0));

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

function buildFormatSelector(quality) {
  const h = Number(quality);
  if (!h || Number.isNaN(h)) {
    return 'best[ext=mp4][acodec!=none][vcodec!=none]/best[ext=mp4]/best';
  }
  return (
    `bestvideo[height<=${h}][ext=mp4]+bestaudio[ext=m4a]/` +
    `best[height<=${h}][ext=mp4]/` +
    `best[height<=${h}]/best`
  );
}

function cleanJobArtifacts(jobId) {
  try {
    for (const f of fs.readdirSync(DOWNLOADS_DIR)) {
      if (f.startsWith(`${jobId}.`)) {
        try { fs.unlinkSync(path.join(DOWNLOADS_DIR, f)); } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
}

function downloadAttempt(ytdlpPath, ffmpegDir, url, { jobId, quality, downloadFilename, diskOutPath }, networkArgs, onProgress) {
  cleanJobArtifacts(jobId);

  return new Promise((resolve, reject) => {
    const outputTemplate = diskOutPath.replace(/\.mp4$/, '.%(ext)s');
    const args = [
      '-f', buildFormatSelector(quality),
      '--merge-output-format', 'mp4',
      '--ffmpeg-location', ffmpegDir,
      '--no-playlist',
      '--no-warnings',
      '--no-part',
      '--newline',
      ...buildYtdlpDownloadPerfArgs(),
      ...networkArgs,
      '-o', outputTemplate,
      url,
    ];

    const proc = spawn(ytdlpPath, args, ytdlpSpawnOptions());
    let stderrBuf = '';
    let lastReportedPct = -1;
    let settled = false;

    const timeoutHandle = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { proc.kill('SIGKILL'); } catch { /* ignore */ }
        reject(new Error('Download timed out'));
      }
    }, 20 * 60 * 1000);

    const parseLine = (line) => {
      const m = line.match(/\[download\]\s+(\d+\.\d+)%\s+of\s+~?([\d.]+\s*\S+)\s+at\s+([\d.]+\s*\S+)(?:\s+ETA\s+(\S+))?/);
      if (m && typeof onProgress === 'function') {
        const pct = parseFloat(m[1]);
        if (!Number.isNaN(pct) && pct !== lastReportedPct) {
          lastReportedPct = pct;
          onProgress({
            phase: 'download',
            percent: pct,
            size: m[2].trim(),
            speed: m[3].trim(),
            eta: m[4] || null,
          });
        }
      } else if (line.includes('[Merger]') && typeof onProgress === 'function') {
        onProgress({ phase: 'merging', percent: 100, size: null, speed: null, eta: null });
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

      const candidates = [
        diskOutPath,
        diskOutPath.replace(/\.mp4$/, '.mkv'),
        diskOutPath.replace(/\.mp4$/, '.webm'),
      ];
      const found = candidates.find((p) => fs.existsSync(p) && fs.statSync(p).size > 0);
      if (!found) {
        return reject(new Error('Download finished but output file is missing.'));
      }

      let finalPath = found;
      if (found !== diskOutPath) {
        try {
          fs.renameSync(found, diskOutPath);
          finalPath = diskOutPath;
        } catch {
          finalPath = found;
        }
      }

      const sizeBytes = fs.statSync(finalPath).size;
      resolve({ filePath: finalPath, filename: downloadFilename, sizeBytes });
    });
  });
}

/**
 * Download video + audio at the requested quality tier using cookieless-first waterfall.
 */
async function downloadVideoAtQuality(url, { jobId, quality, titleHint, auth }, onProgress) {
  const ytdlpPath = getYtdlpPath();
  const ffmpegDir = getFFmpegDir();
  const safeTitle = sanitizeFilename(titleHint || 'video');
  const downloadFilename = `${safeTitle} [${quality}p].mp4`;
  const diskOutPath = path.join(DOWNLOADS_DIR, `${jobId}.mp4`);

  try {
    return await runWithYtdlpStrategies(auth, (strategy, networkArgs) => {
      console.log(`[downloader] Trying strategy=${strategy.name} (${quality}p)`);
      return downloadAttempt(
        ytdlpPath,
        ffmpegDir,
        url,
        { jobId, quality, downloadFilename, diskOutPath },
        networkArgs,
        onProgress
      );
    }, 'downloader:dl');
  } catch (err) {
    cleanJobArtifacts(jobId);
    const low = String(err.message || '').toLowerCase();
    if (low.includes('sign in to confirm') || low.includes('not a bot')) {
      throw new Error('YouTube blocked this download with a bot check across all clients. Configure cookies in auth or server env.');
    }
    throw err;
  }
}

function streamFileToResponse(req, res, filePath, filename) {
  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const range = req.headers.range;
  const asciiFallback = filename.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '');

  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`
  );
  res.setHeader('Accept-Ranges', 'bytes');

  const pipeFile = (opts) => {
    const stream = fs.createReadStream(filePath, opts);
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  };

  const m = typeof range === 'string' ? range.match(/^bytes=(\d*)-(\d*)$/) : null;
  if (m && (m[1] || m[2])) {
    let start;
    let end;
    if (m[1]) {
      start = parseInt(m[1], 10);
      end = m[2] ? Math.min(parseInt(m[2], 10), fileSize - 1) : fileSize - 1;
    } else {
      start = Math.max(0, fileSize - parseInt(m[2], 10));
      end = fileSize - 1;
    }
    if (start >= fileSize || start > end) {
      res.status(416);
      res.setHeader('Content-Range', `bytes */${fileSize}`);
      return res.end();
    }
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
    res.setHeader('Content-Length', end - start + 1);
    return pipeFile({ start, end });
  }

  res.setHeader('Content-Length', fileSize);
  return pipeFile();
}

module.exports = {
  getDownloadInfo,
  downloadVideoAtQuality,
  streamFileToResponse,
  formatBytes,
  DOWNLOADS_DIR,
};
