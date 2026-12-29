// DBOS durable engine (5.3.0): fixed DURABLE_VERSION, stable workflow/step shapes (use patch or fork), advisory-locked migration before launch, small pool.
import { DBOS } from "@dbos-inc/dbos-sdk";
import postgres from "postgres";
import type { AppDeps } from "./context";

export const DURABLE_APP = "vanr";
export const DURABLE_SCHEMA = "dbos";
const MIGRATE_LOCK = 7_310_011;

export interface DurableConfig {
  url: string;
  version: string;
  poolSize: number;
  executorId?: string;
}

/** Uses non-blocking `pg_try_advisory_lock` loop because `CREATE INDEX CONCURRENTLY` deadlocks against blocking locks. */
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

/** Tracks active workflows so shutdown drains them before `DBOS.shutdown()` closes the pool. */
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

export function isDurableStopping(): boolean {
  return stopping;
}

/** Binds live `AppDeps` getter; rejects a second DBOS owner in the same process. */
export function bindDurableDeps(getDeps: () => AppDeps): () => void {
  if (depsGetter !== null) {
    throw new Error("durable engine deps already bound in this process");
  }
  depsGetter = getDeps;
  return () => {
    if (depsGetter === getDeps) depsGetter = null;
  };
}

export function getDurableDeps(): AppDeps {
  if (!depsGetter) throw new Error("durable engine deps are not bound in this process");
  return depsGetter();
}

export function isDurableActive(): boolean {
  return launched && owner !== null && depsGetter !== null;
}

export function durableVersion(): string | null {
  return owner?.version ?? null;
}

/** Uses DBOS unless `deps` swaps `db`, `now`, or `hub` (keeps instrumented test doubles local). */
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

/** Lists active DBOS entity IDs so legacy sweepers exclude them before `LIMIT`. */
export async function listActiveWorkflowIds(prefix: string, version: string): Promise<Set<string>> {
  const { active } = await partitionPendingWorkflows(prefix, version);
  return active;
}

/** Splits pending workflows into current-version (`active`) and older-version (`staleVersion`). */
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

export async function assertNoLegacyLocalWorkflows(url: string, executorId: string): Promise<void> {
  if (!executorId || executorId === "local") return;
  const sql = postgres(url, {
    max: 1,
    onnotice: () => {},
    connection: { application_name: "vanr_durable_check" },
  });
  try {
    const [row] = await sql<{ n: number }[]>`
      select count(*)::int as n
      from ${sql(DURABLE_SCHEMA)}.workflow_status
      where executor_id = 'local' and status in ('PENDING', 'ENQUEUED')`;
    const count = row?.n ?? 0;
    if (count > 0) {
      throw new Error(
        `Cannot start cluster replica '${executorId}' while ${count} pending/enqueued single-instance ` +
          "('local') DBOS workflow(s) exist. Drain them in single mode before switching to INSTANCE_MODE=cluster.",
      );
    }
  } finally {
    await sql.end({ timeout: 5 }).catch(() => {});
  }
}

/** Single DBOS instance per process; workflows must be registered before calling. */
export async function launchDurable(cfg: DurableConfig): Promise<{ stop(): Promise<void> }> {
  if (owner) throw new Error("durable engine already launched in this process");
  owner = cfg;
  try {
    await migrateDurable(cfg.url);
    if (cfg.executorId && cfg.executorId !== "local") {
      await assertNoLegacyLocalWorkflows(cfg.url, cfg.executorId);
    }
    DBOS.setConfig({
      name: DURABLE_APP,
      systemDatabaseUrl: cfg.url,
      systemDatabaseSchemaName: DURABLE_SCHEMA,
      systemDatabasePoolSize: cfg.poolSize,
      applicationVersion: cfg.version,
      ...(cfg.executorId ? { executorID: cfg.executorId } : {}),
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
      // Drain in-flight workflows before DBOS.shutdown() closes the pool.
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
