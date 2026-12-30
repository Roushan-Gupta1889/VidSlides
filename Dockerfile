# VidSlides — single container: web app + API + yt-dlp + ffmpeg
# Build:  docker build -t vidslides .
# Run:    docker run -p 7860:7860 --env-file server/.env vidslides

FROM node:22-slim AS client
WORKDIR /client
COPY client/package*.json ./
RUN npm ci
COPY client/ ./
# Leave empty to serve the UI and API from the same origin (recommended)
ARG VITE_API_URL=
ENV VITE_API_URL=${VITE_API_URL}
RUN npm run build

FROM node:22-slim

# ffmpeg >= 5.1 (Debian bookworm) for -fps_mode; python3 runs the yt-dlp zipapp (bundles the
# YouTube JS challenge solver, executed with Node via --js-runtimes node)
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    ffmpeg \
    python3 \
  && curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
  && chmod a+rx /usr/local/bin/yt-dlp \
  && chown 1000:1000 /usr/local/bin/yt-dlp \
  && apt-get clean \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app/server
COPY --chown=1000:1000 server/package*.json ./
# --ignore-scripts skips the ffmpeg-static / yt-dlp-exec binary downloads; the system tools above are used
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY --chown=1000:1000 server/ ./
COPY --from=client --chown=1000:1000 /client/dist /app/client/dist
RUN mkdir -p tmp/videos tmp/frames tmp/exports tmp/downloads tmp/cookies \
  && chown -R 1000:1000 /app

USER 1000

ENV HOME=/home/node \
    NODE_ENV=production \
    PORT=7860 \
    LOW_MEMORY=true \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    YTDLP_PATH=/usr/local/bin/yt-dlp \
    YTDLP_JS_RUNTIMES=node \
    YTDLP_AUTO_UPDATE=true

EXPOSE 7860

HEALTHCHECK --interval=60s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# YouTube changes often: refresh yt-dlp on every start, then hand PID 1 to Node
CMD ["sh", "-c", "yt-dlp -U >/dev/null 2>&1 || true; exec node server.js"]
