import { describe, expect, test } from "bun:test";
import postgres from "postgres";
import { assertNoLegacyLocalWorkflows, DURABLE_SCHEMA, migrateDurable } from "../src/durable";
import {
  DurableVersionMismatch,
  executorLockKey,
  holdInstanceLock,
  INSTANCE_LOCK,
  InstanceLocked,
} from "../src/instance-lock";
import { createPostgresRateLimitStore } from "../src/rate-limit";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "./postgres";

const onPostgres = (name: string) => (TEST_POSTGRES_URL ? name : `${name} (skipped: ${NO_POSTGRES})`);

describe.skipIf(!TEST_POSTGRES_URL)(onPostgres("single instance on Postgres"), () => {
  test(
    "the second instance doesn't start",
    async () => {
      const url = await testDatabaseUrl("inst");
      const first = await startTestServer({ env: { DATABASE_URL: url } });
      const sql = postgres(url, { max: 1, onnotice: () => {} });
      try {
        await signedIn(first, "Ana", "ana@instance.test");
        await expect(startTestServer({ env: { DATABASE_URL: url } })).rejects.toThrow(
          "A server instance already runs",
        );
        const held = await sql<{ n: number }[]>`
        select count(*)::int as n from pg_locks
        where locktype = 'advisory' and objid = ${INSTANCE_LOCK} and granted`;
        expect(held[0]?.n).toBe(1);
      } finally {
        await first.stop();
      }
      const second = await startTestServer({ env: { DATABASE_URL: url } });
      try {
        expect((await fetch(`${second.url}/api/v1/health`)).ok).toBe(true);
      } finally {
        await second.stop();
        await sql.end({ timeout: 5 });
      }
    },
    SERVER_TEST_MS,
  );
});

describe.skipIf(!TEST_POSTGRES_URL)(onPostgres("boot that fails after the lock"), () => {
  test(
    "port in use: undoes the lock and the database, and the next attempt in the same process starts",
    async () => {
      const url = await testDatabaseUrl("boot");
      const sql = postgres(url, { max: 1, onnotice: () => {} });
      const busy = Bun.serve({ port: 0, fetch: () => new Response("busy") });
      const port = String(busy.port);
      try {
        await expect(startTestServer({ env: { DATABASE_URL: url, PORT: port } })).rejects.toMatchObject({
          code: "EADDRINUSE",
        });
        const held = await sql<{ n: number }[]>`
        select count(*)::int as n from pg_locks
        where locktype = 'advisory' and objid = ${INSTANCE_LOCK} and granted`;
        expect(held[0]?.n).toBe(0);
        const conns = await sql<{ n: number }[]>`
        select count(*)::int as n from pg_stat_activity
        where datname = current_database() and pid <> pg_backend_pid()`;
        expect(conns[0]?.n).toBe(0);
        await busy.stop(true);
        const retry = await startTestServer({ env: { DATABASE_URL: url, PORT: port } });
        try {
          expect((await fetch(`${retry.url}/api/v1/health`)).ok).toBe(true);
        } finally {
          await retry.stop();
        }
      } finally {
        await busy.stop(true);
        await sql.end({ timeout: 5 });
      }
    },
    SERVER_TEST_MS,
  );
});

describe.skipIf(!TEST_POSTGRES_URL)(
  onPostgres("cluster locks, version fencing, legacy workflow guard, and atomic rate limits on Postgres"),
  () => {
    test(
      "shared cluster locks coexist, enforce single active DURABLE_VERSION even with URL application_name override, exclude single mode and unrecognized holders, and enforce unique executor locks",
      async () => {
        const url = await testDatabaseUrl("cluster_locks");
        const urlWithApp = `${url}${url.includes("?") ? "&" : "?"}application_name=vanr`;
        const sharedA = await holdInstanceLock(urlWithApp, undefined, {
          mode: "shared",
          durableVersion: "1",
        });
        const sharedB = await holdInstanceLock(urlWithApp, undefined, {
          mode: "shared",
          durableVersion: "1",
        });
        try {
          await expect(holdInstanceLock(url, undefined, { mode: "exclusive" })).rejects.toBeInstanceOf(
            InstanceLocked,
          );
          await expect(
            holdInstanceLock(urlWithApp, undefined, { mode: "shared", durableVersion: "2" }),
          ).rejects.toBeInstanceOf(DurableVersionMismatch);
          const execA = await holdInstanceLock(url, undefined, {
            lockKey: executorLockKey("node-1"),
            mode: "exclusive",
          });
          try {
            await expect(
              holdInstanceLock(url, undefined, { lockKey: executorLockKey("node-1"), mode: "exclusive" }),
            ).rejects.toBeInstanceOf(InstanceLocked);
            const execB = await holdInstanceLock(url, undefined, {
              lockKey: executorLockKey("node-2"),
              mode: "exclusive",
            });
            await execB.release();
          } finally {
            await execA.release();
          }
        } finally {
          await sharedB.release();
          await sharedA.release();
        }
        const unrecognized = await holdInstanceLock(url, undefined, { mode: "shared" });
        try {
          await expect(
            holdInstanceLock(urlWithApp, undefined, { mode: "shared", durableVersion: "2" }),
          ).rejects.toBeInstanceOf(DurableVersionMismatch);
        } finally {
          await unrecognized.release();
        }
        const v2 = await holdInstanceLock(urlWithApp, undefined, { mode: "shared", durableVersion: "2" });
        await v2.release();
      },
      SERVER_TEST_MS,
    );

    test(
      "assertNoLegacyLocalWorkflows blocks cluster boot while pending or enqueued local DBOS workflows exist",
      async () => {
        const url = await testDatabaseUrl("legacy_wf");
        await migrateDurable(url);
        const sql = postgres(url, { max: 1, onnotice: () => {} });
        try {
          await assertNoLegacyLocalWorkflows(url, "replica-1");
          for (const status of ["PENDING", "ENQUEUED"] as const) {
            const wfId = `wf-legacy-${status.toLowerCase()}`;
            await sql`
              insert into ${sql(DURABLE_SCHEMA)}.workflow_status (workflow_uuid, status, name, executor_id)
              values (${wfId}, ${status}, 'assignment', 'local')`;
            await expect(assertNoLegacyLocalWorkflows(url, "replica-1")).rejects.toThrow(
              /pending\/enqueued single-instance \('local'\) DBOS workflow/,
            );
            await sql`
              update ${sql(DURABLE_SCHEMA)}.workflow_status
              set status = 'SUCCESS'
              where workflow_uuid = ${wfId}`;
            await assertNoLegacyLocalWorkflows(url, "replica-1");
          }
        } finally {
          await sql.end({ timeout: 5 });
        }
      },
      SERVER_TEST_MS,
    );

    test(
      "createPostgresRateLimitStore enforces maxBuckets: 1 atomically across concurrent connections",
      async () => {
        const url = await testDatabaseUrl("rl_race");
        const sqlA = postgres(url, { max: 2, onnotice: () => {} });
        const sqlB = postgres(url, { max: 2, onnotice: () => {} });
        try {
          const storeA = createPostgresRateLimitStore(sqlA, { tableName: "vanr_rl_race" });
          const storeB = createPostgresRateLimitStore(sqlB, { tableName: "vanr_rl_race" });
          await storeA.ensureTable();

          const window = { max: 5, windowMs: 60_000, maxBuckets: 1 };
          const [vA, vB] = await Promise.all([
            storeA.take("key-a", 10_000, window),
            storeB.take("key-b", 10_000, window),
          ]);
          const allowedCount = [vA, vB].filter((v) => v.ok).length;
          expect(allowedCount).toBe(1);
          const rows = await sqlA<{ n: number }[]>`select count(*)::int as n from "vanr_rl_race"`;
          expect(rows[0]?.n).toBe(1);
        } finally {
          await sqlA.end({ timeout: 5 });
          await sqlB.end({ timeout: 5 });
        }
      },
      SERVER_TEST_MS,
    );
  },
);
