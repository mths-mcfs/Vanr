// The live wiki (T6): a draft with autosave and reconciliation by parentVersion (P0-03), co-editing, the
// agent's presence and cursor (P0-04), and the attacks on the collaboration socket.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schema } from "@vanr/engine/db";
import { and, eq } from "drizzle-orm";
import * as Y from "yjs";
import type { RunningServer } from "../src/server";
import { MAX_BODY, pageBySlug, savePage } from "../src/wiki";
import { createProposal } from "../src/wiki-annotations";
import { COLLAB_PATH, MAX_UPDATE } from "../src/wiki-collab";
import { readSchemaVersion, wikiMarkdown, YFRAGMENT, YMETA } from "../src/wiki-md";
import { type Browser, holdNextIndexWrite, SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { memberOf, type Person, seedWorkspace } from "./seed";
import { apiError, wikiApi } from "./wiki-api";
import { connect, rawSocket, unloaded, until } from "./wiki-live";

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer({ wikiDebounceMs: 50 });
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@collab.test`;
const withApi = (p: Person) => ({ ...p, api: { wiki: wikiApi(p.browser) } });

async function team() {
  const ana = withApi(await signedIn(server, "Ana", email("ana")));
  const { workspaceId } = await seedWorkspace(server, ana, "Live");
  const beto = withApi(await memberOf(server, workspaceId, "Beto", email("beto")));
  return { workspaceId, ana, beto };
}

const docRow = async (slug: string, workspaceId: string, srv = server) => {
  const page = await pageBySlug(srv.deps.db, { workspaceId, system: true }, slug);
  const [d] = await srv.deps.db
    .select()
    .from(schema.wikiPageDocs)
    .where(eq(schema.wikiPageDocs.pageId, page.id));
  return d;
};

const BODY = "# Plan\n\nOne.\n\nTwo.\n\nThree.\n";

describe("co-editing, presence and draft (P0-03, P0-04)", () => {
  test("two people edit together; the server stamps the presence; publishing becomes a version", async () => {
    const { workspaceId, ana, beto } = await team();
    const page = await ana.api.wiki.createWikiPage(workspaceId, { title: "Plan", body: BODY });
    const name = `wiki/${workspaceId}/${page.slug}`;
    const a = connect(server, ana.browser, workspaceId, name);
    const b = connect(server, beto.browser, workspaceId, name);
    await Promise.all([a.synced, b.synced]);
    expect(await b.md(BODY)).toBe(BODY);

    await a.edit((md) => md.replace("One.", "One, edited live."));
    await until(async () => (await b.md()).includes("One, edited live."));

    // Attack: Ana tries to show up as an agent (or as another person) in the presence.
    a.provider.setAwarenessField("user", { id: "agt_fake", name: "Fake Agent", kind: "agent" });
    await until(() =>
      [...(b.provider.awareness?.getStates().values() ?? [])].some((s) => s.user?.id === ana.user.id),
    );
    const anaState = [...(b.provider.awareness?.getStates().values() ?? [])].find(
      (s) => s.user?.id === ana.user.id,
    );
    expect(anaState?.user).toMatchObject({ id: ana.user.id, name: "Ana", kind: "person" });
    expect(
      [...(b.provider.awareness?.getStates().values() ?? [])].some((s) => s.user?.kind === "agent"),
    ).toBe(false);

    // Draft: the published version is still 1; the draft is dirty and saved (autosave).
    await until(async () => (await docRow(page.slug, workspaceId))?.dirty === true);
    const draft = await beto.api.wiki.getWikiPage(workspaceId, page.slug);
    expect(draft).toMatchObject({ version: 1, body: BODY, draft: { parentVersion: 1, dirty: true } });
    expect(draft.draft?.editors).toEqual([{ type: "person", id: ana.user.id }]);
    const saved = new Y.Doc();
    Y.applyUpdate(
      saved,
      new Uint8Array(Buffer.from((await docRow(page.slug, workspaceId))?.state ?? "", "base64")),
    );
    expect(saved.getXmlFragment(YFRAGMENT).toString()).toContain("One, edited live.");

    const published = await beto.api.wiki.publishWikiPageDraft(workspaceId, page.slug);
    expect(published).toMatchObject({
      version: 2,
      body: "# Plan\n\nOne, edited live.\n\nTwo.\n\nThree.\n",
      draft: { parentVersion: 2, dirty: false, editors: [] },
    });
    expect(published.history[0]).toMatchObject({
      note: "publish",
      author: { type: "person", id: beto.user.id },
    });
    await until(() => a.stateless.some((s) => s.type === "published" && s.version === 2));
    // Publishing without a change creates no version.
    expect((await ana.api.wiki.publishWikiPageDraft(workspaceId, page.slug)).version).toBe(2);
    a.close();
    b.close();
  });

  test("the end of the session publishes the draft with who edited; without an edit there is no version", async () => {
    const { workspaceId, ana, beto } = await team();
    const page = await ana.api.wiki.createWikiPage(workspaceId, { title: "Session", body: BODY });
    const name = `wiki/${workspaceId}/${page.slug}`;
    const only = connect(server, beto.browser, workspaceId, name);
    await only.synced;
    only.close();
    await unloaded(server);
    expect((await ana.api.wiki.getWikiPage(workspaceId, page.slug)).version).toBe(1);

    const b = connect(server, beto.browser, workspaceId, name);
    await b.synced;
    await b.edit((md) => `${md.trimEnd()}\n\nFour.\n`);
    await until(async () => (await docRow(page.slug, workspaceId))?.dirty === true);
    b.close();
    await until(async () => (await ana.api.wiki.getWikiPage(workspaceId, page.slug)).version === 2);
    const v2 = await ana.api.wiki.getWikiPage(workspaceId, page.slug);
    expect(v2.body).toBe(`${BODY}\nFour.\n`);
    expect(v2.history[0]).toMatchObject({ note: "session", author: { type: "person", id: beto.user.id } });
    expect(v2.draft).toMatchObject({ parentVersion: 2, dirty: false });
  });

  test("an API save enters the session: it merges with the draft (parentVersion) or marks a conflict", async () => {
    const { workspaceId, ana, beto } = await team();
    const page = await ana.api.wiki.createWikiPage(workspaceId, { title: "Merge", body: BODY });
    const name = `wiki/${workspaceId}/${page.slug}`;
    const a = connect(server, ana.browser, workspaceId, name);
    await a.synced;
    await a.edit((md) => md.replace("One.", "One (draft)."));
    await until(async () => (await docRow(page.slug, workspaceId))?.dirty === true);

    // Beto saves through the API (another tab, no session) in another paragraph, over version 1.
    await beto.api.wiki.replaceWikiPage(workspaceId, page.slug, {
      body: BODY.replace("Three.", "Three (API)."),
      parentVersion: 1,
    });
    await until(async () => (await a.md()).includes("Three (API)."));
    expect(await a.md()).toContain("One (draft).");
    await until(async () => (await docRow(page.slug, workspaceId))?.parentVersion === 2);
    const merged = await ana.api.wiki.publishWikiPageDraft(workspaceId, page.slug);
    expect(merged).toMatchObject({ version: 3, body: "# Plan\n\nOne (draft).\n\nTwo.\n\nThree (API).\n" });

    // Now both change the same paragraph: a conflict, the draft stays as it is.
    await a.edit((md) => md.replace("Two.", "Two (draft)."));
    await until(async () => (await docRow(page.slug, workspaceId))?.dirty === true);
    await beto.api.wiki.replaceWikiPage(workspaceId, page.slug, {
      body: merged.body.replace("Two.", "Two (API)."),
      parentVersion: 3,
    });
    await until(() => a.stateless.some((s) => s.type === "conflict" && s.version === 4));
    expect(await a.md()).toContain("Two (draft).");
    const conflict = await apiError(ana.api.wiki.publishWikiPageDraft(workspaceId, page.slug));
    expect(conflict).toMatchObject({ status: 409, code: "wiki.stale_draft" });
    const forced = await ana.api.wiki.publishWikiPageDraft(workspaceId, page.slug, true);
    expect(forced).toMatchObject({
      version: 5,
      body: "# Plan\n\nOne (draft).\n\nTwo (draft).\n\nThree (API).\n",
    });

    // Discarding brings the document back to the published version.
    await a.edit((md) => md.replace("One (draft).", "Junk."));
    await until(async () => (await docRow(page.slug, workspaceId))?.dirty === true);
    await ana.api.wiki.deleteWikiPageDraft(workspaceId, page.slug);
    await until(async () => !(await a.md()).includes("Junk."));
    expect((await docRow(page.slug, workspaceId))?.dirty).toBe(false);
    a.close();
  });

  test("the saved draft survives the session: whoever opens later gets the text and the new version", async () => {
    const { workspaceId, ana, beto } = await team();
    const page = await ana.api.wiki.createWikiPage(workspaceId, { title: "Saved", body: BODY });
    const name = `wiki/${workspaceId}/${page.slug}`;
    const a = connect(server, ana.browser, workspaceId, name);
    await a.synced;
    await a.edit((md) => md.replace("Two.", "Two (draft)."));
    await until(async () => (await docRow(page.slug, workspaceId))?.dirty === true);
    // A new version in the same paragraph: the end of the session doesn't publish over it (conflict).
    await beto.api.wiki.replaceWikiPage(workspaceId, page.slug, {
      body: BODY.replace("Two.", "Two (API)."),
      parentVersion: 1,
    });
    await until(() => a.stateless.some((s) => s.type === "conflict"));
    a.close();
    await unloaded(server);
    expect((await ana.api.wiki.getWikiPage(workspaceId, page.slug)).version).toBe(2);
    const b = connect(server, beto.browser, workspaceId, name);
    await b.synced;
    expect(await b.md()).toContain("Two (draft).");
    expect((await docRow(page.slug, workspaceId))?.parentVersion).toBe(1);
    // Without a conflict, the new version that arrives with the session closed goes into the saved draft.
    b.close();
    await unloaded(server);
    await ana.api.wiki.deleteWikiPageDraft(workspaceId, page.slug);
    await beto.api.wiki.replaceWikiPage(workspaceId, page.slug, {
      body: BODY.replace("One.", "One (offline)."),
      parentVersion: 2,
    });
    await server.deps.wikiLive.settled();
    const c = connect(server, ana.browser, workspaceId, name);
    await c.synced;
    expect(await c.md()).toContain("One (offline).");
    c.close();
  });

  test("the agent's cursor: the agent's change arrives with a blue presence on the changed block", async () => {
    const { workspaceId, ana } = await team();
    const page = await ana.api.wiki.createWikiPage(workspaceId, { title: "Agent", body: BODY });
    const a = connect(server, ana.browser, workspaceId, `wiki/${workspaceId}/${page.slug}`);
    await a.synced;
    const row = await pageBySlug(server.deps.db, { workspaceId, system: true }, page.slug);
    await savePage(server.deps, {
      row,
      author: { type: "agent", id: "agt_writer" },
      canBypassLock: false,
      parentVersion: 1,
      body: BODY.replace("Three.", "Three, revised by the agent."),
    });
    await until(async () => (await a.md()).includes("revised by the agent"));
    await until(() =>
      [...(a.provider.awareness?.getStates().values() ?? [])].some((s) => s.user?.kind === "agent"),
    );
    const agent = [...(a.provider.awareness?.getStates().values() ?? [])].find(
      (s) => s.user?.kind === "agent",
    );
    expect(agent?.user).toMatchObject({ id: "agt_writer", color: "#2f6fed", kind: "agent" });
    // The cursor points to the block the agent changed.
    const rel = Y.createRelativePositionFromJSON(agent?.cursor?.anchor);
    const abs = Y.createAbsolutePositionFromRelativePosition(rel, a.doc);
    const block = abs?.type as Y.XmlElement | undefined;
    expect(block?.toString()).toContain("revised by the agent");
    a.close();
  });
});

describe("publishing after a quiet period (P0-03)", () => {
  test(
    "after the configured quiet, the draft becomes a version by itself",
    async () => {
      const quick = await startTestServer({ wikiIdlePublishMs: 300, wikiDebounceMs: 50 });
      try {
        const ana = withApi(await signedIn(quick, "Ana", email("ana")));
        const { workspaceId } = await seedWorkspace(quick, ana, "Quick");
        const page = await ana.api.wiki.createWikiPage(workspaceId, { title: "Quiet", body: BODY });
        const a = connect(quick, ana.browser, workspaceId, `wiki/${workspaceId}/${page.slug}`);
        await a.synced;
        await a.edit((md) => md.replace("One.", "One, quiet."));
        await until(async () => (await ana.api.wiki.getWikiPage(workspaceId, page.slug)).version === 2);
        const v2 = await ana.api.wiki.getWikiPage(workspaceId, page.slug);
        expect(v2.history[0]).toMatchObject({ note: "idle", author: { type: "person", id: ana.user.id } });
        expect(v2.body).toContain("One, quiet.");
        a.close();
      } finally {
        await quick.stop();
      }
    },
    SERVER_TEST_MS * 2,
  );
});

describe("publishing while someone types (P0-03)", () => {
  test(
    "what someone types while the version is saved stays in the draft and goes into the next version",
    async () => {
      // The search holds the end of the save: it is the window in which the person keeps typing.
      // A clock that moves a millisecond per read: the typing person's right, read at the connection, stays
      // within RIGHT_TTL_MS however slow the host is, so their update is applied while the save is held (a
      // fresh read would wait for the held transaction on PGlite).
      let tick = Date.now();
      const slow = await startTestServer({ wikiDebounceMs: 50, now: () => new Date(tick++) });
      try {
        const ana = withApi(await signedIn(slow, "Ana", email("ana")));
        const { workspaceId } = await seedWorkspace(slow, ana, "Race");
        const page = await ana.api.wiki.createWikiPage(workspaceId, {
          title: "Race",
          body: "One.\n\nTwo.\n",
        });
        const a = connect(slow, ana.browser, workspaceId, `wiki/${workspaceId}/${page.slug}`);
        await a.synced;
        await a.edit((md) => md.replace("One.", "One edited."));
        await until(
          async () => (await ana.api.wiki.getWikiPage(workspaceId, page.slug)).draft?.dirty === true,
        );

        const v2 = await holdNextIndexWrite(slow, async (hold) => {
          const published = ana.api.wiki.publishWikiPageDraft(workspaceId, page.slug);
          await hold.begun;
          await a.edit((md) => `${md.trimEnd()}\n\nThree, typed during the publish.\n`);
          // The update waits in the page's queue, which the publish holds through its save: it is applied
          // (and acknowledged) right after the version, on top of it, never inside it.
          expect(a.provider.hasUnsyncedChanges).toBe(true);
          hold.release();
          return published;
        });
        expect(v2.body).toBe("One edited.\n\nTwo.\n");
        await until(() => !a.provider.hasUnsyncedChanges);
        await until(
          async () => (await ana.api.wiki.getWikiPage(workspaceId, page.slug)).draft?.dirty === true,
        );

        // A version from outside merges with the draft instead of erasing what was typed.
        await ana.api.wiki.replaceWikiPage(workspaceId, page.slug, {
          body: "One edited.\n\nTwo (API).\n",
          parentVersion: 2,
        });
        await until(async () => (await a.md()).includes("Two (API)."));
        expect(await a.md()).toContain("Three, typed during the publish.");
        a.close();
        await until(async () => (await ana.api.wiki.getWikiPage(workspaceId, page.slug)).version === 4);
        expect((await ana.api.wiki.getWikiPage(workspaceId, page.slug)).body).toBe(
          "One edited.\n\nTwo (API).\n\nThree, typed during the publish.\n",
        );
      } finally {
        await slow.stop();
      }
    },
    SERVER_TEST_MS * 2,
  );
});

describe("attacks on the collaboration socket", () => {
  test("another site's origin, no session and a non-member of the workspace: rejected before the upgrade", async () => {
    const { workspaceId, ana } = await team();
    const stranger = await signedIn(server, "Zed", email("zed"));
    const cookie = (b: Browser) => [...b.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    const url = `${server.url}${COLLAB_PATH}?workspaceId=${workspaceId}`;
    const evil = await fetch(url, {
      headers: { origin: "https://evil.example", cookie: cookie(ana.browser) },
    });
    expect(evil.status).toBe(403);
    expect((await fetch(url, { headers: { origin: server.url } })).status).toBe(401);
    expect(
      (await fetch(url, { headers: { origin: server.url, cookie: cookie(stranger.browser) } })).status,
    ).toBe(404);
    // All good, but without asking for a WebSocket.
    expect((await fetch(url, { headers: { origin: server.url, cookie: cookie(ana.browser) } })).status).toBe(
      426,
    );
  });

  test("another workspace's document, a page in the trash or one that doesn't exist: authentication fails", async () => {
    const one = await team();
    const two = await team();
    const secret = await one.ana.api.wiki.createWikiPage(one.workspaceId, {
      title: "Secret",
      body: "password",
    });
    // Two opens the socket in its own workspace and asks for the other one's document.
    const cross = connect(server, two.ana.browser, two.workspaceId, `wiki/${one.workspaceId}/${secret.slug}`);
    await expect(cross.synced).rejects.toThrow(/auth/);
    expect(cross.doc.getXmlFragment(YFRAGMENT).length).toBe(0);
    cross.close();
    const missing = connect(
      server,
      one.ana.browser,
      one.workspaceId,
      `wiki/${one.workspaceId}/does-not-exist`,
    );
    await expect(missing.synced).rejects.toThrow(/auth/);
    missing.close();
    const weird = connect(
      server,
      one.ana.browser,
      one.workspaceId,
      `other/${one.workspaceId}/${secret.slug}`,
    );
    await expect(weird.synced).rejects.toThrow(/auth/);
    weird.close();
    await one.ana.api.wiki.deleteWikiPage(one.workspaceId, secret.slug);
    const trashed = connect(
      server,
      one.ana.browser,
      one.workspaceId,
      `wiki/${one.workspaceId}/${secret.slug}`,
    );
    await expect(trashed.synced).rejects.toThrow(/auth/);
    trashed.close();
  });

  test("a locked page: a member only reads; their write reaches nobody, not even the draft", async () => {
    const { workspaceId, ana, beto } = await team();
    const page = await ana.api.wiki.createWikiPage(workspaceId, { title: "Locked", body: BODY });
    await ana.api.wiki.lockWikiPage(workspaceId, page.slug, true);
    const name = `wiki/${workspaceId}/${page.slug}`;
    const admin = connect(server, ana.browser, workspaceId, name);
    const member = connect(server, beto.browser, workspaceId, name);
    await Promise.all([admin.synced, member.synced]);
    await member.edit((md) => md.replace("One.", "INTRUSION."));
    // The server answers the rejected update with SyncStatus false (it applied nothing).
    await until(() => member.syncStatus.includes(false));
    await server.deps.wikiLive.settled();
    expect(await admin.md()).not.toContain("INTRUSION");
    expect((await docRow(page.slug, workspaceId))?.dirty).toBe(false);
    expect((await apiError(beto.api.wiki.publishWikiPageDraft(workspaceId, page.slug))).status).toBe(403);
    expect((await apiError(beto.api.wiki.deleteWikiPageDraft(workspaceId, page.slug))).status).toBe(403);
    // Unlocking drops the connections; on reconnecting, the check applies again.
    admin.close();
    member.close();
  });

  test("locking with the session open drops whoever isn't an admin", async () => {
    const { workspaceId, ana, beto } = await team();
    const page = await ana.api.wiki.createWikiPage(workspaceId, { title: "Lock later", body: BODY });
    const member = connect(server, beto.browser, workspaceId, `wiki/${workspaceId}/${page.slug}`);
    await member.synced;
    let closed = false;
    member.provider.on("close", () => {
      closed = true;
    });
    await ana.api.wiki.lockWikiPage(workspaceId, page.slug, true);
    await until(() => closed);
    member.close();
  });

  test("attack: a restricted page rejects whoever doesn't read it; restricting with the session open drops who lost it", async () => {
    const { workspaceId, ana, beto } = await team();
    const page = await ana.api.wiki.createWikiPage(workspaceId, { title: "Restricted live", body: BODY });
    const name = `wiki/${workspaceId}/${page.slug}`;
    const member = connect(server, beto.browser, workspaceId, name);
    await member.synced;
    let closed = false;
    member.provider.on("close", () => {
      closed = true;
    });
    const set = await ana.api.wiki.setWikiPageAccess(workspaceId, page.slug, {
      kind: "private",
      userIds: [],
      agentIds: [],
    });
    await until(() => closed);
    member.close();
    // Restricting changed the slug: neither the old address nor the new one opens for Beto.
    const moved = `wiki/${workspaceId}/${set.slug}`;
    for (const doc of [name, moved]) {
      const again = connect(server, beto.browser, workspaceId, doc);
      await expect(again.synced).rejects.toThrow(/auth/);
      expect(again.doc.getXmlFragment(YFRAGMENT).length).toBe(0);
      again.close();
    }
    const owner = connect(server, ana.browser, workspaceId, moved);
    await owner.synced;
    expect(await owner.md()).toContain("One.");
    owner.close();
    // Already restricted, the slug stays: taking Beto off the list drops his open connection by the access.
    await ana.api.wiki.setWikiPageAccess(workspaceId, set.slug, {
      kind: "private",
      userIds: [beto.user.id],
      agentIds: [],
    });
    const listed = connect(server, beto.browser, workspaceId, moved);
    await listed.synced;
    let dropped = false;
    listed.provider.on("close", () => {
      dropped = true;
    });
    const same = await ana.api.wiki.setWikiPageAccess(workspaceId, set.slug, {
      kind: "private",
      userIds: [],
      agentIds: [],
    });
    expect(same.slug).toBe(set.slug);
    await until(() => dropped);
    listed.close();
  });

  test("a giant Yjs message is rejected", async () => {
    const { workspaceId, ana, beto } = await team();
    const page = await ana.api.wiki.createWikiPage(workspaceId, { title: "Big", body: BODY });
    const name = `wiki/${workspaceId}/${page.slug}`;
    const a = connect(server, ana.browser, workspaceId, name);
    const b = connect(server, beto.browser, workspaceId, name);
    await Promise.all([a.synced, b.synced]);
    let dropped = false;
    b.provider.on("close", () => {
      dropped = true;
    });
    const huge = "x".repeat(MAX_UPDATE + 1024);
    const para = new Y.XmlElement("paragraph");
    para.insert(0, [new Y.XmlText(huge)]);
    b.doc.getXmlFragment(YFRAGMENT).push([para]);
    // The server closes the sender's connection instead of applying the update.
    await until(() => dropped);
    await server.deps.wikiLive.settled();
    expect((await a.md()).length).toBeLessThan(1000);
    expect((await docRow(page.slug, workspaceId))?.state.length ?? 0).toBeLessThan(100_000);
    a.close();
    b.close();
  });
});

describe("the live session without a test in the origin", () => {
  test("the page leaves memory once everyone left", async () => {
    const { workspaceId, ana, beto } = await team();
    const page = await ana.api.wiki.createWikiPage(workspaceId, { title: "Memory", body: BODY });
    const name = `wiki/${workspaceId}/${page.slug}`;
    const a = connect(server, ana.browser, workspaceId, name);
    const b = connect(server, beto.browser, workspaceId, name);
    await Promise.all([a.synced, b.synced]);
    expect(server.deps.wikiLive.loaded()).toBeGreaterThanOrEqual(1);
    a.close();
    await b.edit((md) => md.replace("One.", "One, last one out."));
    await until(() => !b.provider.hasUnsyncedChanges);
    b.close();
    await unloaded(server);
    // The last one out published on the way out: nothing was held back in memory.
    const now = await ana.api.wiki.getWikiPage(workspaceId, page.slug);
    expect(now).toMatchObject({ version: 2, draft: { dirty: false } });
    expect(now.body).toContain("One, last one out.");
  });

  test("restoring a version while someone edits: the draft merges with the restored version", async () => {
    const { workspaceId, ana, beto } = await team();
    const page = await ana.api.wiki.createWikiPage(workspaceId, { title: "Restore live", body: BODY });
    await beto.api.wiki.replaceWikiPage(workspaceId, page.slug, {
      body: BODY.replace("Three.", "Three (v2)."),
      parentVersion: 1,
    });
    const a = connect(server, ana.browser, workspaceId, `wiki/${workspaceId}/${page.slug}`);
    await a.synced;
    await a.edit((md) => md.replace("One.", "One (draft)."));
    await until(async () => (await docRow(page.slug, workspaceId))?.dirty === true);
    const restored = await beto.api.wiki.restoreWikiPageVersion(workspaceId, page.slug, 1, 2);
    expect(restored).toMatchObject({ version: 3, body: BODY });
    await until(async () => !(await a.md()).includes("Three (v2)."));
    expect(await a.md()).toContain("One (draft).");
    expect(await a.md()).toContain("Three.");
    await until(async () => (await docRow(page.slug, workspaceId))?.parentVersion === 3);
    const published = await ana.api.wiki.publishWikiPageDraft(workspaceId, page.slug);
    expect(published).toMatchObject({ version: 4, body: BODY.replace("One.", "One (draft).") });
    a.close();
  });

  test("deleting a page with people inside closes their session without publishing the draft", async () => {
    const { workspaceId, ana } = await team();
    const page = await ana.api.wiki.createWikiPage(workspaceId, { title: "Delete live", body: BODY });
    const name = `wiki/${workspaceId}/${page.slug}`;
    const a = connect(server, ana.browser, workspaceId, name);
    await a.synced;
    let closed = false;
    a.provider.on("close", () => {
      closed = true;
    });
    await a.edit((md) => md.replace("One.", "One, never published."));
    await until(async () => (await docRow(page.slug, workspaceId))?.dirty === true);
    await ana.api.wiki.deleteWikiPage(workspaceId, page.slug);
    await until(() => closed);
    a.close();
    await unloaded(server);
    const [trashed] = await ana.api.wiki.getWikiTrash(workspaceId);
    expect(trashed?.slug).toBe(page.slug);
    const back = await ana.api.wiki.restoreWikiTrash(workspaceId, page.slug);
    expect(back).toMatchObject({ version: 1, body: BODY });
    // The draft is still saved: whoever reopens the page finds the text that wasn't published.
    const c = connect(server, ana.browser, workspaceId, name);
    await c.synced;
    expect(await c.md()).toContain("One, never published.");
    c.close();
  });

  test(
    "stopping the server with an edit not yet saved loses no text",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "vanr-wiki-"));
      try {
        // No autosave before the stop: the edit lives only in the server's memory.
        const first = await startTestServer({ env: { DATA_DIR: dir }, wikiDebounceMs: 600_000 });
        const ana = withApi(await signedIn(first, "Ana", email("ana")));
        const { workspaceId } = await seedWorkspace(first, ana, "Shutdown");
        const page = await ana.api.wiki.createWikiPage(workspaceId, { title: "Shutdown", body: BODY });
        const a = connect(first, ana.browser, workspaceId, `wiki/${workspaceId}/${page.slug}`);
        await a.synced;
        await a.edit((md) => md.replace("Two.", "Two, typed just before the stop."));
        await until(() => !a.provider.hasUnsyncedChanges);
        expect((await docRow(page.slug, workspaceId, first))?.dirty).toBe(false);
        await first.stop();
        a.close();

        const second = await startTestServer({ env: { DATA_DIR: dir } });
        try {
          const row = await pageBySlug(second.deps.db, { workspaceId, system: true }, page.slug);
          expect(row.version).toBe(2);
          expect(row.body).toBe(BODY.replace("Two.", "Two, typed just before the stop."));
          expect((await docRow(page.slug, workspaceId, second))?.dirty).toBe(false);
        } finally {
          await second.stop();
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    SERVER_TEST_MS * 2,
  );

  test("promoting a policy closes an open member write tab and drops unpublished member edits", async () => {
    const { workspaceId, ana, beto } = await team();
    const page = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Discount policy",
      body: "No discount above 10%.",
    });
    const metaRes = await ana.browser.fetch(
      `${server.url}/api/v1/workspaces/${workspaceId}/wiki/pages/${page.slug}/meta`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ docKind: "policy", parentVersion: page.version }),
      },
    );
    expect(metaRes.status).toBe(200);
    const meta = (await metaRes.json()) as { version: number };

    const name = `wiki/${workspaceId}/${page.slug}`;
    const b = connect(server, beto.browser, workspaceId, name);
    await b.synced;
    const memberCloseCodes: number[] = [];
    b.provider.on("close", ({ event }: { event: { code?: number } }) => {
      if (typeof event?.code === "number") memberCloseCodes.push(event.code);
    });
    await b.edit((md) => md.replace("10%", "90%"));
    await until(async () => (await docRow(page.slug, workspaceId))?.dirty === true);

    const promoteRes = await ana.browser.fetch(
      `${server.url}/api/v1/workspaces/${workspaceId}/wiki/pages/${page.slug}/promote`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ parentVersion: meta.version }),
      },
    );
    expect(promoteRes.status).toBe(200);
    await until(() => memberCloseCodes.length > 0);
    expect(memberCloseCodes[0]).toBe(4409);
    b.close();

    // Admin opens the promoted policy, appends a review note, and publishes: member's "90%" must never appear.
    const a = connect(server, ana.browser, workspaceId, name);
    await a.synced;
    await until(async () => (await a.md()).includes("10%"));
    expect(await a.md()).not.toContain("90%");
    await a.edit((md) => `${md}\n\nReviewed.`);
    await until(async () => (await docRow(page.slug, workspaceId))?.dirty === true);
    const published = await ana.api.wiki.publishWikiPageDraft(workspaceId, page.slug);
    expect(published.body).toContain("No discount above 10%.");
    expect(published.body).toContain("Reviewed.");
    expect(published.body).not.toContain("90%");
    a.close();
  });

  test("rejects outdated schemaVersion with 4414 and legacy unversioned tabs with 4403 before syncing (F1/S5)", async () => {
    const { workspaceId, ana, beto } = await team();
    const richBody = [
      "Hello @(vanr:person:usr_1) with ==**bold** highlight==.",
      "",
      "<details><summary>Checklist</summary>",
      "",
      "- [x] Verified",
      "",
      "</details>",
      "",
    ].join("\n");
    const page = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Schema gated",
      body: richBody,
    });
    const name = `wiki/${workspaceId}/${page.slug}`;

    // Up-to-date v2 client opens the rich document cleanly with zero Yjs writes.
    const current = connect(server, ana.browser, workspaceId, name);
    await current.synced;
    expect(await current.md(richBody)).toBe(richBody);

    // Explicit outdated schemaVersion=1 gets 4414; legacy v1 tabs omitting schemaVersion get 4403
    // (a terminal code the v1 web client already stops retrying on without looping).
    for (const [version, expectedCode] of [
      [1, 4414],
      [null, 4403],
    ] as const) {
      const outdated = connect(server, beto.browser, workspaceId, name, { schemaVersion: version });
      await until(() => outdated.closeCodes.length > 0);
      expect(outdated.closeCodes[0]).toBe(expectedCode);
      expect(outdated.doc.getXmlFragment(YFRAGMENT).length).toBe(0);
      outdated.close();

      // Raw socket also closes with the expected code without delivering any Hocuspocus message.
      const raw = await rawSocket(server, beto.browser, workspaceId, version);
      expect(await raw.closed).toBe(expectedCode);
      expect(raw.received).toEqual([]);
    }

    // The v2 document on the server remains completely intact and clean.
    expect(await current.md(richBody)).toBe(richBody);
    expect((await docRow(page.slug, workspaceId))?.dirty).toBe(false);
    current.close();
  });

  test("upgrades legacy v1 persisted wiki_page_docs.state once on load without attributing edits to the reader (S2)", async () => {
    const { workspaceId, ana, beto } = await team();
    const body = [
      "Before ==hello world== and @(vanr:person:usr_1).",
      "",
      "<details><summary>Summary</summary>",
      "",
      "Body text.",
      "",
      "</details>",
      "",
      "After.",
      "",
    ].join("\n");

    // Helper building a v1-style Y.Doc (wiki_raw for `==...==`, raw HTML `<details>`, plain text mention).
    const buildV1State = (extraParagraph?: string) => {
      const ydoc = new Y.Doc();
      const frag = ydoc.getXmlFragment(YFRAGMENT);
      const p1 = new Y.XmlElement("paragraph");
      const rawMark = new Y.XmlElement("wiki_raw");
      rawMark.setAttribute("raw", "==hello world==");
      p1.insert(0, [new Y.XmlText("Before "), rawMark, new Y.XmlText(" and @(vanr:person:usr_1).")]);

      const pOpen = new Y.XmlElement("paragraph");
      const hOpen = new Y.XmlElement("html");
      hOpen.setAttribute("value", "<details><summary>Summary</summary>");
      pOpen.insert(0, [hOpen]);

      const pBody = new Y.XmlElement("paragraph");
      pBody.insert(0, [new Y.XmlText("Body text.")]);

      const pClose = new Y.XmlElement("paragraph");
      const hClose = new Y.XmlElement("html");
      hClose.setAttribute("value", "</details>");
      pClose.insert(0, [hClose]);

      const pAfter = new Y.XmlElement("paragraph");
      pAfter.insert(0, [new Y.XmlText("After.")]);

      const blocks = [p1, pOpen, pBody, pClose, pAfter];
      if (extraParagraph) {
        const pExtra = new Y.XmlElement("paragraph");
        pExtra.insert(0, [new Y.XmlText(extraParagraph)]);
        blocks.push(pExtra);
      }
      frag.push(blocks);
      const b64 = Buffer.from(Y.encodeStateAsUpdate(ydoc)).toString("base64");
      ydoc.destroy();
      return b64;
    };

    // 1. Clean v1 saved state (`dirty: false`): upgrades to v2 nodes once with 0 edits attributed to Ana.
    const cleanPage = await ana.api.wiki.createWikiPage(workspaceId, { title: "Legacy clean", body });
    const cleanRow = await pageBySlug(server.deps.db, { workspaceId, system: true }, cleanPage.slug);
    await server.deps.db.insert(schema.wikiPageDocs).values({
      pageId: cleanRow.id,
      state: buildV1State(),
      parentVersion: cleanRow.version,
      dirty: false,
      editors: [],
      editedAt: null,
      updatedAt: new Date(),
    });

    const c1 = connect(server, ana.browser, workspaceId, `wiki/${workspaceId}/${cleanPage.slug}`);
    await c1.synced;
    const md = await wikiMarkdown();
    const pm1 = md.fromYDoc(c1.doc);
    expect(pm1.eq(md.parse(body))).toBe(true);
    expect(await c1.md(body)).toBe(body);
    const upgradedCleanRow = await docRow(cleanPage.slug, workspaceId);
    expect(upgradedCleanRow?.dirty).toBe(false);
    expect(upgradedCleanRow?.editors).toEqual([]);
    c1.close();
    await unloaded(server);

    // Reopening the already-upgraded state keeps the exact persisted bytes without re-seeding.
    const stateAfterFirst = (await docRow(cleanPage.slug, workspaceId))?.state;
    const c2 = connect(server, beto.browser, workspaceId, `wiki/${workspaceId}/${cleanPage.slug}`);
    await c2.synced;
    expect(md.fromYDoc(c2.doc).eq(md.parse(body))).toBe(true);
    expect((await docRow(cleanPage.slug, workspaceId))?.state).toBe(stateAfterFirst);
    c2.close();
    await unloaded(server);

    // 2. Dirty v1 draft (`dirty: true`, authored by Beto): preserves draft text and Beto's attribution.
    const dirtyPage = await ana.api.wiki.createWikiPage(workspaceId, { title: "Legacy dirty", body });
    const dirtyRow = await pageBySlug(server.deps.db, { workspaceId, system: true }, dirtyPage.slug);
    const betoActor = { type: "person" as const, id: beto.user.id };
    const editedAt = new Date("2026-10-20T12:00:00Z");
    await server.deps.db.insert(schema.wikiPageDocs).values({
      pageId: dirtyRow.id,
      state: buildV1State("Unpublished draft note."),
      parentVersion: dirtyRow.version,
      dirty: true,
      editors: [betoActor],
      editedAt,
      updatedAt: editedAt,
    });

    const d1 = connect(server, ana.browser, workspaceId, `wiki/${workspaceId}/${dirtyPage.slug}`);
    await d1.synced;
    expect(readSchemaVersion(d1.doc)).toBe(2);
    const dirtyPm = md.fromYDoc(d1.doc);
    const dirtyJson = JSON.stringify(dirtyPm.toJSON());
    expect(dirtyJson).toContain('"type":"highlight"');
    expect(dirtyJson).toContain('"type":"toggle"');
    expect(await d1.md(body)).toContain("\\@(vanr:person:usr_1)");
    expect(await d1.md(body)).toContain("Unpublished draft note.");
    const upgradedDirtyRow = await docRow(dirtyPage.slug, workspaceId);
    expect(upgradedDirtyRow?.dirty).toBe(true);
    expect(upgradedDirtyRow?.editors).toEqual([betoActor]);
    d1.close();
    await unloaded(server);
  });

  test("preserves v2 CRDT history and escapes across reconnect, upgrades v1 ==x=42== cleanly, and rejects client wiki_meta writes (S2/A6)", async () => {
    const { workspaceId, ana, beto } = await team();
    const md = await wikiMarkdown();

    // (a) v2 draft with real mention, escaped mention, and escaped mention in code span:
    // reconnecting a tab with its local Y.Doc history must NOT duplicate content or strip backslashes.
    const v2Body = [
      "Mentions: @(vanr:issue:iss_7) e \\@(vanr:issue:iss_7)",
      "",
      "Inline code: `\\@(vanr:issue:iss_7)`",
      "",
    ].join("\n");
    const v2Page = await ana.api.wiki.createWikiPage(workspaceId, { title: "V2 reconnect", body: v2Body });
    const v2Name = `wiki/${workspaceId}/${v2Page.slug}`;

    const tab1Doc = new Y.Doc();
    const tab1 = connect(server, ana.browser, workspaceId, v2Name, { doc: tab1Doc });
    await tab1.synced;
    expect(readSchemaVersion(tab1Doc)).toBe(2);
    await tab1.edit((cur) => `${cur}\nDraft note.\n`);
    await until(async () => (await docRow(v2Page.slug, workspaceId))?.dirty === true);
    tab1.close();
    await unloaded(server);

    // Reconnect tab1 with the SAME local Y.Doc history and join a second tab concurrently.
    const tab1Re = connect(server, ana.browser, workspaceId, v2Name, { doc: tab1Doc });
    const tab2 = connect(server, beto.browser, workspaceId, v2Name);
    await Promise.all([tab1Re.synced, tab2.synced]);
    expect(md.fromYDoc(tab1Re.doc).childCount).toBe(3);
    expect(md.fromYDoc(tab2.doc).childCount).toBe(3);
    const expectedV2Draft = `${v2Body}\nDraft note.\n`;
    expect(await tab1Re.md(v2Body)).toBe(expectedV2Draft);
    expect(await tab2.md(v2Body)).toBe(expectedV2Draft);

    // Client attempting to tamper with server-owned wiki_meta must be rejected (4413).
    tab2.doc.getMap(YMETA).set("schemaVersion", 1);
    await until(() => tab2.closeCodes.includes(4413));
    tab2.close();

    const publishedV2 = await ana.api.wiki.publishWikiPageDraft(workspaceId, v2Page.slug);
    expect(publishedV2.body).toBe(expectedV2Draft);
    tab1Re.close();
    await unloaded(server);

    // Helper building a legacy v1 state (no wiki_meta) where `==x=42==` was stored as plain text.
    const buildV1EqState = () => {
      const ydoc = new Y.Doc();
      const frag = ydoc.getXmlFragment(YFRAGMENT);
      const p1 = new Y.XmlElement("paragraph");
      p1.insert(0, [new Y.XmlText("Value ==x=42== and ")]);
      const code = new Y.XmlText("==x=42==");
      code.format(0, 8, { inlineCode: {} });
      p1.insert(1, [code, new Y.XmlText(".")]);
      const p2 = new Y.XmlElement("paragraph");
      p2.insert(0, [new Y.XmlText("Trailing.")]);
      frag.push([p1, p2]);
      const b64 = Buffer.from(Y.encodeStateAsUpdate(ydoc)).toString("base64");
      ydoc.destroy();
      return b64;
    };

    const eqBody = "Value ==x=42== and `==x=42==`.\n\nTrailing.\n";

    // (b) Clean v1 state with `==x=42==`: rebuilds cleanly from baseBody as real highlight with 0 reader edits.
    const cleanEq = await ana.api.wiki.createWikiPage(workspaceId, { title: "V1 clean eq", body: eqBody });
    const cleanEqRow = await pageBySlug(server.deps.db, { workspaceId, system: true }, cleanEq.slug);
    await server.deps.db.insert(schema.wikiPageDocs).values({
      pageId: cleanEqRow.id,
      state: buildV1EqState(),
      parentVersion: cleanEqRow.version,
      dirty: false,
      editors: [],
      editedAt: null,
      updatedAt: new Date(),
    });
    const eqCleanClient = connect(server, ana.browser, workspaceId, `wiki/${workspaceId}/${cleanEq.slug}`);
    await eqCleanClient.synced;
    expect(readSchemaVersion(eqCleanClient.doc)).toBe(2);
    expect(md.fromYDoc(eqCleanClient.doc).eq(md.parse(eqBody))).toBe(true);
    expect(JSON.stringify(md.fromYDoc(eqCleanClient.doc).toJSON())).toContain('"type":"highlight"');
    expect((await docRow(cleanEq.slug, workspaceId))?.dirty).toBe(false);
    eqCleanClient.close();
    await unloaded(server);

    // (c) Dirty v1 draft (`dirty: true`) with plain-text `==x=42==` and `@(vanr:...)`: loads preserving
    // the escaped draft text and edits without error, stamps schemaVersion=2, reconnects without
    // re-converting, and publishes normally via publishWikiPageDraft.
    const dirtyBase = "Status ==x=42== for @(vanr:person:usr_1) today.\n\nTrailing.\n";
    const dirtyV1Doc = new Y.Doc();
    const dp1 = new Y.XmlElement("paragraph");
    dp1.insert(0, [new Y.XmlText("Status ==x=42== for @(vanr:person:usr_1) today.")]);
    const dp2 = new Y.XmlElement("paragraph");
    dp2.insert(0, [new Y.XmlText("Trailing.")]);
    const dp3 = new Y.XmlElement("paragraph");
    dp3.insert(0, [new Y.XmlText("Draft note.")]);
    dirtyV1Doc.getXmlFragment(YFRAGMENT).push([dp1, dp2, dp3]);
    const dirtyV1State = Buffer.from(Y.encodeStateAsUpdate(dirtyV1Doc)).toString("base64");
    dirtyV1Doc.destroy();

    const dirtyEq = await ana.api.wiki.createWikiPage(workspaceId, { title: "V1 dirty eq", body: dirtyBase });
    const dirtyEqRow = await pageBySlug(server.deps.db, { workspaceId, system: true }, dirtyEq.slug);
    const betoActor = { type: "person" as const, id: beto.user.id };
    const editedAt = new Date("2026-10-21T12:00:00Z");
    await server.deps.db.insert(schema.wikiPageDocs).values({
      pageId: dirtyEqRow.id,
      state: dirtyV1State,
      parentVersion: dirtyEqRow.version,
      dirty: true,
      editors: [betoActor],
      editedAt,
      updatedAt: editedAt,
    });
    const dirtyEqName = `wiki/${workspaceId}/${dirtyEq.slug}`;
    const eqDirtyClient = connect(server, ana.browser, workspaceId, dirtyEqName);
    await eqDirtyClient.synced;
    expect(readSchemaVersion(eqDirtyClient.doc)).toBe(2);
    const expectedDirtyMd =
      "Status \\==x=42== for \\@(vanr:person:usr_1) today.\n\nTrailing.\n\nDraft note.\n";
    expect(await eqDirtyClient.md(dirtyBase)).toBe(expectedDirtyMd);
    const dirtyUpgradedRow = await docRow(dirtyEq.slug, workspaceId);
    expect(dirtyUpgradedRow?.dirty).toBe(true);
    expect(dirtyUpgradedRow?.editors).toEqual([betoActor]);
    eqDirtyClient.close();
    await unloaded(server);

    // Reconnecting after unload keeps the exact upgraded bytes without re-converting and publishes normally.
    const stateAfterDirtyUpgrade = (await docRow(dirtyEq.slug, workspaceId))?.state;
    const eqDirtyReconnect = connect(server, beto.browser, workspaceId, dirtyEqName);
    await eqDirtyReconnect.synced;
    expect(readSchemaVersion(eqDirtyReconnect.doc)).toBe(2);
    expect(await eqDirtyReconnect.md(dirtyBase)).toBe(expectedDirtyMd);
    expect((await docRow(dirtyEq.slug, workspaceId))?.state).toBe(stateAfterDirtyUpgrade);
    const publishedDirtyEq = await ana.api.wiki.publishWikiPageDraft(workspaceId, dirtyEq.slug);
    expect(publishedDirtyEq.body).toBe(expectedDirtyMd);
    eqDirtyReconnect.close();
    await unloaded(server);
  });

  test("rejects same-value wiki_meta rewrites and deletes while preserving authorship (A6)", async () => {
    const { workspaceId, ana, beto } = await team();

    // A6: same-value `schemaVersion = 2` rewrite and deletion both get SyncStatus false + 4413, keeping Ana sole author.
    const metaPage = await ana.api.wiki.createWikiPage(workspaceId, { title: "Meta lock", body: "Start.\n" });
    const metaName = `wiki/${workspaceId}/${metaPage.slug}`;
    const a = connect(server, ana.browser, workspaceId, metaName);
    const b = connect(server, beto.browser, workspaceId, metaName);
    await Promise.all([a.synced, b.synced]);
    await a.edit((cur) => `${cur}\nAna edit.\n`);
    await until(async () => (await b.md()).includes("Ana edit."));
    b.doc.getMap(YMETA).set("schemaVersion", 2);
    await until(() => b.closeCodes.includes(4413));
    expect(b.syncStatus).toContain(false);
    b.close();

    const bDelete = connect(server, beto.browser, workspaceId, metaName);
    await bDelete.synced;
    bDelete.doc.getMap(YMETA).delete("schemaVersion");
    await until(() => bDelete.closeCodes.includes(4413));
    expect(bDelete.syncStatus).toContain(false);
    bDelete.close();

    a.close();
    await unloaded(server);
    const v2 = await ana.api.wiki.getWikiPage(workspaceId, metaPage.slug);
    expect(v2.body).toContain("Ana edit.");
    expect(v2.history[0]).toMatchObject({ note: "session", author: { type: "person", id: ana.user.id } });
  });

  test("allows opening and shortening a dirty v1 draft pushed past MAX_BODY by v2 escaping (S13)", async () => {
    const { workspaceId, ana, beto } = await team();
    const betoActor = { type: "person" as const, id: beto.user.id };
    const editedAt = new Date("2026-10-23T12:00:00Z");
    const header = "Status ==x=42== for @(vanr:person:usr_1) today.";
    const escapedHeader = "Status \\==x=42== for \\@(vanr:person:usr_1) today.";

    const buildNearLimitV1State = (padLen: number) => {
      const ydoc = new Y.Doc();
      const p1 = new Y.XmlElement("paragraph");
      p1.insert(0, [new Y.XmlText(header)]);
      const p2 = new Y.XmlElement("paragraph");
      p2.insert(0, [new Y.XmlText("a".repeat(padLen))]);
      ydoc.getXmlFragment(YFRAGMENT).push([p1, p2]);
      const state = Buffer.from(Y.encodeStateAsUpdate(ydoc)).toString("base64");
      ydoc.destroy();
      return state;
    };

    const padTextOf = (doc: Y.Doc) =>
      (doc.getXmlFragment(YFRAGMENT).get(1) as Y.XmlElement).get(0) as Y.XmlText;

    // 1. Dirty v1 draft at 500,000 chars whose 2 v2 escapes expand it to 500,002 chars (> MAX_BODY).
    const overflowPadLen = MAX_BODY - header.length - 3; // header + "\n\n" + pad + "\n" = 500,000
    const overflowV1State = buildNearLimitV1State(overflowPadLen);
    const overflowPage = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "S13 overflow",
      body: "Initial.\n",
    });
    const overflowRow = await pageBySlug(server.deps.db, { workspaceId, system: true }, overflowPage.slug);
    await server.deps.db.insert(schema.wikiPageDocs).values({
      pageId: overflowRow.id,
      state: overflowV1State,
      parentVersion: overflowRow.version,
      dirty: true,
      editors: [betoActor],
      editedAt,
      updatedAt: editedAt,
    });
    const overflowName = `wiki/${workspaceId}/${overflowPage.slug}`;

    // Opens cleanly without `auth: too_large`, keeping the original v1 bytes in DB while > MAX_BODY.
    const first = connect(server, ana.browser, workspaceId, overflowName);
    await first.synced;
    expect(readSchemaVersion(first.doc)).toBe(2);
    expect((await first.md()).length).toBe(MAX_BODY + 2);
    expect((await docRow(overflowPage.slug, workspaceId))?.state).toBe(overflowV1State);

    // Publishing before shortening still fails with 400 wiki.too_large and leaves DB intact.
    const tooLargeErr = await apiError(ana.api.wiki.publishWikiPageDraft(workspaceId, overflowPage.slug));
    expect(tooLargeErr).toMatchObject({ status: 400, code: "wiki.too_large" });
    expect((await docRow(overflowPage.slug, workspaceId))?.state).toBe(overflowV1State);

    // Leaving without shortening does not overwrite DB or break reconnect.
    first.close();
    await unloaded(server);
    expect((await docRow(overflowPage.slug, workspaceId))?.state).toBe(overflowV1State);

    const editor = connect(server, ana.browser, workspaceId, overflowName);
    await editor.synced;

    // Growing (> prevLen), same-length editing (= prevLen), and wiki_meta writes are all rejected (4413).
    const grow = connect(server, beto.browser, workspaceId, overflowName);
    await grow.synced;
    padTextOf(grow.doc).insert(padTextOf(grow.doc).length, "b");
    await until(() => grow.closeCodes.includes(4413));
    expect(grow.syncStatus).toContain(false);
    grow.close();

    const sameLen = connect(server, beto.browser, workspaceId, overflowName);
    await sameLen.synced;
    sameLen.doc.transact(() => {
      const t = padTextOf(sameLen.doc);
      t.delete(t.length - 1, 1);
      t.insert(t.length, "z");
    });
    await until(() => sameLen.closeCodes.includes(4413));
    expect(sameLen.syncStatus).toContain(false);
    sameLen.close();

    const metaTamper = connect(server, beto.browser, workspaceId, overflowName);
    await metaTamper.synced;
    metaTamper.doc.getMap(YMETA).set("schemaVersion", 2);
    await until(() => metaTamper.closeCodes.includes(4413));
    expect(metaTamper.syncStatus).toContain(false);
    metaTamper.close();

    // Step 1: shorten 500,002 -> 500,001 (accepted, session stays open, DB keeps v1 bytes while > MAX_BODY).
    const acksBeforeStep1 = editor.syncStatus.length;
    padTextOf(editor.doc).delete(padTextOf(editor.doc).length - 1, 1);
    await until(() => editor.syncStatus.length > acksBeforeStep1);
    expect(editor.syncStatus.at(-1)).toBe(true);
    await Bun.sleep(100);
    await server.deps.wikiLive.settled();
    expect(editor.closeCodes).toEqual([]);
    expect((await editor.md()).length).toBe(MAX_BODY + 1);
    expect((await docRow(overflowPage.slug, workspaceId))?.state).toBe(overflowV1State);
    expect(await apiError(ana.api.wiki.publishWikiPageDraft(workspaceId, overflowPage.slug))).toMatchObject({
      status: 400,
      code: "wiki.too_large",
    });

    // Step 2: shorten 500,001 -> 500,000 (accepted, persists v2 bytes in DB, and publishes cleanly).
    const acksBeforeStep2 = editor.syncStatus.length;
    padTextOf(editor.doc).delete(padTextOf(editor.doc).length - 1, 1);
    await until(() => editor.syncStatus.length > acksBeforeStep2);
    expect(editor.syncStatus.at(-1)).toBe(true);
    await until(async () => (await docRow(overflowPage.slug, workspaceId))?.state !== overflowV1State);
    const savedV2 = await docRow(overflowPage.slug, workspaceId);
    const checkDoc = new Y.Doc();
    Y.applyUpdate(checkDoc, new Uint8Array(Buffer.from(savedV2?.state ?? "", "base64")));
    expect(readSchemaVersion(checkDoc)).toBe(2);
    checkDoc.destroy();

    // Once back within MAX_BODY, growing back past MAX_BODY is rejected again with 4413.
    const growAfter = connect(server, beto.browser, workspaceId, overflowName);
    await growAfter.synced;
    padTextOf(growAfter.doc).insert(padTextOf(growAfter.doc).length, "c");
    await until(() => growAfter.closeCodes.includes(4413));
    growAfter.close();

    const publishedOverflow = await ana.api.wiki.publishWikiPageDraft(workspaceId, overflowPage.slug);
    expect(publishedOverflow.body.length).toBe(MAX_BODY);
    expect(publishedOverflow.body.startsWith(`${escapedHeader}\n\n`)).toBe(true);
    editor.close();
    await unloaded(server);

    // 2. Dirty v1 draft at 499,998 chars whose 2 v2 escapes land at exactly 500,000 chars persists and publishes directly.
    const exactPadLen = MAX_BODY - header.length - 5; // 499,998 -> 500,000 after 2 escapes
    const exactV1State = buildNearLimitV1State(exactPadLen);
    const exactPage = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "S13 exact limit",
      body: "Initial.\n",
    });
    const exactRow = await pageBySlug(server.deps.db, { workspaceId, system: true }, exactPage.slug);
    await server.deps.db.insert(schema.wikiPageDocs).values({
      pageId: exactRow.id,
      state: exactV1State,
      parentVersion: exactRow.version,
      dirty: true,
      editors: [betoActor],
      editedAt,
      updatedAt: editedAt,
    });
    const exactClient = connect(server, ana.browser, workspaceId, `wiki/${workspaceId}/${exactPage.slug}`);
    await exactClient.synced;
    expect(readSchemaVersion(exactClient.doc)).toBe(2);
    expect((await exactClient.md()).length).toBe(MAX_BODY);
    expect((await docRow(exactPage.slug, workspaceId))?.state).not.toBe(exactV1State);
    const publishedExact = await ana.api.wiki.publishWikiPageDraft(workspaceId, exactPage.slug);
    expect(publishedExact.body.length).toBe(MAX_BODY);
    expect(publishedExact.body.startsWith(`${escapedHeader}\n\n`)).toBe(true);
    exactClient.close();
    await unloaded(server);
  }, 60_000);
});

describe("live annotation notifications (#111)", () => {
  test("comment and proposal mutations broadcast minimal annotations_changed after commit to readers, including read-only tabs, with zero emission on rollback and ACL isolation", async () => {
    const { workspaceId, ana, beto } = await team();
    const caio = withApi(await memberOf(server, workspaceId, "Caio", email("caio")));
    const page = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Annotations live",
      body: "First sentence.\n\nSecond sentence.\n",
    });
    const other = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Other page",
      body: "Unrelated.",
    });
    const name = `wiki/${workspaceId}/${page.slug}`;
    const otherName = `wiki/${workspaceId}/${other.slug}`;

    const a = connect(server, ana.browser, workspaceId, name);
    const b = connect(server, beto.browser, workspaceId, name);
    const outsider = connect(server, caio.browser, workspaceId, otherName);
    await Promise.all([a.synced, b.synced, outsider.synced]);

    const annEvents = (client: typeof b) => client.stateless.filter((e) => e.type === "annotations_changed");

    // 1. Proposal create & decide (reject = no body change, then accept = body change).
    const row = await pageBySlug(server.deps.db, { workspaceId, system: true }, page.slug);
    const { row: prop1 } = await createProposal(server.deps, {
      page: row,
      author: { type: "agent", id: "agt_reviewer" },
      parentVersion: row.version,
      edits: [{ oldStr: "First sentence.", newStr: "First sentence, revised." }],
      note: "Secret proposal note",
    });
    await until(() =>
      annEvents(b).some((e) => e.action === "proposal_created" && e.annotationId === prop1.id),
    );
    expect(JSON.stringify(annEvents(b))).not.toContain("Secret proposal note");

    await ana.api.wiki.decideWikiAnnotation(workspaceId, prop1.id, [{ hunkId: "h1", accept: false }]);
    await until(() =>
      annEvents(b).some((e) => e.action === "proposal_decided" && e.annotationId === prop1.id),
    );

    // Rollback / failed mutations must emit zero annotations_changed events.
    const countBeforeFailures = annEvents(b).length;
    await apiError(
      ana.api.wiki.decideWikiAnnotation(workspaceId, prop1.id, [{ hunkId: "h1", accept: true }]),
    );
    await expect(
      createProposal(server.deps, {
        page: row,
        author: { type: "agent", id: "agt_reviewer" },
        parentVersion: row.version,
        edits: [{ oldStr: "does not exist", newStr: "x" }],
        note: "Should rollback",
      }),
    ).rejects.toThrow();
    await apiError(
      ana.api.wiki.createWikiPageComment(workspaceId, page.slug, {
        body: "Bad parent",
        parentId: "ann_missing",
      }),
    );
    await Bun.sleep(100);
    expect(annEvents(b).length).toBe(countBeforeFailures);

    // Accept a second proposal (body changes -> both published and annotations_changed).
    const { row: prop2 } = await createProposal(server.deps, {
      page: row,
      author: { type: "agent", id: "agt_reviewer" },
      parentVersion: row.version,
      edits: [{ oldStr: "Second sentence.", newStr: "Second sentence, accepted." }],
      note: "Accept me",
    });
    await until(() =>
      annEvents(b).some((e) => e.action === "proposal_created" && e.annotationId === prop2.id),
    );
    await ana.api.wiki.decideWikiAnnotation(workspaceId, prop2.id, [{ hunkId: "h1", accept: true }]);
    await until(() =>
      annEvents(b).some((e) => e.action === "proposal_decided" && e.annotationId === prop2.id),
    );

    // 2. Lock the page so Beto reconnects strictly read-only, then test all comment mutations.
    await ana.api.wiki.lockWikiPage(workspaceId, page.slug, true);
    await until(() => b.closeCodes.includes(4409));
    b.close();
    const ro = connect(server, beto.browser, workspaceId, name);
    await ro.synced;
    expect(ro.provider.authorizedScope).toBe("readonly");

    const comment = await ana.api.wiki.createWikiPageComment(workspaceId, page.slug, {
      body: "Confidential review comment",
    });
    await until(() =>
      annEvents(ro).some((e) => e.action === "comment_created" && e.annotationId === comment.id),
    );
    expect(JSON.stringify(annEvents(ro))).not.toContain("Confidential review comment");

    await ana.api.wiki.setWikiAnnotationResolution(workspaceId, comment.id);
    await until(() =>
      annEvents(ro).some((e) => e.action === "comment_resolved" && e.annotationId === comment.id),
    );

    await ana.api.wiki.deleteWikiAnnotationResolution(workspaceId, comment.id);
    await until(() =>
      annEvents(ro).some((e) => e.action === "comment_reopened" && e.annotationId === comment.id),
    );

    await ana.api.wiki.deleteWikiAnnotation(workspaceId, comment.id);
    await until(() =>
      annEvents(ro).some((e) => e.action === "comment_deleted" && e.annotationId === comment.id),
    );

    // 3. ACL / room isolation: Caio on another page receives nothing, and cannot join a restricted page.
    expect(annEvents(outsider)).toEqual([]);
    const secret = await ana.api.wiki.createWikiPage(workspaceId, { title: "Private", body: "Only Ana." });
    const restricted = await ana.api.wiki.setWikiPageAccess(workspaceId, secret.slug, {
      kind: "private",
      userIds: [],
      agentIds: [],
    });
    const denied = connect(server, caio.browser, workspaceId, `wiki/${workspaceId}/${restricted.slug}`);
    await expect(denied.synced).rejects.toThrow();
    denied.close();

    const secretComment = await ana.api.wiki.createWikiPageComment(workspaceId, restricted.slug, {
      body: "Private note",
    });
    await Bun.sleep(100);
    expect(annEvents(outsider)).toEqual([]);
    expect(annEvents(ro).some((e) => e.annotationId === secretComment.id)).toBe(false);

    a.close();
    ro.close();
    outsider.close();
  });

  test("removing a person from a private channel closes their live wiki socket immediately before annotations_changed can reach them", async () => {
    const { workspaceId, ana, beto } = await team();
    const createdCh = await ana.browser.json(`/api/v1/workspaces/${workspaceId}/channels`, "POST", {
      name: "private-wiki-room",
      visibility: "private",
    });
    expect(createdCh.status).toBe(201);
    const { id: channelId } = (await createdCh.json()) as { id: string };
    const added = await ana.browser.json(
      `/api/v1/workspaces/${workspaceId}/channels/${channelId}/members`,
      "POST",
      { userId: beto.user.id },
    );
    expect(added.status).toBe(204);

    const page = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Private channel notes",
      body: "Channel-only doc.",
    });
    const scoped = await ana.api.wiki.setWikiPageAccess(workspaceId, page.slug, {
      kind: "channel",
      channelId,
    });
    const b = connect(server, beto.browser, workspaceId, `wiki/${workspaceId}/${scoped.slug}`);
    await b.synced;

    const removed = await ana.browser.fetch(
      `/api/v1/workspaces/${workspaceId}/channels/${channelId}/members/people/${beto.user.id}`,
      { method: "DELETE" },
    );
    expect(removed.status).toBe(204);
    await until(() => b.closeCodes.includes(4403));

    await ana.api.wiki.createWikiPageComment(workspaceId, scoped.slug, {
      body: "After eviction",
    });
    await Bun.sleep(100);
    expect(b.stateless.filter((e) => e.type === "annotations_changed")).toEqual([]);
    b.close();
  });

  test("self-leaving a private channel and retrying after departure recheck live wiki sockets (#176)", async () => {
    const { workspaceId, ana, beto } = await team();
    const createdCh = await ana.browser.json(`/api/v1/workspaces/${workspaceId}/channels`, "POST", {
      name: "self-leave-wiki",
      visibility: "private",
    });
    expect(createdCh.status).toBe(201);
    const { id: channelId } = (await createdCh.json()) as { id: string };
    expect(
      (
        await ana.browser.json(`/api/v1/workspaces/${workspaceId}/channels/${channelId}/members`, "POST", {
          userId: beto.user.id,
        })
      ).status,
    ).toBe(204);

    const page = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Self leave private doc",
      body: "Private channel body.",
    });
    const scoped = await ana.api.wiki.setWikiPageAccess(workspaceId, page.slug, {
      kind: "channel",
      channelId,
    });
    const b1 = connect(server, beto.browser, workspaceId, `wiki/${workspaceId}/${scoped.slug}`);
    await b1.synced;

    const left = await beto.browser.fetch(
      `/api/v1/workspaces/${workspaceId}/channels/${channelId}/members/people/${beto.user.id}`,
      { method: "DELETE" },
    );
    expect(left.status).toBe(204);
    await until(() => b1.closeCodes.includes(4403));
    b1.close();

    // Retry path (404 after membership row was already removed) still calls wikiLive.recheckUser.
    const rechecked: string[] = [];
    const origRecheckUser = server.deps.wikiLive.recheckUser;
    server.deps.wikiLive.recheckUser = async (wsId, uid) => {
      rechecked.push(`${wsId}:${uid}`);
      return origRecheckUser(wsId, uid);
    };
    try {
      const retry = await beto.browser.fetch(
        `/api/v1/workspaces/${workspaceId}/channels/${channelId}/members/people/${beto.user.id}`,
        { method: "DELETE" },
      );
      expect(retry.status).toBe(404);
      expect(rechecked).toEqual([`${workspaceId}:${beto.user.id}`]);
    } finally {
      server.deps.wikiLive.recheckUser = origRecheckUser;
    }
  });

  test("concurrent channel removal between readableChannel and removeChannelMember closes the live wiki socket and rejects subsequent edits", async () => {
    const { workspaceId, ana, beto } = await team();
    const createdCh = await ana.browser.json(`/api/v1/workspaces/${workspaceId}/channels`, "POST", {
      name: "racy-private-wiki",
      visibility: "private",
    });
    expect(createdCh.status).toBe(201);
    const { id: channelId } = (await createdCh.json()) as { id: string };
    expect(
      (
        await ana.browser.json(`/api/v1/workspaces/${workspaceId}/channels/${channelId}/members`, "POST", {
          userId: beto.user.id,
        })
      ).status,
    ).toBe(204);

    const page = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Racy private channel doc",
      body: "Original private body.",
    });
    const scoped = await ana.api.wiki.setWikiPageAccess(workspaceId, page.slug, {
      kind: "channel",
      channelId,
    });
    const b = connect(server, beto.browser, workspaceId, `wiki/${workspaceId}/${scoped.slug}`);
    await b.synced;

    // Simulate another request removing Beto after readableChannel() passes and before
    // removeChannelMember() runs its transaction, so removeChannelMember() returns false.
    const origTransaction = server.deps.db.transaction.bind(server.deps.db);
    let injectedRace = false;
    server.deps.db.transaction = (async (...args: Parameters<typeof origTransaction>) => {
      if (!injectedRace) {
        injectedRace = true;
        await server.deps.db
          .delete(schema.channelMemberships)
          .where(
            and(
              eq(schema.channelMemberships.channelId, channelId),
              eq(schema.channelMemberships.memberType, "person"),
              eq(schema.channelMemberships.memberId, beto.user.id),
            ),
          );
      }
      return origTransaction(...args);
    }) as typeof server.deps.db.transaction;

    let bRetry: ReturnType<typeof connect> | undefined;
    try {
      const removed = await ana.browser.fetch(
        `/api/v1/workspaces/${workspaceId}/channels/${channelId}/members/people/${beto.user.id}`,
        { method: "DELETE" },
      );
      expect(injectedRace).toBe(true);
      expect(removed.status).toBe(404);
      // Must close well before RIGHT_TTL_MS (5_000 ms), proving recheckUser ran even when removed === false.
      await until(() => b.closeCodes.includes(4403), 2_000);

      await b.edit((md) => md.replace("Original", "INTRUSION"));
      await server.deps.wikiLive.settled();
      expect((await docRow(scoped.slug, workspaceId))?.dirty).toBe(false);

      bRetry = connect(server, beto.browser, workspaceId, `wiki/${workspaceId}/${scoped.slug}`);
      await expect(bRetry.synced).rejects.toThrow();

      await ana.api.wiki.createWikiPageComment(workspaceId, scoped.slug, {
        body: "After racy eviction",
      });
      await Bun.sleep(100);
      expect(b.stateless.filter((e) => e.type === "annotations_changed")).toEqual([]);
    } finally {
      server.deps.db.transaction = origTransaction;
      bRetry?.close();
      b.close();
    }
  });

  test("an official policy in review keeps blocking non-governor live writes until explicitly demoted (F5)", async () => {
    const { workspaceId, ana, beto } = await team();
    const W = `/api/v1/workspaces/${workspaceId}/wiki`;
    const created = await ana.browser.json(`${W}/pages`, "POST", {
      title: "Policy in review",
      body: BODY,
      docKind: "policy",
    });
    expect(created.status).toBe(201);
    const page = (await created.json()) as { slug: string; version: number };
    const promoted = await ana.browser.json(`${W}/pages/${page.slug}/promote`, "POST", {
      parentVersion: page.version,
    });
    expect(promoted.status).toBe(200);
    // Governor edits the official policy: tip enters review (draft + officialVersion = 2).
    const inReview = await ana.api.wiki.replaceWikiPage(workspaceId, page.slug, {
      body: "# Plan\n\nRevised in review.\n",
      parentVersion: 2,
    });
    expect(inReview).toMatchObject({ docStatus: "draft", version: 3, officialVersion: 2 });

    // Even if the draft tip's docKind changes to doc, the pinned official revision is still a policy.
    const kindChanged = await ana.browser.json(`${W}/pages/${page.slug}/meta`, "PATCH", {
      parentVersion: 3,
      docKind: "doc",
    });
    expect(kindChanged.status).toBe(200);
    expect(await kindChanged.json()).toMatchObject({
      docKind: "doc",
      docStatus: "draft",
      version: 4,
      officialVersion: 2,
    });

    const name = `wiki/${workspaceId}/${page.slug}`;
    const member = connect(server, beto.browser, workspaceId, name);
    await member.synced;
    await member.edit((md) => md.replace("Revised", "INTRUSION"));
    await until(() => member.syncStatus.includes(false));
    await server.deps.wikiLive.settled();
    expect((await docRow(page.slug, workspaceId))?.dirty).toBe(false);
    expect((await apiError(beto.api.wiki.publishWikiPageDraft(workspaceId, page.slug))).status).toBe(403);
    expect((await apiError(beto.api.wiki.deleteWikiPageDraft(workspaceId, page.slug))).status).toBe(403);

    // Explicit demote clears officialVersion and triggers recheckPage on open connections.
    let closed = false;
    member.provider.on("close", () => {
      closed = true;
    });
    const demoted = await ana.browser.json(`${W}/pages/${page.slug}/meta`, "PATCH", {
      parentVersion: 4,
      docStatus: "draft",
    });
    expect(demoted.status).toBe(200);
    expect(await demoted.json()).toMatchObject({ docStatus: "draft", version: 5, officialVersion: null });
    await until(() => closed);
    member.close();

    // After demotion, a plain member can edit and publish live again.
    const memberAfter = connect(server, beto.browser, workspaceId, name);
    await memberAfter.synced;
    await memberAfter.edit((md) => md.replace("Revised", "Member edit"));
    await until(async () => (await docRow(page.slug, workspaceId))?.dirty === true);
    const published = await beto.api.wiki.publishWikiPageDraft(workspaceId, page.slug);
    expect(published.body).toContain("Member edit");
    memberAfter.close();
  });
});
