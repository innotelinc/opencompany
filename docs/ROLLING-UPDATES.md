# Zero-gap deploys: Coolify rolling updates for OpenCompany

Status: live since 2026-12-27. Coolify's rolling update replaces the container
without a 502: it starts the new container beside the old one, waits for its
health check, waits the drain time, then removes the old one. The old container
keeps the worker and schedulers until it exits; the new container starts web
first and takes the background work when the lease is free.

## Live configuration

- Public path: NPM Edge on i4 (`192.168.1.54`), proxy host 390 for
  `opencompany.innotel.site`, forwards plain HTTP to i1
  `opencompany-forward.service` on `:3000` → `127.0.0.1:80` (Coolify's Traefik
  proxy on i1) → OpenCompany container port 3000 on the `coolify` Docker network.
  TLS still ends at the NPM Edge; the forward is plain TCP and passes the Host
  header unchanged (`Host: opencompany.innotel.site`).
- i1 (`192.168.1.51`): `coolify-proxy` (Traefik) runs on host ports 80, 443 and
  8080; the server's proxy type in Coolify is Traefik. The forward unit is
  `FORWARD_PORT=3000`, `FORWARD_HOST=127.0.0.1`, `FORWARD_TARGET_PORT=80`.
  `FORWARD_CHECK_HOST=opencompany.innotel.site` makes the installer's health
  check send the Host header Traefik routes on.
- Coolify application `xhcfqbmdjqirmk04fe8bx2xk` (app id 35, project
  OPENco. and MausBot, production, server `i1-local`):
  - Domains: `http://opencompany.innotel.site` (HTTP-only Traefik router with
    the `gzip-no-media` middleware; no HTTPS router and no redirect).
  - Ports Exposes `3000`; Port Mappings empty; consistent container name
    disabled.
  - Healthcheck enabled: type CMD, `node /app/deploy/healthcheck.mjs`, interval
    5 s, timeout 5 s, retries 24, start period 30 s. The image has the same
    `HEALTHCHECK` (`--interval=5s --timeout=5s --start-period=30s --retries=24`).
  - Rolling update drain time: 5 s. Stop grace period: Coolify default (empty).
  - Environment: `OPENCOMPANY_STANDBY_MODE=1` (runtime and buildtime, production
    and preview), plus the existing backup S3 and AthenIQ scheduler variables
    that define the background group.
- Image entrypoint in standby mode:
  `exec node --import tsx scripts/container-supervisor.ts`, so the supervisor is
  PID 1 and receives SIGTERM. Do not wrap it in `npx`: npm's exec wrapper exits
  on SIGTERM, the supervisor never releases the lease or stops its children, and
  the lease then waits for the 20 s TTL to expire.
- Supervisor (`scripts/container-supervisor.ts`): starts web (`npm start`) first
  and waits for the single-row `background_owner` lease in the existing `leases`
  table (owner is container hostname and PID, TTL 20 s, renewed every 5 s, new
  container polls every 2 s). While it holds the lease it starts the worker,
  backup scheduler (when the S3 variables exist) and AthenIQ scheduler (when
  `ATHENIQ_SCHEDULE_INTERVAL_MS` exists), restarting a dead child after 10 s. On
  SIGTERM it stops the background children in parallel (10 s per child fallback
  to SIGKILL), releases the lease, stops web and exits 0. `leases.owner` is
  `NOT NULL`, so release expires the row (`expires_at` set to 1970-01-01) and
  leaves the owner name in place; `acquireLease` takes an expired row at once.
  Each shutdown step logs its own error, so a failure cannot skip the remaining
  steps.

## What Coolify requires for a rolling update

1. Application type Docker Image.
2. No host port mapping (Port Mappings empty; Ports Exposes 3000 is fine).
3. No consistent container name, no custom container name, no custom `--ip` /
   `--ip6`, and not a pull-request preview.
4. A configured domain (Traefik labels) and a running proxy on the `coolify`
   network.
5. A health check that reports readiness; Coolify waits for `healthy` before it
   removes the old container.
6. Rolling update drain time (5 s) and Stop Grace Period (default 30 s), both
   matched to the application's shutdown time.
7. Tolerance for two versions at once: shared SQLite/volume in WAL mode,
   additive migrations, and only one copy running the background group (standby
   mode and the `background_owner` lease).

Without the port mapping and domain, Coolify uses its stop-then-start path: stop
and remove the old container, pull, start the new one. The i1 forward retry
(30 s) and pre-pull timer still cover that fallback and a proxy restart.

## Cutover record (2026-12-27)

1. Server i1 proxy switched from custom/NONE to Traefik; `coolify-proxy` started
   on 80/443/8080.
2. Domain changed to `http://opencompany.innotel.site` and the HTTP-only router
   confirmed on i1 with `curl -H 'Host: opencompany.innotel.site'
   http://127.0.0.1:80/api/health` → 200.
3. Healthcheck enabled in Coolify and `OPENCOMPANY_STANDBY_MODE=1` added.
4. First deploy with the new image (port mapping still `3001:3000`) succeeded:
   stop-then-start with a measured ~10 s 502 gap (07:07:47–07:07:57 UTC) while
   the container restarted.
5. Forward retargeted on i1 to `127.0.0.1:80` (installed from this repository);
   public `/api/health` and `/signin` returned 200 through Traefik.
6. Port mapping removed in Coolify (Ports Exposes kept at 3000).
7. First rolling deploy (07:11:39–07:12:21 UTC) logged **Rolling update
   started**, new container created, healthcheck `starting` (first probe refused
   while Next.js booted) then `healthy`, **New container is healthy**, **Waiting
   5 seconds for the proxy to send traffic to the new container**, **Removing old
   containers**, **Rolling update completed**. Both containers were up together
   for about 20 s and the old one was removed. That image still ran the
   supervisor under `npx`; SIGTERM killed the wrapper, the lease was not
   released and the new container took it over on TTL expiry ~16 s later. Fixed
   in this repository by running the supervisor directly under node and
   releasing the lease by expiry.

## Rollback

1. In Coolify → application → General → Edit Networking, set Port Mappings back
   to `3001:3000` (Ports Exposes stays 3000) and deploy. This returns to the
   stop-then-start path; the forward retry and pre-pull timer cover the gap.
2. On i1 run `FORWARD_TARGET_PORT=3001 bash deploy/install-forward.sh` (from a
   copy of `deploy/`; the Host-header check is not needed for the published
   port).
3. Keeping the HTTP-only domain is harmless while the port mapping is back.
4. To roll back the application code only, deploy the previous image tag; the
   rolling path works with the same Coolify settings.

## Validation checklist

- Request loop on `https://opencompany.innotel.site/api/health` through the
  deploy: no 502/503, no resets.
- Deployment log shows Rolling update started, New container is healthy, the 5 s
  wait, and Rolling update completed.
- Both containers briefly share the host; the new one has no published host
  port; the old one exits cleanly after release.
- Old container logs show stopping the background children, **released the
  background_owner lease**, stopping web, **container supervisor exiting**.
- New container logs show web started, waiting for the lease, acquiring the
  lease within about 2 s, then starting worker, backup scheduler and AthenIQ
  scheduler; `/api/health` `workerId` changes once and `worker.alive` is true.
- Only one `background_owner` row owner is active; no duplicate backup or
  AthenIQ routine run.
- Memory stays within the host limit; the old container exits within the stop
  grace period.
- Deliberately failing image: health check fails, Coolify removes the new
  container, the old container keeps serving.
- Rollback drill: restore the port mapping and point the forward back to 3001.
