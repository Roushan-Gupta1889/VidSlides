/**
 * Workspace — Video2PPT-Style Live Studio (Input + Sampling + Remote Activity + Transcript + Timeline)
 */
import { useState, useRef, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import useAppStore from '../../stores/appStore';
import { isValidYouTubeUrl, extractVideoId, formatDuration, getTierLabel } from '../../utils/youtube';
import { preflightVideo, extractSlidesWithProgress, captureFrame, fetchTranscript } from '../../services/api';
import YouTubePlayer from './YouTubePlayer';
import SlidesGrid from './SlidesGrid';
import ExportBar from './ExportBar';

function parseTimeInput(raw) {
  const str = String(raw || '').trim();
  if (!str) return null;
  if (/^\d+$/.test(str)) return Number(str);
  const parts = str.split(':').map((n) => Number(n));
  if (parts.some((n) => Number.isNaN(n) || n < 0)) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

export default function VideoInput() {
  const [url, setUrl] = useState(() => useAppStore.getState().videoUrl || '');
  const [showPreOptions, setShowPreOptions] = useState(false);
  const [leftTab, setLeftTab] = useState('activity'); // 'sampling' | 'activity' | 'transcript'
  const [playTime, setPlayTime] = useState(0);
  const [capturing, setCapturing] = useState(false);
  const [captureNotice, setCaptureNotice] = useState('');
  const [transcriptState, setTranscriptState] = useState({ loading: false, loadedFor: null, cues: [], query: '' });

  const isSubmittingRef = useRef(false);
  const playerRef = useRef(null);
  const logBoxRef = useRef(null);

  const {
    processingState, setProcessingState,
    videoUrl, setVideoUrl,
    videoMeta, setVideoMeta,
    slides, setSlides,
    partialSlides, setPartialSlides,
    logs, setLogs,
    timings, setTimings,
    progress, setProgress,
    error, setError,
    options, setOptions,
    insertCapturedSlide,
    pendingUrl, setPendingUrl,
    saveProject, updateAnalytics, resetProcessing,
  } = useAppStore();

  const isProcessing = processingState === 'preflight' || processingState === 'processing';
  const activeUrl = videoUrl || url;
  const activeVideoId = extractVideoId(activeUrl);
  const inStudio = isProcessing || (processingState === 'success' && (slides.length > 0 || partialSlides.length > 0));

  const fmtSec = (ms) => `${(ms / 1000).toFixed(ms >= 10000 ? 1 : 2)}s`;

  useEffect(() => {
    if (logBoxRef.current) {
      logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
    }
  }, [logs]);

  // Global keyboard shortcut: press C while in studio to capture frame at playhead
  useEffect(() => {
    if (!inStudio) return undefined;
    const onKeyDown = (e) => {
      const tag = e.target?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.metaKey || e.ctrlKey || e.altKey) {
        return;
      }
      if (e.key === 'c' || e.key === 'C') {
        e.preventDefault();
        handleCaptureAtPlayhead();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  // Load transcript when user opens Transcript tab
  useEffect(() => {
    if (leftTab !== 'transcript' || !activeVideoId || transcriptState.loadedFor === activeVideoId || transcriptState.loading) {
      return;
    }
    setTranscriptState((s) => ({ ...s, loading: true }));
    fetchTranscript(activeUrl)
      .then((res) => {
        setTranscriptState({
          loading: false,
          loadedFor: activeVideoId,
          cues: res.transcript || [],
          query: '',
        });
      })
      .catch(() => {
        setTranscriptState({ loading: false, loadedFor: activeVideoId, cues: [], query: '' });
      });
  }, [leftTab, activeVideoId, activeUrl]);

  const buildNormalizedApiOptions = (forceResample = false) => ({
    mode: options.mode,
    density: options.density,
    preset: options.preset,
    quality: options.quality,
    intervalSeconds: options.mode === 'interval' ? Number(options.intervalSeconds) || 15 : null,
    startTime: parseTimeInput(options.startTime),
    endTime: parseTimeInput(options.endTime),
    ignoreWebcam: Boolean(options.ignoreWebcam),
    force: Boolean(forceResample),
  });

  const runExtraction = async (targetUrl, { forceResample = false } = {}) => {
    if (isProcessing || isSubmittingRef.current) return;

    if (!isValidYouTubeUrl(targetUrl)) {
      setError('Please enter a valid YouTube URL');
      return;
    }

    const apiOpts = buildNormalizedApiOptions(forceResample);

    isSubmittingRef.current = true;
    const wallStart = Date.now();
    setVideoUrl(targetUrl);
    setPartialSlides([]);
    setLogs([]);
    setLeftTab('activity');

    try {
      setError(null);
      setProcessingState('preflight');
      setProgress({ step: 'Checking video...', percent: 10, message: '', phase: 'preflight' });

      const preflight = await preflightVideo(targetUrl, apiOpts);
      setVideoMeta(preflight.meta);
      const tier = getTierLabel(preflight.meta.duration);

      setProcessingState('processing');
      setProgress({
        step: preflight.cachedVideoOnDisk ? 'Using cached video...' : 'Downloading video...',
        percent: 15,
        message: `${tier.label} video · ${formatDuration(preflight.meta.duration)}`,
        phase: 'downloading',
      });

      const result = await extractSlidesWithProgress(targetUrl, (job) => {
        if (job?.meta) setVideoMeta(job.meta);
        if (job?.progress) {
          setProgress({
            step: job.progress.step || 'Processing...',
            percent: job.progress.percent ?? 25,
            message: job.progress.message || '',
            phase: job.progress.phase || job.status,
          });
        }
        if (Array.isArray(job?.partialSlides)) {
          setPartialSlides(job.partialSlides);
        }
        if (Array.isArray(job?.logs)) {
          setLogs(job.logs);
        }
      }, apiOpts);

      if (result.success) {
        const jobTimings = result.timings || { totalMs: Date.now() - wallStart };
        setSlides(result.slides);
        setPartialSlides(result.slides);
        setVideoMeta(result.meta);
        setTimings(jobTimings);
        setProcessingState('success');
        setProgress({ step: 'Complete!', percent: 100, message: `Done in ${fmtSec(jobTimings.totalMs)}`, phase: 'finished' });

        saveProject({
          videoId: result.videoId,
          title: result.meta.title,
          thumbnail: result.meta.thumbnail,
          duration: result.meta.duration,
          slidesCount: result.slides.length,
          timings: jobTimings,
          processedAt: result.processedAt,
        });
        updateAnalytics(result.slides.length, jobTimings?.totalMs || 0);
        if (result.cached) {
          setLogs([{ at: new Date().toISOString().slice(11, 19), phase: 'finished', text: 'Loaded instantly from the engine cache' }]);
        }
      }
    } catch (err) {
      setError(err.response?.data?.error?.message || err.message || 'Failed to process video');
    } finally {
      isSubmittingRef.current = false;
    }
  };

  const handleSubmit = (e) => {
    e?.preventDefault();
    runExtraction(url, { forceResample: false });
  };

  // Reopen a saved project: the engine serves it instantly while its frames are still cached
  useEffect(() => {
    if (!pendingUrl) return;
    const target = pendingUrl;
    setPendingUrl(null);
    resetProcessing();
    setUrl(target);
    runExtraction(target, { forceResample: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingUrl]);

  const handleCaptureAtPlayhead = async () => {
    if (!activeUrl || capturing) return;
    const sec = Math.max(0, Math.floor(playerRef.current?.getCurrentTime?.() ?? playTime ?? 0));
    setCapturing(true);
    setCaptureNotice(`Capturing frame at ${formatDuration(sec)}...`);
    try {
      const res = await captureFrame(activeUrl, sec, options.quality || 720);
      if (res.success && res.slide) {
        insertCapturedSlide(res.slide);
        setCaptureNotice(`Captured ${res.slide.timestamp} (${res.source}, ${res.captureMs}ms)`);
      }
    } catch (err) {
      setCaptureNotice(err.response?.data?.error?.message || err.message || 'Capture failed');
    } finally {
      setCapturing(false);
    }
  };

  const handleTimelineSeek = (e) => {
    const dur = Number(videoMeta?.duration) || 0;
    if (!dur) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const sec = Math.floor(ratio * dur);
    playerRef.current?.seekTo?.(sec);
    setPlayTime(sec);
  };

  const renderSamplingControls = (showResampleButton = false) => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
      <div>
        <div style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)', marginBottom: '6px' }}>
          Content Type (fixes dark-mode / Excalidraw & whiteboard detection)
        </div>
        <div className="pill-row">
          {[
            { id: 'auto', label: 'Balanced / Slides' },
            { id: 'whiteboard', label: 'Whiteboard / Dark Code' },
            { id: 'strict', label: 'Strict Dedup' },
          ].map((item) => (
            <button
              key={item.id}
              type="button"
              className={`pill-btn ${options.preset === item.id ? 'active' : ''}`}
              disabled={isProcessing}
              onClick={() => setOptions({ preset: item.id })}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      <div>
        <div style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)', marginBottom: '6px' }}>
          Sampling Strategy
        </div>
        <div className="pill-row" style={{ marginBottom: '8px' }}>
          <button
            type="button"
            className={`pill-btn ${options.mode === 'smart' ? 'active' : ''}`}
            disabled={isProcessing}
            onClick={() => setOptions({ mode: 'smart' })}
          >
            Smart Density
          </button>
          <button
            type="button"
            className={`pill-btn ${options.mode === 'interval' ? 'active' : ''}`}
            disabled={isProcessing}
            onClick={() => setOptions({ mode: 'interval' })}
          >
            Fixed Interval
          </button>
        </div>

        {options.mode === 'smart' ? (
          <div className="pill-row">
            {['sparse', 'default', 'dense'].map((d) => (
              <button
                key={d}
                type="button"
                className={`pill-btn ${options.density === d ? 'active' : ''}`}
                disabled={isProcessing}
                onClick={() => setOptions({ density: d })}
              >
                {d.charAt(0).toUpperCase() + d.slice(1)}
              </button>
            ))}
          </div>
        ) : (
          <div className="pill-row" style={{ alignItems: 'center' }}>
            {[5, 10, 15, 20, 30].map((sec) => (
              <button
                key={sec}
                type="button"
                className={`pill-btn ${Number(options.intervalSeconds) === sec ? 'active' : ''}`}
                disabled={isProcessing}
                onClick={() => setOptions({ intervalSeconds: sec })}
              >
                {sec}s
              </button>
            ))}
            <input
              type="number"
              min="1"
              max="120"
              value={options.intervalSeconds || 15}
              disabled={isProcessing}
              onChange={(e) => setOptions({ intervalSeconds: e.target.value })}
              style={{
                width: '62px',
                padding: '5px 8px',
                borderRadius: 'var(--radius-md)',
                background: 'var(--bg-tertiary)',
                border: '1px solid var(--glass-border)',
                color: 'var(--text-primary)',
                fontSize: '0.78rem',
              }}
              title="Custom interval (seconds)"
            />
          </div>
        )}
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
        <div>
          <div style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)', marginBottom: '6px' }}>
            Stream Quality
          </div>
          <div className="pill-row">
            {[480, 720, 1080].map((q) => (
              <button
                key={q}
                type="button"
                className={`pill-btn ${options.quality === q ? 'active' : ''}`}
                disabled={isProcessing}
                onClick={() => setOptions({ quality: q })}
              >
                {q}p
              </button>
            ))}
          </div>
        </div>

        <div>
          <div style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)', marginBottom: '6px' }}>
            Time Range (optional, mm:ss)
          </div>
          <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
            <input
              type="text"
              placeholder="0:00"
              value={options.startTime}
              disabled={isProcessing}
              onChange={(e) => setOptions({ startTime: e.target.value })}
              style={{
                width: '100%', padding: '5px 8px', borderRadius: 'var(--radius-md)',
                background: 'var(--bg-tertiary)', border: '1px solid var(--glass-border)',
                color: 'var(--text-primary)', fontSize: '0.78rem',
              }}
            />
            <span style={{ color: 'var(--text-tertiary)', fontSize: '0.75rem' }}>to</span>
            <input
              type="text"
              placeholder="End"
              value={options.endTime}
              disabled={isProcessing}
              onChange={(e) => setOptions({ endTime: e.target.value })}
              style={{
                width: '100%', padding: '5px 8px', borderRadius: 'var(--radius-md)',
                background: 'var(--bg-tertiary)', border: '1px solid var(--glass-border)',
                color: 'var(--text-primary)', fontSize: '0.78rem',
              }}
            />
          </div>
        </div>
      </div>

      <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.8rem', color: 'var(--text-secondary)', cursor: 'pointer' }}>
        <input
          type="checkbox"
          checked={Boolean(options.ignoreWebcam)}
          disabled={isProcessing}
          onChange={(e) => setOptions({ ignoreWebcam: e.target.checked })}
        />
        Ignore speaker webcam corner when checking duplicates
      </label>

      {showResampleButton && (
        <button
          type="button"
          className="btn btn-primary"
          disabled={isProcessing}
          onClick={() => runExtraction(activeUrl, { forceResample: true })}
        >
          🔄 Resample (Reuses cached video)
        </button>
      )}
    </div>
  );

  const visibleSlides = isProcessing ? partialSlides : slides;
  const filteredCues = transcriptState.cues.filter((c) =>
    !transcriptState.query || c.text.toLowerCase().includes(transcriptState.query.toLowerCase())
  );

  return (
    <div>
      <AnimatePresence mode="wait">
        {!inStudio && (
          <motion.div
            key="input"
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -20 }}
            transition={{ duration: 0.25 }}
            style={{ maxWidth: '760px', margin: '0 auto', paddingTop: 'var(--space-2xl)' }}
          >
            <div style={{ textAlign: 'center', marginBottom: 'var(--space-2xl)' }}>
              <h1 style={{ fontSize: '1.8rem', fontWeight: 700, marginBottom: 'var(--space-sm)' }}>
                🎬 New Video Studio
              </h1>
              <p style={{ color: 'var(--text-secondary)' }}>
                Paste any YouTube URL (no 10-minute cap), watch slides stream live, resample & capture any frame
              </p>
            </div>

            <form onSubmit={handleSubmit} style={{ display: 'flex', gap: '12px' }}>
              <div className="input-group" style={{ flex: 1 }}>
                <input
                  id="video-url-input"
                  className="input input-lg"
                  type="text"
                  placeholder="https://youtube.com/watch?v=..."
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  autoFocus
                />
              </div>
              <button
                type="submit"
                className="btn btn-primary btn-lg"
                disabled={!url.trim() || isProcessing}
              >
                Generate Slides
              </button>
            </form>

            <div style={{ marginTop: 'var(--space-md)', textAlign: 'center' }}>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setShowPreOptions((s) => !s)}
              >
                {showPreOptions ? '▲ Hide Extraction Options' : '⚙ Extraction Options (Whiteboard · Interval · Quality · Range)'}
              </button>
            </div>

            {showPreOptions && (
              <div className="card" style={{ marginTop: 'var(--space-md)' }}>
                {renderSamplingControls(false)}
              </div>
            )}

            {processingState === 'error' && error && (
              <motion.div
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                style={{
                  marginTop: 'var(--space-lg)',
                  padding: 'var(--space-md) var(--space-lg)',
                  background: 'rgba(239, 68, 68, 0.1)',
                  border: '1px solid rgba(239, 68, 68, 0.2)',
                  borderRadius: 'var(--radius-md)',
                  color: 'var(--error)',
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                }}
              >
                <span>❌ {error}</span>
                <div style={{ display: 'flex', gap: '8px' }}>
                  <button type="button" className="btn btn-sm btn-secondary" disabled={isProcessing} onClick={() => { resetProcessing(); }}>
                    Try Another
                  </button>
                  <button type="button" className="btn btn-sm btn-primary" disabled={isProcessing} onClick={handleSubmit}>
                    Retry
                  </button>
                </div>
              </motion.div>
            )}
          </motion.div>
        )}

        {inStudio && (
          <motion.div
            key="studio"
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
          >
            {/* Studio Top Bar */}
            <div style={{
              display: 'flex', alignItems: 'center', justifyContent: 'space-between',
              marginBottom: 'var(--space-lg)', flexWrap: 'wrap', gap: '12px',
            }}>
              <div style={{ minWidth: 0, flex: '1 1 300px' }}>
                <h2 style={{ fontSize: '1.2rem', fontWeight: 700, marginBottom: '2px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {isProcessing ? '🔄 Extracting Live' : `✅ ${slides.length} Slides Extracted`} · {videoMeta?.title || activeVideoId}
                </h2>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'center', color: 'var(--text-secondary)', fontSize: '0.82rem' }}>
                  {videoMeta?.duration ? <span>{videoMeta.uploader} · {formatDuration(videoMeta.duration)}</span> : null}
                  {timings?.totalMs != null && !isProcessing && (
                    <span className="badge badge-success">
                      ⏱ Total {fmtSec(timings.totalMs)}
                      {timings.downloadMs != null
                        ? ` (Pre ${fmtSec(timings.preflightMs || 0)} · Dl ${fmtSec(timings.downloadMs)} · Ext ${fmtSec(timings.extractMs || 0)} · Dedup ${fmtSec(timings.dedupMs || 0)})`
                        : ''}
                    </span>
                  )}
                  {isProcessing && (
                    <span className="badge badge-accent">
                      {progress.step} {progress.percent}%{progress.message ? ` · ${progress.message}` : ''}
                    </span>
                  )}
                </div>
              </div>

              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={capturing || !activeVideoId}
                  onClick={handleCaptureAtPlayhead}
                  title="Capture the exact frame at the YouTube player's current timestamp (Shortcut: C)"
                >
                  {capturing ? '⏳ Capturing...' : `📸 Capture @ ${formatDuration(playTime)} (C)`}
                </button>
                {slides.length > 0 && !isProcessing && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => {
                      const allSelected = slides.every((s) => s.selected);
                      allSelected ? useAppStore.getState().deselectAllSlides() : useAppStore.getState().selectAllSlides();
                    }}
                  >
                    {slides.every((s) => s.selected) ? 'Deselect All' : 'Select All'}
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => {
                    resetProcessing();
                    setVideoUrl('');
                    setUrl('');
                    setPlayTime(0);
                    setCaptureNotice('');
                  }}
                >
                  + New Video
                </button>
              </div>
            </div>

            {captureNotice && (
              <div style={{ marginBottom: '12px', fontSize: '0.8rem', color: 'var(--cyan)' }}>
                {captureNotice}
              </div>
            )}

            {/* Split-Screen Studio */}
            <div className="studio-layout">
              {/* Left Column: Live YouTube Player + Sampling / Remote Activity / Transcript */}
              <div className="studio-left">
                {activeVideoId && (
                  <YouTubePlayer
                    ref={playerRef}
                    videoId={activeVideoId}
                    onTimeUpdate={setPlayTime}
                  />
                )}

                <div className="studio-tabs">
                  <button
                    type="button"
                    className={`studio-tab ${leftTab === 'sampling' ? 'active' : ''}`}
                    onClick={() => setLeftTab('sampling')}
                  >
                    🎛 Sampling
                  </button>
                  <button
                    type="button"
                    className={`studio-tab ${leftTab === 'activity' ? 'active' : ''}`}
                    onClick={() => setLeftTab('activity')}
                  >
                    📡 Live ({logs.length})
                  </button>
                  <button
                    type="button"
                    className={`studio-tab ${leftTab === 'transcript' ? 'active' : ''}`}
                    onClick={() => setLeftTab('transcript')}
                  >
                    📝 Transcript
                  </button>
                </div>

                <div className="card" style={{ padding: 'var(--space-md)' }}>
                  {leftTab === 'sampling' && renderSamplingControls(true)}

                  {leftTab === 'activity' && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                      <div className="progress-bar">
                        <div className="progress-bar-fill" style={{ width: `${progress.percent || 0}%` }} />
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                        <span>{progress.step || (isProcessing ? 'Working...' : 'Complete')}</span>
                        <span>{progress.percent || 0}%</span>
                      </div>

                      <div className="pill-row">
                        {[
                          { key: 'preflight', label: 'Pre-flight', minPct: 10 },
                          { key: 'downloading', label: 'Stream', minPct: 15 },
                          { key: 'extracting', label: 'Extract', minPct: 52 },
                          { key: 'finished', label: 'Done', minPct: 100 },
                        ].map((st) => {
                          const done = (progress.percent || 0) >= st.minPct && !isProcessing ? true : (progress.percent || 0) > st.minPct;
                          const active = isProcessing && progress.phase === st.key;
                          return (
                            <span
                              key={st.key}
                              className={`badge ${done ? 'badge-success' : active ? 'badge-accent' : ''}`}
                              style={!done && !active ? { background: 'rgba(255,255,255,0.04)', color: 'var(--text-tertiary)' } : undefined}
                            >
                              {done ? '✓' : active ? '●' : '○'} {st.label}
                            </span>
                          );
                        })}
                      </div>

                      <div ref={logBoxRef} className="studio-log-box">
                        {logs.length === 0 ? (
                          <div style={{ color: 'var(--text-tertiary)' }}>Waiting for remote events...</div>
                        ) : (
                          logs.map((entry, idx) => (
                            <div key={idx} style={{ color: entry.phase === 'error' ? 'var(--error)' : 'var(--text-secondary)' }}>
                              <span style={{ color: 'var(--text-tertiary)' }}>[{entry.at}]</span> {entry.text}
                            </div>
                          ))
                        )}
                      </div>
                    </div>
                  )}

                  {leftTab === 'transcript' && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                      <input
                        type="text"
                        placeholder="Search transcript..."
                        value={transcriptState.query}
                        onChange={(e) => setTranscriptState((s) => ({ ...s, query: e.target.value }))}
                        style={{
                          padding: '6px 10px',
                          borderRadius: 'var(--radius-md)',
                          background: 'var(--bg-tertiary)',
                          border: '1px solid var(--glass-border)',
                          color: 'var(--text-primary)',
                          fontSize: '0.8rem',
                        }}
                      />
                      <div style={{ maxHeight: '260px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '6px' }}>
                        {transcriptState.loading && (
                          <p style={{ color: 'var(--text-tertiary)', fontSize: '0.82rem' }}>Loading YouTube captions...</p>
                        )}
                        {!transcriptState.loading && filteredCues.length === 0 && (
                          <p style={{ color: 'var(--text-tertiary)', fontSize: '0.82rem' }}>No captions found for this video.</p>
                        )}
                        {filteredCues.map((cue, idx) => (
                          <button
                            key={idx}
                            type="button"
                            onClick={() => playerRef.current?.seekTo?.(cue.timestampSeconds)}
                            style={{
                              textAlign: 'left',
                              padding: '6px 8px',
                              borderRadius: 'var(--radius-sm)',
                              background: 'rgba(255,255,255,0.03)',
                              border: '1px solid transparent',
                              color: 'var(--text-secondary)',
                              fontSize: '0.78rem',
                              lineHeight: 1.4,
                            }}
                          >
                            <span style={{ color: 'var(--accent-mid)', fontWeight: 600, marginRight: '6px' }}>
                              {cue.timestamp}
                            </span>
                            {cue.text}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* Right Column: Live Streaming Slides Grid */}
              <div>
                {visibleSlides.length > 0 ? (
                  <SlidesGrid
                    displaySlides={visibleSlides}
                    activeTime={playTime}
                    isLivePreview={isProcessing}
                    onSeek={(sec) => playerRef.current?.seekTo?.(sec)}
                  />
                ) : (
                  <div className="card" style={{ textAlign: 'center', padding: 'var(--space-3xl)' }}>
                    <div style={{ fontSize: '2rem', marginBottom: '12px' }}>📡</div>
                    <h3 style={{ marginBottom: '6px' }}>Preparing Slide Stream...</h3>
                    <p style={{ color: 'var(--text-secondary)', fontSize: '0.88rem' }}>
                      {progress.step || 'Downloading video stream'} · Slides will appear here live as frames are extracted.
                    </p>
                  </div>
                )}
              </div>
            </div>

            {/* Bottom Interactive Timeline Strip */}
            {videoMeta?.duration > 0 && (
              <div className="studio-timeline">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.8rem', flexWrap: 'wrap', gap: '8px' }}>
                  <span style={{ color: 'var(--text-secondary)' }}>
                    Playhead: <strong style={{ color: '#f97316' }}>{formatDuration(playTime)}</strong> / {formatDuration(videoMeta.duration)} · {visibleSlides.length} slide marker(s)
                  </span>
                  <span style={{ color: 'var(--text-tertiary)' }}>
                    Click timeline to seek player · Press <kbd style={{ padding: '2px 6px', borderRadius: '4px', background: 'rgba(255,255,255,0.08)' }}>C</kbd> to capture frame
                  </span>
                </div>
                <div className="studio-timeline-track" onClick={handleTimelineSeek}>
                  {visibleSlides.map((s, idx) => {
                    const leftPct = Math.max(0, Math.min(100, ((s.timestampSeconds || 0) / videoMeta.duration) * 100));
                    return (
                      <div
                        key={`mk-${idx}`}
                        className="studio-timeline-marker"
                        style={{ left: `${leftPct}%` }}
                        title={`${s.timestamp} (#${idx + 1})`}
                      />
                    );
                  })}
                  <div
                    className="studio-timeline-playhead"
                    style={{ left: `${Math.max(0, Math.min(100, (playTime / videoMeta.duration) * 100))}%` }}
                  />
                </div>
              </div>
            )}

            <ExportBar />
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
