// Memory consolidation: the job asks the runtime for the proposal (`complete`). Applying, discarding, listing and
// cleaning the model's proposal, over a consolidation the job saved or one saved the way the job saves it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { contentSha256, MEMORY_ITEM_MAX_BYTES } from "@vanr/engine/memory";
import { and, asc, eq } from "drizzle-orm";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../test/harness";
import { seedWorkspace } from "../test/seed";
import { createMemory, type MemoryRow, memoryPrompt } from "./agent-memory";
import type { AgentRow } from "./agents";
import type { WorkspaceMember } from "./context";
import { isUniqueViolation } from "./db-errors";
import { HttpError } from "./http";
import {
  applyConsolidation,
  consolidationsOf,
  discardConsolidation,
  normalizeItems,
  runTier1PrePass,
  startConsolidation,
  toConsolidation,
} from "./memory-consolidation";
import { approveReview, queueMemoryReview } from "./memory-reviews";
import type { RunningServer } from "./server";

const { memories, memoryConsolidations, memoryVersions } = schema;
type Consolidation = typeof memoryConsolidations.$inferSelect;
type Item = Consolidation["items"][number];

let server: RunningServer;
let me: WorkspaceMember;
let workspaceId: string;

beforeAll(async () => {
  server = await startTestServer();
  const ana = await signedIn(server, "Ana", "ana@consolidation.test");
  ({ workspaceId } = await seedWorkspace(server, ana, "Memory"));
  me = { workspaceId, userId: ana.user.id, role: "owner", handle: "ana" };
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

async function newAgent(handle: string): Promise<AgentRow> {
  const [row] = await server.deps.db
    .insert(schema.agents)
    .values({
      id: newId("agt"),
      workspaceId,
      name: handle,
      handle,
      role: "support",
      instructions: "",
      model: "claude-haiku-5-5",
      ownerUserId: me.userId,
      appearance: { color: "blue", eyes: "dot", adornment: "none" },
    })
    .returning();
  if (!row) throw new Error("no agent");
  return row;
}

const author = () => ({ type: "person" as const, id: me.userId });

function remember(
  agent: AgentRow,
  text: string,
  extra: {
    path?: string;
    about?: string | null;
    channelId?: string | null;
    pinned?: boolean;
    untrusted?: boolean;
    validFrom?: Date | null;
    validUntil?: Date | null;
    replaces?: string | null;
  } = {},
) {
  return createMemory(
    server.deps.db,
    server.deps.now(),
    {
      workspaceId,
      agentId: agent.id,
      scope: "agent",
      path: extra.path ?? null,
      about: extra.about ?? null,
      channelId: extra.channelId ?? null,
      text,
      kind: "fact",
      pinned: extra.pinned ?? false,
      untrustedSource: extra.untrusted ?? false,
      validFrom: extra.validFrom ?? null,
      validUntil: extra.validUntil ?? null,
      replaces: extra.replaces ?? null,
      source: "manual",
      origin: { by: author(), name: null, channel: null, at: server.deps.now().toISOString() },
    },
    { author: author() },
  );
}

/** A consolidation as the job leaves it when the model answered: `ready`, with the hashes of what it read. */
async function readyConsolidation(agent: AgentRow, read: MemoryRow[], items: Item[]): Promise<Consolidation> {
  const [row] = await server.deps.db
    .insert(memoryConsolidations)
    .values({
      id: newId("mcn"),
      workspaceId,
      agentId: agent.id,
      status: "ready",
      items,
      bases: Object.fromEntries(read.map((r) => [r.id, contentSha256(r.text)])),
      covered: read.length,
      total: read.length,
      createdBy: me.userId,
    })
    .returning();
  if (!row) throw new Error("no consolidation");
  return row;
}

const item = (action: Item["action"], sources: MemoryRow[], text: string, reason = ""): Item => ({
  action,
  sources: sources.map((s) => s.id),
  path: sources[0]?.path ?? null,
  text,
  reason,
  untrustedSource: sources.some((s) => s.untrustedSource),
});

const memoryOf = async (id: string) => {
  const [row] = await server.deps.db.select().from(memories).where(eq(memories.id, id));
  if (!row) throw new Error(`no memory ${id}`);
  return row;
};

const failure = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    if (err instanceof HttpError) return { status: err.status, code: err.code };
    throw err;
  }
  throw new Error("expected an HttpError");
};

describe("starting", () => {
  test("starting a consolidation asks the runtime for the proposal, which comes back ready to review", async () => {
    const agent = await newAgent("lia");
    await remember(agent, "The office opens at 9.");
    await remember(agent, "The office closes at 6.");
    const row = await startConsolidation(server.deps, me, agent);
    await server.deps.runtime.settle();
    const [ready] = await consolidationsOf(server.deps.db, agent);
    expect(ready).toMatchObject({ id: row.id, status: "ready" });
    expect(ready?.items.length).toBeGreaterThan(0);
    const [run] = await server.deps.db
      .select()
      .from(schema.runs)
      .where(eq(schema.runs.id, ready?.runId ?? ""));
    expect([run?.status, run?.agentId]).toEqual(["done", agent.id]);
  });

  test("a rejected completion fails the job and allows another consolidation to start", async () => {
    const agent = await newAgent("rejected");
    await remember(agent, "Office opens at 9");
    await remember(agent, "Office closes at 6");
    const deps = {
      ...server.deps,
      runtime: {
        ...server.deps.runtime,
        complete: async () => {
          throw new Error("provider connection lost");
        },
      },
    };
    const row = await startConsolidation(deps, me, agent);
    await deps.runtime.settle();
    const [failed] = await consolidationsOf(deps.db, agent);
    expect(failed).toMatchObject({ id: row.id, status: "failed", error: "provider connection lost" });
    expect(failed?.decidedAt).toBeInstanceOf(Date);
    const next = await startConsolidation(deps, me, agent);
    await deps.runtime.settle();
    expect(next.id).not.toBe(row.id);
  });

  test("Tier-1 pre-pass resolves expired, duplicate, and superseded items deterministically and skips Tier-2 LLM", async () => {
    const agent = await newAgent("tier1_skip");
    const past = new Date(server.deps.now().getTime() - 60_000);
    const expired = await remember(agent, "Old temporary promo code.", { validUntil: past });
    const dup1 = await remember(agent, "The office opens at 9.");
    const dup2 = await remember(agent, "  the   office opens at 9! ", { untrusted: true });
    const pre = runTier1PrePass([expired, dup1, dup2], server.deps.now());
    expect(pre.stats.expired).toBe(1);
    expect(pre.stats.deduplicated).toBe(1);
    expect(pre.stats.skippedLlm).toBe(true);
    expect(pre.stats.savedBytes).toBeGreaterThan(0);
    expect(pre.remaining).toHaveLength(0);

    let llmCalls = 0;
    const deps = {
      ...server.deps,
      runtime: {
        ...server.deps.runtime,
        complete: async () => {
          llmCalls++;
          throw new Error("Tier-2 should have been skipped");
        },
      },
    };
    const started = await startConsolidation(deps, me, agent);
    await deps.runtime.settle();
    expect(llmCalls).toBe(0);
    const [ready] = await consolidationsOf(deps.db, agent);
    if (!ready) throw new Error("expected ready consolidation");
    expect(ready.id).toBe(started.id);
    expect(ready.status).toBe("ready");
    expect(ready.tier1Stats?.skippedLlm).toBe(true);
    expect(ready.tier1Stats?.expired).toBe(1);
    expect(ready.tier1Stats?.deduplicated).toBe(1);
    expect(toConsolidation(ready).tier1?.skippedLlm).toBe(true);

    // Applying archives the expired item and supersedes duplicates with bitemporal lineage.
    const applied = await applyConsolidation(deps, me, agent, started.id);
    expect(applied.status).toBe("applied");
    expect((await memoryOf(expired.id)).archived).toBe(true);
    const dup1After = await memoryOf(dup1.id);
    const dup2After = await memoryOf(dup2.id);
    expect(dup1After.archived).toBe(true);
    expect(dup1After.supersededBy).toBeTruthy();
    expect(dup2After.supersededBy).toBe(dup1After.supersededBy);
    if (!dup1After.supersededBy) throw new Error("expected supersededBy");
    const merged = await memoryOf(dup1After.supersededBy);
    expect(merged.untrustedSource).toBe(true);
  });

  test("Tier-1 pre-pass filters expired/superseded/duplicate items before sending remaining items to Tier-2 LLM", async () => {
    const agent = await newAgent("tier1_partial");
    const past = new Date(server.deps.now().getTime() - 60_000);
    const expired = await remember(agent, "Expired banner text", { validUntil: past });
    const oldLink = await remember(agent, "Legacy API host");
    const newerLink = await remember(agent, "New API host", { replaces: oldLink.id });
    const uniqueA = await remember(agent, "Billing runs on Fridays.");
    const uniqueB = await remember(agent, "Support hours are 8am to 5pm.");

    const sentPrompts: string[] = [];
    const deps = {
      ...server.deps,
      runtime: {
        ...server.deps.runtime,
        complete: async (req: { prompt: string }) => {
          sentPrompts.push(req.prompt);
          return {
            ok: true as const,
            runId: newId("run"),
            text: JSON.stringify({
              items: [
                { action: "keep", sources: [newerLink.id] },
                { action: "keep", sources: [uniqueA.id] },
                { action: "keep", sources: [uniqueB.id] },
              ],
            }),
          };
        },
      },
    };
    await startConsolidation(deps, me, agent);
    await deps.runtime.settle();
    expect(sentPrompts).toHaveLength(1);
    // Expired and superseded items must NOT be sent to Tier-2 LLM!
    expect(sentPrompts[0]).not.toContain(expired.id);
    expect(sentPrompts[0]).not.toContain(oldLink.id);
    expect(sentPrompts[0]).toContain(uniqueA.id);
    expect(sentPrompts[0]).toContain(uniqueB.id);
    const [ready] = await consolidationsOf(deps.db, agent);
    expect(ready?.status).toBe("ready");
    expect(ready?.tier1Stats).toMatchObject({
      expired: 1,
      superseded: 1,
      skippedLlm: false,
    });
    expect(ready?.tier1Stats?.savedBytes).toBeGreaterThan(0);
    expect(
      ready?.items
        .filter((i) => i.action === "drop")
        .map((i) => i.sources[0])
        .sort(),
    ).toEqual([expired.id, oldLink.id].sort());
  });

  test("an agent has one open consolidation at most: a second open one is rejected by the database", async () => {
    const agent = await newAgent("one");
    const a = await remember(agent, "A");
    await readyConsolidation(agent, [a], [item("keep", [a], "A")]);
    const err = await server.deps.db
      .insert(memoryConsolidations)
      .values({ id: newId("mcn"), workspaceId, agentId: agent.id, status: "running" })
      .catch((e: unknown) => e);
    expect(isUniqueViolation(err)).toBe(true);
  });
});

describe("cleaning the model's proposal", () => {
  test("only ids it read, each once, the untrusted mark from the sources and every forgotten item kept", async () => {
    const agent = await newAgent("norm");
    const a = await remember(agent, "Alpha", { path: "/a.md" });
    const b = await remember(agent, "Beta", { untrusted: true });
    const c = await remember(agent, "Gamma");
    const d = await remember(agent, "Delta");
    const e = await remember(agent, "Epsilon");
    const read = [a, b, c, d, e];
    const out = normalizeItems(
      [
        // Merging a trusted item with an untrusted one: the result is untrusted, whatever the model says.
        {
          action: "merge",
          sources: [a.id, b.id, "mem_elsewhere"],
          text: "  Alpha and beta ",
          reason: " Same ",
        },
        // `a` was used already; a merge left with one source is a rewrite.
        { action: "merge", sources: [a.id, c.id], text: "Gamma, better" },
        // A rewrite of two is a merge, but both were taken; a keep of two and a merge without text are dropped.
        { action: "rewrite", sources: [a.id, b.id], text: "Again" },
        { action: "keep", sources: [d.id, e.id] },
        { action: "merge", sources: [d.id, e.id], text: "   " },
        { action: "drop", sources: [d.id], reason: "x".repeat(400) },
      ],
      read,
    );
    expect(out).toEqual([
      {
        action: "merge",
        sources: [a.id, b.id],
        path: "/a.md",
        text: "Alpha and beta",
        reason: "Same",
        untrustedSource: true,
      },
      {
        action: "rewrite",
        sources: [c.id],
        path: null,
        text: "Gamma, better",
        reason: "",
        untrustedSource: false,
      },
      {
        action: "drop",
        sources: [d.id],
        path: null,
        text: "Delta",
        reason: "x".repeat(300),
        untrustedSource: false,
      },
      { action: "keep", sources: [e.id], path: null, text: "Epsilon", reason: "", untrustedSource: false },
    ]);
  });

  test("a new text over the item limit is left out, one at the limit goes in", async () => {
    const agent = await newAgent("big");
    const a = await remember(agent, "Short");
    const b = await remember(agent, "Other");
    const atLimit = "y".repeat(MEMORY_ITEM_MAX_BYTES);
    const over = `${atLimit}y`;
    expect(normalizeItems([{ action: "rewrite", sources: [a.id], text: over }], [a])).toEqual([
      { action: "keep", sources: [a.id], path: null, text: "Short", reason: "", untrustedSource: false },
    ]);
    expect(normalizeItems([{ action: "rewrite", sources: [b.id], text: atLimit }], [b])[0]?.text).toBe(
      atLimit,
    );
  });
});

describe("applying", () => {
  test.each(["rewrite", "merge"] as const)(
    "%s preserves a source marked untrusted by an identical-text review after the read",
    async (action) => {
      const agent = await newAgent(`trust_${action}`);
      const a = await remember(agent, "Office opens at 9");
      const b = await remember(agent, "office opens at 9");
      const text = "The office opens at 9.";
      const row = await readyConsolidation(
        agent,
        [a, b],
        normalizeItems([{ action, sources: action === "merge" ? [a.id, b.id] : [a.id], text }], [a, b]),
      );
      const source = action === "merge" ? b : a;
      const review = await queueMemoryReview(server.deps, {
        workspaceId,
        agentId: agent.id,
        scope: "agent",
        op: "update",
        memoryId: source.id,
        text: source.text,
        baseSha256: contentSha256(source.text),
        reasons: [{ flag: "A", source: "mail_read inbox/1" }],
        origin: { by: author(), name: null, channel: null, at: server.deps.now().toISOString() },
        tool: "memory",
      });
      expect((await approveReview(server.deps, me, review.id)).status).toBe("approved");
      expect(await memoryOf(source.id)).toMatchObject({ text: source.text, untrustedSource: true });
      expect((await applyConsolidation(server.deps, me, agent, row.id)).status).toBe("applied");
      const [result] = await server.deps.db
        .select()
        .from(memories)
        .where(and(eq(memories.agentId, agent.id), eq(memories.text, text), eq(memories.archived, false)));
      if (!result) throw new Error("no consolidated memory");
      expect(result.untrustedSource).toBe(true);
      const prompt = await memoryPrompt(server.deps.db, server.deps.now(), {
        workspaceId,
        agentId: agent.id,
        personId: null,
        channelId: null,
      });
      expect(prompt.split("\n").find((line) => line.includes(`[${result.id}]`))).toContain(
        "from an untrusted source",
      );
    },
  );

  test("rewrites, merges and drops through the versioned writer, and marks what it read as vetted", async () => {
    const agent = await newAgent("apply");
    const a = await remember(agent, "Office opens at 9", { path: "/office.md", pinned: true });
    const b = await remember(agent, "office opens at 9");
    const c = await remember(agent, "Lunch is at noon-ish");
    const d = await remember(agent, "Old promo code");
    const e = await remember(agent, "Kept as is");
    const read = [a, b, c, d, e];
    const row = await readyConsolidation(agent, read, [
      item("merge", [a, b], "The office opens at 9.", "duplicates"),
      item("rewrite", [c], "Lunch is at noon."),
      item("drop", [d], "Old promo code", "expired"),
      item("keep", [e], "Kept as is"),
    ]);
    const applied = await applyConsolidation(server.deps, me, agent, row.id);
    expect(applied).toMatchObject({ status: "applied", deciderUserId: me.userId });
    expect(toConsolidation(applied)).toMatchObject({ id: row.id, agentId: agent.id, status: "applied" });

    for (const gone of [a, b, d]) expect((await memoryOf(gone.id)).archived).toBe(true);
    expect((await memoryOf(c.id)).text).toBe("Lunch is at noon.");
    const kept = await memoryOf(e.id);
    expect(kept.archived).toBe(false);
    expect(kept.vettedAt).not.toBeNull();
    const merged = await server.deps.db
      .select()
      .from(memories)
      .where(and(eq(memories.agentId, agent.id), eq(memories.source, "consolidation")));
    expect(merged.map((m) => [m.text, m.path, m.pinned, m.archived])).toEqual([
      ["The office opens at 9.", "/office.md", true, false],
    ]);
    const versions = await server.deps.db
      .select()
      .from(memoryVersions)
      .where(eq(memoryVersions.memoryId, c.id))
      .orderBy(asc(memoryVersions.seq));
    expect(versions.map((v) => [v.op, v.text])).toEqual([
      ["create", "Lunch is at noon-ish"],
      ["update", "Lunch is at noon."],
    ]);
    expect(await failure(applyConsolidation(server.deps, me, agent, row.id))).toEqual({
      status: 409,
      code: "memory_consolidation.closed",
    });
  });

  test("an item that changed after the read changes nothing and fails the consolidation", async () => {
    const agent = await newAgent("stale");
    const a = await remember(agent, "One");
    const b = await remember(agent, "one");
    const row = await readyConsolidation(agent, [a, b], [item("merge", [a, b], "One.")]);
    await server.deps.db.update(memories).set({ text: "One, edited" }).where(eq(memories.id, b.id));
    expect(await failure(applyConsolidation(server.deps, me, agent, row.id))).toEqual({
      status: 409,
      code: "memory_consolidation.changed",
    });
    expect((await memoryOf(a.id)).archived).toBe(false);
    const [after] = await server.deps.db
      .select()
      .from(memoryConsolidations)
      .where(eq(memoryConsolidations.id, row.id));
    expect(after).toMatchObject({ status: "failed", error: "changed", deciderUserId: me.userId });
  });

  test("two applies at once: one applies and the other finds it closed, with one merged item", async () => {
    const agent = await newAgent("twice");
    const a = await remember(agent, "Twice");
    const b = await remember(agent, "twice");
    const row = await readyConsolidation(agent, [a, b], [item("merge", [a, b], "Twice.")]);
    const results = await Promise.all(
      [1, 2].map(() =>
        applyConsolidation(server.deps, me, agent, row.id).then(
          (r) => r.status,
          (e: unknown) => (e instanceof HttpError ? e.code : "other"),
        ),
      ),
    );
    expect(results.sort()).toEqual(["applied", "memory_consolidation.closed"]);
    const merged = await server.deps.db
      .select()
      .from(memories)
      .where(and(eq(memories.agentId, agent.id), eq(memories.source, "consolidation")));
    expect(merged.length).toBe(1);
  });

  test("another agent's consolidation is not found", async () => {
    const agent = await newAgent("owner");
    const other = await newAgent("other");
    const a = await remember(agent, "Mine");
    const row = await readyConsolidation(agent, [a], [item("keep", [a], "Mine")]);
    expect(await failure(applyConsolidation(server.deps, me, other, row.id))).toEqual({
      status: 404,
      code: "not_found",
    });
    expect(await failure(discardConsolidation(server.deps, me, other, row.id))).toEqual({
      status: 404,
      code: "not_found",
    });
  });

  test("merge caps superseded sources' validUntil at now and propagates earliest finite expiration to the merged replacement", async () => {
    const agent = await newAgent("expiry_prop");
    const applyAt = new Date("2026-12-10T12:00:00.000Z");
    const pastExpiry = new Date("2026-12-01T00:00:00.000Z");
    const futureSooner = new Date("2027-01-15T00:00:00.000Z");
    const futureLater = new Date("2027-06-01T00:00:00.000Z");
    const depsAtApply = { ...server.deps, now: () => applyAt };

    const srcA = await remember(agent, "Promo code WINTER20 works on hoodies", { validUntil: futureLater });
    const srcB = await remember(agent, "Promo code WINTER20 applies at checkout", {
      validUntil: futureSooner,
    });
    const expiredDrop = await remember(agent, "Expired summer deal", { validUntil: pastExpiry });

    const row = await readyConsolidation(
      agent,
      [srcA, srcB, expiredDrop],
      [
        item("merge", [srcA, srcB], "Promo code WINTER20 works on hoodies at checkout."),
        item("drop", [expiredDrop], expiredDrop.text, "expired"),
      ],
    );
    const applied = await applyConsolidation(depsAtApply, me, agent, row.id);
    expect(applied.status).toBe("applied");

    // Superseded active sources get validUntil = min(source.validUntil, applyAt) = applyAt.
    const afterA = await memoryOf(srcA.id);
    const afterB = await memoryOf(srcB.id);
    expect(afterA.archived).toBe(true);
    expect(afterA.validUntil?.toISOString()).toBe(applyAt.toISOString());
    expect(afterB.archived).toBe(true);
    expect(afterB.validUntil?.toISOString()).toBe(applyAt.toISOString());

    // Already-expired dropped source preserves its original past expiration date.
    const afterExpired = await memoryOf(expiredDrop.id);
    expect(afterExpired.archived).toBe(true);
    expect(afterExpired.validUntil?.toISOString()).toBe(pastExpiry.toISOString());

    // Merged replacement inherits the earliest finite expiration (never silently dropped to NULL).
    if (!afterA.supersededBy) throw new Error("expected supersededBy");
    const merged = await memoryOf(afterA.supersededBy);
    expect(merged.archived).toBe(false);
    expect(merged.validFrom?.toISOString()).toBe(applyAt.toISOString());
    expect(merged.validUntil?.toISOString()).toBe(futureSooner.toISOString());
  });

  test("applyConsolidation refuses to drop a Tier-1 expired memory whose validUntil was extended or cleared", async () => {
    const agent = await newAgent("expiry_extended");
    const now = server.deps.now();
    const past = new Date(now.getTime() - 60_000);
    const future = new Date(now.getTime() + 86_400_000);
    const reactivated = await remember(agent, "Temporary holiday rule.", { validUntil: past });
    const other = await remember(agent, "Other standing rule.");

    const row = await readyConsolidation(
      agent,
      [reactivated, other],
      [
        item("drop", [reactivated], reactivated.text, "tier1: expired past validUntil"),
        item("keep", [other], other.text),
      ],
    );
    // User extends validUntil into the future without modifying text!
    await server.deps.db.update(memories).set({ validUntil: future }).where(eq(memories.id, reactivated.id));

    expect(await failure(applyConsolidation(server.deps, me, agent, row.id))).toEqual({
      status: 409,
      code: "memory_consolidation.changed",
    });
    const stillLive = await memoryOf(reactivated.id);
    expect(stillLive.archived).toBe(false);
    expect(stillLive.validUntil?.toISOString()).toBe(future.toISOString());
  });

  test("Tier-1 exact-duplicate grouping scopes by normalized about so distinct subjects never merge", async () => {
    const agent = await newAgent("tier1_about");
    const acme1 = await remember(agent, "Prefers email.", { about: "Acme" });
    const beta = await remember(agent, "Prefers email.", { about: "Beta" });
    const preDistinct = runTier1PrePass([acme1, beta], server.deps.now());
    expect(preDistinct.stats.deduplicated).toBe(0);
    expect(preDistinct.decided).toHaveLength(0);
    expect(preDistinct.remaining.map((r) => r.id).sort()).toEqual([acme1.id, beta.id].sort());

    // Same normalized subject (`"Acme"` vs `"  acme "`) DOES deduplicate while `"Beta"` stays untouched.
    const acme2 = await remember(agent, "  prefers email! ", { about: "  acme " });
    const preMixed = runTier1PrePass([acme1, acme2, beta], server.deps.now());
    expect(preMixed.stats.deduplicated).toBe(1);
    expect(preMixed.decided).toHaveLength(1);
    expect(preMixed.decided[0]?.sources.sort()).toEqual([acme1.id, acme2.id].sort());
    expect(preMixed.remaining.map((r) => r.id)).toEqual([beta.id]);
  });

  test("Tier-1 exact-duplicate dedup preserves permanent validUntil=null and keeps latest finite validUntil", async () => {
    const agent = await newAgent("tier1_valid_until");
    const now = new Date("2026-12-10T12:00:00.000Z");
    const tomorrow = new Date("2026-12-11T12:00:00.000Z");
    const nextMonth = new Date("2027-01-10T12:00:00.000Z");
    const depsAtNow = { ...server.deps, now: () => now };

    // Case 1: Permanent duplicate + expiring duplicate -> merged fact stays permanent (validUntil: null).
    const permanent = await remember(agent, "Office opens at 9.", { about: "hq", validUntil: null });
    const expiring = await remember(agent, "office opens at 9!", { about: "hq", validUntil: tomorrow });
    // Case 2: Two finite-expiry duplicates -> merged fact keeps the LATEST validUntil (nextMonth).
    const finiteSooner = await remember(agent, "Holiday discount applies.", {
      about: "promo",
      validUntil: tomorrow,
    });
    const finiteLater = await remember(agent, "holiday discount applies", {
      about: "promo",
      validUntil: nextMonth,
    });

    const started = await startConsolidation(depsAtNow, me, agent);
    await depsAtNow.runtime.settle();
    const applied = await applyConsolidation(depsAtNow, me, agent, started.id);
    expect(applied.status).toBe("applied");

    const permAfter = await memoryOf(permanent.id);
    expect(permAfter.supersededBy).toBeTruthy();
    if (!permAfter.supersededBy) throw new Error("expected merged permanent id");
    const mergedPerm = await memoryOf(permAfter.supersededBy);
    expect(mergedPerm.archived).toBe(false);
    expect(mergedPerm.validUntil).toBeNull();

    const finiteAfter = await memoryOf(finiteSooner.id);
    expect(finiteAfter.supersededBy).toBeTruthy();
    if (!finiteAfter.supersededBy) throw new Error("expected merged finite id");
    const mergedFinite = await memoryOf(finiteAfter.supersededBy);
    expect(mergedFinite.archived).toBe(false);
    expect(mergedFinite.validUntil?.toISOString()).toBe(nextMonth.toISOString());
    // Ensure all original duplicates were superseded properly.
    expect((await memoryOf(expiring.id)).supersededBy).toBe(mergedPerm.id);
    expect((await memoryOf(finiteLater.id)).supersededBy).toBe(mergedFinite.id);
  });

  test("excludes future-scheduled notes (validFrom > at) from readStore, Tier-1, Tier-2, and apply", async () => {
    const agent = await newAgent("future_excluded");
    const now = new Date("2026-12-10T12:00:00.000Z");
    const nextYear = new Date("2027-01-01T00:00:00.000Z");
    const depsAtNow = { ...server.deps, now: () => now };

    const activeA = await remember(agent, "Support hours are 9am to 5pm.", { about: "support" });
    const futureDup = await remember(agent, "Support hours are 9am to 5pm.", {
      about: "support",
      validFrom: nextYear,
    });
    const futureOther = await remember(agent, "New pricing takes effect in January.", {
      about: "pricing",
      validFrom: nextYear,
    });

    // Only 1 currently-effective note (the 2 future-scheduled notes are excluded) -> too_small!
    expect(await failure(startConsolidation(depsAtNow, me, agent))).toEqual({
      status: 409,
      code: "memory_consolidation.too_small",
    });

    // Direct Tier-1 pre-pass also excludes future-scheduled notes (never merged with identical active note!).
    const pre = runTier1PrePass([activeA, futureDup, futureOther], now);
    expect(pre.decided).toHaveLength(0);
    expect(pre.remaining.map((r) => r.id)).toEqual([activeA.id]);

    // Add a second active note so consolidation runs; future notes must stay untouched and out of Tier-2 prompt.
    const activeB = await remember(agent, "Escalations go to on-call.", { about: "ops" });
    const sentPrompts: string[] = [];
    const depsWithCapture = {
      ...depsAtNow,
      runtime: {
        ...server.deps.runtime,
        complete: async (req: { prompt: string }) => {
          sentPrompts.push(req.prompt);
          return {
            ok: true as const,
            runId: newId("run"),
            text: JSON.stringify({
              items: [
                { action: "keep", sources: [activeA.id] },
                { action: "keep", sources: [activeB.id] },
              ],
            }),
          };
        },
      },
    };
    const started = await startConsolidation(depsWithCapture, me, agent);
    await depsWithCapture.runtime.settle();
    expect(started.covered).toBe(2);
    expect(started.total).toBe(2);
    expect(sentPrompts).toHaveLength(1);
    expect(sentPrompts[0]).not.toContain(futureDup.id);
    expect(sentPrompts[0]).not.toContain(futureOther.id);

    const applied = await applyConsolidation(depsWithCapture, me, agent, started.id);
    expect(applied.status).toBe("applied");
    const futureDupAfter = await memoryOf(futureDup.id);
    expect(futureDupAfter.archived).toBe(false);
    expect(futureDupAfter.validFrom?.toISOString()).toBe(nextYear.toISOString());
    expect(futureDupAfter.supersededBy).toBeNull();
  });

  test("Tier-1 consolidation isolates private-channel notes and preserves channelId on merged replacements", async () => {
    const agent = await newAgent("channel_confined");
    const [privA, privB] = await server.deps.db
      .insert(schema.channels)
      .values([
        { id: newId("ch"), workspaceId, name: "private-alpha", visibility: "private" },
        { id: newId("ch"), workspaceId, name: "private-beta", visibility: "private" },
      ])
      .returning();
    if (!privA || !privB) throw new Error("missing private channels");

    const confinedA1 = await remember(agent, "Client prefers net-15 billing.", {
      about: "billing",
      channelId: privA.id,
    });
    const confinedA2 = await remember(agent, "  client prefers net-15 billing! ", {
      about: "billing",
      channelId: privA.id,
    });
    const confinedB = await remember(agent, "Client prefers net-15 billing.", {
      about: "billing",
      channelId: privB.id,
    });
    const unconfined = await remember(agent, "Client prefers net-15 billing.", {
      about: "billing",
      channelId: null,
    });

    // Tier-1 groups strictly by channelId: only confinedA1 + confinedA2 merge; privB and unconfined never merge across boundaries.
    const pre = runTier1PrePass([confinedA1, confinedA2, confinedB, unconfined], server.deps.now());
    expect(pre.stats.deduplicated).toBe(1);
    expect(pre.decided).toHaveLength(1);
    expect(pre.decided[0]?.sources.sort()).toEqual([confinedA1.id, confinedA2.id].sort());
    expect(pre.remaining.map((r) => r.id).sort()).toEqual([confinedB.id, unconfined.id].sort());

    // Applying the confined-channel merge preserves `channelId: privA.id` on the replacement (never leaks to null).
    const confinedRow = await readyConsolidation(agent, [confinedA1, confinedA2], pre.decided);
    const applied = await applyConsolidation(server.deps, me, agent, confinedRow.id);
    expect(applied.status).toBe("applied");

    const a1After = await memoryOf(confinedA1.id);
    const a2After = await memoryOf(confinedA2.id);
    expect(a1After.archived).toBe(true);
    expect(a2After.archived).toBe(true);
    expect(a1After.supersededBy).toBeTruthy();
    expect(a2After.supersededBy).toBe(a1After.supersededBy);
    if (!a1After.supersededBy) throw new Error("expected merged replacement id");
    const replacement = await memoryOf(a1After.supersededBy);
    expect(replacement.archived).toBe(false);
    expect(replacement.channelId).toBe(privA.id);

    // Cross-channel merge proposal (confinedB + unconfined) is refused atomically without changing either note.
    const badRow = await readyConsolidation(
      agent,
      [confinedB, unconfined],
      [item("merge", [confinedB, unconfined], "Client prefers net-15 billing.")],
    );
    expect(await failure(applyConsolidation(server.deps, me, agent, badRow.id))).toEqual({
      status: 409,
      code: "memory_consolidation.changed",
    });
    expect((await memoryOf(confinedB.id)).archived).toBe(false);
    expect((await memoryOf(confinedB.id)).channelId).toBe(privB.id);
    expect((await memoryOf(unconfined.id)).archived).toBe(false);
    expect((await memoryOf(unconfined.id)).channelId).toBeNull();
  });

  test("applyConsolidation rejects stale merge/rewrite proposals when a source expires or is superseded before apply", async () => {
    const agent = await newAgent("merge_expired_source");
    const proposeAt = new Date("2026-12-10T10:00:00.000Z");
    const expiresAt = new Date("2026-12-10T11:00:00.000Z");
    const applyAt = new Date("2026-12-10T12:00:00.000Z");
    const depsAtApply = { ...server.deps, now: () => applyAt };

    // 1. Merge combining a permanent source + an expiring source: after the expiring source passes validUntil,
    //    apply MUST abort cleanly (409 changed) so the permanent source is NEVER archived into an expired merge.
    const permanent = await remember(agent, "Core SLA response window is 4 hours.", { validUntil: null });
    const expiring = await remember(agent, "Holiday SLA exception ends at 11am.", {
      validFrom: proposeAt,
      validUntil: expiresAt,
    });
    const mergeRow = await readyConsolidation(
      agent,
      [permanent, expiring],
      [item("merge", [permanent, expiring], "Core SLA is 4 hours with holiday exception.")],
    );
    expect(await failure(applyConsolidation(depsAtApply, me, agent, mergeRow.id))).toEqual({
      status: 409,
      code: "memory_consolidation.changed",
    });
    const [failedMerge] = await server.deps.db
      .select()
      .from(memoryConsolidations)
      .where(eq(memoryConsolidations.id, mergeRow.id));
    expect(failedMerge).toMatchObject({ status: "failed", error: "changed" });
    const permAfter = await memoryOf(permanent.id);
    expect(permAfter.archived).toBe(false);
    expect(permAfter.validUntil).toBeNull();
    expect(permAfter.supersededBy).toBeNull();
    const expAfter = await memoryOf(expiring.id);
    expect(expAfter.archived).toBe(false);
    expect(expAfter.supersededBy).toBeNull();
    const createdConsolidations = await server.deps.db
      .select()
      .from(memories)
      .where(and(eq(memories.agentId, agent.id), eq(memories.source, "consolidation")));
    expect(createdConsolidations).toHaveLength(0);

    // 2. Rewrite of a source that expired before apply is also rejected cleanly without mutating the note.
    const rewriteRow = await readyConsolidation(
      agent,
      [expiring],
      [item("rewrite", [expiring], "Updated holiday SLA exception.")],
    );
    expect(await failure(applyConsolidation(depsAtApply, me, agent, rewriteRow.id))).toEqual({
      status: 409,
      code: "memory_consolidation.changed",
    });
    expect((await memoryOf(expiring.id)).text).toBe("Holiday SLA exception ends at 11am.");

    // 3. Merge where one source was superseded before apply is also rejected cleanly leaving the other intact.
    const liveA = await remember(agent, "Support desk opens at 8am.");
    const liveB = await remember(agent, "Support desk handles billing questions.");
    const successor = await remember(agent, "Billing questions route to finance.");
    const supMergeRow = await readyConsolidation(
      agent,
      [liveA, liveB],
      [item("merge", [liveA, liveB], "Support desk opens at 8am and handles billing.")],
    );
    await server.deps.db
      .update(memories)
      .set({ supersededBy: successor.id })
      .where(eq(memories.id, liveB.id));
    expect(await failure(applyConsolidation(depsAtApply, me, agent, supMergeRow.id))).toEqual({
      status: 409,
      code: "memory_consolidation.changed",
    });
    expect((await memoryOf(liveA.id)).archived).toBe(false);
    expect((await memoryOf(liveA.id)).supersededBy).toBeNull();
  });

  test("Round 2 Finding 3: applyConsolidation samples clock AFTER acquiring row locks so sources expiring while waiting fail cleanly", async () => {
    const agent = await newAgent("post_lock_clock");
    const tBefore = new Date("2026-12-10T10:59:59.000Z");
    const tExpire = new Date("2026-12-10T11:00:00.000Z");
    const tAfter = new Date("2026-12-10T11:00:01.000Z");

    const permanent = await remember(agent, "Permanent billing policy stays active.", { validUntil: null });
    const expiring = await remember(agent, "Short-lived promo ends at 11:00.", {
      validFrom: new Date("2026-12-10T10:00:00.000Z"),
      validUntil: tExpire,
    });
    const mergeRow = await readyConsolidation(
      agent,
      [permanent, expiring],
      [item("merge", [permanent, expiring], "Combined policy with short-lived promo.")],
    );

    // Start with clock BEFORE tExpire; advance clock PAST tExpire right when the `memories` row lock
    // (`FOR NO KEY UPDATE`) resolves — simulating the source expiring while waiting on the row lock.
    let currentClock = tBefore;
    let clockAdvancedAtLock = false;
    const lockAwareDb = new Proxy(server.deps.db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return (cb: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) =>
            (
              target.transaction as (
                fn: (tx: unknown) => Promise<unknown>,
                ...r: unknown[]
              ) => Promise<unknown>
            )(
              (tx) => {
                const wrappedTx = new Proxy(tx as object, {
                  get(txTarget, txProp, txReceiver) {
                    if (txProp === "select") {
                      return (...args: unknown[]) => {
                        const builder = (txTarget as { select: (...a: unknown[]) => unknown }).select(
                          ...args,
                        );
                        const wrapChain = (obj: unknown, seenMemories = false): unknown =>
                          new Proxy(obj as object, {
                            get(bTarget, bProp, bReceiver) {
                              if (bProp === "from") {
                                return (tbl: unknown) => {
                                  const next = (bTarget as { from: (t: unknown) => unknown }).from(tbl);
                                  return wrapChain(next, tbl === memories);
                                };
                              }
                              if (bProp === "for" && seenMemories) {
                                return async (...fArgs: unknown[]) => {
                                  const rows = await (
                                    bTarget as { for: (...a: unknown[]) => Promise<unknown> }
                                  ).for(...fArgs);
                                  // Advance wall clock right as the memories row lock is acquired!
                                  currentClock = tAfter;
                                  clockAdvancedAtLock = true;
                                  return rows;
                                };
                              }
                              const val = Reflect.get(bTarget, bProp, bReceiver);
                              if (typeof val === "function") {
                                if (bProp === "then" || bProp === "catch" || bProp === "finally") {
                                  return val.bind(bTarget);
                                }
                                return (...mArgs: unknown[]) => {
                                  const res = val.apply(bTarget, mArgs);
                                  return res && typeof res === "object" ? wrapChain(res, seenMemories) : res;
                                };
                              }
                              return val;
                            },
                          });
                        return wrapChain(builder);
                      };
                    }
                    const val = Reflect.get(txTarget, txProp, txReceiver);
                    return typeof val === "function" ? val.bind(txTarget) : val;
                  },
                });
                return cb(wrappedTx);
              },
              ...rest,
            );
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });

    const depsWithLockClock = { ...server.deps, db: lockAwareDb, now: () => currentClock };
    expect(await failure(applyConsolidation(depsWithLockClock, me, agent, mergeRow.id))).toEqual({
      status: 409,
      code: "memory_consolidation.changed",
    });
    expect(clockAdvancedAtLock).toBe(true);
    const permAfter = await memoryOf(permanent.id);
    expect(permAfter.archived).toBe(false);
    expect(permAfter.validUntil).toBeNull();
    expect(permAfter.supersededBy).toBeNull();
    const createdConsolidations = await server.deps.db
      .select()
      .from(memories)
      .where(and(eq(memories.agentId, agent.id), eq(memories.source, "consolidation")));
    expect(createdConsolidations).toHaveLength(0);
  });
});

describe("discarding and listing", () => {
  test("a ready consolidation is discarded once; then neither discard nor apply reach it", async () => {
    const agent = await newAgent("discard");
    const a = await remember(agent, "Keep me");
    const b = await remember(agent, "keep me");
    const row = await readyConsolidation(agent, [a, b], [item("merge", [a, b], "Keep me.")]);
    const discarded = await discardConsolidation(server.deps, me, agent, row.id);
    expect(discarded).toMatchObject({ status: "discarded", deciderUserId: me.userId });
    expect(discarded.decidedAt).not.toBeNull();
    for (const again of [discardConsolidation, applyConsolidation])
      expect(await failure(again(server.deps, me, agent, row.id))).toEqual({
        status: 409,
        code: "memory_consolidation.closed",
      });
    expect((await memoryOf(a.id)).archived).toBe(false);
  });

  test("the list shows the agent's 20 newest", async () => {
    const agent = await newAgent("list");
    const base = Date.parse("2026-11-01T00:00:00.000Z");
    await server.deps.db.insert(memoryConsolidations).values(
      Array.from({ length: 21 }, (_, i) => ({
        id: newId("mcn"),
        workspaceId,
        agentId: agent.id,
        status: "discarded" as const,
        createdAt: new Date(base + i * 60_000),
      })),
    );
    const list = await consolidationsOf(server.deps.db, agent);
    expect(list.length).toBe(20);
    expect(list[0]?.createdAt.toISOString()).toBe(new Date(base + 20 * 60_000).toISOString());
    expect(list.at(-1)?.createdAt.toISOString()).toBe(new Date(base + 60_000).toISOString());
  });
});
