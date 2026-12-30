/**
 * Workspace — TopBar
 */
import { useState } from 'react';
import useAppStore from '../../stores/appStore';
import { canUseLocalEngine, initEngine } from '../../services/api';

function EngineSwitch() {
  const { engine, setEngine } = useAppStore();
  const [busy, setBusy] = useState(false);
  const toggleable = canUseLocalEngine();

  const switchTo = async (preference) => {
    setBusy(true);
    try {
      setEngine(await initEngine(preference));
    } finally {
      setBusy(false);
    }
  };

  const isLocal = engine.mode === 'local';
  const label = engine.mode === 'unknown' ? 'Connecting…' : isLocal ? '⚡ Local engine' : '☁ Cloud engine';
  const title = isLocal
    ? 'Processing runs on this computer: your own internet & CPU, no queue, no limits.'
    : 'Processing runs on the shared free server. For unlimited speed, run VidSlides on your computer and switch to Local.';

  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
      <span className={`badge ${isLocal ? 'badge-success' : 'badge-accent'}`} title={title}>{label}</span>
      {toggleable && (
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={busy}
          onClick={() => switchTo(isLocal ? 'cloud' : 'local')}
          title={isLocal ? 'Use the hosted server' : `Use a VidSlides engine running on this computer`}
        >
          {busy ? '…' : isLocal ? 'Use cloud' : 'Use local'}
        </button>
      )}
      {engine.localUnavailable && (
        <span style={{ color: 'var(--warning, #f59e0b)', fontSize: '0.75rem' }}>
          Local engine not found — start VidSlides on this computer
        </span>
      )}
    </div>
  );
}

export default function TopBar() {
  const { isLoggedIn, user, login, logout, setSidebarOpen } = useAppStore();

  return (
    <header className="topbar">
      <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
        {/* Mobile hamburger */}
        <button
          className="btn btn-ghost btn-icon"
          style={{ display: 'none' }}
          onClick={() => setSidebarOpen(true)}
          id="mobile-menu-btn"
        >
          ☰
        </button>
        <span style={{ color: 'var(--text-tertiary)', fontSize: '0.85rem' }}>
          Workspace
        </span>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
        <EngineSwitch />
        {isLoggedIn ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <div style={{
              width: '34px', height: '34px',
              borderRadius: 'var(--radius-full)',
              background: 'var(--accent-gradient)',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              fontSize: '0.85rem', fontWeight: 600,
            }}>
              {user?.avatar || 'U'}
            </div>
            <span style={{ fontSize: '0.9rem', color: 'var(--text-secondary)' }}>
              {user?.name || 'User'}
            </span>
            <button className="btn btn-ghost btn-sm" onClick={logout}>
              Logout
            </button>
          </div>
        ) : (
          <button className="btn btn-primary btn-sm" onClick={() => login('User')}>
            Sign In
          </button>
        )}
      </div>

      <style>{`
        @media (max-width: 768px) {
          #mobile-menu-btn { display: flex !important; }
        }
      `}</style>
    </header>
  );
}
