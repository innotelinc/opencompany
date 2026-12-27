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
8. Second rolling deploy (07:37:32–07:38:23 UTC, image `a00208b`) replaced the
   image with the fixed supervisor, but the old container still ran the
   previous image (supervisor under `npx`). It did not release the lease; the
   new container took over on TTL expiry and started its worker at 07:38:36.
   One health probe timed out for 6 s at 07:38:20 while Traefik still targeted
   the removed old container.
9. Manual Redeploy in Coolify (07:49:59–07:53:22 UTC, image built from
   `5fa579e`) validated the fixed handover. The new container was healthy at
   07:53:13; the old container (image with the fixed supervisor) stopped the
   worker, backup-scheduler and atheniq-scheduler in parallel, logged
   `released the background_owner lease` at 07:53:18.14, stopped web and exited
   cleanly. The new container acquired the lease at 07:53:20.12 (2 s poll) and
   started the worker and both schedulers. `/api/health` switched once from
   `worker-326-my5je8hw` to `worker-254-my5jx6yp` at 07:53:22.88. A 1.6 s probe
   loop got HTTP 200 on every request through the switch (07:53:15–07:53:39
   UTC, no 502/503/reset); the database had one active `background_owner` lease
   (new container) and one worker lease. A second, slower probe loop timed out
   once after 6 s at 07:53:21 (NPM Edge logged 499) while the 1.6 s loop kept
   returning 200.
10. Observed limits: the deploy pulled and extracted the image on i1 for about
    3 minutes. During extraction, health probes slowed to 3–6 s and one timed
    out after 6 s on both probe loops (07:52:04 UTC), before the new container
    started. Two more 6 s probe stalls occurred after the deploy (07:55:06 and
    07:55:57 UTC) while the new container otherwise served normally. A follow-up
    45 s probe at 08:06 UTC (26 requests) had 0 errors and max 0.31 s.
11. Probe stall investigation (2026-12-27). The evidence points to two
    separate causes:
    - Handover race: at 07:38:20 and 07:53:21 UTC one request went to the
      removed old container while the new container answered other probes with
      200 in the same seconds. At 07:53:20 the new container's AthenIQ
      scheduler hit the same dead endpoint, got a Traefik 504 at 07:53:50
      (NPM Edge logged the 504 for the `node` client), and logged
      `Health preflight not ready yet; retrying in 5s`. A request that reaches
      the dead endpoint hangs until the probe timeout (6 s) or the proxy
      timeout (30 s). The 08:31 handover had no `/api/health` stall, but NPM
      Edge logged one 502 on `/api/openmaus/control` at 08:31:21 UTC.
    - Memory cap plus disk I/O: the container is limited to 512 MiB memory
      with a 1 GiB memory-plus-swap allowance (512 MiB of swap) and runs at
      the limit. In the 71 minutes after the container started at 08:46:36 UTC
      its cgroup logged 1928 `max` events, swapped about 268 MB and kept
      reclaiming page cache (`pgscan_direct` and `pgsteal_direct` rising). On
      i1, `sda` was at 91–93% utilisation in the samples and `%iowait` averaged
      17.8 in the 07:50–08:00 window. The other stalls were latency waves of
      about 10–20 s with answers of 0.5–4.9 s at the edges and one 6 s timeout,
      in windows with heavy disk use. The historical probes went through NPM
      Edge, the forward and Traefik, so the stalled hop was not isolated:
      - 07:51:57–07:52:16: inside the 132 s pre-pull run that downloaded and
        extracted the `5fa579e` image (07:50:38–07:52:50).
      - 07:55:00–07:55:17: during and just after an 11 s pre-pull run
        (07:55:00–07:55:11) that pulled no new digest.
      - 07:55:56–07:56:09: during the off-site backup cycle, whose local copy
        of the 42 MB database took 10 s (07:55:52.6–07:56:02.4) and whose
        upload then failed with `NoSuchBucket`.
      - 08:26:58–08:27:08: during a backup cycle (copy 08:26:24–08:26:40, hash
        and upload until 08:27:12) and an 18 s pre-pull run (08:26:45–08:27:03)
        before the next deploy's container start. The worker kept logging ticks
        through this stall.
    - The backup scheduler retries every 15 minutes because the S3 bucket
      answers HTTP 404 `NoSuchBucket`, and each retry copies the whole
      database again. The 09:57 UTC cycle took 1.2 s for the copy.
    - Live check: a 9 min probe (09:52:36–10:01:32 UTC) sent 1001 requests
      direct to the container (`:3000` with the Host header) and 1001 through
      Traefik: 0 errors, max 25 ms. The 09:57 backup cycle raised cgroup
      reclaim and I/O pressure (`max` +135, about 46 MB scanned, `io.pressure`
      `avg10` 6.5%) but stalled no request. The memory cap and the backup
      alone are therefore not enough; the stalls appear when a slow I/O burst
      (image pull or extraction, slow backup copy) hits the memory-capped
      container whose page cache and heap are already under reclaim.
    - Recommended, not applied: raise the Coolify memory limit for the
      application (for example to 1 GiB); fix the S3 bucket so off-site
      cycles run daily instead of retrying every 15 min; and consider a slower
      pre-pull interval or skipping the pre-pull while a deploy's pull is in
      progress.
    - The container now running (`xhcfqbmdjqirmk04fe8bx2xk-20261227T083741`,
      image `4a7e3e1`) was created at 08:46:34 UTC and started at 08:46:36 UTC;
      its Coolify deploy log was not read. `4a7e3e1` has the same application
      code as `5a5aedc`, which changes only this document.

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

Exercised on 2026-12-27 by deploy 1399: request loop, deployment log,
overlap without a published host port, old and new container logs, single
`background_owner` lease and worker lease, memory 432 MiB of 512 MiB, and a
follow-up 45 s probe (26 requests, 0 errors, max 0.31 s). Not run yet:
deliberately failing image, rollback drill.
