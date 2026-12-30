/**
 * Slides Routes — Layer 1 + Async SSE
 */

const express = require('express');
const router = express.Router();
const {
  extract,
  preflight,
  startExtract,
  streamExtractStatus,
  getExtractResult,
  captureFrame,
  fetchTranscript,
  getTimings,
} = require('../controllers/slidesController');

// Pre-flight: instant metadata check (no download)
router.post('/preflight', preflight);

// On-demand remote frame capture (C hotkey / timeline click) & transcript
router.post('/capture-frame', captureFrame);
router.post('/transcript', fetchTranscript);
router.get('/timings', getTimings);

// Async extraction (recommended for cloud reverse proxies)
router.post('/extract/start', startExtract);
router.get('/extract/:jobId/status', streamExtractStatus);
router.get('/extract/:jobId/result', getExtractResult);

// Legacy sync extraction
router.post('/extract-slides', extract);

module.exports = router;
