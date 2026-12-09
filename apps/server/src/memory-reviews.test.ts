// The memory review queue: who decides (the agent's editors in the agent's store, only the person in theirs), an
// approval applies the write once even with two decisions at once, and a memory that changed since the agent asked
// fails the review without applying anything.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { RiskTracker } from "@vanr/engine/effects";
import { newId } from "@vanr/engine/ids";
import { contentSha256 } from "@vanr/engine/memory";
import { eq } from "drizzle-orm";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../test/harness";
import { reinstatePrincipal, swapPrincipal } from "../test/principal";
import {
  changeMemory,
  createMemory,
  findConflictingMemory,
  lockStore,
  memoriesAt,
  memoryVersionsOf,
} from "./agent-memory";
import type { WorkspaceMember } from "./context";
import { HttpError } from "./http";
import { createWorkspace, joinWorkspace } from "./members";
import {
  approveReview,
  type NewMemoryReview,
  queueMemoryReview,
  rejectReview,
  reviewsFor,
} from "./memory-reviews";
import { viewMemoryReview } from "./memory-view";
import { BUILTIN_TOOLS, runTool, type ToolContext } from "./runtime/tools";
import type { RunningServer } from "./server";

let server: RunningServer;
let workspaceId: string;
let agentId: string;
let ana: WorkspaceMember;
let beto: WorkspaceMember;
beforeAll(async () => {
  server = await startTestServer();
  const a = await signedIn(server, "Ana", "ana@reviews.test");
  const b = await signedIn(server, "Beto", "beto@reviews.test");
  ({ workspaceId } = await createWorkspace(server.deps.db, { name: "Reviews", context: "", user: a.user }));
  await joinWorkspace(server.deps.db, { workspaceId, userId: b.user.id, name: "Beto", role: "member" });
  ana = { workspaceId, userId: a.user.id, role: "owner", handle: "ana" };
  beto = { workspaceId, userId: b.user.id, role: "member", handle: "beto" };
  agentId = newId("agt");
  await swapPrincipal(server.deps.db, {
    id: agentId,
    workspaceId,
    name: "Lia",
    handle: "lia",
    model: "claude-haiku-5-5",
    // Beto owns the agent: he edits it without managing agents.
    ownerUserId: b.user.id,
    appearance: { color: "blue", eyes: "dot", adornment: "none" },
  });
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);
// A test that makes its own agent the workspace's Principal archives Lia; the next one gets her back.
beforeEach(() => reinstatePrincipal(server.deps.db, agentId));

const origin = {
  at: new Date().toISOString(),
  by: null,
  channel: null,
  name: null,
  untrusted: ["mail_read inbox/1"],
};
const review = (over: Partial<NewMemoryReview> = {}) =>
  queueMemoryReview(server.deps, {
    workspaceId,
    agentId,
    runId: null,
    scope: "agent",
    ownerUserId: null,
    op: "create",
    memoryId: null,
    path: `notes/${newId("p")}.md`,
    newPath: null,
    text: "The client prefers email.",
    kind: "preference",
    about: null,
    replaces: null,
    reasons: [{ flag: "A", source: "mail_read inbox/1" }],
    origin,
    tool: "memory",
    baseSha256: null,
    ...over,
  });

const code = (p: Promise<unknown>) =>
  p.then(
    () => "ok",
    (e: unknown) => (e instanceof HttpError ? e.code : String(e)),
  );

describe("memory reviews", () => {
  test("in the agent's store its editors decide; in a person's store only that person, and it hides from others", async () => {
    const agentStore = await review();
    const personal = await review({ scope: "person", ownerUserId: ana.userId });
    const outsider: WorkspaceMember = { workspaceId, userId: newId("usr"), role: "member", handle: "x" };
    expect((await reviewsFor(server.deps.db, beto, agentId)).map((r) => r.id)).toEqual([agentStore.id]);
    expect((await reviewsFor(server.deps.db, ana, agentId)).map((r) => r.id).sort()).toEqual(
      [agentStore.id, personal.id].sort(),
    );
    expect(await code(approveReview(server.deps, outsider, agentStore.id))).toBe("forbidden");
    expect(await code(rejectReview(server.deps, beto, personal.id, null))).toBe("not_found");
    expect(
      await code(approveReview(server.deps, { ...ana, workspaceId: "workspace_other" }, agentStore.id)),
    ).toBe("not_found");
    const done = await approveReview(server.deps, beto, agentStore.id);
    expect(await viewMemoryReview(server.deps.db, beto, done)).toMatchObject({
      status: "approved",
      deciderUserId: beto.userId,
      reasons: ["mail_read inbox/1"],
    });
    const [memory] = await server.deps.db
      .select()
      .from(schema.memories)
      .where(eq(schema.memories.id, done.resultMemoryId ?? ""));
    expect(memory).toMatchObject({
      text: "The client prefers email.",
      untrustedSource: true,
      verified: true,
      agentId,
    });
    expect(await code(rejectReview(server.deps, ana, personal.id, "no"))).toBe("ok");
  });

  test("two decisions at once apply the write at most once", async () => {
    const row = await review();
    const results = await Promise.all([
      code(approveReview(server.deps, beto, row.id)),
      code(approveReview(server.deps, ana, row.id)),
      code(rejectReview(server.deps, ana, row.id, "late")),
    ]);
    expect(results.filter((r) => r === "ok")).toHaveLength(1);
    expect(results.filter((r) => r !== "ok").every((r) => r === "memory_review.decided")).toBe(true);
    const memories = await server.deps.db
      .select()
      .from(schema.memories)
      .where(eq(schema.memories.path, row.path ?? ""));
    const [after] = await server.deps.db
      .select()
      .from(schema.memoryReviews)
      .where(eq(schema.memoryReviews.id, row.id));
    expect(memories).toHaveLength(after?.status === "approved" ? 1 : 0);
  });

  test("a memory that changed since the agent asked fails the review and nothing is applied", async () => {
    const memory = await createMemory(
      server.deps.db,
      server.deps.now(),
      {
        workspaceId,
        agentId,
        scope: "agent",
        path: `notes/${newId("m")}.md`,
        text: "Now",
        kind: "fact",
        source: "manual",
        origin,
      },
      { author: { type: "person", id: ana.userId } },
    );
    const row = await review({
      op: "update",
      memoryId: memory.id,
      path: memory.path,
      text: "Agent's version",
      baseSha256: contentSha256("What the agent read"),
    });
    expect(await code(approveReview(server.deps, ana, row.id))).toBe("memory_review.changed");
    const [after] = await server.deps.db
      .select()
      .from(schema.memoryReviews)
      .where(eq(schema.memoryReviews.id, row.id));
    expect(after).toMatchObject({ status: "failed", note: "changed_since", deciderUserId: ana.userId });
    const [kept] = await server.deps.db
      .select()
      .from(schema.memories)
      .where(eq(schema.memories.id, memory.id));
    expect(kept?.text).toBe("Now");
  });

  test("a queued edit of a note that had no path fails once the note got a path; a file that didn't move applies", async () => {
    const note = await createMemory(
      server.deps.db,
      server.deps.now(),
      {
        workspaceId,
        agentId,
        scope: "agent",
        path: null,
        text: "Remembered",
        kind: "fact",
        source: "manual",
        origin,
      },
      { author: { type: "person", id: ana.userId } },
    );
    const queued = await review({
      op: "update",
      memoryId: note.id,
      path: null,
      text: "Agent's version",
      baseSha256: contentSha256("Remembered"),
    });
    // The note gets a path before the approval (its text unchanged).
    await server.deps.db
      .update(schema.memories)
      .set({ path: "notes/now-a-file.md" })
      .where(eq(schema.memories.id, note.id));
    expect(await code(approveReview(server.deps, ana, queued.id))).toBe("memory_review.changed");
    const [kept] = await server.deps.db.select().from(schema.memories).where(eq(schema.memories.id, note.id));
    expect(kept?.text).toBe("Remembered");
    // A file with a path that didn't move still applies.
    const file = await createMemory(
      server.deps.db,
      server.deps.now(),
      {
        workspaceId,
        agentId,
        scope: "agent",
        path: `notes/${newId("f")}.md`,
        text: "Old",
        kind: "fact",
        source: "manual",
        origin,
      },
      { author: { type: "person", id: ana.userId } },
    );
    const edit = await review({
      op: "update",
      memoryId: file.id,
      path: file.path,
      text: "New",
      baseSha256: contentSha256("Old"),
    });
    expect(await code(approveReview(server.deps, ana, edit.id))).toBe("ok");
  });

  test("contradiction flow: remember routes conflict to review, supersede preserves asOf history and path uniqueness", async () => {
    const t1 = new Date("2026-12-01T10:00:00.000Z");
    const t2 = new Date("2026-12-01T11:00:00.000Z");
    const t3 = new Date("2026-12-01T12:00:00.000Z");
    const channelId = newId("ch");
    await server.deps.db.insert(schema.channels).values({
      id: channelId,
      workspaceId,
      name: `ops-${newId("c")}`,
      visibility: "public",
    });
    const [channel] = await server.deps.db
      .select()
      .from(schema.channels)
      .where(eq(schema.channels.id, channelId));
    const [agent] = await server.deps.db.select().from(schema.agents).where(eq(schema.agents.id, agentId));
    if (!channel || !agent) throw new Error("missing fixtures");

    const oldMem = await createMemory(
      server.deps.db,
      t1,
      {
        workspaceId,
        agentId,
        scope: "agent",
        about: "office-hours",
        text: "Office opens at 9am.",
        kind: "fact",
        source: "conversation",
        validFrom: t1,
        origin: { at: t1.toISOString(), by: { type: "person", id: ana.userId }, channel: null, name: "Ana" },
      },
      { author: { type: "person", id: ana.userId } },
    );

    const makeCtx = (nowAt: Date): ToolContext => ({
      deps: { ...server.deps, now: () => nowAt },
      workspaceId,
      agent,
      channel,
      runId: newId("run"),
      threadId: null,
      trigger: { id: newId("msg"), authorId: ana.userId, authorName: "Ana" },
      personId: ana.userId,
      signal: new AbortController().signal,
      risk: new RiskTracker(),
      requestApproval: async () => ({ id: "", decision: "rejected", reason: null, byName: null }),
      settleApproval: async () => {},
      recordDecision: async () => {},
      standingRule: async () => null,
      review: async () => null,
      ask: async () => null,
      recordAction: async () => {},
      postCard: async () => {
        throw new Error("unexpected card");
      },
      toolTerminal: () => {},
    });

    // Trusted run writes a contradicting memory -> routed to memory_reviews with reason="contradiction".
    const res = await runTool(makeCtx(t2), BUILTIN_TOOLS, "remember", {
      about: "office-hours",
      text: "Office opens at 10am.",
      kind: "fact",
    });
    expect(res.isError).toBe(false);
    expect(res.content).toContain("contradicts");

    const pending = await reviewsFor(server.deps.db, ana, agentId);
    const conflictReview = pending.find((r) => r.conflictingMemoryId === oldMem.id);
    if (!conflictReview) throw new Error("expected contradiction review");
    expect(conflictReview.reason).toBe("contradiction");

    const viewed = await viewMemoryReview(server.deps.db, ana, conflictReview);
    expect(viewed.reason).toBe("contradiction");
    expect(viewed.reasons).toContain("contradiction");
    expect(viewed.conflictingMemoryId).toBe(oldMem.id);
    expect(viewed.conflictingMemory?.text).toBe("Office opens at 9am.");

    // Resolve via "supersede" at t3.
    const depsAtT3 = { ...server.deps, now: () => t3 };
    const resolved = await approveReview(depsAtT3, ana, conflictReview.id, "supersede");
    expect(resolved.status).toBe("approved");
    expect(resolved.note).toBe("supersede");
    expect(resolved.resultMemoryId).toBeTruthy();

    const [oldAfter] = await server.deps.db
      .select()
      .from(schema.memories)
      .where(eq(schema.memories.id, oldMem.id));
    const [newAfter] = await server.deps.db
      .select()
      .from(schema.memories)
      .where(eq(schema.memories.id, resolved.resultMemoryId ?? ""));
    if (!newAfter) throw new Error("expected new memory");
    expect(oldAfter?.archived).toBe(true);
    expect(oldAfter?.validUntil?.toISOString()).toBe(t3.toISOString());
    expect(oldAfter?.supersededBy).toBe(newAfter.id);
    expect(newAfter.text).toBe("Office opens at 10am.");
    expect(newAfter.validFrom?.toISOString()).toBe(t3.toISOString());
    // Pure contradiction (no flag A) stays trusted (`untrustedSource: false`).
    expect(newAfter.untrustedSource).toBe(false);

    // Both old and new have immutable memory_versions recorded.
    expect((await memoryVersionsOf(server.deps.db, oldMem.id)).map((v) => v.op)).toEqual([
      "create",
      "archive",
    ]);
    expect((await memoryVersionsOf(server.deps.db, newAfter.id)).map((v) => v.op)).toEqual(["create"]);

    // Bitemporal asOf read: before t3 returns old fact; at/after t3 returns new fact.
    const scopeWhere = eq(schema.memories.about, "office-hours");
    const atT2 = await memoriesAt(server.deps.db, scopeWhere, { asOf: t2 });
    expect(atT2.map((m) => m.text)).toEqual(["Office opens at 9am."]);
    const atT3 = await memoriesAt(server.deps.db, scopeWhere, { asOf: t3 });
    expect(atT3.map((m) => m.text)).toEqual(["Office opens at 10am."]);

    // Named path supersession: replacing a named file at the same path hits zero unique index collision.
    const namedOld = await createMemory(
      server.deps.db,
      t1,
      {
        workspaceId,
        agentId,
        scope: "agent",
        path: "clients/acme-policy.md",
        text: "Billing currency is USD.",
        kind: "fact",
        source: "memory_tool",
        validFrom: t1,
        origin: { at: t1.toISOString(), by: null, channel: null, name: null },
      },
      { author: { type: "person", id: ana.userId } },
    );
    const namedConflict = await review({
      path: "clients/acme-policy.md",
      text: "Billing currency is EUR.",
      reason: "contradiction",
      conflictingMemoryId: namedOld.id,
      baseSha256: contentSha256(namedOld.text),
      reasons: [{ flag: "contradiction", source: "contradiction" }],
      origin: { at: t2.toISOString(), by: null, channel: null, name: null },
    });
    const namedDone = await approveReview(depsAtT3, ana, namedConflict.id, "supersede");
    expect(namedDone.status).toBe("approved");
    const [namedOldAfter] = await server.deps.db
      .select()
      .from(schema.memories)
      .where(eq(schema.memories.id, namedOld.id));
    expect(namedOldAfter?.archived).toBe(true);
    expect(namedOldAfter?.supersededBy).toBe(namedDone.resultMemoryId);
  });

  test("contradiction resolution actions: keep_both preserves both memories; stale conflict fails atomically", async () => {
    const existing = await createMemory(
      server.deps.db,
      server.deps.now(),
      {
        workspaceId,
        agentId,
        scope: "agent",
        about: "deploy-window",
        text: "Always deploy on Tuesdays.",
        kind: "decision",
        source: "manual",
        origin: { at: server.deps.now().toISOString(), by: null, channel: null, name: null },
      },
      { author: { type: "person", id: ana.userId } },
    );
    const keepBothRev = await review({
      path: null,
      about: "deploy-window",
      text: "Never deploy on Tuesdays for billing.",
      reason: "contradiction",
      conflictingMemoryId: existing.id,
      baseSha256: contentSha256(existing.text),
      reasons: [{ flag: "contradiction", source: "contradiction" }],
      origin: { at: server.deps.now().toISOString(), by: null, channel: null, name: null },
    });
    const kept = await approveReview(server.deps, ana, keepBothRev.id, "keep_both");
    expect(kept.status).toBe("approved");
    expect(kept.note).toBe("keep_both");
    const [origStillActive] = await server.deps.db
      .select()
      .from(schema.memories)
      .where(eq(schema.memories.id, existing.id));
    const [addedActive] = await server.deps.db
      .select()
      .from(schema.memories)
      .where(eq(schema.memories.id, kept.resultMemoryId ?? ""));
    expect(origStillActive?.archived).toBe(false);
    expect(origStillActive?.supersededBy).toBeNull();
    expect(addedActive?.archived).toBe(false);

    // Stale conflict: conflicting memory changed since review was queued -> supersede fails atomically.
    const staleRev = await review({
      path: null,
      about: "deploy-window",
      text: "Always deploy on Wednesdays.",
      reason: "contradiction",
      conflictingMemoryId: existing.id,
      baseSha256: contentSha256("Outdated text"),
      reasons: [{ flag: "contradiction", source: "contradiction" }],
      origin: { at: server.deps.now().toISOString(), by: null, channel: null, name: null },
    });
    expect(await code(approveReview(server.deps, ana, staleRev.id, "supersede"))).toBe(
      "memory_review.changed",
    );
    const [failedRow] = await server.deps.db
      .select()
      .from(schema.memoryReviews)
      .where(eq(schema.memoryReviews.id, staleRev.id));
    expect(failedRow).toMatchObject({ status: "failed", note: "changed_since" });
    const [untouched] = await server.deps.db
      .select()
      .from(schema.memories)
      .where(eq(schema.memories.id, existing.id));
    expect(untouched?.archived).toBe(false);
    expect(untouched?.supersededBy).toBeNull();
  });

  test("strict D5-2 audience scoping: workspace reviews are admin-only and person reviews hide from admins", async () => {
    const wsRev = await review({
      scope: "workspace",
      path: `ws/${newId("w")}.md`,
      text: "Workspace policy v2.",
      reason: "contradiction",
      reasons: [{ flag: "contradiction", source: "contradiction" }],
      origin: { at: server.deps.now().toISOString(), by: null, channel: null, name: null },
    });
    const betoPersonal = await review({
      scope: "person",
      ownerUserId: beto.userId,
      path: `me/${newId("u")}.md`,
      text: "Beto prefers morning standups.",
    });

    // Beto (member, even though he owns the agent) cannot see or decide workspace reviews.
    expect((await reviewsFor(server.deps.db, beto)).some((r) => r.id === wsRev.id)).toBe(false);
    expect(
      (await reviewsFor(server.deps.db, beto, undefined, { includeWorkspace: true })).some(
        (r) => r.id === wsRev.id,
      ),
    ).toBe(false);
    expect(await code(approveReview(server.deps, beto, wsRev.id))).toBe("forbidden");
    // Rolling-upgrade safety: default reviewsFor omits "workspace" scope so legacy clients never fail decoding.
    expect((await reviewsFor(server.deps.db, ana)).some((r) => r.id === wsRev.id)).toBe(false);
    // Ana (workspace owner/admin) CAN see workspace reviews when opted in, and NEVER sees Beto's person review.
    expect(
      (await reviewsFor(server.deps.db, ana, undefined, { includeWorkspace: true })).some(
        (r) => r.id === wsRev.id,
      ),
    ).toBe(true);
    expect(
      (await reviewsFor(server.deps.db, ana, undefined, { includeWorkspace: true })).some(
        (r) => r.id === betoPersonal.id,
      ),
    ).toBe(false);
    expect(await code(approveReview(server.deps, ana, betoPersonal.id))).toBe("not_found");

    // Ana approves workspace review; Beto approves his own person review.
    expect((await approveReview(server.deps, ana, wsRev.id)).status).toBe("approved");
    expect((await approveReview(server.deps, beto, betoPersonal.id)).status).toBe("approved");
  });

  test("supersede with explicit replaces=A and conflict=B archives both atomically, and update conflict checks both hashes and target liveness", async () => {
    const t1 = new Date("2026-10-01T00:00:00Z");
    const t2 = new Date("2026-10-02T00:00:00Z");
    const depsT2 = { ...server.deps, now: () => t2 };
    const memA = await createMemory(
      server.deps.db,
      t1,
      {
        workspaceId,
        agentId,
        scope: "agent",
        about: "replaces-case",
        text: "Old note A to replace.",
        kind: "fact",
        source: "manual",
        validFrom: t1,
        origin: { at: t1.toISOString(), by: null, channel: null, name: null },
      },
      { author: { type: "person", id: ana.userId } },
    );
    const memB = await createMemory(
      server.deps.db,
      t1,
      {
        workspaceId,
        agentId,
        scope: "agent",
        about: "replaces-case",
        text: "Billing currency is USD.",
        kind: "fact",
        source: "manual",
        validFrom: t1,
        origin: { at: t1.toISOString(), by: null, channel: null, name: null },
      },
      { author: { type: "person", id: ana.userId } },
    );

    const revAB = await review({
      op: "create",
      path: null,
      about: "replaces-case",
      replaces: memA.id,
      conflictingMemoryId: memB.id,
      baseSha256: contentSha256(memA.text),
      conflictingBaseSha256: contentSha256(memB.text),
      text: "Billing currency is EUR.",
      reason: "contradiction",
      reasons: [{ flag: "contradiction", source: "contradiction" }],
      origin: { at: t1.toISOString(), by: null, channel: null, name: null },
    });
    const resolvedAB = await approveReview(depsT2, ana, revAB.id, "supersede");
    expect(resolvedAB.status).toBe("approved");
    const [aAfter] = await server.deps.db
      .select()
      .from(schema.memories)
      .where(eq(schema.memories.id, memA.id));
    const [bAfter] = await server.deps.db
      .select()
      .from(schema.memories)
      .where(eq(schema.memories.id, memB.id));
    expect(aAfter?.archived).toBe(true);
    expect(aAfter?.supersededBy).toBe(resolvedAB.resultMemoryId);
    expect(bAfter?.archived).toBe(true);
    expect(bAfter?.supersededBy).toBe(resolvedAB.resultMemoryId);

    // Update review with conflict: if conflicting memory changed since queued (conflicting_base_sha256 mismatch),
    // fail atomically without modifying EITHER memory.
    const targetMem = await createMemory(
      server.deps.db,
      t1,
      {
        workspaceId,
        agentId,
        scope: "agent",
        about: "upd-conflict",
        text: "Office opens at 8am.",
        kind: "fact",
        source: "manual",
        validFrom: t1,
        origin: { at: t1.toISOString(), by: null, channel: null, name: null },
      },
      { author: { type: "person", id: ana.userId } },
    );
    const conflictMem = await createMemory(
      server.deps.db,
      t1,
      {
        workspaceId,
        agentId,
        scope: "agent",
        about: "upd-conflict",
        text: "Office opens at 9am.",
        kind: "fact",
        source: "manual",
        validFrom: t1,
        origin: { at: t1.toISOString(), by: null, channel: null, name: null },
      },
      { author: { type: "person", id: ana.userId } },
    );
    const staleConflictUpd = await review({
      op: "update",
      memoryId: targetMem.id,
      conflictingMemoryId: conflictMem.id,
      path: null,
      text: "Office opens at 10am.",
      baseSha256: contentSha256(targetMem.text),
      conflictingBaseSha256: contentSha256(conflictMem.text),
      reason: "contradiction",
      reasons: [{ flag: "contradiction", source: "contradiction" }],
      origin: { at: t1.toISOString(), by: null, channel: null, name: null },
    });
    // Mutate conflictMem text before approval.
    await changeMemory(
      server.deps.db,
      t2,
      conflictMem.id,
      { text: "Office opens at 9:30am." },
      { op: "update", author: { type: "person", id: ana.userId } },
    );
    expect(await code(approveReview(depsT2, ana, staleConflictUpd.id, "supersede"))).toBe(
      "memory_review.changed",
    );
    const [tUnchanged] = await server.deps.db
      .select()
      .from(schema.memories)
      .where(eq(schema.memories.id, targetMem.id));
    const [cUnchanged] = await server.deps.db
      .select()
      .from(schema.memories)
      .where(eq(schema.memories.id, conflictMem.id));
    expect(tUnchanged?.text).toBe("Office opens at 8am.");
    expect(cUnchanged?.archived).toBe(false);

    // Update review with conflict: if target became archived/expired, refuse to archive conflictMem!
    const archivedTargetRev = await review({
      op: "update",
      memoryId: targetMem.id,
      conflictingMemoryId: conflictMem.id,
      path: null,
      text: "Office opens at 11am.",
      baseSha256: contentSha256(targetMem.text),
      conflictingBaseSha256: contentSha256(cUnchanged?.text ?? ""),
      reason: "contradiction",
      reasons: [{ flag: "contradiction", source: "contradiction" }],
      origin: { at: t1.toISOString(), by: null, channel: null, name: null },
    });
    await changeMemory(
      server.deps.db,
      t2,
      targetMem.id,
      { archived: true },
      { op: "archive", author: { type: "person", id: ana.userId } },
    );
    expect(await code(approveReview(depsT2, ana, archivedTargetRev.id, "supersede"))).toBe(
      "memory_review.changed",
    );
    const [cStillActive] = await server.deps.db
      .select()
      .from(schema.memories)
      .where(eq(schema.memories.id, conflictMem.id));
    expect(cStillActive?.archived).toBe(false);
    expect(cStillActive?.supersededBy).toBeNull();
  });

  test("findConflictingMemory paginates past 250 rows and concurrent conflicting creates queue a contradiction review", async () => {
    const bulkAgentId = newId("agt");
    await swapPrincipal(server.deps.db, {
      id: bulkAgentId,
      workspaceId,
      name: "Bulk",
      handle: `bulk-${bulkAgentId.slice(-6)}`,
      model: "claude-haiku-5-5",
      ownerUserId: ana.userId,
      appearance: { color: "blue", eyes: "dot", adornment: "none" },
    });
    const baseMs = Date.parse("2026-09-01T00:00:00Z");
    const origin = { at: new Date(baseMs).toISOString(), by: null, channel: null, name: null };
    // Oldest row (index 0) is the conflicting fact, buried behind 260 newer active items!
    const oldestConflictId = newId("mem");
    await server.deps.db.insert(schema.memories).values([
      {
        id: oldestConflictId,
        workspaceId,
        agentId: bulkAgentId,
        scope: "agent",
        about: "pagination",
        text: "Support desk opens at 7am.",
        kind: "fact",
        origin,
        createdAt: new Date(baseMs),
        updatedAt: new Date(baseMs),
      },
      ...Array.from({ length: 260 }, (_, i) => ({
        id: newId("mem"),
        workspaceId,
        agentId: bulkAgentId,
        scope: "agent" as const,
        about: `filler-${i}`,
        text: `Unrelated filler note #${i}.`,
        kind: "fact" as const,
        origin,
        createdAt: new Date(baseMs + (i + 1) * 1000),
        updatedAt: new Date(baseMs + (i + 1) * 1000),
      })),
    ]);
    const found = await findConflictingMemory(
      server.deps.db,
      {
        workspaceId,
        scope: "agent",
        agentId: bulkAgentId,
        ownerUserId: null,
        channelId: null,
        about: "pagination",
        text: "Support desk opens at 9am.",
        kind: "fact",
      },
      new Date(baseMs + 300_000),
    );
    expect(found?.memory.id).toBe(oldestConflictId);

    // Concurrent conflicting `remember` calls under the store lock: at most ONE active memory commits,
    // and the losing concurrent call routes to a contradiction review instead of writing a second active conflict.
    const [chan] = await server.deps.db
      .insert(schema.channels)
      .values({ id: newId("ch"), workspaceId, name: `race-${bulkAgentId.slice(-5)}`, visibility: "public" })
      .returning();
    const [agentRow] = await server.deps.db
      .select()
      .from(schema.agents)
      .where(eq(schema.agents.id, bulkAgentId));
    if (!chan || !agentRow) throw new Error("missing race fixtures");
    const makeCtx = (): ToolContext => ({
      deps: server.deps,
      workspaceId,
      agent: agentRow,
      channel: chan,
      runId: newId("run"),
      threadId: null,
      trigger: { id: newId("msg"), authorId: ana.userId, authorName: "Ana" },
      personId: ana.userId,
      signal: new AbortController().signal,
      risk: new RiskTracker(),
      requestApproval: async () => ({ id: "", decision: "rejected", reason: null, byName: null }),
      settleApproval: async () => {},
      recordDecision: async () => {},
      standingRule: async () => null,
      review: async () => null,
      ask: async () => null,
      recordAction: async () => {},
      postCard: async () => {
        throw new Error("no card");
      },
      toolTerminal: () => {},
    });
    const [r1, r2] = await Promise.all([
      runTool(makeCtx(), BUILTIN_TOOLS, "remember", {
        text: "Warehouse closes at 6pm.",
        kind: "fact",
        about: "warehouse",
      }),
      runTool(makeCtx(), BUILTIN_TOOLS, "remember", {
        text: "Warehouse closes at 8pm.",
        kind: "fact",
        about: "warehouse",
      }),
    ]);
    const outputs = [r1.content, r2.content];
    expect(outputs.filter((o) => o.startsWith("Saved memory"))).toHaveLength(1);
    expect(outputs.filter((o) => o.includes("contradicts"))).toHaveLength(1);
    const activeWarehouse = (
      await server.deps.db.select().from(schema.memories).where(eq(schema.memories.agentId, bulkAgentId))
    ).filter((m) => m.about === "warehouse" && !m.archived);
    expect(activeWarehouse).toHaveLength(1);
  });

  test("rejects keep_both on same-path conflicts, verifies replaces baseSha256, resolves future-scheduled supersedes, and rejects expired conflicts", async () => {
    const t1 = new Date("2026-10-01T00:00:00Z");
    const t2 = new Date("2026-10-02T00:00:00Z");
    const tFuture = new Date("2026-12-01T00:00:00Z");
    const depsT2 = { ...server.deps, now: () => t2 };

    // 1. Same-path conflict refuses `keep_both` cleanly (leaving review pending so `supersede` still works).
    const sharedPath = `policies/same-${newId("p")}.md`;
    const existingFile = await createMemory(
      server.deps.db,
      t1,
      {
        workspaceId,
        agentId,
        scope: "agent",
        path: sharedPath,
        text: "Billing currency is USD.",
        validFrom: t1,
        origin: { at: t1.toISOString(), by: null, channel: null, name: null },
      },
      { author: { type: "person", id: ana.userId } },
    );
    const samePathRev = await review({
      op: "create",
      path: sharedPath,
      text: "Billing currency is EUR.",
      conflictingMemoryId: existingFile.id,
      baseSha256: contentSha256(existingFile.text),
      conflictingBaseSha256: contentSha256(existingFile.text),
      reason: "contradiction",
      reasons: [{ flag: "contradiction", source: "contradiction" }],
      origin: { at: t1.toISOString(), by: null, channel: null, name: null },
    });
    expect(await code(approveReview(depsT2, ana, samePathRev.id, "keep_both"))).toBe(
      "memory_review.same_path",
    );
    // Review stayed pending and succeeds on `supersede`.
    expect((await approveReview(depsT2, ana, samePathRev.id, "supersede")).status).toBe("approved");

    // 2. Normal `create` replacement review checks `baseSha256` on the locked `replaces` target.
    const orig = await createMemory(
      server.deps.db,
      t1,
      {
        workspaceId,
        agentId,
        scope: "agent",
        text: "Old note before edit.",
        validFrom: t1,
        origin: { at: t1.toISOString(), by: null, channel: null, name: null },
      },
      { author: { type: "person", id: ana.userId } },
    );
    const staleReplaceRev = await review({
      op: "create",
      path: null,
      replaces: orig.id,
      baseSha256: contentSha256(orig.text),
      text: "New replacement note.",
      reason: "untrusted_source",
      reasons: [{ flag: "A", source: "web_fetch example.com" }],
      origin: { at: t1.toISOString(), by: null, channel: null, name: null },
    });
    await changeMemory(
      server.deps.db,
      t2,
      orig.id,
      { text: "Old note edited meanwhile." },
      { op: "update", author: { type: "person", id: ana.userId } },
    );
    expect(await code(approveReview(depsT2, ana, staleReplaceRev.id))).toBe("memory_review.changed");

    // 3. Unchanged future-scheduled (`validFrom > at`) conflicting memory CAN be superseded cleanly
    //    before activation, closing its window to an empty canceled interval `[validFrom, validFrom)`.
    const futureMem = await createMemory(
      server.deps.db,
      t1,
      {
        workspaceId,
        agentId,
        scope: "agent",
        about: "future-currency",
        text: "Future billing currency is GBP.",
        validFrom: tFuture,
        origin: { at: t1.toISOString(), by: null, channel: null, name: null },
      },
      { author: { type: "person", id: ana.userId } },
    );
    const futureConflictRev = await review({
      op: "create",
      path: null,
      about: "future-currency",
      text: "Billing currency is JPY.",
      conflictingMemoryId: futureMem.id,
      conflictingBaseSha256: contentSha256(futureMem.text),
      reason: "contradiction",
      reasons: [{ flag: "contradiction", source: "contradiction" }],
      origin: { at: t1.toISOString(), by: null, channel: null, name: null },
    });
    const approvedFuture = await approveReview(depsT2, ana, futureConflictRev.id, "supersede");
    expect(approvedFuture.status).toBe("approved");
    expect(approvedFuture.resultMemoryId).toBeTruthy();
    const [canceledFuture] = await server.deps.db
      .select()
      .from(schema.memories)
      .where(eq(schema.memories.id, futureMem.id));
    expect(canceledFuture?.archived).toBe(true);
    expect(canceledFuture?.validFrom?.toISOString()).toBe(tFuture.toISOString());
    expect(canceledFuture?.validUntil?.toISOString()).toBe(tFuture.toISOString());
    expect(canceledFuture?.supersededBy).toBe(approvedFuture.resultMemoryId);
    // Canceled future memory is excluded at every historical `asOf` (before, at, and after tFuture).
    const futureWhere = eq(schema.memories.id, futureMem.id);
    expect(await memoriesAt(server.deps.db, futureWhere, { asOf: t2 })).toEqual([]);
    expect(await memoriesAt(server.deps.db, futureWhere, { asOf: tFuture })).toEqual([]);
    expect(
      await memoriesAt(server.deps.db, futureWhere, { asOf: new Date(tFuture.getTime() + 60_000) }),
    ).toEqual([]);
    // Unarchiving a canceled-before-start (non-superseded) future memory restores it cleanly too.
    const canceledUnSuperseded = await createMemory(
      server.deps.db,
      t1,
      {
        workspaceId,
        agentId,
        scope: "agent",
        about: "future-restore",
        text: "Scheduled release date is June 1.",
        validFrom: tFuture,
        origin: { at: t1.toISOString(), by: null, channel: null, name: null },
      },
      { author: { type: "person", id: ana.userId } },
    );
    const archivedFuture = await changeMemory(
      server.deps.db,
      t2,
      canceledUnSuperseded.id,
      { archived: true },
      { op: "archive", author: { type: "person", id: ana.userId } },
    );
    expect(archivedFuture.archived).toBe(true);
    expect(archivedFuture.validUntil?.toISOString()).toBe(tFuture.toISOString());
    const unarchivedFuture = await changeMemory(
      server.deps.db,
      t2,
      canceledUnSuperseded.id,
      { archived: false },
      { op: "unarchive", author: { type: "person", id: ana.userId } },
    );
    expect(unarchivedFuture.archived).toBe(false);
    expect(unarchivedFuture.validFrom?.toISOString()).toBe(tFuture.toISOString());
    expect(unarchivedFuture.validUntil).toBeNull();

    // 4. An already-expired (`validUntil <= at`) conflicting memory still fails liveness on `supersede`,
    //    and a future-scheduled memory whose text was edited before approval still fails `expectedSha256`.
    const expiredMem = await createMemory(
      server.deps.db,
      t1,
      {
        workspaceId,
        agentId,
        scope: "agent",
        about: "expired-currency",
        text: "Temporary currency is CAD.",
        validFrom: t1,
        validUntil: t2,
        origin: { at: t1.toISOString(), by: null, channel: null, name: null },
      },
      { author: { type: "person", id: ana.userId } },
    );
    const expiredConflictRev = await review({
      op: "create",
      path: null,
      about: "expired-currency",
      text: "Temporary currency is AUD.",
      conflictingMemoryId: expiredMem.id,
      conflictingBaseSha256: contentSha256(expiredMem.text),
      reason: "contradiction",
      reasons: [{ flag: "contradiction", source: "contradiction" }],
      origin: { at: t1.toISOString(), by: null, channel: null, name: null },
    });
    expect(await code(approveReview(depsT2, ana, expiredConflictRev.id, "supersede"))).toBe(
      "memory_review.changed",
    );

    // 5. `op: "update"` supersede against an unchanged future-scheduled conflict succeeds cleanly too,
    //    while editing a future-scheduled memory before approval still triggers `memory_review.changed`.
    const targetForUpdate = await createMemory(
      server.deps.db,
      t1,
      {
        workspaceId,
        agentId,
        scope: "agent",
        about: "future-update-target",
        text: "Warehouse closes at 17:00.",
        validFrom: t1,
        origin: { at: t1.toISOString(), by: null, channel: null, name: null },
      },
      { author: { type: "person", id: ana.userId } },
    );
    const futureForUpdate = await createMemory(
      server.deps.db,
      t1,
      {
        workspaceId,
        agentId,
        scope: "agent",
        about: "future-update-target",
        text: "Warehouse closes at 18:00.",
        validFrom: tFuture,
        origin: { at: t1.toISOString(), by: null, channel: null, name: null },
      },
      { author: { type: "person", id: ana.userId } },
    );
    const updateSupersedeRev = await review({
      op: "update",
      memoryId: targetForUpdate.id,
      path: null,
      about: "future-update-target",
      text: "Warehouse closes at 19:00.",
      baseSha256: contentSha256(targetForUpdate.text),
      conflictingMemoryId: futureForUpdate.id,
      conflictingBaseSha256: contentSha256(futureForUpdate.text),
      reason: "contradiction",
      reasons: [{ flag: "contradiction", source: "contradiction" }],
      origin: { at: t1.toISOString(), by: null, channel: null, name: null },
    });
    const approvedUpdateFuture = await approveReview(depsT2, ana, updateSupersedeRev.id, "supersede");
    expect(approvedUpdateFuture.status).toBe("approved");
    const [canceledUpdateFuture] = await server.deps.db
      .select()
      .from(schema.memories)
      .where(eq(schema.memories.id, futureForUpdate.id));
    expect(canceledUpdateFuture?.archived).toBe(true);
    expect(canceledUpdateFuture?.validUntil?.toISOString()).toBe(tFuture.toISOString());
    expect(canceledUpdateFuture?.supersededBy).toBe(targetForUpdate.id);
    const [updatedTarget] = await server.deps.db
      .select()
      .from(schema.memories)
      .where(eq(schema.memories.id, targetForUpdate.id));
    expect(updatedTarget?.text).toBe("Warehouse closes at 19:00.");

    const futureEdited = await createMemory(
      server.deps.db,
      t1,
      {
        workspaceId,
        agentId,
        scope: "agent",
        about: "future-edited-check",
        text: "Tax rate is 10%.",
        validFrom: tFuture,
        origin: { at: t1.toISOString(), by: null, channel: null, name: null },
      },
      { author: { type: "person", id: ana.userId } },
    );
    const editedFutureRev = await review({
      op: "create",
      path: null,
      about: "future-edited-check",
      text: "Tax rate is 12%.",
      conflictingMemoryId: futureEdited.id,
      conflictingBaseSha256: contentSha256(futureEdited.text),
      reason: "contradiction",
      reasons: [{ flag: "contradiction", source: "contradiction" }],
      origin: { at: t1.toISOString(), by: null, channel: null, name: null },
    });
    await changeMemory(
      server.deps.db,
      t2,
      futureEdited.id,
      { text: "Tax rate is 11%." },
      { op: "update", author: { type: "person", id: ana.userId } },
    );
    expect(await code(approveReview(depsT2, ana, editedFutureRev.id, "supersede"))).toBe(
      "memory_review.changed",
    );
  });

  test("lockStore serializes review apply before row locks without deadlocking concurrent store writes", async () => {
    const t1 = new Date("2026-10-10T00:00:00Z");
    const t2 = new Date("2026-10-11T00:00:00Z");
    const depsT2 = { ...server.deps, now: () => t2 };

    const oldFact = await createMemory(
      server.deps.db,
      t1,
      {
        workspaceId,
        agentId,
        scope: "agent",
        about: "lock-order-test",
        text: "SLAs require response in 4 hours.",
        validFrom: t1,
        origin: { at: t1.toISOString(), by: null, channel: null, name: null },
      },
      { author: { type: "person", id: ana.userId } },
    );
    const rev = await review({
      op: "create",
      path: null,
      about: "lock-order-test",
      text: "SLAs require response in 2 hours.",
      conflictingMemoryId: oldFact.id,
      conflictingBaseSha256: contentSha256(oldFact.text),
      reason: "contradiction",
      reasons: [{ flag: "contradiction", source: "contradiction" }],
      origin: { at: t1.toISOString(), by: null, channel: null, name: null },
    });

    // Verify lockStore executes cleanly in a transaction and concurrent approveReview + createMemory complete cleanly.
    await server.deps.db.transaction(async (tx) => {
      await lockStore(tx, { scope: "agent", workspaceId, agentId });
    });
    const [approved, created] = await Promise.all([
      approveReview(depsT2, ana, rev.id, "supersede"),
      createMemory(
        server.deps.db,
        t2,
        {
          workspaceId,
          agentId,
          scope: "agent",
          about: "lock-order-sibling",
          text: "Escalations go to #ops.",
          validFrom: t2,
          origin: { at: t2.toISOString(), by: null, channel: null, name: null },
        },
        { author: { type: "person", id: ana.userId } },
      ),
    ]);
    expect(approved.status).toBe("approved");
    expect(created.archived).toBe(false);
    const [oldAfter] = await server.deps.db
      .select()
      .from(schema.memories)
      .where(eq(schema.memories.id, oldFact.id));
    expect(oldAfter?.archived).toBe(true);
    expect(oldAfter?.supersededBy).toBe(approved.resultMemoryId);
  });

  test("edit_memory pre-check respects current.validUntil so non-overlapping future memories never trigger false reviews", async () => {
    const t1 = new Date("2026-10-01T00:00:00Z");
    const tEdit = new Date("2026-10-15T00:00:00Z");
    const tCutoff = new Date("2026-11-01T00:00:00Z");

    const [chan] = await server.deps.db
      .insert(schema.channels)
      .values({
        id: newId("ch"),
        workspaceId,
        name: `edit-win-${newId("c").slice(-5)}`,
        visibility: "public",
      })
      .returning();
    const [agentRow] = await server.deps.db.select().from(schema.agents).where(eq(schema.agents.id, agentId));
    if (!chan || !agentRow) throw new Error("missing edit_memory fixtures");

    // Current memory valid [t1, tCutoff); future memory starts at tCutoff (non-overlapping!).
    const currentMem = await createMemory(
      server.deps.db,
      t1,
      {
        workspaceId,
        agentId,
        scope: "agent",
        about: "non-overlap-settlement",
        text: "Settlement desk opens at 6am.",
        kind: "fact",
        source: "conversation",
        validFrom: t1,
        validUntil: tCutoff,
        origin: { at: t1.toISOString(), by: null, channel: null, name: null },
      },
      { author: { type: "person", id: ana.userId } },
    );
    await createMemory(
      server.deps.db,
      t1,
      {
        workspaceId,
        agentId,
        scope: "agent",
        about: "non-overlap-settlement",
        text: "Settlement desk opens at 9am.",
        kind: "fact",
        source: "conversation",
        validFrom: tCutoff,
        validUntil: null,
        origin: { at: t1.toISOString(), by: null, channel: null, name: null },
      },
      { author: { type: "person", id: ana.userId } },
    );

    const ctx: ToolContext = {
      deps: { ...server.deps, now: () => tEdit },
      workspaceId,
      agent: agentRow,
      channel: chan,
      runId: newId("run"),
      threadId: null,
      trigger: { id: newId("msg"), authorId: ana.userId, authorName: "Ana" },
      personId: ana.userId,
      signal: new AbortController().signal,
      risk: new RiskTracker(),
      requestApproval: async () => ({ id: "", decision: "rejected", reason: null, byName: null }),
      settleApproval: async () => {},
      recordDecision: async () => {},
      standingRule: async () => null,
      review: async () => null,
      ask: async () => null,
      recordAction: async () => {},
      postCard: async () => {
        throw new Error("no card");
      },
      toolTerminal: () => {},
    };

    const res = await runTool(ctx, BUILTIN_TOOLS, "edit_memory", {
      id: currentMem.id,
      text: "Settlement desk opens at 7am.",
    });
    expect(res.isError).toBe(false);
    expect(res.content).toBe(`Updated memory ${currentMem.id}.`);
    const [updated] = await server.deps.db
      .select()
      .from(schema.memories)
      .where(eq(schema.memories.id, currentMem.id));
    expect(updated?.text).toBe("Settlement desk opens at 7am.");
  });
});
