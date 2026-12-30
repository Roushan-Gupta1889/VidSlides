# ▶ YouTube Downloader

A small, focused web app that lets you paste any YouTube URL, choose a quality
(up to 4K when available), and download a high-quality MP4. Built with Node.js,
Express, [yt-dlp](https://github.com/yt-dlp/yt-dlp), and a bundled `ffmpeg-static`
binary so there is nothing else to install besides `yt-dlp` itself.

```
downloader/
├── server/
│   ├── server.js               Express entrypoint (port 3002)
│   ├── routes/download.js      /api/info, /api/download/start, /api/download/:id/status, /file
│   ├── services/ytdlpService.js  yt-dlp wrapper + ffmpeg merge
│   ├── downloads/              finished MP4s land here
│   └── package.json
├── public/                     static frontend (index.html, styles.css, app.js)
└── package.json
```

## Prerequisites

| Tool | Why | Install |
|------|-----|---------|
| **Node.js 18+** | runtime | https://nodejs.org |
| **yt-dlp** | downloads the actual video streams | `pip install yt-dlp` (or `winget install yt-dlp`) |
| **ffmpeg** | merges video + audio into the final MP4 | bundled via `ffmpeg-static` (installed by `npm install`) |

## Setup

```bash
cd downloader
npm run install:all      # installs root + server deps, including ffmpeg-static
npm start                # serves the UI at http://localhost:3002
```

That's it. Open `http://localhost:3002`, paste a YouTube link, pick a quality,
and the file streams straight to your `Downloads` folder.

The VidSlides frontend (in `../client`) already links to the downloader:

- **Landing page navbar** — `⬇ Download` button (next to *Dashboard*)
- **Workspace sidebar** — `⬇ Download Video` item (above the version footer)

Both open `http://localhost:3002` in a new tab. The downloader's Express server
already enables CORS for all origins, so it can also be embedded into other apps
or used directly from any HTTP client.

## API

| Method | Path | Purpose |
|--------|------|---------|
| `POST` | `/api/info` | Fetch metadata + available qualities (no download). |
| `POST` | `/api/download/start` | Kick off a download job. Returns `{ jobId }`. |
| `GET`  | `/api/download/:jobId/status` | Server-Sent Events stream of progress. |
| `GET`  | `/api/download/:jobId/file` | Streams the finished MP4 to the browser. |
| `GET`  | `/api/browsers` | Lists browsers the server can pull cookies from. |
| `GET`  | `/api/health` | Liveness check. |

### Authentication

YouTube increasingly blocks anonymous downloads with the error
*"Sign in to confirm you're not a bot"*. The downloader exposes two ways to
authenticate, both configurable from the UI:

1. **Browser cookies** — pick `chrome`, `firefox`, `edge`, etc. from the
   dropdown. The server hands the browser profile to yt-dlp via
   `--cookies-from-browser`. **Close the browser first** so it releases its
   cookie database lock (especially on Windows).
2. **cookies.txt upload** — install the *Get cookies.txt LOCALLY* extension,
   export while signed into YouTube, then drop the file onto the upload field.
   The server passes it to yt-dlp via `--cookies`.

Either signal is sent on every `/api/info` and `/api/download/start` request,
either as JSON (`auth: { browser }`) or multipart (`auth: {}` + `cookiesFile`
file field). Files uploaded with `/download/start` are auto-deleted when the
job ends; files uploaded with `/info` are one-shot and deleted immediately.

## How "high quality" is chosen

The frontend surfaces every available MP4 height the video exposes — from
360p progressive up to 1080p / 1440p / 2160p when the uploader provided them.
For heights that YouTube only serves as separate video-only + audio-only
streams, the server downloads both and merges them with FFmpeg into a single
MP4. Progressive heights are preferred because they download as one file
with no merge step.

The "Best" badge marks the highest available tier.

## Notes

- This tool is for personal, fair-use downloading of content you have the
  rights to. Respect copyright and YouTube's terms of service.
- The `downloads/` directory is the server-side staging area. The frontend
  streams the file directly to the browser via `Content-Disposition:
  attachment`, so nothing is left behind after the download completes
  (unless you delete the route's cleanup).
