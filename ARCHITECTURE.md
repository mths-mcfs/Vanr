# Architecture

Vanr is a Bun workspace where people and AI agents share chat, wiki pages, databases, routines and connectors. This guide maps the package boundaries, the server's domain layout and the invariants that keep changes safe.

## Monorepo map and boundaries

Dependencies flow from shared contracts and pure logic toward runtime shells and apps. Avoid package cycles and keep server-only concerns out of browser packages.

| Path | Role and boundary |
| --- | --- |
| `packages/contract` | Shared API/data contracts, schemas and crypto primitives. No runtime or database dependencies. |
| `packages/product` | Product metadata shared by server, runner, desktop and manifests. |
| `packages/core` | Pure, browser-safe domain logic: wiki links and props, formulas, command policy, effects gate, process specs, recurrence, runner protocol and search queries. |
| `packages/engine` | Server-only database schema and Drizzle migrations (`packages/engine/drizzle`), search, sealing, blobs, usage contracts and runner update signing. |
| `packages/liquid-glass` | Visual WebGL2 layer loaded lazily by UI surfaces that use it. |
| `packages/ui` | Shared React components, styles and the component gallery (`bun run --cwd packages/ui gallery:build`). |
| `packages/client` | Typed HTTP/realtime client and React hooks consumed by the web app and tests. `src/contract-schemas.ts` is generated. |
| `packages/desk-runtime` | Server-side Desk runtime used by `apps/server` for support bridges and Desk integrations (distinct from `apps/desktop`). |
| `apps/server` | Hono HTTP/WebSocket API, Better Auth, Drizzle persistence, DBOS durable workflows, runner pairing, integrations and agent runtime. |
| `apps/web` | React + Vite client served by the server from `WEB_DIST`, or by the dev proxy. |
| `apps/runner` | Runner CLI and sandboxed executor, bundled as `vanr-runner.mjs` for Node.js 22+ or Bun. |
| `apps/desktop` | Electrobun native desktop shell packaging the setup/pairing view and embedded runner, loading the configured Vanr server URL. |

Boundary rules:

- `@vanr/contract`, `@vanr/product` and `@vanr/core` stay free of Node-only and database imports so browser and server can share them.
- `@vanr/engine` and `@vanr/desk-runtime` are server-side infrastructure (schema, migrations, search, sealing, update signing, Desk runtime). Browser packages and `apps/desktop` never import them or `apps/server`.
- `apps/server` composes `@vanr/engine`, `@vanr/core`, `@vanr/contract`, `@vanr/product` and `@vanr/desk-runtime`.
- `apps/web` composes `@vanr/client`, `@vanr/contract`, `@vanr/core`, `@vanr/product`, `@vanr/ui` and the lazy `@vanr/liquid-glass` layer.
- `apps/runner` shares contracts, product metadata and pure core logic; `apps/desktop` composes `@vanr/contract`, `@vanr/product`, Electrobun and the built runner bundle without importing server routes or the web app.
- Generated artifacts such as `packages/client/src/contract-schemas.ts` and Drizzle migration metadata are not edited by hand.

## Server domains (`apps/server/src/`)

`apps/server/src/` is organized by domain. The application shell (`index.ts`, `server.ts`, `app.ts`, `config.ts`, `context.ts`, `auth.ts`, `http.ts`, `logger.ts`) wires middleware, configuration and dependencies; domain folders hold behavior and co-located tests.

| Folder | Responsibility |
| --- | --- |
| `runtime/` | Agent turn runtime, prompt, tools, coordinator, code mode, compaction, preview and remote harness. |
| `processes/` | Durable process motor, policies, effects ports, executors, simulation and worker loop. |
| `routines/` | Recurring routines, scheduling, lifecycle, execution runs and triggers. |
| `debates/` | Debate workflow, prompts, synthesis, visibility and checking. |
| `wiki/` | Wiki pages, access, annotations, checks, collaboration, Git sync (`wiki/git/`), links, Markdown, mentions, vault and watchers. |
| `calendar/` | Calendar events, agenda projection, CalDAV, Google Calendar and ICS feeds. |
| `notify/` | Notification inbox and sources, delivery, request state, settings, text and web push. |
| `drive/` | Files, artifacts, quotas and document extraction workers (`extract-core`, native extractor, worker entry). |
| `memory/` | Agent memories and instructions, consolidation, reviews and visibility views. |
| `bases/` | Structured databases, rows, links, queries, writes, I/O and undo. |
| `assignments/` | Assignment engine, budgets, lifecycle, proofs, verification and tools. |
| `decisions/` | Decision queue, coverage and projectors. |
| `desk/` | Desk domain: outcomes, outbound delivery ownership, fencing, retries and customer support workflows. |
| `integrations/` | Connectors, mail, OAuth, GitHub, SQL guards, network policy, storage, desk bridges and media adapters. |
| `plugins/` | Plugin service, sandbox, secrets, events, agent tools, skills, desk adapters and API gateway. |
| `realtime/` | WebSocket hub, browser sockets, AG-UI events, signals and coverage tracking. |
| `routes/` | Hono route registration per API area, calling domain modules rather than holding domain rules. |
| `runners/` | Runner hub and pairing, cloud runners, approvals, browser guard, code mode, credentials, network and jobs. |
| `events/` | Domain event bus and subscribers. |

Smaller cross-cutting modules stay at the root (`projects.ts`, `issues.ts`, `messages.ts`, `members.ts`, `channels.ts`, `search-index.ts` and similar). Add new domain behavior to its folder and keep route handlers thin.

Server conventions:

- Routes validate inputs, call one domain function and map its result or typed error. Authorization and resource lookup live in domain guards reused by routes, jobs and tools.
- Domain modules own transactions and locks. Database tables and migrations live in `@vanr/engine`; domain code imports the Drizzle schema from `@vanr/engine/db`.
- Background work flows through the `outbox`, domain events and DBOS workflows; long-running agent, process, routine and runner work lives in its own domain folder.
- Co-locate tests with the module in `apps/server/src/**` or place cross-cutting scenario tests in `apps/server/test/**`. Route tables are registered from `routes/` into the Hono app in `app.ts`.
- Prefer extracting a focused submodule over growing a file past the architecture limits described below.

### Request and agent flow

1. `server.ts` builds the dependency object (`AppDeps` from `context.ts`), starts storage and background workers, wires the Hono app created in `app.ts` for HTTP requests, and handles WebSocket upgrades directly.
2. In `app.ts`, session middleware runs on `/api/v1/*` and `registerWorkspaceScope` enforces workspace scoping for workspace routes, with two explicit bypasses that use their own auth paths: signed webhooks (`/api/v1/hooks/*`, `/api/v1/webhooks/bridges/*`, verified by signature) and `/api/v1/plugin-api/*` (authenticated by the plugin gateway). WebSocket upgrades bypass Hono: browser realtime (`/api/v1/realtime`), wiki collab and whiteboard collab verify origin and session during upgrade in `server.ts`, whereas runner sockets (`/api/v1/runners/connect`) upgrade first and authenticate during the subsequent `hello` handshake.
3. A route validates input and calls a domain module. The domain module applies its fail-closed guard, transaction or lock, writes through Drizzle and records domain events or outbox work.
4. `realtime/` delivers live updates to connected browsers; workers consume outbox entries, run processes and routines, and persist state transitions.
5. An agent turn enters through `runtime/`, calls tools through the effects gate, sends sandboxed commands to `runners/`, and records messages, tool calls, memory writes and usage against the same domain guards.
6. Runner and cloud work is asynchronous and retry-safe: idempotency keys and leases live in the database, and lock order is covered by the Postgres tests and mutants.

## Safety and correctness invariants

- **Fail-closed guards:** each resource has one access function and one boundary validator. Missing data, unknown roles or missing links deny by default; releasing access is always the explicit branch. Routes and jobs reuse those guards instead of duplicating checks.
- **Effects gate (`@vanr/core/effects`):** agent and process side effects pass through the effect class/risk gate (K0–K3, risk flags A/B/C and rule-of-two escalation). The gate can only tighten policy; `processes/motor-effects.ts` persists idempotency keys and approval decisions.
- **Runner sandbox:** Linux commands run under `bubblewrap` (`bwrap`) with `socat` for controlled networking and read-only snapshots. Network policy denies private addresses unless explicitly allowed; the runner's validation and staging paths guard promotions and browser profiles.
- **Agent state writes:** `apps/server/test/agent-state-writes.test.ts` is an allowlist of every code path that writes agent-owned tables. New writes fail the test until they are added with their lock/guard justification, and entries must match the moved file paths.
- **Postgres lock mutants:** `scripts/ci/mutants.ts` and `scripts/ci/run-mutant-check.ts` re-run forced lock and race tests with locks disabled or weakened; each mutant must fail for the expected outcome. CI runs the full mutant matrix against a real Postgres with pgvector.
- **File-size ratchet:** `scripts/ci/check-file-sizes.ts` enforces `MAX_LINES = 800` for production `.ts`/`.tsx` files. New files cannot exceed 800 lines; legacy files listed in `scripts/ci/file-size-baseline.json` cannot grow and must be removed from the baseline once they shrink to 800 or fewer. Run `bun scripts/ci/check-file-sizes.ts --write-baseline` only to refresh legacy caps after a deliberate shrink or move.
- **Fail-closed configuration:** production settings are validated strictly in `apps/server/src/config.ts`; missing secrets or unsafe URLs fail startup instead of silently degrading.
- **Desk operational destination:** every message admitted into Desk has a durable, verifiable and authorized operational destination — replied, `no_reply` with an audited reason, or a person notified; `log.warn` is never a terminal state. Outbound delivery requires claim ownership (`delivery_claim_token` and monotonic `delivery_attempt` checked against database time) before HTTP launch while preserving late post-launch gateway confirmations (`ambiguous → sent`) without regressing confirmed deliveries.

## Observability and multi-instance evolution

- **Correlation (`log-context.ts`, `logger.ts`):** HTTP middleware sanitizes `X-Request-Id` (replacing missing/invalid values with a UUID), echoes it in responses, and binds `AsyncLocalStorage` context (`requestId`, `runId`, `processRunId`, `workspaceId`) so `app.onError`, agent turns (`runtime/executor.ts`, `runtime/complete.ts`), and process steps (`processes/motor-exec.ts`) emit correlated JSON logs automatically.
- **Readiness (`GET /api/v1/ready`):** separated from `/api/v1/health`, reports `503` while `starting`, `draining` (during `DRAIN_GRACE_MS` on shutdown), `stopped`, or on database error, and `200 { ready: true, role, database: "ok" }` once ready.
- **Metrics (`GET /api/v1/metrics`, `metrics.ts`):** fail-closed — returns `404` when `METRICS_TOKEN` is unset and `401` on invalid Bearer token. Serves Prometheus text (`text/plain; version=0.0.4`) or JSON (`?format=json` / `Accept: application/json`) using matched Hono route templates (unmatched paths collapse to `__other__`, and pairing codes are never emitted), with HTTP request/duration, AI call/cost, and live gauges (`outboxPending`, `outboxFailed`, `activeRuns`, `runnersConnected`, `browserSocketsConnected`).
- **Single-instance handoff:** `INSTANCE_LOCK_WAIT_MS` retries the exclusive Postgres advisory lock (`7_310_012`) during rolling restarts (`instance-lock.ts`); `DRAIN_GRACE_MS` marks `/api/v1/ready` as `draining` before refusing new requests in `server.ts`. Drizzle Postgres migrations serialize under a dedicated advisory lock (`7_310_014`).
- **Cluster mode and shared state:** `INSTANCE_MODE=cluster` requires `DATABASE_URL` and a stable non-`local` `INSTANCE_ID` (or `DBOS__VMID`). Each cluster replica holds `INSTANCE_LOCK` (`7_310_012`) in `shared` mode (preventing mixed `single` + `cluster` deployments and enforcing a single active `DURABLE_VERSION` across live replicas in the current database via session-level `set_config('application_name', ...)` under `CLUSTER_VERSION_LOCK` `7_310_015`, rejecting unrecognized holders) and an exclusive per-replica advisory lock on `executorLockKey(INSTANCE_ID)` (passed as DBOS `executorID` so startup workflow recovery never steals another live replica's workflows). Switching from `single` to `cluster` fails closed while pending/enqueued `local` DBOS workflows remain (`assertNoLegacyLocalWorkflows`), closed sign-up (`SIGNUP_OPEN=false`) requires at least one bootstrapped user before cluster replicas start, and global interrupted-run/job recovery is skipped on cluster startup so joining replicas never corrupt live runs. `LeaderElector` (`cluster/leader.ts`, `7_310_013`) gates periodic file/search sweeps (rechecked before each service); `REALTIME_BROKER=postgres` attaches `PostgresNotifyBroker` (`realtime/broker.ts`) to `Hub` (`Publisher`) with FIFO-serialized publications, awaitable cross-node `drop_session`/`drop_user` revocation propagation, fail-closed delivery-time authorization (`canDeliverToSocket`) against Postgres so revoked sockets cannot receive local or remote events even if a revocation notification fails, and protocol-native resync frames on >7,500B payloads; `PostgresRateLimitStore` (`rate-limit.ts`, transactional `pg_advisory_xact_lock` + `UNLOGGED` table, fail-closed) backs search Q&A and routine webhook limiters in cluster mode (Better Auth's built-in per-IP rate limiter currently remains process-local).

## Web client (`apps/web/src/`)

The web app uses React and Vite and talks to the server through `@vanr/client`. `apps/web/src/app/areas.ts` maps each area (`chat`, `wiki`, `files`, `work`, `agents`, `control`, `sectors`, `processes`, `decisions`, `debates`, `desk`, `shell`, `account`) to a lazy `import()` of its `areas/<area>/module.ts`. A route loads only its area module, so heavy editors, calendars, graph views and whiteboards stay out of unrelated screens.

Each area owns its screens, hooks, components and co-located CSS under `areas/<area>/` (for example `areas/wiki/styles/` and `areas/work/`), keeping styles next to the markup that uses them. Shared UI primitives live in `@vanr/ui`; shared API contracts and hooks live in `@vanr/client` and `@vanr/contract`. The desktop app (`apps/desktop`) packages the Electrobun setup/pairing shell and local runner bundle, then loads the configured Vanr server URL rather than bundling the web app directly.

## Testing and CI

- Root `bun test` runs server, runner, engine, core, UI, client and script tests. The web tests run from `apps/web` with a DOM in their own CI job.
- CI shards the root and web suites using recorded timings in `scripts/ci/test-timings.json` and `scripts/ci/web-test-timings.json`.
- The Postgres CI job uses a real `pgvector/pgvector` service for migration, route, concurrency and lock tests, plus the mutant matrix.
- The sandbox CI job installs `bubblewrap`, `socat` and `ripgrep`, requires unprivileged user namespaces and fails if any sandbox attack test is skipped.
- The lint job runs `bunx biome ci .` and the file-size ratchet. The workflows job runs `actionlint` and `zizmor`; the secrets job runs `gitleaks` over pull requests and `main`.
- Before opening a change, run the light local checks: `bunx biome ci .`, `bun run typecheck`, `bun scripts/ci/check-file-sizes.ts` and the tests of the files touched. Full suites, builds and end-to-end journeys run in CI.
