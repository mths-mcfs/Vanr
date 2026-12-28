// Holds a transaction at a lock point; VANR_TEST_DROP_LOCKS=1 drops locks for CI.
import { type Db, schema } from "@vanr/engine/db";
import { sql } from "drizzle-orm";
import type postgres from "postgres";

// Mutant mode: leaves locks out.
export const DROP_LOCKS = process.env.VANR_TEST_DROP_LOCKS === "1";
// Ordering mutant: drops ordered FOR UPDATE locks (e.g. calendar family).
export const DROP_ORDERED_LOCKS = process.env.VANR_TEST_DROP_ORDERED_LOCKS === "1";
const ordered = (q: Any): boolean => / order by /.test(q?.toSQL?.().sql ?? "");

export interface Hooks {
  after?: { kind: "select" | "update"; match?: string; run: () => Promise<void> };
  before?: { kind: "select"; run: () => void };
  nested?: boolean;
  pids: Set<number>;
}

// biome-ignore lint/suspicious/noExplicitAny: the double wraps drizzle's builders, whatever their type
type Any = any;

export function wrapQuery(q: Any, done: (query: Any) => Promise<void>): Any {
  return new Proxy(q, {
    get(target, prop) {
      if (prop === "for" && (DROP_LOCKS || (DROP_ORDERED_LOCKS && ordered(target))))
        return () => wrapQuery(target, done);
      if (prop === "then") {
        return (ok: (v: unknown) => unknown, fail: (e: unknown) => unknown) =>
          target
            .then(async (v: unknown) => {
              await done(target);
              return v;
            })
            .then(ok, fail);
      }
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const out = value.apply(target, args);
        return out && typeof out === "object" ? wrapQuery(out, done) : out;
      };
    },
  });
}

export const sqlText = (q: Any): string =>
  (q?.queryChunks ?? []).map((c: Any) => (Array.isArray(c?.value) ? c.value.join("") : "")).join("");

export function instrumented(db: Db, hooks: Hooks): Db {
  return new Proxy(db, {
    get(target, prop) {
      if (prop !== "transaction") return Reflect.get(target, prop, target);
      return (fn: (tx: Any) => Promise<unknown>) =>
        target.transaction(async (tx) => {
          // postgres-js returns the rows; PGlite returns { rows }.
          const res: Any = await tx.execute(sql`select pg_backend_pid() as pid`);
          const me = (Array.isArray(res) ? res : (res?.rows ?? []))[0];
          if (typeof me?.pid === "number") hooks.pids.add(me.pid);
          const fired = new Set<string>();
          const tap = (kind: "select" | "update") => (q: Any) => {
            if (hooks.before?.kind === kind && !fired.has(`before:${kind}`)) {
              fired.add(`before:${kind}`);
              hooks.before.run();
            }
            return wrapQuery(q, async (query) => {
              if (
                hooks.after?.kind === kind &&
                !fired.has(`after:${kind}`) &&
                (!hooks.after.match || query.toSQL().sql.includes(hooks.after.match))
              ) {
                fired.add(`after:${kind}`);
                await hooks.after.run();
              }
            });
          };
          const wrap = (inner: Any): Any =>
            new Proxy(inner, {
              get(t, p) {
                const value = Reflect.get(t, p, t);
                if (p === "transaction" && hooks.nested)
                  return (nested: (tx: Any) => Promise<unknown>) =>
                    value.call(t, (s: Any) => nested(wrap(s)));
                if (p === "execute" && DROP_LOCKS)
                  return (q: Any) =>
                    sqlText(q).includes("pg_advisory_xact_lock") ? Promise.resolve([]) : value.call(t, q);
                if (p === "select" || p === "update")
                  return (...args: unknown[]) => tap(p)(value.apply(t, args));
                return typeof value === "function" ? value.bind(t) : value;
              },
            });
          return fn(wrap(tx));
        });
    },
  });
}

export function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => {
    open = r;
  });
  return { open, opened };
}

// Dumps pg_stat_activity and pg_locks when B fails to wait on A.
export async function diagnose(admin: postgres.Sql, label: string, a: number[], b: number[]) {
  const pids = [...a, ...b];
  const activity = await admin`
    select pid, state, wait_event_type, wait_event, left(query, 200) as query
    from pg_stat_activity where pid = any(${admin.array(pids)}::int[])`;
  const locks = await admin`
    select pid, locktype, mode, granted, database, relation::regclass::text as relation,
      transactionid::text as transactionid, virtualxid
    from pg_locks where pid = any(${admin.array(pids)}::int[]) or not granted order by pid, granted`;
  return [
    `LOCK_WAIT_TIMEOUT(${label}): B neither passed its step nor waited on a lock within ${WAIT_MS} ms`,
    `pids: A=${JSON.stringify(a)} B=${JSON.stringify(b)}`,
    `pg_stat_activity: ${JSON.stringify(activity)}`,
    `pg_locks: ${JSON.stringify(locks)}`,
  ].join("\n");
}

export const WAIT_MS = 5_000;

// Holds A at kind query until B waits (pg_stat_activity Lock) or passes.
export async function forcedPair<T>(
  admin: postgres.Sql,
  label: string,
  kind: "select" | "update",
  start: (side: "A" | "B", hooks: Hooks) => Promise<T>,
  {
    match,
    bKind = kind,
    bMatch = match,
  }: { match?: string; bKind?: "select" | "update"; bMatch?: string } = {},
): Promise<{ a: T; b: T; aPids: number[]; bPids: number[] }> {
  const aPids = new Set<number>();
  const bPids = new Set<number>();
  const held = gate();
  const release = gate();
  let bPassed = false;
  const running: Promise<unknown>[] = [];
  try {
    const a = start("A", {
      pids: aPids,
      after: {
        kind,
        match,
        run: async () => {
          held.open();
          await release.opened;
        },
      },
    });
    running.push(a);
    const first = await Promise.race([
      held.opened.then(() => "held" as const),
      a.then(
        () => "ended" as const,
        () => "ended" as const,
      ),
    ]);
    if (first === "ended") throw new Error(`LOCK_WAIT_TIMEOUT(${label}): A ended before its hold point`);
    const b = start("B", {
      pids: bPids,
      after: {
        kind: bKind,
        match: bMatch,
        run: async () => {
          bPassed = true;
        },
      },
    });
    running.push(b);
    b.catch(() => undefined);
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      if (bPassed) break;
      const bPid = [...bPids][0];
      if (bPid !== undefined) {
        const [row] = await admin<{ wait_event_type: string | null }[]>`
          select wait_event_type from pg_stat_activity where pid = ${bPid}`;
        if (row?.wait_event_type === "Lock") break;
      }
      if (Date.now() > deadline) throw new Error(await diagnose(admin, label, [...aPids], [...bPids]));
      await Bun.sleep(25);
    }
    release.open();
    const [ra, rb] = await Promise.all([a, b]);
    return { a: ra, b: rb, aPids: [...aPids], bPids: [...bPids] };
  } finally {
    release.open();
    await Promise.allSettled(running);
  }
}

export function outcome(label: string, got: unknown, want: unknown) {
  if (JSON.stringify(got) !== JSON.stringify(want))
    throw new Error(
      `LOCK_OUTCOME_MISMATCH(${label}): got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`,
    );
}

// Runs `after` once the run-insert transaction commits; holding inside it would block PGlite's single-transaction queue and stall the releasing request.
export function afterRunRow(db: Db, after: () => Promise<void>): Db {
  return new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop !== "transaction") return typeof value === "function" ? value.bind(target) : value;
      return async (fn: (tx: Any) => Promise<unknown>, ...rest: Any[]) => {
        let wroteRun = false;
        const watched = (tx: Any) =>
          new Proxy(tx, {
            get(t, p) {
              const v = Reflect.get(t, p, t);
              if (p !== "insert") return typeof v === "function" ? v.bind(t) : v;
              return (table: unknown) => {
                if (table === schema.runs) wroteRun = true;
                return t.insert(table);
              };
            },
          });
        const out = await (target as Any).transaction((tx: Any) => fn(watched(tx)), ...rest);
        if (wroteRun) await after();
        return out;
      };
    },
  });
}

export function afterFirstTransaction(db: Db, then: Db): Db {
  let first = true;
  return new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop !== "transaction") return typeof value === "function" ? value.bind(target) : value;
      return (...args: Any[]) => {
        const use = first ? target : then;
        first = false;
        return (use as Any).transaction(...args);
      };
    },
  });
}
