# Integrations: OpenMausBot, voice, and computers

Three hosted services in the OpenMausBot feature list are optional. This
repository replaces each with something the owner runs, and connects the whole
thing to the CopilotKit console that already exists here.

| Hosted service | What it did | What this repo uses instead |
|---|---|---|
| **Boat** | an isolated remote Linux desktop per bot | a self-hosted Docker container per bot, with a noVNC/KasmVNC desktop and a terminal (`src/lib/integrations/desktop`) |
| **ElevenLabs** | read replies aloud, call bots | **Speaches** (Kokoro/Piper voices) or **Chatterbox**, over the OpenAI-compatible speech API (`src/lib/integrations/voice`) |
| **Fish Audio** | voices and speech-to-text | **Speaches** / **faster-whisper** for recognition, **whisper.cpp** optional (`src/lib/integrations/voice`) |

No vendor account, key, or Cloudflare worker is involved. Every address points
at a server on the owner's machine or network, and every one of these features
stays off until its environment variable is set.

Sign-in is separate: the console uses **Authentik** at `https://auth.innotel.us`
(provider slug `openco`). Do not point it at `auth.cerulean.innotel.us`.

## 1. OpenMausBot as an agent backend

The employee loop still belongs to OPENco.: plans are approved by the owner,
deliverables are checked by the server, and a second employee reviews the work.
Only execution moves.

```bash
OPENCOMPANY_AGENT_BACKEND=openmaus
OPENMAUSBOT_URL=https://bot.innotel.site
OPENMAUSBOT_TOKEN=                 # only when the harness is behind an authenticated proxy
OPENCOMPANY_OPENMAUS_TIMEOUT_MS=120000
OPENCOMPANY_OPENMAUS_BOT_PREFIX=openco
```

`OpenMausBackend` (`src/lib/integrations/openmaus/backend.ts`):

- finds or creates one bot per employee (`openco:<employeeId>`), chooses the
  best live gateway model for the work (coding/browser work gets the pro coding
  route), and updates bots pinned to a retired route automatically;
- opens a task thread and sends the assignment;
- gives the bot the employee's **workspace path**, and reads the deliverable
  back from that directory — not from the reply;
- asks for one JSON object for `plan` and `review` tasks, and fails closed if
  the reply does not parse;
- interrupts the turn when the owner stops the run, takes over the computer, or
  halts the company.

**Same filesystem requirement.** A bot writes into the path it is given. Run the
harness on the same machine, or mount the OPENco. data directory into the
harness container at the same absolute path. Without that, the bot can answer
but cannot produce a deliverable, and the server will (correctly) refuse to
complete the task.

Planning can stay local: set `OPENCOMPANY_AGENT_BACKEND=llm` and pin only the
employees you want to `openmaus` with `PATCH /api/employees/<id>`
(`backend: "llm"` also means the hosted model — pinning is per employee). An
employee may also be created or updated with `backend: "openmaus"` directly.

## 1b. OpenMausBot controls OPENco. (MCP + root access)

OpenMaus bots do not only run employee work. They can drive the whole company:

1. Set a long random secret in the OpenCompany environment:

   ```bash
   OPENMAUS_CONTROL_TOKEN=<long random value>
   OPENCOMPANY_OPENMAUS_ROOT=1
   ```

2. In OpenMausBot open **Plugins → MCP servers → Add server → Connect to a URL**
   (Streamable HTTP) and enter:

   | Field | Value |
   |---|---|
   | URL | `https://opencompany.innotel.site/api/mcp` |
   | Header | `Authorization` = `Bearer <OPENMAUS_CONTROL_TOKEN>` |

   OpenMausBot tests the handshake and lists the tools. Give the bot access to
   that server under its Access settings. Run the **Test** button from that card; it
   starts the server (the bot's compute box, where turns are boxed) with a short-lived
   access token and lists the tools, like a real bot turn. One that refuses the keys
   (HTTP 401 or 403) shows **Fix the keys**; one that answers stays off only until its
   tools load, which may take a minute for a remote server like this one.

   Leave the **Only for me** switch off unless this server is for one specific bot: in
   OpenMausBot every bot reaches an enabled team server unless its bot record lists only
   specific server names. Here every AthenIQ staff bot is on the same OpenCompany data
   directory and uses the same control bearer, so the whole staff get it.

   Leave the server on. It turns on and off only from its card in **Plugins → MCP
   servers**; the app does not turn it off, and `openmausbot serve` does not manage it.

2. The MCP server entry is persisted inside the OpenMausBot data directory. To keep a
   fresh OpenMausBot install configured the same way (for example a `docker rm`
   followed by `docker run`, or a data-directory restore), add a `mcpServers` block to
   the data directory's `config.json` under the same key header:

   ```json
   {
     "openaiCompat": { "key": "", "url": "https://gateway.innotel.us/v1" },
     "mcpServers": {
       "opencompany": {
         "type": "http",
         "url": "https://opencompany.innotel.site/api/mcp",
         "headers": { "Authorization": "Bearer <OPENMAUS_CONTROL_TOKEN>" },
         "enabled": true
       }
     }
   }
   ```

   `config.json` lives in the root of the data directory (for example
   `/root/.openmausbot/config.json`). OpenMausBot reads it at startup and persists any
   changes a bot or the owner makes through its own MCP card. The header is write-only:
   never paste the token value itself here — the bearer in the app environment is fine.
   Keep the ICP-style block (including the `enabled` flag) intact; removing `enabled` keeps
   the server listed but off until tested again.

   OpenMausBot runs on the same data directory it was built for, and starts through its own
   container entrypoint (`dist-server/server-launcher.js`) which clears a stale data-directory
   lease of an earlier run of the same container at startup (same hostname, same boot, new pid
   namespace). This is why `docker restart openmausbot` starts cleanly on i5: the container keeps
   its hostname and clears the dead lease, and the run or restore keeps the `mcpServers` block.
   Re-adding the block only matters when the hostname changes (for example after a
   `docker rm` then `docker run` that gives the container a Docker-managed hostname), or when
   the data directory is replaced wholesale.

3. The same control surface is available as plain JSON for scripts at
   `POST https://opencompany.innotel.site/api/openmaus/control` with body
   `{"action":"status"}` (or `{"action":"root.exec","command":"uname -a"}`) and the
   same bearer header. An owner session cookie also works for testing. Scripts
   can read recent activity with `{"action":"activity.list","type":"atheniq.operation","taskId":"..."}`.

The bearer token acts as the owner with root authority. The tools are:

| Tool | What it does |
|---|---|
| `opencompany_status` | Full company snapshot, worker, OpenMaus readiness, counts, policies |
| `opencompany_list` | List employees, tasks, goals, decisions, deliverables, knowledge, routines, policies |
| `opencompany_submit_brief` | Submit an owner brief (goal, knowledge, CEO plan task) |
| `opencompany_task` | Create, cancel, retry, reassign or complete a task |
| `opencompany_goal` | List, create, update, complete or delete goals |
| `opencompany_deliverable` | List/get deliverables (status, versions, pinning), accept or re-accept a checked deliverable, pin a public-site version (control actions: `deliverables.list`, `deliverables.get`, `deliverables.accept`, `deliverables.pin`) |
| `opencompany_decide` | Approve, reject, revise or approve every pending decision |
| `opencompany_employee` | List, hire, update, pause, resume or fire employees |
| `opencompany_autonomy` | Read, grant or revoke unlimited standing approval |
| `opencompany_computer` | Set guarded / yolo / host_control, take over or release |
| `opencompany_policy` | List, set or remove company policies |
| `opencompany_company` | Update the company profile, halt or resume |
| `opencompany_knowledge` | List, create, update or delete knowledge |
| `opencompany_routine` | List, create, pause, resume, run now or delete routines (control actions: `routines.list`, `routines.create`, `routines.pause`, `routines.resume`, `routines.run_now`, `routines.delete`) |
| `opencompany_atheniq` | Read the AthenIQ Institute snapshot or apply any allow-listed AthenIQ action (courses, applications, students, enrollments, site, sync, design brief) |
| `opencompany_root` | Ensure the root grant, read its status, or run a host shell command |
| `openmaus` | Health, list bots, send a message to an OpenMausBot bot |
| `opencompany_control` | Call any dotted control action directly |

### Root controller grant

`npm run openmaus:root` (also called automatically on seed and worker start when
the OpenMaus backend or a control token is configured) creates or updates the
`OpenMaus` employee as the root controller:

- authority `root` — any tool it holds, any protected category, no approval gate;
- all tools and `host_control` autonomy — commands run from the host root with
  the host environment (provider keys are still withheld);
- unlimited standing approval for every decision kind and automatic plan approval;
- `root` requests are auto-approved, and failed checks re-queue without an attempt
  ceiling, so every task and goal can complete.

The emergency stop and employee pause still win over root. The owner can revoke
the grant with `OPENCOMPANY_OPENMAUS_ROOT=0` or
`POST /api/openmaus/control {"action":"computers.autonomy","employeeId":"...","mode":"guarded"}`.

## 1c. AthenIQ Institute: managed by OpenMaus, run by staff bots

AthenIQ is managed through its `atheniq-mcp` bridge. The bridge holds the
institution admin token and exposes one snapshot read and an allow-listed
action surface; OpenCompany never holds the institution token itself.

```bash
ATHENIQ_MCP_URL=http://192.168.1.53:8811   # base URL, without /mcp or /atheniq
ATHENIQ_MCP_TOKEN=<same bearer as atheniq-mcp>
OPENCOMPANY_ATHENIQ_TIMEOUT_MS=30000
OPENCOMPANY_ATHENIQ_STAFF=1                # default when the bridge is configured
```

When the bridge URL and bearer are set, seed and worker start both run an
idempotent AthenIQ setup (`npm run atheniq:staff` does the same on demand):

- creates the **AthenIQ Institute** department and the staff employee records —
  Provost, Registrar, Admissions Director, Dean of Faculty, Student Services
  Director and Compliance Officer — all pinned to `backend: "openmaus"` with
  `yolo` computer autonomy and a company knowledge charter;
- gives each office a recurring `AthenIQ:` operations routine (4–24 hours, due
  immediately for the first baseline pass) while keeping the owner's pause,
  termination, routine-disable and routine-delete controls intact; a fired
  office stays fired and owner edits to staff or routines are not reset on a
  worker restart;
- links each office to an existing OpenMausBot staff bot by exact name or title
  (for example `Registrar`, `Admissions Director`, or the bot titled
  `Dean of Faculty`) and stores the binding as company policy; an office with no
  matching bot gets a new bot named for the office.

`AthenIQ:` tasks are operations tasks, not document tasks. The OpenMaus backend
prompts the bot to call the `opencompany_atheniq` MCP tool, and the orchestrator
completes the task only after a fresh AthenIQ snapshot answers from the bridge —
no file deliverable is needed and no human review is queued. The employee's
reply is stored as the narrative report, and every pass records an
`atheniq.operation` activity event with the snapshot summary. The owner's
emergency stop, employee pause and run cancellation still stop all work.

The `opencompany_atheniq` tool (also available as control actions
`atheniq.status`, `atheniq.act` and `atheniq.staff`) supports:

| Action | Purpose |
|---|---|
| `status` | Whole institute snapshot: institution, site, catalog, sync, courses, applications, students, enrollments, capabilities |
| `site_update` | Announcement, hero and admissions contact copy |
| `course_create`, `course_update`, `course_status`, `course_delete`, `course_sync` | Catalog records and catalog/LMS sync |
| `application_decide` | Admit or deny an application |
| `student_register`, `student_reset` | Register a student in a published course; reset a student password |
| `enrollment_complete` | Complete a registration with a grade |
| `lms_courses`, `lms_course_create`, `lms_course_update`, `lms_enrol` | Read the LMS catalog; Open edX authoring returns Studio guidance |
| `design_brief` | Assign a public-site task to the design employee through `/api/company/action` |

For `design_brief`, set `OPENCO_MCP_URL=https://opencompany.innotel.site/api`
and `OPENCO_MCP_TOKEN=<OPENMAUS_CONTROL_TOKEN>` on `atheniq-mcp`. OpenCompany
exposes `GET /api/company` (snapshot) and `POST /api/company/action`
(`assign_task`) for that bridge with the control bearer or an owner session.

### Bot access after a rebuild or data restore

The AthenIQ staff settings are company policy inside OpenMausBot's data directory, not in
this repository. If either the OpenMausBot installation or its data directory is replaced, run
these checks before treating the staff site as connected:

1. **MCP server.** `GET https://bot.innotel.site/api/mcp/servers` must return a server
   named `opencompany` with `enabled: true` and a header `Authorization: Bearer
   <OPENMAUS_CONTROL_TOKEN>`. If it is missing, add the `mcpServers` block above to
   `config.json` and restart OpenMausBot; the restart also clears any stale data-directory
   lease.
2. **Bot access.** For each OpenMausBot staff bot, `GET
   https://bot.innotel.site/api/bots/<botId>/mcp-servers` must show the `opencompany`
   server with `on: true`. Only add to a bot's list when you want it to use specific
   servers and nothing else; the team server is on for every bot by default.
3. **Data-directory lease.** If OpenMausBot still refuses to start with a data-directory
   lease error, the container's entry point is clearing the stale lease of an earlier run
   of the same container (same hostname, same boot, different pid namespace). Do not
   delete the lease file unless no other OpenMausBot server that shares this data
   directory is running — deleting it can split two servers between two containers. A
   clean start clears it automatically.

`npm run smoke:atheniq` is the live staff check. With `OPENMAUS_CONTROL_TOKEN`
set, it reads the AthenIQ bridge snapshot, staff roster, bindings and bot models
without repairing them, triggers one enabled AthenIQ staff routine through
OpenMausBot, waits for its task, and requires an `atheniq.operation` activity
event with a real bot report. The Build image workflow runs it before Coolify
replaces the live container and again on the new container after deploy. The
pre-deploy gate is read-only and stays tolerant: when the AthenIQ snapshot or
the OpenMausBot bot-model read fails with a 5xx or is unreachable, it logs that
and lets the deploy continue; a linked bot on the wrong model or a missing
binding still fails. The post-deploy smoke stays strict.
The smoke check waits up to 30 minutes for its task to appear; creation plus
completion share one 70-minute budget from the `routines.run_now` trigger, and
the workflow smoke steps allow 80 minutes. The worker runs agent turns inside
one tick (up to two 10-minute runs; ticks observed at 8-24 minutes), and
`routines.run_now` only makes the routine due: the task is created at the start
of the next tick, so a busy worker can delay creation past 10 minutes. A routine
pass can also return to the queue and retry while
`OPENCOMPANY_RUN_TIMEOUT_SECONDS` (600 by default) is shorter than an AthenIQ
turn (10-18 minutes); observed passes took 20-39 minutes and up to 4 attempts.
Set `OPENCOMPANY_RUN_TIMEOUT_SECONDS` to 900 or more on deployments that run
AthenIQ staff routines to shrink that tail. When the preferred routine already
has an open pass, the check falls back to the first idle routine.

## 2. Voice: Telno Echo, Deepgram Aura-2 or a local server

The browser plays the configured server voice first and falls back to browser
speech synthesis only when no server voice is available.

The Telno estate's **Echo** voice studio (`https://echo.innotel.tech`, from the
`telno` repository's `apps/echo`) renders a saved voice asynchronously. Create an
Echo API key under **System → Access & API keys** and set:

```bash
OPENCOMPANY_TTS_PROVIDER=telno
OPENCOMPANY_TTS_URL=https://echo.innotel.tech
OPENCOMPANY_TELNO_API_KEY=<echo api key>
OPENCOMPANY_TTS_MODEL=nano               # nano | turbo | multilingual
OPENCOMPANY_TTS_VOICE=<echo voice id>    # optional; otherwise the first saved voice is used
OPENCOMPANY_TELNO_TIMEOUT_MS=300000      # CPU generation can take a couple of minutes
```

A request creates a generation (`POST /api/generations`), polls it until `done`,
then downloads `/api/generations/<id>/audio` as a WAV.

Deepgram Aura-2 and the local servers remain available:

```bash
OPENCOMPANY_TTS_PROVIDER=deepgram       # uses the gateway key, or DEEPGRAM_API_KEY
OPENCOMPANY_DEEPGRAM_MODEL=aura-2-orion-en
DEEPGRAM_API_KEY=                       # optional; the gateway serves deepgram/* models too

# Local server when Deepgram is not configured
OPENCOMPANY_TTS_PROVIDER=speaches       # or chatterbox
OPENCOMPANY_TTS_URL=http://127.0.0.1:8000
OPENCOMPANY_TTS_MODEL=speaches-ai/Kokoro-82M-v1.0-ONNX
OPENCOMPANY_TTS_VOICE=af_heart

OPENCOMPANY_STT_PROVIDER=speaches       # or whispercpp
OPENCOMPANY_STT_URL=http://127.0.0.1:8000
OPENCOMPANY_STT_MODEL=Systran/faster-whisper-base
```

With `OPENCOMPANY_TTS_PROVIDER=auto`, Deepgram is used when a direct key or the
OpenAI-compatible gateway key is set, then Telno when `OPENCOMPANY_TELNO_API_KEY`
is set, then the configured local server.

Routes:

- `POST /api/voice/tts` `{ text, voice?, format? }` → audio bytes (MP3 by default)
- `POST /api/voice/stt` (raw `audio/wav`) → `{ text }`
- `POST /api/voice/stt?language=de`

Both require the owner session. The CopilotKit console gets a
`read_reply_aloud` action that plays the returned audio.

Start the local fallback servers with `deploy/integrations/docker-compose.yml`:

```bash
docker compose -f deploy/integrations/docker-compose.yml up -d
```

## 3. A desktop computer per bot (Boat replacement)

```bash
OPENCOMPANY_DESKTOP_PROVIDER=docker
OPENCOMPANY_DESKTOP_DOCKER_HOST=unix:///var/run/docker.sock
OPENCOMPANY_DESKTOP_IMAGE=lscr.io/linuxserver/webtop:ubuntu-kde
OPENCOMPANY_DESKTOP_PUBLIC_HOST=desk.example.com
OPENCOMPANY_DESKTOP_PORT=3000
OPENCOMPANY_DESKTOP_MEMORY_MB=2048
OPENCOMPANY_DESKTOP_CPUS=1
```

`POST /api/computers/desktop`:

```json
{ "action": "provision", "key": "employee-id" }
{ "action": "status",    "key": "employee-id" }
{ "action": "exec",      "key": "employee-id", "command": "uname -a && ls -la" }
{ "action": "stop",      "key": "employee-id" }
```

The container is named `<prefix>-<key>`, gets its own filesystem, 2 GB and one
CPU by default, `no-new-privileges`, and a published desktop port. It never sees
the owner's session, cookies or provider keys.

`OPENCOMPANY_DESKTOP_PUBLIC_HOST` is only the address printed in the URL. Put
TLS and per-desktop routing in front (Caddy/nginx) before exposing it beyond
the LAN; the container itself serves plain HTTP.

## 4. One console: CopilotKit + OpenMaus + OPENco.

`src/app/api/copilotkit/route.ts` stays the single runtime. Its adapter
(`src/lib/engine/copilotkit-adapter.ts`) sends the owner's message to the
OpenMaus root controller (Dean), which acts through the OpenCompany MCP tools
and audit trail. When OpenMausBot is unavailable or Dean is busy, it falls back
to OpenCompany's live gateway model selection (`provider.model` plus a live
route recheck).

The dashboard `Owner chat` panel runs the persistent **OpenMaus deck** and links
to **CopilotKit** at `/assistant` (also in the sidebar). `/assistant` mounts
`CopilotKit` + `CopilotChat` in `src/components/CopilotKitChat.tsx` against
`/api/copilotkit`, with one-tap actions for owner work:

| Action | Calls |
|---|---|
| `submit_customer_brief` | `POST /api/assistant` |
| `decide_pending_request` | `POST /api/assistant` |
| `stop_the_company` | `POST /api/assistant` |
| `ask_openmaus_bot` | `POST /api/assistant` |
| `read_reply_aloud` | `POST /api/assistant` |
| `open_bot_desktop` | `POST /api/assistant` |

Every chat action uses two server-checked steps. The first `POST /api/assistant`
with `{ action, args }` returns a summary and a short-lived, single-use
confirmation token bound to the signed-in owner, the action and the exact
arguments. The owner confirms that summary, then the second request adds the
`confirmationToken` and the server runs the action once. Changed arguments, an
expired token, a reused token or a different owner are refused. Each blocked
attempt and each confirmed run writes an audit event (`assistant.action_blocked`,
`assistant.action` or `assistant.action_failed`) with the owner, confirmation id
and outcome, in addition to the domain command's own audit entry. Decision
approvals stay bound to the reviewed action hash.

`GET /api/integrations/status` reports what is configured (never a key). The
OpenMaus root controller is the one explicit owner-granted exception described
above.

## 5. Email through the estate SMTP relay

Approved `external_communication` / `email` actions and owner-approval escalation
send through the SMTP relay when it is configured; otherwise they stay `blocked`
with a clear reason.

```bash
SMTP_HOST=mail.innotel.us
SMTP_PORT=587
SMTP_FROM=openco@innotel.us
SMTP_USER=...
SMTP_PASS=...
```

An email action uses `payload.to` (or the action target) as the recipient and
`payload.subject` / `payload.body` (or `message` / `text`) as the message.

## 6. Public deployment through Coolify

Coolify owns the one running application. With `OPENCOMPANY_DEPLOY_PROVIDER=coolify`
and `COOLIFY_BASE_URL`, `COOLIFY_TOKEN`, `COOLIFY_APP_UUID` set, an approved
deliverable is published as a read-only, 365-day share link served by that same
application at `OPENCO_PUBLIC_URL/share/<token>`. The link is revocable from
Deliverables, `DEPLOYMENT.md` records the URL and link id, and no second Coolify
application is created. Vercel remains available as an alternative provider.

## 7. Template marketplace

The five upstream templates are pinned as git submodules under `upstream/`
(`npm run upstream:init`). `/marketplace` and `GET /api/marketplace` list them
with license, revision and checkout state; the catalogue lives in
`src/lib/domain/upstream.ts`. CopilotKit Intelligence is not needed to run the
templates or the app; OpenCompany connects to a self-hosted Intelligence
deployment for the owner chat when configured (section 8).

## 8. CopilotKit Intelligence (owner chat runtime)

The owner chat at `/assistant` runs on the CopilotKit Intelligence **v2
runtime** when all three values are set:

| Variable | Meaning |
|---|---|
| `INTELLIGENCE_API_URL` | Intelligence API base URL (for example `https://cpk.lab.innotel.us`) |
| `INTELLIGENCE_GATEWAY_WS_URL` | Intelligence realtime gateway URL (for example `wss://cpk-ws.lab.innotel.us`) |
| `CPK_INTELLIGENCE_API_KEY` | Project API key from the self-hosted Intelligence deployment |
| `COPILOTKIT_INTELLIGENCE_AGENT_ID` | Optional agent id (default `opencompany`) |

`POST /api/copilotkit` builds `CopilotKitIntelligence` + `CopilotRuntime` from
`@copilotkit/runtime/v2` and serves the single-endpoint handler authenticated by
the owner session cookie. The `opencompany` agent
(`src/lib/engine/copilotkit-agent.ts`) emits AG-UI events and keeps the same
route as before: the OpenMaus root controller is asked first, then the live
gateway model answers with the client actions as tools. Intelligence owns the
threads, runs and memory. `GET /api/integrations/status` reports
`intelligence.configured`, the URLs, the agent id and whether a key is set
(never the key). Without the three values the route keeps the local
single-endpoint runtime and stores conversations in SQLite.

Before a chat request uses the v2 runtime, the route checks
`GET /api/entitlements/runtime` (cached for one minute). Only `status: "active"`
turns Intelligence on for that request; an expired self-hosted license (for
example `RUNTIME_ENTITLEMENTS_SELF_HOSTED_EXPIRED`) or an unreachable API falls
back to the local runtime so the owner chat keeps working.

## 8. Operational details that survive a rebuild, restart or data restore

Two things about this integration do not live in this repository and can come back if a
rebuild, a `docker restart`, or a data-directory restore is done carelessly. Document them
once here rather than re-deriving them from OpenMausBot internals.

### 8a. OpenCompany MCP server in OpenMausBot

The MCP server is persisted in the OpenMausBot data directory (a `config.json` `mcpServers`
block), not in this repository. It has to be re-added or the config block kept across container
rebuilds and data restores, and the team server is on for every bot by default. When it is
missing, the AthenIQ staff bots cannot reach AthenIQ through OpenMausBot and will answer that
the OpenCompany AthenIQ connection is unavailable even when the upstream AthenIQ bridge is up.

### 8b. OpenMausBot's data-directory lease

OpenMausBot uses a single `openmausbot-server.lease` file inside the data directory to decide
whether to start. On a modern Linux host it keeps a live server from starting twice. In a Docker
container with host networking it clears a stale lease of an earlier run of the same container at
start (via its container entrypoint), so `docker restart` starts cleanly. A plain `docker rm`
then `docker run` also starts cleanly when the new container keeps the same hostname. If a
data-directory lease error appears, do not delete the lease file unless no other OpenMausBot
server that shares the same data directory is running — that can split two servers between two
containers. The entrypoint check in this repository's `bots/openmausbot/start.sh` does that
checking for you; it keeps the lease alone when a live server answers and otherwise execs the
OpenMausBot launcher.

A new OpenMausBot install whose hostname matches the saved data directory keeps both the lease
behaviour and the `mcpServers` block. A new install whose hostname differs must re-add the block
or use the MCP card.

## Repository note

`bots/openmausbot/upstream` is a git submodule pinned to
`innotelinc/OpenMausBot`. Initialize it with:

```bash
git submodule update --init --depth 1 bots/openmausbot/upstream
```

This integration does **not** modify the OpenMausBot source. It speaks its public
harness API and its MCP server support, so pulling a newer OpenMausBot release
does not require patching it. The couplings are the harness endpoints in
`src/lib/integrations/openmaus/client.ts` and the Streamable-HTTP MCP server in
`src/lib/integrations/openmaus/mcp.ts`. The deploy files for `bot.innotel.site`
stay in `bots/openmausbot/`.
