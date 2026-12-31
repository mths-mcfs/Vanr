import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { fakeProvider } from "@vanr/engine/models/fake";
import type { ModelRequest } from "@vanr/engine/models/types";
import { and, eq } from "drizzle-orm";
import { textProvider } from "../../test/debate-benchmark";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../../test/harness";
import { type Person, seedChannel, seedWorkspace } from "../../test/seed";
import { claim } from "../claims";
import type { RunningServer } from "../server";
import { checkRound } from "./checker";
import { openDebate } from "./lifecycle";
import type { DebateRow } from "./types";

const { debatePosts, debates, effectKeys, knowledgePages, sectors } = schema;

const lastText = (req: ModelRequest) =>
  req.messages
    .at(-1)
    ?.content.flatMap((c) => (c.type === "text" ? [c.text] : []))
    .join("") ?? "";

let server: RunningServer;
let ana: Person;
let checkerSystems: string[] = [];
let onCheckCall: (() => Promise<void>) | null = null;
let n = 0;

beforeAll(async () => {
  const fake = fakeProvider();
  const scripted = textProvider(async (req) => {
    if (lastText(req).includes('"checks"')) {
      checkerSystems.push(req.system);
      await onCheckCall?.();
      return JSON.stringify({
        summary: "Verified against sector docs.",
        checks: [
          {
            participant: "A",
            claim: "Express delivery arrives in two days.",
            verdict: "supported",
            source: "Logistics SLA",
          },
        ],
      });
    }
    return JSON.stringify({ summary: "Done", decision: "Yes" });
  });
  server = await startTestServer({
    modelProvider: {
      kind: "fake",
      stream: (req) => (lastText(req).includes('"checks"') ? scripted : fake).stream(req),
    },
  });
  ana = await signedIn(server, "Ana", "ana@sector-checker.test");
}, SERVER_TEST_MS);

afterAll(async () => {
  await server?.stop();
}, SERVER_TEST_MS);

async function setup() {
  const { workspaceId } = await seedWorkspace(server, ana, `CheckerWS${++n}`);
  const debaterSector = newId("sec");
  const checkerSector = newId("sec");
  const otherSector = newId("sec");
  await server.deps.db.insert(sectors).values([
    { id: debaterSector, workspaceId, name: "Sales", slug: `sales-${++n}` },
    { id: checkerSector, workspaceId, name: "Operations", slug: `ops-${++n}` },
    { id: otherSector, workspaceId, name: "Legal", slug: `legal-${++n}` },
  ]);
  const privChannel = await seedChannel(server, workspaceId, {
    name: `priv-${++n}`,
    visibility: "private",
    members: [ana],
  });
  const seedPage = (
    title: string,
    body: string,
    sectorId: string | null,
    access: typeof knowledgePages.$inferInsert.access = null,
  ) =>
    server.deps.db.insert(knowledgePages).values({
      id: newId("wiki"),
      workspaceId,
      sectorId,
      slug: `pg-${++n}`,
      title,
      body,
      updatedBy: { type: "person", id: ana.user.id },
      access,
    });
  await seedPage("Workspace Alpha", "express delivery handbook general", null);
  await seedPage("Logistics SLA", "express delivery arrives in two days", checkerSector);
  await seedPage("Secret Checker Note", "express delivery SECRET_PRIVATE_TOKEN", checkerSector, {
    kind: "private",
    principals: [`user:${ana.user.id}`],
  });
  await seedPage("Channel Checker Note", "express delivery SECRET_CHANNEL_TOKEN", checkerSector, {
    kind: "channel",
    channelId: privChannel,
  });
  await seedPage("Other Sector Note", "express delivery SECRET_OTHER_SECTOR_TOKEN", otherSector);
  return { workspaceId, debaterSector, checkerSector, otherSector };
}

async function readyForCheck(
  workspaceId: string,
  debaterSector: string,
  checkerSector: string,
): Promise<DebateRow> {
  const row = await openDebate(server.deps, {
    workspaceId,
    title: "Can we promise express delivery?",
    goal: "Check shipping promises",
    agentIds: [],
    sectorIds: [debaterSector, checkerSector],
    speakers: [
      { type: "sector", id: debaterSector },
      { type: "sector", id: checkerSector },
    ],
    roles: [{ speaker: { type: "sector", id: checkerSector }, role: "checker" }],
    roundLimit: 1,
    createdBy: { type: "person", id: ana.user.id },
    requesterUserId: ana.user.id,
    origin: { kind: "manual" },
    deferAdvance: true,
  });
  await server.deps.db.insert(debatePosts).values({
    id: newId("dpost"),
    debateId: row.id,
    author: { type: "sector", id: debaterSector },
    kind: "turn",
    round: 0,
    body: "Express delivery works.",
    claimData: {
      answer: "Yes",
      key: "yes",
      confidence: 0.8,
      reason: "SLA",
      evidence: ["express delivery arrives in two days"],
      changed: false,
    },
    meta: { role: "debater" },
  });
  const [ready] = await server.deps.db
    .update(debates)
    .set({ status: "open", phase: "debating", round: 0, pendingSpeakers: [], checkedRound: null })
    .where(eq(debates.id, row.id))
    .returning();
  if (!ready) throw new Error("debate missing");
  return ready;
}

describe("sector checker", () => {
  test(
    "checks using its own and open workspace pages only, prioritizing its own, and posts with sector author",
    async () => {
      checkerSystems = [];
      const { workspaceId, debaterSector, checkerSector } = await setup();
      const row = await readyForCheck(workspaceId, debaterSector, checkerSector);
      const key = `debate-check:${row.id}:0:sector:${checkerSector}`;
      let seenDuringCall: Array<{ status: string }> = [];
      onCheckCall = async () => {
        seenDuringCall = await server.deps.db
          .select({ status: effectKeys.status })
          .from(effectKeys)
          .where(eq(effectKeys.key, key));
      };
      try {
        const ok = await checkRound(server.deps, row);
        expect(ok).toBe(true);
      } finally {
        onCheckCall = null;
      }
      expect(seenDuringCall).toEqual([{ status: "pending" }]);
      expect(checkerSystems).toHaveLength(1);
      const sys = checkerSystems[0] ?? "";
      expect(sys).toContain("You are Operations, the checker");
      expect(sys).toContain('title="Logistics SLA"');
      expect(sys).toContain('title="Workspace Alpha"');
      expect(sys.indexOf('title="Logistics SLA"')).toBeLessThan(sys.indexOf('title="Workspace Alpha"'));
      expect(sys).not.toContain("SECRET_PRIVATE_TOKEN");
      expect(sys).not.toContain("SECRET_CHANNEL_TOKEN");
      expect(sys).not.toContain("SECRET_OTHER_SECTOR_TOKEN");

      const posts = await server.deps.db
        .select()
        .from(debatePosts)
        .where(and(eq(debatePosts.debateId, row.id), eq(debatePosts.kind, "check")));
      expect(posts).toHaveLength(1);
      expect(posts[0]?.author).toEqual({ type: "sector", id: checkerSector });
      expect(posts[0]?.meta).toMatchObject({
        role: "checker",
        summary: "Verified against sector docs.",
        sources: ["Logistics SLA", "Workspace Alpha"],
      });

      const leftClaims = await server.deps.db.select().from(effectKeys).where(eq(effectKeys.key, key));
      expect(leftClaims).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "returns false without calling completeForSector when the sector claim key is already held",
    async () => {
      checkerSystems = [];
      onCheckCall = null;
      const { workspaceId, debaterSector, checkerSector } = await setup();
      const row = await readyForCheck(workspaceId, debaterSector, checkerSector);
      const key = `debate-check:${row.id}:0:sector:${checkerSector}`;
      const got = await claim(server.deps.db, {
        key,
        workspaceId,
        tool: "debate.check",
        leaseMs: 60_000,
        now: server.deps.now(),
      });
      expect(got).not.toBe("held");

      const ok = await checkRound(server.deps, row);
      expect(ok).toBe(false);
      expect(checkerSystems).toEqual([]);
      const posts = await server.deps.db
        .select()
        .from(debatePosts)
        .where(and(eq(debatePosts.debateId, row.id), eq(debatePosts.kind, "check")));
      expect(posts).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "does not post when the checker sector is already archived",
    async () => {
      checkerSystems = [];
      onCheckCall = null;
      const { workspaceId, debaterSector, checkerSector } = await setup();
      const row = await readyForCheck(workspaceId, debaterSector, checkerSector);
      await server.deps.db
        .update(sectors)
        .set({ archivedAt: new Date() })
        .where(eq(sectors.id, checkerSector));

      const ok = await checkRound(server.deps, row);
      expect(ok).toBe(true);
      expect(checkerSystems).toEqual([]);
      const posts = await server.deps.db
        .select()
        .from(debatePosts)
        .where(and(eq(debatePosts.debateId, row.id), eq(debatePosts.kind, "check")));
      expect(posts).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "drops the check post if the checker sector is archived while the check runs",
    async () => {
      checkerSystems = [];
      const { workspaceId, debaterSector, checkerSector } = await setup();
      const row = await readyForCheck(workspaceId, debaterSector, checkerSector);
      onCheckCall = async () => {
        await server.deps.db
          .update(sectors)
          .set({ archivedAt: new Date() })
          .where(eq(sectors.id, checkerSector));
      };
      try {
        const ok = await checkRound(server.deps, row);
        expect(ok).toBe(true);
        expect(checkerSystems).toHaveLength(1);
        const posts = await server.deps.db
          .select()
          .from(debatePosts)
          .where(and(eq(debatePosts.debateId, row.id), eq(debatePosts.kind, "check")));
        expect(posts).toEqual([]);
      } finally {
        onCheckCall = null;
      }
    },
    SERVER_TEST_MS,
  );
});
