/**
 * Frame Service — Single-pass keyframe scan, segment-based slide detection,
 * live streaming of slides & on-demand single-frame capture.
 */

const { execFile, spawn } = require('child_process');
const os = require('os');
const sharp = require('sharp');
const path = require('path');
const fs = require('fs');
const { dataPath } = require('../utils/paths');

function getFFmpegBinary() {
  if (process.env.FFMPEG_PATH && fs.existsSync(process.env.FFMPEG_PATH)) return process.env.FFMPEG_PATH;
  try {
    const bin = require('ffmpeg-static');
    if (bin && fs.existsSync(bin)) return bin;
  } catch {
    // fallback
  }
  return 'ffmpeg';
}

const ffmpegPath = getFFmpegBinary();
const FRAMES_DIR = dataPath('frames');
if (!fs.existsSync(FRAMES_DIR)) {
  fs.mkdirSync(FRAMES_DIR, { recursive: true });
}

const cpuCount = os.cpus()?.length || 2;
const PARALLEL_BATCH = Math.max(
  1,
  Math.min(8, Number(process.env.FFMPEG_CONCURRENCY) || (cpuCount <= 2 ? 2 : Math.min(6, cpuCount)))
);

if (process.env.LOW_MEMORY === 'true' || process.env.NODE_ENV === 'production' || cpuCount <= 2) {
  sharp.cache(false);
  sharp.concurrency(1);
}

// Scan thumbnails: big enough that a single new bullet line or handwriting stroke
// moves pixels inside one tile, small enough to compare thousands of frames instantly.
const THUMB_W = 128;
const THUMB_H = 72;
const TILES_X = 4;
const TILES_Y = 4;
const TILE_W = THUMB_W / TILES_X;
const TILE_H = THUMB_H / TILES_Y;
const FRAME_BYTES = THUMB_W * THUMB_H;

// Full-decode scanning is affordable for short clips; long videos scan keyframes only.
const FULL_DECODE_MAX_SECONDS = Number(process.env.FULL_DECODE_MAX_SECONDS) || 480;
const SCAN_TIMEOUT_MS = 45 * 60 * 1000;

function getDedupConfig(options = {}) {
  const preset = options.preset || 'auto';
  const density = options.density || 'default';
  const ignoreWebcam = Boolean(options.ignoreWebcam);
  // Dense keeps every build step; other densities collapse additive builds into the final state.
  const mergeAdditive = density !== 'dense';

  // Whiteboard / Dark-Mode / Code presets need high local sensitivity because
  // 85%+ of the canvas often stays uniformly black or white across slides.
  if (preset === 'whiteboard') {
    return {
      globalThreshold: options.threshold ?? 0.975,
      tileRatioThreshold: density === 'sparse' ? 0.12 : 0.05,
      pixelDeltaThreshold: 15,
      lookback: 2,
      ignoreWebcam,
      mergeAdditive,
    };
  }

  if (density === 'dense') {
    return {
      globalThreshold: options.threshold ?? 0.96,
      tileRatioThreshold: 0.05,
      pixelDeltaThreshold: 16,
      lookback: 2,
      ignoreWebcam,
      mergeAdditive,
    };
  }

  if (density === 'sparse' || preset === 'strict') {
    return {
      globalThreshold: options.threshold ?? 0.9,
      tileRatioThreshold: 0.2,
      pixelDeltaThreshold: 22,
      lookback: 4,
      ignoreWebcam,
      mergeAdditive,
    };
  }

  return {
    globalThreshold: options.threshold ?? 0.94,
    tileRatioThreshold: 0.09,
    pixelDeltaThreshold: 18,
    lookback: 3,
    ignoreWebcam,
    mergeAdditive,
  };
}

/**
 * Main extraction entry point.
 * `onSlides(snapshot, scannedCount)` receives the full current slide list whenever it changes.
 */
async function extractFrames(videoPath, videoId, options = {}, onProgress, onSlides) {
  const {
    startTime = 0,
    endTime = null,
    videoDuration = 0,
    isRangeClipped = false,
    runToken = '',
  } = options;

  if (!fs.existsSync(videoPath)) {
    throw new Error(`Video file not found: ${videoPath}`);
  }

  // Runs write under their own runToken prefix: other users' (or other settings') slides for
  // the same video stay valid until the periodic TTL cleanup removes them.
  const outputDir = path.join(FRAMES_DIR, videoId);
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }

  const totalDur = Number(videoDuration) || 0;
  const rangeStart = Math.max(0, Number(startTime) || 0);
  let rangeEnd = totalDur;
  if (endTime !== null && endTime !== undefined && Number.isFinite(Number(endTime))) {
    rangeEnd = totalDur > 0 ? Math.min(totalDur, Number(endTime)) : Number(endTime);
  }
  if (rangeEnd > 0 && rangeEnd <= rangeStart) rangeEnd = rangeStart + 1;
  const effectiveDuration = rangeEnd > rangeStart ? rangeEnd - rangeStart : 0;
  const seekOffset = isRangeClipped ? -rangeStart : 0;

  const t0 = Date.now();
  const mode = options.mode || 'smart';
  const density = options.density || 'default';
  const dedupCfg = getDedupConfig(options);

  let slides;
  if (mode === 'interval') {
    const interval = Math.max(1, Math.min(120, Number(options.intervalSeconds) || 15));
    console.log(`[frameService] Interval mode (${effectiveDuration || '?'}s, every ${interval}s, concurrency=${PARALLEL_BATCH})`);
    slides = await fastIntervalExtraction(videoPath, outputDir, videoId, {
      rangeStart,
      rangeEnd,
      effectiveDuration,
      seekOffset,
      interval,
      runToken,
      dedupCfg,
    }, onProgress, onSlides);
  } else {
    const fullDecode = density === 'dense' || (effectiveDuration > 0 && effectiveDuration <= FULL_DECODE_MAX_SECONDS);
    const scanOpts = {
      rangeStart,
      rangeEnd,
      seekOffset,
      runToken,
      dedupCfg,
      scanMode: fullDecode ? 'fps' : 'keyframes',
      scanFps: density === 'dense' && effectiveDuration > 0 && effectiveDuration <= FULL_DECODE_MAX_SECONDS ? 2 : 1,
    };
    console.log(`[frameService] Smart scan (${effectiveDuration || '?'}s, ${scanOpts.scanMode}${fullDecode ? `@${scanOpts.scanFps}fps` : ''}, preset=${options.preset || 'auto'}, density=${density})`);
    slides = await scanExtraction(videoPath, outputDir, videoId, scanOpts, onProgress, onSlides);

    // Streams with very sparse keyframes (rare) give poor coverage — rescan with decoding.
    if (scanOpts.scanMode === 'keyframes' && slides._scannedCount < Math.max(2, effectiveDuration / 30)) {
      console.log(`[frameService] Sparse keyframes (${slides._scannedCount}); rescanning at 1fps`);
      slides = await scanExtraction(videoPath, outputDir, videoId, { ...scanOpts, scanMode: 'fps', scanFps: 1, runToken: `${runToken}r` }, onProgress, onSlides);
    }
  }

  if (slides.length === 0) {
    throw new Error('Failed to extract any frames from video');
  }

  console.log(`[frameService] Done: ${slides.length} slides in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  slides._alreadyDeduped = true;
  return slides;
}

function publicSnapshot(slides) {
  return slides
    .map(({ image, timestamp, timestampSeconds }) => ({ image, timestamp, timestampSeconds }))
    .sort((a, b) => a.timestampSeconds - b.timestampSeconds);
}

/**
 * Decide which scanned frames become slides.
 * Frames are grouped into segments of visually-identical content; each segment yields its
 * LAST frame (fully built bullets / finished handwriting) stamped with the segment START time.
 * Blank frames and single-sample cross-fade frames are dropped. A candidate that matches the
 * most recent slide upgrades it in place (more complete version); one matching an older slide
 * (A → B → A cuts) is dropped.
 */
function createSlideSegmenter(cfg, { onKeep, onUpgrade, onDiscard }) {
  const kept = [];
  let ref = null;
  let last = null;
  let count = 0;
  let prevLast = null;

  function closeSegment(next) {
    if (!ref) return;
    if (ref !== last) onDiscard(ref);
    const candidate = last;
    const startT = ref.t;

    let verdict = 'new';
    if (isBlankFrame(candidate.buf)) {
      verdict = 'drop';
    } else if (count === 1 && prevLast && next && isBlendFrame(prevLast.buf, candidate.buf, next.buf, cfg.pixelDeltaThreshold)) {
      verdict = 'drop';
    } else if (kept.length > 0) {
      const latest = kept[kept.length - 1];
      if (isSameFrame(latest.frame.buf, candidate.buf, cfg)
        || (cfg.mergeAdditive && isAdditiveChange(latest.frame.buf, candidate.buf, cfg.pixelDeltaThreshold))) {
        verdict = 'upgrade';
      } else {
        const older = kept.slice(-1 - cfg.lookback, -1);
        if (older.some((k) => isSameFrame(k.frame.buf, candidate.buf, cfg))) verdict = 'drop';
      }
    }

    if (verdict === 'new') {
      const entry = { frame: candidate, startT };
      kept.push(entry);
      onKeep(entry);
    } else if (verdict === 'upgrade') {
      const latest = kept[kept.length - 1];
      const replaced = latest.frame;
      latest.frame = candidate;
      onUpgrade(latest, replaced);
    } else {
      onDiscard(candidate);
    }
    prevLast = candidate;
  }

  return {
    kept,
    push(frame) {
      if (!ref) {
        ref = frame; last = frame; count = 1;
        return;
      }
      if (isSameFrame(ref.buf, frame.buf, cfg)) {
        if (last !== ref) onDiscard(last);
        last = frame;
        count++;
        return;
      }
      closeSegment(frame);
      ref = frame; last = frame; count = 1;
    },
    finish() {
      closeSegment(null);
      ref = null; last = null; count = 0;
    },
  };
}

function waitForFile(filePath, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const started = Date.now();
    const check = () => {
      if (fs.existsSync(filePath)) return resolve(true);
      if (Date.now() - started > timeoutMs) return resolve(false);
      setTimeout(check, 50);
    };
    check();
  });
}

/**
 * One ffmpeg pass over the video. `-discard nokey` drops non-keyframe packets in the demuxer,
 * so a 2-hour 720p H.264 lecture scans in ~2s instead of minutes of full decoding.
 * Output 1 writes every scanned frame as a full-res JPEG; output 2 pipes a tiny grayscale
 * thumbnail per frame to Node for change detection. Unused JPEGs are deleted as we go.
 */
function scanExtraction(videoPath, outputDir, videoId, opts, onProgress, onSlides) {
  const { rangeStart, rangeEnd, seekOffset, runToken, dedupCfg, scanMode, scanFps } = opts;
  const prefix = `${runToken ? `${runToken}_` : ''}kf_`;
  const seekStart = Math.max(0, rangeStart + seekOffset);
  const scanDuration = rangeEnd > rangeStart ? rangeEnd - rangeStart : 0;
  const framePath = (idx) => path.join(outputDir, `${prefix}${String(idx + 1).padStart(6, '0')}.jpg`);

  const args = ['-hide_banner', '-nostats', '-loglevel', 'info'];
  if (scanMode === 'keyframes') args.push('-discard', 'nokey', '-skip_frame', 'nokey');
  if (seekStart > 0) args.push('-ss', seekStart.toFixed(3));
  if (scanDuration > 0) args.push('-t', scanDuration.toFixed(3));
  const pre = scanMode === 'keyframes' ? '' : `fps=${scanFps},`;
  args.push(
    '-i', videoPath, '-an', '-sn', '-dn',
    '-filter_complex', `[0:v]${pre}showinfo,split=2[hd][sm];[sm]scale=${THUMB_W}:${THUMB_H}:flags=area,format=gray[scan]`,
    '-map', '[hd]', '-fps_mode', 'passthrough', '-q:v', '3', '-f', 'image2', path.join(outputDir, `${prefix}%06d.jpg`),
    '-map', '[scan]', '-fps_mode', 'passthrough', '-f', 'rawvideo', 'pipe:1'
  );

  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, args, { windowsHide: true });
    const ptsTimes = [];
    const rawFrames = [];
    let rawCarry = Buffer.alloc(0);
    let stderrCarry = '';
    let stderrTail = '';
    let nextIdx = 0;
    let lastPct = -1;
    let settled = false;

    const keptSlides = [];
    const discardIdx = [];
    const keepIdx = new Set();
    let emitChain = Promise.resolve();

    const toSlide = (idx, startT) => ({
      image: `/frames/${videoId}/${path.basename(framePath(idx))}`,
      timestamp: formatTimestamp(startT),
      timestampSeconds: Math.round(startT),
      filePath: framePath(idx),
    });

    const emit = () => {
      if (typeof onSlides === 'function') onSlides(publicSnapshot(keptSlides), nextIdx);
    };

    // Emission reads entry.frame when it runs: an upgrade may have replaced (and deleted)
    // the frame that was current when the step was queued.
    const segmenter = createSlideSegmenter(dedupCfg, {
      onKeep(entry) {
        keepIdx.add(entry.frame.idx);
        emitChain = emitChain.then(async () => {
          const idx = entry.frame.idx;
          await waitForFile(framePath(idx));
          entry.slide = toSlide(idx, entry.startT);
          keptSlides.push(entry.slide);
          emit();
        });
      },
      onUpgrade(entry, replaced) {
        keepIdx.add(entry.frame.idx);
        keepIdx.delete(replaced.idx);
        discardIdx.push(replaced.idx);
        emitChain = emitChain.then(async () => {
          const idx = entry.frame.idx;
          if (!entry.slide || entry.slide.filePath === framePath(idx)) return;
          await waitForFile(framePath(idx));
          Object.assign(entry.slide, toSlide(idx, entry.startT));
          emit();
        });
      },
      onDiscard(frame) {
        discardIdx.push(frame.idx);
      },
    });

    const sweep = (force = false) => {
      for (let i = discardIdx.length - 1; i >= 0; i--) {
        const idx = discardIdx[i];
        if (keepIdx.has(idx)) { discardIdx.splice(i, 1); continue; }
        try {
          fs.unlinkSync(framePath(idx));
          discardIdx.splice(i, 1);
        } catch (err) {
          if (force || err.code !== 'ENOENT') discardIdx.splice(i, 1);
        }
      }
    };

    const drain = () => {
      while (rawFrames.length > 0 && ptsTimes[nextIdx] !== undefined) {
        const buf = rawFrames.shift();
        const t = rangeStart + ptsTimes[nextIdx];
        segmenter.push({ idx: nextIdx, t, buf });
        nextIdx++;
        if (nextIdx % 200 === 0) sweep();
        if (typeof onProgress === 'function') {
          const pct = scanDuration > 0 ? Math.min(99, Math.round(((t - rangeStart) / scanDuration) * 100)) : 50;
          if (pct !== lastPct) {
            lastPct = pct;
            onProgress({ percent: pct, message: `Scanned ${formatTimestamp(t)} · ${segmenter.kept.length} slides` });
          }
        }
      }
    };

    const timeoutHandle = setTimeout(() => {
      if (settled) return;
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    }, SCAN_TIMEOUT_MS);

    proc.stdout.on('data', (chunk) => {
      rawCarry = rawCarry.length ? Buffer.concat([rawCarry, chunk]) : chunk;
      let offset = 0;
      while (rawCarry.length - offset >= FRAME_BYTES) {
        rawFrames.push(Buffer.from(rawCarry.subarray(offset, offset + FRAME_BYTES)));
        offset += FRAME_BYTES;
      }
      rawCarry = offset > 0 ? rawCarry.subarray(offset) : rawCarry;
      drain();
    });

    proc.stderr.on('data', (chunk) => {
      const text = stderrCarry + chunk.toString();
      const lines = text.split(/\r?\n/);
      stderrCarry = lines.pop() || '';
      for (const line of lines) {
        const m = line.match(/\bn:\s*(\d+)\s+pts:\s*-?\d+\s+pts_time:(-?[\d.]+)/);
        if (m) {
          ptsTimes[Number(m[1])] = Math.max(0, parseFloat(m[2]));
        } else if (line.trim()) {
          stderrTail = `${stderrTail}\n${line}`.slice(-2000);
        }
      }
      drain();
    });

    proc.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      reject(new Error(`Failed to start ffmpeg: ${err.message}`));
    });

    proc.on('close', async (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      drain();
      segmenter.finish();
      try { await emitChain; } catch { /* ignore */ }
      sweep(true);
      try {
        for (const f of fs.readdirSync(outputDir)) {
          if (f.startsWith(prefix)) {
            const idx = Number(f.slice(prefix.length, -4)) - 1;
            if (!keepIdx.has(idx)) fs.unlinkSync(path.join(outputDir, f));
          }
        }
      } catch { /* ignore */ }

      if (code !== 0 && nextIdx === 0) {
        console.error(`[frameService] ffmpeg scan failed (code ${code}):${stderrTail.split('\n').slice(-4).join('\n')}`);
        return reject(new Error('Failed to scan video frames'));
      }

      const result = [...keptSlides].sort((a, b) => a.timestampSeconds - b.timestampSeconds);
      result._scannedCount = nextIdx;
      console.log(`[frameService] Scanned ${nextIdx} ${scanMode === 'keyframes' ? 'keyframes' : 'frames'} → ${result.length} slides`);
      resolve(result);
    });
  });
}

/**
 * Fixed-interval sampling (user-selected). Seeks each timestamp directly, so cost scales
 * with the number of samples rather than the video length.
 */
async function fastIntervalExtraction(videoPath, outputDir, videoId, opts, onProgress, onSlides) {
  const { rangeStart, rangeEnd, seekOffset, interval, runToken, dedupCfg } = opts;
  const prefix = `${runToken ? `${runToken}_` : ''}f_`;

  const timestamps = [];
  const span = rangeEnd > rangeStart ? rangeEnd - rangeStart : 0;
  const firstTick = rangeStart + Math.min(2, Math.floor(span / 4));
  for (let t = firstTick; t < rangeEnd; t += interval) {
    timestamps.push(t);
  }
  if (timestamps.length === 0) {
    timestamps.push(rangeStart);
  }

  console.log(`[frameService] Extracting ${timestamps.length} frames (every ${interval}s, ${PARALLEL_BATCH} parallel)`);

  const kept = [];
  const recentBufs = [];
  let scannedCount = 0;
  const totalBatches = Math.max(1, Math.ceil(timestamps.length / PARALLEL_BATCH));

  for (let i = 0; i < timestamps.length; i += PARALLEL_BATCH) {
    const batch = timestamps.slice(i, i + PARALLEL_BATCH);
    const batchNum = Math.floor(i / PARALLEL_BATCH) + 1;

    const results = await Promise.allSettled(
      batch.map((displaySec, bi) => {
        const idx = i + bi;
        const filename = `${prefix}${String(idx + 1).padStart(5, '0')}.jpg`;
        const outputFile = path.join(outputDir, filename);
        const seekSec = Math.max(0, displaySec + seekOffset);

        return extractSingleFrame(videoPath, outputFile, seekSec).then(() => ({
          image: `/frames/${videoId}/${filename}`,
          timestamp: formatTimestamp(displaySec),
          timestampSeconds: Math.round(displaySec),
          filePath: outputFile,
        }));
      })
    );

    let changed = false;
    for (const r of results) {
      if (r.status !== 'fulfilled') continue;
      scannedCount++;
      const frame = r.value;
      const buf = await getFrameThumbBuffer(frame.filePath);
      const duplicate = !buf
        || isBlankFrame(buf)
        || recentBufs.some((prev) => isSameFrame(prev, buf, dedupCfg));
      if (duplicate) {
        try { fs.unlinkSync(frame.filePath); } catch { /* ignore */ }
        continue;
      }
      kept.push(frame);
      recentBufs.push(buf);
      if (recentBufs.length > dedupCfg.lookback) recentBufs.shift();
      changed = true;
    }

    if (changed && typeof onSlides === 'function') onSlides(publicSnapshot(kept), scannedCount);
    if (typeof onProgress === 'function') {
      onProgress({
        percent: Math.round((batchNum / totalBatches) * 100),
        message: `Scanned ${scannedCount}/${timestamps.length} frames · ${kept.length} unique`,
      });
    }
  }

  return kept;
}

/**
 * Extract single frame — works on both local MP4s and remote HTTP stream URLs.
 */
function extractSingleFrame(videoSource, outputFile, seconds) {
  return new Promise((resolve, reject) => {
    execFile(ffmpegPath, [
      '-hide_banner',
      '-loglevel', 'error',
      '-threads', '1',
      '-ss', String(Math.max(0, seconds)),
      '-i', videoSource,
      '-frames:v', '1',
      '-q:v', '2',
      '-y',
      outputFile,
    ], { maxBuffer: 5 * 1024 * 1024, timeout: 30000, windowsHide: true }, (error) => {
      if (error || !fs.existsSync(outputFile)) return reject(new Error('Failed to extract frame'));
      resolve();
    });
  });
}

/**
 * On-demand single frame capture into /frames/<videoId>/cap_<timestamp>.jpg
 */
async function captureSingleFrame(videoSource, videoId, timestampSeconds) {
  const outputDir = path.join(FRAMES_DIR, videoId);
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }
  const sec = Math.max(0, Math.floor(timestampSeconds));
  const fn = `cap_${sec}_${Date.now().toString(36).slice(-4)}.jpg`;
  const out = path.join(outputDir, fn);
  await extractSingleFrame(videoSource, out, sec);
  return {
    image: `/frames/${videoId}/${fn}`,
    timestamp: formatTimestamp(sec),
    timestampSeconds: sec,
    filePath: out,
  };
}

async function getFrameThumbBuffer(filePath) {
  try {
    return await sharp(filePath).resize(THUMB_W, THUMB_H, { fit: 'fill' }).grayscale().raw().toBuffer();
  } catch {
    return null;
  }
}

/**
 * Tiled + global intensity similarity so thin handwriting/code changes on
 * dark-mode or white canvases are never wiped out by unchanged background pixels.
 */
function compareThumbBuffers(bA, bB, opts = {}) {
  if (!bA || !bB || bA.length !== bB.length) {
    return { globalSim: 0, maxTileChangedRatio: 1 };
  }

  const pixelDelta = opts.pixelDeltaThreshold ?? 18;
  const ignoreWebcam = Boolean(opts.ignoreWebcam);

  let totalDiff = 0;
  let activePixels = 0;
  let maxTileChangedRatio = 0;

  for (let ty = 0; ty < TILES_Y; ty++) {
    for (let tx = 0; tx < TILES_X; tx++) {
      // Mask top-right & bottom-right corner tiles if webcam corner masking is enabled
      if (ignoreWebcam && tx === TILES_X - 1 && (ty === 0 || ty === TILES_Y - 1)) {
        continue;
      }

      let tileChanged = 0;
      const tilePixels = TILE_W * TILE_H;
      for (let py = 0; py < TILE_H; py++) {
        const y = ty * TILE_H + py;
        const rowOffset = y * THUMB_W + tx * TILE_W;
        for (let px = 0; px < TILE_W; px++) {
          const idx = rowOffset + px;
          const diff = Math.abs(bA[idx] - bB[idx]);
          totalDiff += diff;
          if (diff >= pixelDelta) tileChanged++;
        }
      }
      activePixels += tilePixels;
      const ratio = tileChanged / tilePixels;
      if (ratio > maxTileChangedRatio) maxTileChangedRatio = ratio;
    }
  }

  const globalSim = activePixels > 0 ? 1 - (totalDiff / (255 * activePixels)) : 0;
  return { globalSim, maxTileChangedRatio };
}

function isSameFrame(a, b, cfg) {
  const cmp = compareThumbBuffers(a, b, cfg);
  return cmp.globalSim >= cfg.globalThreshold && cmp.maxTileChangedRatio < cfg.tileRatioThreshold;
}

/** Near-uniform frames (black intro, white flash) carry no slide content. */
function isBlankFrame(buf) {
  if (!buf || buf.length === 0) return true;
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < buf.length; i++) {
    sum += buf[i];
    sumSq += buf[i] * buf[i];
  }
  const mean = sum / buf.length;
  return Math.sqrt(Math.max(0, sumSq / buf.length - mean * mean)) < 4;
}

function dominantLevel(buf) {
  const bins = new Uint32Array(32);
  for (let i = 0; i < buf.length; i++) bins[buf[i] >> 3]++;
  let best = 0;
  for (let b = 1; b < 32; b++) if (bins[b] > bins[best]) best = b;
  return best * 8 + 4;
}

/**
 * True when `next` only adds content on top of `base` (new bullet, more handwriting):
 * outside the corner tiles (webcam overlays), changed pixels were background in `base`.
 */
function isAdditiveChange(base, next, pixelDelta = 18) {
  if (!base || !next || base.length !== next.length) return false;
  const bg = dominantLevel(base);
  let changed = 0;
  let removed = 0;
  for (let y = 0; y < THUMB_H; y++) {
    const ty = Math.floor(y / TILE_H);
    for (let x = 0; x < THUMB_W; x++) {
      const tx = Math.floor(x / TILE_W);
      if ((tx === 0 || tx === TILES_X - 1) && (ty === 0 || ty === TILES_Y - 1)) continue;
      const i = y * THUMB_W + x;
      if (Math.abs(base[i] - next[i]) < pixelDelta) continue;
      changed++;
      if (Math.abs(base[i] - bg) >= pixelDelta) removed++;
    }
  }
  return changed === 0 || removed / changed < 0.15;
}

/**
 * A cross-fade frame S between P and N has most changed pixels strictly in between both,
 * whereas a real build step (new bullet) matches either P or N at every pixel.
 */
function isBlendFrame(prev, mid, next, pixelDelta = 18) {
  if (!prev || !mid || !next || prev.length !== mid.length || mid.length !== next.length) return false;
  let changed = 0;
  let between = 0;
  for (let i = 0; i < mid.length; i++) {
    const d = Math.abs(prev[i] - next[i]);
    if (d < pixelDelta) continue;
    changed++;
    const margin = d * 0.2;
    if (Math.abs(mid[i] - prev[i]) >= margin && Math.abs(mid[i] - next[i]) >= margin) between++;
  }
  return changed > mid.length * 0.02 && between / changed > 0.6;
}

/**
 * Dedup entry point (no-op for arrays already deduplicated during extraction).
 */
async function removeDuplicates(slides, thresholdOrOptions = 0.92, onProgress) {
  if (!Array.isArray(slides) || slides.length <= 1 || slides._alreadyDeduped) {
    return slides || [];
  }

  const opts = typeof thresholdOrOptions === 'object'
    ? thresholdOrOptions
    : { threshold: thresholdOrOptions };
  const cfg = getDedupConfig(opts);

  const kept = [];
  const recentBufs = [];
  for (let i = 0; i < slides.length; i++) {
    const buf = await getFrameThumbBuffer(slides[i].filePath);
    if (buf && recentBufs.some((prev) => isSameFrame(prev, buf, cfg))) {
      try { fs.unlinkSync(slides[i].filePath); } catch { /* ignore */ }
    } else {
      kept.push(slides[i]);
      if (buf) {
        recentBufs.push(buf);
        if (recentBufs.length > cfg.lookback) recentBufs.shift();
      }
    }
    if (typeof onProgress === 'function' && i % 15 === 0) {
      onProgress({ percent: Math.round(((i + 1) / slides.length) * 100), kept: kept.length });
    }
  }

  console.log(`[frameService] Dedup: ${slides.length} → ${kept.length}`);
  return kept;
}

function formatTimestamp(s) {
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h > 0
    ? `${h}:${m.toString().padStart(2, '0')}:${sec.toString().padStart(2, '0')}`
    : `${m}:${sec.toString().padStart(2, '0')}`;
}

module.exports = {
  extractFrames,
  removeDuplicates,
  captureSingleFrame,
  getFrameThumbBuffer,
  compareThumbBuffers,
  formatTimestamp,
};
