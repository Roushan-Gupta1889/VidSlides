/**
 * Express app for the YouTube Downloader.
 */

const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');

const downloadRoutes = require('./routes/download');

const app = express();
const PORT = process.env.PORT || 3002;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const DOWNLOADS_DIR = path.join(__dirname, 'downloads');

if (!fs.existsSync(DOWNLOADS_DIR)) fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });

app.use(cors());
app.use(express.json({ limit: '1mb' }));

// Static frontend
app.use(express.static(PUBLIC_DIR));

// API
app.use('/api', downloadRoutes);

// Health check
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', service: 'youtube-downloader', uptime: process.uptime() });
});

// Centralised error handler
app.use((err, _req, res, _next) => {
  console.error('[download-api] error:', err.message);
  res.status(500).json({
    success: false,
    error: { message: err.message || 'Internal server error' },
  });
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`\n  ▶ YouTube Downloader running at http://localhost:${PORT}\n`);
  });
}

module.exports = app;
