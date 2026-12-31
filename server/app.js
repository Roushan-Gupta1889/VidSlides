/**
 * Express App — Layer 1 + Unified Downloader
 * Core server setup with configurable CORS, static files, routes, and error handling
 */

const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');

const slidesRoutes = require('./routes/slides');
const exportRoutes = require('./routes/export');
const downloaderRoutes = require('./routes/downloader');
const { errorHandler } = require('./middleware/errorHandler');
const { rateLimit } = require('./middleware/rateLimit');
const { heavyJobs } = require('./utils/jobQueue');
const { ALLOW_BROWSER_COOKIES } = require('./utils/ytdlp');
const { dataPath } = require('./utils/paths');

const app = express();
const isProduction = process.env.NODE_ENV === 'production';

// Behind Render/Koyeb/Cloudflare/nginx the client IP arrives in X-Forwarded-For
if (process.env.TRUST_PROXY !== undefined) {
  const v = process.env.TRUST_PROXY;
  app.set('trust proxy', /^\d+$/.test(v) ? Number(v) : v === 'true' ? true : v);
} else if (isProduction) {
  app.set('trust proxy', 1);
}

// ── Middleware ──────────────────────────────────────────

const defaultLocalOrigins = [
  'http://localhost:5173',
  'http://localhost:3000',
  'http://localhost:3001',
  'http://127.0.0.1:5173',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:3001',
];

function buildCorsOriginHandler() {
  const raw = (process.env.CORS_ORIGINS || '').trim();
  if (raw === '*') {
    return true; // reflect request origin
  }
  const extra = raw
    ? raw.split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean)
    : [];
  const allowed = new Set([...defaultLocalOrigins, ...extra]);

  const rawPatterns = (process.env.CORS_ORIGIN_PATTERNS || '').trim();
  const patternList = rawPatterns
    ? (rawPatterns.startsWith('[')
      ? (() => { try { return JSON.parse(rawPatterns); } catch { return []; } })()
      : rawPatterns.split(','))
    : [];
  const patterns = (Array.isArray(patternList) ? patternList : [])
    .map((p) => {
      try { return new RegExp(String(p).trim()); } catch { return null; }
    })
    .filter(Boolean);

  return (origin, callback) => {
    // Allow non-browser / same-origin / server-to-server requests (Next.js API routes, curl)
    if (!origin) return callback(null, true);
    const normalized = origin.replace(/\/+$/, '');
    if (allowed.has(normalized) || patterns.some((re) => re.test(normalized))) {
      return callback(null, true);
    }
    return callback(null, false);
  };
}

// Chrome's Private/Local Network Access: lets the hosted site talk to a VidSlides engine on localhost
app.use((req, res, next) => {
  if (req.headers['access-control-request-private-network'] === 'true') {
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
  }
  next();
});

app.use(cors({
  origin: buildCorsOriginHandler(),
  credentials: true,
  exposedHeaders: ['Content-Disposition'],
}));

// Body parsing
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// ── Rate limits (off locally, on for hosted deployments) ───────────

const perTenMin = (envName, prodDefault) => {
  const v = process.env[envName];
  if (v !== undefined) return Number(v) || 0;
  return isProduction ? prodDefault : 0;
};
const tenMinutes = 10 * 60 * 1000;
const jobLimiter = rateLimit({ windowMs: tenMinutes, max: perTenMin('RATE_LIMIT_JOBS', 20) });
const lightLimiter = rateLimit({ windowMs: tenMinutes, max: perTenMin('RATE_LIMIT_REQUESTS', 300) });

app.use('/api', lightLimiter);
app.post(['/api/extract/start', '/api/extract-slides', '/api/downloader/start', '/api/export/pdf', '/api/export/ppt'], jobLimiter);

// ── Static Files ───────────────────────────────────────

// Serve extracted frames as static files
const framesDir = dataPath('frames');
if (!fs.existsSync(framesDir)) {
  fs.mkdirSync(framesDir, { recursive: true });
}
app.use('/frames', express.static(framesDir, { maxAge: '1h', immutable: true }));

// ── API Routes ─────────────────────────────────────────

app.use('/api', slidesRoutes);
app.use('/api/export', exportRoutes);
app.use('/api/downloader', downloaderRoutes);

// Health check (also used by the web app to detect a local engine)
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'VidSlides API',
    version: '1.2.0',
    engine: isProduction ? 'cloud' : 'local',
    uptime: process.uptime(),
    queue: heavyJobs.stats(),
    features: { browserCookies: ALLOW_BROWSER_COOKIES },
    ...(global.__vidslidesDesktopStatus ? { desktop: global.__vidslidesDesktopStatus } : {}),
  });
});

// ── Built web app (single-origin deploy / desktop "app mode") ──────

const clientDist = process.env.CLIENT_DIST_DIR || path.join(__dirname, '..', 'client', 'dist');
if (process.env.SERVE_CLIENT !== 'false' && fs.existsSync(path.join(clientDist, 'index.html'))) {
  app.use(express.static(clientDist, { index: false, maxAge: '7d' }));
  app.get(/^\/(?!api\/|frames\/|assets\/).*/, (req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(clientDist, 'index.html'));
  });
  console.log(`[app] Serving web app from ${clientDist}`);
}

// ── Error Handling ─────────────────────────────────────

// 404 handler
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: { message: 'Endpoint not found', type: 'NOT_FOUND' },
  });
});

// Global error handler
app.use(errorHandler);

module.exports = app;
