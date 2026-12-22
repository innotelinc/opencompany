#!/usr/bin/env bash
#
# Run typecheck and tests without a local node_modules.
#
# The working tree is copied to a temporary directory inside the running
# OpenCompany app container, where /app/node_modules and Chromium already exist.
# The live /app checkout, its build and its database are not touched. The
# temporary directory is removed when the command ends.
#
# Usage:
#   bash scripts/check-remote.sh                    typecheck + all tests
#   bash scripts/check-remote.sh --typecheck        typecheck only
#   bash scripts/check-remote.sh --tests-only       all tests, no typecheck
#   bash scripts/check-remote.sh tests/foo.test.ts  typecheck + named tests
#
# The container is found by the Coolify application uuid. The default route is
# the workstation -> i3 -> i2 Docker host chain; override it when it moves:
#   OPENCOMPANY_APP_UUID  application uuid prefix of the container name
#   CHECK_SSH_KEY         key for the first hop (default ~/.ssh/id_ed25519_i3)
#   CHECK_SSH_HOST        first hop (default root@192.168.1.53)
#   CHECK_INNER_KEY       key for the Docker host (default /root/.ssh/id_i3_push)
#   CHECK_INNER_HOST      Docker host (default root@192.168.1.85)
#   CHECK_CONTAINER       container name, instead of finding it by uuid
#
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

usage() {
  sed -n '3,23p' "$0" | sed 's/^# \{0,1\}//'
}

APP_UUID="${OPENCOMPANY_APP_UUID:-xhcfqbmdjqirmk04fe8bx2xk}"
SSH_KEY="${CHECK_SSH_KEY:-$HOME/.ssh/id_ed25519_i3}"
SSH_HOST="${CHECK_SSH_HOST:-root@192.168.1.53}"
INNER_KEY="${CHECK_INNER_KEY:-/root/.ssh/id_i3_push}"
INNER_HOST="${CHECK_INNER_HOST:-root@192.168.1.85}"

run_typecheck=1
run_tests=1
tests=()

for arg in "$@"; do
  case "$arg" in
    --typecheck)
      run_tests=0
      ;;
    --tests-only | --tests)
      run_typecheck=0
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    -*)
      echo "check-remote: unknown option: $arg" >&2
      usage >&2
      exit 2
      ;;
    *)
      tests+=("$arg")
      ;;
  esac
done

if [ "$run_typecheck" -eq 0 ] && [ "$run_tests" -eq 0 ]; then
  echo "check-remote: --typecheck and --tests-only cannot be used together" >&2
  exit 2
fi
if [ "${#tests[@]}" -gt 0 ] && [ "$run_tests" -eq 0 ]; then
  echo "check-remote: test files cannot be combined with --typecheck" >&2
  exit 2
fi
for file in "${tests[@]}"; do
  if [ ! -f "$file" ]; then
    echo "check-remote: no such test file: $file" >&2
    exit 2
  fi
  case "$file" in
    tests/*) ;;
    *)
      echo "check-remote: test files must be under tests/: $file" >&2
      exit 2
      ;;
  esac
  if ! printf '%s' "$file" | grep -Eq '^[A-Za-z0-9_./-]+$'; then
    echo "check-remote: test file name has unsupported characters: $file" >&2
    exit 2
  fi
done

ssh_outer() {
  ssh -i "$SSH_KEY" -o BatchMode=yes -o ConnectTimeout=10 "$SSH_HOST" "$1"
}

# Run a bash script from stdin on the Docker host (second hop).
host_script() {
  ssh_outer "ssh -i '$INNER_KEY' -o BatchMode=yes -o ConnectTimeout=10 '$INNER_HOST' 'bash -s'"
}

# Run a shell script from stdin inside the app container.
container_script() {
  ssh_outer "ssh -i '$INNER_KEY' -o BatchMode=yes -o ConnectTimeout=10 '$INNER_HOST' 'docker exec -i $CONTAINER sh -s'"
}

case "$APP_UUID" in
  "" | *[!A-Za-z0-9]*)
    echo "check-remote: OPENCOMPANY_APP_UUID must be letters and digits only" >&2
    exit 2
    ;;
esac
for value in "$INNER_KEY" "$INNER_HOST"; do
  case "$value" in
    *"'"* | *$'\n'*)
      echo "check-remote: CHECK_INNER_KEY and CHECK_INNER_HOST cannot contain quotes or newlines" >&2
      exit 2
      ;;
  esac
done

CONTAINER="${CHECK_CONTAINER:-}"
if [ -z "$CONTAINER" ]; then
  if ! containers="$(printf 'docker ps --format "{{.Names}}"\n' | host_script)"; then
    echo "check-remote: cannot reach the Docker host $INNER_HOST through $SSH_HOST" >&2
    exit 1
  fi
  CONTAINER="$(printf '%s\n' "$containers" | grep -E "^${APP_UUID}-" | head -n 1 || true)"
fi
case "$CONTAINER" in
  "" | *[!A-Za-z0-9_.-]*)
    echo "check-remote: no running app container found for $APP_UUID (set CHECK_CONTAINER to pick one)" >&2
    exit 1
    ;;
esac

REMOTE_DIR="/tmp/oc-check-$$-$(date +%s)-$RANDOM"
# The container carries the live production environment (database path, provider
# keys, browser flag). Checks run with a clean environment so tests see the
# defaults they set themselves, not the live server's settings. Test temp
# directories (databases, workspaces) live inside REMOTE_DIR and are removed
# with it.
CLEAN_ENV="env -i HOME=/root PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin TMPDIR='$REMOTE_DIR/tmp' LANG=C.UTF-8 TZ=UTC"
cleanup() {
  container_script >/dev/null 2>&1 <<EOF || true
rm -rf -- '$REMOTE_DIR'
EOF
}
trap cleanup EXIT

echo "[check] container $CONTAINER"
container_script <<EOF
set -e
mkdir -p '$REMOTE_DIR/tmp'
EOF

echo "[check] copying working tree"
tar -czf - \
  --exclude=./.git \
  --exclude=./node_modules \
  --exclude=./.next \
  --exclude=./.data \
  --exclude=./.env \
  --exclude=./.env.local \
  --exclude=./.upstream \
  --exclude=./upstream \
  --exclude=./bots/openmausbot/upstream \
  --exclude=./.freebuff \
  --exclude=./screenshots \
  --exclude='*.log' \
  --exclude='*.tsbuildinfo' \
  . |
  ssh_outer "ssh -i '$INNER_KEY' -o BatchMode=yes -o ConnectTimeout=10 '$INNER_HOST' 'docker exec -i $CONTAINER tar -xzf - -C $REMOTE_DIR'"

container_script <<EOF
set -e
cd '$REMOTE_DIR'
ln -s /app/node_modules node_modules
EOF

status=0

if [ "$run_typecheck" -eq 1 ]; then
  echo "[check] typecheck"
  if ! container_script <<EOF
cd '$REMOTE_DIR' && $CLEAN_ENV ./node_modules/.bin/tsc --noEmit
EOF
  then
    status=1
  fi
fi

if [ "$run_tests" -eq 1 ]; then
  if [ "${#tests[@]}" -gt 0 ]; then
    test_cmd="${tests[*]}"
  else
    test_cmd="tests/*.test.ts"
  fi
  echo "[check] tests: $test_cmd"
  if ! container_script <<EOF
cd '$REMOTE_DIR' && $CLEAN_ENV ./node_modules/.bin/tsx --test $test_cmd
EOF
  then
    status=1
  fi
fi

if [ "$status" -eq 0 ]; then
  echo "[check] passed"
else
  echo "[check] failed" >&2
fi
exit "$status"
