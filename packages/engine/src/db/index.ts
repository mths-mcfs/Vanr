import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import { migrate as migratePostgres } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { lockDataDir } from "./lock";
import * as schema from "./schema";

export { insertDomainEvent } from "./events";
export { schema };
export type Schema = typeof schema;
export type Db = PgDatabase<PgQueryResultHKT, Schema>;

export const MIGRATIONS_DIR = fileURLToPath(new URL("../../drizzle", import.meta.url));

/** Where the database lives. A PGlite `dataDir` of null keeps it in memory. */
export type DbTarget = { kind: "postgres"; url: string } | { kind: "pglite"; dataDir: string | null };

export interface OpenDb {
  db: Db;
  kind: DbTarget["kind"];
  close(): Promise<void>;
}

/** Runs `fn` once; later calls get the same promise. */
function once(fn: () => Promise<void>): () => Promise<void> {
  let done: Promise<void> | null = null;
  return () => {
    done ??= fn();
    return done;
  };
}

let memorySnapshot: Promise<Blob | File> | null = null;

async function buildMemorySnapshot(): Promise<Blob | File> {
  const seed = new PGlite({ extensions: { pg_trgm } });
  try {
    await migratePglite(drizzlePglite({ client: seed, schema }), { migrationsFolder: MIGRATIONS_DIR });
    return await seed.dumpDataDir("none");
  } finally {
    try {
      if (!seed.closed) await seed.close();
    } catch {
      // Seed cleanup failed; keep the seed outcome.
    }
  }
}

function getMemorySnapshot(): Promise<Blob | File> {
  if (!memorySnapshot) {
    const pending = buildMemorySnapshot().catch((e) => {
      if (memorySnapshot === pending) memorySnapshot = null;
      throw e;
    });
    memorySnapshot = pending;
  }
  return memorySnapshot;
}

/**
 * Opens the database and applies the migrations: a real Postgres when there is a URL, otherwise
 * PGlite (Postgres compiled to WASM) in a directory or in memory, for development and tests.
 * The initial migration creates the `pg_trgm` extension, so PGlite loads it up front. A PGlite
 * directory can only be open once at a time: a second open rejects instead of sharing it.
 */
export async function openDb(target: DbTarget): Promise<OpenDb> {
  if (target.kind === "postgres") {
    const sql = postgres(target.url, { max: 10, onnotice: () => {} });
    const close = once(() => sql.end({ timeout: 5 }));
    try {
      const db = drizzlePostgres({ client: sql, schema });
      await migratePostgres(db, { migrationsFolder: MIGRATIONS_DIR });
      return { db, kind: "postgres", close };
    } catch (e) {
      await close();
      throw e;
    }
  }
  const extensions = { pg_trgm };
  const release = target.dataDir ? lockDataDir(target.dataDir) : () => {};
  let client: PGlite | null = null;
  try {
    if (target.dataDir === null) {
      const loadDataDir = await getMemorySnapshot();
      client = new PGlite({ extensions, loadDataDir, relaxedDurability: true });
      await client.waitReady;
    } else {
      client = target.dataDir ? new PGlite(target.dataDir, { extensions }) : new PGlite({ extensions });
    }
    const db = drizzlePglite({ client, schema });
    if (target.dataDir !== null) {
      await migratePglite(db, { migrationsFolder: MIGRATIONS_DIR });
    }
    const opened = client;
    const close = once(async () => {
      try {
        await opened.close();
      } finally {
        release();
      }
    });
    return { db, kind: "pglite", close };
  } catch (e) {
    try {
      if (client && !client.closed) await client.close();
    } catch {
      // The open already failed; that error is the one to report.
    }
    release();
    throw e;
  }
}

/** `DATABASE_URL` selects Postgres; otherwise PGlite under `DATA_DIR` (`memory` keeps it in memory). */
export function dbTargetFromEnv(env: { DATABASE_URL?: string; DATA_DIR?: string }): DbTarget {
  if (env.DATABASE_URL) return { kind: "postgres", url: env.DATABASE_URL };
  const dir = env.DATA_DIR ?? ".data";
  return { kind: "pglite", dataDir: dir === "memory" ? null : `${dir}/db` };
}
