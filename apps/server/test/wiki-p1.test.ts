import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { fakeProvider } from "@vanr/engine/models/fake";
import type { ModelProvider } from "@vanr/engine/models/types";
import { and, count, eq, isNull } from "drizzle-orm";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import type { RunningServer } from "../src/server";
import {
  agentKey,
  canReadPage,
  readablePagesSql,
  userKey,
  type WikiAccess,
  type WikiViewer,
} from "../src/wiki/access";
import {
  anchorAt,
  createProposal,
  LOCATE_CANDIDATES,
  locate,
  MAX_COMMENTS,
  MAX_HUNKS,
} from "../src/wiki/annotations";
import { summaryLine } from "../src/wiki/changes";
import { CHECK_NOW_GAP_MS, checkWorkspace, parseCheck } from "../src/wiki/checks";
import { createPage, pageBySlug, recordRead } from "../src/wiki/wiki";
import { apiError as baseError, basesApi } from "./bases-api";
import { Browser, SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { swapPrincipal } from "./principal";
import { memberOf, type Person, seedChannel, seedDm, seedWorkspace } from "./seed";
import { ApiError, apiError, wikiApi } from "./wiki-api";
import { connect, until } from "./wiki-live";

let skew = 0;
let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer({ now: () => new Date(Date.now() + skew), wikiDebounceMs: 50 });
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@wiki-p1.test`;
const withApi = (p: Person) => ({ ...p, api: { wiki: wikiApi(p.browser) } });
const db = () => server.deps.db;

async function seedAgent(workspaceId: string, owner: Person, name: string, channelIds: string[] = []) {
  const id = newId("agt");
  await swapPrincipal(db(), {
    id,
    workspaceId,
    name,
    handle: `${name.toLowerCase()}${++n}`,
    model: "claude-haiku-5-5",
    ownerUserId: owner.user.id,
    appearance: { color: "blue", eyes: "round", adornment: "none" },
  });
  if (channelIds.length)
    await db()
      .insert(schema.channelMemberships)
      .values(channelIds.map((channelId) => ({ channelId, memberType: "agent" as const, memberId: id })));
  return id;
}

async function team() {
  const ana = withApi(await signedIn(server, "Ana", email("ana")));
  const { workspaceId, general } = await seedWorkspace(server, ana, "Handbook");
  const beto = withApi(await memberOf(server, workspaceId, "Beto", email("beto")));
  const lia = await seedAgent(workspaceId, ana, "Lia", [general]);
  return { workspaceId, general, ana, beto, lia };
}

const restrictPrivate = { kind: "private" as const, userIds: [], agentIds: [] };
const rowOf = (workspaceId: string, slug: string) => pageBySlug(db(), { workspaceId, system: true }, slug);

describe("per-page access", () => {
  test(
    "attack: Beto doesn't read, find, list or see it in the graph, index, changes, panel, search, export or trash",
    async () => {
      const { workspaceId, ana, beto } = await team();
      const secret = await ana.api.wiki.createWikiPage(workspaceId, {
        title: "Salaries",
        folder: "HR",
        body: "Salary table zebrafish. See [[Public]].",
      });
      const open = await ana.api.wiki.createWikiPage(workspaceId, {
        title: "Public",
        body: "See [[Salaries]].",
      });
      const set = await ana.api.wiki.setWikiPageAccess(workspaceId, secret.slug, restrictPrivate);
      expect(set.access).toMatchObject({ kind: "private", people: [{ name: "Ana" }], agents: [] });
      expect(set.restricted).toBe(true);
      const slug = set.slug;
      expect(slug).toMatch(/^salaries-[a-z]{8}$/);
      expect((await apiError(ana.api.wiki.getWikiPage(workspaceId, secret.slug))).status).toBe(404);
      expect((await ana.api.wiki.listWikiPages(workspaceId)).find((p) => p.slug === slug)?.restricted).toBe(
        true,
      );

      const reads: [string, () => Promise<unknown>][] = [
        ["page", () => beto.api.wiki.getWikiPage(workspaceId, slug)],
        [
          "history",
          () => beto.browser.fetch(`/api/v1/workspaces/${workspaceId}/wiki/pages/${slug}/history`).then(fail),
        ],
        [
          "version",
          () =>
            beto.browser.fetch(`/api/v1/workspaces/${workspaceId}/wiki/pages/${slug}/versions/1`).then(fail),
        ],
        ["diff", () => beto.api.wiki.getWikiPageDiff(workspaceId, slug)],
        ["panel", () => beto.api.wiki.getWikiPagePanel(workspaceId, slug)],
        ["annotations", () => beto.api.wiki.listWikiPageAnnotations(workspaceId, slug)],
        ["comment", () => beto.api.wiki.createWikiPageComment(workspaceId, slug, { body: "hi" })],
        ["local graph", () => beto.api.wiki.getWikiGraph(workspaceId, { pageId: slug })],
        ["edit", () => beto.api.wiki.replaceWikiPage(workspaceId, slug, { body: "x", parentVersion: 1 })],
        ["access", () => beto.api.wiki.setWikiPageAccess(workspaceId, slug, null)],
        ["publish draft", () => beto.api.wiki.publishWikiPageDraft(workspaceId, slug)],
      ];
      const statuses: [string, number][] = [];
      for (const [what, call] of reads) statuses.push([what, (await apiError(call())).status]);
      expect(statuses).toEqual(reads.map(([what]) => [what, 404]));

      expect((await beto.api.wiki.listWikiPages(workspaceId)).map((p) => p.slug)).toEqual([open.slug]);
      expect(await beto.api.wiki.getWikiSearch(workspaceId, "zebrafish")).toEqual([]);
      expect((await ana.api.wiki.getWikiSearch(workspaceId, "zebrafish")).map((p) => p.slug)).toEqual([slug]);
      const hits = (who: Person) =>
        server.deps.search.search({ workspaceId, userId: who.user.id }, "zebrafish");
      expect(await hits(beto)).toEqual([]);
      expect((await hits(ana)).length).toBeGreaterThan(0);
      const graph = await beto.api.wiki.getWikiGraph(workspaceId);
      expect(graph.nodes.map((x) => x.slug)).toEqual([open.slug]);
      expect(graph.edges).toEqual([]);
      const panel = await beto.api.wiki.getWikiPagePanel(workspaceId, open.slug);
      expect(panel.outgoing.map((o) => [o.state, o.page])).toEqual([["missing", null]]);
      expect(panel.inboundLinks).toEqual([]);
      expect((await beto.api.wiki.getWikiPage(workspaceId, open.slug)).inboundLinks).toEqual([]);
      expect(
        (await ana.api.wiki.getWikiPage(workspaceId, open.slug)).inboundLinks.map((b) => b.slug),
      ).toEqual([slug]);
      const index = await beto.api.wiki.getWikiIndex(workspaceId);
      expect(index.markdown).not.toContain("[[Salaries]]");
      expect(index.pages).toBe(1);
      expect((await beto.api.wiki.listWikiChanges(workspaceId)).map((e) => e.title)).not.toContain(
        "Salaries",
      );
      const zip = unzipSync(
        new Uint8Array(await (await beto.api.wiki.exportWiki(workspaceId)).arrayBuffer()),
      );
      expect(Object.keys(zip).some((k) => k.includes("Salaries"))).toBe(false);
      expect(Object.values(zip).some((v) => strFromU8(v).includes("zebrafish"))).toBe(false);
      await ana.api.wiki.deleteWikiPage(workspaceId, slug);
      expect((await beto.api.wiki.getWikiTrash(workspaceId)).map((p) => p.slug)).toEqual([]);
      expect((await apiError(beto.api.wiki.restoreWikiTrash(workspaceId, slug))).status).toBe(404);
      expect((await apiError(beto.api.wiki.deleteWikiTrash(workspaceId, slug))).status).toBe(404);
      await ana.api.wiki.restoreWikiTrash(workspaceId, slug);
      await ana.api.wiki.setWikiPageAccess(workspaceId, slug, null);
      expect((await beto.api.wiki.getWikiPage(workspaceId, slug)).title).toBe("Salaries");
      expect((await beto.api.wiki.getWikiSearch(workspaceId, "zebrafish")).map((p) => p.slug)).toEqual([
        slug,
      ]);
      expect((await hits(beto)).length).toBeGreaterThan(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: a database on a restricted page doesn't show Beto the page, nor lets him put one there",
    async () => {
      const { workspaceId, ana, beto } = await team();
      const secret = await ana.api.wiki.createWikiPage(workspaceId, { title: "Acquisition", body: "x" });
      const anaBases = basesApi(ana.browser);
      const betoBases = basesApi(beto.browser);
      const inline = await anaBases.create(workspaceId, { title: "Targets", pageSlug: secret.slug });
      const { slug } = await ana.api.wiki.setWikiPageAccess(workspaceId, secret.slug, restrictPrivate);

      expect((await betoBases.list(workspaceId)).bases.find((b) => b.id === inline.id)).toBeUndefined();
      expect((await baseError(betoBases.get(workspaceId, inline.id))).status).toBe(404);
      expect((await anaBases.list(workspaceId)).bases.find((b) => b.id === inline.id)?.page).toEqual({
        slug,
        title: "Acquisition",
      });
      expect((await anaBases.get(workspaceId, inline.id)).page).toEqual({ slug, title: "Acquisition" });

      const before = (await betoBases.list(workspaceId)).bases.length;
      expect(
        (await baseError(betoBases.create(workspaceId, { title: "Probe", pageSlug: slug }))).status,
      ).toBe(404);
      expect((await betoBases.list(workspaceId)).bases.length).toBe(before);
      expect((await anaBases.create(workspaceId, { title: "Mine", pageSlug: slug })).page?.slug).toBe(slug);
    },
    SERVER_TEST_MS,
  );

  test(
    "by channel: whoever reads the channel; joining and leaving it; a channel they don't read is rejected",
    async () => {
      const { workspaceId, ana, beto } = await team();
      const board = await seedChannel(server, workspaceId, {
        name: "board",
        visibility: "private",
        members: [ana],
      });
      const page = await ana.api.wiki.createWikiPage(workspaceId, { title: "Agenda", body: "Board agenda." });
      const set = await ana.api.wiki.setWikiPageAccess(workspaceId, page.slug, {
        kind: "channel",
        channelId: board,
      });
      expect(set.access).toEqual({ kind: "channel", channelId: board, channelName: "board" });
      expect((await apiError(beto.api.wiki.getWikiPage(workspaceId, set.slug))).status).toBe(404);
      const other = await beto.api.wiki.createWikiPage(workspaceId, { title: "Mine", body: "x" });
      const rejected = await apiError(
        beto.api.wiki.setWikiPageAccess(workspaceId, other.slug, { kind: "channel", channelId: board }),
      );
      expect([rejected.status, rejected.code]).toEqual([400, "wiki.access.channel"]);
      const dmId = await seedDm(server, workspaceId, ana, beto);
      const dm = await apiError(
        ana.api.wiki.setWikiPageAccess(workspaceId, set.slug, { kind: "channel", channelId: dmId }),
      );
      expect([dm.status, dm.code]).toEqual([400, "wiki.access.channel"]);
      const membership = { channelId: board, memberType: "person" as const, memberId: beto.user.id };
      await db().insert(schema.channelMemberships).values(membership);
      expect((await beto.api.wiki.getWikiPage(workspaceId, set.slug)).title).toBe("Agenda");
      await db()
        .delete(schema.channelMemberships)
        .where(
          and(
            eq(schema.channelMemberships.channelId, board),
            eq(schema.channelMemberships.memberType, "person"),
            eq(schema.channelMemberships.memberId, beto.user.id),
          ),
        );
      expect((await apiError(beto.api.wiki.getWikiPage(workspaceId, set.slug))).status).toBe(404);
      await db().delete(schema.channels).where(eq(schema.channels.id, board));
      expect((await apiError(ana.api.wiki.getWikiPage(workspaceId, set.slug))).status).toBe(404);
      expect((await rowOf(workspaceId, set.slug)).access).toEqual({ kind: "channel", channelId: board });
    },
    SERVER_TEST_MS,
  );

  test("attack: a person or agent of another workspace (or an archived agent) on the list is rejected; whoever restricts is always in", async () => {
    const { workspaceId, ana, beto } = await team();
    const other = await team();
    const archived = await seedAgent(workspaceId, ana, "Old");
    await db().update(schema.agents).set({ archivedAt: new Date() }).where(eq(schema.agents.id, archived));
    const page = await beto.api.wiki.createWikiPage(workspaceId, { title: "Notes", body: "x" });
    for (const input of [
      { kind: "private" as const, userIds: [other.ana.user.id], agentIds: [] },
      { kind: "private" as const, userIds: [], agentIds: [other.lia] },
      { kind: "private" as const, userIds: [], agentIds: [archived] },
      { kind: "channel" as const, channelId: other.general },
    ]) {
      const err = await apiError(beto.api.wiki.setWikiPageAccess(workspaceId, page.slug, input));
      expect([err.status, err.code]).toEqual(
        input.kind === "channel" ? [400, "wiki.access.channel"] : [400, "wiki.access.principal"],
      );
    }
    expect((await rowOf(workspaceId, page.slug)).access).toBeNull();
    const set = await beto.api.wiki.setWikiPageAccess(workspaceId, page.slug, {
      kind: "private",
      userIds: [ana.user.id],
      agentIds: [],
    });
    expect(set.access?.kind === "private" && set.access.people.map((p) => p.name).sort()).toEqual([
      "Ana",
      "Beto",
    ]);
    const bad = await beto.browser.json(
      `/api/v1/workspaces/${workspaceId}/wiki/pages/${set.slug}/access`,
      "PUT",
      { access: { kind: "private", principals: ["user:x"] } },
    );
    expect(bad.status).toBe(400);
  });

  test(
    "attack: the restricted title doesn't leak through the slug, the check, a link or the vault import",
    async () => {
      const { workspaceId, ana, beto } = await team();
      const hidden = await ana.api.wiki.createWikiPage(workspaceId, {
        title: "Firing Carl",
        folder: "HR",
        body: "Confidential. See [[Target]].",
      });
      await ana.api.wiki.setWikiPageAccess(workspaceId, hidden.slug, restrictPrivate);
      await beto.api.wiki.createWikiPage(workspaceId, { title: "Target", body: "x" });
      await beto.api.wiki.createWikiPage(workspaceId, {
        title: "Probe",
        body: "[[Firing Carl]] [[Firing Mary]]",
      });
      const kinds = (report: Awaited<ReturnType<typeof beto.api.wiki.getWikiChecks>>) => ({
        broken: report.findings
          .flatMap((f) => (f.kind === "broken_link" ? [`${f.target}:${f.state}`] : []))
          .sort(),
        orphans: report.findings.flatMap((f) => (f.kind === "orphan" ? [f.page.title] : [])).sort(),
      });
      expect(kinds(await beto.api.wiki.getWikiChecks(workspaceId))).toEqual({
        broken: ["Firing Carl:missing", "Firing Mary:missing"],
        orphans: ["Probe", "Target"],
      });
      expect(kinds(await ana.api.wiki.getWikiChecks(workspaceId))).toEqual({
        broken: ["Firing Mary:missing"],
        orphans: ["Probe"],
      });
      const zip = zipSync({ "HR/Firing Carl.md": strToU8("my version"), "Readme.md": strToU8("hi") });
      const imported = await beto.api.wiki.importWikiVault(workspaceId, {
        file: new Blob([zip]),
        fileName: "hr.zip",
      });
      expect([imported.created, imported.skipped]).toEqual([2, 0]);
      const other = await beto.api.wiki.createWikiPage(workspaceId, {
        title: "Firing Mary",
        folder: "HR",
        body: "x",
      });
      const twin = (await beto.api.wiki.listWikiPages(workspaceId)).find((p) => p.title === "Firing Carl");
      expect([twin?.slug, other.slug]).toEqual(["firing-carl", "firing-mary"]);
      const probe = (who: typeof ana) => who.api.wiki.getWikiPagePanel(workspaceId, "probe");
      expect((await probe(beto)).outgoing.map((o) => o.page?.slug ?? o.state)).toEqual([
        "firing-carl",
        "firing-mary",
      ]);
      expect((await probe(ana)).outgoing[0]?.page?.slug).toBe("firing-carl");
      const budget = await ana.api.wiki.createWikiPage(workspaceId, { title: "Team Budget", body: "secret" });
      await ana.api.wiki.setWikiPageAccess(workspaceId, budget.slug, restrictPrivate);
      const open = await beto.api.wiki.createWikiPage(workspaceId, {
        title: "Team Budget",
        folder: "Finance/Deep",
        body: "o",
      });
      const linker = await beto.api.wiki.createWikiPage(workspaceId, {
        title: "Linker",
        body: "[[Team Budget]]",
      });
      for (const who of [ana, beto])
        expect((await who.api.wiki.getWikiPagePanel(workspaceId, linker.slug)).outgoing[0]?.page?.slug).toBe(
          open.slug,
        );
    },
    SERVER_TEST_MS,
  );

  test("attack: only who created the page or an admin changes who reads it, with the role read when it writes", async () => {
    const { workspaceId, ana, beto } = await team();
    const anas = await ana.api.wiki.createWikiPage(workspaceId, { title: "Policy", body: "rule" });
    expect((await beto.api.wiki.getWikiPage(workspaceId, anas.slug)).accessEditable).toBe(false);
    const err = await apiError(beto.api.wiki.setWikiPageAccess(workspaceId, anas.slug, restrictPrivate));
    expect([err.status, err.code]).toEqual([403, "wiki.access.owner"]);
    expect((await ana.api.wiki.getWikiPage(workspaceId, anas.slug)).access).toBeNull();
    const betos = await beto.api.wiki.createWikiPage(workspaceId, { title: "Beto's draft", body: "x" });
    expect((await beto.api.wiki.getWikiPage(workspaceId, betos.slug)).accessEditable).toBe(true);
    const forBeto = await createPage(server.deps, {
      workspaceId,
      title: "Made by Lia",
      body: "y",
      author: { type: "agent", id: "agt_lia", actingFor: beto.user.id },
    });
    expect((await beto.api.wiki.getWikiPage(workspaceId, forBeto.slug)).accessEditable).toBe(true);
    expect((await ana.api.wiki.getWikiPage(workspaceId, forBeto.slug)).accessEditable).toBe(true);
    const mine = await beto.api.wiki.setWikiPageAccess(workspaceId, betos.slug, {
      kind: "private",
      userIds: [ana.user.id],
      agentIds: [],
    });
    expect((await ana.api.wiki.setWikiPageAccess(workspaceId, mine.slug, null)).access).toBeNull();
    await ana.api.wiki.lockWikiPage(workspaceId, mine.slug, true);
    expect(
      (await apiError(beto.api.wiki.setWikiPageAccess(workspaceId, mine.slug, restrictPrivate))).code,
    ).toBe("wiki.page_locked");
    const caio = withApi(await memberOf(server, workspaceId, "Caio", email("caio"), "admin"));
    const p = await beto.api.wiki.createWikiPage(workspaceId, { title: "Caio test", body: "z" });
    expect((await caio.api.wiki.getWikiPage(workspaceId, p.slug)).accessEditable).toBe(true);
    await db()
      .update(schema.members)
      .set({ role: "member" })
      .where(and(eq(schema.members.workspaceId, workspaceId), eq(schema.members.userId, caio.user.id)));
    expect((await apiError(caio.api.wiki.setWikiPageAccess(workspaceId, p.slug, restrictPrivate))).code).toBe(
      "wiki.access.owner",
    );
  });

  test("agentEdits ACL: creator, admin, locked page, and 404 on restricted page", async () => {
    const { workspaceId, ana, beto } = await team();
    const anas = await ana.api.wiki.createWikiPage(workspaceId, { title: "Management Guide", body: "rule" });
    expect((await ana.api.wiki.getWikiPage(workspaceId, anas.slug)).agentEditsEditable).toBe(true);
    expect((await beto.api.wiki.getWikiPage(workspaceId, anas.slug)).agentEditsEditable).toBe(false);
    for (const mode of ["propose", "direct"] as const) {
      const err = await apiError(
        beto.api.wiki.updateWikiPageMeta(workspaceId, anas.slug, { parentVersion: 1, agentEdits: mode }),
      );
      expect([err.status, err.code]).toEqual([403, "wiki.agent_edits.owner"]);
    }
    expect((await rowOf(workspaceId, anas.slug)).agentEdits).toBe("direct");

    const betos = await beto.api.wiki.createWikiPage(workspaceId, { title: "Beto Notes", body: "draft" });
    expect((await beto.api.wiki.getWikiPage(workspaceId, betos.slug)).agentEditsEditable).toBe(true);
    const tightened = await beto.api.wiki.updateWikiPageMeta(workspaceId, betos.slug, {
      parentVersion: 1,
      agentEdits: "propose",
    });
    expect(tightened.agentEdits).toBe("propose");
    const forBeto = await createPage(server.deps, {
      workspaceId,
      title: "Draft by Lia",
      body: "x",
      author: { type: "agent", id: "agt_lia", actingFor: beto.user.id },
    });
    expect((await beto.api.wiki.getWikiPage(workspaceId, forBeto.slug)).agentEditsEditable).toBe(true);
    expect(
      (
        await beto.api.wiki.updateWikiPageMeta(workspaceId, forBeto.slug, {
          parentVersion: 1,
          agentEdits: "propose",
        })
      ).agentEdits,
    ).toBe("propose");

    await ana.api.wiki.lockWikiPage(workspaceId, betos.slug, true);
    expect((await beto.api.wiki.getWikiPage(workspaceId, betos.slug)).agentEditsEditable).toBe(false);
    expect((await ana.api.wiki.getWikiPage(workspaceId, betos.slug)).agentEditsEditable).toBe(true);
    const locked = await apiError(
      beto.api.wiki.updateWikiPageMeta(workspaceId, betos.slug, { parentVersion: 1, agentEdits: "direct" }),
    );
    expect([locked.status, locked.code]).toEqual([403, "wiki.page_locked"]);
    expect(
      (
        await ana.api.wiki.updateWikiPageMeta(workspaceId, betos.slug, {
          parentVersion: 1,
          agentEdits: "direct",
        })
      ).agentEdits,
    ).toBe("direct");

    const restricted = await ana.api.wiki.setWikiPageAccess(workspaceId, anas.slug, restrictPrivate);
    const hidden = await apiError(
      beto.api.wiki.updateWikiPageMeta(workspaceId, restricted.slug, {
        parentVersion: 1,
        agentEdits: "propose",
      }),
    );
    expect(hidden.status).toBe(404);
  });

  test("a person taken off the workspace stays on the list but reads nothing; an id of another workspace is 404", async () => {
    const { workspaceId, ana, beto } = await team();
    const other = await team();
    const page = await ana.api.wiki.createWikiPage(workspaceId, { title: "Shared", body: "x" });
    const set = await ana.api.wiki.setWikiPageAccess(workspaceId, page.slug, {
      kind: "private",
      userIds: [beto.user.id],
      agentIds: [],
    });
    expect((await beto.api.wiki.getWikiPage(workspaceId, set.slug)).title).toBe("Shared");
    await db()
      .delete(schema.members)
      .where(and(eq(schema.members.workspaceId, workspaceId), eq(schema.members.userId, beto.user.id)));
    expect((await apiError(beto.api.wiki.getWikiPage(workspaceId, set.slug))).status).toBe(404);
    expect((await apiError(beto.api.wiki.getWikiChecks(workspaceId))).status).toBe(404);
    expect((await apiError(other.ana.api.wiki.getWikiPage(other.workspaceId, set.slug))).status).toBe(404);
    const anon = wikiApi(new Browser(server.url));
    for (const call of [
      () => anon.setWikiPageAccess(workspaceId, set.slug, null),
      () => anon.listWikiPageAnnotations(workspaceId, set.slug),
      () => anon.createWikiPageComment(workspaceId, set.slug, { body: "x" }),
      () => anon.setWikiAnnotationResolution(workspaceId, "ann_x"),
      () => anon.deleteWikiAnnotationResolution(workspaceId, "ann_x"),
      () => anon.deleteWikiAnnotation(workspaceId, "ann_x"),
      () => anon.decideWikiAnnotation(workspaceId, "ann_x", [{ hunkId: "h1", accept: true }]),
      () => anon.getWikiIndex(workspaceId),
      () => anon.listWikiChanges(workspaceId),
      () => anon.getWikiChecks(workspaceId),
      () => anon.createWikiCheck(workspaceId),
    ])
      expect((await apiError(call())).status).toBe(401);
  });

  test("attack: the most read pages and a rename's relinking name no restricted page", async () => {
    const { workspaceId, ana, beto, lia } = await team();
    const target = await beto.api.wiki.createWikiPage(workspaceId, { title: "Handbook", body: "x" });
    const hidden = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Hidden",
      body: "See [[Handbook]].",
    });
    const open = await ana.api.wiki.createWikiPage(workspaceId, { title: "Open", body: "See [[Handbook]]." });
    const { slug } = await ana.api.wiki.setWikiPageAccess(workspaceId, hidden.slug, restrictPrivate);
    for (const s of [slug, open.slug])
      await recordRead(server.deps, (await rowOf(workspaceId, s)).id, { type: "agent", id: lia });
    expect((await beto.api.wiki.getWikiReads(workspaceId)).map((r) => r.slug)).toEqual([open.slug]);
    expect((await ana.api.wiki.getWikiReads(workspaceId)).map((r) => r.slug).sort()).toEqual(
      [open.slug, slug].sort(),
    );
    const renamed = await beto.api.wiki.renameWikiPage(workspaceId, target.slug, "Guidebook");
    expect(renamed.relinked?.rewritten.map((p) => p.slug)).toEqual([open.slug]);
    expect((await rowOf(workspaceId, slug)).body).toBe("See [[Handbook]].");
    const panel = await ana.api.wiki.getWikiPagePanel(workspaceId, slug);
    expect(panel.outgoing.map((o) => o.page?.slug)).toEqual([target.slug]);
  });

  test("a page in a restricted page's folder, or moved into it, doesn't inherit the restriction", async () => {
    const { workspaceId, ana, beto } = await team();
    const parent = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Plans",
      folder: "Board",
      body: "x",
    });
    await ana.api.wiki.setWikiPageAccess(workspaceId, parent.slug, restrictPrivate);
    const sibling = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Minutes",
      folder: "Board",
      body: "y",
    });
    const moved = await ana.api.wiki.createWikiPage(workspaceId, { title: "Loose", body: "z" });
    await ana.api.wiki.moveWikiPage(workspaceId, moved.slug, "Board");
    const seen = (await beto.api.wiki.listWikiPages(workspaceId)).map((p) => [
      p.slug,
      p.folder,
      p.restricted,
    ]);
    expect(seen.sort()).toEqual([
      [moved.slug, "Board", false],
      [sibling.slug, "Board", false],
    ]);
  });

  test("an agent reading for a person: what both read (the intersection)", async () => {
    const { workspaceId, ana, beto, lia } = await team();
    const page = await ana.api.wiki.createWikiPage(workspaceId, { title: "Plans", body: "Secret plan." });
    const { slug } = await ana.api.wiki.setWikiPageAccess(workspaceId, page.slug, restrictPrivate);
    const row = await rowOf(workspaceId, slug);
    const reads = (v: Omit<WikiViewer, "workspaceId">) => canReadPage(db(), { workspaceId, ...v }, row);
    expect([
      await reads({ userId: ana.user.id }),
      await reads({ userId: ana.user.id, agentId: lia }),
    ]).toEqual([true, false]);
    const again = await ana.api.wiki.setWikiPageAccess(workspaceId, slug, {
      kind: "private",
      userIds: [],
      agentIds: [lia],
    });
    expect(again.slug).toBe(slug);
    const updated = await rowOf(workspaceId, slug);
    const after = (v: Omit<WikiViewer, "workspaceId">) => canReadPage(db(), { workspaceId, ...v }, updated);
    expect([
      await after({ userId: ana.user.id, agentId: lia }),
      await after({ agentId: lia }),
      await after({ userId: beto.user.id, agentId: lia }),
      await after({}),
    ]).toEqual([true, true, false, false]);
  });

  test(
    "fuzz: the rule in SQL (readablePagesSql) and in JS (canReadPage) give the same answer",
    async () => {
      let seed = 0x5eed;
      const rand = () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      const pick = <T>(xs: readonly T[]): T => {
        const x = xs[Math.floor(rand() * xs.length)];
        if (x === undefined) throw new Error("empty");
        return x;
      };
      const some = <T>(xs: readonly T[]): T[] => xs.filter(() => rand() < 0.4);

      const { workspaceId, ana, beto, lia, general } = await team();
      const caio = await memberOf(server, workspaceId, "Caio", email("caio"));
      const people = [ana, beto, caio];
      const channels = [general];
      for (const [i, visibility] of (["public", "public", "private", "private"] as const).entries()) {
        const members = some([beto, caio]);
        channels.push(
          await seedChannel(server, workspaceId, { name: `c${i}`, visibility, members: [ana, ...members] }),
        );
      }
      const agents = [lia];
      for (const name of ["Rui", "Sol"]) agents.push(await seedAgent(workspaceId, ana, name, some(channels)));
      const keys = [
        ...people.map((p) => userKey(p.user.id)),
        ...agents.map(agentKey),
        userKey("usr_ghost"),
        agentKey("agt_ghost"),
      ];
      for (let i = 0; i < 40; i++) {
        const p = await ana.api.wiki.createWikiPage(workspaceId, { title: `P${i}`, body: "x" });
        const r = rand();
        const access: WikiAccess | null =
          r < 0.25
            ? null
            : r < 0.6
              ? { kind: "channel", channelId: rand() < 0.1 ? "ch_ghost" : pick(channels) }
              : { kind: "private", principals: some(keys) };
        await db()
          .update(schema.knowledgePages)
          .set({ access })
          .where(
            and(eq(schema.knowledgePages.workspaceId, workspaceId), eq(schema.knowledgePages.slug, p.slug)),
          );
      }
      const rows = await db()
        .select()
        .from(schema.knowledgePages)
        .where(
          and(eq(schema.knowledgePages.workspaceId, workspaceId), isNull(schema.knowledgePages.deletedAt)),
        );
      const viewers: WikiViewer[] = [{ workspaceId }];
      for (const p of people) viewers.push({ workspaceId, userId: p.user.id });
      for (const a of agents) viewers.push({ workspaceId, agentId: a });
      for (const p of people)
        for (const a of agents) viewers.push({ workspaceId, userId: p.user.id, agentId: a });
      let readable = 0;
      for (const viewer of viewers) {
        const bySql = (
          await db()
            .select({ id: schema.knowledgePages.id })
            .from(schema.knowledgePages)
            .where(
              and(
                eq(schema.knowledgePages.workspaceId, workspaceId),
                isNull(schema.knowledgePages.deletedAt),
                readablePagesSql(viewer),
              ),
            )
        )
          .map((r) => r.id)
          .sort();
        const byJs: string[] = [];
        for (const row of rows) if (await canReadPage(db(), viewer, row)) byJs.push(row.id);
        expect({ viewer, ids: bySql }).toEqual({ viewer, ids: byJs.sort() });
        readable += bySql.length;
      }
      expect(readable).toBeGreaterThan(viewers.length);
      expect(readable).toBeLessThan(viewers.length * rows.length);
    },
    SERVER_TEST_MS * 2,
  );
});

async function fail(res: Response): Promise<never> {
  throw new ApiError(res.status, `http_${res.status}`, await res.text());
}

describe("anchored comments", () => {
  test("the anchor finds the right occurrence by its context; a deleted passage becomes an orphan", () => {
    const text = "The deadline is Friday. Then: the deadline is Friday, again.";
    const at = text.lastIndexOf("deadline is Friday");
    const anchor = anchorAt(text, at, "deadline is Friday".length);
    expect(locate(text, anchor)).toBe(at);
    expect(locate(`New start. ${text}`, anchor)).toBe(at + "New start. ".length);
    expect(locate("Nothing like it here.", anchor)).toBeNull();
  });

  {
    const block = "abcdefghijklmnopqrstuvwxyz123456" + "2 days" + "ABCDEFGHIJKLMNOPQRSTUVWXYZ123456";
    const twins = `Finance\n${block}\n\nSupport\n${block}`;
    const reordered = "New intro.\n\nSupport takes (2 days)!\n\nFinance: 2 days.";
    const many = `${"A".repeat(32)}2 days${"B".repeat(32)}${".".repeat(30)}`.repeat(501);
    const ranked = `${"a".repeat(32)}2 days${"b".repeat(32)}`;
    const rankedNow = `${"x".repeat(12)}${"a".repeat(20)}2 days${"b".repeat(18)}${"y".repeat(14)}\n${"a".repeat(32)}2 days${"z".repeat(32)}`;
    const first = (t: string, q: string) => t.indexOf(q);
    const last = (t: string, q: string) => t.lastIndexOf(q);
    const cases: [string, string, string, typeof first, string, typeof first | null][] = [
      [
        "deleted; the words stay elsewhere with no context",
        "Finance: 2 days.\n\nSupport takes (2 days)!",
        "2 days",
        first,
        "New intro.\n\nSupport takes (2 days)!",
        null,
      ],
      [
        "deleted; the other one shares some wording",
        "Finance deadline: 2 days.\n\nSupport deadline: 2 days!",
        "2 days",
        first,
        "Support deadline: 2 days!",
        null,
      ],
      ["moved, its short context partly edited", "A: OK!", "OK", first, "Intro.\n\nB: OK!\n\nEnd.", first],
      ["moved with its short context", "A: OK!", "OK", first, "Intro.\n\nA: OK!\n\nEnd.", first],
      [
        "moved from the page's start",
        "2 days for finance approvals.",
        "2 days",
        first,
        "Intro.\n\n2 days for finance approvals.",
        first,
      ],
      [
        "moved from the page's end",
        "Finance approvals take 2 days",
        "2 days",
        first,
        "Intro.\n\nFinance approvals take 2 days\n\nEnd.",
        first,
      ],
      ["a page that is only the quote", "OK", "OK", first, "Intro.\n\nOK", first],
      [
        "the quote itself edited, context intact",
        "Finance approvals take 2 days in every region.",
        "2 days",
        first,
        "Finance approvals take 3 days in every region.",
        null,
      ],
      [
        "only the text before it changed",
        "Finance: 2 days.\n\nSupport takes (2 days)!",
        "2 days",
        first,
        "Accounting: 2 days.\n\nSupport takes (2 days)!",
        first,
      ],
      [
        "blocks reordered, its context before it kept",
        "Finance: 2 days.\n\nSupport takes (2 days)!",
        "2 days",
        first,
        reordered,
        last,
      ],
      ["two identical contexts, the comment on the second", twins, "2 days", last, twins, last],
      [
        "501 identical contexts, the comment on the last, its position stale",
        many,
        "2 days",
        last,
        `x${many}`,
        last,
      ],
      [
        "the best candidate is short of the floor, a worse one has a whole side",
        ranked,
        "2 days",
        first,
        rankedNow,
        null,
      ],
    ];
    test.each(cases)("locating a passage: %s", (_case, before, quote, which, now, expected) => {
      const anchor = anchorAt(before, which(before, quote), quote.length);
      expect(locate(now, anchor)).toBe(expected ? expected(now, quote) : null);
    });
  }

  test("a comment keeps where its passage was: the client's position when the whole context is there, else the found one", async () => {
    const { workspaceId, ana } = await team();
    const block = "abcdefghijklmnopqrstuvwxyz123456" + "2 days" + "ABCDEFGHIJKLMNOPQRSTUVWXYZ123456";
    const body = `Finance\n${block}\n\nSupport\n${block}`;
    const page = await ana.api.wiki.createWikiPage(workspaceId, { title: "Twins", body });
    const second = body.lastIndexOf("2 days");
    const { position: _, ...context } = anchorAt(body, second, "2 days".length);
    const onSecond = await ana.api.wiki.createWikiPageComment(workspaceId, page.slug, {
      body: "the second one",
      anchor: { ...context, position: second },
    });
    const wrong = await ana.api.wiki.createWikiPageComment(workspaceId, page.slug, {
      body: "a position that isn't the quote",
      anchor: { ...context, position: 3 },
    });
    const { comments } = await ana.api.wiki.listWikiPageAnnotations(workspaceId, page.slug);
    const positions = Object.fromEntries(comments.map((c) => [c.id, [c.anchor?.position, c.anchorState]]));
    expect(positions[onSecond.id]).toEqual([second, "ok"]);
    expect(positions[wrong.id]).toEqual([body.indexOf("2 days"), "ok"]);
    const swapped = "Finance: 2 days.\n\nSupport: 2 days!";
    const other = await ana.api.wiki.createWikiPage(workspaceId, { title: "Swapped", body: swapped });
    const support = await ana.api.wiki.createWikiPageComment(workspaceId, other.slug, {
      body: "Support's deadline",
      anchor: { prefix: "Support: ", quote: "2 days", suffix: "!", position: swapped.indexOf("2 days") },
    });
    const stored = (await ana.api.wiki.listWikiPageAnnotations(workspaceId, other.slug)).comments.find(
      (c) => c.id === support.id,
    );
    expect(stored?.anchor?.position).toBe(swapped.lastIndexOf("2 days"));
  });

  test("attack: a short quote in a long page doesn't stall the read; special characters, MiBs and blocks", () => {
    const text = "e ".repeat(100_000);
    const hostile = { quote: "e", prefix: `x${" e".repeat(31)} `, suffix: ` ${"e ".repeat(31)}y` };
    const stats = { checked: 0 };
    expect(locate(text, hostile, stats)).not.toBeNull();
    expect(stats.checked).toBe(LOCATE_CANDIDATES);
    const body = `${"e ".repeat(50_000)}target e right${" e".repeat(50_000)}`;
    const at = body.indexOf("e right");
    expect(locate(body, anchorAt(body, at, 1))).toBe(at);
    const regex = "Costs (.*) [a-z]+ $1 \\d? ^end";
    const page = `Intro.\n\n${regex}\n\nOutro.`;
    expect(locate(page, anchorAt(page, page.indexOf(regex), regex.length))).toBe(page.indexOf(regex));
    expect(locate("Costs anything", { quote: "(.*)", prefix: "", suffix: "" })).toBeNull();
    const big = `${"lorem ipsum ".repeat(300_000)}needle here`;
    expect(big.length).toBeGreaterThan(3 * 1024 * 1024);
    expect(locate(big, anchorAt(big, big.indexOf("needle"), 6))).toBe(big.indexOf("needle"));
    const md = "# Title\n\n- one\n- two\n\nEnd.";
    const cross = "Title\n\n- one";
    expect(locate(md, anchorAt(md, md.indexOf(cross), cross.length))).toBe(md.indexOf(cross));
  });

  test("the ceiling of comments per page", async () => {
    const { workspaceId, ana } = await team();
    const page = await ana.api.wiki.createWikiPage(workspaceId, { title: "Long", body: "text" });
    const row = await rowOf(workspaceId, page.slug);
    const now = new Date();
    await db()
      .insert(schema.pageAnnotations)
      .values(
        Array.from({ length: MAX_COMMENTS - 1 }, (_, i) => ({
          id: `ann_cap${i}_${workspaceId}`,
          workspaceId,
          pageId: row.id,
          kind: "comment" as const,
          author: { type: "person" as const, id: ana.user.id },
          body: "x",
          status: "open" as const,
          createdAt: now,
          updatedAt: now,
        })),
      );
    await ana.api.wiki.createWikiPageComment(workspaceId, page.slug, { body: "the last one that fits" });
    const err = await apiError(
      ana.api.wiki.createWikiPageComment(workspaceId, page.slug, { body: "one more" }),
    );
    expect([err.status, err.code, err.params?.max]).toEqual([409, "wiki.comment.too_many", MAX_COMMENTS]);
    await db()
      .delete(schema.pageAnnotations)
      .where(eq(schema.pageAnnotations.id, `ann_cap0_${workspaceId}`));
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) =>
        ana.api.wiki.createWikiPageComment(workspaceId, page.slug, { body: `race ${i}` }),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(
      results.flatMap((r) =>
        r.status === "rejected"
          ? [r.reason instanceof ApiError ? [r.reason.status, r.reason.code] : String(r.reason)]
          : [],
      ),
    ).toEqual(Array.from({ length: 4 }, () => [409, "wiki.comment.too_many"]));
    const [total] = await db()
      .select({ n: count() })
      .from(schema.pageAnnotations)
      .where(eq(schema.pageAnnotations.pageId, row.id));
    expect(total?.n).toBe(MAX_COMMENTS);
  });

  test("comment, reply, resolve and reopen; an orphan when the passage goes; only the author or an admin deletes", async () => {
    const { workspaceId, ana, beto } = await team();
    const page = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Deadlines",
      body: "The deadline is Friday.\n\nAnother paragraph.",
    });
    const anchor = { quote: "deadline is Friday", prefix: "The ", suffix: ".\n\nAnother" };
    const root = await beto.api.wiki.createWikiPageComment(workspaceId, page.slug, {
      body: "Not Thursday?",
      anchor,
    });
    expect(root).toMatchObject({
      anchorState: "ok",
      status: "open",
      author: { type: "person", id: beto.user.id },
    });
    const reply = await ana.api.wiki.createWikiPageComment(workspaceId, page.slug, {
      body: "Friday.",
      parentId: root.id,
    });
    const deep = await beto.api.wiki.createWikiPageComment(workspaceId, page.slug, {
      body: "Ok.",
      parentId: reply.id,
      anchor,
    });
    expect([reply.parentId, deep.parentId, deep.anchor]).toEqual([root.id, root.id, null]);
    expect((await ana.api.wiki.setWikiAnnotationResolution(workspaceId, root.id)).status).toBe("resolved");
    expect((await apiError(ana.api.wiki.setWikiAnnotationResolution(workspaceId, reply.id))).status).toBe(
      404,
    );
    await beto.api.wiki.createWikiPageComment(workspaceId, page.slug, {
      body: "Changed.",
      parentId: root.id,
    });
    let notes = await ana.api.wiki.listWikiPageAnnotations(workspaceId, page.slug);
    expect(notes.comments.find((c) => c.id === root.id)?.status).toBe("open");
    expect((await ana.api.wiki.setWikiAnnotationResolution(workspaceId, root.id)).status).toBe("resolved");
    expect((await beto.api.wiki.deleteWikiAnnotationResolution(workspaceId, root.id)).status).toBe("open");
    const current = await ana.api.wiki.getWikiPage(workspaceId, page.slug);
    await ana.api.wiki.replaceWikiPage(workspaceId, page.slug, {
      body: "The deadline is Thursday.\n\nAnother paragraph.",
      parentVersion: current.version,
    });
    notes = await ana.api.wiki.listWikiPageAnnotations(workspaceId, page.slug);
    expect(notes.comments.find((c) => c.id === root.id)?.anchorState).toBe("orphan");
    expect((await apiError(beto.api.wiki.deleteWikiAnnotation(workspaceId, reply.id))).status).toBe(403);
    await ana.api.wiki.deleteWikiAnnotation(workspaceId, root.id);
    expect((await ana.api.wiki.listWikiPageAnnotations(workspaceId, page.slug)).comments).toEqual([]);
    const long = await apiError(
      ana.api.wiki.createWikiPageComment(workspaceId, page.slug, {
        body: "x",
        anchor: { quote: "q".repeat(2001), prefix: "", suffix: "" },
      }),
    );
    expect(long.status).toBe(400);
  });

  test("asking an agent to act on a comment validates access fail-closed and dispatches in the commenter's DM after commit", async () => {
    const { workspaceId, ana, beto, lia } = await team();
    const other = await team();
    const page = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Onboarding",
      body: "Day one: badge.",
    });
    const row = await rowOf(workspaceId, page.slug);

    const foreignErr = await apiError(
      ana.api.wiki.createWikiPageComment(workspaceId, page.slug, {
        body: "Review this.",
        agentId: other.lia,
      }),
    );
    expect(foreignErr.status).toBe(404);

    const archived = newId("agt");
    await db()
      .insert(schema.agents)
      .values({
        id: archived,
        workspaceId,
        name: "Old",
        handle: `old${++n}`,
        model: "claude-haiku-5-5",
        ownerUserId: ana.user.id,
        appearance: { color: "gray", eyes: "round", adornment: "none" },
        archivedAt: new Date(),
      });
    const archivedErr = await apiError(
      ana.api.wiki.createWikiPageComment(workspaceId, page.slug, {
        body: "Review this.",
        agentId: archived,
      }),
    );
    expect(archivedErr.status).toBe(404);

    const secret = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Payroll secret",
      body: "Top secret salary band.",
    });
    const { slug: secretSlug } = await ana.api.wiki.setWikiPageAccess(
      workspaceId,
      secret.slug,
      restrictPrivate,
    );
    const privateErr = await apiError(
      ana.api.wiki.createWikiPageComment(workspaceId, secretSlug, {
        body: "Check salary band.",
        anchor: { quote: "salary band", prefix: "Top secret ", suffix: "." },
        agentId: lia,
      }),
    );
    expect([privateErr.status, privateErr.code]).toEqual([403, "wiki.comment.agent_no_access"]);
    const secretRow = await rowOf(workspaceId, secretSlug);
    expect(
      await db().select().from(schema.pageAnnotations).where(eq(schema.pageAnnotations.pageId, secretRow.id)),
    ).toEqual([]);
    const dmsBefore = await db()
      .select()
      .from(schema.channels)
      .where(and(eq(schema.channels.workspaceId, workspaceId), eq(schema.channels.kind, "dm")));
    expect(dmsBefore).toEqual([]);

    const hiddenChannel = await seedChannel(server, workspaceId, {
      name: `ops-priv-${++n}`,
      visibility: "private",
      members: [ana],
    });
    const chPage = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Incident runbook",
      body: "Private runbook steps.",
    });
    const { slug: chSlug } = await ana.api.wiki.setWikiPageAccess(workspaceId, chPage.slug, {
      kind: "channel",
      channelId: hiddenChannel,
    });
    const chErr = await apiError(
      ana.api.wiki.createWikiPageComment(workspaceId, chSlug, {
        body: "Summarize.",
        agentId: lia,
      }),
    );
    expect([chErr.status, chErr.code]).toEqual([403, "wiki.comment.agent_no_access"]);

    await db().update(schema.agents).set({ visibilityMode: "owner" }).where(eq(schema.agents.id, lia));
    const audienceErr = await apiError(
      beto.api.wiki.createWikiPageComment(workspaceId, page.slug, {
        body: "Please update.",
        agentId: lia,
      }),
    );
    expect(audienceErr.status).toBe(403);
    await db().update(schema.agents).set({ visibilityMode: "everyone" }).where(eq(schema.agents.id, lia));

    expect(
      await db().select().from(schema.pageAnnotations).where(eq(schema.pageAnnotations.pageId, row.id)),
    ).toEqual([]);
    expect(
      (await ana.api.wiki.listWikiChanges(workspaceId))
        .filter((c) => c.slug === page.slug)
        .map((c) => c.action),
    ).toEqual(["create"]);

    const routed: { workspaceId: string; channelId: string; body: string }[] = [];
    const origRoute = server.deps.runtime.onPersonMessage.bind(server.deps.runtime);
    server.deps.runtime.onPersonMessage = async (input) => {
      routed.push({
        workspaceId: input.workspaceId,
        channelId: input.channel.id,
        body: input.message.body,
      });
    };
    try {
      const created = await ana.api.wiki.createWikiPageComment(workspaceId, page.slug, {
        body: "Add the laptop.",
        anchor: { quote: "badge", prefix: "one: ", suffix: "." },
        agentId: lia,
      });
      expect(created.agentId).toBe(lia);
      const [stored] = await db()
        .select()
        .from(schema.pageAnnotations)
        .where(eq(schema.pageAnnotations.id, created.id));
      expect(stored?.agentId).toBe(lia);
      expect(stored?.messageId).toBeTruthy();
      expect(routed.length).toBe(1);
      const dm = routed[0];
      expect(dm?.workspaceId).toBe(workspaceId);
      expect(dm?.body).toContain("Onboarding");
      expect(dm?.body).toContain(`/workspace/${workspaceId}/wiki/${page.slug}`);
      expect(dm?.body).toContain(row.id);
      expect(dm?.body).toContain("> badge");
      expect(dm?.body).toContain("Add the laptop.");
      expect(dm?.body).toContain("propose_wiki_edit");
      const [dmMsg] = await db()
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, stored?.messageId ?? ""));
      expect(dmMsg?.channelId).toBe(dm?.channelId);
      expect(dmMsg?.clientId).toBe(`wiki-comment:${created.id}`);
      expect(dmMsg?.effectsPending).toBe(false);

      const shared = await ana.api.wiki.createWikiPage(workspaceId, {
        title: "Shared secret",
        body: "For Ana and Lia.",
      });
      const { slug: sharedSlug } = await ana.api.wiki.setWikiPageAccess(workspaceId, shared.slug, {
        kind: "private",
        userIds: [],
        agentIds: [lia],
      });
      const okPrivate = await ana.api.wiki.createWikiPageComment(workspaceId, sharedSlug, {
        body: "Polish this.",
        agentId: lia,
      });
      expect(okPrivate.agentId).toBe(lia);
      expect(routed.length).toBe(2);

      const revoking = await ana.api.wiki.createWikiPage(workspaceId, {
        title: "Revoke mid-flight",
        body: "Sensitive detail.",
      });
      const { slug: revSlug } = await ana.api.wiki.setWikiPageAccess(workspaceId, revoking.slug, {
        kind: "private",
        userIds: [],
        agentIds: [lia],
      });
      const revRow = await rowOf(workspaceId, revSlug);
      const origDb = server.deps.db;
      let revokeAfterTx = true;
      server.deps.db = new Proxy(origDb, {
        get(target, prop, receiver) {
          if (prop === "transaction") {
            return async (...args: Parameters<typeof origDb.transaction>) => {
              const out = await target.transaction(...args);
              if (revokeAfterTx) {
                revokeAfterTx = false;
                await origDb
                  .update(schema.knowledgePages)
                  .set({ access: { kind: "private", principals: [userKey(ana.user.id)] } })
                  .where(eq(schema.knowledgePages.id, revRow.id));
              }
              return out;
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      let revCommentId = "";
      try {
        const revComment = await ana.api.wiki.createWikiPageComment(workspaceId, revSlug, {
          body: "Should not leak after revoke.",
          agentId: lia,
        });
        revCommentId = revComment.id;
      } finally {
        server.deps.db = origDb;
      }
      expect(routed.length).toBe(2);
      const [revStored] = await db()
        .select()
        .from(schema.pageAnnotations)
        .where(eq(schema.pageAnnotations.id, revCommentId));
      expect(revStored?.agentId).toBe(lia);
      expect(revStored?.messageId).toBeNull();

      let removeMemberAfterTx = true;
      server.deps.db = new Proxy(origDb, {
        get(target, prop, receiver) {
          if (prop === "transaction") {
            return async (...args: Parameters<typeof origDb.transaction>) => {
              const out = await target.transaction(...args);
              if (removeMemberAfterTx) {
                removeMemberAfterTx = false;
                await origDb
                  .delete(schema.members)
                  .where(
                    and(eq(schema.members.workspaceId, workspaceId), eq(schema.members.userId, beto.user.id)),
                  );
              }
              return out;
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      let removedMemberCommentId = "";
      try {
        const removedComment = await beto.api.wiki.createWikiPageComment(workspaceId, page.slug, {
          body: "Should not dispatch after leaving workspace.",
          agentId: lia,
        });
        removedMemberCommentId = removedComment.id;
      } finally {
        server.deps.db = origDb;
      }
      expect(routed.length).toBe(2);
      const [removedStored] = await db()
        .select()
        .from(schema.pageAnnotations)
        .where(eq(schema.pageAnnotations.id, removedMemberCommentId));
      expect(removedStored?.agentId).toBe(lia);
      expect(removedStored?.messageId).toBeNull();

      server.deps.runtime.onPersonMessage = async () => {
        throw new Error("runtime temporarily down");
      };
      const survived = await ana.api.wiki.createWikiPageComment(workspaceId, page.slug, {
        body: "Even if runtime fails.",
        agentId: lia,
      });
      expect(survived.agentId).toBe(lia);
      const [survivedRow] = await db()
        .select()
        .from(schema.pageAnnotations)
        .where(eq(schema.pageAnnotations.id, survived.id));
      expect(survivedRow?.messageId).toBeTruthy();
      const [unsettled] = await db()
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, survivedRow?.messageId ?? ""));
      expect(unsettled?.effectsPending).toBe(true);
    } finally {
      server.deps.runtime.onPersonMessage = origRoute;
    }
  });

  test("attack: a restricted page's annotations are 404 to whoever doesn't read it, and so is another workspace's id", async () => {
    const { workspaceId, ana, beto, lia } = await team();
    const other = await team();
    const page = await ana.api.wiki.createWikiPage(workspaceId, { title: "Private notes", body: "x" });
    const root = await ana.api.wiki.createWikiPageComment(workspaceId, page.slug, { body: "mine" });
    const { slug } = await ana.api.wiki.setWikiPageAccess(workspaceId, page.slug, restrictPrivate);
    expect((await ana.api.wiki.getWikiPage(workspaceId, slug)).slug).toBe(slug);
    for (const call of [
      () => beto.api.wiki.setWikiAnnotationResolution(workspaceId, root.id),
      () => beto.api.wiki.deleteWikiAnnotationResolution(workspaceId, root.id),
      () => beto.api.wiki.deleteWikiAnnotation(workspaceId, root.id),
      () => beto.api.wiki.createWikiPageComment(workspaceId, slug, { body: "x", parentId: root.id }),
      () => other.ana.api.wiki.setWikiAnnotationResolution(other.workspaceId, root.id),
      () => other.ana.api.wiki.deleteWikiAnnotation(other.workspaceId, root.id),
    ])
      expect((await apiError(call())).status).toBe(404);
    const { row: proposal } = await propose(workspaceId, slug, lia, ana, [["x", "y"]]);
    const decide = (api: typeof ana.api, ws: string) =>
      api.wiki.decideWikiAnnotation(ws, proposal.id, [{ hunkId: "h1", accept: true }]);
    expect((await apiError(decide(other.ana.api, other.workspaceId))).status).toBe(404);
    expect((await decide(ana.api, workspaceId)).page.body).toBe("y");
    const otherPage = await beto.api.wiki.createWikiPage(workspaceId, { title: "Other", body: "y" });
    const elsewhere = await beto.api.wiki.createWikiPageComment(workspaceId, otherPage.slug, {
      body: "first",
    });
    expect(
      (
        await apiError(
          ana.api.wiki.createWikiPageComment(workspaceId, slug, {
            body: "x",
            parentId: elsewhere.id,
          }),
        )
      ).status,
    ).toBe(404);
  });
});

async function propose(
  workspaceId: string,
  slug: string,
  lia: string,
  who: Person,
  edits: [string, string][],
  note = "",
) {
  const page = await rowOf(workspaceId, slug);
  return createProposal(server.deps, {
    page,
    author: { type: "agent", id: lia, actingFor: who.user.id },
    parentVersion: page.version,
    edits: edits.map(([oldStr, newStr]) => ({ oldStr, newStr })),
    note,
  });
}

describe("proposals", () => {
  test("Lia proposes, Ana accepts one change and rejects another; the third goes stale", async () => {
    const { workspaceId, ana, beto, lia } = await team();
    const body = "# Rules\n\nVacation: 20 days.\n\nHome office: 2 days.\n\nRefund: 30 days.\n";
    const page = await ana.api.wiki.createWikiPage(workspaceId, { title: "Rules", body });
    await ana.api.wiki.updateWikiPageMeta(workspaceId, page.slug, {
      parentVersion: 1,
      agentEdits: "propose",
    });
    const tree = await ana.api.wiki.listWikiPages(workspaceId);
    expect(tree.find((p) => p.slug === page.slug)?.agentEdits).toBe("propose");
    expect(propose(workspaceId, page.slug, lia, beto, [["Leave: 5 days", "x"]])).rejects.toMatchObject({
      status: 400,
      code: "wiki.proposal.invalid",
    });
    const many = Array.from({ length: MAX_HUNKS + 1 }, (): [string, string] => ["Vacation", "Holiday"]);
    expect(propose(workspaceId, page.slug, lia, beto, many)).rejects.toMatchObject({
      code: "wiki.proposal.invalid",
    });
    await propose(
      workspaceId,
      page.slug,
      lia,
      beto,
      [
        ["Vacation: 20 days.", "Vacation: 30 days."],
        ["Home office: 2 days.", "Home office: 3 days."],
        ["Refund: 30 days.", "Refund: 15 days."],
      ],
      "New policy",
    );
    expect((await ana.api.wiki.getWikiPage(workspaceId, page.slug)).body).toBe(body);
    const [proposal] = (await ana.api.wiki.listWikiPageAnnotations(workspaceId, page.slug)).proposals;
    expect(proposal).toMatchObject({
      note: "New policy",
      status: "pending",
      parentVersion: 1,
      author: { type: "agent", id: lia, actingFor: beto.user.id },
    });
    expect(proposal?.hunks.map((h) => [h.id, h.status])).toEqual([
      ["h1", "pending"],
      ["h2", "pending"],
      ["h3", "pending"],
    ]);
    const id = String(proposal?.id);
    const twice = await apiError(
      ana.api.wiki.decideWikiAnnotation(workspaceId, id, [
        { hunkId: "h1", accept: true },
        { hunkId: "h1", accept: true },
      ]),
    );
    expect(twice.status).toBe(400);
    const first = await ana.api.wiki.decideWikiAnnotation(workspaceId, id, [
      { hunkId: "h1", accept: true },
      { hunkId: "h2", accept: false },
    ]);
    expect(first.page.body).toContain("Vacation: 30 days.");
    expect(first.page.body).toContain("Home office: 2 days.");
    expect(first.page.version).toBe(2);
    expect(first.proposal.status).toBe("pending");
    const history = await ana.api.wiki.getWikiPage(workspaceId, page.slug);
    expect(history.history[0]?.author).toMatchObject({ type: "agent", id: lia, actingFor: ana.user.id });
    expect(
      (await apiError(ana.api.wiki.decideWikiAnnotation(workspaceId, id, [{ hunkId: "h1", accept: true }])))
        .status,
    ).toBe(409);
    await ana.api.wiki.replaceWikiPage(workspaceId, page.slug, {
      body: first.page.body.replace("Refund: 30 days.", "Refund: 45 days."),
      parentVersion: 2,
    });
    const last = await ana.api.wiki.decideWikiAnnotation(workspaceId, id, [{ hunkId: "h3", accept: true }]);
    expect(last.proposal.status).toBe("done");
    expect(last.proposal.hunks.map((h) => h.status)).toEqual(["accepted", "rejected", "stale"]);
    expect(last.page.version).toBe(3);
    expect(last.page.body).toContain("Refund: 45 days.");
    const { row } = await propose(workspaceId, page.slug, lia, beto, [
      ["Refund: 45 days.", "Refund: 60 days."],
    ]);
    const rejected = await ana.api.wiki.decideWikiAnnotation(workspaceId, row.id, [
      { hunkId: "h1", accept: false },
    ]);
    expect([rejected.page.version, rejected.proposal.status]).toEqual([3, "done"]);
  });

  test("attack: two clicks at once apply the change once; on a locked page only an admin decides", async () => {
    const { workspaceId, ana, beto, lia } = await team();
    const page = await ana.api.wiki.createWikiPage(workspaceId, { title: "Counter", body: "Value: 1.\n" });
    const { row } = await propose(workspaceId, page.slug, lia, beto, [["Value: 1.", "Value: 1. Value: 1."]]);
    await ana.api.wiki.lockWikiPage(workspaceId, page.slug, true);
    expect(
      (
        await apiError(
          beto.api.wiki.decideWikiAnnotation(workspaceId, row.id, [{ hunkId: "h1", accept: true }]),
        )
      ).status,
    ).toBe(403);
    const results = await Promise.allSettled([
      ana.api.wiki.decideWikiAnnotation(workspaceId, row.id, [{ hunkId: "h1", accept: true }]),
      ana.api.wiki.decideWikiAnnotation(workspaceId, row.id, [{ hunkId: "h1", accept: true }]),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const refused = results.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
    expect(refused.map((e) => (e instanceof ApiError ? [e.status, e.code] : String(e)))).toEqual([
      [409, "wiki.proposal.decided"],
    ]);
    const final = await ana.api.wiki.getWikiPage(workspaceId, page.slug);
    expect(final.body).toBe("Value: 1. Value: 1.\n");
    expect(final.version).toBe(2);
    const locked = await apiError(
      beto.api.wiki.updateWikiPageMeta(workspaceId, page.slug, { parentVersion: 2, agentEdits: "propose" }),
    );
    expect([locked.status, locked.code]).toEqual([403, "wiki.page_locked"]);
    const set = await ana.api.wiki.updateWikiPageMeta(workspaceId, page.slug, {
      parentVersion: 2,
      agentEdits: "propose",
    });
    expect([set.agentEdits, set.version]).toEqual(["propose", 2]);
  });

  test(
    "a person typing in the live editor and a proposal accepted at the same time: both stay",
    async () => {
      const { workspaceId, ana, beto, lia } = await team();
      const body = "# Plan\n\nOne.\n\nTwo.\n\nThree.\n";
      const page = await ana.api.wiki.createWikiPage(workspaceId, { title: "Live plan", body });
      const typing = connect(server, beto.browser, workspaceId, `wiki/${workspaceId}/${page.slug}`);
      try {
        await typing.synced;
        await typing.edit((md) => md.replace("One.", "One, typed live."));
        await until(async () => {
          const [d] = await db()
            .select({ dirty: schema.wikiPageDocs.dirty })
            .from(schema.wikiPageDocs)
            .innerJoin(schema.knowledgePages, eq(schema.knowledgePages.id, schema.wikiPageDocs.pageId))
            .where(eq(schema.knowledgePages.slug, page.slug));
          return d?.dirty === true;
        });
        const { row } = await propose(workspaceId, page.slug, lia, beto, [["Three.", "Three, proposed."]]);
        const decided = await ana.api.wiki.decideWikiAnnotation(workspaceId, row.id, [
          { hunkId: "h1", accept: true },
        ]);
        expect(decided.page.body).toContain("Three, proposed.");
        await until(async () => (await typing.md()).includes("Three, proposed."));
        const live = await typing.md();
        expect([live.includes("One, typed live."), live.includes("Three, proposed.")]).toEqual([true, true]);
      } finally {
        typing.close();
      }
    },
    SERVER_TEST_MS,
  );
});

describe("index.md and the change log", () => {
  test("the log has create, update, rename, move, trash, restore, comment and proposal, newest first", async () => {
    const { workspaceId, ana, beto, lia } = await team();
    const base = skew;
    const tick = () => {
      skew += 1000;
    };
    try {
      const page = await ana.api.wiki.createWikiPage(workspaceId, { title: "Guide", body: "First line." });
      tick();
      await ana.api.wiki.replaceWikiPage(workspaceId, page.slug, { body: "Second.", parentVersion: 1 });
      tick();
      const renamed = await ana.api.wiki.renameWikiPage(workspaceId, page.slug, "New guide");
      tick();
      await ana.api.wiki.moveWikiPage(workspaceId, renamed.slug, "Docs");
      tick();
      await ana.api.wiki.deleteWikiPage(workspaceId, renamed.slug);
      tick();
      expect((await ana.api.wiki.listWikiChanges(workspaceId))[0]).toMatchObject({
        action: "trash",
        slug: null,
      });
      await ana.api.wiki.restoreWikiTrash(workspaceId, renamed.slug);
      tick();
      await beto.api.wiki.createWikiPageComment(workspaceId, renamed.slug, { body: "ok" });
      tick();
      await propose(workspaceId, renamed.slug, lia, beto, [["Second.", "Third."]]);
      const log = await ana.api.wiki.listWikiChanges(workspaceId);
      expect(log.map((e) => e.action)).toEqual([
        "proposal",
        "comment",
        "restore",
        "trash",
        "move",
        "rename",
        "update",
        "create",
      ]);
      expect(log.find((e) => e.action === "rename")?.detail).toBe("Guide");
      expect(log.find((e) => e.action === "move")?.detail).toBe("Docs");
      expect(log.find((e) => e.action === "update")?.detail).toBe("2");
      expect(log[0]).toMatchObject({
        detail: "1 changes",
        author: { type: "agent", id: lia, actingFor: beto.user.id },
      });
      const older = await ana.api.wiki.listWikiChanges(workspaceId, { before: log[3]?.at, limit: 2 });
      expect(older.map((e) => e.action)).toEqual(["move", "rename"]);
      await ana.api.wiki.setWikiPageAccess(workspaceId, renamed.slug, restrictPrivate);
      expect(await beto.api.wiki.listWikiChanges(workspaceId)).toEqual([]);
      expect((await apiError(ana.api.wiki.listWikiChanges(workspaceId, { limit: 300 }))).status).toBe(400);
    } finally {
      skew = base;
    }
  });

  test("index.md: by folder, with a summary line", async () => {
    const { workspaceId, ana } = await team();
    await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Database",
      folder: "Architecture",
      body: "# Database\n\nPostgres with **Drizzle** and [[Queues|queues]].\n",
    });
    await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Welcome",
      body: "---\nowner: Ana\n---\nRead this first.",
    });
    const index = await ana.api.wiki.getWikiIndex(workspaceId);
    expect(index.markdown).toBe(
      "# Index\n\n## /\n\n- [[Welcome]] — Read this first.\n## Architecture\n\n- [[Database]] — Postgres with Drizzle and queues.\n",
    );
    expect(index.pages).toBe(2);
    expect(summaryLine("a".repeat(300))).toHaveLength(140);
    const twin = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Database",
      folder: "Old",
      body: "x",
    });
    const lines = (await ana.api.wiki.getWikiIndex(workspaceId)).markdown
      .split("\n")
      .filter((l) => l.includes("Database"));
    expect(lines).toEqual([
      "- [[database|Database]] — Postgres with Drizzle and queues.",
      `- [[${twin.slug}|Database]] — x`,
    ]);
  });

  test("a meta change refused for a stale version leaves the agents' mode as it was", async () => {
    const { workspaceId, ana } = await team();
    const page = await ana.api.wiki.createWikiPage(workspaceId, { title: "Mode", body: "x" });
    await ana.api.wiki.replaceWikiPage(workspaceId, page.slug, { body: "y", parentVersion: 1 });
    const err = await apiError(
      ana.api.wiki.updateWikiPageMeta(workspaceId, page.slug, {
        parentVersion: 1,
        tags: ["t"],
        agentEdits: "propose",
      }),
    );
    expect(err.status).toBe(409);
    expect((await rowOf(workspaceId, page.slug)).agentEdits).toBe(page.agentEdits);
  });
});

function countingFake(): { provider: ModelProvider; calls: () => number } {
  const inner = fakeProvider();
  let calls = 0;
  return {
    provider: {
      ...inner,
      stream(req) {
        calls++;
        return inner.stream(req);
      },
    },
    calls: () => calls,
  };
}

describe("the wiki check", () => {
  test("orphans, broken links and a contradiction checked by the model, once per version of the pair", async () => {
    const { workspaceId, ana, beto } = await team();
    const specs: [string, string][] = [
      ["Start", "See [[Deadline A]], [[Nothing]] and [[Old]]."],
      ["Deadline A", "The deadline is Friday. [[Deadline B]]"],
      ["Deadline B", "The deadline is Thursday. [[reply:Deadline A says Friday; Deadline B says Thursday]]"],
      ["Loose", "nobody links here"],
      ["Old", "goes to the trash"],
    ];
    for (const [title, body] of specs) await ana.api.wiki.createWikiPage(workspaceId, { title, body });
    await ana.api.wiki.pinWikiPage(workspaceId, "start", true);
    await ana.api.wiki.deleteWikiPage(workspaceId, "old");
    expect((await ana.api.wiki.getWikiChecks(workspaceId)).ranAt).toBeNull();
    const fake = countingFake();
    const run = () =>
      checkWorkspace(server.deps, workspaceId, { gapMs: 0, model: async () => fake.provider });
    expect(await run()).toBe("ran");
    const report = await ana.api.wiki.getWikiChecks(workspaceId);
    expect(report.testModel).toBe(true);
    const of = (kind: string) => report.findings.filter((f) => f.kind === kind);
    expect(of("orphan").map((f) => f.kind === "orphan" && f.page.title)).toEqual(["Loose"]);
    expect(
      of("broken_link")
        .map((f) => f.kind === "broken_link" && `${f.page.title}→${f.target}:${f.state}`)
        .sort(),
    ).toEqual([
      "Deadline B→reply:Deadline A says Friday; Deadline B says Thursday:missing",
      "Start→Nothing:missing",
      "Start→Old:trashed",
    ]);
    expect(of("contradiction")).toEqual([
      {
        kind: "contradiction",
        pages: [
          expect.objectContaining({ title: expect.any(String) }),
          expect.objectContaining({ title: expect.any(String) }),
        ],
        summary: "Deadline A says Friday; Deadline B says Thursday",
      },
    ]);
    expect(fake.calls()).toBe(1);
    const once = () =>
      checkWorkspace(server.deps, workspaceId, { gapMs: CHECK_NOW_GAP_MS, model: async () => fake.provider });
    expect(await once()).toBe("busy");
    const b = await rowOf(workspaceId, "deadline-b");
    await db()
      .update(schema.knowledgePages)
      .set({ body: "The deadline is Thursday. [[reply:OTHER]]" })
      .where(eq(schema.knowledgePages.id, b.id));
    await run();
    expect(fake.calls()).toBe(1);
    const summary = async () =>
      (await ana.api.wiki.getWikiChecks(workspaceId)).findings.flatMap((f) =>
        f.kind === "contradiction" ? [f.summary] : [],
      );
    expect(await summary()).toEqual(["Deadline A says Friday; Deadline B says Thursday"]);
    await ana.api.wiki.replaceWikiPage(workspaceId, "deadline-b", {
      body: "The deadline is Friday. [[reply:NONE]]",
      parentVersion: 1,
    });
    await run();
    expect(fake.calls()).toBe(2);
    expect(await summary()).toEqual([]);
    await ana.api.wiki.setWikiPageAccess(workspaceId, "loose", restrictPrivate);
    const orphan = (r: Awaited<ReturnType<typeof ana.api.wiki.getWikiChecks>>) =>
      r.findings.some((f) => f.kind === "orphan" && f.page.title === "Loose");
    expect([
      orphan(await ana.api.wiki.getWikiChecks(workspaceId)),
      orphan(await beto.api.wiki.getWikiChecks(workspaceId)),
    ]).toEqual([true, false]);
  });

  test('"Run now" checks with the workspace\'s model through the runtime, at most once a minute', async () => {
    const { workspaceId, ana } = await team();
    await ana.api.wiki.createWikiPage(workspaceId, { title: "Home", body: "See [[Linked]]." });
    await ana.api.wiki.createWikiPage(workspaceId, { title: "Linked", body: "linked from home" });
    await ana.api.wiki.createWikiPage(workspaceId, { title: "Alone", body: "nobody links here" });
    await ana.api.wiki.pinWikiPage(workspaceId, "home", true);
    const report = await ana.api.wiki.createWikiCheck(workspaceId);
    expect(report.ranAt).not.toBeNull();
    expect(report.testModel).toBe(true);
    expect(report.findings.some((f) => f.kind === "orphan" && f.page.title === "Alone")).toBe(true);
    const again = await apiError(ana.api.wiki.createWikiCheck(workspaceId));
    expect([again.status, again.code]).toEqual([429, "wiki.checks.too_soon"]);
  });

  test("two runs at once on the same workspace: one claims it, the model is asked once", async () => {
    const { workspaceId, ana } = await team();
    await ana.api.wiki.createWikiPage(workspaceId, { title: "One", body: "[[Two]] [[reply:NONE]]" });
    await ana.api.wiki.createWikiPage(workspaceId, { title: "Two", body: "y" });
    const fake = countingFake();
    const runs = await Promise.all(
      Array.from({ length: 4 }, () =>
        checkWorkspace(server.deps, workspaceId, {
          gapMs: CHECK_NOW_GAP_MS,
          model: async () => fake.provider,
        }),
      ),
    );
    expect(runs.filter((r) => r !== "busy")).toHaveLength(1);
    expect(fake.calls()).toBe(1);
    skew += 25 * 3600_000;
    try {
      expect(
        await checkWorkspace(server.deps, workspaceId, {
          gapMs: CHECK_NOW_GAP_MS,
          model: async () => fake.provider,
        }),
      ).toBe("ran");
    } finally {
      skew = 0;
    }
  });

  test(
    "stopping the server waits for a running check: its write lands before the database closes",
    async () => {
      const own = await startTestServer();
      let stopping: Promise<void> | undefined;
      try {
        const ana = withApi(await signedIn(own, "Ana", email("ana")));
        const { workspaceId } = await seedWorkspace(own, ana, "Stop");
        await ana.api.wiki.createWikiPage(workspaceId, {
          title: "One",
          body: "[[Two]] [[reply:Two says no]]",
        });
        await ana.api.wiki.createWikiPage(workspaceId, { title: "Two", body: "y" });
        const inner = fakeProvider();
        let entered!: () => void;
        const asked = new Promise<void>((r) => {
          entered = r;
        });
        let open!: () => void;
        const gate = new Promise<void>((r) => {
          open = r;
        });
        const held: ModelProvider = {
          ...inner,
          async *stream(req) {
            entered();
            await gate;
            yield* inner.stream(req);
          },
        };
        const checking = checkWorkspace(own.deps, workspaceId, { gapMs: 0, model: async () => held });
        const first = await Promise.race([
          asked.then(() => "asked"),
          checking.then(
            (r) => `ended: ${r}`,
            (e) => `failed: ${e}`,
          ),
        ]);
        if (first !== "asked") throw new Error(`the check didn't reach the model (${first})`);
        let stopped = false;
        stopping = own.stop().then(() => {
          stopped = true;
        });
        try {
          const [stillOpen] = await own.deps.db.select({ n: count() }).from(schema.knowledgePages);
          expect([stillOpen?.n, stopped]).toEqual([2, false]);
        } finally {
          open();
        }
        expect(await checking).toBe("ran");
        await stopping;
        expect(stopped).toBe(true);
      } finally {
        await (stopping ?? own.stop()).catch(() => {});
      }
    },
    SERVER_TEST_MS,
  );

  test("parseCheck: NONE is no contradiction; at most 3 lines", () => {
    expect(parseCheck("NONE")).toBeNull();
    expect(parseCheck("  none.")).toBeNull();
    expect(parseCheck("a\nb\nc\nd")).toBe("a\nb\nc");
  });
});

describe("the local graph", () => {
  test("neighbors up to the depth asked; a restricted page stays out", async () => {
    const { workspaceId, ana, beto } = await team();
    await ana.api.wiki.createWikiPage(workspaceId, { title: "A", body: "[[B]]" });
    await ana.api.wiki.createWikiPage(workspaceId, { title: "B", body: "[[C]]" });
    await ana.api.wiki.createWikiPage(workspaceId, { title: "C", body: "[[D]]" });
    await ana.api.wiki.createWikiPage(workspaceId, { title: "D", body: "end" });
    await ana.api.wiki.createWikiPage(workspaceId, { title: "E", body: "alone" });
    const near = await ana.api.wiki.getWikiGraph(workspaceId, { pageId: "b", depth: 1 });
    expect(near.center).toBe("b");
    expect(near.nodes.map((x) => x.slug).sort()).toEqual(["a", "b", "c"]);
    expect(
      (await ana.api.wiki.getWikiGraph(workspaceId, { pageId: "b", depth: 2 })).nodes
        .map((x) => x.slug)
        .sort(),
    ).toEqual(["a", "b", "c", "d"]);
    expect((await ana.api.wiki.getWikiGraph(workspaceId)).center).toBeNull();
    await ana.api.wiki.setWikiPageAccess(workspaceId, "c", restrictPrivate);
    const hidden = await beto.api.wiki.getWikiGraph(workspaceId, { pageId: "b", depth: 3 });
    expect(hidden.nodes.map((x) => x.slug).sort()).toEqual(["a", "b"]);
    expect(hidden.edges).toEqual([{ from: "a", to: "b" }]);
    expect((await apiError(ana.api.wiki.getWikiGraph(workspaceId, { pageId: "b", depth: 4 }))).status).toBe(
      400,
    );
  });
});
