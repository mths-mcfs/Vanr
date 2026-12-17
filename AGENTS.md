# AGENTS.md

Vanr is an open source workspace where people and AI agents work together: chat, wiki, databases, routines and connectors. Bun monorepo: apps in `apps/`, shared packages in `packages/`.

## Verification

Locally, before saying a change is done, run only the light checks: from the repo root, `bunx biome ci .` and `bun run typecheck`; then the tests of the files you touched (`bun test <file>` in the package that owns them). Don't run the full test suites, `bun run build` or the end-to-end journeys on your machine: CI runs all of them on every pull request and on every push to `main` (the root `bun test`, the `web` job with the web tests and build, and the `e2e` job), and their results are the gate. A branch with no open pull request gets no CI run, so open the pull request before you rely on it. When you need evidence from a journey, read the head's CI run and download the `e2e-playwright-attempt-N` artifact, which holds the Playwright trace and report. If a failure can't be explained from that artifact, run a single journey locally with `bun run e2e -g '<journey>' --workers=1` inside `apps/web` (add `--project en` or `--project pt-BR` to run one language), one at a time. The web's end-to-end journeys (Playwright, `bun run e2e` inside `apps/web`) boot the real server on an in-memory PGlite per worker and run in the `e2e` CI job; new journeys build on the fixtures in `apps/web/e2e/fixtures.ts`. CI (`.github/workflows/ci.yml`) also runs the UI gallery build (`bun run --cwd packages/ui gallery:build`), the runner's sandbox tests (they need bubblewrap and socat) and the Postgres-backed tests. Those skip unless `VANR_TEST_POSTGRES_URL` points to a throwaway Postgres with pgvector: the tests create databases on that server. The `postgres` job in `ci.yml` lists the files and the env flags of each run. A change under `.github/` must pass actionlint and zizmor, and gitleaks scans the commits of every PR and push for secrets; `ci.yml` pins the versions of all three.

## Architecture & invariants

### File size budget

A production TypeScript or TSX module in `apps/` or `packages/` has at most 800 lines. `scripts/ci/file-budget.test.ts` runs in the root `bun test` and fails with the file, its line count and its limit. CSS, the translation catalogs in `apps/web/src/messages/`, tests (`*.test.*`, `*.spec.*` and the `test/`, `tests/`, `testing/`, `__tests__/` and `e2e/` folders), `*.d.ts`, `apps/web/dev/`, `packages/ui/gallery/`, `dist/` and `generated/` are outside the budget.

- Files that had 800 lines or more when the budget started are listed in `scripts/ci/file-budget-allowlist.json` with a cap of their line count plus 50. A change that would push one past its cap moves code into a new module instead.
- After shrinking a listed file, run `bun scripts/ci/file-budget.ts --tighten`. It lowers each cap to the current line count plus 50, never raises one, and drops the entries of removed files and of files at 750 lines or fewer. An entry whose file is gone, or whose cap is 800 or less, fails the check.
- Raising a cap is the exception. Edit that one entry by hand, so the pull request diff shows it, and give the reason in the description. Don't run `--generate` on the existing allowlist: it rewrites every cap from the current files.

### Lock order

Every transaction that takes more than one lock takes them in the order its module documents. A new lock on the same tables follows that order:

- `apps/server/src/usage-ledger.ts`: `settle`, `record` and a `reserve` with no sector lock `workspaces FOR KEY SHARE` first and `budget_counters FOR UPDATE` second, and `settle` claims its reservation row between the two. Both lock their rows in `compareUtf8` order, which matches Postgres `COLLATE "C"`, and follow the parent-before-child order of the `DELETE FROM workspaces` cascade. A `reserve` for a sector locks `sectors FOR NO KEY UPDATE` before `budget_counters FOR UPDATE` and skips the explicit workspace lock. Its inserts into `usage_reservations` and `budget_counters` still take `workspaces FOR KEY SHARE` through their foreign keys, so a concurrent `DELETE FROM workspaces` can still abort one of the two transactions with `40P01`.
- `apps/server/src/processes/service.ts`: a write to an existing process locks the sector `FOR SHARE`, then the process `FOR UPDATE`. A publish and a restore then read the person's roles again `FOR SHARE` (`stillManages`). A launch in `apps/server/src/processes/motor.ts` locks the sector `FOR SHARE` and the process `FOR SHARE`, rechecks an HTTP launch's roles with `stillManages`, and only then inserts into `process_runs`.
- `apps/server/src/runtime/compaction.ts`: the referenced `messages FOR SHARE`, then the channel advisory locks in JavaScript `.sort()` order, then `thread_compaction_archives`.
- `apps/server/src/routes/routines.ts`: `reversible_actions` before `routines`, the order of `applyUndo` in `apps/server/src/control.ts`.
- `apps/server/src/integrations/usage.ts`: `pg_advisory_xact_lock` on the quota's scope before counting and inserting usage rows.
- Queue workers (`events/bus.ts`, `integrations/connector-tasks.ts`, `notify-delivery.ts`, `drive-extract.ts`) claim due rows with `FOR UPDATE SKIP LOCKED`, so a concurrent claim skips a row another transaction holds. Once a claim's lease runs out, another worker can take the row again even if the first one is still working. The leases are `available_at` in the event bus (`domain_events`), `lease_until` in connector tasks, `lockedAt` plus 5 minutes in `notify-delivery.ts`, and `extractClaimedAt` plus 10 minutes in the Drive extraction.

Test a lock against a real Postgres (`VANR_TEST_POSTGRES_URL`) and list the test file in the `postgres` job of `ci.yml`. PGlite runs one connection, so it can't show one transaction waiting on another.

### Access checks

One function decides access to a resource and fails closed. In `apps/server/src/processes/service.ts`, `sectorProcessAccess` and `processAccess` return the access or throw:

- An admin or owner of the workspace (`can(me.role, "configure")`) reaches every sector of that workspace without being a sector member.
- A process in another workspace, or in a sector the member doesn't belong to, answers 404, the same as a process that doesn't exist.
- A member who sees the process but can't `manage` it gets 403 on a change.

Routes call that function and don't repeat role checks. A new kind of resource gets its own function with the same three outcomes.

### One source of truth

Roles, permissions (`can`) and API types live in `packages/contract`, and tables live in `packages/engine/src/db/schema`. The server, the engine and the web import a rule, constant or status from the module that defines it. Don't copy one into another layer, because copies drift apart.
