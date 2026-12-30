# 🎬 VidSlides

> **Turn any YouTube video into presentation slides instantly.**

VidSlides is a modern web application that automatically processes YouTube videos of any length and extracts keyframes to generate comprehensive, high-quality presentation slides in PDF or PowerPoint (PPTX) formats. 

Built with performance and user experience in mind, VidSlides utilizes a dynamic, multi-tier processing engine to ensure rapid results, whether you are converting a 2-minute tutorial or a 10-hour bootcamp.

---

## ✨ Core Features

- **Single-pass keyframe engine:** ffmpeg reads only keyframes (`-discard nokey`), so a 2-hour 720p lecture is scanned in ~2–6 s after download. Clips under 8 minutes (and *Dense* mode) are scanned frame-by-frame at 1–2 fps for maximum accuracy.
- **Complete slides, not half-built ones:** each slide is the *last* frame of a visually stable segment, so bullet builds and whiteboard handwriting are captured fully. Additive changes upgrade the previous slide in place; blank frames and cross-fade transition frames are dropped; A→B→A cuts are de-duplicated.
- **Live streaming:** slides appear in the studio while the scan runs (Server-Sent Events with a polling fallback).
- **Any length, no slide cap:** time ranges, presets (slides / whiteboard / strict), density, fixed-interval mode, webcam-corner masking, press **C** to capture any frame.
- **Built-in MP4 downloader** (any available quality, merged with audio).
- **Instant cache:** re-opening or re-sampling a processed video reuses the downloaded stream.
- **Export:** high-resolution PDF or 16:9 PPTX.

Measured on a home connection (2 h 03 m lecture, 720p): download 12.8 s + extraction 5.6 s = **18.4 s total**; re-sampling a 5-minute range from cache: **~2 s**.

---

## 🛠 Tech Stack

### Frontend (Client)
- **Framework:** React 19 + Vite
- **State Management:** Zustand
- **Routing:** React Router DOM v7
- **Animations & UI:** Framer Motion, Lenis (Smooth Scrolling), Three.js / React Three Fiber
- **Data Fetching:** Axios

### Backend (Server)
- **Environment:** Node.js + Express
- **Video Processing:** FFmpeg (`fluent-ffmpeg`, `ffmpeg-static`), `yt-dlp-exec`
- **Image Processing:** Sharp
- **Document Generation:** `pdfkit` (PDFs), `pptxgenjs` (PowerPoint)

---

## 🚀 Getting Started

### Prerequisites
- Node.js (v18+)
- FFmpeg (Installed automatically via `ffmpeg-static`, but system-level FFmpeg is recommended for advanced usage).

### Installation

1. **Clone the repository:**
   ```bash
   git clone https://github.com/yourusername/vidslides.git
   cd vidslides
   ```

2. **Install all dependencies:**
   ```bash
   npm run install:all
   ```
   *(This will install dependencies for the root, client, and server).*

3. **Run the development servers:**
   ```bash
   npm run dev
   ```
   *(This uses `concurrently` to boot up both the Vite frontend on :5173 and the Express backend on :3001).*

4. **Or run it as a single local app** (built UI + API on one port, fastest for daily use):
   ```bash
   npm run app      # then open http://localhost:3001
   ```

Keep `yt-dlp` current (`yt-dlp -U` or `pip install -U yt-dlp`) — YouTube breaks old versions regularly.

### Desktop app (Windows / macOS / Linux)

The `desktop/` Electron app runs the full engine on the user's computer — no Node, Python or
ffmpeg install needed. It bundles ffmpeg and a standalone yt-dlp (refreshed with `yt-dlp -U` on
every launch), uses Electron's built-in Node to solve YouTube's JS challenges, stores data in the
OS user-data folder, and listens only on `127.0.0.1:3001`.

```bash
cd desktop && npm install
npm start            # run from source
npm run dist         # build installers into desktop/dist (Windows: Setup .exe + portable .exe)
```

Pushing a tag like `v1.0.0` builds Windows, macOS and Linux installers on GitHub Actions and attaches
them to the release (`.github/workflows/desktop-release.yml`). Builds are unsigned: Windows shows a
SmartScreen prompt (More info → Run anyway); on macOS right-click → Open the first time.

To let the hosted website drive a user's desktop engine ("Use local" in the top bar), add the site's
origin to `vidslides.allowedOrigins` in `desktop/package.json` before building.

---

## ☁ Deploying for $0

YouTube bot-checks requests from datacenter IPs (every free cloud host), while home connections
work. The free setup that stays fast therefore has two engines:

- **Cloud engine** — one Oracle Cloud *Always Free* VM (2 ARM OCPUs, 12 GB RAM, 200 GB disk,
  10 TB/month egress) running the app container plus Caddy for automatic HTTPS. Serves the website
  and casual users. Needs a throwaway account's cookies (`YTDLP_COOKIES_B64`) to pass YouTube's bot check.
- **Local engine** — the desktop app (or `npm run app`). The website's **Use local** switch sends
  work to it: home IP, own CPU, no queue, no limits.

### Oracle VM in ~15 minutes

1. Create an Oracle Cloud account (card needed for verification, never charged on Always Free).
   Launch an instance: **Ubuntu 24.04**, shape **VM.Standard.A1.Flex** with 2 OCPU / 12 GB
   (if "out of capacity", retry later or pick another availability domain).
2. In the instance's VCN → Security List, add ingress rules for TCP **80** and **443** from `0.0.0.0/0`.
3. Get a free hostname at [duckdns.org](https://www.duckdns.org) and point it at the VM's public IP
   (or use your own domain's A record).
4. SSH in and run the setup script twice — the first run creates `deploy/.env` for you to edit:
   ```bash
   curl -fsSL https://raw.githubusercontent.com/Roushan-Gupta1889/VidSlides/main/deploy/setup-oracle.sh | bash
   nano ~/vidslides/deploy/.env     # DOMAIN=..., YTDLP_COOKIES_B64=...
   bash ~/vidslides/deploy/setup-oracle.sh
   ```
5. Open `https://<your-domain>`. The script also installs a nightly job that pulls `main` and redeploys;
   the container refreshes yt-dlp daily on its own.

**YouTube cookies:** in a private browser window sign in to a *throwaway* Google account, open
youtube.com, export cookies with a "cookies.txt" extension, close the window, then
`base64 -w0 cookies.txt` and paste into `YTDLP_COOKIES_B64`. yt-dlp keeps the jar refreshed on the
data volume. Never use your personal account.

**Then** add `https://<your-domain>` to `vidslides.allowedOrigins` in `desktop/package.json` and tag a
desktop release, so the website can drive users' desktop engines.

Oracle may reclaim Always Free VMs that stay below 20% CPU, network and memory for 7 days; real
traffic keeps it alive. All tunables (queue size, rate limits, duration cap, retention) are in
`deploy/.env.example` and `server/.env.example`.

---

## 📈 Development Roadmap

### ✅ Current Phase: Core Engine & Performance
- [x] Client/Server architecture setup.
- [x] `yt-dlp` integration for video metadata and streaming.
- [x] High-performance hybrid frame extraction (Scene detection for short videos, parallelized keyframe seeking for long content to prevent timeouts).
- [x] Parallel chunking system for multi-hour videos.
- [x] SSE (Server-Sent Events) for real-time frontend progress bars.
- [x] PDF and PPTX compilation.

### 🚀 Future Phase 1: Cloud Infrastructure & Scalability
- **Cloud Workers:** Offload heavy FFmpeg processing from the main Node server to isolated cloud workers (e.g., AWS ECS or serverless GPU functions).
- **Cloud Storage:** Implement Amazon S3 to store downloaded video chunks, extracted frames, and final PDF/PPTX assets.
- **Distributed Caching:** Replace local caching with Redis to instantly serve previously processed videos across distributed instances.

### 🔐 Future Phase 2: User Accounts & Workspaces
- **Authentication:** Integrate OAuth (Google, GitHub) and secure JWT-based login.
- **Project Dashboard:** Allow users to save their processed videos, view extraction history, and manage their slide library.
- **Interactive Slide Editor:** Build a frontend interface to let users delete, reorder, or manually add notes to extracted slides before exporting.

### 🧠 Future Phase 3: AI Enhancements
- **Smart Summarization:** Use LLMs (like OpenAI GPT-4o or Claude 3.5) to transcribe the video audio and automatically generate bullet points/summaries for each slide.
- **Speaker Notes:** Automatically inject transcribed audio corresponding to the slide's timestamp into the PPTX speaker notes.
- **Semantic Frame Selection:** Use Vision AI to determine the "most important" slides rather than relying solely on visual pixel differences.

### 💳 Future Phase 4: Monetization & SaaS
- **Stripe Integration:** Implement subscription tiers (e.g., Pro users get faster processing, higher resolution, and longer video limits).
- **Credit System:** Introduce a pay-as-you-go credit system for processing Tier 3 and Tier 4 (Ultra Long) videos.

---

## 📄 License
This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.
