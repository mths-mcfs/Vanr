// A real Postgres for the tests that don't fit in PGlite (the single-instance lock, the ledger on Postgres).
// They run only where a disposable Postgres is available: the CI `postgres` job starts one and passes its
// URL in VANR_TEST_POSTGRES_URL. Never point it at a database you care about: each call creates a database
// there, cloning a shared migrated template database (built once per migration hash under a cross-process
// advisory lock) unless the caller requests an empty database or passes custom `create database` options.
import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MIGRATIONS_DIR, openDb } from "@vanr/engine/db";
import postgres from "postgres";

export const TEST_POSTGRES_URL = process.env.VANR_TEST_POSTGRES_URL;

/** Why the real Postgres tests are skipped here, for the test names. */
export const NO_POSTGRES = "needs VANR_TEST_POSTGRES_URL (the CI postgres job)";

/** Session advisory lock serializing template builds across processes sharing VANR_TEST_POSTGRES_URL. */
const TEMPLATE_LOCK_KEY = 7_310_099;

export interface TestDatabaseOptions {
  /** Create a fresh empty database instead of cloning the migrated template. */
  empty?: boolean;
  /** Raw clauses appended after `create database` (automatically bypasses the migrated template). */
  options?: string;
}

let databases = 0;
let cachedTemplateName: string | null = null;
let readyTemplate: string | null = null;
let buildingTemplate: Promise<string> | null = null;

function urlFor(name: string): string {
  if (!TEST_POSTGRES_URL) throw new Error(NO_POSTGRES);
  const url = new URL(TEST_POSTGRES_URL);
  url.pathname = `/${name}`;
  return url.toString();
}

function getTemplateName(): string {
  if (cachedTemplateName) return cachedTemplateName;
  const hash = createHash("sha256");
  const walk = (dir: string, rel: string) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      const key = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(fullPath, key);
      } else if (entry.isFile()) {
        hash.update(key);
        hash.update("\0");
        hash.update(readFileSync(fullPath));
        hash.update("\0");
      }
    }
  };
  walk(MIGRATIONS_DIR, "");
  cachedTemplateName = `vanr_tmpl_${hash.digest("hex").slice(0, 12)}`;
  return cachedTemplateName;
}

async function buildOrFindTemplate(tmpl: string): Promise<void> {
  if (!TEST_POSTGRES_URL) throw new Error(NO_POSTGRES);
  const admin = postgres(TEST_POSTGRES_URL, {
    max: 1,
    idle_timeout: 0,
    max_lifetime: 0,
    onnotice: () => {},
  });
  let locked = false;
  try {
    const existing = await admin`select 1 from pg_database where datname = ${tmpl}`;
    if (existing.length > 0) return;

    await admin`select pg_advisory_lock(${TEMPLATE_LOCK_KEY})`;
    locked = true;

    const recheck = await admin`select 1 from pg_database where datname = ${tmpl}`;
    if (recheck.length > 0) return;

    const rand = randomBytes(4).toString("hex");
    const staging = `${tmpl}_b_${process.pid}_${rand}`;
    await admin.unsafe(`create database "${staging}"`);
    try {
      const opened = await openDb({ kind: "postgres", url: urlFor(staging) });
      await opened.close();

      await admin.unsafe(`alter database "${staging}" allow_connections false`);
      await admin`
        select pg_terminate_backend(pid)
        from pg_stat_activity
        where datname = ${staging} and pid <> pg_backend_pid()
      `;
      const deadline = Date.now() + 10_000;
      while (true) {
        const [row] = await admin<{ n: number }[]>`
          select count(*)::int as n
          from pg_stat_activity
          where datname = ${staging} and pid <> pg_backend_pid()
        `;
        if ((row?.n ?? 0) === 0) break;
        if (Date.now() >= deadline) {
          throw new Error(`timed out waiting for staging database "${staging}" backends to exit`);
        }
        await Bun.sleep(20);
      }
      await admin.unsafe(`alter database "${staging}" is_template true`);
      await admin.unsafe(`alter database "${staging}" rename to "${tmpl}"`);
    } catch (err) {
      await admin.unsafe(`alter database "${staging}" is_template false`).catch(() => null);
      await admin`
        select pg_terminate_backend(pid)
        from pg_stat_activity
        where datname = ${staging} and pid <> pg_backend_pid()
      `.catch(() => null);
      await admin.unsafe(`drop database if exists "${staging}"`).catch(() => null);
      throw err;
    }
  } finally {
    if (locked) {
      await admin`select pg_advisory_unlock(${TEMPLATE_LOCK_KEY})`.catch(() => null);
    }
    await admin.end({ timeout: 5 });
  }
}

async function ensureTemplate(): Promise<string> {
  const tmpl = getTemplateName();
  if (readyTemplate === tmpl) return tmpl;
  if (!buildingTemplate) {
    const pending = buildOrFindTemplate(tmpl)
      .then(() => {
        readyTemplate = tmpl;
        return tmpl;
      })
      .finally(() => {
        if (buildingTemplate === pending) buildingTemplate = null;
      });
    buildingTemplate = pending;
  }
  return buildingTemplate;
}

/**
 * A new database on the server of VANR_TEST_POSTGRES_URL: tests never see each other's rows.
 * By default it clones a migrated template database (using PG's default WAL_LOG strategy) so `openDb`
 * does not rerun migrations per test. Passing `{ empty: true }` or any non-empty `options` string
 * (`encoding 'LATIN1' template template0 …`) bypasses the template and creates a blank database.
 */
export async function testDatabaseUrl(
  prefix = "t",
  options: string | TestDatabaseOptions = "",
): Promise<string> {
  if (!TEST_POSTGRES_URL) throw new Error(NO_POSTGRES);
  const rawOptions = typeof options === "string" ? options : (options.options ?? "");
  const useEmpty = (typeof options !== "string" && options.empty === true) || rawOptions.trim() !== "";
  const name = `${prefix}_${process.pid}_${Date.now().toString(36)}_${databases++}`;
  const clause = useEmpty ? rawOptions : `template "${await ensureTemplate()}"`;
  const admin = postgres(TEST_POSTGRES_URL, { max: 1, onnotice: () => {} });
  try {
    const createSql = clause ? `create database "${name}" ${clause}` : `create database "${name}"`;
    await admin.unsafe(createSql);
  } finally {
    await admin.end({ timeout: 5 });
  }
  return urlFor(name);
}
