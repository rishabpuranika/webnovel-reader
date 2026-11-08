#!/bin/sh
# Double-click to start Webnovel Reader in Docker on macOS. Needs Docker Desktop.
cd "$(dirname "$0")" || exit 1
if ! command -v docker >/dev/null 2>&1; then
  echo "Docker Desktop is not installed: https://www.docker.com/products/docker-desktop/"
  read -r _
  exit 1
fi
if ! docker info >/dev/null 2>&1; then
  echo "Starting Docker Desktop…"
  open -a Docker
  i=0
  until docker info >/dev/null 2>&1; do
    i=$((i + 1))
    if [ "$i" -gt 90 ]; then
      echo "Docker Desktop didn't start. Open it yourself, then try again."
      read -r _
      exit 1
    fi
    sleep 2
  done
fi
# --build picks up code changes; when nothing changed it takes a second.
docker compose up -d --build || { read -r _; exit 1; }
# Keep the Mac from idle-sleeping until the container stops, so the phone can reach it.
nohup caffeinate -i docker wait webnovel-reader >/dev/null 2>&1 &
# Phone access through Tailscale; skipped quietly when Tailscale isn't connected.
if tailscale serve --bg 4100 >/dev/null 2>&1; then
  PHONE_URL=$(tailscale serve status 2>/dev/null | grep -o 'https://[^ ]*' | head -1)
  echo "$PHONE_URL" > data/phone-url # shown with a QR code on the app's Help page
  echo "Phone: $PHONE_URL"
fi
echo "Reader: http://localhost:4100"
open http://localhost:4100
