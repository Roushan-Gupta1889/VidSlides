---
title: VidSlides API
emoji: 🎬
colorFrom: indigo
colorTo: purple
sdk: docker
app_port: 7860
---

# VidSlides & Downloader API

Unified backend serving slide extraction (async SSE + PDF/PPTX export) and YouTube MP4 downloads.

- Health check: `GET /api/health`
- Slides preflight: `POST /api/preflight`
- Slides async start: `POST /api/extract/start`
- Downloader info: `POST /api/downloader/info`
