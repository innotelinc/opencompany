# Operations

## Process model

| Process | Command | Must run for |
|---|---|---|
| Web + API | `npm start` (after `npm run build`) or `npm run dev` | Owner UI, decisions, previews |
| Worker | `npm run worker` | Any work to advance |

Both share `.data/opencompany.db` (SQLite WAL). Closing the browser does not stop
the worker. Stop the worker with `Ctrl+C`; it finishes the current tick and exits.

Health: `GET /api/health` reports company, backend, live-model status and worker
heartbeat. The sidebar shows “Worker alive/offline”; a heartbeat older than 20s is
offline.

## Environment

Copy `.env.example` to `.env`. Secrets belong in the server environment only.

| Variable | Default | Notes |
|---|---|---|
| `OPENCOMPANY_DB` | `.data/opencompany.db` | SQLite file |
| `OPENCOMPANY_DATA_DIR` | `.data` | Workspaces, artifacts, deployments |
| `OPENCOMPANY_OWNER_EMAIL` | demo owner | Seeded owner identity |
| `OPENCOMPANY_COMPANY_SLUG` | `northwind-studio` | Company resolved by the session |
| `OPENCOMPANY_AGENT_BACKEND` | `deterministic` | `llm` for live agent work |
| `OPENAI_API_KEY` / `OPENAI_BASE_URL` / `OPENCOMPANY_MODEL` | — | OpenAI-compatible provider |
| `OPENCOMPANY_ANNUAL_BUDGET_CENTS` | 100000 | Yearly budget; measured monthly, adjusted quarterly. Recorded, never enforced |
| `OPENCOMPANY_MAX_DELEGATION_DEPTH` | 3 | |
| `OPENCOMPANY_MAX_REVIEW_ROUNDS` | 2 | |
| `OPENCOMPANY_MAX_ATTEMPTS` | 2 | Per task |
| `OPENCOMPANY_RUN_TIMEOUT_SECONDS` | 600 | Wall clock per run |
| `OPENCOMPANY_RUN_LEASE_SECONDS` | 120 | Worker lease |
| `OPENCOMPANY_BROWSER_ENABLED` | 0 | Requires Playwright + Chromium |
| `OPENCOMPANY_STANDBY_MODE` | 0 | `1` in Coolify: web starts first and the worker and schedulers start only while the container holds the `background_owner` lease (rolling updates, see `docs/ROLLING-UPDATES.md`) |
| `OPENCOMPANY_BACKUP_KEEP` | 14 | How many database backups `npm run db:backup` keeps |
| `OPENCO_PUBLIC_URL` | `https://opencompany.innotel.site` | Address the browser uses; redirects use it because the request arrives from the proxy as an internal host |
| `AUTHENTIK_ISSUER_URL` / `AUTHENTIK_CLIENT_ID` / `AUTHENTIK_CLIENT_SECRET` | `https://auth.innotel.us/application/o/openco/` / `openco` / — | Set all three to sign in through Authentik at auth.innotel.us; the console's own password then answers 403 |
| `OPENCO_SSO_ALLOWED_EMAILS` | owner, `admin@innotel.us`, `dhunter@innotel.us` | Comma-separated identities Authentik may present beyond the owner member's own address; `*` accepts any Authentik-verified identity |
| `OPENMAUS_CONTROL_TOKEN` | — | Bearer token OpenMaus bots use for `/api/mcp` and `/api/openmaus/control` |
| `OPENCOMPANY_OPENMAUS_ROOT` | auto (`1` when openmaus backend or token) | `0` disables the OpenMaus root controller grant |
| `OPENCOMPANY_TTS_PROVIDER` / `OPENCOMPANY_TTS_MODEL` / `OPENCOMPANY_TTS_URL` | `auto` | `telno` (Telno Echo studio), `deepgram`, `speaches`, `chatterbox` or `whispercpp`; falls back to browser speech |
| `OPENCOMPANY_TELNO_API_KEY` / `OPENCOMPANY_TELNO_TTS_URL` / `OPENCOMPANY_TTS_VOICE` / `OPENCOMPANY_TELNO_TIMEOUT_MS` | — / `https://echo.innotel.tech` / first Echo voice / 300000 | Telno Echo API key, address, voice id and generation timeout |
| `OPENCOMPANY_DEEPGRAM_MODEL` / `DEEPGRAM_API_KEY` | `aura-2-orion-en` / — | Deepgram Aura-2 voice through the gateway or a direct key |
| `OPENCOMPANY_STT_PROVIDER` / `OPENCOMPANY_STT_URL` / `OPENCOMPANY_STT_MODEL` | `speaches` / — / `Systran/faster-whisper-base` | Speech recognition server |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` / `SMTP_USER` / `SMTP_PASS` / `SMTP_FROM` | — / 587 / 0 / — / — / — | Estate SMTP relay for approval escalation and approved email actions |
| `OPENCOMPANY_DEPLOY_PROVIDER` | `none` | `coolify` publishes approved deliverables as read-only share links on the Coolify-hosted application; `vercel` uploads files through Vercel's REST API |

Budget and plan policies live in the `policies` table (visible in
Administration) and are enforced at dispatch, not in the UI.

## First run

```bash
npm install
cp .env.example .env
npm run db:migrate
npm run db:seed
npm run build && npm start      # terminal 1
npm run worker                  # terminal 2
```

Reset demo data (stop both processes first for a full wipe):

```bash
npm run db:reset
```

`db:reset` truncates tables in place rather than deleting the database file, so a
stale Windows reader cannot block it with `EPERM`. Remove `.data/workspaces` and
`.data/deliverables` manually if you want a completely clean filesystem.

## Docker deployment (including a LAN server)

```bash
docker compose up -d --build
docker compose logs -f worker
```

Compose runs two containers from one image against a shared `opencompany-data`
volume: `web` on port 3000 and `worker`. `db:migrate` and `db:seed` run before the
web process; the worker seeds only if the company is missing.

For a remote host such as a LAN server, copy the project, create `.env` there
with the real provider key, then run the same commands. Do not expose port 3000
publicly without adding authentication: this version has a single owner resolved
from server configuration.

## Reference deployment (LAN server)

A working instance is installed at **http://192.168.1.51:3000** on the Ubuntu
26.04 host `i1` (public: https://opencompany.innotel.site):

| Item | Value |
|---|---|
| Code | `/opt/opencompany` (git checkout, auto-deploy timer polls `origin/main`) |
| Runtime | Node.js 24 (official tarball in `/usr/local`), `build-essential` for the SQLite native build |
| Services | `opencompany-web.service`, `opencompany-worker.service` (enabled, restart on failure) |
| Unit files | `deploy/*.service` in this repository |
| Data | `/opt/opencompany/.data` (SQLite WAL, workspaces, deliverables) |
| Deploy key | `/root/.ssh/opencompany_deploy_i1` (read-only GitHub deploy key "i1 auto-deploy") |
| Auto-deploy | `deploy/install-auto-deploy.sh`, `opencompany-autodeploy.timer` |
| Backend | `deterministic` — simulated work, no model key, no cost |

Update procedure from a workstation:

```bash
tar -czf .data/opencompany.tar.gz --exclude=node_modules --exclude=.next \
  --exclude=.data --exclude=.upstream --exclude=.git --exclude=.env .
scp .data/opencompany.tar.gz root@192.168.1.51:/tmp/
ssh root@192.168.1.51 \
  'tar -xzf /tmp/opencompany.tar.gz -C /opt/opencompany && cd /opt/opencompany \
   && npm ci && npm run build && npm run db:migrate && npm run db:seed \
   && systemctl restart opencompany-web opencompany-worker'
```

Health: `curl http://192.168.1.51:3000/api/health` should report `ok: true` and a
worker heartbeat younger than 20 seconds. Logs: `journalctl -u opencompany-web -f`
and `journalctl -u opencompany-worker -f`.

The console requires sign-in. Set the owner password before handing the host over
(see Signing in), and serve it over TLS so the password and the session cookie are
not on the wire in clear.

## Signing in

One human signs in: the company's owner, whose email is `OPENCOMPANY_OWNER_EMAIL`.
There is no self-service registration and no second role yet.

### Authentik single sign-on

With `AUTHENTIK_ISSUER_URL`, `AUTHENTIK_CLIENT_ID` and `AUTHENTIK_CLIENT_SECRET` set,
`/signin` offers only **Sign in with Authentik**: the password is typed at
`auth.innotel.us` (`https://auth.innotel.us/application/o/openco/`), and the
console's own password form and `POST /api/auth/signin` are closed with 403 — they are
not a second way in, and no environment variable reopens them. This applies in
Crewline mode too. Do not use `auth.cerulean.innotel.us`.

The round trip is authorization code + PKCE. The state, nonce and verifier live in a
short-lived `oc_sso` cookie, and the identity token's signature, issuer, audience,
expiry and nonce are all checked before a session exists. The identity is then matched
to the owner member: its email must be that member's address, or be listed in
`OPENCO_SSO_ALLOWED_EMAILS` while the company has exactly one human member. Anything
else gets “That identity is not allowed to open this console”. The default allows
the owner member's own address plus `admin@innotel.us` and `dhunter@innotel.us` (in
Crewline mode the owner member's address is `CREWLINE_ADMIN_EMAIL`, default
`owner@crewline.local`); set `OPENCO_SSO_ALLOWED_EMAILS=*` to accept any identity
Authentik has verified.

In Authentik at `auth.innotel.us`, the OAuth2 provider (slug `openco`, client id
`openco`) has to carry every public name's `/api/auth/sso/callback` as an
authorization redirect and the same `/signin` as a post-logout redirect — here
`https://opencompany.innotel.tech` and `https://opencompany.innotel.site` — with grant
types `authorization_code` and `refresh_token`. Sign-in and sign-out both return to
the name the browser used; `OPENCO_PUBLIC_URL` is the fallback when the request did
not arrive through the proxy.

Signing out — the sidebar button, `GET /api/auth/signout`, or revoking this browser in
Administration — deletes the local session **and** sends the browser to Authentik's
end-session endpoint with the identity token that opened it, so the next sign-in asks
for the password again. If Authentik cannot be reached the local session still ends and
the browser lands on `/signin`.

### OpenMaus control and root access

OpenMausBot controls OPENco. through `POST /api/mcp` (Streamable HTTP MCP,
`Authorization: Bearer <OPENMAUS_CONTROL_TOKEN>`) or `POST /api/openmaus/control`
(same bearer). Set `OPENMAUS_CONTROL_TOKEN` to a long random value in the server
environment. In OpenMausBot: **Plugins → MCP servers → Add server → Connect to a
URL**, address `https://opencompany.innotel.site/api/mcp`, header `Authorization`
`Bearer <token>`.

The OpenMausBot source is pinned as the `bots/openmausbot/upstream` submodule
(`git submodule update --init --depth 1 bots/openmausbot/upstream`). The app speaks
its public harness API, so the bot server still runs the published image and this
repo builds only the OpenCompany web and worker image.

The `OpenMaus` employee is the root controller: authority `root`, all tools,
`host_control` autonomy, unlimited standing approval and automatic plan approval.
`npm run openmaus:root` applies the grant; the worker also applies it on start when
the OpenMaus backend or a control token is set. `opencompany_root` action `exec`
runs a shell command from the host root as the service user (root inside the
deployment container); provider secrets are withheld. The emergency stop and pause
still win over root.

### When Authentik is unavailable

While single sign-on is configured the console's own password is closed: `/signin`
offers only **Sign in with Authentik**, and `POST /api/auth/signin` answers 403.
There is no switch that reopens the password form. If Authentik is down and the
console has to be reached, mint one short-lived session inside the running
container with the break-glass command under “Testing when password sign-in is
closed”, use it for what the outage needs, and delete it afterwards.

### Testing when password sign-in is closed

Sometimes password sign-in is closed because single sign-on is configured, but the
browser is still needed, for example to click through the owner's own panels.
Signing in through Authentik needs a person at the IdP, so a tester can instead get
one short-lived session row directly. This writes to the database and bypasses SSO,
so treat it as break-glass: use it for a test, delete the session afterwards, and
do not leave it in place.

A script does it, so the row is correctly hashed and expires on its own:

```sh
OPENCO_MEMBER_EMAIL=dhunter@innotel.us npm run auth:temp-session -- --break-glass --ttl-minutes 15
```

The command refuses to run without `--break-glass`. The flag is the deliberate
opt-in, so it cannot mint a session unless the caller asks for it by name. It
prints one token. Put that value in the `oc_session` cookie of a browser, or sign
in with a client that can set a cookie. The session expires after 15 minutes by
default; pass `--ttl-minutes 1..60` to change that. To end it early, run the same
command with `--break-glass` and the session id it printed:

```sh
OPENCO_MEMBER_EMAIL=dhunter@innotel.us npm run auth:temp-session -- --break-glass --delete sess_tmp_...
```

The row is scoped to one company, and the database keeps only the token's SHA-256.
Each run prints a fresh token, so copy it at once and do not paste it into a ticket.
Nothing is logged by the script.

If the database is opened by hand instead, insert into `auth_sessions` with a
SHA-256 of the token and an `expires_at` inside the window, and delete the row
afterwards — the app checks that hash and the expiry, so a raw token or a missing
expiry will not sign in.

This path does not use a password and works while SSO is configured. That is why
it stays break-glass: anyone who can reach the server shell can mint a session for
any member without knowing a password.

### The console's own password

Without the three Authentik values — local development, a standalone install — the
form is the way in. While signed in, Administration → Password changes it: it asks for the current
password, refuses one under 10 characters, and signs other browsers out while keeping
the one you typed it in. To set or reset it without signing in — the first time, or
after a lockout — use the server:

```
npm run auth:password -- owner@example.com                  # prompts for the password
npm run auth:password -- owner@example.com --password-file /root/pw   # or from a file
```

Either way only a salted scrypt hash is stored, never the password, and other
sessions are revoked. Seeding creates the owner without a password, so a fresh
database cannot be signed into until one of these is used.

A session is a random 32-byte token in an `HttpOnly`, `SameSite=Lax` cookie, valid for
30 days, and the database keeps only its SHA-256. Signing out deletes the row. Every
page redirects to `/signin` without one, every API route answers 401, and any
state-changing request from another origin is refused with 403 — including sign-in.
Failed sign-ins are counted per address and email; after five in fifteen minutes the
account's address is answered 429 until the window passes.

`/api/health`, `/api/public-site/health`, `/site`, `/share/<token>`, `/signin` and the
phone-alert files (`/manifest.webmanifest`, `/sw.js`, `/icon.svg`) stay reachable
without a session, because monitors, clients and the public site need them.

## Off-site backups

Set these variables to turn on scheduled off-site backups. Use ONYX as
the off-site store: its S3-compatible endpoint is
`https://storage.onyx.innotel.us`. The container entrypoint starts
`scripts/backup-scheduler.ts` beside the web app and worker when the endpoint
or bucket is set. The entrypoint restarts the worker or the scheduler 10 seconds
after either exits. Each cycle creates
a local SQLite backup, streams it to the S3-compatible bucket, downloads that
uploaded copy into a temporary folder, checks its size and SHA-256 against the
local backup, runs the restore path against a temporary database, reads the
`companies` table, and prunes old remote backups. The uploaded copy is never
pruned in its own cycle, and an incomplete bucket listing stops pruning instead
of guessing. A lock file (`.data/backups/offsite.lock`) keeps the scheduler and
a manual `npm run db:backup:offsite` from running at the same time; a lock from
a dead process, or older than an hour, is taken over. A failed backup, upload or
restore test is logged and retried after `OPENCOMPANY_BACKUP_RETRY_MINUTES`,
even when the last success is recent. A prune or state-write error is logged as
a warning and does not count as a failed backup. The last attempt, success and
warning details live in `.data/backups/offsite-state.json`.

Administration → Backups shows the database size, local copies and the off-site
state, with buttons to run a local backup, restore-test the newest local backup,
download a local copy, or run an off-site cycle now. The same actions are at
`GET`/`POST /api/backups`, and `GET /api/backups/<name>` downloads one local copy.
Every backup action takes the same lock as the scheduled cycle, so a manual
action cannot delete a backup that a cycle is uploading or verifying, and every
outcome (success, refusal or failure) is written to the audit trail. The
off-site action answers 202 when the cycle is still running after 20 seconds and
finishes in the background, so a large database cannot outlast a proxy timeout.
`/api/health` reports `backups.offsiteConfigured` and `backups.configError` (when
the setup is incomplete) to any caller and the newest off-site success, error and
warning to a signed-in owner.

| Variable | Default | Notes |
|---|---|---|
| `OPENCOMPANY_BACKUP_S3_ENDPOINT` | — | S3-compatible endpoint URL; set with bucket and keys to turn the feature on. ONYX's endpoint is `https://storage.onyx.innotel.us` |
| `OPENCOMPANY_BACKUP_S3_BUCKET` | — | Bucket that stores the backups |
| `OPENCOMPANY_BACKUP_S3_REGION` | `us-east-1` | Signing region; the provider's value |
| `OPENCOMPANY_BACKUP_S3_ACCESS_KEY_ID` / `OPENCOMPANY_BACKUP_S3_SECRET_ACCESS_KEY` | — | Server-side credentials only |
| `OPENCOMPANY_BACKUP_S3_PREFIX` | `opencompany/` | Key prefix inside the bucket |
| `OPENCOMPANY_BACKUP_S3_PATH_STYLE` | `1` | `1` uses path-style URLs; `0` uses virtual-host bucket URLs |
| `OPENCOMPANY_BACKUP_S3_KEEP` | 30 | How many remote backups stay |
| `OPENCOMPANY_BACKUP_S3_TIMEOUT_MS` | `120000` | Per-request timeout in milliseconds for uploads, downloads and bucket calls |
| `OPENCOMPANY_BACKUP_SCHEDULE_HOURS` | 24 | Hours between successful cycles |
| `OPENCOMPANY_BACKUP_RETRY_MINUTES` | 15 | Wait after a failed cycle |
| `OPENCOMPANY_BACKUP_KEEP` | 14 | Local backups kept in `.data/backups` |

The Coolify image entrypoint starts the scheduler automatically. On a bare-metal
or Compose install, run `npx tsx scripts/backup-scheduler.ts` as a service, or
schedule `npm run db:backup:offsite` with cron. Run one cycle by hand with
`npm run db:backup:offsite`. The backup contains the SQLite database only;
workspace artifacts stay on the host. To restore an
off-site copy: download the newest `.db` from the bucket, stop the web app and
worker, run `npm run db:restore -- --file <downloaded.db> --confirm`, then start
them again.

## Recovery and incidents

- **Backups**: `npm run db:backup` writes a consistent copy into
  `.data/backups/opencompany-<timestamp>.db` while the app runs and keeps the
  newest 14 (`--keep N` or `OPENCOMPANY_BACKUP_KEEP` changes that). The owner can
  download a local copy from Administration → Backups (`GET /api/backups/<name>`).
  Restore with `npm run db:restore -- --file <backup.db> --confirm` after stopping
  the web app and worker; the script checks the file first and saves the current
  database beside it as `.pre-restore-<stamp>.bak`. The scheduled off-site copy
  and restore test are in “Off-site backups” above.
- **Interrupted work**: leave the worker running; expired leases are recovered on
  the next tick, marked `interrupted`, and retried within the task's attempt
  budget. Nothing resumes mid-flight.
- **Emergency stop**: Boardroom → Emergency stop, or
  `POST /api/company {"action":"halt"}`. New dispatch stops immediately and
  queued/running runs get a cancellation flag. Already-executing external effects
  cannot be recalled; the response says so.
- **Uncertain external action**: an action stuck in `executing` for five minutes
  becomes `uncertain` and is never auto-retried. Inspect the provider, then create
  a new decision if the effect is needed.
- **Provider down**: runs fail with `Provider unavailable: …`, the task is blocked
  with that reason, and nothing is reported as successful.
- **Human takeover**: Computers → Take control. The agent stops before its next
  action; the lock expires after 15 minutes or can be released.
- **Budget**: there is no exhausted state and nothing blocks on spend. The yearly
  figure is recorded history, measured monthly and reviewed quarterly with
  `budget.annual_limit_cents`; only the owner changes it.

## Security checklist before real use

1. Put TLS in front of the app, and rotate the owner password with
   `npm run auth:password -- <email>` (which also signs other browsers out).
2. Run the worker in a container with resource and network limits.
3. Use a secret manager for provider keys; rotate them outside the repo.
4. Set a realistic yearly budget. It is measured monthly and reviewed quarterly on performance; it never stops work.
5. Keep `.data` out of version control and back it up (database + artifacts).
6. Review `docs/LICENSING.md` before changing CopilotKit Intelligence or paid provider terms.

## Live model backend (OpenAI-compatible gateway)

`OPENCOMPANY_AGENT_BACKEND=llm` promotes every employee to live work; an employee
pinned to `llm` stays live even in deterministic mode. The endpoint, key and model
come from `OPENAI_BASE_URL`, `OPENAI_API_KEY` and `OPENCOMPANY_MODEL`. Nothing about
the model is hard-coded, so any OpenAI-compatible gateway works.

## Owner chat on CopilotKit Intelligence

Set `INTELLIGENCE_API_URL`, `INTELLIGENCE_GATEWAY_WS_URL` and
`CPK_INTELLIGENCE_API_KEY` (optionally `COPILOTKIT_INTELLIGENCE_AGENT_ID`) to run
the owner chat on the self-hosted Intelligence v2 runtime. `POST /api/copilotkit`
then authenticates the owner session and delegates to `createCopilotRuntimeHandler`
in single-route mode; the `opencompany` agent still asks the OpenMaus root
controller first and falls back to the gateway model. Clear any of the three
values to return to the local runtime. Check `GET /api/integrations/status`
(`intelligence.configured`) after a deploy. The chat route checks
`/api/entitlements/runtime` (cached for a minute) before it uses the v2 runtime;
if the self-hosted license is expired the entitlements are degraded, the owner
chat falls back to the local runtime, and the Intelligence thread and memory
features stay unavailable until the license is renewed.

This installation was verified against the Innotel gateway
(`https://gateway.innotel.us/v1`) with a key issued by the OmniRoute management API
on `192.168.1.71`. The key is only ever in `.env` (mode 600) and never reaches the
browser or the logs. Live runs record real token counts in `task_runs`; approvals,
budget reservations, required checks and independent review run exactly as they do
in deterministic mode.

The gateway retires routes without notice. Its old `agy/…` antigravity models were
removed once their OAuth connections expired, and a run pinned to one answers 401
`invalid_api_key` forever. Two rules follow from that:

- **No stale defaults.** `OPENCOMPANY_MODEL_FALLBACKS` is empty unless an operator
  names real models. The old `agy/…` defaults were removed from the code.
- **A rejected credential is not a cooldown.** Rate limits and 5xx answers cool the
  provider and dispatch waits out the window. A 401/403, an invalid key or a model
  the gateway no longer serves records `provider.needs_attention` instead: no
  cooldown is written and dispatch holds until the owner chooses a working model.

Choose one from the gateway's live catalogue in **Administration → Model provider**.
The picker reads `/v1/models`, lists chat providers only, and stores the choice as
the `provider.model` policy; the next run uses it without a redeploy. Saving clears
the attention state. A provider/model saved are also shown on the dashboard banner
while dispatch is held.

`/v1/models` is a catalogue, not a health check: it still lists routes whose
credential expired (a one-token call answers 404 `model_not_found`), whose account
is out of quota (429) and whose bridge was never configured (503). **Check
availability** asks each provider for one token (three sampled routes each), caches
the answers in the `provider.model_health` policy for ten minutes, and the picker
then drops the providers that answered 404/503 at every sampled route. Quota and
credit answers keep the route and are labelled instead, because those windows
reset on their own. Saving a model probes it first: 404/503 is refused, 429/401/402
is saved with the warning, so the owner sees the real reason rather than a silent
fault loop. Dispatch applies the same answers: a route a check proved gone is
skipped while the answer is fresh, so a run moves to the next configured model
instead of spending its first request on a 404. If every route is gone the run
still tries them, so the gateway's own answer is what the owner sees.

If a live deliverable fails its checks it becomes `blocked` with the failing check
name and is never silently accepted. Retry it after fixing the prompt or input with
`npx tsx scripts/retry-blocked.ts`; the owner can approve the newest proposed plan
with `npx tsx scripts/approve-plan.ts`.

### Changing a policy from the shell

Policy changes made in the app record their own audit entry. When one has to be made
straight from the shell — retiring a legacy row, correcting a value — use
`npm run policy` so the change and its entry are written together in one transaction:

```
npm run policy -- list [<substring>]
npm run policy -- set budget.annual_limit_cents 1200000 --note "owner's yearly budget"
npm run policy -- remove budget.monthly_limit_cents --note "retired; yearly budget replaces it"
```

Values are parsed as JSON when they can be (numbers, `true`/`false`, objects) and kept
as strings otherwise. Each set or remove writes a `policy.updated` activity event with
the old and new value, attributed to `system`, so a direct database edit never drops
out of the history. Removing a key that is not set writes nothing.

## HTTP API

Everything the console does goes through routes under `/api`, and they are usable
from a shell or a monitor as well as from the browser. Successful responses are
`{"ok":true, …}` — the deployment feed and the deliverable preview return their own
bodies instead; failures are `{"ok":false,"error":"…"}` with a status of 400 for a
validation problem, 404 for something not in this company, 409 when a decision was
already decided, 500 for an unexpected error, and 503 for health when the database
cannot be opened. Bodies are read as JSON; a body that does not parse is treated as
empty, so the field validation reports what is missing, and a body larger than
1 MB answers 413.

### Who a request is

A request is whoever holds the session cookie. Each route calls `await getSession()`,
which reads the `oc_session` token, resolves it to a human member and company in the
database, and filters every query by that company id — never by a header or body.
Without a live session the call throws and the route answers 401; pages redirect to
`/signin`. State-changing requests from another origin are refused with 403 by the
proxy (`src/proxy.ts`), so the cookie alone is not enough to drive the API from a
third-party page. The only routes reachable signed out are `/api/health` and `/api/public-site/health` (plus `/site`, `/share/<token>` and the sign-in endpoints).

### Reading

| route | returns |
| --- | --- |
| `GET /api/health` | database reachable, company slug, agent backend, whether a live model is configured, worker heartbeat, backup status, provider health. 503 with a `hint` when the database is not seeded. |
| `GET /api/live` | the cheap snapshot the live strip polls: `halted`, worker, counts of employees/working/open/running/completed/blocked, and the 8 newest activity rows in compact form. |
| `GET /api/activity` | the activity trail plus `runEvents`, `worker` and `halted`. Paging is below. |
| `GET /api/budget` | `annualLimitCents`, the monthly and quarterly pace, spend recorded this month and quarter, committed/estimated/recorded/verified cents, and model tokens. |
| `GET /api/backups` | local backup copies with their sizes and times, the database size, and the off-site backup settings and state (never credentials). |
| `GET /api/backups/<name>` | download one local backup file as an attachment (owner only). The name is looked up in the backup folder listing; an unknown name answers 404. The download is audited. |
| `GET /api/goals`, `GET /api/employees`, `GET /api/tasks` | the goals, the roster with departments, and every task. |
| `GET /api/autonomy` | the owner's standing approval, or null. |
| `GET /api/deployments` | this host's deployments, newest first, `no-store`. |
| `GET /api/public-site/health` | whether the public site answers right now — unauthenticated and deliberately thin, 200 or 503. `HEAD` is the same answer from the last recorded probe without making a request. |
| `GET /api/preview/<deliverableId>/<path>` | one file from the latest version of a deliverable, from inside the artifact directory, with a restrictive CSP and `private, no-store`. A private preview, not a deployment. |
| `GET /api/search?q=` | one text search across this company's tasks, goals, projects, deliverables, knowledge, decisions, people and audit trail. Queries under two characters return a hint instead of results. |
| `GET /api/activity/export` | download the company audit trail as an attachment, oldest first. `?format=csv` (default) or `json`; optional `from` and `to` ISO timestamps, `type` (exact) and `prefix` (e.g. `assistant.`). Capped at 50,000 rows; the JSON body says `truncated` when the cap is reached. CSV cells that start like a spreadsheet formula are prefixed with a quote. |

### Writing

| route | body |
| --- | --- |
| `POST /api/brief` | `title`, `brief`, `requirements`, optional `budgetCents` — the owner brief that becomes a goal, a CEO plan and tasks. All three strings are required. |
| `POST /api/company` | `action`: `halt` or `resume` (emergency stop), `update` (`name`, `mission`, `operatingPrinciples`), `department.create` (`name`, `charter`), `department.rename` (`departmentId`, `name`), `position.save` (`key`, `alias`, …), `position.reset` (`key`), `employee.title` (`employeeId`, `title`). |
| `POST /api/employees` | `name`, `title`; optional `roleInstructions`, `departmentId`, `managerId`, `backend` (`deterministic`, `llm` or `openmaus`), `allowedTools`, `authority`, `spendLimitCents` (default 100000 cents = $1,000; editable, clamped to 0–100000000). |
| `POST /api/employees/<id>` | `action`: `pause`, `resume`, `fire` with an optional `reason`, or `spend_limit` with `spendLimitCents` to edit the employee's spending limit. Firing terminates the person and removes them from the company; their open tasks are handed to their manager, otherwise the CEO, rather than cancelled. |
| `POST /api/share` | `deliverableId`, optional `label` and `expiresInDays` (1–365). Creates a read-only client link to the newest passing version. `DELETE /api/share` with `id` revokes it; `GET` lists links. Only a hash of the token is stored, and the link is shown once. |
| `POST /api/public-site/active` | `versionId` pins a public-site version that passed its checks (safe rollback); `{"action":"latest"}` clears the pin and serves the newest passing version again. |
| `GET /api/digest` | Preview the daily owner digest built from recorded tasks, decisions, spend and team state. |
| `POST /api/digest` | `{"action":"send"}` emails the digest to the owner through the configured SMTP relay. |
| `POST /api/tasks` | `title`, `employeeId`; optional `description`, `acceptanceCriteria`, `projectId`, `priority` (whole number 1–100; lower runs first, default 50), `dueAt` (date `YYYY-MM-DD` or ISO timestamp) — work assigned by hand. The worker queue orders by priority, then the nearest due date, then oldest. |
| `POST /api/tasks/<id>` | `action`: `cancel`, `retry`, or `reassign` with `employeeId`. |
| `POST /api/goals` | `title`, optional `description`, `budgetCents`. `PATCH /api/goals/<id>` accepts `title`, `description`, `budgetCents`, `status`; `DELETE /api/goals/<id>` removes it. |
| `POST /api/knowledge` | `action`: `edit` or `delete` with `id`; otherwise a create with `title`, `body`, `accessScope` (`company`, `department`, `private`), `departmentId`, `ownerEmployeeId`. |
| `POST /api/routines` | Create: `name`, `instructions`, `employeeId`, optional `intervalMinutes` (default 1440). Manage one existing routine with `action` and `id`: `pause`, `resume`, `run_now` (enable first; the worker starts it on its next tick, or skips while the last pass is open), or `delete` (past passes and their tasks stay). Every change is audited. `GET` lists routines. |
| `POST /api/decisions/<id>` | `action`: `approve`, `reject`, or `revise` with `note`; `approve` may carry `actionDetails`, which must match the proposal or the approval is refused (409). |
| `POST /api/autonomy` | `action`: `grant` with `kinds` and optional `note`, or `revoke` — the owner's standing approval, stored as policy so it survives restarts. |
| `POST /api/budget` | `annualBudgetCents` (whole cents; `0` removes the budget). The older `monthlyLimitCents` is still accepted and read as twelve months. |
| `POST /api/backups` | `action`: `local` writes a local backup and prunes old ones, `verify` restore-tests the newest local backup, `offsite` runs one full off-site cycle now. Answers 409 when another backup action or cycle is running or off-site backups are not configured, 404 when `verify` finds no local backup, and 502 when the bucket fails. `offsite` answers 202 when the cycle is still running after 20 seconds; every outcome is audited. |
| `POST /api/computers/<employeeId>` | `action`: `takeover`, `release`, or `autonomy` with `mode` `guarded`, `yolo` or `host_control`, optional `reason`. |
| `PATCH /api/projects/<id>` | `goalId` — which goal a project serves, or null. |
| `POST /api/deployments` | `commit` (7–40 hex), `phase` `start` or `finish`, optional `source`, `status`, `detail` — what `scripts/deploy.sh` posts so a deploy appears in the console while it runs. |
| `POST /api/assistant` | owner actions from the CopilotKit chat, in two steps: `{ action, args }` returns a summary and a short-lived, single-use confirmation token; the same action and args with `confirmationToken` run once and are audited. Refuses changed args, expired or reused tokens and other owners. |
| `POST /api/copilotkit` | the owner chat, routed to the OpenMaus controller (Dean) and the OpenCompany MCP tools, with the live gateway model as fallback. Answers 503 with an explanation when neither OpenMausBot nor a model key is configured; the forms and decision buttons do not need one. |

### Paging the activity trail

`GET /api/activity` returns the activity, newest first, in the shape the Activity
panel renders: each row has `byline` ("5m ago · system") and `text`, and a policy
change also carries `policy` with `key`, `from`, `to` and `note` — the same formatted
values shown on the page.

Page size is `?limit=`, 1–500, default 40. There are two ways to go further back:

| mode | request | when to use it |
| --- | --- | --- |
| cursor | `?limit=50&cursor=<nextCursor>` | Preferred. Events landing between calls cannot shift the window, so nothing repeats or is missed. |
| offset | `?limit=50&offset=50` | Simple, and fine for a quick look. The window moves as events land, so a long walk can repeat or skip a row. |

A page carries `nextCursor` while older history exists and `null` on the last page;
`nextOffset` is the offset equivalent and is `null` when paging by cursor. The cursor
is opaque — pass back exactly what you were given. Its readable form is
`?before=<ISO>&beforeId=<event id>`, matching the `nextBefore` and `nextBeforeId`
fields. Ordering is by `(created_at, id)`, so several events written in the same
millisecond cannot repeat or vanish.

```
curl -s 'https://opencompany.innotel.site/api/activity?limit=20'
curl -s 'https://opencompany.innotel.site/api/activity?limit=20&cursor=<nextCursor>'
curl -s 'https://opencompany.innotel.site/api/health'
```

Bad input comes back as a 400 with a reason: a `limit` outside 1–500, a negative
`offset`, a cursor this endpoint did not issue, or a `before` that is not an ISO
timestamp.

## Public site and browser sessions

The public face of the company is served, read-only and without an owner session, at
`/site` (and `/site/<asset>`). It renders the latest **check-passing** version of the
`OPENco. public site` deliverable. Before such a version exists it returns a
"being built" page, and an unapproved or failed version is never exposed. The owner
can pin an older checked version from **Deliverables** (stored as the
`public_site.active_version_id` policy); clearing the pin serves the newest passing
version again.

Each deploy also syncs `/site` to the source site in `src/lib/public-site`. The
`prestart` hook runs the checked publish once before `npm start`, inside the Docker
entrypoint. When the served version already matches the source, no new version is
written. When the source differs, a new checked version is published and any older
pin is released so the deployed source is live. The container entrypoint does not run
the publish itself, so a container start runs it once and `next start` begins sooner.

Read-only client links open the same checked files under `/share/<token>/`. They can
be given a label and an expiry of 1–365 days, are listed and revoked from the same
panel, and stop working immediately on expiry or revocation.

`scripts/public-site.ts` seeds the `Public Site Developer` employee, the public-site
brief, the recurring `Public site: improvement pass` routine and the employee's
computer. The routine is work, not a plan, so it does not wait for a plan approval;
its deliverable still has to pass the automated checks, and the standard independent
review task is created for it. The newest version that passed its checks is what
`/site` serves; nothing is published anywhere else.

The reviewed React source in `src/lib/public-site` is the single source of truth.
Any public-site task renders those source files on the server; files a backend or
model writes for the site are ignored. When the newest checked version already
matches the source, a routine pass is recorded against that version without creating
a duplicate. A drifted or failed version is replaced by a fresh checked source
version, so the hourly pass cannot overwrite the reviewed site.

`.github/workflows/public-site-live.yml` runs `npm run test:live` every 30 minutes
against the deployed site. The browser check covers the desktop and phone layouts,
the colour switch, the phone menu, the contact mailto button, the CSP header and
console errors, so a regression fails the workflow without a manual look. It reads
`PUBLIC_SITE_CHECK_URL` (default `https://opencompany.innotel.site/site`) and the
`PLAYWRIGHT_CHROMIUM_EXECUTABLE` override for a local browser.

Browser steps are optional: install Playwright and Chromium (`npm i -D playwright &&
npx playwright install chromium`) and set `OPENCOMPANY_BROWSER_ENABLED=1`. Browsers
launch inside the employee workspace only. The local install was verified by
launching Chromium and rendering a page; the server deploy currently has
`OPENCOMPANY_BROWSER_ENABLED=0` because no Chromium is installed there.

## Publishing

The company's own site is **served by this application** at `/site`, from the newest
version that passed its checks. A pass therefore publishes nothing externally: it
records `site.published` and the version is live.

### Coolify is the deployment centre

Coolify owns the running copy of this application. It is configured with exactly one
application — one uuid, one public domain, one data volume — and Administration →
Deployments shows its status, its domain and an **Update in place** button. An update
asks Coolify to rebuild that same application: the running container is replaced by
the new one, the domain and the `.data` volume do not change, and the site is never
served from two copies at once. Nothing in this repository creates, clones or deletes
a Coolify application; a second application with its own database behind the same
domain is what went wrong here before.

The application builds from the public GitHub repository `innotelinc/opencompany`,
branch `main`: a push to `main` there delivers the repository webhook and deploys it.
The copy at `git.innotel.us` is a mirror, not a second source — it is not what this
application builds from, and a push to it deploys nothing.

```sh
COOLIFY_BASE_URL=http://192.168.1.85:8000    # no trailing slash
COOLIFY_TOKEN=…                              # server-side only
COOLIFY_APP_UUID=…                           # the application uuid, not its name
COOLIFY_APP_NAME=opencompany                 # label in the console
OPENCOMPANY_DEPLOY_PROVIDER=coolify          # Coolify owns the running copy
```

That address is the `coolify` container on 192.168.1.85, which is the console behind
`deploy.innotel.us` and the only installation that deploys — its queue holds every
build since 2026-11-20. A second Coolify (4.7.6, on the i2 host, publishing port
8000) carried the same application uuid and domain but had not deployed since
2026-11-18; it was stopped on 2026-11-20 after its database was dumped to
`/root/oc-coolifyA-20261120T051159Z.sql.gz`, so one installation owns the records and
nobody can rebuild the app from stale configuration.

The application's own copy of that address has to be the same URL, because it reaches
the container as plain environment at deploy time: Coolify keeps it encrypted as the
`COOLIFY_BASE_URL` variable, and a value of `http://127.0.0.1:8000` makes the console's
deploy action call the container itself instead of the panel.

`POST /api/deployments/update` queues the same rebuild for a script or a monitor. It
needs an owner session and returns the Coolify deployment uuid rather than waiting,
because the caller is usually the container being replaced;
`updateInPlace()` in `src/lib/engine/coolify.ts` is the waiting variant, for workers.

Only one host runs the application, and here it is i1 (192.168.1.51): the Coolify
console on 192.168.1.85 runs it as one container with the `opencompany-data` volume
and no published host port. Since 2026-12-27 the live path is Nginx Proxy Manager on
i4 (192.168.1.54), proxy host 390 for `opencompany.innotel.site`, which sends traffic
to `192.168.1.51:3000` (`opencompany-forward.service` on i1) and on to Coolify's
Traefik proxy on `127.0.0.1:80`; Traefik routes `Host: opencompany.innotel.site`
(domain `http://opencompany.innotel.site`) to the container on port 3000 over the
`coolify` Docker network. Coolify rolling updates are enabled, so a deploy starts
the new container beside the old one and removes the old one after the health check
and the 5 s drain. The forward retry and the pre-pull timer on i1 still cover a
proxy restart, a stop-then-start fallback or a rollback. That keeps one public
origin and one copy of the application. Host i2 (192.168.1.52) runs the
Telno/Dograh/MinIO stack and has no OpenCompany container or units. The NPM
config backup from before the switch is
`/data/nginx/proxy_host/390.conf.bak-oc3-20261227` in `npm-edge`.
`docs/ROLLING-UPDATES.md` records the cutover and the rollback.

The forward lives in this repository, so a rebuilt host gets the public path back:

```sh
bash deploy/install-forward.sh              # once, as root, from a checkout
# --take-over also stops legacy local web, worker and auto-deploy units
```

It installs `deploy/forward/opencompany-forward.mjs` as
`/usr/local/bin/opencompany-forward.mjs` and the unit as
`/etc/systemd/system/opencompany-forward.service` (default `FORWARD_PORT=3000`,
`FORWARD_HOST=127.0.0.1`, `FORWARD_TARGET_PORT=80`), restarts the service, and
proves `/api/health` answers through the forward. Without `--take-over` it never
stops a local application; if port 3000 is taken it fails and says so rather than
taking the site down. `FORWARD_HOST`, `FORWARD_TARGET_PORT` and `FORWARD_PORT`
override the destination and listen port. `FORWARD_CHECK_HOST` sets the Host header
of the post-install check; use `FORWARD_CHECK_HOST=opencompany.innotel.site` when
the target is Traefik, because Traefik routes by Host (a request without that
header gets its 404). While nothing listens on the target port (proxy restart or a
port-mapped rollback), every connect is refused.
The forward holds the client connection and retries the connect every 500 ms for
up to 30 s instead of closing at once (which the public front reports as 502 Bad
Gateway). A refused connect means the request was never sent, so the retry is safe
for every method, including POST. Once the upstream accepts the connection, an
error closes both sides and nothing is replayed. `FORWARD_RETRY_MS` (default 30000)
and `FORWARD_RETRY_INTERVAL_MS` (default 500) set the bound. The public front
(Nginx Proxy Manager on i4, 192.168.1.54) serves `opencompany.innotel.site` with
`proxy_read_timeout 90s` from NPM's `/etc/nginx/nginx.conf` and no per-host
override. That timeout limits the gap between reads, so the forward must send the
first response bytes within 90 s. Keep `FORWARD_RETRY_MS` at or below 60000; the
30 s default leaves room for those bytes. `FORWARD_BIND` sets the listen address
(default `0.0.0.0`). After a rebuild, this service is the
only thing between the public domain and the application, so check it first:

```sh
systemctl status opencompany-forward.service
journalctl -u opencompany-forward.service -n 30
curl -fsS -H 'Host: opencompany.innotel.site' http://127.0.0.1:3000/api/health
```

To update an existing install after a change to the forward, copy `deploy/forward/`
and `deploy/install-forward.sh` to i1 and run
`FORWARD_CHECK_HOST=opencompany.innotel.site bash deploy/install-forward.sh` as
root. It installs the new file, restarts the service and checks `/api/health`
through the forward; it does not stop the local application unless `--take-over`
is passed (i1's local units are already disabled).

As of 2026-12-27 i1 (192.168.1.51) runs the forward (`enabled` and `active` on
`0.0.0.0:3000` to `127.0.0.1:80`), Coolify's proxy `coolify-proxy` (Traefik) on
host ports 80, 443 and 8080, the pre-pull timer, and the Coolify application
container (`xhcfqbmdjqirmk04fe8bx2xk-…`, no host port, exposed port 3000 on the
`coolify` network). The public front reaches the application only through the
forward and Traefik. The old i1 checkout and its `.data` were removed on
2026-11-20; `/root/oc-data-backup` and the timestamped archive hold that database
and the `.env` it ran with, for the record.

The application uses Coolify rolling updates. In Coolify: Domains is
`http://opencompany.innotel.site` (HTTP-only Traefik router, no HTTPS redirect),
Ports Exposes is `3000`, Port Mappings is empty, healthcheck is enabled (type CMD,
`node /app/deploy/healthcheck.mjs`, 5 s interval, 5 s timeout, 24 retries, 30 s
start period; the image also has the same `HEALTHCHECK`), rolling update drain
time is 5 s, and `OPENCOMPANY_STANDBY_MODE=1` is set. With standby mode on, the
container runs web first and starts the worker, backup scheduler and AthenIQ
scheduler only while it holds the `background_owner` lease in the `leases` table
(20 s TTL, renewed every 5 s; the row is released by expiring it because
`leases.owner` is NOT NULL). The supervisor must be PID 1 (`exec node --import tsx
scripts/container-supervisor.ts`; do not wrap it in `npx`, which exits on SIGTERM
and skips the lease release). On SIGTERM it stops the background children in
parallel, releases the lease, stops web and exits; the other container starts the
background group on its next 2 s lease poll. If a container dies abruptly, the
other container takes over after the 20 s TTL.

```sh
curl -sS https://opencompany.innotel.site/api/health   # {"ok":true,…,"company":"northwind-studio"}
```

### Building the image without the deployment host

A deployment builds in Coolify, on whichever host Coolify runs. That host cannot be
given swap from inside the container, and its limits are the host's to set: `swapon`
refuses a file on this filesystem ("it appears to have holes") and `memory.swap.max`
is `0` and not writable, so a build that outgrows `memory.max` is killed as exit 137
and the deployment is left failed. Set the headroom on the host, never in the image:
`incus config set <container> limits.memory=8GiB`.

The image also caps its own compile — `NODE_OPTIONS=--max-old-space-size=1280` with
`experimental.cpus: 1`, `webpackBuildWorker` and `webpackMemoryOptimizations` in
`next.config.mjs` — which builds this application at a ~1.92 GB peak instead of the
2.01 GB that was being killed, so a smaller host can still deploy it.

`.github/workflows/build-image.yml` builds the same image on GitHub's runners and
pushes `ghcr.io/innotelinc/opencompany` (`sha` and `latest`) with a `gha` cache, so a
host need not compile at all: point the application's build pack at that image.

That workflow runs on every push to `main`; its first runs took 6m 8s and 3m 10s and
published `ghcr.io/innotelinc/opencompany:<full sha>` and `:latest`. The package is
publicly readable, so a host pulling it needs no registry credential — check with
`docker manifest inspect ghcr.io/innotelinc/opencompany:latest`.

To stop the host compiling, switch the application's build pack to **Docker Image**
(Coolify → the application → General → Build Pack → Docker Image) with image
`ghcr.io/innotelinc/opencompany` and tag `latest`, then deploy once. The API accepts
the same two fields, `docker_registry_image_name` and `docker_registry_image_tag`, on
`PATCH /api/v1/applications/{uuid}`, but its documented `build_pack` values do not
include the image pack, so the panel is the reliable way to switch. Because Coolify's
manual GitHub webhook excludes Docker-image applications, the image workflow calls
`POST /api/v1/deploy` on Coolify after pushing the image, using the
`COOLIFY_TOKEN` repository secret, and waits for the deployment to finish. After
that it requests `https://opencompany.innotel.site/api/health` up to 12 times
(10 seconds apart) and fails the workflow unless the answer is HTTP 200 with
`ok: true`; set the repository variable `PUBLIC_HEALTH_URL` to check another
address.

Because the deployment record lives on the Coolify host, a deployment from here is
confirmed by its effect: the `workerId` in `/api/health` names the running container
and changes when the container is replaced.

### Pre-pulling the image on the application host

Coolify replaces a port-mapped Docker Image application by stopping the old
container, pulling the image and starting the new one. The Next.js build layer is
about 171 MB and changes on each code deploy, so that pull is downtime. The helper
in `deploy/prepull/opencompany-prepull.sh` runs from a systemd timer on the
application host (i1) and keeps `ghcr.io/innotelinc/opencompany:latest` warm in the
host's Docker image store. Coolify's own pull then finds the layers already
present and the gap is just the container start. The helper never stops or
restarts a container and never prunes images. The workflow's read-only preflight
runs for about a minute between the image push and the Coolify deploy request,
which gives the timer time to pre-pull the new tag. The timer is installed on i1
(`opencompany-prepull.timer`, enabled and active since 2026-12-27).

Install it once, as root, on the host that runs the OpenCompany container (on i1;
check `docker ps --filter name=xhcfqbmdjqirmk04fe8bx2xk` there):

```sh
# from a checkout of this repository on the host, or copy deploy/ to the host first
bash deploy/install-prepull.sh
# optional: PREPULL_INTERVAL_SECONDS=15 PREPULL_IMAGE=ghcr.io/innotelinc/opencompany:latest
```

It installs `/usr/local/bin/opencompany-prepull`, runs it once right away, and
enables `opencompany-prepull.timer`, which asks Docker for the tag every 15 seconds
(`PREPULL_INTERVAL_SECONDS`, minimum 5). `PREPULL_IMAGE` in
`/etc/default/opencompany-prepull` overrides the image; keep it the same tag that
Coolify's application uses. The helper records the digest it last pulled in
`/var/lib/opencompany-prepull/latest-repo-digest` and logs only when the image
changes or a pull fails.

```sh
systemctl list-timers opencompany-prepull.timer
journalctl -u opencompany-prepull.service -n 30
cat /var/lib/opencompany-prepull/latest-repo-digest
```

A failed pull keeps the saved digest and the timer tries again on its next run. To
remove it:

```sh
systemctl disable --now opencompany-prepull.timer
rm -f /etc/systemd/system/opencompany-prepull.{service,timer} /usr/local/bin/opencompany-prepull /etc/default/opencompany-prepull
systemctl daemon-reload
rm -rf /var/lib/opencompany-prepull
```

Zero-gap deploys use Coolify rolling updates, live since 2026-12-27; see
`docs/ROLLING-UPDATES.md` for the setup, validation and rollback.

### The i1 copy was removed

The old checkout on i1 is gone as of 2026-11-20. Its database's newest row was
`2026-11-17T10:09:16Z` — the move itself — while the Coolify copy was already at
`2026-11-20T04:23Z`, so there was nothing to merge in either direction: the live
volume was ahead in every table. What remains of that checkout on i1 is these
records:

```sh
/root/oc-duplicate-20261120T045645Z.tar.gz   # .data and .env as they were, mode 600
/root/oc-duplicate-20261120T045645Z.commit   # the checkout's HEAD (5edc650)
/root/oc-data-backup                          # the pre-move database and its .env
```

`opencompany-forward.service` stays enabled and active, forwarding to the local
Traefik proxy on `127.0.0.1:80` on the same host. Its `/api/health` (with
`Host: opencompany.innotel.site`) reports the same `workerId` as the public domain,
which is how one copy is verified rather than assumed: two processes would never
share that value. Rolling back to an i1-checkout deployment would mean restoring
the archive and re-creating the units, because the archive is the record now, not a
second deployment.

When the application ran on i2, Coolify's own Traefik could not start there because
oauth2-proxy already owns host port 8080 (it also wants 80 and 443), which is why
the application published a port instead of using a domain. On i1 the container
used to publish `3001:3000`; since the rolling-update cutover it has no host port
and Coolify's Traefik proxy on i1 (host ports 80 and 443) routes the domain to it
through the forward. The i2 proxy is stopped deliberately, with Coolify's own stop
action, so its server check leaves it down:

```sh
docker exec coolify php artisan tinker --execute="App\Actions\Proxy\StopProxy::run(App\Models\Server::first(), true);"
```

That removes the `coolify-proxy` container and sets `force_stop` on the server's
proxy, which is the flag `ServerCheckJob` and `PushServerUpdateJob` read before
starting it again. Verify with `docker ps -a | grep coolify-proxy` (nothing) and
`docker exec coolify php artisan tinker --execute="echo App\Models\Server::first()->proxy->force_stop;"`
(`1`). The application is unaffected either way: it is served by the i1 proxy through
the forward, and its volume is mounted by the container, not by the i2 proxy. If the
i2 proxy is ever needed again, start it from Server → Proxy there; until then it must
stay stopped rather than retry every check.

A customer deliverable keeps **one** publish decision. A standing approval covers the
class, so the first pass records the decision and every later pass queues only its own
version under it (`deploy.queued` in the feed) instead of proposing v1, v2, v3… A
decision the owner made by hand covers exactly the version they reviewed, and a pending
one waits for them.

With `OPENCOMPANY_DEPLOY_PROVIDER=none` (the default), an approved customer
deployment is assembled into a local package (with its `DEPLOYMENT.md`) and recorded
as **blocked** with the reason; nothing leaves the box.

With `OPENCOMPANY_DEPLOY_PROVIDER=coolify` and the Coolify application configured
(`COOLIFY_BASE_URL`, `COOLIFY_TOKEN`, `COOLIFY_APP_UUID`, `OPENCO_PUBLIC_URL`), an
approved deliverable is published as a read-only, 365-day share link served by the
same Coolify-hosted application at `<OPENCO_PUBLIC_URL>/share/<token>`. The link is
stored on the deliverable (revocable in Deliverables), the executor checks the URL
once, and `DEPLOYMENT.md` carries the URL and link id. Coolify still owns the one
application and updates it in place; no second application is created.

With `OPENCOMPANY_DEPLOY_PROVIDER=vercel` and both `VERCEL_TOKEN` and
`VERCEL_PROJECT_ID`, the executor uploads the artifact files through Vercel's REST
API, waits for the deployment to finish, then checks the public URL once.

The action is claimed exactly once: a failed or uncertain publication is never
retried automatically, and a changed artifact invalidates the approval hash.

### Auto-deploy on push

A push to `main` builds the image with `.github/workflows/build-image.yml` and then
asks Coolify to replace the same application in place. The workflow calls
`POST https://deploy.innotel.us/api/v1/deploy?uuid=xhcfqbmdjqirmk04fe8bx2xk&force=false`
with the `COOLIFY_TOKEN` repository secret and waits until the deployment finishes.
This is needed because Coolify's manual GitHub webhook excludes Docker-image
applications (`build_pack=dockerimage`), so that webhook does not queue this app.

The same application — same uuid, same domain, same `.data` volume — gets its new
container; nothing creates or clones an application. `deploy.innotel.us` is the
public front's route to the Coolify console on `192.168.1.85:8000`.

For a Git-based application (not Docker Image), the repository's push webhook
`https://deploy.innotel.us/webhooks/source/github/events/manual` matches by repository
(`innotelinc/opencompany`) and branch (`main`), checks `X-Hub-Signature-256` against
`manual_webhook_secret_github`, and queues a deployment. Auto deploy must stay
enabled in the application's settings for that delivery to start a build.

A failed build removes only the container it was about to start, so the version
already serving keeps answering until a deployment succeeds.

The timer below is the self-hosted alternative, disabled on i1 because Coolify owns
deployments here.

`bash deploy/install-auto-deploy.sh` (once, as root) installs
`/usr/local/bin/opencompany-autodeploy` and a systemd timer that runs it every
minute: it fetches `origin/main`, and when the branch has moved it runs
`scripts/deploy.sh`, which builds, restarts web and worker, and waits for
`/api/health`. A push is live within about a minute.

The box has a read-only GitHub deploy key and no inbound access, so it polls
rather than receiving a webhook. Nothing is fetched or built when the branch has
not moved. `scripts/deploy.sh` holds `/run/opencompany-deploy.lock`, so a manual
deploy and the timer cannot build over each other. The watcher refuses to reset a
checkout with modified tracked files, leaving that decision to a human.

```sh
journalctl -u opencompany-autodeploy -n 50   # what it did, and when
systemctl list-timers opencompany-autodeploy.timer
```

Deployments report themselves. `scripts/deploy.sh` appends a start and a finish to
`$OPENCOMPANY_DATA_DIR/deploy-events.jsonl` and POSTs the same JSON to
`OPENCOMPANY_DEPLOY_NOTIFY_URL` when that is set, and Administration →
Deployments lists them. A start with no finish is shown as running rather than
hidden, and a failure keeps the reason.
`/api/deployments` returns the same feed for a monitor; no journal reading.

### The public site

The company's own site is React (`src/lib/public-site/site.tsx`), rendered to
static files with `renderToStaticMarkup` and served at `/site`. It is not
hydrated: plain HTML and CSS, which keeps a strict content-security policy
workable.

Two duties keep it online. `Public site: improvement pass` (hourly) rebuilds the
site and only a version that passed its checks is served; `Public site:
availability watch` (every fifteen minutes) probes the same URL and records the
probe — status, time, response — with its own `site_available` check as the
pass's observation. The watch produces no site version and publishes nothing: a
pass that only checked the site cannot change it. When the probe fails the pass
records `site.down` with what it saw and still leaves the site untouched.
`OPENCOMPANY_PUBLIC_SITE_URL` is what both use, defaulting to this app's own
`/site`.

Employee browsers are on by default (`OPENCOMPANY_BROWSER_ENABLED=1`) and the
image installs Playwright's Chromium, so "Browser: not configured" cannot come
back after a redeploy. The owner edits the budget in Administration; a ceiling of
0 means no ceiling, which silences overrun warnings but not the approval in front
of real money.

### Vercel

Set `OPENCOMPANY_DEPLOY_PROVIDER=vercel` with `VERCEL_TOKEN` and
`VERCEL_PROJECT_ID` (optional `VERCEL_TEAM_ID`). That path uploads the approved
artifact files directly through Vercel's REST API. Vercel's Hobby plan is for
non-commercial use; confirm the plan fits before treating a deployment as
production.
