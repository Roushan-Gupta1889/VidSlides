/**
 * Temp File Cleanup Utility
 * Removes old video/frame files and caps the video cache size to prevent disk bloat
 */

const fs = require('fs');
const path = require('path');

const { DATA_DIR: STORAGE_DIR } = require('./paths');
const isProduction = process.env.NODE_ENV === 'production';
const minutes = (envName, fallbackMin) => (Number(process.env[envName]) || fallbackMin) * 60 * 1000;

// Locally the disk is the user's own, so keep videos/frames long enough to resample or re-export.
const VIDEO_MAX_AGE_MS = minutes('VIDEO_TTL_MIN', isProduction ? 60 : 24 * 60);
const FRAMES_MAX_AGE_MS = minutes('FRAMES_TTL_MIN', isProduction ? 120 : 24 * 60);
const EXPORT_MAX_AGE_MS = 30 * 60 * 1000;
const DOWNLOAD_MAX_AGE_MS = minutes('DOWNLOAD_TTL_MIN', 30);
const VIDEO_CACHE_MAX_BYTES = (Number(process.env.VIDEO_CACHE_MAX_MB) || (isProduction ? 3072 : 20480)) * 1024 * 1024;

/**
 * Remove files older than maxAgeMs from a directory
 * @param {string} dir
 * @param {number} [maxAgeMs]
 */
function cleanDir(dir, maxAgeMs) {
  if (!fs.existsSync(dir)) return;

  const now = Date.now();
  const entries = fs.readdirSync(dir, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    try {
      const stat = fs.statSync(fullPath);
      if (now - stat.mtimeMs > maxAgeMs) {
        if (entry.isDirectory()) {
          fs.rmSync(fullPath, { recursive: true, force: true });
        } else {
          fs.unlinkSync(fullPath);
        }
        console.log(`[cleanup] Removed: ${entry.name}`);
      }
    } catch (err) {
      console.error(`[cleanup] Error removing ${entry.name}:`, err.message);
    }
  }
}

/**
 * Evict least-recently-used videos until the cache fits in maxBytes.
 */
function capDirSize(dir, maxBytes) {
  if (!fs.existsSync(dir)) return;
  const files = [];
  let total = 0;
  for (const name of fs.readdirSync(dir)) {
    try {
      const stat = fs.statSync(path.join(dir, name));
      if (!stat.isFile()) continue;
      files.push({ name, size: stat.size, mtimeMs: stat.mtimeMs });
      total += stat.size;
    } catch { /* ignore */ }
  }
  if (total <= maxBytes) return;
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const f of files) {
    if (total <= maxBytes) break;
    // Leave in-progress downloads alone
    if (/\.dl\.\w+$/.test(f.name) && Date.now() - f.mtimeMs < 5 * 60 * 1000) continue;
    try {
      fs.unlinkSync(path.join(dir, f.name));
      total -= f.size;
      console.log(`[cleanup] Evicted (cache full): ${f.name}`);
    } catch { /* ignore */ }
  }
}

/**
 * Run cleanup on all temp directories
 */
function runCleanup() {
  console.log('[cleanup] Running temp file cleanup...');
  cleanDir(path.join(STORAGE_DIR, 'videos'), VIDEO_MAX_AGE_MS);
  capDirSize(path.join(STORAGE_DIR, 'videos'), VIDEO_CACHE_MAX_BYTES);
  cleanDir(path.join(STORAGE_DIR, 'frames'), FRAMES_MAX_AGE_MS);
  cleanDir(path.join(STORAGE_DIR, 'exports'), EXPORT_MAX_AGE_MS);
  cleanDir(path.join(STORAGE_DIR, 'downloads'), DOWNLOAD_MAX_AGE_MS);
  cleanDir(path.join(STORAGE_DIR, 'cookies'), DOWNLOAD_MAX_AGE_MS);
  console.log('[cleanup] Cleanup complete');
}

/**
 * Schedule periodic cleanup
 * @param {number} intervalMs - default 15 minutes
 */
function scheduleCleanup(intervalMs = 15 * 60 * 1000) {
  // Run once on startup
  runCleanup();
  // Then periodically
  const timer = setInterval(runCleanup, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

module.exports = { runCleanup, scheduleCleanup };
