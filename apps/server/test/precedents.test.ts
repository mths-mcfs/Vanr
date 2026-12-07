// Sector and process precedents (agent-memory.ts, routes/memories.ts): two processes of one sector each keep their
// own file at the same path, the search answers by valid time with the process's precedents before the sector's
// and never another store's, the writer commits only with its caller's transaction, and only a sector's lead, an
// admin or an agent granted write on the sector writes, while its members read and everyone else sees nothing.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Memory, MemoryVersion, PrecedentWrite } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { contentSha256, MEMORY_ITEM_MAX_BYTES } from "@vanr/engine/memory";
import { and, eq, inArray } from "drizzle-orm";
import {
  createMemory,
  findPrecedents,
  memoriesAt,
  memoryTxWriter,
  PRECEDENT_LIMIT_MAX,
  precedentPort,
  precedentQueryTokens,
  precedentStore,
  storeWhere,
} from "../src/agent-memory";
import { HttpError } from "../src/http";
import type { RunningServer } from "../src/server";
import { body, SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { memberOf, type Person, seedWorkspace } from "./seed";

let clock = new Date("2026-12-01T12:00:00Z");
let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer({ now: () => clock });
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

const tick = (ms = 1000) => {
  clock = new Date(clock.getTime() + ms);
  return clock;
};
const writer = () => memoryTxWriter({ now: () => clock });

let n = 0;
const email = (who: string) => `${who}${++n}@precedents.test`;

/**
 * Ana owns the workspace; Leo leads Sales, Mia is a plain member of it, Olga is in the workspace but not in Sales.
 * Sales has the processes Quote and Renewal; Support has Triage. Bot is granted write on Sales, Lurker only use.
 */
async function team() {
  const { db } = server.deps;
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId } = await seedWorkspace(server, ana, "Precedents");
  const leo = await memberOf(server, workspaceId, "Leo", email("leo"));
  const mia = await memberOf(server, workspaceId, "Mia", email("mia"));
  const olga = await memberOf(server, workspaceId, "Olga", email("olga"));
  const sector = async (name: string, archived = false) => {
    const id = newId("sec");
    await db.insert(schema.sectors).values({
      id,
      workspaceId,
      name,
      slug: `${name.toLowerCase()}-${id.slice(-6)}`,
      archivedAt: archived ? clock : null,
    });
    return id;
  };
  const process = async (sectorId: string, name: string, status: "active" | "archived" = "active") => {
    const id = newId("prc");
    await db.insert(schema.processes).values({ id, workspaceId, sectorId, name, status });
    return id;
  };
  const sales = await sector("Sales");
  const support = await sector("Support");
  const closed = await sector("Closed", true);
  const quote = await process(sales, "Quote");
  const renewal = await process(sales, "Renewal");
  const retired = await process(sales, "Retired", "archived");
  const triage = await process(support, "Triage");
  await db.insert(schema.sectorMembers).values([
    { workspaceId, sectorId: sales, userId: leo.user.id, role: "lead" },
    { workspaceId, sectorId: sales, userId: mia.user.id, role: "member" },
    { workspaceId, sectorId: closed, userId: leo.user.id, role: "lead" },
  ]);
  const agent = async (handle: string, archived = false) => {
    const id = newId("agt");
    await db.insert(schema.agents).values({
      id,
      workspaceId,
      name: handle,
      handle,
      model: "claude-haiku-5-5",
      ownerUserId: ana.user.id,
      appearance: { color: "blue", eyes: "dot", adornment: "none" },
      archivedAt: archived ? clock : null,
    });
    return id;
  };
  const bot = await agent("bot");
  const lurker = await agent("lurker");
  const ghost = await agent("ghost", true);
  const grant = (agentId: string, mode: "read" | "use" | "write", revoked = false) =>
    db.insert(schema.sectorGrants).values({
      id: newId("sgr"),
      workspaceId,
      sectorId: sales,
      resourceKind: "agent",
      resourceId: agentId,
      mode,
      revokedAt: revoked ? clock : null,
    });
  await grant(bot, "write");
  await grant(lurker, "use");
  await grant(ghost, "write");
  return {
    workspaceId,
    ana,
    leo,
    mia,
    olga,
    sales,
    support,
    closed,
    quote,
    renewal,
    retired,
    triage,
    bot,
    lurker,
    ghost,
    grant,
  };
}
type Team = Awaited<ReturnType<typeof team>>;

const call = async (who: Person, workspaceId: string, method: string, path: string, data?: unknown) => {
  const res = await who.browser.json(`/api/v1/workspaces/${workspaceId}${path}`, method, data);
  return { status: res.status, json: await body(res) };
};

/** Writes a precedent in its own committed transaction (Leo by default). */
async function write(t: Team, input: Partial<PrecedentWrite> & { text: string }) {
  const w = writer();
  const out = await server.deps.db.transaction((tx) =>
    w.writePrecedent(tx, {
      actor: { type: "person", id: t.leo.user.id },
      workspaceId: t.workspaceId,
      sectorId: t.sales,
      processId: null,
      path: null,
      kind: "decision",
      ...input,
    }),
  );
  await out.afterCommit();
  return out.value.memoryId;
}

/** The HttpError a write fails with. */
async function failure(p: Promise<unknown>): Promise<HttpError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof HttpError) return err;
    throw err;
  }
  throw new Error("expected the write to fail");
}

const rowOf = async (id: string) => {
  const [row] = await server.deps.db.select().from(schema.memories).where(eq(schema.memories.id, id));
  if (!row) throw new Error(`no memory ${id}`);
  return row;
};
const versionsOf = (id: string) =>
  server.deps.db
    .select()
    .from(schema.memoryVersions)
    .where(eq(schema.memoryVersions.memoryId, id))
    .orderBy(schema.memoryVersions.seq);

describe("stores", () => {
  test("two processes of one sector share an active path; the same path twice in one store is a 409", async () => {
    const t = await team();
    const inQuote = await write(t, { processId: t.quote, path: "pricing/discount.md", text: "10% max" });
    const inRenewal = await write(t, { processId: t.renewal, path: "pricing/discount.md", text: "5% max" });
    const inSector = await write(t, { path: "pricing/discount.md", text: "Never above 15%" });
    expect(new Set([inQuote, inRenewal, inSector]).size).toBe(3);
    expect((await rowOf(inQuote)).scope).toBe("process");
    expect((await rowOf(inSector)).scope).toBe("sector");

    // The writer: a clean 409, never a 500.
    const again = await failure(write(t, { processId: t.quote, path: "pricing/discount.md", text: "20%" }));
    expect(again.status).toBe(409);
    expect(again.code).toBe("memory.exists");
    const sectorAgain = await failure(write(t, { path: "pricing/discount.md", text: "20%" }));
    expect(sectorAgain.status).toBe(409);

    // The route answers the same.
    const res = await call(t.leo, t.workspaceId, "POST", `/memories/sectors/${t.sales}`, {
      processId: t.renewal,
      path: "pricing/discount.md",
      text: "7%",
    });
    expect(res.status).toBe(409);
    expect(res.json.error.code).toBe("memory.exists");

    // A process of another sector keeps its own store too.
    const w = writer();
    const triage = await server.deps.db.transaction((tx) =>
      w.writePrecedent(tx, {
        actor: { type: "person", id: t.ana.user.id },
        workspaceId: t.workspaceId,
        sectorId: t.support,
        processId: t.triage,
        path: "pricing/discount.md",
        kind: "fact",
        text: "Support gives no discount",
      }),
    );
    expect(triage.value.memoryId).toStartWith("mem_");
  });

  test("the owner must be the workspace's, the process the sector's, and neither archived", async () => {
    const t = await team();
    const other = await team();
    const otherSector = await failure(write(t, { sectorId: other.sales, text: "x" }));
    expect(otherSector.status).toBe(404);
    const processOfAnotherSector = await failure(write(t, { processId: t.triage, text: "x" }));
    expect(processOfAnotherSector.status).toBe(404);
    const archivedSector = await failure(write(t, { sectorId: t.closed, text: "x" }));
    expect(archivedSector.status).toBe(409);
    expect(archivedSector.code).toBe("sector.archived");
    const archivedProcess = await failure(write(t, { processId: t.retired, text: "x" }));
    expect(archivedProcess.status).toBe(409);
    expect(archivedProcess.code).toBe("process.archived");
    const rows = await server.deps.db
      .select()
      .from(schema.memories)
      .where(eq(schema.memories.workspaceId, t.workspaceId));
    expect(rows).toHaveLength(0);
  });

  test("the path, the text and the size are checked before anything is written", async () => {
    const t = await team();
    for (const path of [
      "../escape.md",
      "a/../b.md",
      "a\u0000b.md",
      "a\\b.md",
      "%2e%2e/x.md",
      "/abs.md",
      "remembered/x.md",
    ]) {
      const err = await failure(write(t, { path, text: "x" }));
      expect(err.status).toBe(400);
    }
    const deep = await failure(write(t, { path: `${"d/".repeat(9)}x.md`, text: "x" }));
    expect(deep.status).toBe(400);
    const long = await failure(write(t, { path: `${"a".repeat(301)}.md`, text: "x" }));
    expect(long.status).toBe(400);
    expect((await failure(write(t, { text: "   " }))).status).toBe(400);
    expect((await failure(write(t, { text: "é".repeat(MEMORY_ITEM_MAX_BYTES / 2 + 1) }))).status).toBe(413);
    expect((await failure(write(t, { text: "x", kind: "rumor" as never }))).status).toBe(400);
    const rows = await server.deps.db
      .select()
      .from(schema.memories)
      .where(eq(schema.memories.workspaceId, t.workspaceId));
    expect(rows).toHaveLength(0);
  });
});

describe("search", () => {
  test("the process's precedents come first, then the sector's; nothing of another process, sector, workspace or store", async () => {
    const t = await team();
    const other = await team();
    const sectorWide = await write(t, { text: "Discounts need the lead's approval" });
    tick();
    const quoteOnly = await write(t, { processId: t.quote, text: "Quote discounts stop at 10%" });
    tick();
    await write(t, { processId: t.renewal, text: "Renewal discounts stop at 5%" });
    const w = writer();
    await server.deps.db.transaction((tx) =>
      w.writePrecedent(tx, {
        actor: { type: "person", id: t.ana.user.id },
        workspaceId: t.workspaceId,
        sectorId: t.support,
        processId: t.triage,
        path: null,
        kind: "decision",
        text: "Support discounts are never given",
      }),
    );
    await server.deps.db.transaction((tx) =>
      w.writePrecedent(tx, {
        actor: { type: "person", id: other.leo.user.id },
        workspaceId: other.workspaceId,
        sectorId: other.sales,
        processId: null,
        path: null,
        kind: "decision",
        text: "Other workspace discounts",
      }),
    );
    // The virtual stores hold the same words and never answer.
    const origin = { by: null, name: null, channel: null, at: clock.toISOString() };
    await createMemory(
      server.deps.db,
      clock,
      { workspaceId: t.workspaceId, agentId: null, scope: "workspace", text: "Workspace discounts", origin },
      { author: { type: "system" } },
    );
    await createMemory(
      server.deps.db,
      clock,
      { workspaceId: t.workspaceId, agentId: t.bot, scope: "agent", text: "Agent discounts", origin },
      { author: { type: "system" } },
    );
    tick();
    const port = precedentPort(server.deps.db);
    const forQuote = await port.find({
      workspaceId: t.workspaceId,
      sectorId: t.sales,
      processId: t.quote,
      query: "discounts",
      at: clock,
    });
    expect(forQuote.map((p) => p.id)).toEqual([quoteOnly, sectorWide]);
    expect(forQuote[0]).toMatchObject({ processId: t.quote, sectorId: t.sales, kind: "decision" });
    expect(forQuote[1]?.processId).toBeNull();

    const forSector = await port.find({
      workspaceId: t.workspaceId,
      sectorId: t.sales,
      processId: null,
      query: "discounts",
      at: clock,
    });
    expect(forSector.map((p) => p.id)).toEqual([sectorWide]);

    // A process of another sector, or the sector asked from another workspace: nothing at all.
    expect(
      await port.find({
        workspaceId: t.workspaceId,
        sectorId: t.sales,
        processId: t.triage,
        query: "",
        at: clock,
      }),
    ).toEqual([]);
    expect(
      await port.find({
        workspaceId: other.workspaceId,
        sectorId: t.sales,
        processId: null,
        query: "",
        at: clock,
      }),
    ).toEqual([]);
  });

  test("valid time: a superseded precedent answers before its successor starts, a future one not yet", async () => {
    const t = await team();
    const t0 = clock;
    const first = await write(t, { path: "refunds.md", text: "Refunds within 30 days" });
    const t1 = tick(60_000);
    const t2 = new Date(t0.getTime() + 3_600_000);
    // Written now, in force from t2: until then the first one still holds.
    const second = await write(t, {
      path: "refunds.md",
      text: "Refunds within 14 days",
      supersedes: first,
      validFrom: t2,
    });
    const scheduled = await write(t, {
      text: "Refunds need a receipt",
      validFrom: new Date(t2.getTime() + 60_000),
    });
    const find = (at: Date) =>
      findPrecedents(server.deps.db, {
        workspaceId: t.workspaceId,
        sectorId: t.sales,
        processId: null,
        query: "refunds",
        at,
      });
    expect((await find(t1)).map((p) => p.id)).toEqual([first]);
    expect((await find(new Date(t2.getTime() - 1))).map((p) => p.id)).toEqual([first]);
    expect((await find(t2)).map((p) => p.id)).toEqual([second]);
    const later = (await find(new Date(t2.getTime() + 120_000))).map((p) => p.id);
    expect(later).toContain(second);
    expect(later).toContain(scheduled);
    expect(later).not.toContain(first);
    // Before the first one started: nothing.
    expect(await find(new Date(t0.getTime() - 1))).toEqual([]);

    // memoriesAt reads the same windows over the sector's store.
    const base = storeWhere(
      precedentStore({ workspaceId: t.workspaceId, sectorId: t.sales, processId: null }),
    );
    expect((await memoriesAt(server.deps.db, base, { asOf: t1 })).map((r) => r.id)).toEqual([first]);
    expect((await memoriesAt(server.deps.db, base, { asOf: t2 })).map((r) => r.id)).toEqual([second]);
    // Recorded time: at t0 nobody knew of the successor yet.
    const known = await memoriesAt(server.deps.db, base, { asOf: t2, recordedAt: t0 });
    expect(known.map((r) => r.id)).toEqual([first]);
  });

  test("ranking is deterministic and the limit is bounded", async () => {
    const t = await team();
    const two = await write(t, { text: "Enterprise discount needs finance" });
    tick();
    const one = await write(t, { text: "Any discount is logged" });
    tick();
    await write(t, { text: "Unrelated rule" });
    const find = (query: string, limit?: number) =>
      findPrecedents(server.deps.db, {
        workspaceId: t.workspaceId,
        sectorId: t.sales,
        processId: null,
        query,
        at: clock,
        limit,
      });
    expect((await find("enterprise discount")).map((p) => p.id)).toEqual([two, one]);
    expect((await find("ENTERPRISE discount")).map((p) => p.id)).toEqual([two, one]);
    expect(await find("nothing-matches")).toEqual([]);
    expect(await find("enterprise discount", 1)).toHaveLength(1);
    expect(await find("enterprise discount", 0)).toHaveLength(1);
    expect(await find("", Number.NaN)).toHaveLength(3);
    expect(precedentQueryTokens("a bb bb Cc")).toEqual(["bb", "cc"]);
    expect(precedentQueryTokens(Array.from({ length: 40 }, (_, i) => `w${i}`).join(" "))).toHaveLength(16);
    expect(PRECEDENT_LIMIT_MAX).toBe(100);
  });
});

describe("writer in the caller's transaction", () => {
  test("a rollback leaves no item and no version; a commit records both", async () => {
    const t = await team();
    const { db } = server.deps;
    const w = writer();
    let memoryId = "";
    await expect(
      db.transaction(async (tx) => {
        const out = await w.writePrecedent(tx, {
          actor: { type: "person", id: t.leo.user.id },
          workspaceId: t.workspaceId,
          sectorId: t.sales,
          processId: t.quote,
          path: "rolled/back.md",
          kind: "decision",
          text: "Never committed",
        });
        memoryId = out.value.memoryId;
        throw new Error("caller rolls back");
      }),
    ).rejects.toThrow("caller rolls back");
    expect(memoryId).toStartWith("mem_");
    expect(await db.select().from(schema.memories).where(eq(schema.memories.id, memoryId))).toHaveLength(0);
    expect(
      await db.select().from(schema.memoryVersions).where(eq(schema.memoryVersions.memoryId, memoryId)),
    ).toHaveLength(0);

    const committed = await write(t, { processId: t.quote, path: "rolled/back.md", text: "Committed" });
    const versions = await versionsOf(committed);
    expect(versions.map((v) => [v.seq, v.op, v.authorKind, v.authorId])).toEqual([
      [1, "create", "person", t.leo.user.id],
    ]);
  });

  test("superseding rolls back with the caller, and commits both rows and their versions atomically", async () => {
    const t = await team();
    const { db } = server.deps;
    const old = await write(t, { processId: t.quote, path: "terms.md", text: "Net 30" });
    const oldVersions = await versionsOf(old);
    const at = tick(60_000);
    const w = writer();
    let created = "";
    await expect(
      db.transaction(async (tx) => {
        const out = await w.writePrecedent(tx, {
          actor: { type: "person", id: t.leo.user.id },
          workspaceId: t.workspaceId,
          sectorId: t.sales,
          processId: t.quote,
          path: "terms.md",
          kind: "decision",
          text: "Net 15",
          supersedes: old,
        });
        created = out.value.memoryId;
        throw new Error("caller rolls back");
      }),
    ).rejects.toThrow();
    const untouched = await rowOf(old);
    expect(untouched).toMatchObject({ archived: false, supersededBy: null, validUntil: null });
    expect(await versionsOf(old)).toHaveLength(oldVersions.length);
    expect(await db.select().from(schema.memories).where(eq(schema.memories.id, created))).toHaveLength(0);

    const next = await write(t, { processId: t.quote, path: "terms.md", text: "Net 15", supersedes: old });
    const superseded = await rowOf(old);
    expect(superseded.archived).toBe(true);
    expect(superseded.supersededBy).toBe(next);
    expect(superseded.validUntil?.getTime()).toBe(at.getTime());
    const successor = await rowOf(next);
    expect(successor.replaces).toBe(old);
    expect(successor.validFrom?.getTime()).toBe(at.getTime());
    const archived = await versionsOf(old);
    expect(archived.map((v) => v.op)).toEqual(["create", "archive"]);
    expect(archived[1]).toMatchObject({ archived: true, text: "Net 30" });
    expect(archived[1]?.validUntil?.getTime()).toBe(at.getTime());
    expect((await versionsOf(next)).map((v) => v.op)).toEqual(["create"]);
  });

  test("supersedes takes only a live item of the very same store", async () => {
    const t = await team();
    const inQuote = await write(t, { processId: t.quote, text: "Quote rule" });
    const inSector = await write(t, { text: "Sector rule" });
    const fromRenewal = await failure(
      write(t, { processId: t.renewal, text: "Renewal rule", supersedes: inQuote }),
    );
    expect(fromRenewal.status).toBe(404);
    const fromSector = await failure(write(t, { text: "Sector rule 2", supersedes: inQuote }));
    expect(fromSector.status).toBe(404);
    const fromProcess = await failure(
      write(t, { processId: t.quote, text: "Quote 2", supersedes: inSector }),
    );
    expect(fromProcess.status).toBe(404);
    // A memory of a virtual store is not a precedent to supersede.
    const origin = { by: null, name: null, channel: null, at: clock.toISOString() };
    const ws = await createMemory(
      server.deps.db,
      clock,
      { workspaceId: t.workspaceId, agentId: null, scope: "workspace", text: "Workspace rule", origin },
      { author: { type: "system" } },
    );
    expect((await failure(write(t, { text: "x", supersedes: ws.id }))).status).toBe(404);
    // Nothing above changed the targets.
    expect((await rowOf(inQuote)).archived).toBe(false);
    expect((await rowOf(inSector)).archived).toBe(false);

    tick();
    const next = await write(t, { processId: t.quote, text: "Quote rule v2", supersedes: inQuote });
    tick();
    const twice = await failure(write(t, { processId: t.quote, text: "Quote rule v3", supersedes: inQuote }));
    expect(twice.status).toBe(409);
    expect(twice.code).toBe("memory.changed");
    // A successor that would start before the item it supersedes.
    const early = await failure(
      write(t, {
        processId: t.quote,
        text: "Quote rule v3",
        supersedes: next,
        validFrom: new Date(clock.getTime() - 3_600_000),
      }),
    );
    expect(early.status).toBe(400);
    expect((await rowOf(next)).archived).toBe(false);
  });
});

describe("who writes", () => {
  test("people: an admin or the sector's lead; a plain member, someone outside the sector or the workspace, no", async () => {
    const t = await team();
    const stranger = await signedIn(server, "Zed", email("zed"));
    expect(await write(t, { text: "By the lead" })).toStartWith("mem_");
    expect(
      await write(t, { actor: { type: "person", id: t.ana.user.id }, text: "By the admin" }),
    ).toStartWith("mem_");
    for (const id of [t.mia.user.id, t.olga.user.id, stranger.user.id]) {
      const err = await failure(write(t, { actor: { type: "person", id }, text: "Not allowed" }));
      expect(err.status).toBe(403);
    }
  });

  test("agents: active, of the workspace, with a live write grant on the sector", async () => {
    const t = await team();
    const other = await team();
    expect(
      await write(t, { actor: { type: "agent", id: t.bot }, processId: t.quote, text: "By bot" }),
    ).toStartWith("mem_");
    const row = await rowOf(
      await write(t, { actor: { type: "agent", id: t.bot }, text: "Bot origin", kind: "lesson" }),
    );
    expect(row).toMatchObject({ verified: false, source: "precedent", kind: "lesson" });
    expect(row.origin?.by).toEqual({ type: "agent", id: t.bot });

    expect(
      (await failure(write(t, { actor: { type: "agent", id: t.lurker }, text: "use only" }))).status,
    ).toBe(403);
    const archived = await failure(write(t, { actor: { type: "agent", id: t.ghost }, text: "archived" }));
    expect(archived.status).toBe(409);
    expect(archived.code).toBe("agent.archived");
    expect(
      (await failure(write(t, { actor: { type: "agent", id: other.bot }, text: "foreign" }))).status,
    ).toBe(403);
    // The grant is on Sales, not Support.
    expect(
      (await failure(write(t, { actor: { type: "agent", id: t.bot }, sectorId: t.support, text: "x" })))
        .status,
    ).toBe(403);
    // A revoked grant writes nothing.
    await server.deps.db
      .update(schema.sectorGrants)
      .set({ revokedAt: clock })
      .where(and(eq(schema.sectorGrants.resourceId, t.bot), eq(schema.sectorGrants.sectorId, t.sales)));
    expect((await failure(write(t, { actor: { type: "agent", id: t.bot }, text: "revoked" }))).status).toBe(
      403,
    );
  });
});

describe("routes", () => {
  test("members of the sector read; everyone else gets 404; only the lead and admins write", async () => {
    const t = await team();
    const create = await call(t.leo, t.workspaceId, "POST", `/memories/sectors/${t.sales}`, {
      processId: t.quote,
      path: "/pricing/floor.md",
      text: "Floor price is 100",
    });
    expect(create.status).toBe(201);
    const made: Memory = create.json;
    expect(made).toMatchObject({
      scope: "process",
      sectorId: t.sales,
      processId: t.quote,
      path: "pricing/floor.md",
      kind: "decision",
      agentId: null,
    });
    const sectorWide = await call(t.ana, t.workspaceId, "POST", `/memories/sectors/${t.sales}`, {
      text: "Prices are reviewed monthly",
      kind: "fact",
    });
    expect(sectorWide.status).toBe(201);
    expect(sectorWide.json).toMatchObject({
      scope: "sector",
      sectorId: t.sales,
      processId: null,
      path: null,
    });

    // Olga is not in Sales: nothing exists for her.
    for (const [method, path, data] of [
      ["GET", `/memories/sectors/${t.sales}`],
      ["GET", `/memories/sectors/${t.sales}?processId=${t.quote}`],
      ["POST", `/memories/sectors/${t.sales}`, { text: "x" }],
      ["GET", `/memories/${made.id}`],
      ["GET", `/memories/${made.id}/versions`],
      ["PATCH", `/memories/${made.id}`, { archived: true }],
      ["POST", `/memories/${made.id}/revert`],
      ["POST", `/memories/${made.id}/versions/mv_x/restore`, {}],
    ] as [string, string, unknown?][]) {
      const res = await call(t.olga, t.workspaceId, method, path, data);
      expect(`${method} ${path} ${res.status}`).toBe(`${method} ${path} 404`);
    }

    // Mia reads, and may not change anything.
    const list = await call(t.mia, t.workspaceId, "GET", `/memories/sectors/${t.sales}?processId=${t.quote}`);
    expect(list.status).toBe(200);
    expect(list.json.memories.map((m: Memory) => m.id)).toEqual([made.id]);
    const sectorList = await call(t.mia, t.workspaceId, "GET", `/memories/sectors/${t.sales}`);
    expect(sectorList.json.memories.map((m: Memory) => m.id)).toEqual([sectorWide.json.id]);
    expect((await call(t.mia, t.workspaceId, "GET", `/memories/${made.id}`)).json.processId).toBe(t.quote);
    expect((await call(t.mia, t.workspaceId, "GET", `/memories/${made.id}/versions`)).status).toBe(200);
    for (const [method, path, data] of [
      ["POST", `/memories/sectors/${t.sales}`, { text: "x" }],
      ["PATCH", `/memories/${made.id}`, { archived: true }],
      ["PATCH", `/memories/${made.id}`, { text: "Floor is 50" }],
      ["POST", `/memories/${made.id}/versions/mv_x/restore`, {}],
    ] as [string, string, unknown?][]) {
      const res = await call(t.mia, t.workspaceId, method, path, data);
      expect(`${method} ${path} ${res.status}`).toBe(`${method} ${path} 403`);
    }
    // A process of another sector answers 404, even to a member of the sector.
    expect(
      (await call(t.mia, t.workspaceId, "GET", `/memories/sectors/${t.sales}?processId=${t.triage}`)).status,
    ).toBe(404);

    // Leo edits, archives and restores; each one is a version.
    const edited = await call(t.leo, t.workspaceId, "PATCH", `/memories/${made.id}`, {
      text: "Floor price is 120",
      expectedSha256: contentSha256("Floor price is 100"),
    });
    expect(edited.status).toBe(200);
    expect(
      (await call(t.leo, t.workspaceId, "PATCH", `/memories/${made.id}`, { archived: true })).status,
    ).toBe(200);
    expect(
      (await call(t.ana, t.workspaceId, "PATCH", `/memories/${made.id}`, { archived: false })).status,
    ).toBe(200);
    const versions: MemoryVersion[] = (
      await call(t.leo, t.workspaceId, "GET", `/memories/${made.id}/versions`)
    ).json.versions;
    expect(versions.map((v) => v.op)).toEqual(["create", "update", "archive", "unarchive"]);
    const first = versions[0];
    if (!first) throw new Error("no first version");
    const restored = await call(
      t.leo,
      t.workspaceId,
      "POST",
      `/memories/${made.id}/versions/${first.id}/restore`,
      {},
    );
    expect(restored.status).toBe(200);
    expect(restored.json.text).toBe("Floor price is 100");
  });

  test("an archived sector or process takes no change, from the route either", async () => {
    const t = await team();
    const inQuote = await write(t, { processId: t.quote, text: "Quote rule" });
    const inSector = await write(t, { text: "Sector rule" });
    await server.deps.db
      .update(schema.processes)
      .set({ status: "archived" })
      .where(eq(schema.processes.id, t.quote));
    const patched = await call(t.leo, t.workspaceId, "PATCH", `/memories/${inQuote}`, { archived: true });
    expect(patched.status).toBe(409);
    expect(patched.json.error.code).toBe("process.archived");
    const created = await call(t.leo, t.workspaceId, "POST", `/memories/sectors/${t.sales}`, {
      processId: t.quote,
      text: "x",
    });
    expect(created.status).toBe(409);
    await server.deps.db
      .update(schema.sectors)
      .set({ archivedAt: clock })
      .where(eq(schema.sectors.id, t.sales));
    const sectorPatch = await call(t.ana, t.workspaceId, "PATCH", `/memories/${inSector}`, { text: "y" });
    expect(sectorPatch.status).toBe(409);
    expect(sectorPatch.json.error.code).toBe("sector.archived");
    expect((await rowOf(inQuote)).archived).toBe(false);
    expect((await rowOf(inSector)).text).toBe("Sector rule");
  });

  test("precedents never show in the legacy listings, and a precedent-scope review shows to nobody", async () => {
    const t = await team();
    const id = await write(t, { path: "shared.md", text: "Sector only" });
    for (const path of ["/memories/workspace", "/memories/mine", `/agents/${t.bot}/memories`]) {
      const res = await call(t.ana, t.workspaceId, "GET", path);
      expect(res.status).toBe(200);
      expect(res.json.memories.map((m: Memory) => m.id)).not.toContain(id);
    }
    // The table can't say which sector a review is for: such a row stays hidden and undecidable, even to admins.
    const reviewId = newId("mrv");
    await server.deps.db.insert(schema.memoryReviews).values({
      id: reviewId,
      workspaceId: t.workspaceId,
      agentId: t.bot,
      scope: "sector" as never,
      op: "create",
      text: "Sneaky",
      origin: { by: null, name: null, channel: null, at: clock.toISOString() },
      tool: "memory",
    });
    for (const q of ["", "?includeWorkspace=true", `?agentId=${t.bot}`]) {
      const res = await call(t.ana, t.workspaceId, "GET", `/memory-reviews${q}`);
      expect(res.status).toBe(200);
      expect(res.json.reviews.map((r: { id: string }) => r.id)).not.toContain(reviewId);
    }
    expect((await call(t.ana, t.workspaceId, "POST", `/memory-reviews/${reviewId}/approve`, {})).status).toBe(
      404,
    );
    expect((await call(t.ana, t.workspaceId, "POST", `/memory-reviews/${reviewId}/reject`, {})).status).toBe(
      404,
    );
    const [review] = await server.deps.db
      .select({ status: schema.memoryReviews.status })
      .from(schema.memoryReviews)
      .where(inArray(schema.memoryReviews.id, [reviewId]));
    expect(review?.status).toBe("pending");
  });
});
