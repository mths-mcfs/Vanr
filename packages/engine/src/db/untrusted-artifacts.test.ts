import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { MIGRATIONS_DIR, openDb, schema } from "./index";

const SLOW = 60_000;
const ACTOR = { id: "u1", type: "person" as const };
const ACTOR_JSON = JSON.stringify(ACTOR);

async function runMigrationTag(pg: PGlite, tag: string) {
  const text = readFileSync(join(MIGRATIONS_DIR, `${tag}.sql`), "utf8");
  await pg.exec("begin");
  try {
    for (const statement of text.split("--> statement-breakpoint")) {
      if (statement.trim()) await pg.exec(statement);
    }
    await pg.exec("commit");
  } catch (err) {
    await pg.exec("rollback");
    throw err;
  }
}

async function pgRefusal(pg: PGlite, statement: string) {
  const err = await pg.exec(statement).then(
    () => null,
    (e: { code?: string; constraint?: string }) => e,
  );
  return { code: err?.code, constraint: err?.constraint };
}

async function seedWorkspaceAndRun(db: ReturnType<typeof drizzle<typeof schema>>, suffix: string) {
  const wsId = `ws_${suffix}`;
  const secA = `sec_a_${suffix}`;
  const secB = `sec_b_${suffix}`;
  const procId = `proc_${suffix}`;
  const verId = `ver_${suffix}`;
  const runId = `run_${suffix}`;

  await db.insert(schema.workspaces).values({ id: wsId, name: `Workspace ${suffix}` });
  await db.insert(schema.sectors).values([
    { id: secA, workspaceId: wsId, name: "Sales", slug: `sales-${suffix}` },
    { id: secB, workspaceId: wsId, name: "Finance", slug: `finance-${suffix}` },
  ]);
  await db.insert(schema.processes).values({
    id: procId,
    workspaceId: wsId,
    sectorId: secA,
    name: "Intake",
    status: "active",
    version: 1,
  });
  await db.insert(schema.processVersions).values({
    id: verId,
    workspaceId: wsId,
    processId: procId,
    n: 1,
    spec: { version: 1, steps: [], edges: [] },
    specHash: "hash_1",
    author: ACTOR,
  });
  await db.insert(schema.processRuns).values({
    id: runId,
    workspaceId: wsId,
    sectorId: secA,
    processId: procId,
    version: 1,
    trigger: "desk",
  });

  return { wsId, secA, secB, procId, runId };
}

test(
  "migration 0039 adds untrusted provenance columns on knowledge_pages and db_rows with safe defaults",
  async () => {
    const { db, close } = await openDb({ kind: "pglite", dataDir: null });
    try {
      await db.insert(schema.workspaces).values({ id: "w1", name: "Workspace" });
      await db.insert(schema.knowledgePages).values([
        {
          id: "pg_trusted",
          workspaceId: "w1",
          slug: "trusted-page",
          title: "Trusted",
          updatedBy: ACTOR,
        },
        {
          id: "pg_untrusted",
          workspaceId: "w1",
          slug: "untrusted-page",
          title: "Untrusted",
          untrusted: true,
          untrustedReason: "desk:conv_1",
          updatedBy: ACTOR,
        },
      ]);

      const pages = await db.select().from(schema.knowledgePages);
      const trustedPage = pages.find((p) => p.id === "pg_trusted");
      const untrustedPage = pages.find((p) => p.id === "pg_untrusted");
      expect(trustedPage?.untrusted).toBe(false);
      expect(trustedPage?.untrustedReason).toBeNull();
      expect(untrustedPage?.untrusted).toBe(true);
      expect(untrustedPage?.untrustedReason).toBe("desk:conv_1");

      await db.insert(schema.dbDatabases).values({
        id: "db_1",
        workspaceId: "w1",
        title: "Leads",
        createdBy: ACTOR,
      });
      await db.insert(schema.dbTables).values({
        id: "tbl_1",
        workspaceId: "w1",
        databaseId: "db_1",
        name: "Leads",
        titlePropId: "title",
      });
      await db.insert(schema.dbRows).values([
        {
          id: "row_trusted",
          workspaceId: "w1",
          tableId: "tbl_1",
          position: "a0",
          createdBy: ACTOR,
          editedBy: ACTOR,
        },
        {
          id: "row_untrusted",
          workspaceId: "w1",
          tableId: "tbl_1",
          position: "a1",
          untrusted: true,
          createdBy: ACTOR,
          editedBy: ACTOR,
        },
      ]);

      const rows = await db.select().from(schema.dbRows);
      expect(rows.find((r) => r.id === "row_trusted")?.untrusted).toBe(false);
      expect(rows.find((r) => r.id === "row_untrusted")?.untrusted).toBe(true);
    } finally {
      await close();
    }
  },
  SLOW,
);

test(
  "process_artifacts enforces tenant, sector, kind constraints and run cascade",
  async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      const db = drizzle({ client: pg, schema });
      await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
      const a = await seedWorkspaceAndRun(db, "1");
      const b = await seedWorkspaceAndRun(db, "2");

      await db.insert(schema.processArtifacts).values({
        id: "art_1",
        workspaceId: a.wsId,
        processRunId: a.runId,
        stepId: "write_draft",
        sectorId: a.secA,
        artifactKind: "wiki_page",
        artifactId: "pg_1",
        untrusted: true,
      });

      const stored = await db.select().from(schema.processArtifacts);
      expect(stored).toHaveLength(1);
      expect(stored[0]?.untrusted).toBe(true);
      expect(stored[0]?.artifactKind).toBe("wiki_page");

      expect(
        await pgRefusal(
          pg,
          `insert into process_artifacts (id, workspace_id, process_run_id, step_id, sector_id, artifact_kind, artifact_id) values ('art_wrong_sector', '${a.wsId}', '${a.runId}', 'write_draft', '${a.secB}', 'base_row', 'row_1')`,
        ),
      ).toEqual({ code: "23503", constraint: "process_artifacts_run_sector_fk" });

      expect(
        await pgRefusal(
          pg,
          `insert into process_artifacts (id, workspace_id, process_run_id, step_id, sector_id, artifact_kind, artifact_id) values ('art_wrong_workspace', '${b.wsId}', '${a.runId}', 'write_draft', '${a.secA}', 'base_row', 'row_1')`,
        ),
      ).toEqual({ code: "23503", constraint: "process_artifacts_run_sector_fk" });

      expect(
        await pgRefusal(
          pg,
          `insert into process_artifacts (id, workspace_id, process_run_id, step_id, sector_id, artifact_kind, artifact_id) values ('art_bad_kind', '${a.wsId}', '${a.runId}', 's1', '${a.secA}', 'invalid_kind', 'x1')`,
        ),
      ).toEqual({ code: "23514", constraint: "process_artifacts_kind_chk" });

      await pg.exec("begin");
      try {
        await pg.exec("alter table process_artifacts drop constraint process_artifacts_run_sector_fk");
        expect(
          await pgRefusal(
            pg,
            `insert into process_artifacts (id, workspace_id, process_run_id, step_id, sector_id, artifact_kind, artifact_id) values ('art_cross_ws_sector', '${a.wsId}', '${a.runId}', 's1', '${b.secA}', 'base_row', 'row_1')`,
          ),
        ).toEqual({ code: "23503", constraint: "process_artifacts_sector_tenant_fk" });
      } finally {
        await pg.exec("rollback");
      }

      await pg.exec("begin");
      try {
        await pg.exec("alter table process_runs drop constraint process_runs_process_sector_fk");
        expect(await pgRefusal(pg, `delete from sectors where id = '${a.secA}'`)).toEqual({
          code: "23001",
          constraint: "process_artifacts_sector_tenant_fk",
        });
      } finally {
        await pg.exec("rollback");
      }

      await pg.exec(`delete from process_runs where id = '${a.runId}'`);
      expect(await db.select().from(schema.processArtifacts)).toHaveLength(0);
    } finally {
      await pg.close();
    }
  },
  SLOW,
);

test(
  "upgrading from 0038 to 0039 preserves pre-existing knowledge_pages and db_rows with safe defaults",
  async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      const journal = JSON.parse(readFileSync(join(MIGRATIONS_DIR, "meta", "_journal.json"), "utf8")) as {
        entries: { tag: string }[];
      };
      const tags = journal.entries.map((e) => e.tag);
      const target = "0039_untrusted_provenance_and_artifacts";
      const targetIdx = tags.indexOf(target);
      expect(targetIdx).toBeGreaterThan(0);

      for (const tag of tags.slice(0, targetIdx)) await runMigrationTag(pg, tag);

      await pg.exec(`
        insert into workspaces (id, name) values ('w_pre', 'Pre Workspace');
        insert into knowledge_pages (id, workspace_id, slug, title, updated_by)
          values ('pg_pre', 'w_pre', 'existing-page', 'Existing', '${ACTOR_JSON}'::jsonb);
        insert into db_databases (id, workspace_id, title, created_by)
          values ('db_pre', 'w_pre', 'Leads', '${ACTOR_JSON}'::jsonb);
        insert into db_tables (id, workspace_id, database_id, name, title_prop_id)
          values ('tbl_pre', 'w_pre', 'db_pre', 'Leads', 'title');
        insert into db_rows (id, workspace_id, table_id, position, created_by, edited_by)
          values ('row_pre', 'w_pre', 'tbl_pre', 'a0', '${ACTOR_JSON}'::jsonb, '${ACTOR_JSON}'::jsonb);
      `);

      await runMigrationTag(pg, target);

      expect(
        (
          await pg.query(
            "select id, title, untrusted, untrusted_reason from knowledge_pages where id = 'pg_pre'",
          )
        ).rows,
      ).toEqual([{ id: "pg_pre", title: "Existing", untrusted: false, untrusted_reason: null }]);

      expect(
        (await pg.query("select id, position, untrusted from db_rows where id = 'row_pre'")).rows,
      ).toEqual([{ id: "row_pre", position: "a0", untrusted: false }]);
    } finally {
      await pg.close();
    }
  },
  SLOW,
);

test(
  "deleting a workspace cascades cleanly and removes process_artifacts",
  async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      const db = drizzle({ client: pg, schema });
      await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
      const a = await seedWorkspaceAndRun(db, "a");
      const b = await seedWorkspaceAndRun(db, "b");

      await db.insert(schema.processArtifacts).values([
        {
          id: "art_a",
          workspaceId: a.wsId,
          processRunId: a.runId,
          stepId: "s1",
          sectorId: a.secA,
          artifactKind: "wiki_page",
          artifactId: "pg_a",
        },
        {
          id: "art_b",
          workspaceId: b.wsId,
          processRunId: b.runId,
          stepId: "s1",
          sectorId: b.secA,
          artifactKind: "wiki_page",
          artifactId: "pg_b",
        },
      ]);

      await pg.exec(`delete from workspaces where id = '${a.wsId}'`);

      const remaining = await db.select().from(schema.processArtifacts);
      expect(remaining.map((r) => r.id)).toEqual(["art_b"]);
      expect((await pg.query(`select id from process_runs where workspace_id = '${a.wsId}'`)).rows).toEqual(
        [],
      );
      expect((await pg.query(`select id from workspaces where id = '${a.wsId}'`)).rows).toEqual([]);
    } finally {
      await pg.close();
    }
  },
  SLOW,
);
