import { expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { openDb, schema } from "./index";

const SLOW = 60_000;
const ACTOR = { id: "u1", type: "person" as const };

async function seedWorkspaceAndRun(db: Awaited<ReturnType<typeof openDb>>["db"], suffix: string) {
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
    const { db, close } = await openDb({ kind: "pglite", dataDir: null });
    try {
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

      await expect(
        db
          .insert(schema.processArtifacts)
          .values({
            id: "art_wrong_sector",
            workspaceId: a.wsId,
            processRunId: a.runId,
            stepId: "write_draft",
            sectorId: a.secB,
            artifactKind: "base_row",
            artifactId: "row_1",
          })
          .execute(),
      ).rejects.toThrow();

      await expect(
        db
          .insert(schema.processArtifacts)
          .values({
            id: "art_wrong_workspace",
            workspaceId: b.wsId,
            processRunId: a.runId,
            stepId: "write_draft",
            sectorId: a.secA,
            artifactKind: "base_row",
            artifactId: "row_1",
          })
          .execute(),
      ).rejects.toThrow();

      await expect(
        db
          .execute(
            sql`insert into process_artifacts (id, workspace_id, process_run_id, step_id, sector_id, artifact_kind, artifact_id) values ('art_bad_kind', ${a.wsId}, ${a.runId}, 's1', ${a.secA}, 'invalid_kind', 'x1')`,
          )
          .execute(),
      ).rejects.toThrow();

      await expect(
        db.delete(schema.sectors).where(eq(schema.sectors.id, a.secA)).execute(),
      ).rejects.toThrow();

      await db.delete(schema.processRuns).where(eq(schema.processRuns.id, a.runId));
      expect(await db.select().from(schema.processArtifacts)).toHaveLength(0);
    } finally {
      await close();
    }
  },
  SLOW,
);
