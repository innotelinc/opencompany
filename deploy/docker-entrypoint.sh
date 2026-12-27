#!/usr/bin/env sh
# One container, one copy of the company.
#
# Coolify runs this image as a single application: the web process and the worker
# share the image and the /app/.data volume, so there is exactly one database and
# one public copy. Migrations are additive, so they run before anything serves.
#
# Two variables exist for the move onto a new host and are removed afterwards:
#   OPENCOMPANY_RESTORE_URL  restore the database from a snapshot on this boot
#   OPENCOMPANY_SEED=1       seed the demo company when there is no data yet
set -eu

npm run db:migrate

if [ -n "${OPENCOMPANY_RESTORE_URL:-}" ]; then
  node scripts/restore-snapshot.mjs
fi

if [ "${OPENCOMPANY_SEED:-0}" = "1" ]; then
  npx tsx scripts/seed.ts
fi

# Crewline-only mode: keep the owner account on CREWLINE_ADMIN_EMAIL and
# CREWLINE_ADMIN_PASSWORD on every start. No-op when CREWLINE_HOST is unset.
npx tsx scripts/crewline-owner.ts

# /site is synced by the `prestart` hook of `npm start` just below, so Next.js
# starts listening after one publish instead of two. The publish is idempotent.

# Rolling-update web-only standby mode: the supervisor starts web first, takes the
# background_owner lease and only then starts the worker and schedulers. On SIGTERM
# it stops the background group, releases the lease and exits.
if [ "${OPENCOMPANY_STANDBY_MODE:-0}" = "1" ]; then
  exec node --import tsx scripts/container-supervisor.ts
fi

# Long-running helpers can exit on their own when something goes wrong. A small
# supervisor restarts them, so the company does not silently lose its worker or
# its backup scheduler while the web app keeps answering.
supervise() {
  name="$1"
  shift
  (
    while true; do
      status=0
      "$@" || status=$?
      echo "[$name] exited with status $status; restarting in 10s" >&2
      sleep 10
    done
  ) &
}

# Scheduled off-site backups and restore test when the S3 settings are present.
if [ -n "${OPENCOMPANY_BACKUP_S3_ENDPOINT:-}" ] || [ -n "${OPENCOMPANY_BACKUP_S3_BUCKET:-}" ]; then
  supervise backup-offsite npx tsx scripts/backup-scheduler.ts
fi

# AthenIQ staff routine scheduler: opt-in through the Coolify env var.
# ATHENIQ_SCHEDULE_INTERVAL_MS also carries the interval the script uses.
if [ -n "${ATHENIQ_SCHEDULE_INTERVAL_MS:-}" ]; then
  supervise atheniq-scheduler node scripts/atheniq-staff-scheduler.mjs
fi

supervise worker npm run worker
exec npm start
