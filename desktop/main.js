/**
 * VidSlides Desktop — runs the VidSlides engine (Express + yt-dlp + ffmpeg) inside Electron
 * with System Tray persistence, optional Start-at-Login background launch, and `vidslides://`
 * protocol wake-up for StudyPlus YT and VidSlides Web.
 */

const { app, BrowserWindow, shell, dialog, Tray, Menu, nativeImage, Notification } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

const { createUpdater } = require('./updater');
const pkg = require('./package.json');

const APP_ROOT = path.join(__dirname, 'app');
const ICON_PATH = path.join(__dirname, 'build', 'icon.png');
// Fixed port so the hosted website's "Use local" switch / StudyPlus YT can find this engine
const PREFERRED_PORT = Number(process.env.VIDSLIDES_PORT) || 3001;
const HEADLESS = process.env.VIDSLIDES_HEADLESS === '1';

function parseProtocolAction(argv = []) {
  const raw = argv.find((a) => typeof a === 'string' && a.toLowerCase().startsWith('vidslides://'));
  if (!raw) return null;
  const cleaned = raw.replace(/^vidslides:\/\//i, '').replace(/\/+$/, '').toLowerCase();
  return cleaned || 'open';
}

const initialProtocol = parseProtocolAction(process.argv);
const START_IN_BACKGROUND = HEADLESS || process.argv.includes('--background') || initialProtocol === 'start';

let mainWindow = null;
let tray = null;
let engine = null;
let updater = null;
let isQuitting = false;
let shownTrayNotice = false;

function registerProtocolClient() {
  try {
    if (process.defaultApp && process.argv.length >= 2) {
      app.setAsDefaultProtocolClient('vidslides', process.execPath, [path.resolve(process.argv[1])]);
    } else {
      app.setAsDefaultProtocolClient('vidslides');
    }
  } catch (err) {
    console.warn('[desktop] Protocol registration skipped:', err.message);
  }
}

function loadAppIcon(size = null) {
  try {
    if (!fs.existsSync(ICON_PATH)) return undefined;
    let img = nativeImage.createFromPath(ICON_PATH);
    if (img.isEmpty()) return undefined;
    if (size) img = img.resize({ width: size, height: size });
    return img;
  } catch {
    return undefined;
  }
}

function showTrayBalloon(title, body) {
  try {
    if (Notification.isSupported()) {
      new Notification({ title, body, icon: loadAppIcon(64), silent: true }).show();
    }
  } catch {
    // Non-fatal
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    const action = parseProtocolAction(argv);
    if (action === 'start') {
      // Browser clicked vidslides://start — keep running quietly in tray and notify without stealing focus
      showTrayBalloon('VidSlides Engine Ready', `Running locally on http://127.0.0.1:${engine?.port || PREFERRED_PORT}`);
      return;
    }
    if (action === 'update') {
      updater?.handlePrimaryAction().catch(() => {});
      return;
    }
    if (!HEADLESS) {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      } else if (engine) {
        createWindow(engine.port);
      }
    }
  });

  app.on('open-url', (event, url) => {
    event.preventDefault();
    const action = parseProtocolAction([url]);
    if (action === 'start') {
      showTrayBalloon('VidSlides Engine Ready', `Running locally on http://127.0.0.1:${engine?.port || PREFERRED_PORT}`);
      return;
    }
    if (action === 'update') {
      updater?.handlePrimaryAction().catch(() => {});
      return;
    }
    if (!HEADLESS && engine) {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.show();
        mainWindow.focus();
      } else {
        createWindow(engine.port);
      }
    }
  });

  app.whenReady().then(boot).catch((err) => {
    dialog.showErrorBox('VidSlides failed to start', String(err?.stack || err));
    app.quit();
  });
}

/**
 * yt-dlp must stay current (YouTube changes often), so it lives in the writable user-data
 * folder, seeded from the bundled copy and refreshed with `-U` in the background.
 */
function prepareYtdlp(userData) {
  const name = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
  const bundled = path.join(APP_ROOT, 'bin', name);
  const target = path.join(userData, 'bin', name);
  try {
    if (!fs.existsSync(target) && fs.existsSync(bundled)) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(bundled, target);
      if (process.platform !== 'win32') fs.chmodSync(target, 0o755);
    }
  } catch (err) {
    console.error('[desktop] Could not install yt-dlp:', err.message);
  }
  if (!fs.existsSync(target)) return fs.existsSync(bundled) ? bundled : null;

  const updater = spawn(target, ['-U'], { stdio: 'ignore', windowsHide: true });
  updater.on('error', () => { /* offline or locked: keep the current version */ });
  return target;
}

function configureEnvironment() {
  const userData = app.getPath('userData');
  process.env.VIDSLIDES_DATA_DIR = path.join(userData, 'data');
  process.env.CLIENT_DIST_DIR = path.join(APP_ROOT, 'client', 'dist');
  process.env.HOST = '127.0.0.1';

  const origins = [process.env.CORS_ORIGINS, ...(pkg.vidslides?.allowedOrigins || [])].filter(Boolean);
  if (origins.length) process.env.CORS_ORIGINS = origins.join(',');

  const extraPatterns = pkg.vidslides?.allowedOriginPatterns || [];
  if (process.env.CORS_ORIGIN_PATTERNS || extraPatterns.length) {
    const envList = process.env.CORS_ORIGIN_PATTERNS
      ? (process.env.CORS_ORIGIN_PATTERNS.trim().startsWith('[')
        ? JSON.parse(process.env.CORS_ORIGIN_PATTERNS)
        : process.env.CORS_ORIGIN_PATTERNS.split(','))
      : [];
    process.env.CORS_ORIGIN_PATTERNS = JSON.stringify([...envList, ...extraPatterns].filter(Boolean));
  }

  const ytdlp = prepareYtdlp(userData);
  if (ytdlp) process.env.YTDLP_PATH = ytdlp;
}

async function startEngine() {
  const { startServer } = require(path.join(APP_ROOT, 'server', 'server.js'));
  try {
    return await startServer({ port: PREFERRED_PORT, host: '127.0.0.1' });
  } catch (err) {
    if (err.code !== 'EADDRINUSE') throw err;
    console.warn(`[desktop] Port ${PREFERRED_PORT} is busy; using a random port`);
    return startServer({ port: 0, host: '127.0.0.1' });
  }
}

function getAutoStartEnabled() {
  try {
    return Boolean(app.getLoginItemSettings({ args: ['--background'] }).openAtLogin);
  } catch {
    return false;
  }
}

function setAutoStartEnabled(enabled) {
  try {
    app.setLoginItemSettings({
      openAtLogin: Boolean(enabled),
      openAsHidden: true,
      args: ['--background'],
    });
  } catch (err) {
    console.warn('[desktop] Could not update login item settings:', err.message);
  }
}

function formatUpdateMenuItem() {
  const st = updater?.getState();
  if (!st || st.status === 'idle' || st.status === 'error') {
    return {
      label: `Check for Updates... (v${pkg.version})`,
      click: () => updater?.checkForUpdates({ interactive: true }).catch(() => {}),
    };
  }
  if (st.status === 'checking') {
    return { label: 'Checking for Updates...', enabled: false };
  }
  if (st.status === 'available' && st.latestVersion) {
    return {
      label: st.canAutoInstall
        ? `Download & Install v${st.latestVersion}`
        : `Download Update v${st.latestVersion}`,
      click: () => updater?.downloadAndApplyUpdate().catch(() => {}),
    };
  }
  if (st.status === 'downloading') {
    return {
      label: `Downloading v${st.latestVersion || ''} (${st.downloadPercent || 0}%)...`,
      enabled: false,
    };
  }
  if (st.status === 'downloaded') {
    return {
      label: st.canAutoInstall
        ? `Restart & Install v${st.latestVersion || ''}`
        : `Open Downloaded v${st.latestVersion || ''}`,
      click: () => updater?.downloadAndApplyUpdate().catch(() => {}),
    };
  }
  return {
    label: `Check for Updates... (v${pkg.version})`,
    click: () => updater?.checkForUpdates({ interactive: true }).catch(() => {}),
  };
}

function updateTrayMenu() {
  if (!tray) return;
  const port = engine?.port || PREFERRED_PORT;
  const st = updater?.getState();
  if (st?.status === 'downloading') {
    tray.setToolTip(`VidSlides v${pkg.version} · Downloading v${st.latestVersion || ''} (${st.downloadPercent || 0}%)`);
  } else if (st?.status === 'downloaded') {
    tray.setToolTip(`VidSlides v${pkg.version} · Update v${st.latestVersion || ''} Ready`);
  } else if (st?.status === 'available' && st.latestVersion) {
    tray.setToolTip(`VidSlides v${pkg.version} · Update v${st.latestVersion} Available`);
  } else {
    tray.setToolTip(`VidSlides Engine running on 127.0.0.1:${port}`);
  }

  const menu = Menu.buildFromTemplate([
    { label: `VidSlides Engine · Running (:${port})`, enabled: false },
    formatUpdateMenuItem(),
    { type: 'separator' },
    {
      label: 'Open VidSlides Workspace',
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.show();
          mainWindow.focus();
        } else if (engine) {
          createWindow(engine.port);
        }
      },
    },
    {
      label: 'Start Engine Automatically at Login',
      type: 'checkbox',
      checked: getAutoStartEnabled(),
      click: (item) => {
        setAutoStartEnabled(item.checked);
        updateTrayMenu();
      },
    },
    { type: 'separator' },
    {
      label: 'Quit VidSlides',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

function createTray() {
  if (tray || HEADLESS) return;
  const trayImg = loadAppIcon(process.platform === 'darwin' ? 18 : 16);
  if (!trayImg) return;

  try {
    tray = new Tray(trayImg);
    tray.setToolTip(`VidSlides Engine running on 127.0.0.1:${engine?.port || PREFERRED_PORT}`);
    tray.on('click', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isVisible()) {
          mainWindow.focus();
        } else {
          mainWindow.show();
        }
      } else if (engine) {
        createWindow(engine.port);
      }
    });
    updateTrayMenu();
  } catch (err) {
    console.warn('[desktop] Tray unavailable:', err.message);
    tray = null;
  }
}

function createWindow(port) {
  const origin = `http://127.0.0.1:${port}`;
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 960,
    minHeight: 640,
    title: 'VidSlides',
    icon: loadAppIcon(),
    backgroundColor: '#0a0a0f',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });

  mainWindow.once('ready-to-show', () => {
    if (!START_IN_BACKGROUND || initialProtocol !== 'start') {
      mainWindow?.show();
    }
  });

  // Keep the app on its own origin; everything else opens in the user's browser
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (!url.startsWith(origin)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(origin)) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  mainWindow.on('close', (event) => {
    if (!isQuitting && tray) {
      event.preventDefault();
      mainWindow.hide();
      if (!shownTrayNotice) {
        shownTrayNotice = true;
        showTrayBalloon(
          'VidSlides is still running',
          'The local engine stays active in your tray for StudyPlus YT.'
        );
      }
    }
  });

  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.loadURL(`${origin}/workspace`);
}

async function boot() {
  registerProtocolClient();
  configureEnvironment();
  engine = await startEngine();
  console.log(`[desktop] Engine ready on http://127.0.0.1:${engine.port} (data: ${process.env.VIDSLIDES_DATA_DIR})`);

  updater = createUpdater({
    app,
    dialog,
    shell,
    pkg,
    headless: HEADLESS,
    showBalloon: showTrayBalloon,
    getWindow: () => mainWindow,
    getEngineStats: () => {
      try {
        const { heavyJobs } = require(path.join(APP_ROOT, 'server', 'utils', 'jobQueue'));
        return heavyJobs.stats();
      } catch {
        return { active: 0, queued: 0 };
      }
    },
    onStateChange: () => updateTrayMenu(),
  });

  createTray();
  updater.startAutoChecks();

  if (initialProtocol === 'update') {
    updater.handlePrimaryAction().catch(() => {});
  }

  if (START_IN_BACKGROUND) {
    if (initialProtocol === 'start') {
      showTrayBalloon('VidSlides Engine Ready', `Connected on http://127.0.0.1:${engine.port}`);
    }
    return;
  }
  createWindow(engine.port);
}

app.on('window-all-closed', () => {
  // Keep running in the tray unless explicitly quitting (or no tray in headless mode)
  if (isQuitting || (!tray && !HEADLESS)) {
    app.quit();
  }
});

let cleanupStarted = false;
app.on('before-quit', (event) => {
  isQuitting = true;
  updater?.dispose();
  if (cleanupStarted || !engine) return;
  cleanupStarted = true;
  event.preventDefault();
  try { tray?.destroy(); } catch { /* ignore */ }
  tray = null;
  Promise.race([engine.stop(), new Promise((r) => setTimeout(r, 3000))]).finally(() => app.exit(0));
});
