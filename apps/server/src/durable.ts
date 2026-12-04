// Durable engine (DBOS Transact 5.3.0). Whoever needs a workflow that
// survives a crash or a deploy registers the function here (`DBOS.registerWorkflow`, before DBOS launches)
// and the server starts DBOS once with `launchDurable`. Used by assignments, debates, and routines.
//
// The rules came from tests of the engine, and each one has
// a test in the durable engine tests or the assignment engine tests:
// 1. Version fixed by a variable (`DURABLE_VERSION`, default "1"), never the code hash. With the hash,
//    every deploy leaves the open workflow orphaned (`PENDING` forever, a message with nobody listening).
//    DBOS reads `DBOS__APPVERSION`, but the `applicationVersion` set here wins; the variable is ours.
// 2. Stable workflow code and state in our tables, read only inside a step. A new step
//    in the middle of the loop gives a determinism `ERROR` in the workflows that were already running.
// 3. An unavoidable change of shape: `DBOS.patch` (never right before a waiting `recv`) or
//    `forkWorkflow`, which creates a new ID (whoever keeps the ID follows the new one).
// 4. Migration of the `dbos` schema once, under a Postgres lock, before `launch` (which starts with
//    `runMigrations: false`). Two instances starting together on a fresh database deadlocked.
// 5. Small pool (`DURABLE_POOL`, default 4): DBOS only takes a node-postgres pool and it adds to
//    Drizzle's; with the defaults, 3 instances went past 90 of the 100 connections.
// Recovery: `launch` resumes the `PENDING` workflows with the same app name, the same version and the
// same executor (`local`): one server per database, as today.
import { DBOS } from "@dbos-inc/dbos-sdk";
import postgres from "postgres";
import type { AppDeps } from "./context";

/** Name of the application in DBOS. Recovery only picks up workflows with this name: do not change it. */
export const DURABLE_APP = "vanr";
export const DURABLE_SCHEMA = "dbos";
/** Key of the migration's `pg_advisory_lock` (fixed: two versions of the server use the same one). */
const MIGRATE_LOCK = 7_310_011;

export interface DurableConfig {
  /** The product's Postgres: the DBOS tables live in the `dbos` schema of the same database. */
  url: string;
  version: string;
  poolSize: number;
}

/**
 * Runs the DBOS migration once per database: whoever comes later waits for the lock and does nothing.
 * The wait is `pg_try_advisory_lock` in a loop, not `pg_advisory_lock`: the migration creates an index with
 * `CREATE INDEX CONCURRENTLY`, which waits for every running query in the database, including the one of whoever is
 * stuck on the lock; with the blocking lock the two instances locked each other (checked in
 * the durable engine tests).
 */
export async function migrateDurable(url: string): Promise<void> {
  const sql = postgres(url, {
    max: 1,
    onnotice: () => {},
    connection: { application_name: "vanr_migrate" },
  });
  try {
    for (;;) {
      const [row] = await sql<{ ok: boolean }[]>`select pg_try_advisory_lock(${MIGRATE_LOCK}) as ok`;
      if (row?.ok) break;
      await Bun.sleep(200);
    }
    try {
      await DBOS.migrate(url, { schemaName: DURABLE_SCHEMA });
    } finally {
      await sql`select pg_advisory_unlock(${MIGRATE_LOCK})`;
    }
  } finally {
    await sql.end({ timeout: 5 });
  }
}

let owner: DurableConfig | null = null;
let launched = false;
let stopping = false;
let trackedSinceLaunch = false;
let depsGetter: (() => AppDeps) | null = null;
const inFlightWorkflows = new Set<Promise<unknown>>();

/**
 * Tracks an in-process DBOS workflow execution so `launchDurable().stop()` drains it before
 * `DBOS.shutdown()` closes the system database pool.
 */
export function trackDurableWorkflow<T>(fn: () => Promise<T>): Promise<T> {
  trackedSinceLaunch = true;
  const p = fn();
  inFlightWorkflows.add(p);
  void p.then(
    () => {
      inFlightWorkflows.delete(p);
    },
    () => {
      inFlightWorkflows.delete(p);
    },
  );
  return p;
}

/** True while `launchDurable().stop()` is draining in-flight workflows before `DBOS.shutdown()`. */
export function isDurableStopping(): boolean {
  return stopping;
}

/**
 * Binds the live server's `AppDeps` getter for DBOS workflows (debates, routines). Only the server
 * starting the DBOS engine calls this; a second server in the same process is rejected instead of
 * overwriting or clearing an active DBOS owner's getter.
 */
export function bindDurableDeps(getDeps: () => AppDeps): () => void {
  if (depsGetter !== null) {
    throw new Error("durable engine deps already bound in this process");
  }
  depsGetter = getDeps;
  return () => {
    if (depsGetter === getDeps) depsGetter = null;
  };
}

/** Resolves the live `AppDeps` inside a DBOS workflow step. */
export function getDurableDeps(): AppDeps {
  if (!depsGetter) throw new Error("durable engine deps are not bound in this process");
  return depsGetter();
}

/** True once DBOS has launched and durable deps are bound in this process. */
export function isDurableActive(): boolean {
  return launched && owner !== null && depsGetter !== null;
}

/** Active DBOS `applicationVersion` (`DURABLE_VERSION`), or null when DBOS is inactive. */
export function durableVersion(): string | null {
  return owner?.version ?? null;
}

/**
 * True when a caller's `deps` should dispatch through DBOS rather than the local in-memory loop.
 * Test doubles that wrap `db`, `now`, or `hub` (e.g. `lock-double.ts` or custom-clock sweeps) stay on
 * the local path so their instrumentation intercepts every query.
 */
export function canUseDurable(deps: AppDeps): boolean {
  if (!isDurableActive() || !depsGetter) return false;
  const live = depsGetter();
  return deps === live || (deps.db === live.db && deps.now === live.now && deps.hub === live.hub);
}

export interface WorkflowSummary {
  workflowID: string;
  fork: number;
  status: string;
  applicationVersion?: string;
}

/**
 * Looks up the latest DBOS workflow for deterministic base ID `baseId` (matching `baseId` or `baseId:f<N>`).
 * Returns null if no DBOS workflow has ever existed for `baseId` (e.g. legacy pre-upgrade rows).
 */
export async function findLatestWorkflow(baseId: string): Promise<WorkflowSummary | null> {
  if (!isDurableActive()) return null;
  const rows = await DBOS.listWorkflows({
    workflow_id_prefix: baseId,
    loadInput: false,
    loadOutput: false,
  });
  let best: WorkflowSummary | null = null;
  for (const row of rows) {
    if (row.workflowID === baseId) {
      if (!best) {
        best = {
          workflowID: row.workflowID,
          fork: 0,
          status: row.status,
          applicationVersion: row.applicationVersion,
        };
      }
      continue;
    }
    if (!row.workflowID.startsWith(`${baseId}:f`)) continue;
    const suffix = row.workflowID.slice(baseId.length + 2);
    if (!/^\d+$/.test(suffix)) continue;
    const fork = Number(suffix);
    if (!best || fork > best.fork) {
      best = {
        workflowID: row.workflowID,
        fork,
        status: row.status,
        applicationVersion: row.applicationVersion,
      };
    }
  }
  return best;
}

/**
 * Lists all base entity IDs with an active (`PENDING` or `ENQUEUED`) DBOS workflow on `version` whose
 * workflow ID has the shape `<prefix><entityId>` or `<prefix><entityId>:f<N>`. Used by legacy sweepers
 * to exclude DBOS-owned executions BEFORE applying `LIMIT`, preventing starvation of legacy rows.
 */
export async function listActiveWorkflowIds(prefix: string, version: string): Promise<Set<string>> {
  const { active } = await partitionPendingWorkflows(prefix, version);
  return active;
}

/**
 * Partitions all `PENDING`/`ENQUEUED` DBOS workflows matching `prefix` into:
 * - `active`: entity IDs owned by `version` (current DBOS recovery owner),
 * - `staleVersion`: entity IDs whose `PENDING`/`ENQUEUED` workflow belongs to a different (older)
 *   `applicationVersion` so callers can cancel & fork them on `version` instead of treating them as legacy.
 */
export async function partitionPendingWorkflows(
  prefix: string,
  version: string,
): Promise<{ active: Set<string>; staleVersion: Set<string> }> {
  const active = new Set<string>();
  const staleVersion = new Set<string>();
  if (!isDurableActive()) return { active, staleVersion };
  const rows = await DBOS.listWorkflows({
    workflow_id_prefix: prefix,
    status: ["PENDING", "ENQUEUED"],
    loadInput: false,
    loadOutput: false,
  });
  for (const row of rows) {
    if (!row.workflowID.startsWith(prefix)) continue;
    const rest = row.workflowID.slice(prefix.length);
    const forkIdx = rest.indexOf(":f");
    const entityId = forkIdx >= 0 ? rest.slice(0, forkIdx) : rest;
    if (!entityId) continue;
    if (row.applicationVersion === version) {
      active.add(entityId);
    } else {
      staleVersion.add(entityId);
    }
  }
  for (const id of active) staleVersion.delete(id);
  return { active, staleVersion };
}

/**
 * Starts DBOS: migration under a lock, fixed version, small pool, warning-only log. The workflows have to be
 * registered before (before `launchDurable`). There is one DBOS per process: a second server in the same
 * process gets an error (the tests start one at a time).
 */
export async function launchDurable(cfg: DurableConfig): Promise<{ stop(): Promise<void> }> {
  if (owner) throw new Error("durable engine already launched in this process");
  owner = cfg;
  try {
    await migrateDurable(cfg.url);
    DBOS.setConfig({
      name: DURABLE_APP,
      systemDatabaseUrl: cfg.url,
      systemDatabaseSchemaName: DURABLE_SCHEMA,
      systemDatabasePoolSize: cfg.poolSize,
      applicationVersion: cfg.version,
      runMigrations: false,
      logLevel: "warn",
    });
    await DBOS.launch();
    launched = true;
    stopping = false;
    trackedSinceLaunch = false;
  } catch (err) {
    launched = false;
    stopping = false;
    trackedSinceLaunch = false;
    owner = null;
    throw err;
  }
  let stopped = false;
  return {
    async stop() {
      if (stopped) return;
      stopped = true;
      stopping = true;
      // Drain in-process workflows whose runs were aborted by `runtime.stop()` BEFORE `DBOS.shutdown()`
      // closes the system DB pool so steps finish recording cleanly without pool-ended errors.
      while (inFlightWorkflows.size > 0) {
        const snapshot = [...inFlightWorkflows];
        const done = await Promise.race([
          Promise.allSettled(snapshot).then(() => true),
          Bun.sleep(5_000).then(() => false),
        ]);
        if (!done) break;
      }
      const drainMs = trackedSinceLaunch ? 5_000 : undefined;
      launched = false;
      try {
        await DBOS.shutdown(drainMs ? { workflowCompletionTimeoutMS: drainMs } : undefined);
      } finally {
        stopping = false;
        trackedSinceLaunch = false;
        owner = null;
      }
    },
  };
}
