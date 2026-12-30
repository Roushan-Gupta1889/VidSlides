FROM node:22-slim

# Install ffmpeg, python3, curl, and latest standalone yt-dlp for YouTube processing
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    ffmpeg \
    python3 \
  && curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
  && chmod a+rx /usr/local/bin/yt-dlp \
  && apt-get clean \
  && rm -rf /var/lib/apt/lists/*

# Hugging Face Spaces runs containers as non-root UID 1000
WORKDIR /app
RUN chown -R 1000:1000 /app

COPY --chown=1000:1000 package*.json ./
RUN npm ci --omit=dev

COPY --chown=1000:1000 . .
RUN mkdir -p /app/tmp/videos /app/tmp/frames /app/tmp/exports /app/tmp/downloads /app/tmp/cookies \
  && chown -R 1000:1000 /app

USER 1000

ENV HOME=/home/node
ENV NODE_ENV=production
ENV PORT=7860
ENV LOW_MEMORY=true
ENV YTDLP_JS_RUNTIMES=node
ENV YTDLP_CONCURRENT_FRAGMENTS=8

EXPOSE 7860

CMD ["node", "server.js"]
