/**
 * Export Controller — Layer 1
 * Handles PDF and PPT generation from processed slides
 */

const { generatePdf, generatePpt } = require('../services/exportService');
const { createError } = require('../middleware/errorHandler');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const fs = require('fs');

const { dataPath } = require('../utils/paths');

const FRAMES_DIR = dataPath('frames');

/**
 * POST /api/export/pdf
 * Generate PDF from selected slides
 * 
 * Body: { videoId, title, slides: [{ image, timestamp }] }
 */
const MAX_EXPORT_SLIDES = 3000;

async function exportPdf(req, res, next) {
  try {
    const { videoId, title, slides } = req.body;

    if (!slides || !Array.isArray(slides) || slides.length === 0) {
      throw createError('No slides provided for export', 400);
    }
    if (slides.length > MAX_EXPORT_SLIDES) {
      throw createError(`Too many slides (max ${MAX_EXPORT_SLIDES} per export)`, 400);
    }

    // Resolve file paths for slides
    const safeVideoId = path.basename(String(videoId || 'export'));
    const resolvedSlides = resolveSlides(slides, safeVideoId);
    if (resolvedSlides.length === 0) {
      throw createError('Slide images expired from temporary storage. Please re-extract the slides.', 410);
    }

    const exportId = `${safeVideoId}_${uuidv4().substring(0, 8)}`;
    const pdfPath = await generatePdf(resolvedSlides, title || 'VidSlides Export', exportId);

    // Stream the file to client
    const fileName = sanitizeFileName(`${title || 'VidSlides'}_slides.pdf`);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);

    const stream = fs.createReadStream(pdfPath);
    stream.pipe(res);

    // Clean up export file after sending
    stream.on('end', () => {
      setTimeout(() => {
        try { fs.unlinkSync(pdfPath); } catch (e) { /* ignore */ }
      }, 5000);
    });

  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/export/ppt
 * Generate PowerPoint from selected slides
 * 
 * Body: { videoId, title, slides: [{ image, timestamp }] }
 */
async function exportPpt(req, res, next) {
  try {
    const { videoId, title, slides } = req.body;

    if (!slides || !Array.isArray(slides) || slides.length === 0) {
      throw createError('No slides provided for export', 400);
    }
    if (slides.length > MAX_EXPORT_SLIDES) {
      throw createError(`Too many slides (max ${MAX_EXPORT_SLIDES} per export)`, 400);
    }

    // Resolve file paths for slides
    const safeVideoId = path.basename(String(videoId || 'export'));
    const resolvedSlides = resolveSlides(slides, safeVideoId);
    if (resolvedSlides.length === 0) {
      throw createError('Slide images expired from temporary storage. Please re-extract the slides.', 410);
    }

    const exportId = `${safeVideoId}_${uuidv4().substring(0, 8)}`;
    const pptPath = await generatePpt(resolvedSlides, title || 'VidSlides Export', exportId);

    // Stream the file to client
    const fileName = sanitizeFileName(`${title || 'VidSlides'}_slides.pptx`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.presentationml.presentation');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);

    const stream = fs.createReadStream(pptPath);
    stream.pipe(res);

    stream.on('end', () => {
      setTimeout(() => {
        try { fs.unlinkSync(pptPath); } catch (e) { /* ignore */ }
      }, 5000);
    });

  } catch (err) {
    next(err);
  }
}

/**
 * Resolve slide image paths from relative URLs to absolute file paths
 */
function resolveSlides(slides, videoId) {
  const resolved = [];
  for (const slide of slides) {
    if (!slide || typeof slide.image !== 'string') continue;
    // Convert /frames/videoId/0001.jpg → absolute path
    const filePath = path.join(FRAMES_DIR, videoId, path.basename(slide.image));
    if (!fs.existsSync(filePath)) {
      console.warn(`[export] Missing slide image: ${filePath}`);
      continue;
    }
    resolved.push({ timestamp: String(slide.timestamp || ''), filePath });
  }
  return resolved;
}

/**
 * Sanitize filename for Content-Disposition header
 */
function sanitizeFileName(name) {
  return name
    .replace(/[^a-zA-Z0-9\s._-]/g, '')
    .replace(/\s+/g, '_')
    .substring(0, 200);
}

module.exports = { exportPdf, exportPpt };
