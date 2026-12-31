import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { fakeProvider } from "@vanr/engine/models/fake";
import { eq } from "drizzle-orm";
import { textProvider } from "../../test/debate-benchmark";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../../test/harness";
import { type Person, principalIn, seedWorkspace } from "../../test/seed";
import { openDebate, toDebate } from "../debates";
import type { RunningServer } from "../server";
import { synthesize } from "./synthesis";
import type { DebateRow } from "./types";

const { agents, debates, debatePosts, effectKeys, sectors } = schema;

let server: RunningServer;
let ana: Person;
let duringSynthesis: (() => Promise<string | undefined>) | null = null;
beforeAll(async () => {
  const fake = fakeProvider();
  const scripted = textProvider(async () => {
    const text = await duringSynthesis?.();
    if (text !== undefined) return text;
    throw new Error("The model is down");
  });
  server = await startTestServer({
    modelProvider: {
      kind: "fake",
      stream: (req) => (duringSynthesis ? scripted : fake).stream(req),
    },
  });
  ana = await signedIn(server, "Ana", "ana@lead-invariant.test");
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

async function setup() {
  const { workspaceId } = await seedWorkspace(server, ana, "Leads");
  const sectorId = newId("sec");
  await server.deps.db.insert(sectors).values({ id: sectorId, workspaceId, name: "Sales", slug: "sales" });
  return { workspaceId, sectorId, principal: await principalIn(server, workspaceId) };
}

const archive = (agentId: string) =>
  server.deps.db.update(agents).set({ archivedAt: new Date() }).where(eq(agents.id, agentId));

const open = (workspaceId: string, sectorIds: string[], agentIds: string[] = []) =>
  openDebate(server.deps, {
    workspaceId,
    title: "Second shop",
    goal: "Decide",
    agentIds,
    sectorIds,
    createdBy: { type: "person", id: ana.user.id },
    requesterUserId: ana.user.id,
    origin: { kind: "manual" },
    deferAdvance: true,
  });

async function concluding(row: DebateRow, set: Partial<typeof debates.$inferInsert> = {}) {
  const [updated] = await server.deps.db
    .update(debates)
    .set({ phase: "concluding", pendingSpeakers: [], ...set })
    .where(eq(debates.id, row.id))
    .returning();
  if (!updated) throw new Error("no debate");
  return updated;
}

async function synthesized(row: DebateRow) {
  await synthesize(server.deps, row);
  const [after] = await server.deps.db.select().from(debates).where(eq(debates.id, row.id));
  if (!after) throw new Error("no debate");
  return after;
}

function expectStalled(row: DebateRow, agentId: string) {
  expect(row.status).toBe("stalled");
  expect(row.phase).toBeNull();
  expect(row.synthesis).toBeNull();
  expect(row.stallInfo).toEqual({
    agentId,
    round: 0,
    synthesis: true,
    reason: "No active lead agent to write the synthesis",
  });
}

describe("the lead of a debate", () => {
  test(
    "a sector debate opened without a lead gets the active Principal Agent; one with agents keeps the first",
    async () => {
      const { workspaceId, sectorId, principal } = await setup();
      expect((await open(workspaceId, [sectorId])).leadAgentId).toBe(principal.id);
      expect((await open(workspaceId, [sectorId], ["agt_first"])).leadAgentId).toBe("agt_first");
      await archive(principal.id);
      expect((await open(workspaceId, [sectorId])).leadAgentId).toBeNull();
    },
    SERVER_TEST_MS,
  );

  test(
    "a sector debate with no lead stalls instead of ending on an empty synthesis, and names no agent",
    async () => {
      const { workspaceId, sectorId } = await setup();
      const row = await concluding(await open(workspaceId, [sectorId]), { leadAgentId: null });
      const after = await synthesized(row);
      expectStalled(after, "");
      expect(toDebate(after).stallInfo).toMatchObject({ agentId: null, pseudonym: null });
    },
    SERVER_TEST_MS,
  );

  test(
    "an archived lead with no votes to sum up stalls the debate",
    async () => {
      const { workspaceId, sectorId, principal } = await setup();
      const row = await concluding(await open(workspaceId, [sectorId]));
      await archive(principal.id);
      expectStalled(await synthesized(row), principal.id);
    },
    SERVER_TEST_MS,
  );

  test(
    "a lead archived while it writes, with no votes, stalls the debate",
    async () => {
      const { workspaceId, sectorId, principal } = await setup();
      const row = await concluding(await open(workspaceId, [sectorId]));
      duringSynthesis = async () => {
        await archive(principal.id);
        return undefined;
      };
      try {
        expectStalled(await synthesized(row), principal.id);
      } finally {
        duringSynthesis = null;
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "a lead archived after writing a synthesis, with no votes, stalls atomically without concluding",
    async () => {
      const { workspaceId, sectorId, principal } = await setup();
      const row = await concluding(await open(workspaceId, [sectorId]));
      duringSynthesis = async () => {
        await archive(principal.id);
        return JSON.stringify({ summary: "Should not land", decision: "Yes" });
      };
      try {
        expectStalled(await synthesized(row), principal.id);
        const posts = await server.deps.db.select().from(debatePosts).where(eq(debatePosts.debateId, row.id));
        expect(posts).toEqual([]);
        const outbox = await server.deps.db
          .select()
          .from(effectKeys)
          .where(eq(effectKeys.workspaceId, workspaceId));
        expect(outbox).toEqual([]);
      } finally {
        duringSynthesis = null;
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "a lead archived during a budget failure, with no votes, stalls without concluding",
    async () => {
      const { workspaceId, sectorId, principal } = await setup();
      const row = await concluding(await open(workspaceId, [sectorId]));
      const deps = {
        ...server.deps,
        runtime: {
          ...server.deps.runtime,
          complete: async () => {
            await archive(principal.id);
            return { ok: false as const, code: "budget" as const, error: "Budget exhausted" };
          },
        },
      };
      await synthesize(deps, row);
      const [after] = await server.deps.db.select().from(debates).where(eq(debates.id, row.id));
      if (!after) throw new Error("no debate");
      expectStalled(after, principal.id);
      const posts = await server.deps.db.select().from(debatePosts).where(eq(debatePosts.debateId, row.id));
      expect(posts).toEqual([]);
      const outbox = await server.deps.db
        .select()
        .from(effectKeys)
        .where(eq(effectKeys.workspaceId, workspaceId));
      expect(outbox).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "an archived or missing lead with valid votes still closes the debate on them",
    async () => {
      const { workspaceId, sectorId, principal } = await setup();
      const addVote = (debateId: string) =>
        server.deps.db.insert(debatePosts).values({
          id: newId("dpost"),
          debateId,
          author: { type: "sector", id: sectorId },
          kind: "turn",
          round: 0,
          body: "Yes",
          claimData: { answer: "Yes", key: "yes", confidence: 0.6, reason: "", evidence: [], changed: false },
        });
      const archivedLeadRow = await concluding(await open(workspaceId, [sectorId]));
      await addVote(archivedLeadRow.id);
      await archive(principal.id);
      const afterArchived = await synthesized(archivedLeadRow);
      expect(afterArchived.status).toBe("done");
      expect(afterArchived.synthesis).toMatchObject({ structured: { decision: "Yes" } });

      const missingLeadRow = await concluding(await open(workspaceId, [sectorId]), { leadAgentId: null });
      await addVote(missingLeadRow.id);
      const afterMissing = await synthesized(missingLeadRow);
      expect(afterMissing.status).toBe("done");
      expect(afterMissing.synthesis).toMatchObject({ structured: { decision: "Yes" } });
    },
    SERVER_TEST_MS,
  );
});
