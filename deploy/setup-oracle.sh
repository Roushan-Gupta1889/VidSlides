#!/usr/bin/env bash
# One-shot setup for an Oracle Cloud Always Free VM (Ubuntu 22.04/24.04, ARM Ampere or AMD).
# Re-run any time to pull the latest code and redeploy.
#   curl -fsSL https://raw.githubusercontent.com/Roushan-Gupta1889/VidSlides/main/deploy/setup-oracle.sh | bash
set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/Roushan-Gupta1889/VidSlides.git}"
BRANCH="${BRANCH:-main}"
APP_DIR="${APP_DIR:-$HOME/vidslides}"

log() { printf '\n\033[1;35m[vidslides]\033[0m %s\n' "$*"; }

# 1. Swap: image builds (vite, sharp) need headroom on small shapes
if ! swapon --show | grep -q '/swapfile'; then
  log "Creating 4 GB swap"
  sudo fallocate -l 4G /swapfile
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile >/dev/null
  sudo swapon /swapfile
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
fi

# 2. Docker + git
if ! command -v docker >/dev/null 2>&1; then
  log "Installing Docker"
  curl -fsSL https://get.docker.com | sudo sh
  sudo usermod -aG docker "$USER" || true
fi
command -v git >/dev/null 2>&1 || sudo apt-get install -y git

# 3. Host firewall: Oracle's Ubuntu images REJECT everything except SSH by default
log "Opening ports 80/443 in iptables"
for rule in "-p tcp --dport 80" "-p tcp --dport 443" "-p udp --dport 443"; do
  # shellcheck disable=SC2086
  sudo iptables -C INPUT -m state --state NEW $rule -j ACCEPT 2>/dev/null \
    || sudo iptables -I INPUT 6 -m state --state NEW $rule -j ACCEPT
done
if command -v netfilter-persistent >/dev/null 2>&1; then
  sudo netfilter-persistent save >/dev/null
else
  sudo apt-get install -y iptables-persistent >/dev/null && sudo netfilter-persistent save >/dev/null
fi

# 4. Code
if [ -d "$APP_DIR/.git" ]; then
  log "Updating code in $APP_DIR"
  git -C "$APP_DIR" fetch --quiet origin "$BRANCH"
  git -C "$APP_DIR" reset --hard --quiet "origin/$BRANCH"
else
  log "Cloning $REPO_URL"
  git clone --quiet --branch "$BRANCH" "$REPO_URL" "$APP_DIR"
fi

# 5. Config
cd "$APP_DIR/deploy"
if [ ! -f .env ]; then
  cp .env.example .env
  log "Created $APP_DIR/deploy/.env — set DOMAIN (and YTDLP_COOKIES_B64), then run this script again."
  exit 0
fi

# 6. Build & start
log "Building and starting containers"
sudo docker compose up -d --build --remove-orphans
sudo docker image prune -f >/dev/null

# 7. Nightly redeploy so fixes (and fresh yt-dlp) roll out without manual work
CRON_LINE="17 4 * * * cd $APP_DIR && git fetch -q origin $BRANCH && git reset -q --hard origin/$BRANCH && cd deploy && docker compose up -d --build >/dev/null 2>&1"
( sudo crontab -l 2>/dev/null | grep -v 'vidslides\|docker compose up -d --build' ; echo "$CRON_LINE" ) | sudo crontab -

DOMAIN_VALUE="$(grep -E '^DOMAIN=' .env | cut -d= -f2-)"
log "Done. Open https://${DOMAIN_VALUE} (first HTTPS certificate can take ~1 minute)."
log "Health: curl -s https://${DOMAIN_VALUE}/api/health"
