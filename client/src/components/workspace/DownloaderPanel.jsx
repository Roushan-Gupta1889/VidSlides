/**
 * Workspace — YouTube MP4 Downloader (uses the same engine as slide extraction)
 */
import { useState } from 'react';
import { isValidYouTubeUrl } from '../../utils/youtube';
import { getDownloadInfo, downloadVideo, downloadFileUrl, getErrorMessage } from '../../services/api';

function formatBytes(bytes) {
  if (!bytes) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let n = bytes;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

export default function DownloaderPanel() {
  const [url, setUrl] = useState('');
  const [info, setInfo] = useState(null);
  const [height, setHeight] = useState(null);
  const [loadingInfo, setLoadingInfo] = useState(false);
  const [job, setJob] = useState(null);
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState('');

  const fetchInfo = async (e) => {
    e?.preventDefault();
    if (!isValidYouTubeUrl(url)) {
      setError('Please enter a valid YouTube URL');
      return;
    }
    setError('');
    setInfo(null);
    setJob(null);
    setLoadingInfo(true);
    try {
      const data = await getDownloadInfo(url);
      setInfo(data);
      setHeight(data.qualities?.[0]?.height || null);
    } catch (err) {
      setError(await getErrorMessage(err, 'Failed to fetch video info.'));
    } finally {
      setLoadingInfo(false);
    }
  };

  const startDownload = async () => {
    if (!info || !height) return;
    setError('');
    setDownloading(true);
    setJob({ status: 'starting', progress: { percent: 0, phase: 'queued' } });
    try {
      const finished = await downloadVideo(info.webpage_url || url, height, info.title, setJob);
      setJob(finished);
      const link = document.createElement('a');
      link.href = downloadFileUrl(finished.id);
      link.download = finished.file?.filename || `${info.title}.mp4`;
      document.body.appendChild(link);
      link.click();
      link.remove();
    } catch (err) {
      setError(await getErrorMessage(err, 'Download failed.'));
    } finally {
      setDownloading(false);
    }
  };

  const progress = job?.progress || {};
  const phaseLabel = (() => {
    if (!job) return '';
    if (job.status === 'finished') {
      const t = job.timings?.totalMs;
      return `Ready${t ? ` in ${(t / 1000).toFixed(1)}s` : ''} — your download should start automatically.`;
    }
    if (progress.phase === 'queued') return progress.queuePosition ? `Queued (#${progress.queuePosition})...` : 'Starting...';
    if (progress.phase === 'merging') return 'Merging video & audio...';
    return `Downloading... ${Math.round(progress.percent || 0)}%`;
  })();

  return (
    <div style={{ maxWidth: '760px', margin: '0 auto', paddingTop: 'var(--space-2xl)' }}>
      <div style={{ textAlign: 'center', marginBottom: 'var(--space-2xl)' }}>
        <h1 style={{ fontSize: '1.8rem', fontWeight: 700, marginBottom: 'var(--space-sm)' }}>⬇ Download Video</h1>
        <p style={{ color: 'var(--text-secondary)' }}>
          Save any YouTube video as MP4 in the quality you choose.
        </p>
      </div>

      <form onSubmit={fetchInfo} style={{ display: 'flex', gap: '12px' }}>
        <div className="input-group" style={{ flex: 1 }}>
          <input
            className="input input-lg"
            type="text"
            placeholder="https://youtube.com/watch?v=..."
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            disabled={downloading}
          />
        </div>
        <button type="submit" className="btn btn-primary btn-lg" disabled={!url.trim() || loadingInfo || downloading}>
          {loadingInfo ? 'Fetching...' : 'Fetch'}
        </button>
      </form>

      {error && (
        <div style={{
          marginTop: 'var(--space-lg)', padding: 'var(--space-md) var(--space-lg)',
          background: 'rgba(239, 68, 68, 0.1)', border: '1px solid rgba(239, 68, 68, 0.2)',
          borderRadius: 'var(--radius-md)', color: 'var(--error)',
        }}>
          ❌ {error}
        </div>
      )}

      {info && (
        <div className="card" style={{ marginTop: 'var(--space-lg)', display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <div style={{ display: 'flex', gap: '16px', alignItems: 'center' }}>
            {info.thumbnail && (
              <img src={info.thumbnail} alt={info.title} style={{ width: '160px', borderRadius: 'var(--radius-md)', aspectRatio: '16/9', objectFit: 'cover' }} />
            )}
            <div style={{ minWidth: 0 }}>
              <h3 style={{ fontSize: '1rem', fontWeight: 600, marginBottom: '4px' }}>{info.title}</h3>
              <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>
                {info.uploader} · {info.durationFormatted}
              </p>
            </div>
          </div>

          {info.qualities?.length ? (
            <div className="pill-row">
              {info.qualities.map((q) => (
                <button
                  key={`${q.height}-${q.id}`}
                  type="button"
                  className={`pill-btn ${height === q.height ? 'active' : ''}`}
                  disabled={downloading}
                  onClick={() => setHeight(q.height)}
                  title={q.label}
                >
                  {q.height}p{q.fps > 30 ? q.fps : ''} · {formatBytes(q.filesize)}
                </button>
              ))}
            </div>
          ) : (
            <p style={{ color: 'var(--text-tertiary)' }}>No downloadable MP4 formats were found for this video.</p>
          )}

          <button type="button" className="btn btn-primary" disabled={!height || downloading} onClick={startDownload}>
            {downloading ? '⏳ Working...' : `Download ${height || ''}p MP4`}
          </button>

          {job && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <div className="progress-bar">
                <div className="progress-bar-fill" style={{ width: `${job.status === 'finished' ? 100 : progress.percent || 0}%` }} />
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.8rem', color: 'var(--text-secondary)', flexWrap: 'wrap', gap: '8px' }}>
                <span>{phaseLabel}</span>
                <span>{[progress.size, progress.speed, progress.eta ? `ETA ${progress.eta}` : null].filter(Boolean).join(' · ')}</span>
              </div>
              {job.status === 'finished' && (
                <a className="btn btn-secondary btn-sm" href={downloadFileUrl(job.id)} download={job.file?.filename}>
                  Save again ({formatBytes(job.file?.sizeBytes)})
                </a>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
