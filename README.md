# OPENco. — an AI Company Operating System

[![CI](https://github.com/innotelinc/opencompany/actions/workflows/ci.yml/badge.svg)](https://github.com/innotelinc/opencompany/actions/workflows/ci.yml)
[![License: AGPL-3.0-or-later](https://img.shields.io/badge/license-AGPL--3.0--or--later-brightgreen.svg)](LICENSE)


AI employees run authorized work. The human owner sets direction, budget and
approval boundaries, then returns to results, an operating report and a short
list of decisions.

This is a runnable first version: real database, durable worker, isolated
employee workspaces, server-enforced authority, independent review, and a
complete vertical slice from owner brief to reviewed deliverable. It is **not**
a mockup and not a set of screenshots.

```text
Owner goal → CEO plan → owner approval → projects & tasks → manager assignment
→ employee execution in its own workspace → automated checks → independent review
→ revision or completion → CEO operating report → deployment decision
```

## Quick start

Prerequisites: **Node.js 24+**, npm, and a terminal. No Docker,
model key, or cloud account is required for the default demo.

```bash
npm install
cp .env.example .env          # optional: defaults work as-is
npm run db:seed               # creates the fictional demo company
npm run dev                   # http://localhost:3000
npm run worker                # second terminal: advances authorized work
```

Or run both processes with one command:

```bash
npm run dev:all
```

Offline end-to-end proof (no UI, no model calls):

```bash
npm run demo
```

The demo seeds the company, submits the owner brief, approves the plan as the
owner, and runs the durable loop until a reviewed website, a CEO report and a
pending deployment decision exist.

### Enabling live agent work

```bash
# .env
OPENCOMPANY_AGENT_BACKEND=llm
OPENAI_API_KEY=...                    # or write it via the Desktop Account → Developer API
OPENAI_BASE_URL=https://api.openai.com/v1
OPENCOMPANY_MODEL=gpt-4.1-mini
```

Any OpenAI-compatible chat-completions endpoint works. The key stays on the
server: it is never sent to the browser and never placed in a prompt.

## What the first slice does

The seeded company is **OPENco.**, the AI company run by **Innotel Labs** (openco.innotel.tech):

| Employee | Role | Authority |
|---|---|---|
| Iris Kang | Chief Executive Officer | internal |
| Dana Whitfield | Operations Manager | internal |
| Rhea Okafor | Customer Researcher | internal |
| Milo Vance | Web Developer & Team Lead | internal |
| Nova Reyes | Public Site Developer | internal |
| Priya Raman | Quality Reviewer | internal |

The owner submits: *“Prepare a small website for this customer using the
attached requirements.”* With **OPENco.** itself as the customer, via openco.innotel.tech:

1. The brief and requirements are saved as a goal and a knowledge document.
2. The CEO proposes a project, two dependent tasks, acceptance criteria, required
   checks and a budget — and stops for the owner.
3. The owner approves the exact plan and budget.
4. Research and build run in each employee's own workspace.
5. Real checks inspect the produced files (structure, links, stylesheet,
   accessibility markers, placeholders, required sections).
6. Priya independently reviews the artifact. Passes, revisions and review-round
   limits are all real code paths.
7. A deployment decision waits for the owner. Approving it produces a **blocked**
   external action with an explicit “no deployment provider configured” result —
   nothing is published.

## Architecture at a glance

```text
┌─────────────────────────────┐        ┌──────────────────────────────┐
│ Next.js UI + API (owner)    │        │ Durable worker (separate     │
│ CopilotKit chat + forms     │        │ process, no browser)         │
└──────────────┬──────────────┘        └──────────────┬───────────────┘
               │  company-scoped reads/writes         │ leases, recovery
               ▼                                      ▼
        ┌───────────────────────────────────────────────────┐
        │ SQLite (WAL) — companies, employees, tasks, runs, │
        │ decisions, ledger, knowledge, activity, reports   │
        └──────────────┬───────────────────────┬────────────┘
                       │                       │
             ┌─────────▼────────┐   ┌──────────▼─────────────┐
             │ Employee computer │   │ Agent backend adapter  │
             │ workspace + files │   │ deterministic | llm    │
             │ allowlisted shell │   │ (OpenAI-compatible)    │
             └───────────────────┘   └────────────────────────┘
```

Full detail: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
Licensing and upstream attribution: [docs/LICENSING.md](docs/LICENSING.md).

## Platform direction

OPENco. is built to run a company with AI employees. OpenMaus manages the bots and
the root controller, CopilotKit gives the owner a chat surface and one-tap actions,
and the server enforces authority, approvals, budgets and audits. The owner holds
final authority and can pause the company at any time. The dashboard has the
persistent OpenMaus command deck, and the CopilotKit chat lives at `/assistant`
(linked from the dashboard and sidebar). Its runtime routes through
`/api/copilotkit` to the OpenMaus controller and the OpenCompany MCP tools.

Current platform features:

- **Mission control board** with quick chat actions (status, approve next, pause/resume, new brief).
- **One-tap deliverable review**: previews, automated checks, approve/reject/revise, and safe rollback to an older checked public-site version.
- **Client share links**: read-only, expiring links to checked deliverables, with revocation.
- **Daily digest**: preview or email a short report built from recorded facts.
- **Insights**: spend trend, goal progress, workload, and employee scorecards from real run and ledger data.
- **Brief templates** for common work; every field stays editable.
- **Template marketplace**: `/marketplace` lists the upstream templates (OpenBot, OpenDuet, OpenMuse/OpenFuse, OpenDots, Suparagent) pinned as git submodules under `upstream/`, with license, revision and checkout state; `/api/marketplace` returns the same catalogue.
- **Telno voice**: `OPENCOMPANY_TTS_PROVIDER=telno` speaks through the Telno Echo voice studio with `OPENCOMPANY_TELNO_API_KEY`; Deepgram and local Speaches/Chatterbox servers remain supported.
- **Email and Coolify publishing**: approved email actions send through the configured SMTP relay; `OPENCOMPANY_DEPLOY_PROVIDER=coolify` publishes an approved deliverable as a read-only, expiring share link served by the Coolify-hosted application.
- **Phone-friendly installable app** with browser alerts when a decision needs the owner.
- **Editable spending limits**: new employees start at 100,000 cents ($1,000), editable from the roster or API; the yearly company budget stays editable in Administration.
- **Routine controls**: pause, resume, run now, or delete any recurring duty from Administration; every change is written to the audit trail and past passes stay.
- **Audit trail export**: download the company's activity trail as CSV or JSON, with date range, exact type and type prefix filters. CSV cells that look like spreadsheet formulas are neutralised.
- **Company search**: one search box at `/search` (and `GET /api/search?q=`) across tasks, goals, projects, deliverables, knowledge, decisions, people and the audit trail.
- **Task priority and due dates**: assign a task with priority (1 runs first, 100 last) and an optional due date; the worker queue follows priority, then the nearest due date.
- **Database backups**: `npm run db:backup` copies the live SQLite database safely and keeps recent backups; `npm run db:restore` restores one with a confirmation flag and a safety copy of the current database.
- **Scheduled off-site backups**: when the S3 backup variables are set, the container scheduler uploads each backup to an S3-compatible bucket, checks the uploaded copy's size and SHA-256, runs a restore test, then prunes old remote backups. Use ONYX as the store (endpoint `https://storage.onyx.innotel.us`).
- **Backup controls**: Administration → Backups shows the database size, local copies and the off-site state (last success, restore test, error, warning) with buttons to back up now, verify the newest local backup, download a local copy, or run an off-site cycle now. The same controls are at `GET`/`POST /api/backups`, with downloads at `GET /api/backups/<name>`; every outcome is audited. `/api/health` reports backup status.
- **Supervised background work**: the container entrypoint restarts the worker or the backup scheduler 10 seconds after either exits. GitHub Actions CI runs the typecheck, the full test suite and the production build on every push and pull request.

## Commands

| Command | Purpose |
|---|---|
| `npm run dev` | Next.js app on :3000 |
| `npm run worker` | Durable worker loop (leave running) |
| `npm run dev:all` | Both, for development |
| `npm run db:seed` | Create the demo company if missing |
| `npm run db:backup` | Copy the live database into `.data/backups` and prune old backups (`--keep N`, default 14) |
| `npm run db:backup:offsite` | Run one off-site backup cycle now: upload, restore test, remote retention cleanup |
| `npm run db:restore` | Restore a backup (`--file <path> --confirm`); stop the app and worker first |
| `npm run db:reset` | Clear company data and reseed |
| `npm run upstream:init` | Check out the pinned upstream template submodules under `upstream/` |
| `npm run db:migrate` | Apply SQL migrations |
| `npm run demo` | Deterministic end-to-end slice |
| `npm run site:publish` | Publish `src/lib/public-site/site.tsx` to `/site` after its checks pass (also runs automatically before `npm start` on each deploy) |
| `npm test` | Policy, recovery, isolation and full-slice tests |
| `npm run typecheck` | TypeScript, no emit |
| `npm run test:live` | Live browser check of `/site` (desktop and phone layouts, colour switch, phone menu, contact mailto button, CSP header, console errors); runs every 30 minutes in GitHub Actions |
| `npm run check:remote` | Typecheck and tests in the running app container (needs no local `node_modules`; pass `-- --typecheck`, `-- --tests-only`, or test files) |
| `npm run build` | Production Next.js build |

## Verified vs. simulated vs. not built

**Verified by automated tests and the demo run**

- Owner brief → goal + knowledge → CEO plan → owner approval gate.
- Task dependencies, acceptance criteria, delegation depth and per-employee
  concurrency limits.
- Real file work in per-employee workspaces; artifacts copied into immutable
  versioned deliverable directories.
- Deterministic checks on produced files (structure, balanced tags, internal
  links, stylesheet, accessibility markers, placeholders, required sections).
- Independent review by a different employee, with bounded revision rounds.
- Completion requires a deliverable with passing checks and a passing review;
  an agent's “done” is not enough.
- Durable workers: leases, heartbeat, interrupted-run recovery without duplicate
  execution, cancellation propagation to delegated work, retry limits.
- Approval bound to a SHA-256 hash of the exact action; changed details
  invalidate the approval (tested, including at execution time).
- Budget reservations, usage ledger, dispatched-work blocking on exhaustion.
- Human takeover lock blocks competing agent actions before the next tool call.
- Company-scoped data access and knowledge permissions (company / department /
  private).
- Owner report compiled from recorded data; deployment decision; explicit
  blocked state when no provider exists.
- Persistence across process restarts (SQLite WAL, migrations).

**Simulated and visibly labelled**

- The default `deterministic` backend: real files and checks, but no model
  reasoning and no model cost. Every run is stored with `mode = 'simulated'`,
  the UI shows “SIMULATED work”, and the ledger records a zero-cost record
  rather than a fake charge.
- CopilotKit chat is only enabled when a model key exists; without it the UI
  says so and every action remains available through forms and buttons.

**Not built (deliberate gaps for this version)**

- Multi-user accounts. One owner signs in — through Authentik at auth.innotel.us when
  it is configured, otherwise with the console's own password (`npm run auth:password`) —
  and every query is company-scoped, but there are no invitations or roles yet.
- Payments. No payment provider is configured; payment paths stay `blocked`.
- Browser sessions require optional Playwright and are off by default.
  Terminal isolation is an allowlisted OS process in a workspace directory, not
  a VM — run the worker in a container for untrusted code.
- Native mobile apps (the installable PWA covers phones), rich document Spaces,
  chart/metrics rollups. Voice works through Telno Echo, Deepgram or
  Speaches/Chatterbox when configured; the template marketplace lists the pinned
  upstream repositories.
- Verified provider invoices. Tokens are recorded; dollar amounts appear only
  from estimates and recorded usage, never invented.

## Production notes

`npm run build` is verified. A reference instance runs at
**http://192.168.1.51:3000** on host `i1` (public: https://opencompany.innotel.site)
under systemd (`deploy/*.service`, install notes in
`docs/OPERATIONS.md`). `Dockerfile` and `docker-compose.yml` run the web app and
worker against a shared `.data` volume. Before exposing this beyond a
trusted machine: put TLS in front, set the owner password, put the worker in a container, set a
yearly budget, and configure a secret store for provider credentials. The budget is
measured monthly and adjusted quarterly on performance; it records spending and
never gates work. See
[docs/OPERATIONS.md](docs/OPERATIONS.md).

## Deploying

Production runs from a git checkout, never from copied files. On the host:

```bash
cd /opt/opencompany
npm run deploy          # fetch origin/main, reset, build, restart, health check
```

`scripts/deploy.sh` hard-resets the working tree to `origin/main`, installs dependencies only when `package.json` or `package-lock.json` moved, builds, restarts the web and worker services, then verifies `/api/health`. A failed build stops before the restart, so the previous build keeps serving. The image workflow also runs a post-deploy smoke check against the public `/api/health` and fails when it does not return HTTP 200 with `ok: true`.

On the production host, `bash deploy/install-auto-deploy.sh` (once, as root) makes pushes deploy themselves: a systemd timer checks `origin/main` every minute and runs the same script when it has moved, because the host has no inbound access for a webhook. A push is live within about a minute, and `journalctl -u opencompany-autodeploy` shows what happened. The timer deploys this host only: the site and console are served by the box itself, and a second copy of the app elsewhere would carry its own database, compete for the same public domain, and need a build this repository no longer asks for.

Pushing to the host's bare mirror deploys too: the mirror's `post-receive` hook runs the same script.

```bash
git remote add deploy ssh://root@<host>/srv/opencompany.git   # once
git push deploy main
```

The mirror is `/srv/opencompany.git`. On a host that was deployed by copying files, `deploy/install-git-deploy.sh` adopts the directory as a checkout and seeds the mirror from a `git bundle`, because the host has no GitHub credentials of its own.

## Crewline-only mode

Set `CREWLINE_HOST` (for example `opencompany.innotel.tech`) to run the console
as **Crewline Company OS** inside Crewline. The console then:

- shows Crewline branding, page titles and Company OS text;
- signs in through Authentik single sign-on when `AUTHENTIK_ISSUER_URL`,
  `AUTHENTIK_CLIENT_ID` and `AUTHENTIK_CLIENT_SECRET` are set (the password form
  and `POST /api/auth/signin` are then closed with 403); without those values it
  signs in with the local owner password;
- moves the workspace owner account (the oldest human member) to
  `CREWLINE_ADMIN_EMAIL` (default `owner@crewline.local`) and, when
  `CREWLINE_ADMIN_PASSWORD` is set, stores its
  hash on every start (`npm run auth:crewline`, also run by the container
  entrypoint). A new password signs older sessions out; an unchanged one does
  not. Every other member keeps its history but loses its password and live
  sessions, so only the Crewline owner can sign in;
- uses `https://$CREWLINE_HOST` for absolute links unless `OPENCO_PUBLIC_URL` is
  set, and never falls back to `opencompany.innotel.site`;
- allows only `CREWLINE_FRAME_ANCESTORS` (for example
  `https://crewline.innotel.tech`) to frame its pages through
  `Content-Security-Policy: frame-ancestors`.

`/login` is an alias of `/signin`. Leave `CREWLINE_HOST` unset for the normal
OPENco. sign-in setup.

## License

Application code is MIT (see [LICENSE](LICENSE)). Upstream application templates
are pinned as read-only git submodules under `upstream/` (and
`bots/openmausbot/upstream`), each keeping its own license; no upstream source is
imported into the build. CopilotKit Intelligence is separately licensed; the
owner chat runs on a self-hosted Intelligence deployment when it is configured
(`INTELLIGENCE_API_URL`, `INTELLIGENCE_GATEWAY_WS_URL`,
`CPK_INTELLIGENCE_API_KEY`), and works without it. Details:
[docs/LICENSING.md](docs/LICENSING.md) and [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md).

## Live model mode

Set `OPENCOMPANY_AGENT_BACKEND=llm` with `OPENAI_BASE_URL`, `OPENAI_API_KEY` and
`OPENCOMPANY_MODEL` to run the same loop against a real model through any
OpenAI-compatible gateway. The model plans, delegates and writes deliverables; the
owner still approves plans and external actions, budgets are reserved before work,
required checks run against the stored artifact, and a separate employee performs
the independent review. Token usage per run is recorded in `task_runs`.

## The company's public site

`npm run db:seed` also creates a Public Site Developer, a standing brief and a
recurring `Public site: improvement pass` routine, so the company website is always
being worked on. The latest check-passing version is served read-only at `/site`
with no owner session; until one exists the route returns a "being built" page.

## Staff, machines and live state

The Organization page is the staff desk: hire, assign a task directly to one
employee, pause, or fire. Firing is a soft delete — open work is cancelled and the
person leaves the roster, while their tasks, files and ledger rows stay for the
record. Every employee has a computer page that shows its workspace files, its
tool log and its runs while it works.

Each computer has an autonomy mode the owner sets and can revoke:

| Mode | Commands | Where they run |
|---|---|---|
| `guarded` (default) | allowlisted | the employee's workspace |
| `yolo` | any command | the employee's workspace |
| `host_control` | any command | the host root |

The mode is read from company policy by the server on every command, written to
the audit trail with the owner's reason, and cannot be widened by an employee. In
`host_control` the application's own provider keys are still withheld from the
child process.

### OpenMaus controls OPENco.

OpenMausBot runs employee work (`OPENCOMPANY_AGENT_BACKEND=openmaus`) **and** can
control the company. Add `https://opencompany.innotel.site/api/mcp` as an MCP server
in OpenMausBot (Streamable HTTP, header `Authorization: Bearer <OPENMAUS_CONTROL_TOKEN>`).
Its tools cover every owner action — briefs, goals, tasks, decisions, employees,
autonomy, computers, policy, knowledge, routines, company settings and OpenMaus itself
— plus `opencompany_root` for host commands. The same surface is available as JSON at
`/api/openmaus/control`.

The OpenMaus root controller is an employee named `OpenMaus` with `root` authority,
all tools, `host_control` autonomy, unlimited standing approval and automatic plan
approval. `npm run openmaus:root` applies the grant idempotently; the worker also
applies it on start when the OpenMaus backend or a control token is configured. Halt
and pause still win over root.

A live strip sits at the top of every page: worker heartbeat, who is working, what
just happened, and whether the emergency stop is on. It polls `/api/live`, so it
keeps telling the truth when a stream would be blocked by a proxy.

## Spending as history

The budget is a yearly figure, measured monthly and adjusted quarterly on
performance. The owner can set it or remove it, and nothing in dispatch consults
it: no task is stopped, throttled or warned about by it, there is no per-call
budget, and every task and goal that is set gets completed. What is
recorded — estimates, token usage and any provider-reported charge — is reported on
Administration → Spending as daily bars, categories and totals. Paying an external
party is still an owner approval at any amount.

## Automated browsers

Playwright is optional: `npm i -D playwright && npx playwright install chromium`,
then set `OPENCOMPANY_BROWSER_ENABLED=1`. Browser sessions run only inside the
employee workspace and are disabled by default.

## Why OPENco.

| Problem | OPENco. answer |
| --- | --- |
| Fragmented tooling around this job | OPENco. owns the AgentOps responsibility as one surface |
| Ad-hoc configuration and drift | Declarative setup, one identity, one secrets store |

## Platform stack

OPENco. is the **AgentOps** platform in the [**Innotel Platform Stack**](https://github.com/innotelinc/innotel-platform-stack) — the canonical single-responsibility architecture where Authentik owns identity, Cerulean Vault owns secrets, Cerulean owns trust, ONYX owns storage, Magnate owns revenue, and NPM Edge owns the edge. See [docs/stack.md](docs/stack.md) for this platform's owns/consumes boundaries.
