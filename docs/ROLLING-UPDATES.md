# Zero-gap deploys: enabling Coolify rolling updates for OpenCompany

Status: plan only. Nothing in this file changes the running deployment.

## Current state and why the gap exists

- Public path (live since 2026-12-27): NPM Edge on i4 (`192.168.1.54`), proxy host
  390 for `opencompany.innotel.site` → i1 `opencompany-forward.service` (`:3000`) →
  `127.0.0.1:3001` (Docker host port publish) → one OpenCompany container on i1 that
  runs web, worker, backup scheduler, AthenIQ scheduler and migrations.
- The Coolify console on `192.168.1.85` manages the application
  (`xhcfqbmdjqirmk04fe8bx2xk`) on server `i1-local`; host i2 (`192.168.1.52`) runs
  the Telno/Dograh/MinIO stack and has no OpenCompany container or units.
- Because the app publishes host port 3001, Coolify uses its **stop then start**
  path. Its docs and v4.7.10 source (`ApplicationDeploymentJob::rolling_update()`)
  show the order: stop and remove the old container → `docker compose pull` →
  `docker compose up -d`. The 171 MB Next.js build layer is pulled while the old
  container is already stopped.
- Measured on 2026-12-26: deploy at 08:31 had a gap of about 2.5–3 minutes (new
  worker started 08:34:31, site healthy 08:34:38); the 07:07 deploy with a fast
  pull had a gap of about 20–30 s.
- Mitigations already in the repository and live (no architecture change): the i1
  forward retries a refused connect for up to 30 s, a systemd timer on i1 pre-pulls
  the image, and the container entrypoint runs the public site publish once instead
  of twice.
- Goal: Coolify's **rolling update** replaces the container without a 502: start
  the new container beside the old one, wait for its health check, wait the drain
  time, then remove the old one.

## What Coolify requires for a rolling update

From Coolify's docs and `rolling_update()` in the source:

1. Application type Docker Image (already true).
2. No host port mapping (ports mapping must be empty). Today `3001:3000` is mapped.
3. No "Consistent name" container naming, no Custom Container Name, no custom
   `--ip`/`--ip6`, and not a pull-request preview.
4. A configured domain so Coolify generates proxy labels (Traefik), and a running
   proxy that routes to the containers.
5. A health check that reports readiness. Coolify waits for it before stopping the
   old container. Without a check it treats a started container as ready. When the
   dashboard Healthcheck is enabled it replaces the image's `HEALTHCHECK`; for a
   Docker Image application the image `HEALTHCHECK` is used only when the dashboard
   check is disabled (in releases with that support).
6. **Rolling update drain time** (Advanced → Operations, default 5 s) and **Stop
   Grace Period** (default 30 s), both set to match the application.
7. The application must tolerate two versions running at once: shared SQLite and
   volume, additive migrations, and only one copy running worker and schedulers
   (workstream 3).

## Workstream 1 — proxy routing on the application host and the port conflict

The application runs on i1 (`i1-local`), where the forward listens on port 3000
and the container publishes port 3001. As of 2026-12-27 nothing listens on i1
ports 80 or 443; check 8080 before starting Coolify's proxy (`coolify-proxy`,
Traefik) there. The NPM Edge on i4 terminates TLS and forwards plain HTTP to
`192.168.1.51:3000`. (The earlier second Coolify on i2 keeps its proxy stopped:
`oauth2-proxy` owns 80, 443 and 8080 there, and i2 no longer runs OpenCompany.)

Rule: do not touch `oauth2-proxy` on i2 and do not free its ports. Give the
Coolify proxy on i1 free host ports if 80/443/8080 are taken, and keep TLS
termination at the NPM Edge.

Steps:

1. On i1 as root, inventory listeners and pick free ports for the proxy HTTP,
   HTTPS and dashboard entries:
   `ss -ltnp` and `docker ps --format '{{.Names}} {{.Ports}}'`.
   Binding the proxy ports to the LAN IP (for example
   `192.168.1.51:8081:80`) is narrower than all interfaces; Coolify's port check
   supports host-IP bindings. Do not use 3000 (forward) or 3001 (container).
2. In Coolify: **Server → i1 → Proxy → Configuration**. Change only the host side
   of the `ports` list, e.g. `80:80` → `8081:80`, `443:443` → `8443:443`,
   `443:443/udp` → `8443:443/udp`, `8080:8080` → `8082:8080` (or remove the
   dashboard mapping if unused). Do not edit `/data/coolify/proxy/docker-compose.yml`
   over SSH: Coolify keeps its own copy and writes it back on start.
3. If the proxy was force-stopped, clear that flag in Coolify and start the proxy
   from **Server → Proxy**. Verify with `docker ps | grep coolify-proxy` and
   `ss -ltnp` that it listens only on the chosen ports and not on 3000 or 3001.
4. Use an `http://` domain for the application (workstream 2): Coolify then
   generates an HTTP router without a TLS certificate resolver or HTTPS redirect.
   The i1 forward stays plain TCP and passes the Host header unchanged, so Traefik
   matches on `Host: opencompany.innotel.site`.
5. Test routing before cutting over: with the domain set and the port mapping
   still in place, request the app through the proxy from i1:
   `curl -H 'Host: opencompany.innotel.site' http://127.0.0.1:8081/api/health`.
6. Keep the i1 retry logic: it also covers a proxy restart.

Fallback if Coolify's own proxy cannot be remapped cleanly: run a separate
Traefik container on the `coolify` Docker network bound to one free port, with
the Docker provider reading the same labels. Coolify's rolling-update code only
needs labels on the containers and a fixed drain sleep; it does not inspect the
proxy process. Prefer the built-in proxy first.

Check on the host before starting: the installed Coolify version supports proxy
port edits and rolling updates; the free ports are available; the `coolify`
Docker network exists; no other host service depends on the stopped Coolify
proxy.

## Workstream 2 — remove the host port mapping and set readiness

1. Add a healthcheck script to the image, for example `deploy/healthcheck.mjs`:
   request `http://127.0.0.1:3000/api/health` with a short timeout and exit 0
   only on HTTP 200 with `ok: true`. (`/api/health` answers 200 once SQLite opens;
   it does not require a worker heartbeat, so a web-only standby container can
   pass it.) A script avoids the character limits of Coolify's CMD healthcheck
   field.
2. Coolify → application → **Healthcheck**: enable it, type **CMD**, command
   `node /app/deploy/healthcheck.mjs`, interval 5 s, timeout 5 s, retries 24,
   start period 30 s (tune after measuring startup). Keep the image `HEALTHCHECK`
   as well.
3. Coolify → application → **General**: set **Ports Exposes** to `3000`; remove
   the `3001:3000` **Port Mapping**. Confirm container naming is not "Consistent
   name", no Custom Container Name is set, and Docker Options contain no
   `--ip`/`--ip6`.
4. **Domains**: add `http://opencompany.innotel.site` (HTTP only). Confirm the
   generated Traefik route targets container port 3000 and passes the Host header.
   Check sign-in and API routes, WebSocket/streaming (CopilotKit chat, activity
   polling), origin checks, and the 1 MB body limit through the proxy.
5. i1 forward: change `FORWARD_TARGET_PORT` from `3001` to the proxy HTTP port:
   `FORWARD_TARGET_PORT=8081 bash deploy/install-forward.sh` (rewrites the unit,
   restarts the service, checks `/api/health` through it).
6. Cutover order, one maintenance window:
   1. Start the proxy on the free ports; add the domain and healthcheck in
      Coolify while the port mapping is still there; deploy once (still stop then
      start). This generates the route; verify it through the proxy port.
   2. Switch the i1 forward to the proxy HTTP port. Verify the public URL works
      through Traefik.
   3. Remove the port mapping (Ports Exposes 3000) and deploy once. This deploy is
      still stop then start, covered by the forward retry and pre-pull timer. The
      next deploy uses the rolling path.
   4. Rollback: restore the `3001:3000` port mapping in Coolify and deploy; point
      the forward back to 3001. Keeping the domain set while the port mapping is
      back is harmless.
7. Read the next Coolify deployment log for **Rolling update started**, **New
   container is healthy**, the drain wait, and **Rolling update completed**.

## Workstream 3 — web-only standby mode (one background owner)

Problem: the entrypoint currently starts web, worker, backup scheduler and AthenIQ
scheduler in every container. In a rolling update the old and new containers
overlap for at least the health check (start period plus retries) and the drain
time. Two copies would run two workers and two schedulers, which breaks the
"one copy" rule in `docs/OPERATIONS.md`.

Goal: the old container keeps the background work while it serves; the new
container serves web only, passes its health check and takes traffic; when the old
container exits, the new one starts worker and schedulers.

Design: an "active owner" lease in SQLite.

- Both containers share the `.data` volume on one host. Add a single-row lease in
  the existing `leases` table (for example name `background_owner`): owner is the
  container instance id, `expires_at` is about 20 s ahead, renewed every 5 s, taken
  over atomically when expired or owned by the caller.
- Split the container start into two groups. Always: migrate, Crewline owner, web
  server (`npm start`, one publish through prestart). Background: worker, backup
  scheduler, AthenIQ scheduler; these start only while the container holds the
  lease.
- A new container starts web first and asks for the lease. While the old
  container holds it, the new one retries every few seconds. On SIGTERM the old
  container stops its background group, releases the lease and exits.
- A single container (today) takes the lease immediately. If the old container
  dies abruptly, the lease expires within about 20 s and the new container starts
  the background group then; web keeps serving in the meantime.
- Signals: the entrypoint becomes a small PID1 supervisor (for example a Node
  script using the existing DB module) that starts web plus the optional
  background group, forwards SIGTERM, waits for the background children within
  Coolify's Stop Grace Period (set it to 60 s), releases the lease and exits.
  Today `exec npm start` lets the container runtime kill the supervised children
  with the container, so without this the old worker may hold the lease until
  SIGKILL.
- Health: keep `/api/health` `ok` independent of worker state (it already reports
  `worker.alive` separately). The container passes Docker/Coolify health before
  the worker starts. The post-deploy **AthenIQ staff smoke** requires a live
  worker heartbeat; after the old container exits, the new one should acquire the
  lease and start the worker within seconds. Check that timing against the smoke
  step; if it races, either let the smoke wait briefly for a live heartbeat or
  release the lease early during shutdown so the handover is immediate.
- Opt-in: add an environment flag such as `OPENCOMPANY_STANDBY_MODE=1` so the
  first deploy keeps today's single-container start until the tests pass.
- Code touch points for the later implementation: `deploy/docker-entrypoint.sh`,
  a new supervisor/lease script (for example `scripts/container-supervisor.ts`),
  the lease helper in `src/lib/db`, `Dockerfile` CMD, tests, and
  `docs/OPERATIONS.md`.

## Host and application checks before cutover

- **Memory headroom on i1**: two containers overlap for the start period plus the
  drain time (Next.js plus worker per container). Measure `free -m` and the
  container memory limit (512 MB today); keep the health-check start period short
  to keep the overlap short. If memory is tight, raise the host limit first.
- **SQLite during overlap**: both containers open `.data/opencompany.db` (WAL);
  migrations are additive. Confirm the busy timeout under concurrent writes, and
  run a real deploy with traffic against the app.
- **Proxy behaviour**: WebSocket and streaming requests, 1 MB request bodies, and
  redirects from the app (`OPENCO_PUBLIC_URL`) through Traefik.
- **Coolify version** on the console host (192.168.1.85): confirm the dashboard
  supports proxy port edits and rolling updates (v4.7.10 has `rolling_update()` and
  proxy configuration in the dashboard).
- **Edge read timeout**: Nginx Proxy Manager on i4 sets `proxy_read_timeout 90s`
  for `opencompany.innotel.site` in its `/etc/nginx/nginx.conf` (not nginx's 60 s
  default; no per-host override), so keep `FORWARD_RETRY_MS` at or below 60 s; the
  30 s default leaves room for the first response bytes. The 15 s timeout in
  `http_top.conf` covers only the port-80 ACME challenge location, not the
  application. Details are in `docs/OPERATIONS.md`.

## Validation checklist for the first rolling deploy

- Request loop throughout the deploy (for example `curl` every 200 ms on
  `/api/health`, `/signin`, `/site`): no 502/503 and no resets.
- Deployment log shows the rolling update sequence (started, new container
  healthy, drain wait, completed).
- `/api/health` `workerId` changes once; exactly one active background lease; no
  duplicate AthenIQ routine trigger; no duplicate off-site backup run.
- Memory stays within the host limit; the old container exits within the grace
  period.
- Deploy a deliberately failing image once: the health check fails, Coolify
  removes the new container, and the old container keeps serving.
- Rollback drill: restore the port mapping and point the forward back to 3001.

## Suggested order

1. Forward retry, pre-pull timer and single publish (live on i1 since 2026-12-27):
   smaller gap, no architecture change.
2. Add `deploy/healthcheck.mjs` and the standby/lease mode behind a flag; test
   with two containers locally or with Compose.
3. Proxy on i1 (free ports) and verify routing while the port mapping still
   exists.
4. Maintenance window: switch the forward to the proxy port, remove the port
   mapping, deploy once (stop then start), then deploy again with the rolling
   path enabled; run the validation checklist.
5. Keep the pre-pull timer and forward retry for restarts, proxy restarts and a
   single-container fallback.
