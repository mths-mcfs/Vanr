// Sector and process precedents (agent-memory.ts, routes/memories.ts): two processes of one sector each keep their
// own file at the same path, the search answers by valid time with the process's precedents before the sector's
// and never another store's, the writer commits only with its caller's transaction, and only a sector's lead or an
// admin writes (the workspace's agent only for one of them, who asked it), while its members read and everyone else
// sees nothing.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Memory, MemoryVersion, PrecedentWrite } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { contentSha256, MEMORY_ITEM_MAX_BYTES } from "@vanr/engine/memory";
import { and, eq, inArray, sql } from "drizzle-orm";
import postgres from "postgres";
import {
  type Author,
  changeMemory,
  createMemory,
  findPrecedents,
  foldPrecedentText,
  memoriesAt,
  memoryTxWriter,
  PRECEDENT_LIMIT_MAX,
  precedentPort,
  precedentQueryTokens,
  precedentStore,
  restoreMemory,
  storeWhere,
} from "../src/agent-memory";
import { HttpError } from "../src/http";
import type { RunningServer } from "../src/server";
import { body, SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "./postgres";
import { swapPrincipal } from "./principal";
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
 * Ana owns the workspace and Ada is an admin of it; Leo leads Sales, Mia is a plain member of it, Olga is in the
 * workspace but not in Sales. Sales has the processes Quote and Renewal; Support has Triage. Bot is granted write on
 * Sales, Lurker only use. `s` is the server (the Postgres block passes its own).
 */
async function team(s: RunningServer = server) {
  const { db } = s.deps;
  const ana = await signedIn(s, "Ana", email("ana"));
  const { workspaceId } = await seedWorkspace(s, ana, "Precedents");
  const ada = await memberOf(s, workspaceId, "Ada", email("ada"), "admin");
  const leo = await memberOf(s, workspaceId, "Leo", email("leo"));
  const mia = await memberOf(s, workspaceId, "Mia", email("mia"));
  const olga = await memberOf(s, workspaceId, "Olga", email("olga"));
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
    await swapPrincipal(db, {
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
  const ghost = await agent("ghost", true);
  return {
    server: s,
    workspaceId,
    ana,
    ada,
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
    ghost,
  };
}
type Team = Awaited<ReturnType<typeof team>>;

const call = async (who: Person, workspaceId: string, method: string, path: string, data?: unknown) => {
  const res = await who.browser.json(`/api/v1/workspaces/${workspaceId}${path}`, method, data);
  return { status: res.status, json: res.status === 204 ? null : await body(res) };
};

/** Writes a precedent in its own committed transaction (Leo by default). */
async function write(t: Team, input: Partial<PrecedentWrite> & { text: string }) {
  const w = writer();
  const out = await t.server.deps.db.transaction((tx) =>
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

const rowOf = async (id: string, s: RunningServer = server) => {
  const [row] = await s.deps.db.select().from(schema.memories).where(eq(schema.memories.id, id));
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

  test("an agent writes only for the person who asked it, with that person's authority, and never for nobody", async () => {
    const t = await team();
    const other = await team();
    const asked = (requester: Person | null) => ({
      actor: { type: "agent" as const, id: t.bot },
      requesterUserId: requester?.user.id ?? null,
    });
    expect(await write(t, { ...asked(t.leo), processId: t.quote, text: "By bot for the lead" })).toStartWith(
      "mem_",
    );
    expect(await write(t, { ...asked(t.ana), text: "By bot for the admin" })).toStartWith("mem_");
    const row = await rowOf(await write(t, { ...asked(t.leo), text: "Bot origin", kind: "lesson" }));
    expect(row).toMatchObject({ verified: false, source: "precedent", kind: "lesson" });
    expect(row.origin?.by).toEqual({ type: "agent", id: t.bot });

    // Nobody asked (a routine, a run with no person): refused, whatever the agent is.
    const nobody = await failure(write(t, { ...asked(null), text: "for nobody" }));
    expect(nobody.status).toBe(403);
    expect(nobody.code).toBe("memory.precedent_writer");
    expect((await failure(write(t, { actor: { type: "agent", id: t.bot }, text: "unset" }))).status).toBe(
      403,
    );
    // A member who reads the sector, someone outside it, and the lead in a sector they don't lead write nothing.
    for (const who of [t.mia, t.olga])
      expect((await failure(write(t, { ...asked(who), text: "not theirs" }))).status).toBe(403);
    expect((await failure(write(t, { ...asked(t.leo), sectorId: t.support, text: "x" }))).status).toBe(403);
    // An archived agent, and another workspace's agent, write nothing either.
    const archived = await failure(
      write(t, { actor: { type: "agent", id: t.ghost }, requesterUserId: t.leo.user.id, text: "archived" }),
    );
    expect(archived.status).toBe(409);
    expect(archived.code).toBe("agent.archived");
    expect(
      (
        await failure(
          write(t, {
            actor: { type: "agent", id: other.bot },
            requesterUserId: t.leo.user.id,
            text: "foreign",
          }),
        )
      ).status,
    ).toBe(403);
  });
});

describe("an agent superseding a precedent", () => {
  test("stands on the person who asked: their authority supersedes, someone else's is refused, and no approval is recorded", async () => {
    const t = await team();
    const asked = (requester: Person) => ({
      actor: { type: "agent" as const, id: t.bot },
      requesterUserId: requester.user.id,
    });
    const old = await write(t, { processId: t.quote, path: "rule.md", text: "Rule v1" });
    // A member who only reads the sector and someone outside it supersede nothing, and the old item stays in force.
    for (const who of [t.mia, t.olga]) {
      const err = await failure(
        write(t, { ...asked(who), processId: t.quote, text: "Rule v2", supersedes: old }),
      );
      expect([err.status, err.code]).toEqual([403, "memory.precedent_writer"]);
    }
    expect((await rowOf(old)).supersededBy).toBeNull();
    // The lead's request supersedes it; the requester is the writer, not an approver of the versions.
    const next = await write(t, { ...asked(t.leo), processId: t.quote, text: "Rule v2", supersedes: old });
    expect((await rowOf(old)).supersededBy).toBe(next);
    const versions = [...(await versionsOf(old)), ...(await versionsOf(next))];
    expect(versions.map((v) => v.approvedByUserId)).toEqual(versions.map(() => null));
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

const HOUR = 3_600_000;
const sectorList = (t: Team, query = "") =>
  call(t.leo, t.workspaceId, "GET", `/memories/sectors/${t.sales}${query}`);
const idsOf = (res: { json: { memories: Memory[] } }) => res.json.memories.map((m) => m.id);
const findAt = (t: Team, at: Date, query = "", processId: string | null = null) =>
  findPrecedents(t.server.deps.db, { workspaceId: t.workspaceId, sectorId: t.sales, processId, query, at });

describe("one precedent per path at any instant", () => {
  test("a predecessor still in force keeps its path until its successor elsewhere starts", async () => {
    const t = await team();
    const a = await write(t, { path: "reuse.md", text: "A rule" });
    const handoff = new Date(tick().getTime() + HOUR);
    const b = await write(t, { path: "different.md", text: "B rule", supersedes: a, validFrom: handoff });
    // From now: A is still in force at reuse.md until the handoff.
    const now = await failure(write(t, { path: "reuse.md", text: "C rule" }));
    expect(now.status).toBe(409);
    expect(now.code).toBe("memory.exists");
    const route = await call(t.leo, t.workspaceId, "POST", `/memories/sectors/${t.sales}`, {
      path: "reuse.md",
      text: "C rule",
    });
    expect(route.status).toBe(409);
    expect(route.json.error.code).toBe("memory.exists");
    expect((await findAt(t, clock)).map((p) => p.id)).toEqual([a]);
    // At the exact half-open boundary the path is free: [start, handoff) then [handoff, ∞).
    const c = await write(t, { path: "reuse.md", text: "C rule", validFrom: handoff });
    expect((await findAt(t, new Date(handoff.getTime() - 1))).map((p) => p.id)).toEqual([a]);
    expect((await findAt(t, handoff)).map((p) => p.path).sort()).toEqual(["different.md", "reuse.md"]);
    expect((await findAt(t, handoff)).map((p) => p.id).sort()).toEqual([b, c].sort());

    // A rename or a window moved into the time another precedent holds the path: the same 409.
    const d = await write(t, { path: "other.md", text: "D rule" });
    const renamed = await call(t.leo, t.workspaceId, "PATCH", `/memories/${d}`, { path: "reuse.md" });
    expect(renamed.status).toBe(409);
    expect(renamed.json.error.code).toBe("memory.exists");
    expect((await rowOf(d)).path).toBe("other.md");
  });

  test("a same-path handoff and a canceled window overlap nothing", async () => {
    const t = await team();
    const x = await write(t, { path: "handoff.md", text: "X" });
    const at = new Date(tick().getTime() + HOUR);
    const y = await write(t, { path: "handoff.md", text: "Y", supersedes: x, validFrom: at });
    expect((await findAt(t, new Date(at.getTime() - 1))).map((p) => p.id)).toEqual([x]);
    expect((await findAt(t, at)).map((p) => p.id)).toEqual([y]);

    // Archived before it started: an empty window, and the path is free for that very time.
    const start = new Date(clock.getTime() + 2 * HOUR);
    const e = await write(t, { path: "gone.md", text: "E", validFrom: start });
    const archived = await call(t.leo, t.workspaceId, "PATCH", `/memories/${e}`, { archived: true });
    expect(archived.status).toBe(200);
    expect(archived.json.validUntil).toBe(start.toISOString());
    expect(await write(t, { path: "gone.md", text: "F", validFrom: start })).toStartWith("mem_");
  });
});

describe("a superseded or archived precedent keeps its window", () => {
  test("no edit moves a superseded precedent's recorded end, from the route or the writer", async () => {
    const t = await team();
    const a = await write(t, { path: "rate.md", text: "Rate 5%" });
    const at = new Date(tick().getTime() + HOUR);
    const b = await write(t, { path: "rate.md", text: "Rate 6%", supersedes: a, validFrom: at });
    const before = await rowOf(a);
    const firstVersion = (await versionsOf(a))[0];
    if (!firstVersion) throw new Error("no version");
    for (const data of [
      { validUntil: new Date(at.getTime() + 24 * HOUR).toISOString() },
      { validFrom: null },
      { archived: true },
      { archived: false },
      { text: "Rate 7%" },
      { path: "rate-old.md" },
    ]) {
      const res = await call(t.leo, t.workspaceId, "PATCH", `/memories/${a}`, data);
      expect(`${JSON.stringify(data)} ${res.status} ${res.json.error?.code}`).toBe(
        `${JSON.stringify(data)} 409 memory.superseded`,
      );
    }
    const restored = await call(
      t.leo,
      t.workspaceId,
      "POST",
      `/memories/${a}/versions/${firstVersion.id}/restore`,
      {},
    );
    expect(restored.status).toBe(409);
    // Below the route: the same refusal against the locked row.
    const direct = await failure(
      changeMemory(
        server.deps.db,
        clock,
        a,
        { validUntil: null },
        { op: "update", author: { type: "system" } },
      ),
    );
    expect(direct.code).toBe("memory.superseded");
    const after = await rowOf(a);
    expect(after.validUntil?.getTime()).toBe(before.validUntil?.getTime());
    expect(after.archived).toBe(true);
    expect((await findAt(t, at)).map((p) => p.id)).toEqual([b]);
    // A pin is not a change of what was recorded.
    expect((await call(t.leo, t.workspaceId, "PATCH", `/memories/${a}`, { pinned: true })).status).toBe(200);
  });

  test("an archived precedent takes no validity edit until it is restored", async () => {
    const t = await team();
    const g = await write(t, { path: "deleted.md", text: "Deleted rule" });
    tick();
    expect((await call(t.leo, t.workspaceId, "PATCH", `/memories/${g}`, { archived: true })).status).toBe(
      200,
    );
    tick();
    const far = "2099-01-01T00:00:00.000Z";
    const reopened = await call(t.leo, t.workspaceId, "PATCH", `/memories/${g}`, { validUntil: far });
    expect(reopened.status).toBe(409);
    expect(reopened.json.error.code).toBe("memory.archived");
    const h = await write(t, { path: "live.md", text: "Live rule" });
    const both = await call(t.leo, t.workspaceId, "PATCH", `/memories/${h}`, {
      archived: true,
      validUntil: far,
    });
    expect(both.status).toBe(409);
    expect(both.json.error.code).toBe("memory.archived");
    expect((await rowOf(h)).archived).toBe(false);
    // Below the route, an archive and a window in one change: refused against the locked row.
    const direct = await failure(
      changeMemory(
        server.deps.db,
        clock,
        h,
        { archived: true, validUntil: new Date(far) },
        { op: "archive", author: { type: "system" } },
      ),
    );
    expect(direct.code).toBe("memory.archived");
    expect((await findAt(t, clock)).map((p) => p.id)).toEqual([h]);
    // Restored first, its window may change again.
    expect((await call(t.leo, t.workspaceId, "PATCH", `/memories/${g}`, { archived: false })).status).toBe(
      200,
    );
    expect((await call(t.leo, t.workspaceId, "PATCH", `/memories/${g}`, { validUntil: far })).status).toBe(
      200,
    );
  });
});

describe("the writer is read again under the lock", () => {
  test("a demoted lead, a removed lead, a demoted admin and an agent nobody asked change nothing", async () => {
    const t = await team();
    const { db } = server.deps;
    const p = await write(t, { path: "terms.md", text: "Net 30" });
    const created = (await versionsOf(p))[0];
    if (!created) throw new Error("no version");
    await write(t, { actor: { type: "agent", id: t.bot }, requesterUserId: t.leo.user.id, text: "Bot rule" });
    const leo = { type: "person", id: t.leo.user.id } as const;
    const edit = (author: Author) =>
      changeMemory(db, clock, p, { text: "Net 15" }, { op: "update", author, reason: "" });

    // The route's check passed earlier; the write itself reads the lead again.
    await db
      .update(schema.sectorMembers)
      .set({ role: "member" })
      .where(and(eq(schema.sectorMembers.sectorId, t.sales), eq(schema.sectorMembers.userId, t.leo.user.id)));
    expect((await failure(edit(leo))).code).toBe("memory.precedent_writer");
    expect((await failure(restoreMemory(db, clock, p, created.id, leo, ""))).status).toBe(403);
    await db
      .delete(schema.sectorMembers)
      .where(and(eq(schema.sectorMembers.sectorId, t.sales), eq(schema.sectorMembers.userId, t.leo.user.id)));
    expect((await failure(edit(leo))).status).toBe(403);

    const ada = { type: "person", id: t.ada.user.id } as const;
    await db
      .update(schema.members)
      .set({ role: "member" })
      .where(and(eq(schema.members.workspaceId, t.workspaceId), eq(schema.members.userId, t.ada.user.id)));
    expect((await failure(edit(ada))).status).toBe(403);
    await db
      .delete(schema.members)
      .where(and(eq(schema.members.workspaceId, t.workspaceId), eq(schema.members.userId, t.ada.user.id)));
    expect((await failure(edit(ada))).status).toBe(403);

    expect((await failure(edit({ type: "agent", id: t.bot, runId: null }))).status).toBe(403);

    expect((await rowOf(p)).text).toBe("Net 30");
    expect(await versionsOf(p)).toHaveLength(1);
    // The owner still writes.
    expect((await edit({ type: "person", id: t.ana.user.id })).text).toBe("Net 15");
  });
});

describe("listings agree with the search", () => {
  test("activeOnly reads valid time now: a predecessor in force until a scheduled handoff stays listed", async () => {
    const t = await team();
    const a = await write(t, { processId: t.quote, path: "sla.md", text: "SLA 48h" });
    const at = new Date(tick().getTime() + HOUR);
    const b = await write(t, {
      processId: t.quote,
      path: "sla.md",
      text: "SLA 24h",
      supersedes: a,
      validFrom: at,
    });
    const gone = await write(t, { processId: t.quote, path: "old.md", text: "Old" });
    tick();
    expect((await call(t.leo, t.workspaceId, "PATCH", `/memories/${gone}`, { archived: true })).status).toBe(
      200,
    );
    const q = `?processId=${t.quote}&activeOnly=true`;
    expect(idsOf(await sectorList(t, q))).toEqual([a]);
    expect(idsOf(await sectorList(t, `?processId=${t.quote}&asOf=${clock.toISOString()}`))).toEqual([a]);
    expect((await findAt(t, clock, "", t.quote)).map((p) => p.id)).toEqual([a]);
    clock = at;
    expect(idsOf(await sectorList(t, q))).toEqual([b]);
    expect((await findAt(t, clock, "", t.quote)).map((p) => p.id)).toEqual([b]);
  });

  test("a recorded-time read names a successor only once it was recorded", async () => {
    const t = await team();
    const t0 = tick();
    const a = await write(t, { path: "policy.md", text: "Policy v1" });
    const t1 = tick(60_000);
    const b = await write(t, { path: "policy.md", text: "Policy v2", supersedes: a });
    const known = await sectorList(t, `?asOf=${t1.toISOString()}&recordedAt=${t0.toISOString()}`);
    expect(known.json.memories).toHaveLength(1);
    expect(known.json.memories[0]).toMatchObject({
      id: a,
      archived: false,
      validUntil: null,
      supersededBy: null,
    });
    const later = await sectorList(
      t,
      `?asOf=${new Date(t1.getTime() - 1).toISOString()}&recordedAt=${t1.toISOString()}`,
    );
    expect(later.json.memories[0]).toMatchObject({ id: a, archived: true, supersededBy: b });
  });
});

describe("POST takes the process from the query", () => {
  test("the query's processId makes a process precedent; a different one in the body is a 400", async () => {
    const t = await team();
    const res = await call(
      t.leo,
      t.workspaceId,
      "POST",
      `/memories/sectors/${t.sales}?processId=${t.quote}`,
      {
        path: "query.md",
        text: "From the query",
      },
    );
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({ scope: "process", processId: t.quote });
    const same = await call(
      t.leo,
      t.workspaceId,
      "POST",
      `/memories/sectors/${t.sales}?processId=${t.quote}`,
      {
        processId: t.quote,
        text: "Both agree",
      },
    );
    expect(same.status).toBe(201);
    expect(same.json.processId).toBe(t.quote);
    const differ = await call(
      t.leo,
      t.workspaceId,
      "POST",
      `/memories/sectors/${t.sales}?processId=${t.quote}`,
      {
        processId: t.renewal,
        text: "They differ",
      },
    );
    expect(differ.status).toBe(400);
    expect(differ.json.error.params?.field).toBe("processId");
    const other = await call(
      t.leo,
      t.workspaceId,
      "POST",
      `/memories/sectors/${t.sales}?processId=${t.triage}`,
      {
        text: "Another sector's process",
      },
    );
    expect(other.status).toBe(404);
  });
});

/** Composed, decomposed and full Unicode case-folded forms (including `ẞ`/`ß`/`SS`, Greek iota-subscript/dialytika, overlapping `xsss`/`xsß`, Cyrillic `ᲀ`/`в`, and `İ`): the search treats each group as one. */
async function unicodeSearch(t: Team) {
  const composed = await write(t, { text: "AÇÃO imediata" });
  const decomposed = await write(t, { text: "AÇÃO tardia" });
  const lower = await write(t, { path: "ação.md", text: "regra simples" });
  const sharpUpper = await write(t, { text: "STRAẞE Nord" });
  const sharpLower = await write(t, { text: "straße Süd" });
  const sharpOverlapA = await write(t, { text: "xsss alpha" });
  const sharpOverlapB = await write(t, { text: "xßs beta" });
  const sharpOverlapC = await write(t, { text: "xsß gamma" });
  const iotaTitle = await write(t, { text: "ᾈλφα one" });
  const iotaLower = await write(t, { text: "ᾀλφα two" });
  const iotaUpper = await write(t, { text: "ἈΙΛΦΑ three" });
  const iotaAdscript = await write(t, { text: "ἀιλφα four" });
  const cyrLower = await write(t, { text: "вход one" });
  const cyrUpper = await write(t, { text: "ВХОД two" });
  const cyrHistoric = await write(t, { text: "ᲀход three" });
  const dialytikaLower = await write(t, { text: "Μαΐου" });
  const dialytikaUpper = await write(t, { text: "ΜΑΪ́ΟΥ" });
  const sigmaWord = await write(t, { text: "κόσμος" });
  const sigmaPath = await write(t, { path: "κός.md", text: "greek stem" });
  const dottedI = await write(t, { text: "İSTANBUL hub" });
  const dotlessI = await write(t, { text: "sıkı kural" });
  await write(t, { text: "Unrelated" });
  for (const query of ["ação", "AÇÃO", "AÇÃO", "ação"]) {
    expect((await findAt(t, clock, query)).map((p) => p.id).sort()).toEqual(
      [composed, decomposed, lower].sort(),
    );
  }
  for (const query of ["straße", "STRAẞE", "STRASSE", "strasse"]) {
    expect((await findAt(t, clock, query)).map((p) => p.id).sort()).toEqual([sharpLower, sharpUpper].sort());
  }
  for (const query of ["xsss", "xßs", "xsß", "XẞS", "XSẞ"]) {
    expect((await findAt(t, clock, query)).map((p) => p.id).sort()).toEqual(
      [sharpOverlapA, sharpOverlapB, sharpOverlapC].sort(),
    );
  }
  for (const query of ["ᾈλφα", "ᾀλφα", "ἈΙΛΦΑ", "ἀιλφα"]) {
    expect((await findAt(t, clock, query)).map((p) => p.id).sort()).toEqual(
      [iotaTitle, iotaLower, iotaUpper, iotaAdscript].sort(),
    );
  }
  for (const query of ["вход", "ВХОД", "ᲀход"]) {
    expect((await findAt(t, clock, query)).map((p) => p.id).sort()).toEqual(
      [cyrLower, cyrUpper, cyrHistoric].sort(),
    );
  }
  for (const query of ["Μαΐου", "ΜΑΪ́ΟΥ"]) {
    expect((await findAt(t, clock, query)).map((p) => p.id).sort()).toEqual(
      [dialytikaLower, dialytikaUpper].sort(),
    );
  }
  for (const query of ["ΚΌΣ", "κός", "κόσ"]) {
    expect((await findAt(t, clock, query)).map((p) => p.id).sort()).toEqual([sigmaWord, sigmaPath].sort());
  }
  for (const query of ["İSTANBUL", "i\u0307stanbul"]) {
    expect((await findAt(t, clock, query)).map((p) => p.id)).toEqual([dottedI]);
  }
  expect((await findAt(t, clock, "sıkı")).map((p) => p.id)).toEqual([dotlessI]);
  expect((await findAt(t, clock, "siki")).map((p) => p.id)).toEqual([]);
  expect((await findAt(t, clock, "IMEDIATA")).map((p) => p.id)).toEqual([composed]);
}

describe("search folds Unicode", () => {
  test("composed, decomposed, upper and lower case match one another", async () => {
    await unicodeSearch(await team());
    expect(foldPrecedentText("AÇÃO")).toBe("ação");
    expect(foldPrecedentText("STRAẞE")).toBe("strasse");
    expect(foldPrecedentText("ᾈλφα")).toBe(foldPrecedentText("ἀιλφα"));
    expect(foldPrecedentText("ᲀход")).toBe(foldPrecedentText("вход"));
    expect(foldPrecedentText("Μαΐου")).toBe(foldPrecedentText("ΜΑΪ́ΟΥ"));
    expect(precedentQueryTokens("AÇÃO")).toEqual(["ação"]);
    expect(precedentQueryTokens("STRAẞE")).toEqual(["strasse"]);
  });
});

const onPostgres = (name: string) => (TEST_POSTGRES_URL ? name : `${name} (skipped: ${NO_POSTGRES})`);

// The same writes on a real Postgres, where requests on several connections interleave (PGlite runs one transaction
// at a time), in a database with the `C` locale (where `lower('AÇÃO')` is `aÇÃo`).
describe.skipIf(!TEST_POSTGRES_URL)(onPostgres("precedents on Postgres"), () => {
  let pg: RunningServer;
  let url = "";
  beforeAll(async () => {
    url = await testDatabaseUrl(
      "precedents",
      "template template0 encoding 'UTF8' lc_collate 'C' lc_ctype 'C'",
    );
    pg = await startTestServer({ now: () => clock, env: { DATABASE_URL: url } });
  }, 2 * SERVER_TEST_MS);
  afterAll(() => pg?.stop(), SERVER_TEST_MS);

  /** How many backends of the test database wait on a lock now. */
  const lockWaiters = async () => {
    const rows = await pg.deps.db.execute(
      sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
    );
    return Array.isArray(rows) ? rows.length : 0;
  };
  /** Waits for `n` backends waiting on a lock (the signal, not a timer). */
  async function waitForLockWaiters(n: number) {
    for (let i = 0; i < 400; i++) {
      if ((await lockWaiters()) >= n) return;
      await Bun.sleep(25);
    }
    throw new Error(`never ${n} backend(s) waiting on a lock`);
  }
  const demote = (t: Team) =>
    pg.deps.db
      .update(schema.sectorMembers)
      .set({ role: "member" })
      .where(and(eq(schema.sectorMembers.sectorId, t.sales), eq(schema.sectorMembers.userId, t.leo.user.id)));

  test(
    "search matches composed, decomposed and any-case words in a C-locale database",
    async () => {
      const [locale] = (await pg.deps.db.execute(
        sql`select datcollate, lower('AÇÃO') as naive from pg_database where datname = current_database()`,
      )) as unknown as { datcollate: string; naive: string }[];
      expect(locale).toEqual({ datcollate: "C", naive: "aÇÃo" });
      await unicodeSearch(await team(pg));
    },
    SERVER_TEST_MS,
  );

  test(
    "a supersession moving a path out and a create at that path, at once: one precedent at the path at any instant",
    async () => {
      const t = await team(pg);
      for (let i = 0; i < 6; i++) {
        const a = await write(t, { path: `reuse-${i}.md`, text: `A ${i}` });
        const handoff = new Date(clock.getTime() + HOUR);
        const [moved, created] = await Promise.allSettled([
          write(t, { path: `different-${i}.md`, text: `B ${i}`, supersedes: a, validFrom: handoff }),
          write(t, { path: `reuse-${i}.md`, text: `C ${i}`, validFrom: new Date(clock.getTime() + 60_000) }),
        ]);
        expect(moved.status).toBe("fulfilled");
        expect(created.status).toBe("rejected");
        if (created.status === "rejected") expect(created.reason.code).toBe("memory.exists");
        for (const at of [clock, new Date(clock.getTime() + 120_000), new Date(handoff.getTime() - 1)]) {
          const atPath = (await findAt(t, at)).filter((p) => p.path === `reuse-${i}.md`);
          expect(atPath.map((p) => p.id)).toEqual([a]);
        }
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "a lead demoted while the PATCH waits for the sector is refused; a demotion after the writer's check waits for the write",
    async () => {
      const t = await team(pg);
      const p = await write(t, { path: "held.md", text: "Held" });
      const holder = postgres(url, { max: 1, onnotice: () => {} });
      try {
        // The route's check passes, then the write waits for the sector row; the demotion commits meanwhile.
        let pending: Promise<{ status: number; json: { error?: { code: string } } }> | undefined;
        await holder.begin(async (tx) => {
          await tx`select id from sectors where id = ${t.sales} for update`;
          pending = call(t.leo, t.workspaceId, "PATCH", `/memories/${p}`, { text: "Changed while demoted" });
          await waitForLockWaiters(1);
          await demote(t);
        });
        const refused = await pending;
        expect(refused?.status).toBe(403);
        expect(refused?.json.error?.code).toBe("memory.precedent_writer");
        expect((await rowOf(p, pg)).text).toBe("Held");

        // Leo leads again. Now the write holds the writer's rows when it waits for the store, so the demotion waits.
        await pg.deps.db
          .update(schema.sectorMembers)
          .set({ role: "lead" })
          .where(
            and(eq(schema.sectorMembers.sectorId, t.sales), eq(schema.sectorMembers.userId, t.leo.user.id)),
          );
        let write2: Promise<{ status: number }> | undefined;
        let demotion: Promise<unknown> | undefined;
        await holder.begin(async (tx) => {
          await tx`select pg_advisory_xact_lock(hashtext(${`memory:sector:${t.workspaceId}:${t.sales}`}))`;
          write2 = call(t.leo, t.workspaceId, "PATCH", `/memories/${p}`, {
            text: "Written before the demotion",
          });
          await waitForLockWaiters(1);
          // A query builder runs only once awaited or executed: start it now, without waiting for it.
          demotion = demote(t).execute();
          await waitForLockWaiters(2);
        });
        expect((await write2)?.status).toBe(200);
        await demotion;
        expect((await rowOf(p, pg)).text).toBe("Written before the demotion");
        const [lead] = await pg.deps.db
          .select({ role: schema.sectorMembers.role })
          .from(schema.sectorMembers)
          .where(
            and(eq(schema.sectorMembers.sectorId, t.sales), eq(schema.sectorMembers.userId, t.leo.user.id)),
          );
        expect(lead?.role).toBe("member");
      } finally {
        await holder.end({ timeout: 5 });
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "real PATCH and DELETE /members routes serialize with precedent writes without deadlocks or starvation",
    async () => {
      const t = await team(pg);
      const p = await write(t, { path: "member-race.md", text: "Initial" });
      const holder = postgres(url, { max: 1, onnotice: () => {} });
      try {
        // Ordered race 1: Ada's PATCH passes requirePrecedentWriter and waits on the store lock while Ana
        // demotes Ada via the real PATCH /members/:memberId route. No 40P01 deadlock.
        let writeReq: Promise<{ status: number }> | undefined;
        let demoteReq: Promise<{ status: number }> | undefined;
        await holder.begin(async (tx) => {
          await tx`select pg_advisory_xact_lock(hashtext(${`memory:sector:${t.workspaceId}:${t.sales}`}))`;
          writeReq = call(t.ada, t.workspaceId, "PATCH", `/memories/${p}`, { text: "Before demote" });
          await waitForLockWaiters(1);
          demoteReq = call(t.ana, t.workspaceId, "PATCH", `/members/${t.ada.user.id}`, { role: "member" });
          await waitForLockWaiters(2);
        });
        expect((await writeReq)?.status).toBe(200);
        expect((await demoteReq)?.status).toBe(204);
        const afterDemote = await call(t.ada, t.workspaceId, "PATCH", `/memories/${p}`, {
          text: "After demote",
        });
        expect(afterDemote.status).toBe(404);

        // Ordered race 2: Leo's POST create waits on the store lock while Ana removes Leo via DELETE /members/:memberId.
        let createReq: Promise<{ status: number }> | undefined;
        let removeReq: Promise<{ status: number }> | undefined;
        await holder.begin(async (tx) => {
          await tx`select pg_advisory_xact_lock(hashtext(${`memory:sector:${t.workspaceId}:${t.sales}`}))`;
          createReq = call(t.leo, t.workspaceId, "POST", `/memories/sectors/${t.sales}`, {
            text: "Created before removal",
          });
          await waitForLockWaiters(1);
          removeReq = call(t.ana, t.workspaceId, "DELETE", `/members/${t.leo.user.id}`);
          await waitForLockWaiters(2);
        });
        expect((await createReq)?.status).toBe(201);
        expect((await removeReq)?.status).toBe(204);

        // Contended loop: 4 concurrent PATCHes by a second admin while Ana demotes them via PATCH /members/:memberId.
        const ada2 = await memberOf(pg, t.workspaceId, "Ada2", email("ada2"), "admin");
        const results = await Promise.all([
          ...Array.from({ length: 4 }, (_, i) =>
            call(ada2, t.workspaceId, "PATCH", `/memories/${p}`, { text: `Concurrent ${i}` }),
          ),
          call(t.ana, t.workspaceId, "PATCH", `/members/${ada2.user.id}`, { role: "member" }),
        ]);
        const demotion = results[4];
        expect(demotion?.status).toBe(204);
        for (const r of results.slice(0, 4)) expect([200, 403, 404]).toContain(r.status);
      } finally {
        await holder.end({ timeout: 5 });
      }
    },
    SERVER_TEST_MS,
  );
});
