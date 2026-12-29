import { createHash } from "node:crypto";
import postgres from "postgres";

export const INSTANCE_LOCK = 7_310_012;
export const CLUSTER_VERSION_LOCK = 7_310_015;
const RESERVED_LOCK_MIN = 7_310_010n;
const RESERVED_LOCK_MAX = 7_310_029n;
const VERSION_APP_PREFIX = "vanr_v:";

export type InstanceLockMode = "exclusive" | "shared";

export function durableVersionAppName(version: string): string {
  const hash = createHash("sha256").update(version, "utf8").digest("hex").slice(0, 16);
  return `${VERSION_APP_PREFIX}${hash}`;
}

export class DurableVersionMismatch extends Error {
  constructor(version: string) {
    super(
      `Cannot join cluster with DURABLE_VERSION=${version}: another live replica is running a different ` +
        "DURABLE_VERSION. Drain and stop replicas on the previous version before starting the new version.",
    );
    this.name = "DurableVersionMismatch";
  }
}

export function executorLockKey(instanceId: string): bigint {
  const digest = createHash("sha256").update(`vanr:executor:${instanceId}`, "utf8").digest();
  let key = digest.readBigUInt64BE(0) & 0x7fff_ffff_ffff_ffffn;
  if (key === 0n || (key >= RESERVED_LOCK_MIN && key <= RESERVED_LOCK_MAX)) {
    key += 1_000_000n;
  }
  return key;
}

export class InstanceLocked extends Error {
  constructor(lockKey: number | bigint = INSTANCE_LOCK) {
    super(
      lockKey === INSTANCE_LOCK
        ? `A server instance already runs on this database (advisory lock ${INSTANCE_LOCK} is held). ` +
            "The server runs as a single instance: stop the other one before starting this one."
        : `Advisory lock ${lockKey} is already held by another session.`,
    );
    this.name = "InstanceLocked";
  }
}

export interface InstanceLock {
  release(): Promise<void>;
}

export interface HoldInstanceLockOptions {
  waitMs?: number;
  pollMs?: number;
  signal?: AbortSignal;
  onWaiting?: (info: { elapsedMs: number; attempt: number }) => void;
  lockKey?: number | bigint;
  mode?: InstanceLockMode;
  durableVersion?: string;
  applicationName?: string;
}

export interface AcquireWithRetryOptions {
  waitMs?: number;
  pollMs?: number;
  signal?: AbortSignal;
  onWaiting?: (info: { elapsedMs: number; attempt: number }) => void;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function abortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error("The operation was aborted.");
  err.name = "AbortError";
  return err;
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function acquireWithRetry(
  tryLock: () => Promise<boolean>,
  opts: AcquireWithRetryOptions = {},
): Promise<boolean> {
  const rawWait = opts.waitMs ?? 0;
  const waitMs = Number.isFinite(rawWait) && rawWait > 0 ? rawWait : 0;
  const rawPoll = opts.pollMs ?? 250;
  const pollMs = Math.max(10, Number.isFinite(rawPoll) ? rawPoll : 250);
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? sleepWithSignal;
  const { signal, onWaiting } = opts;

  const start = now();
  const deadline = start + waitMs;
  let attempt = 0;

  while (true) {
    if (signal?.aborted) throw abortError(signal);
    attempt++;
    const locked = await tryLock();
    if (signal?.aborted) throw abortError(signal);
    if (locked) return true;
    const current = now();
    const remainingMs = deadline - current;
    if (waitMs === 0 || remainingMs <= 0) return false;
    onWaiting?.({ elapsedMs: Math.max(0, current - start), attempt });
    if (signal?.aborted) throw abortError(signal);
    await sleep(Math.min(pollMs, remainingMs), signal);
  }
}

export async function holdInstanceLock(
  url: string,
  onLost: () => void = () => {},
  opts: HoldInstanceLockOptions = {},
): Promise<InstanceLock> {
  const lockKey = opts.lockKey ?? INSTANCE_LOCK;
  const lockParam = typeof lockKey === "bigint" ? lockKey.toString() : lockKey;
  const mode = opts.mode ?? "exclusive";
  const versionApp = opts.durableVersion ? durableVersionAppName(opts.durableVersion) : null;
  const applicationName =
    opts.applicationName ?? (mode === "shared" && versionApp ? versionApp : "vanr_instance");
  let acquired = false;
  let releasing = false;

  const sql = postgres(url, {
    max: 1,
    idle_timeout: 0,
    max_lifetime: 0,
    onnotice: () => {},
    connection: { application_name: applicationName },
    onclose: () => {
      if (acquired && !releasing) onLost();
    },
  });

  let ok = false;
  try {
    if (mode === "shared" && versionApp && lockKey === INSTANCE_LOCK) {
      await sql`select set_config('application_name', ${versionApp}, false)`;
      const [applied] = await sql<{ app: string }[]>`select current_setting('application_name') as app`;
      if (applied?.app !== versionApp) {
        throw new DurableVersionMismatch(opts.durableVersion as string);
      }
      ok = await acquireWithRetry(async () => {
        const gateOk = await acquireWithRetry(
          async () => {
            const [row] = await sql<{ ok: boolean }[]>`
              select pg_try_advisory_lock(${CLUSTER_VERSION_LOCK}) as ok`;
            return row?.ok === true;
          },
          { waitMs: Math.max(opts.waitMs ?? 0, 5_000), pollMs: 10, signal: opts.signal },
        );
        if (!gateOk) throw new InstanceLocked(CLUSTER_VERSION_LOCK);
        try {
          const peers = await sql<{ application_name: string }[]>`
            select distinct a.application_name
            from pg_locks l
            join pg_stat_activity a on a.pid = l.pid
            where l.locktype = 'advisory'
              and l.classid = 0
              and l.objid = ${INSTANCE_LOCK}
              and l.objsubid = 1
              and l.granted
              and a.datname = current_database()
              and a.pid <> pg_backend_pid()`;
          if (peers.some((p) => p.application_name !== versionApp)) {
            throw new DurableVersionMismatch(opts.durableVersion as string);
          }
          const [row] = await sql<{ ok: boolean }[]>`
            select pg_try_advisory_lock_shared(${lockParam}::bigint) as ok`;
          return row?.ok === true;
        } finally {
          await sql`select pg_advisory_unlock(${CLUSTER_VERSION_LOCK})`.catch(() => null);
        }
      }, opts);
    } else {
      ok = await acquireWithRetry(async () => {
        const [row] =
          mode === "shared"
            ? await sql<{ ok: boolean }[]>`select pg_try_advisory_lock_shared(${lockParam}::bigint) as ok`
            : await sql<{ ok: boolean }[]>`select pg_try_advisory_lock(${lockParam}::bigint) as ok`;
        return row?.ok === true;
      }, opts);
    }
  } finally {
    if (!ok) {
      releasing = true;
      await sql.end({ timeout: 5 }).catch(() => {});
    }
  }

  if (!ok) throw new InstanceLocked(lockKey);
  acquired = true;

  return {
    async release() {
      if (releasing) return;
      releasing = true;
      await (mode === "shared"
        ? sql`select pg_advisory_unlock_shared(${lockParam}::bigint)`
        : sql`select pg_advisory_unlock(${lockParam}::bigint)`
      ).catch(() => null);
      await sql.end({ timeout: 5 });
    },
  };
}
