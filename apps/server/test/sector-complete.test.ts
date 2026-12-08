// A sector's own model call (`RuntimePort.completeForSector`): no agent on the run or the ledger lines, the model from
// the step, then the sector's execution profile, then the default, and the reservation on the workspace's month and the
// sector's cap. A credential the profile names runs only while the sector holds a live grant on it: missing or revoked,
// the call fails before anything goes out and leaves no run and no spend.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { DEFAULT_MODEL } from "@vanr/engine/models/catalog";
import { and, eq } from "drizzle-orm";
import type { SectorCompleteInput } from "../src/context";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { seedWorkspace } from "./seed";

const { credentials, runs, sectors, sectorGrants, usageLines, workspaces } = schema;

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(() => server?.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@sector-complete.test`;

async function world() {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId } = await seedWorkspace(server, ana, "Bakery");
  const sectorId = newId("sec");
  await server.deps.db
    .insert(sectors)
    .values({ id: sectorId, workspaceId, name: "Kitchen", slug: `kitchen-${++n}` });
  const credentialId = newId("cred");
  await server.deps.db.insert(credentials).values({
    id: credentialId,
    workspaceId,
    label: "Kitchen key",
    provider: "anthropic",
    secret: "sealed",
    keyPreview: "sk-…abcd",
  });
  const ask = (more: Partial<SectorCompleteInput> = {}) =>
    server.deps.runtime.completeForSector({
      workspaceId,
      sectorId,
      initiatedBy: ana.user.id,
      system: "You are the kitchen.",
      prompt: "Is the oven free? [[reply:yes]]",
      what: "oven check",
      source: "other",
      ...more,
    });
  const runsOf = () => server.deps.db.select().from(runs).where(eq(runs.sectorId, sectorId));
  const linesOf = () => server.deps.db.select().from(usageLines).where(eq(usageLines.sectorId, sectorId));
  const profile = (executionProfile: Record<string, unknown>) =>
    server.deps.db.update(sectors).set({ executionProfile }).where(eq(sectors.id, sectorId));
  const grant = async (mode: "read" | "use") => {
    const id = newId("sgr");
    await server.deps.db.insert(sectorGrants).values({
      id,
      workspaceId,
      sectorId,
      resourceKind: "credential",
      resourceId: credentialId,
      mode,
    });
    return id;
  };
  return { ana, workspaceId, sectorId, credentialId, ask, runsOf, linesOf, profile, grant };
}

describe("a sector's own model call", () => {
  test(
    "runs with no agent, on the step's model, else the profile's, else the default, and the ledger names the sector",
    async () => {
      const w = await world();
      const first = await w.ask();
      expect(first).toMatchObject({ ok: true });
      await w.profile({ model: "claude-sonnet-5-5", maxTokens: 500 });
      expect(await w.ask()).toMatchObject({ ok: true });
      expect(await w.ask({ model: "claude-opus-5-5" })).toMatchObject({ ok: true });
      const rows = await w.runsOf();
      expect(rows.map((r) => r.agentId)).toEqual([null, null, null]);
      expect(rows.map((r) => r.status)).toEqual(["done", "done", "done"]);
      expect(rows.map((r) => r.model).sort()).toEqual(
        [DEFAULT_MODEL, "claude-opus-5-5", "claude-sonnet-5-5"].sort(),
      );
      const lines = await w.linesOf();
      expect(lines.length).toBeGreaterThanOrEqual(3);
      expect(lines.every((l) => l.agentId === null && l.workspaceId === w.workspaceId)).toBe(true);
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: a credential the sector isn't granted, or only to read, or whose grant was revoked, fails closed",
    async () => {
      const w = await world();
      await w.profile({ credentialId: w.credentialId });
      const refused = async () => {
        const out = await w.ask();
        expect(out).toMatchObject({ ok: false, code: "failed" });
      };
      await refused();
      const read = await w.grant("read");
      await refused();
      await server.deps.db.delete(sectorGrants).where(eq(sectorGrants.id, read));
      const use = await w.grant("use");
      expect(await w.ask()).toMatchObject({ ok: true });
      // A purged key (its row gone, the grant left) fails closed too, never onto the platform key.
      const [key] = await server.deps.db
        .delete(credentials)
        .where(eq(credentials.id, w.credentialId))
        .returning();
      await refused();
      if (key) await server.deps.db.insert(credentials).values(key);
      await server.deps.db
        .update(sectorGrants)
        .set({ revokedAt: new Date() })
        .where(eq(sectorGrants.id, use));
      await refused();
      // Only the granted call ran or spent.
      expect((await w.runsOf()).length).toBe(1);
      expect(new Set((await w.linesOf()).map((l) => l.runId)).size).toBe(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "a paused sector and a spent workspace month refuse the call before it goes out",
    async () => {
      const w = await world();
      await server.deps.db
        .update(sectors)
        .set({ status: "paused", pausedAt: new Date() })
        .where(eq(sectors.id, w.sectorId));
      expect(await w.ask()).toMatchObject({ ok: false, code: "budget", scope: "sector" });
      await server.deps.db
        .update(sectors)
        .set({ status: "active", pausedAt: null })
        .where(eq(sectors.id, w.sectorId));
      await server.deps.db
        .update(workspaces)
        .set({ agentBudgetDefaultUsd: 0 })
        .where(eq(workspaces.id, w.workspaceId));
      expect(await w.ask()).toMatchObject({ ok: false, code: "budget", scope: "workspace" });
      expect(await w.runsOf()).toEqual([]);
      expect(
        await server.deps.db
          .select()
          .from(usageLines)
          .where(and(eq(usageLines.workspaceId, w.workspaceId), eq(usageLines.sectorId, w.sectorId))),
      ).toEqual([]);
    },
    SERVER_TEST_MS,
  );
});
