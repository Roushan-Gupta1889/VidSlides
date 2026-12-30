/**
 * Embedded YouTube IFrame Player with seek & live playhead tracking
 */
import { useEffect, useRef, useImperativeHandle, forwardRef } from 'react';

let ytApiPromise = null;

function loadYouTubeApi() {
  if (typeof window === 'undefined') return Promise.resolve(null);
  if (window.YT && window.YT.Player) return Promise.resolve(window.YT);
  if (ytApiPromise) return ytApiPromise;

  ytApiPromise = new Promise((resolve) => {
    const prevReady = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      if (typeof prevReady === 'function') {
        try { prevReady(); } catch { /* ignore */ }
      }
      resolve(window.YT);
    };
    if (!document.getElementById('youtube-iframe-api')) {
      const tag = document.createElement('script');
      tag.id = 'youtube-iframe-api';
      tag.src = 'https://www.youtube.com/iframe_api';
      document.body.appendChild(tag);
    } else if (window.YT && window.YT.Player) {
      resolve(window.YT);
    }
  });
  return ytApiPromise;
}

const YouTubePlayer = forwardRef(function YouTubePlayer({ videoId, onTimeUpdate }, ref) {
  const hostRef = useRef(null);
  const playerRef = useRef(null);

  useEffect(() => {
    let cancelled = false;
    let pollTimer = null;

    if (!videoId || !hostRef.current) return undefined;

    loadYouTubeApi().then((YT) => {
      if (cancelled || !YT || !hostRef.current) return;

      if (playerRef.current) {
        try { playerRef.current.destroy(); } catch { /* ignore */ }
        playerRef.current = null;
      }

      const targetEl = document.createElement('div');
      hostRef.current.innerHTML = '';
      hostRef.current.appendChild(targetEl);

      playerRef.current = new YT.Player(targetEl, {
        videoId,
        width: '100%',
        height: '100%',
        playerVars: {
          autoplay: 0,
          controls: 1,
          rel: 0,
          modestbranding: 1,
          playsinline: 1,
        },
      });

      if (typeof onTimeUpdate === 'function') {
        pollTimer = setInterval(() => {
          try {
            if (playerRef.current && typeof playerRef.current.getCurrentTime === 'function') {
              const t = playerRef.current.getCurrentTime();
              if (typeof t === 'number' && !Number.isNaN(t)) {
                onTimeUpdate(t);
              }
            }
          } catch {
            // ignore before player ready
          }
        }, 400);
      }
    });

    return () => {
      cancelled = true;
      if (pollTimer) clearInterval(pollTimer);
      if (playerRef.current) {
        try { playerRef.current.destroy(); } catch { /* ignore */ }
        playerRef.current = null;
      }
    };
  }, [videoId]);

  useImperativeHandle(ref, () => ({
    seekTo(seconds) {
      try {
        playerRef.current?.seekTo?.(Math.max(0, Number(seconds) || 0), true);
        if (typeof onTimeUpdate === 'function') onTimeUpdate(Math.max(0, Number(seconds) || 0));
      } catch { /* ignore */ }
    },
    getCurrentTime() {
      try {
        const t = playerRef.current?.getCurrentTime?.();
        return typeof t === 'number' && !Number.isNaN(t) ? t : 0;
      } catch {
        return 0;
      }
    },
  }));

  return (
    <div
      style={{
        width: '100%',
        aspectRatio: '16 / 9',
        borderRadius: 'var(--radius-md)',
        overflow: 'hidden',
        background: '#000',
        border: '1px solid var(--glass-border)',
      }}
    >
      <div ref={hostRef} style={{ width: '100%', height: '100%' }} />
    </div>
  );
});

export default YouTubePlayer;
