# Licensing and attribution

## This application

OPENco. application code is released under the **MIT License** (see
`LICENSE`). It was written for this project. Upstream application templates are
pinned as read-only git submodules under `upstream/` (and
`bots/openmausbot/upstream`); they keep their own LICENSE files in their own
directories. Nothing in the application imports or copies upstream source, and
the code here is an independent implementation informed by their ideas,
data-model shapes and operational contracts. The template catalogue is exposed at
`/marketplace` and `/api/marketplace`.

## Direct dependencies

| Package | Version | License | Role |
|---|---|---|---|
| `next` | 16.5.3 | MIT | App router, server components, API routes |
| `react`, `react-dom` | 19.3.1 | MIT | UI |
| `@copilotkit/react-core` | 1.93.1 | MIT | Chat state, frontend actions, readable state |
| `@copilotkit/react-ui` | 1.93.1 | MIT | `CopilotChat` surface |
| `@copilotkit/runtime` | 1.93.1 | MIT | CopilotKit runtime + `OpenAIAdapter` + Next app-router endpoint |
| `better-sqlite3` | 13.2.0 | MIT | SQLite driver |
| `zod` | 4.6.7 | MIT | Validation of agent/plan payloads |

`openai` is installed as a dependency of the CopilotKit runtime and is used
server-side for the OpenAI-compatible adapter. Playwright is **not** installed by
default; if an operator installs it, its own Apache-2.0 license applies.

## Upstream templates pinned as submodules

| Project | Pinned revision | Submodule path | License | Used how |
|---|---|---|---|---|
| CopilotKit/OpenBot | `10f50bb96677` | `upstream/openbot` | MIT | Architecture and approval/coworker concepts |
| CopilotKit/OpenDuet | `3aa593b4fd50` | `upstream/openduet` | MIT | Proactive briefs, routines, approvals framing |
| CopilotKit/openfuse (formerly openmuse) | `40b772eea168` | `upstream/openmuse` | MIT | Durable workers, leases, computer takeover |
| CopilotKit/OpenDots | `2f2884dfddc6` | `upstream/opendots` | MIT | Per-agent tool/computer permissions, Spaces |
| Anil-matcha/suparagent | `dc8ccecbc4cb` | `upstream/suparagent` | Apache-2.0 | Delegation, engine adapters, task attempts |
| CopilotKit/CopilotKit | npm 1.93.1 | direct dependency | MIT | Chat, AG-UI interaction |
| innotelinc/OpenMausBot | `50d7f49d7881` | `bots/openmausbot/upstream` | Apache-2.0 | Bot harness source; the app integrates through its public HTTP and MCP interfaces |

Initialize the pinned copies with `npm run upstream:init` (or
`git submodule update --init --depth 1`). They are reference copies only and are
not modified or imported into the build. `src/lib/domain/upstream.ts` holds the
committed catalogue the marketplace displays.

## CopilotKit Intelligence — separately licensed, self-hosted

OpenBot, OpenDuet, OpenDots and OpenMuse all depend on **CopilotKit
Intelligence** for durable threads, memory and governance. Intelligence is
**not** MIT and is **not** part of this repository's MIT application code:

- OpenCompany connects to a **self-hosted** Intelligence deployment for the
owner chat when `INTELLIGENCE_API_URL`, `INTELLIGENCE_GATEWAY_WS_URL` and
`CPK_INTELLIGENCE_API_KEY` are set. Intelligence then owns durable threads,
runs and memory, and OpenCompany supplies the `opencompany` AG-UI agent
(`src/lib/engine/copilotkit-agent.ts`, served by
`src/app/api/copilotkit/route.ts` through the v2 `CopilotRuntime` and
`createCopilotRuntimeHandler`).
- No Intelligence package, license file or project key is redistributed in this
repository, and the app keeps its local single-endpoint runtime as the default
when the three values are absent.
- A deployment that turns Intelligence on needs a valid license from
CopilotKit. Review its self-hosting/production license terms at
docs.copilotkit.ai. Do not describe such a deployment as fully open source.

## What is and isn't freely redistributable

Freely redistributable as MIT: this repository's application code and its MIT
dependencies (subject to their own notices).

Not covered by this repository's MIT license:

- CopilotKit Intelligence (self-hosted, separately licensed), when you enable it.
- Your model provider's API and terms.
- Any deployment, email, payment or connected-app provider you wire in.
- Third-party assets or customer content you load into a deployment.

No claim is made that an assembled production stack including those services is
free to redistribute. Keep this file with any fork.
