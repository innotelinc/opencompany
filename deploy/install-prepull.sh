#!/usr/bin/env bash
#
# One-time: pre-pull the OpenCompany image on the application host so Coolify's
# replacement deploy does not download the new 170 MB build layer while the old
# container is stopped.
#
# Coolify runs a port-mapped Docker Image application as: stop the old container,
# pull the image, start the new one. This installs a systemd timer that pulls
# ghcr.io/innotelinc/opencompany:latest whenever it changes, so Coolify's pull is
# a quick no-op and the outage window is just the container start.
#
# Run as root on the host that runs the OpenCompany container (i1, where the local
# forward targets the local Traefik proxy on 127.0.0.1:80). Check first:
#   docker ps --filter name=xhcfqbmdjqirmk04fe8bx2xk
#
#   bash deploy/install-prepull.sh
#
# Optional environment when installing:
#   PREPULL_INTERVAL_SECONDS  timer period (default 15, minimum 5)
#   PREPULL_IMAGE             image to keep warm (default ghcr.io/innotelinc/opencompany:latest)
#
# Remove it again with:
#   systemctl disable --now opencompany-prepull.timer
#   rm -f /etc/systemd/system/opencompany-prepull.{service,timer}
#   rm -f /usr/local/bin/opencompany-prepull /etc/default/opencompany-prepull
#   systemctl daemon-reload
#   rm -rf /var/lib/opencompany-prepull
#
set -euo pipefail

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN=/usr/local/bin/opencompany-prepull
UNIT_DIR=/etc/systemd/system
SERVICE=opencompany-prepull.service
TIMER=opencompany-prepull.timer
STATE_DIR=/var/lib/opencompany-prepull
DEFAULT_FILE=/etc/default/opencompany-prepull
APP_UUID=xhcfqbmdjqirmk04fe8bx2xk
INTERVAL="${PREPULL_INTERVAL_SECONDS:-15}"

if [ "$(id -u)" -ne 0 ]; then
  echo "[prepull] run as root: sudo bash deploy/install-prepull.sh" >&2
  exit 1
fi

for tool in docker systemctl; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "[prepull] $tool is not on PATH" >&2
    exit 1
  fi
done

if ! docker info >/dev/null 2>&1; then
  echo "[prepull] cannot talk to the Docker daemon; run this on the Docker host as root" >&2
  exit 1
fi

case "$INTERVAL" in
  ''|*[!0-9]*)
    echo "[prepull] PREPULL_INTERVAL_SECONDS must be a whole number" >&2
    exit 2
    ;;
esac
if [ "$INTERVAL" -lt 5 ]; then
  echo "[prepull] PREPULL_INTERVAL_SECONDS must be at least 5" >&2
  exit 2
fi

if ! running="$(docker ps --format '{{.Names}}')"; then
  echo "[prepull] could not list running containers" >&2
  exit 1
fi
if ! printf '%s\n' "$running" | grep -q "$APP_UUID"; then
  echo "[prepull] warning: no running container name contains $APP_UUID on this host."
  echo "[prepull] warning: install this on the host that runs the OpenCompany container."
fi

if [ -n "${PREPULL_IMAGE:-}" ]; then
  case "$PREPULL_IMAGE" in
    *[!A-Za-z0-9._/:@-]*)
      echo "[prepull] PREPULL_IMAGE has unsupported characters" >&2
      exit 2
      ;;
  esac
fi

echo "[prepull] installing $BIN"
install -m 0755 "$SRC_DIR/prepull/opencompany-prepull.sh" "$BIN"
install -m 0644 "$SRC_DIR/prepull/$SERVICE" "$UNIT_DIR/$SERVICE"
install -m 0644 "$SRC_DIR/prepull/$TIMER" "$UNIT_DIR/$TIMER"
sed -i "s/^OnUnitActiveSec=.*/OnUnitActiveSec=${INTERVAL}s/" "$UNIT_DIR/$TIMER"

if [ -n "${PREPULL_IMAGE:-}" ]; then
  printf 'PREPULL_IMAGE=%s\n' "$PREPULL_IMAGE" > "$DEFAULT_FILE"
  chmod 0644 "$DEFAULT_FILE"
fi

systemctl daemon-reload
systemctl enable --now "$TIMER"

echo "[prepull] pulling once now"
if ! systemctl start "$SERVICE"; then
  echo "[prepull] the first pull failed; the timer will keep trying." >&2
  journalctl -u "$SERVICE" -n 20 --no-pager >&2 || true
  exit 1
fi
journalctl -u "$SERVICE" -n 5 --no-pager || true

echo "[prepull] timer state: $(systemctl is-active "$TIMER")"
systemctl list-timers "$TIMER" --no-pager || true
echo "[prepull] logs: journalctl -u $SERVICE -n 30"
echo "[prepull] state: cat $STATE_DIR/latest-repo-digest"
