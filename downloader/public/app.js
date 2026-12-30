/* =========================================================
 *  YouTube Downloader — frontend
 *  Step 1: paste URL, fetch metadata + qualities
 *  Step 2: pick a quality tier
 *  Step 3: subscribe to SSE progress, trigger browser download
 *
 *  Auth support: optional cookies.txt upload OR a browser
 *  name to extract cookies from. Auth travels with every API
 *  call (multipart when a file is attached, JSON otherwise).
 * =======================================================*/

const $ = (sel) => document.querySelector(sel);

const state = {
  metadata: null,
  selectedHeight: null,
  jobId: null,
  eventSource: null,
  fileUrl: null,
  // Auth
  browser: '',
  cookiesFile: null,
};

// ─── helpers ─────────────────────────────────────────────

function show(node) { node.classList.remove('hidden'); }
function hide(node) { node.classList.add('hidden'); }

function setError(node, msg) {
  if (!msg) { node.hidden = true; node.textContent = ''; return; }
  node.hidden = false;
  node.textContent = msg;
}

function setFetchLoading(loading) {
  $('#fetchBtn').disabled = loading;
  $('#fetchBtn .btn-label').textContent = loading ? 'Fetching' : 'Fetch';
  $('#fetchBtn .spinner').hidden = !loading;
}

function formatBytes(bytes) {
  if (!bytes) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0; let n = bytes;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function formatDuration(seconds) {
  if (!seconds) return '—';
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

/**
 * Build the auth descriptor we serialise into the JSON `auth` field.
 */
function buildAuthPayload() {
  const auth = {};
  if (state.browser) auth.browser = state.browser;
  if (state.cookiesFile) auth.cookiesFile = '__attached__'; // sentinel; the file travels as multipart
  return (auth.browser || auth.cookiesFile) ? auth : null;
}

/**
 * Wrap a JSON body so the request becomes multipart/form-data whenever a
 * cookies file is attached. Otherwise plain JSON.
 */
function buildRequest(body) {
  if (!state.cookiesFile) {
    return {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    };
  }
  const fd = new FormData();
  for (const [k, v] of Object.entries(body)) {
    if (v !== undefined && v !== null) fd.append(k, String(v));
  }
  fd.append('cookiesFile', state.cookiesFile);
  return { body: fd }; // browser sets the multipart Content-Type with boundary
}

// ─── STEP 1: fetch metadata ──────────────────────────────

$('#urlForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const url = $('#urlInput').value.trim();
  setError($('#urlError'), null);
  if (!url) return;

  setFetchLoading(true);
  try {
    const auth = buildAuthPayload();
    const body = { url, auth: auth ? JSON.stringify(auth) : undefined };
    const init = buildRequest(body);
    const res = await fetch('/api/info', { method: 'POST', ...init });
    const json = await res.json();
    if (!res.ok || !json.success) {
      throw new Error(json.error?.message || 'Failed to fetch video info.');
    }
    state.metadata = json.data;
    renderMetadata();
    show($('#step-pick'));
    $('#step-pick').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    setError($('#urlError'), err.message);
  } finally {
    setFetchLoading(false);
  }
});

// ─── STEP 2: render quality picker ───────────────────────

function renderMetadata() {
  const m = state.metadata;
  $('#thumb').src = m.thumbnail || '';
  $('#thumb').alt = m.title || 'thumbnail';
  $('#title').textContent = m.title || 'Untitled';
  $('#channel').textContent = m.uploader || 'Unknown channel';
  $('#duration').textContent = m.durationFormatted || formatDuration(m.duration);

  const grid = $('#qualityGrid');
  grid.innerHTML = '';

  if (!m.qualities || m.qualities.length === 0) {
    setError($('#qualityError'), 'No downloadable MP4 formats were found for this video.');
    return;
  }
  setError($('#qualityError'), null);

  const sorted = [...m.qualities].sort((a, b) => (b.height || 0) - (a.height || 0));
  const bestHeight = sorted[0]?.height || null;

  sorted.forEach((q) => {
    const card = document.createElement('div');
    card.className = 'quality-card';
    card.dataset.height = q.height;

    const isBest = q.height === bestHeight;
    const badge = isBest
      ? '<span class="badge">Best</span>'
      : '<span class="badge dim">HD</span>';

    const sub = q.kind === 'progressive'
      ? `${q.fps ? `${q.fps}fps · ` : ''}MP4`
      : `${q.fps ? `${q.fps}fps · ` : ''}HD`;

    card.innerHTML = `
      ${badge}
      <div class="q-height">${q.height || '?'}p</div>
      <div class="q-sub">${sub}</div>
      <div class="q-size">${formatBytes(q.filesize)}</div>
    `;
    card.addEventListener('click', () => selectQuality(card, q));
    grid.appendChild(card);
  });

  const firstCard = grid.querySelector('.quality-card');
  if (firstCard) firstCard.click();
}

function selectQuality(cardEl, q) {
  document.querySelectorAll('.quality-card').forEach((c) => c.classList.remove('selected'));
  cardEl.classList.add('selected');
  state.selectedHeight = q.height;
  $('#downloadBtn').disabled = false;
  $('#downloadBtn').textContent = `Download ${q.height}p`;
}

$('#backBtn').addEventListener('click', () => {
  hide($('#step-pick'));
  hide($('#step-progress'));
  $('#urlInput').value = '';
  $('#urlInput').focus();
  if (state.eventSource) { state.eventSource.close(); state.eventSource = null; }
});

// ─── STEP 3: start download + progress via SSE ───────────

$('#downloadBtn').addEventListener('click', startDownload);
$('#newBtn').addEventListener('click', () => {
  hide($('#step-progress'));
  hide($('#step-pick'));
  $('#urlInput').value = '';
  $('#urlInput').focus();
  if (state.eventSource) { state.eventSource.close(); state.eventSource = null; }
  if (state.fileUrl) { URL.revokeObjectURL(state.fileUrl); state.fileUrl = null; }
});

async function startDownload() {
  const m = state.metadata;
  if (!m || !state.selectedHeight) return;

  setError($('#progressError'), null);
  resetProgressUI();
  show($('#step-progress'));
  $('#step-progress').scrollIntoView({ behavior: 'smooth', block: 'start' });

  try {
    const auth = buildAuthPayload();
    const body = {
      url: m.webpage_url || $('#urlInput').value.trim(),
      quality: state.selectedHeight,
      title: m.title,
      auth: auth ? JSON.stringify(auth) : undefined,
    };
    const init = buildRequest(body);
    const res = await fetch('/api/download/start', { method: 'POST', ...init });
    const json = await res.json();
    if (!res.ok || !json.success) {
      throw new Error(json.error?.message || 'Failed to start download.');
    }
    state.jobId = json.data.jobId;
    subscribeProgress(state.jobId);
  } catch (err) {
    setError($('#progressError'), err.message);
  }
}

function subscribeProgress(jobId) {
  if (state.eventSource) state.eventSource.close();
  const es = new EventSource(`/api/download/${jobId}/status`);
  state.eventSource = es;

  es.addEventListener('status', (ev) => {
    let job;
    try { job = JSON.parse(ev.data); } catch { return; }
    handleJobUpdate(job);
  });
}

function handleJobUpdate(job) {
  if (job.status === 'finished') {
    const t = job.timings?.totalMs;
    const timingText = t != null ? ` in ${(t / 1000).toFixed(t >= 10000 ? 1 : 2)}s` : '';
    setProgress(100, 'finished', `Finished${timingText}! Click below to save.`, {
      size: job.progress?.size || (job.file?.sizeBytes ? formatBytes(job.file.sizeBytes) : null),
    });
    show($('#doneActions'));
    const link = $('#fileLink');
    link.href = `/api/download/${job.id}/file`;
    link.download = job.file?.filename || `${job.titleHint || 'video'}.mp4`;
  } else if (job.status === 'error') {
    setError($('#progressError'), job.error || 'Download failed.');
    setProgress(0, 'error', 'Failed');
  } else {
    const { percent = 0, phase = 'downloading', size, speed, eta } = job.progress || {};
    setProgress(percent, phase, phaseLabel(phase, percent), { size, speed, eta });
  }
}

function phaseLabel(phase, percent) {
  switch (phase) {
    case 'merging':   return 'Merging video & audio (may take ~1–2 min for large HD files)…';
    case 'finished':  return 'Done';
    case 'error':     return 'Failed';
    case 'queued':    return 'Queued…';
    default:          return `Downloading stream… ${percent.toFixed(0)}%`;
  }
}

function setProgress(percent, phase, label, sub = {}) {
  $('#progressBar').style.width = `${Math.max(0, Math.min(100, percent))}%`;
  $('#progressPct').textContent = `${Math.round(percent)}%`;
  $('#progressPhase').textContent = label;
  $('#progressSize').textContent = sub.size ? `Size: ${sub.size}` : 'Size: —';
  $('#progressSpeed').textContent = sub.speed ? `Speed: ${sub.speed}` : 'Speed: —';
  $('#progressEta').textContent = sub.eta ? `ETA: ${sub.eta}` : 'ETA: —';
}

function resetProgressUI() {
  setProgress(0, 'queued', 'Queued…');
  hide($('#doneActions'));
  setError($('#progressError'), null);
}

// ─── Auth UI ─────────────────────────────────────────────

(async function initAuthUI() {
  try {
    const res = await fetch('/api/browsers');
    const json = await res.json();
    if (!json.success) return;
    const select = $('#browserSelect');
    for (const b of json.data) {
      const opt = document.createElement('option');
      opt.value = b;
      opt.textContent = b.charAt(0).toUpperCase() + b.slice(1);
      select.appendChild(opt);
    }
  } catch {
    /* non-fatal */
  }
})();

$('#browserSelect').addEventListener('change', (e) => {
  state.browser = e.target.value;
  updateAuthStatus();
});

const cookiesDrop = $('#cookiesDrop');
const cookiesFileInput = $('#cookiesFile');
const cookiesFileName = $('#cookiesFileName');

cookiesDrop.addEventListener('click', () => cookiesFileInput.click());
cookiesFileInput.addEventListener('change', () => {
  const file = cookiesFileInput.files?.[0];
  state.cookiesFile = file || null;
  if (file) {
    cookiesFileName.textContent = `✓ ${file.name} (${formatBytes(file.size)})`;
    cookiesDrop.classList.add('has-file');
  } else {
    cookiesFileName.textContent = 'Click to choose a cookies.txt file';
    cookiesDrop.classList.remove('has-file');
  }
  updateAuthStatus();
});

['dragenter', 'dragover'].forEach((ev) =>
  cookiesDrop.addEventListener(ev, (e) => {
    e.preventDefault();
    cookiesDrop.style.borderColor = 'var(--accent)';
  })
);
['dragleave', 'drop'].forEach((ev) =>
  cookiesDrop.addEventListener(ev, (e) => {
    e.preventDefault();
    cookiesDrop.style.borderColor = '';
  })
);
cookiesDrop.addEventListener('drop', (e) => {
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;
  state.cookiesFile = file;
  cookiesFileName.textContent = `✓ ${file.name} (${formatBytes(file.size)})`;
  cookiesDrop.classList.add('has-file');
  updateAuthStatus();
});

function updateAuthStatus() {
  const node = $('#authStatus');
  const parts = [];
  if (state.browser) parts.push(`browser: ${state.browser}`);
  if (state.cookiesFile) parts.push(`cookies.txt: ${state.cookiesFile.name}`);
  if (parts.length === 0) { node.hidden = true; return; }
  node.hidden = false;
  node.textContent = `Auth active — ${parts.join(' + ')}`;
}
