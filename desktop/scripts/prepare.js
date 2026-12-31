/**
 * Assemble desktop/app from the repo: built web UI, server sources and a standalone yt-dlp.
 *   node scripts/prepare.js [--skip-client] [--refresh-ytdlp]
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const DESKTOP = path.join(__dirname, '..');
const ROOT = path.join(DESKTOP, '..');
const APP = path.join(DESKTOP, 'app');
const args = new Set(process.argv.slice(2));

// Standalone builds need no Python and can self-update (`yt-dlp -U`) in the user-data folder.
const YTDLP_ASSETS = {
  'win32-x64': 'yt-dlp.exe',
  'win32-ia32': 'yt-dlp_x86.exe',
  'win32-arm64': 'yt-dlp_arm64.exe',
  'darwin-x64': 'yt-dlp_macos',
  'darwin-arm64': 'yt-dlp_macos',
  'linux-x64': 'yt-dlp_linux',
  'linux-arm64': 'yt-dlp_linux_aarch64',
};

function step(msg) {
  console.log(`[prepare] ${msg}`);
}

function checkDependencySync() {
  const server = require(path.join(ROOT, 'server', 'package.json'));
  const desktop = require(path.join(DESKTOP, 'package.json'));
  const drift = Object.entries(server.dependencies || {})
    .filter(([name, range]) => desktop.dependencies?.[name] !== range)
    .map(([name, range]) => `${name}@${range}`);
  if (drift.length) {
    throw new Error(
      `desktop/package.json dependencies must match server/package.json. Update: ${drift.join(', ')}`
    );
  }
}

function buildClient() {
  if (args.has('--skip-client') && fs.existsSync(path.join(ROOT, 'client', 'dist', 'index.html'))) {
    step('Skipping client build (--skip-client)');
    return;
  }
  step('Building web UI...');
  // Same-origin API: the desktop window loads the UI from the embedded server
  execSync('npm run build', {
    cwd: path.join(ROOT, 'client'),
    stdio: 'inherit',
    env: { ...process.env, VITE_API_URL: '' },
  });
}

function copyServer() {
  step('Copying server sources...');
  const src = path.join(ROOT, 'server');
  const dest = path.join(APP, 'server');
  const skip = new Set(['node_modules', 'tmp', '.env', 'Dockerfile', '.dockerignore', 'README.md']);
  fs.cpSync(src, dest, {
    recursive: true,
    filter: (p) => {
      const rel = path.relative(src, p);
      if (!rel) return true;
      return !skip.has(rel.split(path.sep)[0]);
    },
  });
  fs.cpSync(path.join(ROOT, 'client', 'dist'), path.join(APP, 'client', 'dist'), { recursive: true });
}

async function downloadYtdlp() {
  const key = `${process.platform}-${process.arch}`;
  const asset = YTDLP_ASSETS[key];
  if (!asset) throw new Error(`No standalone yt-dlp build for ${key}`);
  const binDir = path.join(DESKTOP, '.cache');
  const cached = path.join(binDir, asset);
  const fresh = fs.existsSync(cached) && Date.now() - fs.statSync(cached).mtimeMs < 24 * 3600 * 1000;
  if (!fresh || args.has('--refresh-ytdlp')) {
    step(`Downloading ${asset}...`);
    try {
      const res = await fetch(`https://github.com/yt-dlp/yt-dlp/releases/latest/download/${asset}`);
      if (!res.ok) throw new Error(`yt-dlp download failed: HTTP ${res.status}`);
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(cached, Buffer.from(await res.arrayBuffer()));
    } catch (err) {
      if (!args.has('--refresh-ytdlp') && fs.existsSync(cached)) {
        step(`Download skipped (${err.message}); using existing cached ${asset}`);
      } else {
        throw err;
      }
    }
  } else {
    step(`Using cached ${asset}`);
  }
  const target = path.join(APP, 'bin', process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(cached, target);
  if (process.platform !== 'win32') fs.chmodSync(target, 0o755);
}

async function renderIcon() {
  const png = path.join(DESKTOP, 'build', 'icon.png');
  if (fs.existsSync(png)) return;
  step('Rendering app icon...');
  let sharp;
  try {
    sharp = require('sharp');
  } catch {
    sharp = require(path.join(ROOT, 'server', 'node_modules', 'sharp'));
  }
  await sharp(path.join(DESKTOP, 'build', 'icon.svg'), { density: 300 }).resize(1024, 1024).png().toFile(png);
}

(async () => {
  checkDependencySync();
  buildClient();
  fs.rmSync(APP, { recursive: true, force: true });
  copyServer();
  await downloadYtdlp();
  await renderIcon();
  step(`Ready: ${APP}`);
})().catch((err) => {
  console.error(`[prepare] ${err.message}`);
  process.exit(1);
});
