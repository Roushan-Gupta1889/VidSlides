/**
 * Shared yt-dlp & ffmpeg helper
 * Centralizes binary discovery, cookieless-first YouTube client waterfall
 * (ported from Secure_Video_Automation_Gitlab/svauto/acquire/youtube.py),
 * optional cookie authentication (for datacenter IPs / private videos),
 * and JS challenge runtime configuration.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, execFile } = require('child_process');

const { DATA_DIR: TMP_DIR } = require('./paths');
const ENV_COOKIES_FILE = path.join(TMP_DIR, 'cookies_env.txt');

const SUPPORTED_BROWSERS = new Set([
  'chrome', 'chromium', 'firefox', 'edge', 'brave', 'opera', 'vivaldi', 'safari',
]);

// Reading browser cookies only makes sense when the server runs on the user's own machine.
const ALLOW_BROWSER_COOKIES = process.env.ALLOW_BROWSER_COOKIES !== undefined
  ? process.env.ALLOW_BROWSER_COOKIES === 'true'
  : process.env.NODE_ENV !== 'production';

let cachedYtdlpPath = null;
let envCookiesInitialized = false;

/**
 * Resolve yt-dlp binary path:
 * 1. Explicit YTDLP_PATH env var
 * 2. System `yt-dlp` on PATH (e.g. Docker / pip install)
 * 3. Bundled binary from yt-dlp-exec package
 */
function getYtdlpPath() {
  if (cachedYtdlpPath) return cachedYtdlpPath;

  if (process.env.YTDLP_PATH && fs.existsSync(process.env.YTDLP_PATH)) {
    cachedYtdlpPath = process.env.YTDLP_PATH;
    return cachedYtdlpPath;
  }

  try {
    execFileSync('yt-dlp', ['--version'], { stdio: 'ignore', timeout: 3000 });
    cachedYtdlpPath = 'yt-dlp';
    return cachedYtdlpPath;
  } catch {
    // System binary not on PATH; check yt-dlp-exec fallback
  }

  try {
    const { YOUTUBE_DL_PATH } = require('yt-dlp-exec/src/constants');
    if (YOUTUBE_DL_PATH && fs.existsSync(YOUTUBE_DL_PATH)) {
      cachedYtdlpPath = YOUTUBE_DL_PATH;
      return cachedYtdlpPath;
    }
  } catch {
    // Ignore if package constant path differs
  }

  cachedYtdlpPath = 'yt-dlp';
  return cachedYtdlpPath;
}

/**
 * Keep a long-running server's yt-dlp current (YouTube changes break old versions).
 * Enabled with YTDLP_AUTO_UPDATE=true; requires the binary to be writable by this process.
 */
function scheduleYtdlpSelfUpdate(intervalMs = 24 * 60 * 60 * 1000) {
  if (process.env.YTDLP_AUTO_UPDATE !== 'true') return null;
  const run = () => {
    execFile(getYtdlpPath(), ['-U'], { timeout: 120_000, windowsHide: true }, (err, stdout) => {
      const line = String(stdout || '').trim().split(/\r?\n/).pop();
      console.log(`[yt-dlp] self-update: ${err ? `failed (${err.message.slice(0, 120)})` : line || 'ok'}`);
    });
  };
  const timer = setInterval(run, intervalMs);
  timer.unref?.();
  return timer;
}

/**
 * Resolve ffmpeg directory from ffmpeg-static (or fallback to system PATH).
 */
function getFFmpegDir() {
  if (process.env.FFMPEG_PATH && fs.existsSync(process.env.FFMPEG_PATH)) {
    return path.dirname(process.env.FFMPEG_PATH);
  }
  try {
    const ffmpegBin = require('ffmpeg-static');
    if (ffmpegBin && fs.existsSync(ffmpegBin)) {
      return path.dirname(ffmpegBin);
    }
  } catch {
    // Fallback to system ffmpeg
  }
  return 'ffmpeg';
}

/**
 * Resolve server-configured cookies file path (from YTDLP_COOKIES_PATH or YTDLP_COOKIES_B64).
 */
function getEnvCookiesPath() {
  if (process.env.YTDLP_COOKIES_PATH && fs.existsSync(process.env.YTDLP_COOKIES_PATH)) {
    return process.env.YTDLP_COOKIES_PATH;
  }

  if (process.env.YTDLP_COOKIES_B64) {
    if (!envCookiesInitialized || !fs.existsSync(ENV_COOKIES_FILE)) {
      if (!fs.existsSync(TMP_DIR)) {
        fs.mkdirSync(TMP_DIR, { recursive: true });
      }
      // yt-dlp saves refreshed cookies back into the jar. Keep that newer jar across restarts
      // (persistent volume) unless the operator supplied different cookies.
      const raw = process.env.YTDLP_COOKIES_B64.trim();
      const fingerprint = crypto.createHash('sha256').update(raw).digest('hex');
      const fingerprintFile = `${ENV_COOKIES_FILE}.sha256`;
      const sameSource = fs.existsSync(ENV_COOKIES_FILE)
        && fs.existsSync(fingerprintFile)
        && fs.readFileSync(fingerprintFile, 'utf8').trim() === fingerprint;
      if (!sameSource) {
        const decoded = Buffer.from(raw, 'base64').toString('utf8');
        if (decoded.trim()) {
          fs.writeFileSync(ENV_COOKIES_FILE, decoded, 'utf8');
          fs.writeFileSync(fingerprintFile, fingerprint, 'utf8');
        }
      }
      envCookiesInitialized = fs.existsSync(ENV_COOKIES_FILE);
    }
    if (fs.existsSync(ENV_COOKIES_FILE)) {
      return ENV_COOKIES_FILE;
    }
  }

  return null;
}

function hasRequestAuth(auth) {
  if (!auth || typeof auth !== 'object') return false;
  const hasBrowser = Boolean(auth.browser && SUPPORTED_BROWSERS.has(String(auth.browser).toLowerCase()));
  const hasCookies = Boolean(auth.cookiesFile && typeof auth.cookiesFile === 'string' && fs.existsSync(auth.cookiesFile));
  return hasBrowser || hasCookies;
}

/**
 * Build ordered client fallback strategies.
 * Cookieless strategies run first so stale cookies don't break public videos;
 * server env cookies act as the final fallback when a datacenter IP is challenged.
 */
function getExtractionStrategies(auth) {
  const cookieless = [
    { name: 'default', client: null, useRequestAuth: false, useEnvCookies: false },
    { name: 'tv_samsung', client: 'tv_samsung', useRequestAuth: false, useEnvCookies: false },
    { name: 'android_vr', client: 'android_vr', useRequestAuth: false, useEnvCookies: false },
    { name: 'web_embedded', client: 'web_embedded', useRequestAuth: false, useEnvCookies: false },
  ];

  const strategies = [];
  if (hasRequestAuth(auth)) {
    strategies.push({ name: 'request-auth', client: null, useRequestAuth: true, useEnvCookies: false });
  }
  strategies.push(...cookieless);

  if (getEnvCookiesPath()) {
    strategies.push({ name: 'default+env-cookies', client: null, useRequestAuth: false, useEnvCookies: true });
  }

  return strategies;
}

/**
 * Build yt-dlp auth, proxy, JS runtime, and player_client arguments for one strategy.
 */
function buildYtdlpNetworkArgs(auth, strategy = null) {
  const args = [];

  if (strategy?.useRequestAuth && auth && typeof auth === 'object') {
    if (auth.browser && SUPPORTED_BROWSERS.has(String(auth.browser).toLowerCase())) {
      args.push('--cookies-from-browser', String(auth.browser).toLowerCase());
    } else if (auth.cookiesFile && typeof auth.cookiesFile === 'string' && fs.existsSync(auth.cookiesFile)) {
      args.push('--cookies', auth.cookiesFile);
    }
  } else if (strategy?.useEnvCookies) {
    const envCookies = getEnvCookiesPath();
    if (envCookies) {
      args.push('--cookies', envCookies);
    }
  } else if (!strategy && hasRequestAuth(auth)) {
    if (auth.browser && SUPPORTED_BROWSERS.has(String(auth.browser).toLowerCase())) {
      args.push('--cookies-from-browser', String(auth.browser).toLowerCase());
    } else if (auth.cookiesFile && fs.existsSync(auth.cookiesFile)) {
      args.push('--cookies', auth.cookiesFile);
    }
  }

  if (process.env.YTDLP_PROXY) {
    args.push('--proxy', process.env.YTDLP_PROXY);
  }

  if (strategy?.client) {
    args.push('--extractor-args', `youtube:player_client=${strategy.client}`);
  } else if (process.env.YTDLP_EXTRACTOR_ARGS) {
    args.push('--extractor-args', process.env.YTDLP_EXTRACTOR_ARGS);
  }

  // Enable JS challenge runtime (Node by default so Docker/local containers solve YouTube JS challenges)
  const jsRuntime = process.env.YTDLP_JS_RUNTIMES !== undefined
    ? process.env.YTDLP_JS_RUNTIMES.trim()
    : defaultJsRuntime();
  if (jsRuntime) {
    args.push('--js-runtimes', jsRuntime);
  }

  return args;
}

/**
 * Inside the desktop app there is no separate `node` binary: the Electron executable runs as
 * Node when ELECTRON_RUN_AS_NODE=1 is set (only in yt-dlp's environment, see ytdlpSpawnOptions).
 */
function defaultJsRuntime() {
  return process.versions.electron ? `node:${process.execPath}` : 'node';
}

function ytdlpSpawnOptions(extra = {}) {
  const env = process.versions.electron
    ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    : process.env;
  return { windowsHide: true, ...extra, env };
}

/**
 * Common download reliability & parallel fragment flags.
 */
function buildYtdlpDownloadPerfArgs() {
  const fragments = Math.max(1, Math.min(16, Number(process.env.YTDLP_CONCURRENT_FRAGMENTS) || 8));
  return [
    '--concurrent-fragments', String(fragments),
    '--retries', '3',
    '--fragment-retries', '5',
    '--socket-timeout', '60',
  ];
}

function isPermanentYouTubeError(message = '') {
  const low = String(message).toLowerCase();
  return (
    low.includes('private video') ||
    low.includes('this video is unavailable') ||
    low.includes('video unavailable') ||
    low.includes('has been removed by the uploader') ||
    low.includes('invalid youtube url')
  );
}

/**
 * Execute an async yt-dlp operation across the cookieless-first client waterfall.
 */
async function runWithYtdlpStrategies(auth, attemptFn, label = 'yt-dlp') {
  const strategies = getExtractionStrategies(auth);
  let lastError = null;

  for (const strategy of strategies) {
    const networkArgs = buildYtdlpNetworkArgs(auth, strategy);
    try {
      return await attemptFn(strategy, networkArgs);
    } catch (err) {
      lastError = err;
      const msg = err?.message || String(err);
      console.warn(`[${label}] strategy=${strategy.name} failed: ${msg.slice(0, 180)}`);
      if (isPermanentYouTubeError(msg)) {
        throw err;
      }
    }
  }

  throw lastError || new Error('All yt-dlp strategies failed');
}

/**
 * Write inline cookies text to a temp file and return its path (caller must delete).
 */
function writeTempCookiesFile(cookiesContent) {
  if (!cookiesContent || typeof cookiesContent !== 'string' || !cookiesContent.trim()) {
    return null;
  }
  const cookiesDir = path.join(TMP_DIR, 'cookies');
  if (!fs.existsSync(cookiesDir)) {
    fs.mkdirSync(cookiesDir, { recursive: true });
  }
  const filePath = path.join(cookiesDir, `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.txt`);
  fs.writeFileSync(filePath, cookiesContent, 'utf8');
  return filePath;
}

/**
 * Turn an untrusted request `auth` payload into yt-dlp auth options.
 * Only a browser name (when allowed) and inline cookies text are accepted — never a file path,
 * since yt-dlp writes the cookie jar back to whatever `--cookies` points at.
 */
function resolveRequestAuth(rawAuth) {
  let raw = rawAuth;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { raw = null; }
  }
  const auth = {};
  let tempCookiesPath = null;
  if (raw && typeof raw === 'object') {
    const browser = String(raw.browser || '').toLowerCase();
    if (ALLOW_BROWSER_COOKIES && SUPPORTED_BROWSERS.has(browser)) {
      auth.browser = browser;
    }
    if (typeof raw.cookiesContent === 'string' && raw.cookiesContent.trim() && raw.cookiesContent.length <= 1024 * 1024) {
      tempCookiesPath = writeTempCookiesFile(raw.cookiesContent);
      if (tempCookiesPath) auth.cookiesFile = tempCookiesPath;
    }
  }
  return { auth, tempCookiesPath };
}

function cleanupTempFile(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // Non-critical
  }
}

/**
 * Shared wall-clock phase timer for download + ffmpeg merge jobs.
 */
function createDownloadTimer() {
  const startedAt = Date.now();
  let mergeStartedAt = null;
  return {
    onPhase(phase) {
      if (phase === 'merging' && mergeStartedAt === null) {
        mergeStartedAt = Date.now();
      }
    },
    finish() {
      const endedAt = Date.now();
      const totalMs = endedAt - startedAt;
      const downloadMs = mergeStartedAt !== null ? mergeStartedAt - startedAt : totalMs;
      const mergeMs = mergeStartedAt !== null ? endedAt - mergeStartedAt : 0;
      return { downloadMs, mergeMs, totalMs };
    },
  };
}

const TIMINGS_FILE = path.join(TMP_DIR, 'timings.jsonl');

function recordTimingEntry(entry) {
  try {
    if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR, { recursive: true });
    const line = JSON.stringify({ recordedAt: new Date().toISOString(), ...entry }) + '\n';
    fs.appendFileSync(TIMINGS_FILE, line, 'utf8');
  } catch {
    // Non-critical telemetry
  }
}

function readRecentTimings(limit = 30) {
  try {
    if (!fs.existsSync(TIMINGS_FILE)) return [];
    const lines = fs.readFileSync(TIMINGS_FILE, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    return lines.slice(-limit).reverse().map((l) => {
      try { return JSON.parse(l); } catch { return null; }
    }).filter(Boolean);
  } catch {
    return [];
  }
}

module.exports = {
  SUPPORTED_BROWSERS,
  ALLOW_BROWSER_COOKIES,
  resolveRequestAuth,
  ytdlpSpawnOptions,
  scheduleYtdlpSelfUpdate,
  getYtdlpPath,
  getFFmpegDir,
  getExtractionStrategies,
  buildYtdlpNetworkArgs,
  buildYtdlpDownloadPerfArgs,
  runWithYtdlpStrategies,
  isPermanentYouTubeError,
  writeTempCookiesFile,
  cleanupTempFile,
  createDownloadTimer,
  recordTimingEntry,
  readRecentTimings,
};
