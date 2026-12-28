// Single-instance Postgres advisory session lock; prevents a second server from marking active runs failed at boot.
import postgres from "postgres";

export const INSTANCE_LOCK = 7_310_012;

export class InstanceLocked extends Error {
  constructor() {
    super(
      `A server instance already runs on this database (advisory lock ${INSTANCE_LOCK} is held). ` +
        "The server runs as a single instance: stop the other one before starting this one.",
    );
    this.name = "InstanceLocked";
  }
}

export interface InstanceLock {
  release(): Promise<void>;
}

/** Opens a dedicated connection without lifetime/idle recycling so postgres-js never drops the lock. */
export async function holdInstanceLock(url: string, onLost: () => void = () => {}): Promise<InstanceLock> {
  let releasing = false;
  const sql = postgres(url, {
    max: 1,
    idle_timeout: 0,
    max_lifetime: 0,
    onnotice: () => {},
    connection: { application_name: "vanr_instance" },
    onclose: () => {
      if (!releasing) onLost();
    },
  });
  let ok = false;
  try {
    const [row] = await sql<{ ok: boolean }[]>`select pg_try_advisory_lock(${INSTANCE_LOCK}) as ok`;
    ok = row?.ok === true;
  } finally {
    if (!ok) {
      releasing = true;
      await sql.end({ timeout: 5 });
    }
  }
  if (!ok) throw new InstanceLocked();
  return {
    async release() {
      if (releasing) return;
      releasing = true;
      await sql`select pg_advisory_unlock(${INSTANCE_LOCK})`.catch(() => null);
      await sql.end({ timeout: 5 });
    },
  };
}
