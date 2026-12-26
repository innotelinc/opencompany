#!/usr/bin/env sh
# Pre-pull the OpenCompany image on the application host (i2).
#
# Coolify replaces a port-mapped Docker Image application by stopping the old
# container, pulling the image and starting the new one. The Next.js build layer
# changes on every code deploy (about 171 MB), so that pull sits inside the
# downtime. This helper runs from a systemd timer, keeps
# ghcr.io/innotelinc/opencompany:latest warm in the host's Docker image store,
# and makes Coolify's own pull a quick no-op.
#
# It never stops or restarts a container and never prunes images. Each run asks
# Docker for the tag; an unchanged image is a manifest check only. When the image
# changes, the new digest is logged and saved; when a pull fails, the saved
# digest stays so the next timer tick tries again.
#
# Environment:
#   PREPULL_IMAGE         image to keep warm (default ghcr.io/innotelinc/opencompany:latest)
#   PREPULL_STATE_DIR     where the last pulled digest is saved (default /var/lib/opencompany-prepull)
#
# Installed by deploy/install-prepull.sh as /usr/local/bin/opencompany-prepull
# and opencompany-prepull.timer. Logs go to the journal:
#   journalctl -u opencompany-prepull.service -n 30
set -eu

IMAGE="${PREPULL_IMAGE:-ghcr.io/innotelinc/opencompany:latest}"
STATE_DIR="${PREPULL_STATE_DIR:-/var/lib/opencompany-prepull}"
STATE_FILE="$STATE_DIR/latest-repo-digest"

log() {
  echo "[opencompany-prepull $(date -u +%Y-%m-%dT%H:%M:%SZ)] $*"
}

if ! command -v docker >/dev/null 2>&1; then
  log "docker is not on PATH"
  exit 1
fi

mkdir -p "$STATE_DIR"
previous=""
if [ -f "$STATE_FILE" ]; then
  previous="$(cat "$STATE_FILE" 2>/dev/null || true)"
fi

if ! output="$(docker pull "$IMAGE" 2>&1)"; then
  log "pull failed for $IMAGE: $(printf '%s' "$output" | tail -n 3 | tr '\n' ' ')"
  exit 1
fi

digest="$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$IMAGE" 2>/dev/null | grep '@sha256:' | head -n 1 | sed 's/.*@//' || true)"
if [ -z "$digest" ]; then
  log "pulled $IMAGE but could not read its repo digest"
  exit 1
fi

if [ "$digest" != "$previous" ]; then
  tmp="$STATE_FILE.tmp.$$"
  printf '%s\n' "$digest" > "$tmp"
  mv "$tmp" "$STATE_FILE"
  log "pre-pulled $IMAGE ($digest)"
fi
