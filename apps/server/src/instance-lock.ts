import postgres from "postgres";

export const INSTANCE_LOCK = 7_310_012;

export class InstanceLocked extends Error {
  constructor(lockKey: number = INSTANCE_LOCK) {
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
  lockKey?: number;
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
    if (await tryLock()) return true;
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
  const applicationName = opts.applicationName ?? "vanr_instance";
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
    ok = await acquireWithRetry(async () => {
      const [row] = await sql<{ ok: boolean }[]>`select pg_try_advisory_lock(${lockKey}) as ok`;
      return row?.ok === true;
    }, opts);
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
      await sql`select pg_advisory_unlock(${lockKey})`.catch(() => null);
      await sql.end({ timeout: 5 });
    },
  };
}
