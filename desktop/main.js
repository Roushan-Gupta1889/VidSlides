/**
 * VidSlides Desktop — runs the VidSlides engine (Express + yt-dlp + ffmpeg) inside the app
 * and shows the web UI in a window. Everything happens on the user's machine: their home IP
 * (no YouTube bot checks), their CPU, no queue and no length limits.
 */

const { app, BrowserWindow, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

const pkg = require('./package.json');

const APP_ROOT = path.join(__dirname, 'app');
// Fixed port so the hosted website's "Use local" switch can find this engine
const PREFERRED_PORT = Number(process.env.VIDSLIDES_PORT) || 3001;
const HEADLESS = process.env.VIDSLIDES_HEADLESS === '1';

let mainWindow = null;
let engine = null;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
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

function createWindow(port) {
  const origin = `http://127.0.0.1:${port}`;
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 960,
    minHeight: 640,
    title: 'VidSlides',
    backgroundColor: '#0a0a0f',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());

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

  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.loadURL(`${origin}/workspace`);
}

async function boot() {
  configureEnvironment();
  engine = await startEngine();
  console.log(`[desktop] Engine ready on http://127.0.0.1:${engine.port} (data: ${process.env.VIDSLIDES_DATA_DIR})`);
  if (!HEADLESS) createWindow(engine.port);
}

app.on('window-all-closed', () => {
  if (!HEADLESS) app.quit();
});

let quitting = false;
app.on('before-quit', (event) => {
  if (quitting || !engine) return;
  quitting = true;
  event.preventDefault();
  Promise.race([engine.stop(), new Promise((r) => setTimeout(r, 3000))]).finally(() => app.exit(0));
});
