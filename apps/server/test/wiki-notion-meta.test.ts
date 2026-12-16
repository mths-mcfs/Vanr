// Wiki Notion metadata API (#392 PR 2a): parent_id FK ON DELETE SET NULL (parent_id),
// optional untitled creation with 23505 slug collision retry, template ACL inheritance &
// apply-template guards, icon/cover validation with Drive ACL, and per-reader favorites &
// readable parentId projection across list, search and detail.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type Api, ApiError, createClient } from "@vanr/client";
import { schema } from "@vanr/engine/db";
import { eq } from "drizzle-orm";
import { pgCode } from "../src/db-errors";
import type { RunningServer } from "../src/server";
import { listPageSummaries, pageLock, wikiSlug } from "../src/wiki";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { memberOf, type Person, seedWorkspace } from "./seed";
import { connect, until } from "./wiki-live";

const { channelMemberships, knowledgePages, wikiPageDocs, wikiPageFavorites } = schema;

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(() => server?.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@wiki-notion-meta.test`;
const apiFor = (p: Person): Api =>
  createClient({
    baseUrl: p.browser.base,
    fetch: (url, init) => p.browser.fetch(url, init),
  }).api;

async function team() {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId } = await seedWorkspace(server, ana, "NotionWiki");
  const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
  return {
    workspaceId,
    ana: { ...ana, api: apiFor(ana) },
    beto: { ...beto, api: apiFor(beto) },
  };
}

async function clientError(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof ApiError) return err;
    throw err;
  }
  throw new Error("expected the call to fail");
}

describe("wiki notion metadata (#392 PR 2a)", () => {
  test("purging a parent page sets child parent_id to NULL without 23502 and preserves child workspace (F2)", async () => {
    const { workspaceId, ana } = await team();
    const otherWs = (await seedWorkspace(server, ana, "OtherWS")).workspaceId;

    const parent = await ana.api.createWikiPage({
      workspaceId,
      body: { title: "Parent Page", body: "Root" },
    });
    const child = await ana.api.createWikiPage({
      workspaceId,
      body: { title: "Child Page", body: "Nested", parentId: parent.id, sortOrder: 1.5 },
    });
    expect(child.parentId).toBe(parent.id);
    expect(child.sortOrder).toBe(1.5);

    // Cross-workspace parent is rejected at API border (404) and by composite FK (23503) at DB level.
    const foreignParent = await ana.api.createWikiPage({
      workspaceId: otherWs,
      body: { title: "Foreign Parent" },
    });
    expect(
      (
        await clientError(
          ana.api.createWikiPage({
            workspaceId,
            body: { title: "Cross WS Child", parentId: foreignParent.id },
          }),
        )
      ).status,
    ).toBe(404);
    let crossWsErr: unknown;
    try {
      await server.deps.db
        .update(knowledgePages)
        .set({ parentId: foreignParent.id })
        .where(eq(knowledgePages.id, child.id as string));
    } catch (err) {
      crossWsErr = err;
    }
    expect(pgCode(crossWsErr)).toBe("23503");

    // Trashing the parent hides parentId in list, search and detail without mutating the stored FK yet.
    await ana.api.deleteWikiPage({ workspaceId, pageId: parent.slug });
    const childWhileTrashed = await ana.api.getWikiPage({ workspaceId, pageId: child.slug });
    expect(childWhileTrashed.parentId).toBeNull();
    const listWhileTrashed = await ana.api.listWikiPages({ workspaceId });
    expect(listWhileTrashed.find((p) => p.slug === child.slug)?.parentId).toBeNull();
    const searchWhileTrashed = await ana.api.getWikiSearch({ workspaceId, query: { q: "Child Page" } });
    expect(searchWhileTrashed.find((p) => p.slug === child.slug)?.parentId).toBeNull();

    // Restoring brings parentId back.
    await ana.api.restoreWikiTrash({ workspaceId, trashId: parent.slug });
    expect((await ana.api.getWikiPage({ workspaceId, pageId: child.slug })).parentId).toBe(parent.id);

    // Permanent purge deletes the parent row: ON DELETE SET NULL (parent_id) clears only parent_id (never workspace_id).
    await ana.api.deleteWikiPage({ workspaceId, pageId: parent.slug });
    await ana.api.deleteWikiTrash({ workspaceId, trashId: parent.slug });

    const [childDbRow] = await server.deps.db
      .select({
        id: knowledgePages.id,
        workspaceId: knowledgePages.workspaceId,
        parentId: knowledgePages.parentId,
      })
      .from(knowledgePages)
      .where(eq(knowledgePages.id, child.id as string));
    expect(childDbRow).toEqual({
      id: child.id as string,
      workspaceId,
      parentId: null,
    });
    expect((await ana.api.getWikiPage({ workspaceId, pageId: child.slug })).parentId).toBeNull();
  });

  test("untitled creation defaults to Untitled, retries 23505 slug races safely, and keeps rename strict (F9)", async () => {
    const { workspaceId, ana } = await team();

    const first = await ana.api.createWikiPage({ workspaceId, body: {} });
    expect(first.title).toBe("Untitled");
    expect(first.slug).toBe("untitled");

    // Rename still rejects empty / whitespace titles.
    const emptyRename = await ana.browser.json(
      `/api/v1/workspaces/${workspaceId}/wiki/pages/${first.slug}/rename`,
      "POST",
      { title: "   " },
    );
    expect(emptyRename.status).toBe(400);

    // Concurrent untitled creations produce distinct slugs without 23505 failures.
    const concurrent = await Promise.all(
      Array.from({ length: 5 }, () => ana.api.createWikiPage({ workspaceId, body: {} })),
    );
    const slugs = new Set([first.slug, ...concurrent.map((p) => p.slug)]);
    expect(slugs.size).toBe(6);

    // Deterministic 23505 race: force the first freeSlug call to return an already-taken slug.
    const realFree = wikiSlug.free;
    let injected = false;
    wikiSlug.free = async (db, ws, t) => {
      if (!injected) {
        injected = true;
        return first.slug;
      }
      return realFree(db, ws, t);
    };
    try {
      const recovered = await ana.api.createWikiPage({ workspaceId, body: { title: "" } });
      expect(injected).toBe(true);
      expect(recovered.title).toBe("Untitled");
      expect(slugs.has(recovered.slug)).toBe(false);
    } finally {
      wikiSlug.free = realFree;
    }
  });

  test("fromTemplateId and apply-template enforce isTemplate, active/readable checks, access inheritance and empty-page guards (F3)", async () => {
    const { workspaceId, ana, beto } = await team();

    // Non-template readable page cannot be used as a template.
    const regular = await ana.api.createWikiPage({
      workspaceId,
      body: { title: "Regular Page", body: "Not a template" },
    });
    const notTemplateErr = await clientError(
      ana.api.createWikiPage({ workspaceId, body: { fromTemplateId: regular.id } }),
    );
    expect(notTemplateErr.status).toBe(400);
    expect(notTemplateErr.rawCode).toBe("wiki.template.invalid");

    // Restricted template (private to Ana only).
    const secretTemplate = await ana.api.createWikiPage({
      workspaceId,
      body: {
        title: "Executive Template",
        body: "# Confidential Brief\n\nSecret checklist",
        icon: "🔒",
        cover: { kind: "preset", value: "obsidian-dark", positionY: 25 },
        isTemplate: true,
        access: { kind: "private", userIds: [], agentIds: [] },
      },
    });
    expect(secretTemplate.isTemplate).toBe(true);
    expect(secretTemplate.restricted).toBe(true);

    // Creating from restricted template without access inherits the template's restricted access.
    const inherited = await ana.api.createWikiPage({
      workspaceId,
      body: { title: "Q1 Brief", fromTemplateId: secretTemplate.id },
    });
    expect(inherited.restricted).toBe(true);
    expect(inherited.isTemplate).toBe(false);
    expect(inherited.body).toBe(secretTemplate.body);
    expect(inherited.icon).toBe("🔒");
    expect(inherited.cover).toEqual({ kind: "preset", value: "obsidian-dark", positionY: 25 });
    expect((await clientError(beto.api.getWikiPage({ workspaceId, pageId: inherited.slug }))).status).toBe(
      404,
    );

    // Trying to widen audience to workspace-open (access: null) or adding Beto is blocked with 403.
    const widenOpen = await clientError(
      ana.api.createWikiPage({
        workspaceId,
        body: { title: "Leaked Open", fromTemplateId: secretTemplate.id, access: null },
      }),
    );
    expect(widenOpen.status).toBe(403);
    expect(widenOpen.rawCode).toBe("wiki.template.access");

    const widenUser = await clientError(
      ana.api.createWikiPage({
        workspaceId,
        body: {
          title: "Leaked To Beto",
          fromTemplateId: secretTemplate.id,
          access: { kind: "private", userIds: [beto.user.id], agentIds: [] },
        },
      }),
    );
    expect(widenUser.status).toBe(403);
    expect(widenUser.rawCode).toBe("wiki.template.access");

    // Narrowing a multi-user private template is allowed.
    const sharedTemplate = await ana.api.createWikiPage({
      workspaceId,
      body: {
        title: "Shared Secret Template",
        body: "Shared secret body",
        isTemplate: true,
        access: { kind: "private", userIds: [beto.user.id], agentIds: [] },
      },
    });
    const narrowed = await ana.api.createWikiPage({
      workspaceId,
      body: {
        title: "Ana Only Copy",
        fromTemplateId: sharedTemplate.id,
        access: { kind: "private", userIds: [], agentIds: [] },
      },
    });
    expect(narrowed.body).toBe("Shared secret body");
    expect((await clientError(beto.api.getWikiPage({ workspaceId, pageId: narrowed.slug }))).status).toBe(
      404,
    );

    // Beto cannot use Ana's unreadable template (404, never leaks existence).
    expect(
      (
        await clientError(
          beto.api.createWikiPage({ workspaceId, body: { fromTemplateId: secretTemplate.id } }),
        )
      ).status,
    ).toBe(404);

    // apply-template: open empty page cannot apply a restricted template (403).
    const openEmpty = await ana.api.createWikiPage({ workspaceId, body: {} });
    const applyLeak = await clientError(
      ana.api.applyWikiTemplate({
        workspaceId,
        pageId: openEmpty.slug,
        body: { templateId: secretTemplate.id as string, parentVersion: openEmpty.version },
      }),
    );
    expect(applyLeak.status).toBe(403);
    expect(applyLeak.rawCode).toBe("wiki.template.access");

    // apply-template: private empty page matching template audience succeeds.
    const privateEmpty = await ana.api.createWikiPage({
      workspaceId,
      body: { access: { kind: "private", userIds: [], agentIds: [] } },
    });
    const applied = await ana.api.applyWikiTemplate({
      workspaceId,
      pageId: privateEmpty.slug,
      body: { templateId: secretTemplate.id as string, parentVersion: privateEmpty.version },
    });
    expect(applied.version).toBe(2);
    expect(applied.body).toBe(secretTemplate.body);
    expect(applied.icon).toBe("🔒");
    expect(applied.cover).toEqual({ kind: "preset", value: "obsidian-dark", positionY: 25 });

    // apply-template on non-empty page fails with 409 wiki.not_empty.
    const notEmptyErr = await clientError(
      ana.api.applyWikiTemplate({
        workspaceId,
        pageId: applied.slug,
        body: { templateId: secretTemplate.id as string },
      }),
    );
    expect(notEmptyErr.status).toBe(409);
    expect(notEmptyErr.rawCode).toBe("wiki.not_empty");

    // apply-template on empty page with a concurrent dirty live draft fails with 409 wiki.dirty_draft.
    const openTemplate = await ana.api.createWikiPage({
      workspaceId,
      body: { title: "Open Template", body: "Template text", isTemplate: true },
    });
    const dirtyTarget = await ana.api.createWikiPage({ workspaceId, body: {} });
    await server.deps.db.insert(wikiPageDocs).values({
      pageId: dirtyTarget.id as string,
      state: "",
      parentVersion: 1,
      dirty: true,
      editors: [{ type: "person", id: ana.user.id }],
    });
    const dirtyErr = await clientError(
      ana.api.applyWikiTemplate({
        workspaceId,
        pageId: dirtyTarget.slug,
        body: { templateId: openTemplate.id as string },
      }),
    );
    expect(dirtyErr.status).toBe(409);
    expect(dirtyErr.rawCode).toBe("wiki.dirty_draft");

    // Trashed template returns 404.
    await ana.api.deleteWikiPage({ workspaceId, pageId: openTemplate.slug });
    expect(
      (await clientError(ana.api.createWikiPage({ workspaceId, body: { fromTemplateId: openTemplate.id } })))
        .status,
    ).toBe(404);
  });

  test("cover and icon validation rejects external URLs and unreadable/deleted Drive files, and PATCH /meta enforces lock/version (F5, F7)", async () => {
    const { workspaceId, ana, beto } = await team();

    // Workspace-open Drive file vs private-channel Drive file.
    const openFile = await ana.api.createFile({
      workspaceId,
      body: { title: "Cover Open", content: { kind: "document", markdown: "img" } },
    });
    const privChannel = await ana.api.createChannel({
      workspaceId,
      body: { name: "secret-covers", visibility: "private" },
    });
    const privFile = await ana.api.createFile({
      workspaceId,
      body: {
        title: "Cover Secret",
        channelId: privChannel.id,
        content: { kind: "document", markdown: "secret" },
      },
    });
    const trashedFile = await ana.api.createFile({
      workspaceId,
      body: { title: "Cover Deleted", content: { kind: "document", markdown: "gone" } },
    });
    await ana.api.deleteFile({ workspaceId, fileId: trashedFile.id });

    // External URL cover is rejected (both unknown kind and URL inside preset).
    const badKind = await ana.browser.json(`/api/v1/workspaces/${workspaceId}/wiki/pages`, "POST", {
      title: "Bad Cover Kind",
      cover: { kind: "url", url: "https://evil.example/banner.png" },
    });
    expect(badKind.status).toBe(400);

    const badPreset = await ana.browser.json(`/api/v1/workspaces/${workspaceId}/wiki/pages`, "POST", {
      title: "Bad Cover Preset",
      cover: { kind: "preset", value: "https://evil.example/banner.png" },
    });
    expect(badPreset.status).toBe(400);

    // Oversized icon (> 64 chars) and NUL icon are rejected.
    const longIcon = await ana.browser.json(`/api/v1/workspaces/${workspaceId}/wiki/pages`, "POST", {
      title: "Bad Icon",
      icon: "a".repeat(65),
    });
    expect(longIcon.status).toBe(400);
    const nulIcon = await ana.browser.json(`/api/v1/workspaces/${workspaceId}/wiki/pages`, "POST", {
      title: "Nul Icon",
      icon: "ok\0bad",
    });
    expect(nulIcon.status).toBe(400);

    // Deleted Drive fileId is rejected.
    const deletedCoverErr = await clientError(
      ana.api.createWikiPage({
        workspaceId,
        body: { title: "Deleted Cover", cover: { kind: "file", fileId: trashedFile.id } },
      }),
    );
    expect(deletedCoverErr.status).toBe(400);
    expect(deletedCoverErr.rawCode).toBe("wiki.cover.file");

    // Beto cannot set a cover referencing Ana's private channel fileId.
    const unreadableCoverErr = await clientError(
      beto.api.createWikiPage({
        workspaceId,
        body: { title: "Stolen Cover", cover: { kind: "file", fileId: privFile.id } },
      }),
    );
    expect(unreadableCoverErr.status).toBe(400);
    expect(unreadableCoverErr.rawCode).toBe("wiki.cover.file");

    // Valid Drive fileId and preset work on create and PATCH /meta.
    const page = await beto.api.createWikiPage({
      workspaceId,
      body: {
        title: "Styled Page",
        icon: "📘",
        cover: { kind: "file", fileId: openFile.id, positionY: 50 },
      },
    });
    expect(page.icon).toBe("📘");
    expect(page.cover).toEqual({ kind: "file", fileId: openFile.id, positionY: 50 });

    const patched = await beto.api.updateWikiPageMeta({
      workspaceId,
      pageId: page.slug,
      body: {
        parentVersion: page.version,
        icon: "🚀",
        cover: { kind: "preset", value: "sunrise_1", positionY: 80 },
        isTemplate: true,
      },
    });
    expect(patched.icon).toBe("🚀");
    expect(patched.cover).toEqual({ kind: "preset", value: "sunrise_1", positionY: 80 });
    expect(patched.isTemplate).toBe(true);

    // PATCH /meta rejects unreadable fileId.
    expect(
      (
        await clientError(
          beto.api.updateWikiPageMeta({
            workspaceId,
            pageId: page.slug,
            body: { parentVersion: patched.version, cover: { kind: "file", fileId: privFile.id } },
          }),
        )
      ).status,
    ).toBe(400);

    // Locked page blocks regular member on PATCH /meta, but admin succeeds.
    await ana.api.lockWikiPage({ workspaceId, pageId: page.slug, body: { locked: true } });
    const lockedErr = await clientError(
      beto.api.updateWikiPageMeta({
        workspaceId,
        pageId: page.slug,
        body: { parentVersion: patched.version, icon: "🔥" },
      }),
    );
    expect(lockedErr.status).toBe(403);
    expect(lockedErr.code).toBe("wiki.page_locked");

    const adminPatched = await ana.api.updateWikiPageMeta({
      workspaceId,
      pageId: page.slug,
      body: { parentVersion: patched.version, icon: null, cover: null, isTemplate: false },
    });
    expect(adminPatched.icon).toBeNull();
    expect(adminPatched.cover).toBeNull();
    expect(adminPatched.isTemplate).toBe(false);
  });

  test("two readers see independent favorited states and ACL-filtered parentId across list, search and detail (F7)", async () => {
    const { workspaceId, ana, beto } = await team();

    const secretParent = await ana.api.createWikiPage({
      workspaceId,
      body: {
        title: "Secret Root",
        body: "Ana only",
        access: { kind: "private", userIds: [], agentIds: [] },
      },
    });
    const publicChild = await ana.api.createWikiPage({
      workspaceId,
      body: {
        title: "Public Handbook",
        body: "Visible to everyone in workspace",
        parentId: secretParent.id,
        sortOrder: 10,
      },
    });
    const otherPage = await ana.api.createWikiPage({
      workspaceId,
      body: { title: "Team Notes", body: "Public notes" },
    });

    // Ana favorites publicChild (twice to verify idempotency); Beto favorites otherPage.
    await ana.api.favoriteWikiPage({ workspaceId, pageId: publicChild.slug });
    await ana.api.favoriteWikiPage({ workspaceId, pageId: publicChild.slug });
    await beto.api.favoriteWikiPage({ workspaceId, pageId: otherPage.slug });

    // Beto cannot favorite or unfavorite Ana's restricted page (404, no existence leak).
    expect(
      (await clientError(beto.api.favoriteWikiPage({ workspaceId, pageId: secretParent.slug }))).status,
    ).toBe(404);
    expect(
      (await clientError(beto.api.unfavoriteWikiPage({ workspaceId, pageId: secretParent.slug }))).status,
    ).toBe(404);

    // Detail projection: Ana sees parentId and favorited=true; Beto sees parentId=null and favorited=false.
    const anaDetail = await ana.api.getWikiPage({ workspaceId, pageId: publicChild.slug });
    const betoDetail = await beto.api.getWikiPage({ workspaceId, pageId: publicChild.slug });
    expect(anaDetail.parentId).toBe(secretParent.id);
    expect(anaDetail.favorited).toBe(true);
    expect(betoDetail.parentId).toBeNull();
    expect(betoDetail.favorited).toBe(false);

    // List projection: independent per reader.
    const [anaList, betoList] = await Promise.all([
      ana.api.listWikiPages({ workspaceId }),
      beto.api.listWikiPages({ workspaceId }),
    ]);
    const anaChildSummary = anaList.find((p) => p.slug === publicChild.slug);
    const betoChildSummary = betoList.find((p) => p.slug === publicChild.slug);
    expect(anaChildSummary?.parentId).toBe(secretParent.id);
    expect(anaChildSummary?.favorited).toBe(true);
    expect(betoChildSummary?.parentId).toBeNull();
    expect(betoChildSummary?.favorited).toBe(false);
    expect(anaList.find((p) => p.slug === otherPage.slug)?.favorited).toBe(false);
    expect(betoList.find((p) => p.slug === otherPage.slug)?.favorited).toBe(true);

    // Search projection: independent per reader.
    const [anaSearch, betoSearch] = await Promise.all([
      ana.api.getWikiSearch({ workspaceId, query: { q: "Public Handbook" } }),
      beto.api.getWikiSearch({ workspaceId, query: { q: "Public Handbook" } }),
    ]);
    expect(anaSearch[0]?.parentId).toBe(secretParent.id);
    expect(anaSearch[0]?.favorited).toBe(true);
    expect(betoSearch[0]?.parentId).toBeNull();
    expect(betoSearch[0]?.favorited).toBe(false);

    // Unfavorite is idempotent and leaves other user's favorites untouched.
    await ana.api.unfavoriteWikiPage({ workspaceId, pageId: publicChild.slug });
    await ana.api.unfavoriteWikiPage({ workspaceId, pageId: publicChild.slug });
    expect((await ana.api.getWikiPage({ workspaceId, pageId: publicChild.slug })).favorited).toBe(false);
    expect((await beto.api.getWikiPage({ workspaceId, pageId: otherPage.slug })).favorited).toBe(true);

    const favRows = await server.deps.db
      .select()
      .from(wikiPageFavorites)
      .where(eq(wikiPageFavorites.workspaceId, workspaceId));
    expect(favRows).toHaveLength(1);
    expect(favRows[0]?.userId).toBe(beto.user.id);
  });

  test("apply-template serializes through the live collab queue against concurrent WebSocket edits (S1)", async () => {
    const { workspaceId, ana, beto } = await team();
    const tmpl = await ana.api.createWikiPage({
      workspaceId,
      body: { title: "Live Template", body: "Template body", icon: "⚡", isTemplate: true },
    });

    // Order A: WebSocket edit arrives first (before DB debounce) -> apply-template returns 409 wiki.dirty_draft.
    const p1 = await ana.api.createWikiPage({ workspaceId, body: {} });
    const ed1 = connect(server, beto.browser, workspaceId, `wiki/${workspaceId}/${p1.slug}`);
    try {
      await ed1.synced;
      await server.deps.wikiLive.settled();
      const acksBefore1 = ed1.syncStatus.length;
      await ed1.edit(() => "Beto");
      await until(() => ed1.syncStatus.length > acksBefore1 && ed1.syncStatus.at(-1) === true);
      const err = await clientError(
        ana.api.applyWikiTemplate({
          workspaceId,
          pageId: p1.slug,
          body: { templateId: tmpl.id as string, parentVersion: 1 },
        }),
      );
      expect([err.status, err.rawCode]).toEqual([409, "wiki.dirty_draft"]);
      expect((await ana.api.getWikiPage({ workspaceId, pageId: p1.slug })).version).toBe(1);
      expect((await ed1.md()).trim()).toBe("Beto");
    } finally {
      ed1.close();
      await server.deps.wikiLive.settled();
    }

    // Order B: apply-template holds the page queue while paused in writeTx -> WS edit waits, no conflict.
    const p2 = await ana.api.createWikiPage({ workspaceId, body: {} });
    const ed2 = connect(server, beto.browser, workspaceId, `wiki/${workspaceId}/${p2.slug}`);
    const origRow = pageLock.row;
    const hit = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    try {
      await ed2.synced;
      await server.deps.wikiLive.settled();
      let paused = false;
      pageLock.row = async (tx, id) => {
        if (!paused && id === p2.id) {
          paused = true;
          hit.resolve();
          await resume.promise;
        }
        return origRow(tx, id);
      };
      const req = ana.api.applyWikiTemplate({
        workspaceId,
        pageId: p2.slug,
        body: { templateId: tmpl.id as string, parentVersion: 1 },
      });
      await hit.promise;
      const acksBefore2 = ed2.syncStatus.length;
      await ed2.edit(() => "Concurrent");
      await Bun.sleep(60);
      expect(ed2.syncStatus.length).toBe(acksBefore2);
      resume.resolve();
      const saved = await req;
      await until(
        () => ed2.syncStatus.length > acksBefore2 && ed2.stateless.some((e) => e.type === "published"),
      );
      expect([saved.version, saved.body, ed2.stateless.some((e) => e.type === "conflict")]).toEqual([
        2,
        "Template body",
        false,
      ]);
    } finally {
      pageLock.row = origRow;
      resume.resolve();
      ed2.close();
      await server.deps.wikiLive.settled();
    }
  });

  test("cover.fileId is filtered by reader ACL, person+agent intersection, and trash state across all reads (A1/S3)", async () => {
    const { workspaceId, ana, beto } = await team();
    const privCh = await ana.api.createChannel({
      workspaceId,
      body: { name: "private-covers", visibility: "private" },
    });
    const privFile = await ana.api.createFile({
      workspaceId,
      body: { title: "Private Banner", channelId: privCh.id, content: { kind: "document", markdown: "img" } },
    });
    const tmpl = await ana.api.createWikiPage({
      workspaceId,
      body: { title: "Cover Template", isTemplate: true, cover: { kind: "file", fileId: privFile.id } },
    });
    const anaCopy = await ana.api.createWikiPage({
      workspaceId,
      body: { title: "Ana Copy Cover", fromTemplateId: tmpl.id },
    });
    const betoCopy = await beto.api.createWikiPage({
      workspaceId,
      body: { title: "Beto Copy Cover", fromTemplateId: tmpl.id },
    });
    expect(anaCopy.cover).toEqual({ kind: "file", fileId: privFile.id });
    expect(betoCopy.cover).toBeNull();

    const readCovers = async (who: { api: Api }) => [
      (await who.api.getWikiPage({ workspaceId, pageId: anaCopy.slug })).cover,
      (await who.api.listWikiPages({ workspaceId })).find((p) => p.id === anaCopy.id)?.cover ?? null,
      (await who.api.getWikiSearch({ workspaceId, query: { q: "Ana Copy Cover" } })).find(
        (p) => p.id === anaCopy.id,
      )?.cover ?? null,
    ];
    expect((await beto.api.getWikiPage({ workspaceId, pageId: tmpl.slug })).cover).toBeNull();
    expect(await readCovers(beto)).toEqual([null, null, null]);

    // Person + agent intersection: both must see the private channel file.
    const { id: agentId } = await ana.api.getPrincipalAgent({ workspaceId });
    const coverFor = async (userId: string) =>
      (await listPageSummaries(server.deps.db, { workspaceId, userId, agentId })).find(
        (p) => p.id === anaCopy.id,
      )?.cover ?? null;
    expect(await coverFor(ana.user.id)).toBeNull();
    await server.deps.db
      .insert(channelMemberships)
      .values({ channelId: privCh.id, memberType: "agent", memberId: agentId });
    expect(await coverFor(ana.user.id)).toEqual({ kind: "file", fileId: privFile.id });
    expect(await coverFor(beto.user.id)).toBeNull();

    // Trashing the file hides cover even from Ana across detail, list, and search.
    await ana.api.deleteFile({ workspaceId, fileId: privFile.id });
    expect(await readCovers(ana)).toEqual([null, null, null]);
  });

  test("apply-template enforces policy governor for icon and cover changes on empty official and archived policies (A2/S2)", async () => {
    const { workspaceId, ana, beto } = await team();
    const policy = await ana.api.createWikiPage({
      workspaceId,
      body: { title: "Empty Policy", docKind: "policy", body: "" },
    });
    const promoted = await ana.api.promoteWikiPage({
      workspaceId,
      pageId: policy.slug,
      body: { parentVersion: policy.version },
    });
    if (promoted.outcome !== "promoted") throw new Error("expected promoted");

    const styleTmpl = await beto.api.createWikiPage({
      workspaceId,
      body: {
        title: "Empty Style Template",
        body: "",
        icon: "💡",
        cover: { kind: "preset", value: "sky" },
        isTemplate: true,
      },
    });
    const tryApply = (who: { api: Api }, parentVersion: number) =>
      who.api.applyWikiTemplate({
        workspaceId,
        pageId: policy.slug,
        body: { templateId: styleTmpl.id as string, parentVersion },
      });

    // Non-governor is rejected on both official and archived empty policies.
    const officialErr = await clientError(tryApply(beto, promoted.page.version));
    expect([officialErr.status, officialErr.rawCode]).toEqual([403, "wiki.official.governor"]);
    const archived = await ana.api.updateWikiPageMeta({
      workspaceId,
      pageId: policy.slug,
      body: { parentVersion: promoted.page.version, docStatus: "archived" },
    });
    const archivedErr = await clientError(tryApply(beto, archived.version));
    expect([archivedErr.status, archivedErr.rawCode]).toEqual([403, "wiki.official.governor"]);
    const unchanged = await ana.api.getWikiPage({ workspaceId, pageId: policy.slug });
    expect([unchanged.icon, unchanged.cover]).toEqual([null, null]);

    // Governor can apply the style template.
    const governed = await tryApply(ana, archived.version);
    expect([governed.icon, governed.cover]).toEqual(["💡", { kind: "preset", value: "sky" }]);
  });

  test("first WebSocket open during apply-template loads the committed template version and publishes v3 (A5/S5)", async () => {
    const { workspaceId, ana, beto } = await team();
    const tmpl = await ana.api.createWikiPage({
      workspaceId,
      body: { title: "First Open Template", body: "Template body", isTemplate: true },
    });
    const p = await ana.api.createWikiPage({ workspaceId, body: {} });
    const origRow = pageLock.row;
    const hit = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let ed: ReturnType<typeof connect> | null = null;
    try {
      let paused = false;
      pageLock.row = async (tx, id) => {
        if (!paused && id === p.id) {
          paused = true;
          hit.resolve();
          await resume.promise;
        }
        return origRow(tx, id);
      };
      const req = ana.api.applyWikiTemplate({
        workspaceId,
        pageId: p.slug,
        body: { templateId: tmpl.id as string, parentVersion: 1 },
      });
      await hit.promise;
      // Open the page's very first WebSocket while runOnClean holds serial(p.id).
      const socket = connect(server, beto.browser, workspaceId, `wiki/${workspaceId}/${p.slug}`);
      ed = socket;
      await Bun.sleep(60);
      resume.resolve();
      const saved = await req;
      await socket.synced;
      await server.deps.wikiLive.settled();
      expect(saved.version).toBe(2);
      expect((await socket.md()).trim()).toBe("Template body");
      expect((await beto.api.getWikiPage({ workspaceId, pageId: p.slug })).draft?.parentVersion).toBe(2);

      const acksBefore = socket.syncStatus.length;
      await socket.edit((md) => `${md.trim()}\n\nFollow-up`);
      await until(() => socket.syncStatus.length > acksBefore && socket.syncStatus.at(-1) === true);
      const published = await beto.api.publishWikiPageDraft({
        workspaceId,
        pageId: p.slug,
        body: {},
      });
      expect(published.version).toBe(3);
      expect(published.body).toContain("Template body");
      expect(published.body).toContain("Follow-up");
    } finally {
      pageLock.row = origRow;
      resume.resolve();
      ed?.close();
      await server.deps.wikiLive.settled();
    }
  });

  test("inheritParentAccess copies the parent's current channel or private access inside the transaction (A1)", async () => {
    const { workspaceId, ana, beto } = await team();
    const privCh = await ana.api.createChannel({
      workspaceId,
      body: { name: "founders-wiki", visibility: "private" },
    });
    const parent = await ana.api.createWikiPage({
      workspaceId,
      body: { title: "Roadmap", body: "Initial" },
    });

    // Restrict parent to the private channel after initial creation.
    const restrictedParent = await ana.api.setWikiPageAccess({
      workspaceId,
      pageId: parent.slug,
      body: { access: { kind: "channel", channelId: privCh.id } },
    });

    // Subpage with inheritParentAccess copies the live channel access atomically.
    const channelChild = await ana.api.createWikiPage({
      workspaceId,
      body: { title: "Q4 Plan", parentId: restrictedParent.id, inheritParentAccess: true },
    });
    expect(channelChild.restricted).toBe(true);
    expect(channelChild.access).toEqual({
      kind: "channel",
      channelId: privCh.id,
      channelName: "founders-wiki",
    });
    expect((await clientError(beto.api.getWikiPage({ workspaceId, pageId: channelChild.slug }))).status).toBe(
      404,
    );
    expect((await beto.api.listWikiPages({ workspaceId })).some((p) => p.slug === channelChild.slug)).toBe(
      false,
    );

    // Restrict parent to private (Ana only) and verify private access inheritance.
    const privateParent = await ana.api.setWikiPageAccess({
      workspaceId,
      pageId: restrictedParent.slug,
      body: { access: { kind: "private", userIds: [ana.user.id], agentIds: [] } },
    });
    const privateChild = await ana.api.createWikiPage({
      workspaceId,
      body: { title: "Board Memo", parentId: privateParent.id, inheritParentAccess: true },
    });
    expect(privateChild.restricted).toBe(true);
    expect(privateChild.access?.kind).toBe("private");
    expect((await clientError(beto.api.getWikiPage({ workspaceId, pageId: privateChild.slug }))).status).toBe(
      404,
    );

    // Callers that omit inheritParentAccess keep the default workspace-wide behavior.
    const defaultChild = await ana.api.createWikiPage({
      workspaceId,
      body: { title: "Public Subpage", parentId: privateParent.id },
    });
    expect(defaultChild.restricted).toBe(false);
    expect(defaultChild.access).toBeNull();
    expect((await beto.api.getWikiPage({ workspaceId, pageId: defaultChild.slug })).title).toBe(
      "Public Subpage",
    );

    // A1 with templates: open workspace template + private parent + inheritParentAccess -> private child.
    const openTemplate = await ana.api.createWikiPage({
      workspaceId,
      body: { title: "Open Template", body: "Template text", isTemplate: true },
    });
    const privateFromOpenTmpl = await ana.api.createWikiPage({
      workspaceId,
      body: {
        title: "Private From Open Template",
        parentId: privateParent.id,
        fromTemplateId: openTemplate.id,
        inheritParentAccess: true,
      },
    });
    expect(privateFromOpenTmpl.restricted).toBe(true);
    expect(privateFromOpenTmpl.access?.kind).toBe("private");
    expect(privateFromOpenTmpl.body).toBe("Template text");
    expect(
      (await clientError(beto.api.getWikiPage({ workspaceId, pageId: privateFromOpenTmpl.slug }))).status,
    ).toBe(404);

    // Without inheritParentAccess, open template keeps its default workspace-wide access.
    const openFromOpenTmpl = await ana.api.createWikiPage({
      workspaceId,
      body: {
        title: "Open From Open Template",
        parentId: privateParent.id,
        fromTemplateId: openTemplate.id,
      },
    });
    expect(openFromOpenTmpl.restricted).toBe(false);
    expect(openFromOpenTmpl.access).toBeNull();

    // Restricted template + open parent + inheritParentAccess -> rejected by audienceWithin (403).
    const restrictedTemplate = await ana.api.createWikiPage({
      workspaceId,
      body: {
        title: "Secret Template",
        body: "Restricted text",
        isTemplate: true,
        access: { kind: "private", userIds: [ana.user.id], agentIds: [] },
      },
    });
    const openParent = await ana.api.createWikiPage({
      workspaceId,
      body: { title: "Open Parent", body: "Visible to all" },
    });
    const widenErr = await clientError(
      ana.api.createWikiPage({
        workspaceId,
        body: {
          title: "Attempted Widen",
          parentId: openParent.id,
          fromTemplateId: restrictedTemplate.id,
          inheritParentAccess: true,
        },
      }),
    );
    expect([widenErr.status, widenErr.rawCode]).toEqual([403, "wiki.template.access"]);
  });
});
