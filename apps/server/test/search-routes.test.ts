// The workspace's search over HTTP: the permission in the WHERE for each kind the index accepts (a file,
// a message, a wiki page, an issue, a debate), operators, the Cmd+K palette, the boot's backfill and "ask"
// mode with the workspace's model.
//
// Only files have a producer in this slice (the Drive). The other kinds' producers (chat S6, wiki S4,
// issues S4, debates S3) come with their areas; here their rows are written straight to the database and
// `reindex` reads them back, the same call each producer makes after it saves.
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, sql } from "drizzle-orm";
import { ASK_LIMIT } from "../src/search-ask";
import { backfillSearch, createSearchIndex, reindex } from "../src/search-index";
import type { RunningServer } from "../src/server";
import { Browser, body, signedIn, startTestServer } from "./harness";
import { memberOf, type Person, seedChannel, seedDm, seedWorkspace } from "./seed";

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
});
afterAll(() => server.stop());

let n = 0;
const email = (who: string) => `${who}${++n}@search-routes.test`;
const W = (workspaceId: string) => `/api/v1/workspaces/${workspaceId}`;
const failure = async (res: Response) => (await body(res)).error;

/** Ana (owner), Beto and Caio (members); #sales is private with Ana and Beto. */
async function team() {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, ana, "Search");
  const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
  const caio = await memberOf(server, workspaceId, "Caio", email("caio"));
  const sales = await seedChannel(server, workspaceId, {
    name: "sales",
    visibility: "private",
    members: [ana, beto],
  });
  return { workspaceId, general, sales, ana, beto, caio };
}

const search = async (who: Person, workspaceId: string, q: string, extra = "") => {
  const res = await who.browser.fetch(`${W(workspaceId)}/search?q=${encodeURIComponent(q)}${extra}`);
  if (!res.ok) throw new Error(`search failed: ${res.status} ${await res.text()}`);
  return (await body(res)).hits as {
    kind: string;
    sourceId: string;
    snippet: string;
    threadId: string | null;
  }[];
};
const ids = async (who: Person, workspaceId: string, q: string, extra = "") =>
  (await search(who, workspaceId, q, extra)).map((h) => `${h.kind}:${h.sourceId}`).sort();

async function message(workspaceId: string, channelId: string, who: Person, text: string, meta = {}) {
  const id = newId("msg");
  await server.deps.db
    .insert(schema.messages)
    .values({ id, workspaceId, channelId, authorKind: "person", authorId: who.user.id, body: text, meta });
  await reindex(server.deps, { kind: "message", id });
  return id;
}

describe("search: the permission in the WHERE (attacks)", () => {
  test("a DM of Ana and Beto doesn't show to Caio; a private channel only to members, not even through operators", async () => {
    const { workspaceId, sales, ana, beto, caio } = await team();
    const dm = await seedDm(server, workspaceId, ana, beto);
    await message(workspaceId, dm, ana, "password of the blue vault");
    await message(workspaceId, sales, beto, "secret vault target");
    expect((await search(beto, workspaceId, "vault")).map((h) => h.snippet).sort()).toEqual([
      "password of the blue vault",
      "secret vault target",
    ]);
    expect(await search(caio, workspaceId, "vault")).toEqual([]);
    expect(await search(caio, workspaceId, "vault in:#sales")).toEqual([]);
    expect(await search(caio, workspaceId, "vault in:@ana")).toEqual([]);
    expect(await search(caio, workspaceId, "vault from:@ana")).toEqual([]);
  });

  test("the filter before the cut: hidden chunks past the cut don't take the slot of the only visible one", async () => {
    const { workspaceId, general, sales, beto, caio } = await team();
    // limit=5 asks the index for 15 candidates: 40 hidden chunks would fill them all if the filter came after.
    for (let i = 0; i < 40; i++) await message(workspaceId, sales, beto, `hidden zebra note ${i}`);
    await message(workspaceId, general, beto, "visible zebra note");
    const hits = await search(caio, workspaceId, "zebra", "&limit=5");
    expect(hits.map((h) => h.snippet)).toEqual(["visible zebra note"]);
  });

  test("another workspace's search sees nothing of this one; a non-member gets 404 on every search route", async () => {
    const { workspaceId, general, ana } = await team();
    await message(workspaceId, general, ana, "budget of the lighthouse project");
    const other = await seedWorkspace(server, ana, "Other");
    expect(await search(ana, other.workspaceId, "lighthouse")).toEqual([]);
    const eve = await signedIn(server, "Eve", email("eve"));
    expect((await eve.browser.fetch(`${W(workspaceId)}/search?q=lighthouse`)).status).toBe(404);
    expect((await eve.browser.fetch(`${W(workspaceId)}/search/palette?q=gen`)).status).toBe(404);
    expect((await eve.browser.json(`${W(workspaceId)}/search/ask`, "POST", { q: "lighthouse" })).status).toBe(
      404,
    );
    expect((await new Browser(server.url).fetch(`${W(workspaceId)}/search?q=lighthouse`)).status).toBe(401);
  });

  test("a retracted message leaves on reindex and the backfill doesn't bring it back", async () => {
    const { workspaceId, general, ana } = await team();
    const id = await message(workspaceId, general, ana, "retract this marmalade");
    expect(await ids(ana, workspaceId, "marmalade")).toEqual([`message:${id}`]);
    await server.deps.db
      .update(schema.messages)
      .set({ meta: { retracted: { actorUserId: ana.user.id, at: new Date().toISOString() } } })
      .where(eq(schema.messages.id, id));
    await reindex(server.deps, { kind: "message", id });
    expect(await ids(ana, workspaceId, "marmalade")).toEqual([]);
    await backfillSearch(server.deps);
    expect(await ids(ana, workspaceId, "marmalade")).toEqual([]);
  });

  test("a channel that turns private disappears for non-members without reindexing", async () => {
    const { workspaceId, ana, caio } = await team();
    const ops = await seedChannel(server, workspaceId, { name: "ops", members: [ana] });
    await message(workspaceId, ops, ana, "migration window on friday");
    expect(await search(caio, workspaceId, "migration window")).toHaveLength(1);
    await server.deps.db
      .update(schema.channels)
      .set({ visibility: "private" })
      .where(eq(schema.channels.id, ops));
    expect(await search(caio, workspaceId, "migration window")).toEqual([]);
    expect(await search(ana, workspaceId, "migration window")).toHaveLength(1);
  });
});

describe("search: every kind the index accepts", () => {
  test("a wiki page and an issue belong to the workspace; a page in the trash leaves", async () => {
    const { workspaceId, ana, caio } = await team();
    const pageId = newId("kp");
    await server.deps.db.insert(schema.knowledgePages).values({
      id: pageId,
      workspaceId,
      slug: "onboarding-guide",
      title: "Onboarding guide",
      body: "# Welcome\n\nThe espresso maker is on the second floor.",
      updatedBy: { type: "person", id: ana.user.id },
    });
    await reindex(server.deps, { kind: "wiki", id: pageId });
    const columnId = newId("col");
    await server.deps.db
      .insert(schema.boardColumns)
      .values({ id: columnId, workspaceId, name: "To do", stage: "todo", position: 0 });
    const issueId = newId("iss");
    await server.deps.db.insert(schema.issues).values({
      id: issueId,
      workspaceId,
      number: 7,
      title: "Fix the espresso grinder",
      description: "It jams every morning.",
      columnId,
      createdBy: { type: "person", id: ana.user.id },
    });
    await reindex(server.deps, { kind: "issue", id: issueId });
    // The id each screen uses: the wiki's slug and the issue's number.
    expect(await ids(caio, workspaceId, "espresso")).toEqual(["issue:7", "wiki:onboarding-guide"]);
    await server.deps.db
      .update(schema.knowledgePages)
      .set({ deletedAt: new Date() })
      .where(eq(schema.knowledgePages.id, pageId));
    await reindex(server.deps, { kind: "wiki", id: pageId });
    expect(await ids(caio, workspaceId, "espresso")).toEqual(["issue:7"]);
  });

  test("a debate in a private channel: who reads the channel sees it, a participant outside it doesn't; a hidden turn stays out", async () => {
    const { workspaceId, sales, ana, beto, caio } = await team();
    const dora = await memberOf(server, workspaceId, "Dora", email("dora"));
    const debateId = newId("deb");
    await server.deps.db.insert(schema.debates).values({
      id: debateId,
      workspaceId,
      title: "Pricing for the harbor plan",
      goal: "Decide the harbor plan price",
      channelId: sales,
      createdBy: { type: "person", id: ana.user.id },
      userIds: [dora.user.id],
    });
    await server.deps.db.insert(schema.debatePosts).values([
      {
        id: newId("dp"),
        debateId,
        author: { type: "person", id: ana.user.id },
        kind: "free",
        round: 1,
        body: "open turn mentions anchovy",
      },
      {
        id: newId("dp"),
        debateId,
        author: { type: "person", id: ana.user.id },
        kind: "turn",
        round: 1,
        body: "blind turn mentions sardine",
        hiddenUntilRoundEnd: true,
      },
    ]);
    await reindex(server.deps, { kind: "debate", id: debateId });
    expect(await ids(beto, workspaceId, "harbor")).toEqual([`debate:${debateId}`]);
    expect(await ids(dora, workspaceId, "harbor")).toEqual([]);
    expect(await ids(caio, workspaceId, "harbor")).toEqual([]);
    expect(await ids(beto, workspaceId, "anchovy")).toEqual([`debate:${debateId}`]);
    expect(await ids(beto, workspaceId, "sardine")).toEqual([]);
  });

  test("recovery replaces stale file chunks after a failed reindex", async () => {
    const { workspaceId, ana } = await team();
    const file = await body(
      await ana.browser.json(`${W(workspaceId)}/files`, "POST", {
        title: "Notes",
        content: { kind: "document", markdown: "oldword" },
      }),
    );
    const failed = spyOn(server.deps.search, "withDb").mockImplementationOnce(() => {
      throw new Error("index unavailable");
    });
    try {
      expect(
        (
          await ana.browser.json(`${W(workspaceId)}/files/${file.id}/versions`, "POST", {
            parentVersion: 1,
            content: { kind: "document", markdown: "newword" },
          })
        ).status,
      ).toBe(200);
    } finally {
      failed.mockRestore();
    }
    expect(await ids(ana, workspaceId, "newword")).toEqual([]);
    await backfillSearch(server.deps);
    expect(await ids(ana, workspaceId, "newword")).toEqual([`file:${file.id}`]);
    expect(await ids(ana, workspaceId, "oldword")).toEqual([]);
  });

  test("backfillSearch recovers and refreshes live wiki pages after failed indexing, and keeps trashed pages out", async () => {
    const { workspaceId, ana } = await team();
    const pageId = newId("kp");
    const slug = `recovered-wiki-${pageId}`;
    const fixed = new Date("2026-01-01T00:00:00Z");
    await server.deps.db.insert(schema.knowledgePages).values({
      id: pageId,
      workspaceId,
      slug,
      title: "Recovered wiki",
      body: "Saffron recovery marker for the wiki.",
      updatedBy: { type: "person", id: ana.user.id },
      createdAt: fixed,
      updatedAt: fixed,
    });
    const failed = spyOn(server.deps.search, "withDb").mockImplementationOnce(() => {
      throw new Error("index unavailable");
    });
    try {
      await reindex(server.deps, { kind: "wiki", id: pageId });
    } finally {
      failed.mockRestore();
    }
    expect(await ids(ana, workspaceId, "saffron")).toEqual([]);

    await backfillSearch(server.deps);
    expect(await ids(ana, workspaceId, "saffron")).toEqual([`wiki:${slug}`]);

    // A failed reindex after an edit leaves stale chunks; the next backfill refreshes them.
    await server.deps.db
      .update(schema.knowledgePages)
      .set({ body: "Turmeric refreshed marker for the wiki.", updatedAt: new Date("2026-02-01T00:00:00Z") })
      .where(eq(schema.knowledgePages.id, pageId));
    await backfillSearch(server.deps);
    expect(await ids(ana, workspaceId, "turmeric")).toEqual([`wiki:${slug}`]);
    expect(await ids(ana, workspaceId, "saffron")).toEqual([]);

    // Pages in the trash never come back, even when stale chunks remain from before the trash write.
    const trashedSlug = `trashed-wiki-${pageId}`;
    const trashedId = newId("kp");
    await server.deps.db.insert(schema.knowledgePages).values({
      id: trashedId,
      workspaceId,
      slug: trashedSlug,
      title: "Trashed wiki",
      body: "Cardamom trashed marker for the wiki.",
      updatedBy: { type: "person", id: ana.user.id },
    });
    await reindex(server.deps, { kind: "wiki", id: trashedId });
    expect(await ids(ana, workspaceId, "cardamom")).toEqual([`wiki:${trashedSlug}`]);
    await server.deps.db
      .update(schema.knowledgePages)
      .set({ deletedAt: new Date("2026-02-02T00:00:00Z") })
      .where(eq(schema.knowledgePages.id, trashedId));
    const trashedUnindexedId = newId("kp");
    await server.deps.db.insert(schema.knowledgePages).values({
      id: trashedUnindexedId,
      workspaceId,
      slug: `fresh-trash-${pageId}`,
      title: "Fresh trash",
      body: "Nutmeg never indexed trash marker.",
      updatedBy: { type: "person", id: ana.user.id },
      deletedAt: new Date("2026-02-02T00:00:00Z"),
    });
    await backfillSearch(server.deps);
    expect(await ids(ana, workspaceId, "cardamom")).toEqual([]);
    expect(await ids(ana, workspaceId, "nutmeg")).toEqual([]);
  });

  test("backfillSearch retries a message edit whose reindex failed (#105)", async () => {
    const { workspaceId, general, ana } = await team();
    const id = newId("msg");
    await server.deps.db.insert(schema.messages).values({
      id,
      workspaceId,
      channelId: general,
      authorKind: "person",
      authorId: ana.user.id,
      body: "Oldword pumpkin note",
      meta: {},
      createdAt: new Date("2026-01-01T00:00:00Z"),
    });
    await reindex(server.deps, { kind: "message", id });
    expect(await ids(ana, workspaceId, "oldword")).toEqual([`message:${id}`]);

    const failed = spyOn(server.deps.search, "withDb").mockImplementationOnce(() => {
      throw new Error("index unavailable");
    });
    try {
      const edited = await ana.browser.json(`${W(workspaceId)}/messages/${id}`, "PATCH", {
        body: "Newword pumpkin note",
      });
      expect(edited.status).toBe(200);
    } finally {
      failed.mockRestore();
    }
    expect(await ids(ana, workspaceId, "newword")).toEqual([]);
    expect(await ids(ana, workspaceId, "oldword")).toEqual([`message:${id}`]);

    await backfillSearch(server.deps);
    expect(await ids(ana, workspaceId, "newword")).toEqual([`message:${id}`]);
    expect(await ids(ana, workspaceId, "oldword")).toEqual([]);
  });

  test("backfillSearch is idempotent at millisecond precision for a message edited with microseconds", async () => {
    const { workspaceId, general, ana } = await team();
    const id = newId("msg");
    await server.deps.db.insert(schema.messages).values({
      id,
      workspaceId,
      channelId: general,
      authorKind: "person",
      authorId: ana.user.id,
      body: "Microsecond idempotent tamarind note",
      meta: {},
      createdAt: new Date("2026-06-01T12:00:00Z"),
    });
    await server.deps.db.execute(sql`
      update messages set edited_at = '2026-06-01T12:00:00.123456Z'::timestamptz where id = ${id}
    `);
    await reindex(server.deps, { kind: "message", id });
    expect(await backfillSearch(server.deps)).toBe(0);
    expect(await backfillSearch(server.deps)).toBe(0);
    expect(await ids(ana, workspaceId, "tamarind")).toEqual([`message:${id}`]);
  });

  test("a second backfill over files the index already holds rewrites nothing", async () => {
    const { workspaceId, ana } = await team();
    const file = await body(
      await ana.browser.json(`${W(workspaceId)}/files`, "POST", {
        title: "Notes",
        content: { kind: "document", markdown: "steady text" },
      }),
    );
    const chunks = () =>
      server.deps.db
        .select({ id: schema.searchChunks.id })
        .from(schema.searchChunks)
        .where(eq(schema.searchChunks.sourceId, file.id));
    const before = await chunks();
    expect(before).toHaveLength(1);
    await backfillSearch(server.deps);
    await backfillSearch(server.deps);
    expect(await chunks()).toEqual(before);
  });

  test("backfillSearch reindexes when only file_versions.pages changes without touching files.updated_at", async () => {
    const { workspaceId, ana } = await team();
    const fileId = newId("file");
    const fixedTime = new Date("2026-01-15T10:00:00Z");
    const actor = { type: "person" as const, id: ana.user.id };
    await server.deps.db.insert(schema.files).values({
      id: fileId,
      workspaceId,
      title: "Extracted handbook",
      kind: "file",
      version: 1,
      createdBy: actor,
      updatedBy: actor,
      createdAt: fixedTime,
      updatedAt: fixedTime,
    });
    await server.deps.db.insert(schema.fileVersions).values({
      fileId,
      version: 1,
      blobKey: `blobs/${fileId}`,
      fileName: "handbook.pdf",
      contentType: "application/pdf",
      size: 512,
      pages: [{ page: 1, markdown: "initial extracted cobalt phrase" }],
      author: actor,
    });
    await reindex(server.deps, { kind: "file", id: fileId });
    expect(await ids(ana, workspaceId, "cobalt")).toEqual([`file:${fileId}`]);

    // Mimic drive-extract.ts updating file_versions.pages without modifying files.updated_at or version.
    await server.deps.db
      .update(schema.fileVersions)
      .set({ pages: [{ page: 1, markdown: "fresh extracted saffron phrase" }] })
      .where(and(eq(schema.fileVersions.fileId, fileId), eq(schema.fileVersions.version, 1)));
    const [fileRow] = await server.deps.db
      .select({ updatedAt: schema.files.updatedAt, version: schema.files.version })
      .from(schema.files)
      .where(eq(schema.files.id, fileId));
    expect(fileRow?.updatedAt.getTime()).toBe(fixedTime.getTime());
    expect(fileRow?.version).toBe(1);

    await backfillSearch(server.deps);
    expect(await ids(ana, workspaceId, "saffron")).toEqual([`file:${fileId}`]);
    expect(await ids(ana, workspaceId, "cobalt")).toEqual([]);
  });

  test("backfillSearch reflects channel privacy flips in embed_state, preserves local mode, and skips unchanged pages", async () => {
    const { workspaceId, ana } = await team();
    const room = await seedChannel(server, workspaceId, { name: "boardroom", members: [ana] });
    const fileId = newId("file");
    const actor = { type: "person" as const, id: ana.user.id };
    await server.deps.db.insert(schema.files).values({
      id: fileId,
      workspaceId,
      title: "Board deck",
      kind: "document",
      version: 1,
      channelId: room,
      createdBy: actor,
      updatedBy: actor,
    });
    await server.deps.db.insert(schema.fileVersions).values({
      fileId,
      version: 1,
      content: { kind: "document", markdown: "quarterly boardroom strategy" },
      author: actor,
    });

    const cloudSearch = createSearchIndex({
      ...server.deps,
      config: { ...server.deps.config, search: { ...server.deps.config.search, embedder: { kind: "fake" } } },
    });
    const cloudDeps = { db: server.deps.db, search: cloudSearch };
    await reindex(cloudDeps, { kind: "file", id: fileId });

    const chunkState = async () =>
      server.deps.db
        .select({ id: schema.searchChunks.id, embedState: schema.searchChunks.embedState })
        .from(schema.searchChunks)
        .where(eq(schema.searchChunks.sourceId, fileId));

    const initial = await chunkState();
    expect(initial.map((r) => r.embedState)).toEqual(["pending"]);

    // First backfill syncs any earlier tests' files (indexed with embedder off) to cloud mode without touching fileId.
    await backfillSearch(cloudDeps, 2);
    expect(await chunkState()).toEqual(initial);

    // Subsequent unchanged pass skips reindexing completely across pages (same chunk ids, zero upsert calls).
    const upsertSpy = spyOn(cloudSearch, "withDb");
    try {
      await backfillSearch(cloudDeps, 2);
      expect(await chunkState()).toEqual(initial);
      expect(upsertSpy).not.toHaveBeenCalled();
    } finally {
      upsertSpy.mockRestore();
    }

    // Channel flips public -> private directly in DB: cloud backfill clears embed_state to none.
    await server.deps.db
      .update(schema.channels)
      .set({ visibility: "private" })
      .where(eq(schema.channels.id, room));
    await backfillSearch(cloudDeps, 2);
    expect((await chunkState()).map((r) => r.embedState)).toEqual(["none"]);

    // Under local embedding mode, private-channel files remain eligible (pending).
    const localSearch = createSearchIndex({
      ...server.deps,
      config: {
        ...server.deps.config,
        search: {
          ...server.deps.config.search,
          embedder: { kind: "local", url: "http://127.0.0.1:11434", model: "local-bge" },
        },
      },
    });
    await backfillSearch({ db: server.deps.db, search: localSearch }, 2);
    expect((await chunkState()).map((r) => r.embedState)).toEqual(["pending"]);

    // Flipping back to public under cloud mode re-queues embed_state to pending.
    await backfillSearch(cloudDeps, 2);
    expect((await chunkState()).map((r) => r.embedState)).toEqual(["none"]);
    await server.deps.db
      .update(schema.channels)
      .set({ visibility: "public" })
      .where(eq(schema.channels.id, room));
    await backfillSearch(cloudDeps, 2);
    expect((await chunkState()).map((r) => r.embedState)).toEqual(["pending"]);
  });
});

describe("search: operators and the format", () => {
  test("from:, in:, has:, is:thread and the kinds filter; the message's thread in the hit", async () => {
    const { workspaceId, general, ana, beto } = await team();
    await message(workspaceId, general, ana, "kiwi from ana https://example.com/kiwi");
    await message(workspaceId, general, beto, "kiwi from beto");
    const fromAna = await search(beto, workspaceId, "kiwi from:@ana");
    expect(fromAna.map((h) => h.snippet)).toEqual(["kiwi from ana https://example.com/kiwi"]);
    expect((await search(beto, workspaceId, "kiwi from:me")).map((h) => h.snippet)).toEqual([
      "kiwi from beto",
    ]);
    expect(await search(beto, workspaceId, "kiwi has:link")).toHaveLength(1);
    expect(await search(beto, workspaceId, "kiwi in:#general")).toHaveLength(2);
    expect(await search(beto, workspaceId, "kiwi in:#nowhere")).toEqual([]);
    expect(await search(beto, workspaceId, "kiwi", "&kinds=file")).toEqual([]);
    expect(await search(beto, workspaceId, "k")).toEqual([]);
  });
});

describe("Cmd+K palette", () => {
  test("groups on the server and the # and @ prefixes, only what the person reads", async () => {
    const { workspaceId, ana, caio } = await team();
    await seedChannel(server, workspaceId, { name: "salesforce-sync", members: [ana] });
    const palette = async (who: Person, q: string) =>
      body(await who.browser.fetch(`${W(workspaceId)}/search/palette?q=${encodeURIComponent(q)}`));
    const forCaio = await palette(caio, "#sales");
    expect(forCaio.channels.map((c: { name: string }) => c.name)).toEqual(["salesforce-sync"]);
    expect(forCaio.people).toEqual([]);
    const forAna = await palette(ana, "#sales");
    expect(forAna.channels.map((c: { name: string }) => c.name).sort()).toEqual(["sales", "salesforce-sync"]);
    const people = await palette(caio, "@beto");
    expect(people.channels).toEqual([]);
    expect(people.people.map((p: { name: string }) => p.name)).toEqual(["Beto"]);
    expect(await palette(caio, "")).toEqual({ channels: [], people: [], agents: [], hits: [] });
  });

  test("redacts opaque @(vanr:<kind>:<id>) wiki mentions before chunking for global search and Cmd+K (A3)", async () => {
    const { workspaceId, ana } = await team();
    const id = newId("pag");
    // Include one mention in the first sentence and one spanning across the 1500-char chunk boundary.
    const filler = `${"alpha ".repeat(248)}boundary `;
    const pageBody = `Revisar @(vanr:issue:iss_7) hoje.\n\n${filler}@(vanr:person:usr_secret_boundary) fim.`;
    await server.deps.db.insert(schema.knowledgePages).values({
      id,
      workspaceId,
      slug: "mention-redaction-page",
      title: "Mention redaction",
      body: pageBody,
      version: 1,
      updatedBy: { type: "person", id: ana.user.id },
    });
    await reindex(server.deps, { kind: "wiki", id });

    const hits = await search(ana, workspaceId, "revisar");
    expect(hits).toHaveLength(1);
    expect(hits[0]?.snippet).toContain("Revisar hoje.");
    expect(hits[0]?.snippet).not.toContain("@(vanr:");
    expect(hits[0]?.snippet).not.toContain("iss_7");

    // Raw mention IDs must not match search queries, including mentions near chunk boundaries.
    expect(await search(ana, workspaceId, "iss_7")).toEqual([]);
    expect(await search(ana, workspaceId, "usr_secret_boundary")).toEqual([]);

    const paletteRes = await body(
      await ana.browser.fetch(`${W(workspaceId)}/search/palette?q=${encodeURIComponent("revisar")}`),
    );
    expect(paletteRes.hits[0]?.snippet).not.toContain("@(vanr:");
    expect(paletteRes.hits[0]?.snippet).not.toContain("iss_7");
  });
});

describe("ask mode", () => {
  test("answers from what the person reads, citing it; the window caps the questions; the test model costs nothing", async () => {
    const { workspaceId, general, ana } = await team();
    await message(workspaceId, general, ana, "the onboarding checklist lives in the wiki");
    const ledgerBefore = await server.deps.db.select().from(schema.usageLines);
    const ask = () =>
      ana.browser.json(`${W(workspaceId)}/search/ask`, "POST", { q: "where is the onboarding checklist?" });
    const first = await ask();
    expect(first.status).toBe(200);
    const answer = await body(first);
    expect(answer.testModel).toBe(true);
    expect(answer.sources.length).toBeGreaterThan(0);
    expect(answer.blocks.map((b: { text: string }) => b.text).join(" ")).toContain("onboarding checklist");
    expect(answer.blocks.flatMap((b: { sources: number[] }) => b.sources)).toContain(1);
    for (let i = 1; i < ASK_LIMIT.max; i++) expect((await ask()).status).toBe(200);
    const capped = await ask();
    expect(capped.status).toBe(429);
    expect(await failure(capped)).toMatchObject({ code: "search.ask_limit", params: { max: ASK_LIMIT.max } });
    // The test model answered: nothing goes into the ledger.
    expect(await server.deps.db.select().from(schema.usageLines)).toHaveLength(ledgerBefore.length);
    // The body is validated before anything else.
    expect((await ana.browser.json(`${W(workspaceId)}/search/ask`, "POST", { q: "x" })).status).toBe(400);
  });
});
