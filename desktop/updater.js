/**
 * VidSlides Desktop Auto-Updater
 *
 * - For installed Windows NSIS and Linux AppImage builds (`resources/app-update.yml`),
 *   uses `electron-updater` (with `.blockmap` delta downloads) to download and apply
 *   updates directly in-app (`quitAndInstall`).
 * - For Windows Portable, unsigned macOS `.dmg`, unpackaged dev runs, or if `latest*.yml`
 *   is missing, falls back to the GitHub Releases API to notify the user and stream
 *   the platform installer directly into their Downloads folder with live progress.
 */

const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const GITHUB_OWNER = 'Roushan-Gupta1889';
const GITHUB_REPO = 'VidSlides';
const RELEASES_API_URL = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`;
const RELEASES_PAGE_URL = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`;
const CHECK_DELAY_MS = 12 * 1000;
const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;

function normalizeVersion(raw) {
  return String(raw || '').trim().replace(/^v/i, '');
}

/**
 * Returns -1 if a < b, 0 if equal, 1 if a > b. Handles `v` prefixes and pre-release tags.
 */
function compareSemver(a, b) {
  const parse = (v) => {
    const clean = normalizeVersion(v);
    const [core, pre = ''] = clean.split('-', 2);
    const nums = core.split('.').map((n) => parseInt(n, 10) || 0);
    while (nums.length < 3) nums.push(0);
    return { nums: nums.slice(0, 3), pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] < pb.nums[i] ? -1 : 1;
  }
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1; // stable > prerelease
  if (!pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre, undefined, { numeric: true });
}

function selectReleaseAsset(assets = [], { platform = process.platform, arch = process.arch, isPortable = false } = {}) {
  const files = (Array.isArray(assets) ? assets : []).filter((a) => {
    const name = String(a?.name || '').toLowerCase();
    return Boolean(name && a?.browser_download_url) && !name.endsWith('.blockmap') && !name.endsWith('.yml') && !name.endsWith('.yaml');
  });

  if (platform === 'win32') {
    if (isPortable) {
      return (
        files.find((a) => /portable.*\.exe$/i.test(a.name)) ||
        files.find((a) => /setup.*\.exe$/i.test(a.name)) ||
        files.find((a) => /\.exe$/i.test(a.name)) ||
        null
      );
    }
    return (
      files.find((a) => /setup.*\.exe$/i.test(a.name)) ||
      files.find((a) => /\.exe$/i.test(a.name) && !/portable/i.test(a.name)) ||
      files.find((a) => /\.exe$/i.test(a.name)) ||
      null
    );
  }

  if (platform === 'darwin') {
    if (arch === 'arm64') {
      return (
        files.find((a) => /arm64.*\.dmg$/i.test(a.name)) ||
        files.find((a) => /\.dmg$/i.test(a.name)) ||
        null
      );
    }
    return (
      files.find((a) => /\.dmg$/i.test(a.name) && !/arm64/i.test(a.name)) ||
      files.find((a) => /\.dmg$/i.test(a.name)) ||
      null
    );
  }

  if (platform === 'linux') {
    return files.find((a) => /\.appimage$/i.test(a.name)) || null;
  }

  return null;
}

function detectUpdateStrategy({
  isPackaged = false,
  platform = process.platform,
  env = process.env,
  resourcesPath = process.resourcesPath || '',
} = {}) {
  const isPortable = Boolean(env?.PORTABLE_EXECUTABLE_FILE);
  const appUpdateYml = resourcesPath ? path.join(resourcesPath, 'app-update.yml') : '';
  const hasAppUpdateConfig = Boolean(appUpdateYml && fs.existsSync(appUpdateYml));
  const supportsElectronUpdater =
    Boolean(isPackaged) &&
    hasAppUpdateConfig &&
    ((platform === 'win32' && !isPortable) || (platform === 'linux' && Boolean(env?.APPIMAGE)));

  return {
    mode: supportsElectronUpdater ? 'electron-updater' : 'direct',
    isPortable,
    hasAppUpdateConfig,
  };
}

function summarizeReleaseNotes(notes) {
  if (!notes) return '';
  const raw = Array.isArray(notes)
    ? notes.map((n) => (typeof n === 'string' ? n : n?.note || '')).join('\n')
    : String(notes);
  const clean = raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 6)
    .join('\n');
  return clean.length > 420 ? `${clean.slice(0, 417)}...` : clean;
}

function createUpdater({
  app,
  dialog,
  shell,
  pkg,
  headless = false,
  showBalloon = () => {},
  getWindow = () => null,
  getEngineStats = () => ({ active: 0, queued: 0 }),
  onStateChange = () => {},
  apiUrl = RELEASES_API_URL,
}) {
  const currentVersion = normalizeVersion(pkg?.version || '0.0.0');
  const strategy = detectUpdateStrategy({
    isPackaged: app?.isPackaged,
    platform: process.platform,
    env: process.env,
    resourcesPath: process.resourcesPath,
  });

  const prefsPath = path.join(app.getPath('userData'), 'update-prefs.json');

  const state = {
    version: currentVersion,
    mode: strategy.mode, // 'electron-updater' | 'direct'
    canAutoInstall: strategy.mode === 'electron-updater',
    status: 'idle', // idle | checking | available | downloading | downloaded | error
    latestVersion: null,
    releaseUrl: RELEASES_PAGE_URL,
    releaseNotes: '',
    downloadPercent: 0,
    downloadedPath: null,
    directAsset: null,
    error: null,
    lastCheckedAt: null,
  };

  let promptedVersion = null;
  let startupTimer = null;
  let intervalTimer = null;
  let activeDownloadController = null;
  let autoUpdater = null;

  function loadPrefs() {
    try {
      if (fs.existsSync(prefsPath)) {
        return JSON.parse(fs.readFileSync(prefsPath, 'utf8')) || {};
      }
    } catch {
      // Ignore corrupt preference cache
    }
    return {};
  }

  function savePrefs(next) {
    try {
      fs.mkdirSync(path.dirname(prefsPath), { recursive: true });
      fs.writeFileSync(prefsPath, JSON.stringify({ ...loadPrefs(), ...next }, null, 2));
    } catch {
      // Non-fatal
    }
  }

  function publishState(patch) {
    Object.assign(state, patch);
    global.__vidslidesDesktopStatus = {
      version: state.version,
      mode: state.mode,
      canAutoInstall: state.canAutoInstall,
      status: state.status,
      latestVersion: state.latestVersion,
      updateAvailable: Boolean(
        state.latestVersion && compareSemver(state.version, state.latestVersion) < 0
      ),
      downloadPercent: state.downloadPercent,
      downloadedPath: state.downloadedPath,
      releaseUrl: state.releaseUrl,
      error: state.error,
      lastCheckedAt: state.lastCheckedAt,
    };
    try {
      onStateChange({ ...state });
    } catch {
      // Non-fatal
    }
  }

  function getParentWindow() {
    const win = getWindow();
    return win && !win.isDestroyed() && win.isVisible() ? win : undefined;
  }

  function initElectronUpdater() {
    if (autoUpdater || strategy.mode !== 'electron-updater') return autoUpdater;
    try {
      ({ autoUpdater } = require('electron-updater'));
      autoUpdater.autoDownload = false;
      autoUpdater.autoInstallOnAppQuit = true;
      autoUpdater.disableWebInstaller = true;

      autoUpdater.on('checking-for-update', () => {
        publishState({ status: 'checking', error: null });
      });

      autoUpdater.on('update-available', (info) => {
        const latest = normalizeVersion(info?.version);
        if (!latest || compareSemver(currentVersion, latest) >= 0) {
          publishState({
            status: 'idle',
            latestVersion: null,
            lastCheckedAt: new Date().toISOString(),
          });
          return;
        }
        publishState({
          status: 'available',
          latestVersion: latest,
          releaseNotes: summarizeReleaseNotes(info?.releaseNotes),
          releaseUrl: `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/tag/v${latest}`,
          downloadPercent: 0,
          error: null,
          lastCheckedAt: new Date().toISOString(),
        });
      });

      autoUpdater.on('update-not-available', () => {
        publishState({
          status: 'idle',
          latestVersion: null,
          downloadPercent: 0,
          error: null,
          lastCheckedAt: new Date().toISOString(),
        });
      });

      autoUpdater.on('download-progress', (prog) => {
        const pct = Math.max(0, Math.min(100, Math.round(Number(prog?.percent) || 0)));
        if (pct !== state.downloadPercent || state.status !== 'downloading') {
          publishState({ status: 'downloading', downloadPercent: pct, error: null });
        }
      });

      autoUpdater.on('update-downloaded', (info) => {
        const latest = normalizeVersion(info?.version) || state.latestVersion;
        publishState({
          status: 'downloaded',
          latestVersion: latest,
          downloadPercent: 100,
          downloadedPath: info?.downloadedFile || null,
          error: null,
        });
        promptInstallDownloaded(latest);
      });

      autoUpdater.on('error', (err) => {
        console.warn('[updater] electron-updater error:', err?.message || err);
        publishState({
          status: state.status === 'downloading' && state.latestVersion ? 'available' : 'error',
          error: err?.message || String(err),
        });
      });
    } catch (err) {
      console.warn('[updater] electron-updater unavailable, using GitHub direct updater:', err.message);
      autoUpdater = null;
      state.mode = 'direct';
      state.canAutoInstall = false;
    }
    return autoUpdater;
  }

  async function fetchGitHubLatest() {
    const ctrl = new AbortController();
    const timeout = setTimeout(() => ctrl.abort(), 15000);
    try {
      const res = await fetch(apiUrl, {
        signal: ctrl.signal,
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': `VidSlides-Desktop/${currentVersion}`,
        },
      });
      if (!res.ok) {
        throw new Error(`GitHub Releases check returned HTTP ${res.status}`);
      }
      const data = await res.json();
      const latest = normalizeVersion(data?.tag_name || data?.name);
      const asset = selectReleaseAsset(data?.assets, {
        platform: process.platform,
        arch: process.arch,
        isPortable: strategy.isPortable,
      });
      return {
        latestVersion: latest,
        releaseUrl: data?.html_url || RELEASES_PAGE_URL,
        releaseNotes: summarizeReleaseNotes(data?.body),
        asset,
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  async function promptAvailableUpdate({ interactive = false } = {}) {
    if (!state.latestVersion) return;
    if (!interactive) {
      const prefs = loadPrefs();
      if (prefs.skippedVersion === state.latestVersion || promptedVersion === state.latestVersion) {
        return;
      }
    }
    promptedVersion = state.latestVersion;

    const actionWord = state.canAutoInstall ? 'Download & Install' : 'Download Installer';
    showBalloon(
      `VidSlides v${state.latestVersion} Available`,
      `You are running v${currentVersion}. Open tray menu to download now.`
    );

    if (headless) return;

    const detailParts = [`Installed: v${currentVersion}  ->  Latest: v${state.latestVersion}`];
    if (state.releaseNotes) detailParts.push('', state.releaseNotes);
    if (!state.canAutoInstall) {
      detailParts.push('', 'The installer will download straight into your Downloads folder.');
    }

    const { response } = await dialog.showMessageBox(getParentWindow(), {
      type: 'info',
      title: 'VidSlides Update Available',
      message: `VidSlides v${state.latestVersion} is ready to download`,
      detail: detailParts.join('\n'),
      buttons: [actionWord, 'Remind Me Later', 'Skip This Version'],
      defaultId: 0,
      cancelId: 1,
    });

    if (response === 0) {
      await downloadAndApplyUpdate();
    } else if (response === 2) {
      savePrefs({ skippedVersion: state.latestVersion });
    }
  }

  async function promptInstallDownloaded(latest) {
    const versionLabel = latest || state.latestVersion || 'latest';
    showBalloon(
      `VidSlides v${versionLabel} Ready`,
      state.canAutoInstall
        ? 'Update downloaded. Click Restart & Install in your tray menu.'
        : `Saved to ${path.basename(state.downloadedPath || 'Downloads')}.`
    );

    if (headless) return;

    if (state.canAutoInstall && autoUpdater) {
      const stats = getEngineStats() || { active: 0, queued: 0 };
      const busy = (stats.active || 0) + (stats.queued || 0) > 0;
      const { response } = await dialog.showMessageBox(getParentWindow(), {
        type: 'info',
        title: 'Update Ready to Install',
        message: `VidSlides v${versionLabel} has finished downloading`,
        detail: busy
          ? 'A video download or slide extraction is currently running. Wait for it to finish, or restart immediately (active jobs will stop).'
          : 'Restart VidSlides now to install the update automatically.',
        buttons: ['Restart & Install Now', 'Install When I Quit'],
        defaultId: busy ? 1 : 0,
        cancelId: 1,
      });
      if (response === 0) {
        autoUpdater.quitAndInstall(false, true);
      }
      return;
    }

    if (state.downloadedPath && fs.existsSync(state.downloadedPath)) {
      const { response } = await dialog.showMessageBox(getParentWindow(), {
        type: 'info',
        title: 'Installer Downloaded',
        message: `VidSlides v${versionLabel} downloaded`,
        detail: `Saved to:\n${state.downloadedPath}`,
        buttons: ['Open Installer', 'Show in Folder', 'Close'],
        defaultId: 0,
        cancelId: 2,
      });
      if (response === 0) {
        await shell.openPath(state.downloadedPath);
      } else if (response === 1) {
        shell.showItemInFolder(state.downloadedPath);
      }
    }
  }

  async function downloadDirectAsset(asset, latestVersion) {
    if (!asset?.browser_download_url) {
      shell.openExternal(state.releaseUrl || RELEASES_PAGE_URL);
      return;
    }
    if (activeDownloadController) return;

    const downloadsDir = app.getPath('downloads');
    const safeName = path.basename(asset.name || `VidSlides-${latestVersion}`);
    const dest = path.join(downloadsDir, safeName);
    const part = `${dest}.part`;

    activeDownloadController = new AbortController();
    publishState({ status: 'downloading', downloadPercent: 0, error: null });

    try {
      const res = await fetch(asset.browser_download_url, {
        signal: activeDownloadController.signal,
        redirect: 'follow',
        headers: { 'User-Agent': `VidSlides-Desktop/${currentVersion}` },
      });
      if (!res.ok || !res.body) {
        throw new Error(`Download failed: HTTP ${res.status}`);
      }

      const total = Number(res.headers.get('content-length')) || Number(asset.size) || 0;
      let received = 0;
      let lastPct = -1;

      const nodeReadable = Readable.fromWeb(res.body);
      nodeReadable.on('data', (chunk) => {
        received += chunk.length;
        if (total > 0) {
          const pct = Math.max(0, Math.min(99, Math.round((received / total) * 100)));
          if (pct !== lastPct) {
            lastPct = pct;
            publishState({ status: 'downloading', downloadPercent: pct, error: null });
          }
        }
      });

      fs.mkdirSync(downloadsDir, { recursive: true });
      await pipeline(nodeReadable, fs.createWriteStream(part));
      if (fs.existsSync(dest)) fs.unlinkSync(dest);
      fs.renameSync(part, dest);

      publishState({
        status: 'downloaded',
        downloadPercent: 100,
        downloadedPath: dest,
        error: null,
      });
      await promptInstallDownloaded(latestVersion);
    } catch (err) {
      try {
        if (fs.existsSync(part)) fs.unlinkSync(part);
      } catch {
        // ignore cleanup error
      }
      console.error('[updater] Direct download failed:', err?.message || err);
      publishState({
        status: 'available',
        downloadPercent: 0,
        error: err?.message || String(err),
      });
      if (!headless) {
        const { response } = await dialog.showMessageBox(getParentWindow(), {
          type: 'error',
          title: 'Update Download Failed',
          message: `Could not download VidSlides v${latestVersion}`,
          detail: err?.message || String(err),
          buttons: ['Open Release Page in Browser', 'Close'],
          defaultId: 0,
          cancelId: 1,
        });
        if (response === 0) shell.openExternal(state.releaseUrl || RELEASES_PAGE_URL);
      }
    } finally {
      activeDownloadController = null;
    }
  }

  async function downloadAndApplyUpdate() {
    if (state.status === 'downloading') return;
    if (state.status === 'downloaded') {
      await promptInstallDownloaded(state.latestVersion);
      return;
    }

    if (state.canAutoInstall && autoUpdater) {
      try {
        publishState({ status: 'downloading', downloadPercent: 0, error: null });
        await autoUpdater.downloadUpdate();
        return;
      } catch (err) {
        console.warn('[updater] Auto-download failed, trying direct asset fallback:', err?.message || err);
      }
    }

    let asset = state.directAsset;
    let latest = state.latestVersion;
    if (!asset) {
      try {
        const info = await fetchGitHubLatest();
        asset = info.asset;
        latest = info.latestVersion || latest;
        publishState({
          directAsset: asset,
          latestVersion: latest,
          releaseUrl: info.releaseUrl,
          releaseNotes: info.releaseNotes,
        });
      } catch (err) {
        publishState({ status: 'error', error: err?.message || String(err) });
      }
    }

    await downloadDirectAsset(asset, latest);
  }

  async function checkForUpdates({ interactive = false } = {}) {
    if (state.status === 'checking' || state.status === 'downloading') return { ...state };
    if (state.status === 'downloaded') {
      if (interactive) await promptInstallDownloaded(state.latestVersion);
      return { ...state };
    }

    publishState({ status: 'checking', error: null });

    let foundLatest = null;
    let checkErr = null;

    if (strategy.mode === 'electron-updater') {
      const updater = initElectronUpdater();
      if (updater) {
        try {
          const result = await updater.checkForUpdates();
          const ver = normalizeVersion(result?.updateInfo?.version);
          if (ver && compareSemver(currentVersion, ver) < 0) {
            foundLatest = ver;
          }
        } catch (err) {
          checkErr = err;
          console.warn('[updater] electron-updater check failed, falling back to GitHub API:', err?.message || err);
        }
      }
    }

    // Fallback or direct mode via GitHub Releases REST API
    if (!foundLatest && (strategy.mode !== 'electron-updater' || checkErr)) {
      try {
        const info = await fetchGitHubLatest();
        if (info.latestVersion && compareSemver(currentVersion, info.latestVersion) < 0) {
          foundLatest = info.latestVersion;
          publishState({
            mode: 'direct',
            canAutoInstall: false,
            status: 'available',
            latestVersion: info.latestVersion,
            releaseUrl: info.releaseUrl,
            releaseNotes: info.releaseNotes,
            directAsset: info.asset,
            error: null,
            lastCheckedAt: new Date().toISOString(),
          });
        } else {
          publishState({
            status: 'idle',
            latestVersion: null,
            directAsset: null,
            error: null,
            lastCheckedAt: new Date().toISOString(),
          });
        }
        checkErr = null;
      } catch (err) {
        checkErr = err;
      }
    }

    if (checkErr) {
      publishState({
        status: 'error',
        error: checkErr?.message || String(checkErr),
        lastCheckedAt: new Date().toISOString(),
      });
      if (interactive && !headless) {
        await dialog.showMessageBox(getParentWindow(), {
          type: 'warning',
          title: 'Update Check Failed',
          message: 'Could not check for VidSlides updates',
          detail: `${checkErr?.message || checkErr}\n\nYou can still check releases manually on GitHub.`,
          buttons: ['OK'],
        });
      }
      return { ...state };
    }

    if (foundLatest) {
      await promptAvailableUpdate({ interactive });
    } else if (interactive && !headless) {
      await dialog.showMessageBox(getParentWindow(), {
        type: 'info',
        title: 'VidSlides is Up to Date',
        message: `You have the latest version (v${currentVersion}).`,
        buttons: ['OK'],
      });
    }

    return { ...state };
  }

  async function handlePrimaryAction() {
    if (state.status === 'downloaded' || state.status === 'available') {
      await downloadAndApplyUpdate();
      return;
    }
    if (state.status === 'downloading') return;
    await checkForUpdates({ interactive: true });
  }

  function startAutoChecks() {
    publishState({});
    if (headless) return;
    if (startupTimer) clearTimeout(startupTimer);
    if (intervalTimer) clearInterval(intervalTimer);

    startupTimer = setTimeout(() => {
      checkForUpdates({ interactive: false }).catch(() => {});
    }, CHECK_DELAY_MS);
    startupTimer.unref?.();

    intervalTimer = setInterval(() => {
      checkForUpdates({ interactive: false }).catch(() => {});
    }, CHECK_INTERVAL_MS);
    intervalTimer.unref?.();
  }

  function dispose() {
    if (startupTimer) clearTimeout(startupTimer);
    if (intervalTimer) clearInterval(intervalTimer);
    startupTimer = null;
    intervalTimer = null;
    try {
      activeDownloadController?.abort();
    } catch {
      // ignore
    }
  }

  return {
    getState: () => ({ ...state }),
    startAutoChecks,
    checkForUpdates,
    downloadAndApplyUpdate,
    handlePrimaryAction,
    dispose,
  };
}

module.exports = {
  RELEASES_API_URL,
  RELEASES_PAGE_URL,
  normalizeVersion,
  compareSemver,
  selectReleaseAsset,
  detectUpdateStrategy,
  summarizeReleaseNotes,
  createUpdater,
};
