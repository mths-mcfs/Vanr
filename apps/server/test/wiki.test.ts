// Wiki (T6): links and rename (P0-05), panel (P0-06), properties (P0-07), diff, authorship, restore and
// trash (P0-09), the zip vault (P0-10) and the search through seam 5.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { WikiPropDef } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import type { Viewer } from "@vanr/engine/search";
import { resolveTarget } from "@vanr/engine/wiki/links";
import { VAULT_ATTACHMENTS, VAULT_NOTES } from "@vanr/engine/wiki/vault-fixture";
import { and, eq, sql } from "drizzle-orm";
import { strToU8, unzipSync, zipSync } from "fflate";
import * as Y from "yjs";
import { channelInWorkspace } from "../src/channels";
import { createFile, purgeTrash } from "../src/drive";
import { HttpError } from "../src/http";
import { postMessage } from "../src/messages";
import { reindex } from "../src/search-index";
import type { RunningServer } from "../src/server";
import {
  EXCERPT_PREFIX_LEN,
  excerptFromPrefix,
  excerptOf,
  listPageNodes,
  listPageSummaries,
  MAX_BODY,
  memberLock,
  movePage,
  pageBySlug,
  pageLock,
  purgeWikiTrash,
  requireDeleter,
  savePage,
  wikiRead,
} from "../src/wiki";
import { MAX_LINKS } from "../src/wiki-links";
import { wikiMarkdown } from "../src/wiki-md";
import { attachmentsOf, exportVault, VAULT_LIMITS } from "../src/wiki-vault";
import { Browser, holdNextIndexWrite, SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "./postgres";
import { memberOf, type Person, seedWorkspace } from "./seed";
import { apiError, wikiApi } from "./wiki-api";
import { until } from "./wiki-live";

/** The real search index (T8, Postgres), with the permission in the WHERE. */
const search = { search: (viewer: Viewer, q: string) => server.deps.search.search(viewer, q) };
let skew = 0;
const DAY = 86_400_000;
let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer({ now: () => new Date(Date.now() + skew) });
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@wiki.test`;
const withApi = (p: Person) => ({ ...p, api: { wiki: wikiApi(p.browser) } });

async function team() {
  const ana = withApi(await signedIn(server, "Ana", email("ana")));
  const { workspaceId } = await seedWorkspace(server, ana, "Handbook");
  const beto = withApi(await memberOf(server, workspaceId, "Beto", email("beto")));
  return { workspaceId, ana, beto };
}

function vaultZip(extra: Record<string, Uint8Array> = {}) {
  const files: Record<string, Uint8Array> = {};
  for (const f of VAULT_NOTES) files[`Handbook/${f.path}`] = strToU8(f.text);
  for (const a of VAULT_ATTACHMENTS)
    files[`Handbook/${a.path}`] = new Uint8Array(Buffer.from(a.base64, "base64"));
  files["Handbook/.obsidian/workspace.json"] = strToU8("{}");
  return zipSync({ ...files, ...extra });
}

test(
  "the running server purges expired wiki trash after 30 days",
  async () => {
    let now = new Date();
    const running = await startTestServer({ fileServicesMs: 20, now: () => now });
    try {
      const ana = await signedIn(running, "Ana", email("cleanup"));
      const { workspaceId } = await seedWorkspace(running, ana, "Wiki cleanup");
      const wiki = wikiApi(ana.browser);
      const page = await wiki.createWikiPage(workspaceId, { title: "Expired wiki page", body: "Old text" });
      await wiki.deleteWikiPage(workspaceId, page.slug);
      expect(await wiki.getWikiTrash(workspaceId)).toHaveLength(1);
      now = new Date(now.getTime() + 31 * DAY);
      await until(async () => (await running.deps.db.select().from(schema.knowledgePages)).length === 0);
      expect(await running.deps.db.select().from(schema.pageRevisions)).toHaveLength(0);
    } finally {
      await running.stop();
    }
  },
  SERVER_TEST_MS,
);

describe("links and rename (P0-05)", () => {
  test("[[a|b]], [[a#heading]], [[a#^block]], embed; a target created later starts to count", async () => {
    const { workspaceId, ana } = await team();
    await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Values",
      body: "# Values\n\n## Clarity\n\nAsk for help early. ^ask-for-help\n",
    });
    const home = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Start",
      body: [
        "Read [[Values|our values]], the [[Values#Clarity]] and the block [[Values#^ask-for-help]].",
        "Wrong anchor: [[Values#Does not exist]]. Embed: ![[Values]].",
        "Doesn't exist yet: [[Roadmap]].",
        "In code it doesn't count: `[[Values]]`",
        "```\n[[Glossary]]\n```",
      ].join("\n\n"),
    });
    let panel = await ana.api.wiki.getWikiPagePanel(workspaceId, home.slug);
    expect(panel.outgoing.map((o) => [o.target, o.anchor, o.label, o.embed, o.state])).toEqual([
      ["Values", null, "our values", false, "ok"],
      ["Values", "Clarity", null, false, "ok"],
      ["Values", "^ask-for-help", null, false, "ok"],
      ["Values", "Does not exist", null, false, "broken_anchor"],
      ["Values", null, null, true, "ok"],
      ["Roadmap", null, null, false, "missing"],
    ]);
    await ana.api.wiki.createWikiPage(workspaceId, { title: "Roadmap", body: "Q4" });
    panel = await ana.api.wiki.getWikiPagePanel(workspaceId, home.slug);
    expect(panel.outgoing.at(-1)).toMatchObject({
      target: "Roadmap",
      state: "ok",
      page: { slug: "roadmap" },
    });
    const roadmap = await ana.api.wiki.getWikiPage(workspaceId, "roadmap");
    expect(roadmap.inboundLinks).toEqual([{ slug: home.slug, title: "Start" }]);
  });

  test("rename rewrites the links (label and anchor stay); a locked page becomes an alternate title", async () => {
    const { workspaceId, ana, beto } = await team();
    await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Database",
      folder: "Architecture",
      body: "# Database\n\n## Indexes\n",
    });
    const a = await beto.api.wiki.createWikiPage(workspaceId, {
      title: "Bruno",
      body: "Looks after the [[Database|database]], the [[Architecture/Database#Indexes]] and the ![[Database]].\n\n`[[Database]]` stays.",
    });
    const locked = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Minutes",
      body: "See [[Database]] and [[Architecture/Database]].",
    });
    await ana.api.wiki.lockWikiPage(workspaceId, locked.slug, true);
    const self = await ana.api.wiki.getWikiPage(workspaceId, "database");

    // Beto (member) renames: the locked page isn't his to rewrite.
    const renamed = await beto.api.wiki.renameWikiPage(workspaceId, self.slug, "Postgres");
    expect(renamed).toMatchObject({ slug: "database", title: "Postgres", altTitles: ["Database"] });
    expect(renamed.relinked).toEqual({
      rewritten: [{ slug: a.slug, title: "Bruno" }],
      skipped: [{ slug: locked.slug, title: "Minutes" }],
    });
    const bruno = await ana.api.wiki.getWikiPage(workspaceId, a.slug);
    expect(bruno.body).toBe(
      "Looks after the [[Postgres|database]], the [[Architecture/Postgres#Indexes]] and the ![[Postgres]].\n\n`[[Database]]` stays.",
    );
    expect(bruno.history[0]).toMatchObject({ author: { type: "person", id: beto.user.id } });
    // The locked page's links still reach the page through the alternate title, with its folder too.
    const panel = await ana.api.wiki.getWikiPagePanel(workspaceId, locked.slug);
    expect(panel.outgoing.map((o) => [o.target, o.state, o.page?.title])).toEqual([
      ["Database", "ok", "Postgres"],
      ["Architecture/Database", "ok", "Postgres"],
    ]);
    const back = await ana.api.wiki.getWikiPagePanel(workspaceId, "database");
    expect(back.inboundLinks.map((b) => b.title).sort()).toEqual(["Bruno", "Minutes"]);
  });

  test("rename: a page that would pass the limit stays as it was and the old title becomes an alternate title", async () => {
    const { workspaceId, ana } = await team();
    const target = await ana.api.wiki.createWikiPage(workspaceId, { title: "Sun", body: "x" });
    const links = "[[Sun]] ".repeat(1000);
    const big = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Full",
      body: `${links}${"a".repeat(500_000 - links.length)}`,
    });
    const renamed = await ana.api.wiki.renameWikiPage(workspaceId, target.slug, "Sunrise over the hills");
    expect(renamed.relinked).toEqual({ rewritten: [], skipped: [{ slug: big.slug, title: "Full" }] });
    expect(renamed.altTitles).toEqual(["Sun"]);
    expect((await ana.api.wiki.getWikiPage(workspaceId, big.slug)).version).toBe(big.version);
    const panel = await ana.api.wiki.getWikiPagePanel(workspaceId, big.slug);
    expect(panel.outgoing[0]).toMatchObject({
      target: "Sun",
      state: "ok",
      page: { title: "Sunrise over the hills" },
    });
  });
});

describe("rename with repeated names (P0-05)", () => {
  test("only rewrites the link that led to the page; a title already in use becomes folder/title or slug", async () => {
    const { workspaceId, ana } = await team();
    const root = await ana.api.wiki.createWikiPage(workspaceId, { title: "Foo", body: "root" });
    const inFolder = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Foo",
      folder: "b",
      body: "folder b",
    });
    const source = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Source",
      body: "[[Foo]] and [[b/Foo]]\n",
    });
    const to = async (slug: string) =>
      (await ana.api.wiki.getWikiPagePanel(workspaceId, slug)).outgoing.map(
        (o) => `${o.target}->${o.page?.slug}`,
      );
    expect(await to(source.slug)).toEqual([`Foo->${root.slug}`, `b/Foo->${inFolder.slug}`]);
    await ana.api.wiki.renameWikiPage(workspaceId, inFolder.slug, "Bar");
    expect((await ana.api.wiki.getWikiPage(workspaceId, source.slug)).body).toBe("[[Foo]] and [[b/Bar]]\n");
    expect(await to(source.slug)).toEqual([`Foo->${root.slug}`, `b/Bar->${inFolder.slug}`]);

    // "Baz" is already another page's slug: the link goes through the folder.
    const baz = await ana.api.wiki.createWikiPage(workspaceId, { title: "Baz", body: "the other one" });
    const x = await ana.api.wiki.createWikiPage(workspaceId, { title: "Qux", folder: "x", body: "x" });
    const fx = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Fx",
      body: "[[Qux]] [[Qux|nickname]]\n",
    });
    await ana.api.wiki.renameWikiPage(workspaceId, x.slug, "Baz");
    expect((await ana.api.wiki.getWikiPage(workspaceId, fx.slug)).body).toBe(
      "[[x/Baz]] [[x/Baz|nickname]]\n",
    );
    expect(await to(fx.slug)).toEqual([`x/Baz->${x.slug}`, `x/Baz->${x.slug}`]);
    expect((await ana.api.wiki.getWikiPagePanel(workspaceId, baz.slug)).inboundLinks).toEqual([]);

    // Title and folder/title already lead to another page: the link goes by the slug, with the title as label.
    const other = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Zed",
      folder: "y",
      body: "other",
    });
    // (on a folder tie the smaller slug wins: "zed" before "zz")
    const y = await ana.api.wiki.createWikiPage(workspaceId, { title: "Zz", folder: "y", body: "y" });
    const fy = await ana.api.wiki.createWikiPage(workspaceId, { title: "Fy", body: "[[Zz]]\n" });
    await ana.api.wiki.renameWikiPage(workspaceId, y.slug, "Zed");
    expect((await ana.api.wiki.getWikiPage(workspaceId, fy.slug)).body).toBe(`[[${y.slug}|Zed]]\n`);
    expect(await to(fy.slug)).toEqual([`${y.slug}->${y.slug}`]);
    expect((await ana.api.wiki.getWikiPagePanel(workspaceId, other.slug)).inboundLinks).toEqual([]);
  });

  test("trash and a new page with the same name: the link goes to the one outside the trash", async () => {
    const { workspaceId, ana } = await team();
    const old = await ana.api.wiki.createWikiPage(workspaceId, { title: "Target", body: "old" });
    const source = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Source",
      body: "see [[Target]]\n",
    });
    await ana.api.wiki.deleteWikiPage(workspaceId, old.slug);
    expect((await ana.api.wiki.getWikiPagePanel(workspaceId, source.slug)).outgoing[0]?.state).toBe(
      "trashed",
    );
    const fresh = await ana.api.wiki.createWikiPage(workspaceId, { title: "Target", body: "new" });
    expect((await ana.api.wiki.getWikiPagePanel(workspaceId, source.slug)).outgoing[0]).toMatchObject({
      state: "ok",
      page: { slug: fresh.slug },
    });
    expect(
      (await ana.api.wiki.getWikiPagePanel(workspaceId, fresh.slug)).inboundLinks.map((b) => b.slug),
    ).toEqual([source.slug]);
    await ana.api.wiki.renameWikiPage(workspaceId, fresh.slug, "New target");
    expect((await ana.api.wiki.getWikiPage(workspaceId, source.slug)).body).toBe("see [[New target]]\n");

    // Two with the same title: the root one wins; once it goes to the trash, the link moves to the folder's.
    const root = await ana.api.wiki.createWikiPage(workspaceId, { title: "Meeting", body: "root" });
    const folder = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Meeting",
      folder: "minutes",
      body: "folder",
    });
    const f2 = await ana.api.wiki.createWikiPage(workspaceId, { title: "F2", body: "[[Meeting]]\n" });
    expect((await ana.api.wiki.getWikiPagePanel(workspaceId, f2.slug)).outgoing[0]?.page?.slug).toBe(
      root.slug,
    );
    await ana.api.wiki.deleteWikiPage(workspaceId, root.slug);
    expect((await ana.api.wiki.getWikiPagePanel(workspaceId, f2.slug)).outgoing[0]).toMatchObject({
      state: "ok",
      page: { slug: folder.slug },
    });
    await ana.api.wiki.restoreWikiTrash(workspaceId, root.slug);
    expect((await ana.api.wiki.getWikiPagePanel(workspaceId, f2.slug)).outgoing[0]?.page?.slug).toBe(
      root.slug,
    );
  });
});

describe("names only the slug finds and titles that break a link (P0-05)", () => {
  test("a created page gets the link that only finds it by the text's slug; a title with / is still found", async () => {
    const { workspaceId, ana } = await team();
    const source = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Source",
      body: "[[Foo_Bar]] and [[Plan]]\n",
    });
    const fresh = await ana.api.wiki.createWikiPage(workspaceId, { title: "Foo Bar", body: "x" });
    expect(fresh.slug).toBe("foo-bar");
    const out = async () =>
      (await ana.api.wiki.getWikiPagePanel(workspaceId, source.slug)).outgoing.map(
        (o) => `${o.target}->${o.page?.slug}`,
      );
    expect(await out()).toEqual(["Foo_Bar->foo-bar", "Plan->undefined"]);

    const plan = await ana.api.wiki.createWikiPage(workspaceId, { title: "Plan", body: "y" });
    await ana.api.wiki.renameWikiPage(workspaceId, plan.slug, "Q3/Plan");
    expect((await ana.api.wiki.getWikiPage(workspaceId, source.slug)).body).toBe(
      "[[Foo_Bar]] and [[Q3/Plan]]\n",
    );
    expect(await out()).toEqual(["Foo_Bar->foo-bar", `Q3/Plan->${plan.slug}`]);
  });

  test("attack: a title with [ ] | # ^ is rejected on create and rename (the vault strips those characters)", async () => {
    const { workspaceId, ana } = await team();
    for (const title of ["C# Guide", "A|B", "x]]y", "[[z", "note ^1"]) {
      const err = await apiError(ana.api.wiki.createWikiPage(workspaceId, { title, body: "x" }));
      expect([err.status, err.code]).toEqual([400, "wiki.title_chars"]);
    }
    const p = await ana.api.wiki.createWikiPage(workspaceId, { title: "Guide", body: "x" });
    const err = await apiError(ana.api.wiki.renameWikiPage(workspaceId, p.slug, "C# Guide"));
    expect([err.status, err.code]).toEqual([400, "wiki.title_chars"]);
    expect((await ana.api.wiki.getWikiPage(workspaceId, p.slug)).title).toBe("Guide");
    const zip = zipSync({ "C# Guide.md": strToU8("text") });
    const r = await ana.api.wiki.importWikiVault(workspaceId, { file: new Blob([zip]), fileName: "c.zip" });
    expect(r).toMatchObject({ created: 1, failed: [] });
    expect((await ana.api.wiki.listWikiPages(workspaceId)).map((x) => x.title).sort()).toEqual([
      "C Guide",
      "Guide",
    ]);
  });
});

describe("panel (P0-06)", () => {
  test("inbound links with count and snippet, mentions without a link, outline", async () => {
    const { workspaceId, ana } = await team();
    const wiki = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Wiki Project",
      altTitles: ["New wiki"],
      body: "# Wiki Project\n\n## Goal\n\nText.\n\n## Deadline\nSetext\n---\n",
    });
    await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Plan",
      body: "First [[Wiki Project]].\n\nThen [[New wiki|it]] again.",
    });
    await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Minutes",
      body: "We talked about the wiki project yesterday.",
    });
    await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Other",
      body: "Wiki Projection is not a mention.",
    });
    const panel = await ana.api.wiki.getWikiPagePanel(workspaceId, wiki.slug);
    expect(panel.inboundLinks).toEqual([
      { slug: "plan", title: "Plan", count: 2, snippet: "First [[Wiki Project]]." },
    ]);
    expect(panel.mentions).toEqual([
      { slug: "minutes", title: "Minutes", snippet: "We talked about the wiki project yesterday." },
    ]);
    expect(panel.outline.map((h) => [h.level, h.text])).toEqual([
      [1, "Wiki Project"],
      [2, "Goal"],
      [2, "Deadline"],
      [2, "Setext"],
    ]);
  });
});

describe("properties (P0-07)", () => {
  test("workspace definitions with a version; a validated partial write; 409 on a stale parent", async () => {
    const { workspaceId, ana, beto } = await team();
    const defs: WikiPropDef[] = [
      {
        id: "prop_status",
        name: "Status",
        type: "status",
        options: [
          { id: "opt_a", name: "Draft" },
          { id: "opt_b", name: "Published" },
        ],
      },
      { id: "prop_due", name: "Due", type: "date" },
      { id: "prop_created", name: "Created at", type: "created_time" },
    ];
    const saved = await ana.api.wiki.setWikiProps(workspaceId, defs, 0);
    expect(saved.version).toBe(1);
    expect((await apiError(beto.api.wiki.setWikiProps(workspaceId, [], 0))).status).toBe(409);
    expect(await beto.api.wiki.listWikiProps(workspaceId)).toEqual({ defs, version: 1 });
    const dup = await apiError(
      ana.api.wiki.setWikiProps(workspaceId, [...defs, { ...defs[1], id: "prop_x" } as WikiPropDef], 1),
    );
    expect(dup.code).toBe("wiki.props.duplicate");

    const page = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Doc",
      body: "x",
      props: { prop_status: "opt_a" },
    });
    expect(page.props).toEqual({ prop_status: "opt_a" });
    const v2 = await beto.api.wiki.updateWikiPageMeta(workspaceId, page.slug, {
      parentVersion: 1,
      props: { prop_status: "opt_b", prop_due: { start: "2026-11-01" } },
      altTitles: ["Document"],
      tags: ["#Guide"],
    });
    expect(v2).toMatchObject({
      version: 2,
      props: { prop_status: "opt_b", prop_due: { start: "2026-11-01" } },
      altTitles: ["Document"],
      tags: ["guide"],
    });
    expect(
      (
        await apiError(
          ana.api.wiki.updateWikiPageMeta(workspaceId, page.slug, { parentVersion: 1, props: {} }),
        )
      ).status,
    ).toBe(409);
    const bad = await apiError(
      ana.api.wiki.updateWikiPageMeta(workspaceId, page.slug, {
        parentVersion: 2,
        props: { prop_status: "opt_zzz", prop_created: "2026-01-01", prop_nothing: 1 },
      }),
    );
    expect(bad).toMatchObject({ status: 400, code: "wiki.invalid_props" });
    expect((bad.params as { errors: { code: string }[] }).errors.map((e) => e.code).sort()).toEqual([
      "read_only",
      "unknown_option",
      "unknown_prop",
    ]);
    const v3 = await ana.api.wiki.updateWikiPageMeta(workspaceId, page.slug, {
      parentVersion: 2,
      props: { prop_due: null },
    });
    expect(v3.props).toEqual({ prop_status: "opt_b" });
    // The alternate title resolves a link.
    const linker = await ana.api.wiki.createWikiPage(workspaceId, { title: "L", body: "[[Document]]" });
    expect((await ana.api.wiki.getWikiPagePanel(workspaceId, linker.slug)).outgoing[0]?.state).toBe("ok");
  });
});

describe("diff, authorship, restore and trash (P0-09)", () => {
  test("diff by line and word, with properties; an agent's authorship; restoring creates a new version", async () => {
    const { workspaceId, ana } = await team();
    await ana.api.wiki.setWikiProps(workspaceId, [{ id: "prop_n", name: "Score", type: "number" }], 0);
    const body = Array.from({ length: 20 }, (_, i) => `Line ${i + 1}`).join("\n");
    const p = await ana.api.wiki.createWikiPage(workspaceId, { title: "Diff", body, props: { prop_n: 1 } });
    const row = await server.deps.db.query.knowledgePages.findFirst({
      where: (t, { and, eq }) => and(eq(t.workspaceId, workspaceId), eq(t.slug, p.slug)),
    });
    if (!row) throw new Error("page");
    await savePage(server.deps, {
      row,
      author: { type: "agent", id: "agt_x", actingFor: ana.user.id },
      canBypassLock: false,
      parentVersion: 1,
      body: body.replace("Line 10", "Line ten").concat("\nNew line"),
      props: { prop_n: 2 },
    });
    const d = await ana.api.wiki.getWikiPageDiff(workspaceId, p.slug);
    expect(d.from.version).toBe(1);
    expect(d.to).toMatchObject({
      version: 2,
      author: { type: "agent", id: "agt_x", actingFor: ana.user.id },
    });
    // Without a line break at the end, the last line also counts as changed.
    expect(d.stats).toEqual({ added: 3, removed: 2 });
    expect(d.props).toEqual([{ propId: "prop_n", name: "Score", before: "1", after: "2" }]);
    const changed = d.lines.filter((l) => l.kind !== "same" && l.kind !== "gap");
    expect(changed).toEqual([
      {
        kind: "del",
        text: "Line 10",
        parts: [
          { kind: "same", text: "Line " },
          { kind: "del", text: "10" },
        ],
      },
      {
        kind: "add",
        text: "Line ten",
        parts: [
          { kind: "same", text: "Line " },
          { kind: "add", text: "ten" },
        ],
      },
      { kind: "del", text: "Line 20" },
      { kind: "add", text: "Line 20" },
      { kind: "add", text: "New line" },
    ]);
    expect(d.lines[0]).toEqual({ kind: "gap", count: 6 });

    const restored = await ana.api.wiki.restoreWikiPageVersion(workspaceId, p.slug, 1, 2);
    expect(restored).toMatchObject({ version: 3, body, props: { prop_n: 1 } });
    expect(restored.history[0]).toMatchObject({ version: 3, note: "restore:v1", author: { type: "person" } });
    expect((await apiError(ana.api.wiki.restoreWikiPageVersion(workspaceId, p.slug, 1, 2))).status).toBe(409);
  });

  test("trash: gone from the tree, the search and the inbound links; comes back; only the creator or an admin; deleted for good in 30 days", async () => {
    const { workspaceId, ana, beto } = await team();
    const target = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Kitchen secret",
      body: "recipe xyzzy",
    });
    const source = await beto.api.wiki.createWikiPage(workspaceId, {
      title: "Source",
      body: "[[Kitchen secret]]",
    });
    const viewer = { workspaceId, userId: ana.user.id };
    expect((await search.search(viewer, "xyzzy")).map((h) => h.title)).toEqual(["Kitchen secret"]);

    // Beto didn't create it: he doesn't delete it (attack: deleting someone else's page).
    expect((await apiError(beto.api.wiki.deleteWikiPage(workspaceId, target.slug))).status).toBe(403);
    await ana.api.wiki.deleteWikiPage(workspaceId, target.slug);
    expect((await apiError(ana.api.wiki.getWikiPage(workspaceId, target.slug))).status).toBe(404);
    expect((await ana.api.wiki.listWikiPages(workspaceId)).map((p) => p.slug)).toEqual([source.slug]);
    expect(await ana.api.wiki.getWikiSearch(workspaceId, "xyzzy")).toEqual([]);
    expect(await search.search(viewer, "xyzzy")).toEqual([]);
    expect((await ana.api.wiki.getWikiPagePanel(workspaceId, source.slug)).outgoing[0]?.state).toBe(
      "trashed",
    );
    // Writing to the page in the trash doesn't pass.
    expect(
      (
        await apiError(
          ana.api.wiki.replaceWikiPage(workspaceId, target.slug, { body: "x", parentVersion: 1 }),
        )
      ).status,
    ).toBe(404);

    const trash = await beto.api.wiki.getWikiTrash(workspaceId);
    expect(trash).toEqual([
      expect.objectContaining({
        slug: target.slug,
        deletedBy: { type: "person", id: ana.user.id },
        canPurge: false,
      }),
    ]);
    expect((await apiError(beto.api.wiki.restoreWikiTrash(workspaceId, target.slug))).status).toBe(403);
    expect((await apiError(beto.api.wiki.deleteWikiTrash(workspaceId, target.slug))).status).toBe(403);
    const back = await ana.api.wiki.restoreWikiTrash(workspaceId, target.slug);
    expect(back).toMatchObject({ slug: target.slug, inboundLinks: [{ slug: source.slug, title: "Source" }] });
    expect((await search.search(viewer, "xyzzy")).length).toBe(1);

    await ana.api.wiki.deleteWikiPage(workspaceId, target.slug);
    expect(await purgeWikiTrash(server.deps)).toBe(0);
    skew = 31 * DAY;
    try {
      expect(await purgeWikiTrash(server.deps)).toBeGreaterThanOrEqual(1);
    } finally {
      skew = 0;
    }
    expect(await ana.api.wiki.getWikiTrash(workspaceId)).toEqual([]);
    expect((await ana.api.wiki.getWikiPagePanel(workspaceId, source.slug)).outgoing[0]?.state).toBe(
      "missing",
    );

    const other = await ana.api.wiki.createWikiPage(workspaceId, { title: "Other", body: "abc" });
    await ana.api.wiki.deleteWikiPage(workspaceId, other.slug);
    await ana.api.wiki.deleteWikiTrash(workspaceId, other.slug);
    expect(await ana.api.wiki.getWikiTrash(workspaceId)).toEqual([]);
  });

  test("search: a slow save that ends after the trash doesn't bring the page back to the search", async () => {
    const { workspaceId, ana } = await team();
    const p = await ana.api.wiki.createWikiPage(workspaceId, { title: "Old draft", body: "plugh" });
    await holdNextIndexWrite(server, async (hold) => {
      const save = ana.api.wiki.replaceWikiPage(workspaceId, p.slug, {
        body: "plugh again",
        parentVersion: 1,
      });
      await hold.begun;
      // The held index write keeps its transaction open: on PGlite (one transaction at a time) the trash
      // waits for it at the database, so it is released at once; whichever order the two land in, the end
      // state is the same. On Postgres the order is the page row's share lock in reindex.
      const trash = ana.api.wiki.deleteWikiPage(workspaceId, p.slug);
      hold.release();
      await Promise.all([save, trash]);
    });
    expect(await search.search({ workspaceId, userId: ana.user.id }, "plugh")).toEqual([]);
  });

  test("search (seam 5): saving replaces the chunks; workspace scope; another workspace doesn't see it", async () => {
    const { workspaceId, ana } = await team();
    const other = await team();
    const p = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "On call",
      body: "# On call\n\nfortnightly rota",
    });
    await ana.api.wiki.replaceWikiPage(workspaceId, p.slug, {
      body: "# On call\n\nweekly rota",
      parentVersion: 1,
    });
    const hits = await search.search({ workspaceId, userId: ana.user.id }, "rota");
    expect(hits).toEqual([
      expect.objectContaining({
        source: { kind: "wiki", id: expect.any(String) },
        title: "On call",
        url: `/workspace/${workspaceId}/wiki/${p.slug}`,
      }),
    ]);
    expect(hits[0]?.snippet).toContain("weekly");
    expect(await search.search({ workspaceId, userId: ana.user.id }, "fortnightly")).toEqual([]);
    expect(
      await search.search({ workspaceId: other.workspaceId, userId: other.ana.user.id }, "rota"),
    ).toEqual([]);
  });
});

describe("zip vault (P0-10)", () => {
  test("imports notes, folders, attachments, alternate titles, #tags and front matter as properties; exports and reimports the same", async () => {
    const { workspaceId, ana } = await team();
    const zip = vaultZip();
    const result = await ana.api.wiki.importWikiVault(workspaceId, {
      file: new Blob([zip]),
      fileName: "handbook.zip",
    });
    expect(result).toMatchObject({ created: VAULT_NOTES.length, skipped: 0, attachments: 2, failed: [] });
    expect(result.propsCreated).toEqual(
      expect.arrayContaining(["status", "author", "reviewed", "duration_days", "remote", "attendees"]),
    );
    const tree = await ana.api.wiki.listWikiPages(workspaceId);
    const start = tree.find((p) => p.title === "Start");
    expect(start).toMatchObject({ folder: "", altTitles: ["Home", "Front page"] });
    expect(start?.tags.sort()).toEqual(["handbook", "index", "team/product"]);
    const onboarding = tree.find((p) => p.title === "Onboarding");
    expect(onboarding?.folder).toBe("Processes");
    const { defs } = await ana.api.wiki.listWikiProps(workspaceId);
    const byName = Object.fromEntries(defs.map((d) => [d.name, d]));
    expect(byName.duration_days?.type).toBe("number");
    expect(byName.remote?.type).toBe("checkbox");
    expect(byName.reviewed?.type).toBe("date");
    expect(byName.attendees?.type).toBe("multi_select");
    expect(onboarding?.props).toEqual({
      [byName.duration_days?.id ?? ""]: 10,
      [byName.remote?.id ?? ""]: true,
    });
    // The links between the notes resolve (folder/title, alternate title and block).
    const panel = await ana.api.wiki.getWikiPagePanel(workspaceId, start?.slug ?? "");
    expect(panel.outgoing.map((o) => o.state)).toEqual(["ok", "ok", "ok", "ok", "ok"]);
    const wikiPanel = await ana.api.wiki.getWikiPagePanel(
      workspaceId,
      tree.find((p) => p.title === "Wiki")?.slug ?? "",
    );
    expect(wikiPanel.outgoing.map((o) => [o.target, o.state])).toEqual([
      ["links", "missing"],
      ["Page that does not exist", "missing"],
      ["Values", "ok"],
    ]);
    const attachments = await ana.api.wiki.listWikiAttachments(workspaceId);
    expect(attachments.map((a) => [a.path, a.contentType])).toEqual([
      ["attachments/contract.pdf", "application/pdf"],
      ["attachments/diagram.png", "image/png"],
    ]);
    // Importing again skips what already exists, notes and attachments: the Drive gets no repeated file.
    const files = (await ana.api.wiki.listFiles(workspaceId)).length;
    const again = await ana.api.wiki.importWikiVault(workspaceId, {
      file: new Blob([zip]),
      fileName: "handbook.zip",
    });
    expect(again).toMatchObject({
      created: 0,
      attachments: 0,
      skipped: VAULT_NOTES.length + VAULT_ATTACHMENTS.length,
    });
    expect((await ana.api.wiki.listFiles(workspaceId)).length).toBe(files);

    const exported = unzipSync(
      new Uint8Array(await (await ana.api.wiki.exportWiki(workspaceId)).arrayBuffer()),
    );
    expect(Object.keys(exported).filter((k) => k.endsWith(".md")).length).toBe(VAULT_NOTES.length);
    expect(Object.keys(exported)).toContain("wiki/attachments/diagram.png");
    const startMd = new TextDecoder().decode(exported["wiki/Start.md"]);
    expect(startMd.startsWith("---\naliases:\n  - Home\n  - Front page\ntags:\n")).toBe(true);
    expect(startMd).toContain("status: active\ntitle: Start\n---\n# Welcome to the team handbook");

    // Reimporting the export in another workspace gives the same pages, bodies and properties.
    const other = await team();
    const re = await other.ana.api.wiki.importWikiVault(other.workspaceId, {
      file: new Blob([zipSync(exported)]),
      fileName: "export.zip",
    });
    expect(re).toMatchObject({ created: VAULT_NOTES.length, attachments: 2, failed: [] });
    const a = await ana.api.wiki.listWikiPages(workspaceId);
    const b = await other.ana.api.wiki.listWikiPages(other.workspaceId);
    const shape = (xs: typeof a) =>
      xs
        .map((p) => ({ title: p.title, folder: p.folder, tags: [...p.tags].sort(), altTitles: p.altTitles }))
        .sort((x, y) => `${x.folder}/${x.title}`.localeCompare(`${y.folder}/${y.title}`));
    expect(shape(b)).toEqual(shape(a));
    for (const p of a) {
      const q = b.find((x) => x.title === p.title && x.folder === p.folder);
      expect((await other.ana.api.wiki.getWikiPage(other.workspaceId, q?.slug ?? "")).body).toBe(
        (await ana.api.wiki.getWikiPage(workspaceId, p.slug)).body,
      );
    }
  });

  test("successive imports persist new options of existing properties", async () => {
    const { workspaceId, ana } = await team();
    await ana.api.wiki.setWikiProps(
      workspaceId,
      [{ id: "prop_status", name: "status", type: "select", options: [{ id: "opt_open", name: "Open" }] }],
      0,
    );
    for (const status of ["Done", "Later"]) {
      await ana.api.wiki.importWiki(workspaceId, {
        files: [{ path: `${status}.md`, text: `---\nstatus: ${status}\n---\nbody` }],
      });
      const { defs } = await ana.api.wiki.listWikiProps(workspaceId);
      const option = defs[0]?.options?.find((o) => o.name === status);
      expect(option).toBeDefined();
      expect((await ana.api.wiki.getWikiPage(workspaceId, status.toLowerCase())).props).toEqual({
        prop_status: option?.id,
      });
    }
  });

  test("a schema conflict leaves no orphan note and a fresh import recovers", async () => {
    const { workspaceId, ana } = await team();
    const hold = holdNextTransaction(server);
    const input = { files: [{ path: "Race.md", text: "---\nscore: 10\n---\nbody" }] };
    const importing = apiError(ana.api.wiki.importWiki(workspaceId, input));
    await hold.started;
    await ana.api.wiki.setWikiProps(workspaceId, [{ id: "prop_owner", name: "owner", type: "text" }], 0);
    hold.release();
    expect((await importing).status).toBe(409);
    expect(await ana.api.wiki.listWikiPages(workspaceId)).toEqual([]);
    expect((await ana.api.wiki.importWiki(workspaceId, input)).created).toBe(1);
    const { defs } = await ana.api.wiki.listWikiProps(workspaceId);
    expect((await ana.api.wiki.getWikiPage(workspaceId, "race")).props).toEqual({
      [defs.find((d) => d.name === "score")?.id ?? ""]: 10,
    });
  });

  test("export preserves original titles and a common real folder, even with file collisions and a title property", async () => {
    const { workspaceId, ana } = await team();
    await ana.api.wiki.setWikiProps(workspaceId, [{ id: "prop_title", name: "TITLE", type: "text" }], 0);
    for (const title of ["Q3/Plan", "Q3-Plan", "Q3:Plan"]) {
      await ana.api.wiki.createWikiPage(workspaceId, {
        title,
        folder: "Processes",
        props: { prop_title: "Wrong title" },
      });
    }
    const other = await team();
    const zip = await (await ana.api.wiki.exportWiki(workspaceId)).blob();
    await other.ana.api.wiki.importWikiVault(other.workspaceId, { file: zip, fileName: "export.zip" });
    expect(
      (await other.ana.api.wiki.listWikiPages(other.workspaceId)).map((p) => [p.title, p.folder]).sort(),
    ).toEqual(["Q3/Plan", "Q3-Plan", "Q3:Plan"].map((t) => [t, "Processes"]).sort());
  });

  test("attachments that only differ in the path's case become a single file in the Drive", async () => {
    const { workspaceId, ana } = await team();
    const png = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
    const zip = zipSync({ "Note.md": strToU8("![[photo.png]]"), "photo.png": png, "PHOTO.png": png });
    const r = await ana.api.wiki.importWikiVault(workspaceId, { file: new Blob([zip]), fileName: "f.zip" });
    expect(r).toMatchObject({ created: 1, attachments: 1, skipped: 1 });
    expect((await ana.api.wiki.listFiles(workspaceId)).length).toBe(1);
  });

  test("a page that starts with a divider goes out and comes back the same (its --- doesn't become front matter)", async () => {
    const { workspaceId, ana } = await team();
    const body = "---\n\nText between dividers.\n\n---\n\nEnd.\n";
    await ana.api.wiki.createWikiPage(workspaceId, { title: "Divider", body });
    const exported = unzipSync(
      new Uint8Array(await (await ana.api.wiki.exportWiki(workspaceId)).arrayBuffer()),
    );
    const other = await team();
    await other.ana.api.wiki.importWikiVault(other.workspaceId, {
      file: new Blob([zipSync(exported)]),
      fileName: "e.zip",
    });
    expect((await other.ana.api.wiki.getWikiPage(other.workspaceId, "divider")).body).toBe(body);
  });

  test("attack: zip slip (.., absolute, drive letter) is rejected and creates no folder", async () => {
    const { workspaceId, ana } = await team();
    const zip = zipSync({
      "../../outside.md": strToU8("# outside"),
      "/abs.md": strToU8("# abs"),
      "C:\\win.md": strToU8("# win"),
      "ok/../../up.md": strToU8("# up"),
      "inside.md": strToU8("# inside"),
    });
    const r = await ana.api.wiki.importWikiVault(workspaceId, { file: new Blob([zip]), fileName: "x.zip" });
    expect(r.created).toBe(1);
    expect(r.failed.map((f) => f.error)).toEqual(Array(4).fill("wiki.import.unsafe_path"));
    expect((await ana.api.wiki.listWikiPages(workspaceId)).map((p) => [p.folder, p.title])).toEqual([
      ["", "inside"],
    ]);
  });

  test(
    "attack: a zip bomb, even with a forged header size, stops at the limit",
    async () => {
      const { workspaceId, ana } = await team();
      const zeros = new Uint8Array(60 * 1024 * 1024);
      const bomb = zipSync({ "bomb.md": zeros, "ok.md": strToU8("# ok") }, { level: 9 });
      expect(bomb.byteLength).toBeLessThan(1024 * 1024);
      let t0 = performance.now();
      let r = await ana.api.wiki.importWikiVault(workspaceId, { file: new Blob([bomb]), fileName: "b.zip" });
      expect(r).toMatchObject({ created: 1, failed: [{ path: "bomb.md", error: "wiki.import.too_large" }] });
      expect(performance.now() - t0).toBeLessThan(10_000);

      // A lying header: original size 10 in the local record and in the central directory.
      const lying = zipSync({ "lie.md": zeros }, { level: 9 });
      const view = new DataView(lying.buffer, lying.byteOffset, lying.byteLength);
      for (let i = 0; i < lying.byteLength - 4; i++) {
        const sig = view.getUint32(i, true);
        if (sig === 0x04034b50) view.setUint32(i + 22, 10, true);
        if (sig === 0x02014b50) view.setUint32(i + 24, 10, true);
      }
      t0 = performance.now();
      r = await ana.api.wiki.importWikiVault(workspaceId, { file: new Blob([lying]), fileName: "m.zip" });
      expect(r.created).toBe(0);
      expect(r.failed).toEqual([{ path: "lie.md", error: expect.stringMatching(/too_large|invalid_zip/) }]);
      expect(performance.now() - t0).toBeLessThan(10_000);
    },
    SERVER_TEST_MS,
  );

  test("attack: too many files, an invalid zip, hostile YAML", async () => {
    const { workspaceId, ana } = await team();
    const many: Record<string, Uint8Array> = {};
    for (let i = 0; i < 2001; i++) many[`n${i}.md`] = new Uint8Array();
    const tooMany = await apiError(
      ana.api.wiki.importWikiVault(workspaceId, { file: new Blob([zipSync(many)]), fileName: "m.zip" }),
    );
    expect(tooMany).toMatchObject({ status: 413, code: "wiki.import.too_many_files" });
    expect(await ana.api.wiki.listWikiPages(workspaceId)).toEqual([]);
    const invalid = await apiError(
      ana.api.wiki.importWikiVault(workspaceId, {
        file: new Blob([strToU8("PK\u0003\u0004 junk")]),
        fileName: "x.zip",
      }),
    );
    expect(invalid).toMatchObject({ status: 400, code: "wiki.import.invalid_zip" });

    const hostile = zipSync({
      "proto.md": strToU8("---\n__proto__:\n  admin: true\nconstructor: x\nname: ok\n---\nbody"),
      "yaml-bomb.md": strToU8(
        `---\na: &a ["x","x","x","x","x","x","x","x","x"]\nb: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a]\nc: &c [*b,*b,*b,*b,*b,*b,*b,*b,*b]\nd: &d [*c,*c,*c,*c,*c,*c,*c,*c,*c]\ne: [*d,*d,*d,*d,*d,*d,*d,*d,*d]\n---\nbody`,
      ),
    });
    const r = await ana.api.wiki.importWikiVault(workspaceId, {
      file: new Blob([hostile]),
      fileName: "h.zip",
    });
    expect(r.created).toBe(2);
    expect(({} as Record<string, unknown>).admin).toBeUndefined();
    const { defs } = await ana.api.wiki.listWikiProps(workspaceId);
    expect(defs.map((d) => d.name)).toEqual(["name"]);
    expect((await ana.api.wiki.getWikiPage(workspaceId, "yaml-bomb")).body).toBe("body");
  });

  test("loose notes (.md) through the old route use the same importer", async () => {
    const { workspaceId, ana } = await team();
    const r = await ana.api.wiki.importWiki(workspaceId, {
      files: [
        { path: "Notes/A.md", text: "---\naliases: [Alpha]\ntags: x, y\n---\nText #extra" },
        { path: "img.png", text: "" },
      ],
    });
    expect(r).toEqual({ created: 1, skipped: 1, failed: [] });
    const [a] = await ana.api.wiki.listWikiPages(workspaceId);
    expect(a).toMatchObject({ title: "A", folder: "Notes", altTitles: ["Alpha"] });
    expect(a?.tags.sort()).toEqual(["extra", "x", "y"]);
  });
});

describe("graph and permissions", () => {
  test("the graph comes from the links table and ignores the trash", async () => {
    const { workspaceId, ana } = await team();
    await ana.api.wiki.createWikiPage(workspaceId, { title: "A", body: "[[B]] [[B]] [[C]] [[A]]" });
    await ana.api.wiki.createWikiPage(workspaceId, { title: "B", body: "[[A]]" });
    const c = await ana.api.wiki.createWikiPage(workspaceId, { title: "C", body: "" });
    await ana.api.wiki.deleteWikiPage(workspaceId, c.slug);
    const g = await ana.api.wiki.getWikiGraph(workspaceId);
    expect(g.edges.map((e) => `${e.from}>${e.to}`).sort()).toEqual(["a>b", "b>a"]);
  });

  test("another workspace neither reads nor writes (attack: another workspace's slug)", async () => {
    const one = await team();
    const two = await team();
    const p = await one.ana.api.wiki.createWikiPage(one.workspaceId, { title: "Internal", body: "x" });
    expect((await apiError(two.ana.api.wiki.getWikiPage(one.workspaceId, p.slug))).status).toBe(404);
    expect((await apiError(two.ana.api.wiki.getWikiPagePanel(two.workspaceId, p.slug))).status).toBe(404);
    expect((await apiError(two.ana.api.wiki.exportWiki(one.workspaceId))).status).toBe(404);
  });
});

describe("guards without a test in the origin", () => {
  test("MAX_BODY on every way in: create, save, the loose notes import and a vault note", async () => {
    const { workspaceId, ana } = await team();
    const over = "x".repeat(MAX_BODY + 1);
    const create = await apiError(ana.api.wiki.createWikiPage(workspaceId, { title: "Over", body: over }));
    expect([create.status, create.code]).toEqual([400, "invalid_request"]);
    const atLimit = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "At limit",
      body: "x".repeat(MAX_BODY),
    });
    expect(atLimit.body.length).toBe(MAX_BODY);
    const save = await apiError(
      ana.api.wiki.replaceWikiPage(workspaceId, atLimit.slug, { body: over, parentVersion: 1 }),
    );
    expect([save.status, save.code]).toEqual([400, "invalid_request"]);
    const loose = await apiError(
      ana.api.wiki.importWiki(workspaceId, {
        files: [{ path: "big.md", text: "y".repeat(MAX_BODY + 10_001) }],
      }),
    );
    expect(loose.status).toBe(400);
    const note = await ana.api.wiki.importWikiVault(workspaceId, {
      file: new Blob([zipSync({ "Huge.md": strToU8(over) })]),
      fileName: "huge.zip",
    });
    expect(note).toMatchObject({ created: 0, failed: [{ path: "Huge.md", error: "wiki.import.too_large" }] });
    expect((await ana.api.wiki.listWikiPages(workspaceId)).map((p) => p.title)).toEqual(["At limit"]);
  });

  test("without a session 401; a non-member gets 404 on every wiki route; only an admin locks", async () => {
    const { workspaceId, ana, beto } = await team();
    const page = await ana.api.wiki.createWikiPage(workspaceId, { title: "Guarded", body: "x" });
    await ana.api.wiki.deleteWikiPage(
      workspaceId,
      (await ana.api.wiki.createWikiPage(workspaceId, { title: "Gone" })).slug,
    );
    const routes: [string, string][] = [
      ["GET", "/wiki/pages"],
      ["GET", "/wiki/search?q=x"],
      ["POST", "/wiki/pages"],
      ["GET", `/wiki/pages/${page.slug}`],
      ["PUT", `/wiki/pages/${page.slug}`],
      ["PATCH", `/wiki/pages/${page.slug}/meta`],
      ["POST", `/wiki/pages/${page.slug}/rename`],
      ["POST", `/wiki/pages/${page.slug}/move`],
      ["POST", `/wiki/pages/${page.slug}/lock`],
      ["POST", `/wiki/pages/${page.slug}/pin`],
      ["DELETE", `/wiki/pages/${page.slug}`],
      ["GET", "/wiki/trash"],
      ["POST", "/wiki/trash/gone/restore"],
      ["DELETE", "/wiki/trash/gone"],
      ["GET", `/wiki/pages/${page.slug}/history`],
      ["GET", `/wiki/pages/${page.slug}/versions/1`],
      ["GET", `/wiki/pages/${page.slug}/diff`],
      ["POST", `/wiki/pages/${page.slug}/versions/1/restore`],
      ["GET", `/wiki/pages/${page.slug}/panel`],
      ["POST", `/wiki/pages/${page.slug}/draft/publish`],
      ["DELETE", `/wiki/pages/${page.slug}/draft`],
      ["GET", "/wiki/props"],
      ["PUT", "/wiki/props"],
      ["GET", "/wiki/graph"],
      ["GET", "/wiki/reads"],
      ["POST", "/wiki/import"],
      ["POST", "/wiki/import/vault"],
      ["GET", "/wiki/export"],
      ["GET", "/wiki/attachments"],
    ];
    const anon = new Browser(server.url);
    const eve = await signedIn(server, "Eve", email("eve"));
    for (const [method, path] of routes) {
      const url = `/api/v1/workspaces/${workspaceId}${path}`;
      expect([method, path, (await anon.json(url, method)).status]).toEqual([method, path, 401]);
      expect([method, path, (await eve.browser.json(url, method)).status]).toEqual([method, path, 404]);
    }
    const vault = new FormData();
    vault.set("file", new globalThis.File([zipSync({ "a.md": strToU8("a") })], "v.zip"));
    expect(
      (
        await eve.browser.fetch(`/api/v1/workspaces/${workspaceId}/wiki/import/vault`, {
          method: "POST",
          body: vault,
        })
      ).status,
    ).toBe(404);
    expect(await ana.api.wiki.listWikiPages(workspaceId)).toHaveLength(1);
    const lock = await apiError(beto.api.wiki.lockWikiPage(workspaceId, page.slug, true));
    expect([lock.status, lock.code]).toEqual([403, "forbidden"]);
    // A locked page: a member neither edits, moves, renames, publishes nor deletes it; an admin does.
    await ana.api.wiki.lockWikiPage(workspaceId, page.slug, true);
    const denied = await Promise.all([
      apiError(beto.api.wiki.replaceWikiPage(workspaceId, page.slug, { body: "y", parentVersion: 1 })),
      apiError(beto.api.wiki.moveWikiPage(workspaceId, page.slug, "elsewhere")),
      apiError(beto.api.wiki.renameWikiPage(workspaceId, page.slug, "Other")),
      apiError(beto.api.wiki.publishWikiPageDraft(workspaceId, page.slug)),
      apiError(beto.api.wiki.deleteWikiPageDraft(workspaceId, page.slug)),
      apiError(beto.api.wiki.deleteWikiPage(workspaceId, page.slug)),
    ]);
    expect(denied.map((e) => [e.status, e.code])).toEqual(Array(6).fill([403, "wiki.page_locked"]));
    expect(
      (await ana.api.wiki.replaceWikiPage(workspaceId, page.slug, { body: "y", parentVersion: 1 })).version,
    ).toBe(2);
  });

  test("simultaneous saves on the same parent version: exactly one wins, the others get 409", async () => {
    const { workspaceId, ana, beto } = await team();
    const page = await ana.api.wiki.createWikiPage(workspaceId, { title: "Race", body: "base" });
    const who = [ana, beto, ana, beto, ana];
    const results = await Promise.allSettled(
      who.map((p, i) =>
        p.api.wiki.replaceWikiPage(workspaceId, page.slug, { body: `edit ${i}`, parentVersion: 1 }),
      ),
    );
    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
    expect(won).toHaveLength(1);
    expect(lost.map((e) => [e.status, e.code])).toEqual(Array(4).fill([409, "wiki.stale_draft"]));
    const now = await ana.api.wiki.getWikiPage(workspaceId, page.slug);
    expect(now.version).toBe(2);
    expect(now.history.map((h) => h.version)).toEqual([2, 1]);

    // The properties' first save, five at once: one creates them, the others see the conflict.
    const defs: WikiPropDef[] = [{ id: "prop_n", name: "N", type: "number" }];
    const saves = await Promise.allSettled(who.map((p) => p.api.wiki.setWikiProps(workspaceId, defs, 0)));
    expect(saves.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await ana.api.wiki.listWikiProps(workspaceId)).version).toBe(1);
  });

  test("vault limits: total unpacked size, attachment size and count, folder depth, a zip inside the zip, links out of the vault, the target folder", async () => {
    const { workspaceId, ana } = await team();
    const saved = { ...VAULT_LIMITS };
    try {
      VAULT_LIMITS.totalBytes = 1000;
      const tooBig = await apiError(
        ana.api.wiki.importWikiVault(workspaceId, {
          file: new Blob([zipSync({ "a.md": new Uint8Array(600), "b.md": new Uint8Array(600) })]),
          fileName: "t.zip",
        }),
      );
      expect([tooBig.status, tooBig.code]).toEqual([413, "wiki.import.too_large"]);
      expect(await ana.api.wiki.listWikiPages(workspaceId)).toEqual([]);
      Object.assign(VAULT_LIMITS, saved);

      VAULT_LIMITS.attachmentBytes = 10;
      VAULT_LIMITS.attachments = 2;
      const r = await ana.api.wiki.importWikiVault(workspaceId, {
        file: new Blob([
          zipSync({
            "big.png": new Uint8Array(11),
            "a.png": new Uint8Array(5),
            "b.png": new Uint8Array(5),
            "c.png": new Uint8Array(5),
          }),
        ]),
        fileName: "a.zip",
      });
      expect(r.attachments).toBe(2);
      expect(r.failed.map((f) => [f.path, f.error]).sort()).toEqual([
        ["big.png", "wiki.import.too_large"],
        ["c.png", "wiki.import.too_many_attachments"],
      ]);
    } finally {
      Object.assign(VAULT_LIMITS, saved);
    }

    // A folder 120 levels deep is cut to the folder's 200 characters; the note is still created.
    const deep = `${Array.from({ length: 120 }, (_, i) => `d${i}`).join("/")}/Deep.md`;
    // A zip inside the zip is an attachment like any other file: it isn't unpacked.
    const inner = zipSync({ "evil.md": strToU8("# inside the inner zip") });
    const links = "[[../../etc/passwd]] [[/abs]] [[C:/win]] ![[../outside.png]]";
    const r2 = await ana.api.wiki.importWikiVault(workspaceId, {
      file: new Blob([zipSync({ [deep]: strToU8("deep"), "inner.zip": inner, "Links.md": strToU8(links) })]),
      fileName: "d.zip",
      folder: "../../../imported",
    });
    expect(r2).toMatchObject({ created: 2, attachments: 1, failed: [] });
    const tree = await ana.api.wiki.listWikiPages(workspaceId);
    const deepPage = tree.find((p) => p.title === "Deep");
    expect(deepPage?.folder.length).toBeLessThanOrEqual(200);
    expect(deepPage?.folder.startsWith("imported/d0/d1/")).toBe(true);
    expect(tree.map((p) => p.title).sort()).toEqual(["Deep", "Links"]);
    expect((await ana.api.wiki.listWikiAttachments(workspaceId)).map((a) => [a.path, a.contentType])).toEqual(
      [
        ["a.png", "image/png"],
        ["b.png", "image/png"],
        ["imported/inner.zip", "application/octet-stream"],
      ],
    );
    // Links that climb out of the vault are just names: nothing outside the workspace's pages answers them.
    const panel = await ana.api.wiki.getWikiPagePanel(
      workspaceId,
      tree.find((p) => p.title === "Links")?.slug ?? "",
    );
    expect(panel.outgoing.map((o) => o.state)).toEqual(["missing", "missing", "missing", "missing"]);
  });
});

/** Holds the server's next database transaction before it starts, until `release`. */
function holdNextTransaction(srv: RunningServer) {
  const { db } = srv.deps;
  const original = db.transaction.bind(db);
  let begun!: () => void;
  let release!: () => void;
  const started = new Promise<void>((r) => {
    begun = r;
  });
  const gate = new Promise<void>((r) => {
    release = r;
  });
  db.transaction = (async (...args: Parameters<typeof original>) => {
    db.transaction = original;
    begun();
    await gate;
    return original(...args);
  }) as typeof original;
  return { started, release };
}

const PNG = new Uint8Array(Buffer.from(VAULT_ATTACHMENTS[0]?.base64 ?? "", "base64"));

/** Holds the first attachment's write once its bytes are stored, before its transaction begins. */
function holdAttachmentWrite(srv: RunningServer) {
  const { blobs } = srv.deps;
  const put = blobs.put.bind(blobs);
  let reached!: () => void;
  let release!: () => void;
  const reachedP = new Promise<void>((r) => {
    reached = r;
  });
  const gate = new Promise<void>((r) => {
    release = r;
  });
  blobs.put = (async (...args: Parameters<typeof put>) => {
    blobs.put = put;
    await put(...args);
    reached();
    await gate;
  }) as typeof put;
  return { reached: reachedP, release };
}

async function removeMember(srv: RunningServer, workspaceId: string, userId: string) {
  await srv.deps.db
    .delete(schema.members)
    .where(and(eq(schema.members.workspaceId, workspaceId), eq(schema.members.userId, userId)));
}

/** The workspace's Drive files, their versions and the wiki's attachment mappings. */
async function storedAttachments(srv: RunningServer, workspaceId: string) {
  const { db } = srv.deps;
  const fileRows = await db
    .select({ id: schema.files.id })
    .from(schema.files)
    .where(eq(schema.files.workspaceId, workspaceId));
  const versions = fileRows.length
    ? (await db.select().from(schema.fileVersions)).filter((v) => fileRows.some((f) => f.id === v.fileId))
        .length
    : 0;
  const mappings = (
    await db.select().from(schema.wikiAttachments).where(eq(schema.wikiAttachments.workspaceId, workspaceId))
  ).length;
  return { files: fileRows.length, versions, mappings };
}

describe("limits at the border", () => {
  const status = async (p: Promise<unknown>) => {
    const e = await apiError(p);
    return [e.status, e.code];
  };
  const links = (count: number) => Array.from({ length: count }, (_, i) => `[[Target ${i}]]`).join(" ");

  test("a page past MAX_LINKS links is rejected with 400 before anything is written; one at the cap saves", async () => {
    const { workspaceId, ana } = await team();
    expect(
      await status(
        ana.api.wiki.createWikiPage(workspaceId, { title: "Too linked", body: links(MAX_LINKS + 1) }),
      ),
    ).toEqual([400, "wiki.too_many_links"]);
    expect(await ana.api.wiki.listWikiPages(workspaceId)).toHaveLength(0);
    const page = await ana.api.wiki.createWikiPage(workspaceId, { title: "Linked", body: links(MAX_LINKS) });
    const row = await pageBySlug(server.deps.db, { workspaceId, system: true }, page.slug);
    const [{ count }] = (await server.deps.db
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.pageLinks)
      .where(eq(schema.pageLinks.sourceId, row.id))) as [{ count: number }];
    expect(count).toBe(MAX_LINKS);
    expect(
      await status(
        ana.api.wiki.replaceWikiPage(workspaceId, page.slug, {
          body: links(MAX_LINKS + 1),
          parentVersion: 1,
        }),
      ),
    ).toEqual([400, "wiki.too_many_links"]);
    expect((await ana.api.wiki.getWikiPage(workspaceId, page.slug)).version).toBe(1);
  });

  test("pages at the maximum size made of unmatched delimiters save at once and the server keeps answering (health)", async () => {
    const { workspaceId, ana } = await team();
    const worst = [
      "`".repeat(MAX_BODY),
      `${"[[a".repeat(MAX_BODY / 3 - 1)}[[`,
      "![[".repeat(Math.floor(MAX_BODY / 3)),
      "```\n```\n\n".repeat(Math.floor(MAX_BODY / 9)),
    ];
    const created = await ana.api.wiki.createWikiPage(workspaceId, { title: "Delimiters", body: "x" });
    let version = 1;
    for (const body of worst) {
      const started = Date.now();
      const [saved, health] = await Promise.all([
        ana.api.wiki.replaceWikiPage(workspaceId, created.slug, { body, parentVersion: version }),
        fetch(`${server.url}/api/v1/health`).then((r) => r.status),
      ]);
      expect([body.slice(0, 6), health, saved.body.length]).toEqual([body.slice(0, 6), 200, body.length]);
      expect([body.slice(0, 6), Date.now() - started < 5_000]).toEqual([body.slice(0, 6), true]);
      version = saved.version;
    }
    const imported = await ana.api.wiki.importWiki(workspaceId, {
      files: [{ path: "Ticks.md", text: "`".repeat(MAX_BODY) }],
    });
    expect(imported.created).toBe(1);
  });

  test("an import of only attachments by someone removed meanwhile stores nothing and answers 403", async () => {
    const { workspaceId, beto } = await team();
    const hold = holdAttachmentWrite(server);
    const importing = apiError(
      beto.api.wiki.importWikiVault(workspaceId, {
        file: new Blob([zipSync({ "photo.png": PNG })]),
        fileName: "only.zip",
      }),
    );
    await hold.reached;
    await removeMember(server, workspaceId, beto.user.id);
    hold.release();
    expect([(await importing).status, (await importing).code]).toEqual([403, "forbidden"]);
    expect(await storedAttachments(server, workspaceId)).toEqual({ files: 0, versions: 0, mappings: 0 });
  });

  test("removed between the notes and the attachments: the notes stay, no attachment is stored, the answer says so", async () => {
    const { workspaceId, beto } = await team();
    const hold = holdAttachmentWrite(server);
    const importing = beto.api.wiki.importWikiVault(workspaceId, {
      file: new Blob([zipSync({ "Note.md": strToU8("![[photo.png]]"), "photo.png": PNG, "other.png": PNG })]),
      fileName: "both.zip",
    });
    await hold.reached;
    await removeMember(server, workspaceId, beto.user.id);
    hold.release();
    const r = await importing;
    expect([r.created, r.attachments]).toEqual([1, 0]);
    expect(r.failed).toEqual([
      { path: "photo.png", error: "forbidden" },
      { path: "other.png", error: "forbidden" },
    ]);
    expect(await storedAttachments(server, workspaceId)).toEqual({ files: 0, versions: 0, mappings: 0 });
  });

  test("a NUL character is rejected with 400 on every way in: body, title, folder, properties, path, query, import", async () => {
    const { workspaceId, ana } = await team();
    const page = await ana.api.wiki.createWikiPage(workspaceId, { title: "Clean", body: "x" });
    const NUL = "a\u0000b";
    const rejected = [
      () => ana.api.wiki.createWikiPage(workspaceId, { title: NUL }),
      () => ana.api.wiki.createWikiPage(workspaceId, { title: "T", body: NUL }),
      () => ana.api.wiki.createWikiPage(workspaceId, { title: "T", folder: NUL }),
      () => ana.api.wiki.createWikiPage(workspaceId, { title: "T", tags: [NUL] }),
      () => ana.api.wiki.replaceWikiPage(workspaceId, page.slug, { body: NUL, parentVersion: 1 }),
      () => ana.api.wiki.updateWikiPageMeta(workspaceId, page.slug, { parentVersion: 1, altTitles: [NUL] }),
      () => ana.api.wiki.renameWikiPage(workspaceId, page.slug, NUL),
      () => ana.api.wiki.moveWikiPage(workspaceId, page.slug, NUL),
      () => ana.api.wiki.setWikiProps(workspaceId, [{ id: "prop_a", name: NUL, type: "text" }], 0),
      () => ana.api.wiki.importWiki(workspaceId, { files: [{ path: "Note.md", text: NUL }] }),
      () => ana.api.wiki.importWiki(workspaceId, { files: [{ path: `${NUL}.md`, text: "x" }] }),
      () => ana.api.wiki.getWikiPage(workspaceId, NUL),
      () => ana.api.wiki.getWikiSearch(workspaceId, NUL),
      () =>
        ana.api.wiki.importWikiVault(workspaceId, {
          file: new Blob([zipSync({ "Note.md": strToU8(NUL) })]),
          fileName: "n.zip",
        }),
      () =>
        ana.api.wiki.importWikiVault(workspaceId, {
          file: new Blob([zipSync({ "Note.md": strToU8("x") })]),
          fileName: "f.zip",
          folder: NUL,
        }),
    ];
    for (const r of rejected) expect(await status(r())).toEqual([400, "wiki.invalid_text"]);
    expect((await ana.api.wiki.listWikiPages(workspaceId)).map((p) => p.title)).toEqual(["Clean"]);
    expect((await ana.api.wiki.getWikiPage(workspaceId, page.slug)).version).toBe(1);
  });

  test("a vault file whose name has a NUL is rejected with 400 for the whole vault", async () => {
    const { workspaceId, ana } = await team();
    const zip = zipSync({ "Good.md": strToU8("good"), "evil\u0000.png": new Uint8Array([1, 2, 3]) });
    expect(
      await status(ana.api.wiki.importWikiVault(workspaceId, { file: new Blob([zip]), fileName: "z.zip" })),
    ).toEqual([400, "wiki.invalid_text"]);
    expect(await ana.api.wiki.listWikiPages(workspaceId)).toHaveLength(0);
  });

  test("an import is all or nothing: a note rejected after good ones leaves none of them", async () => {
    const { workspaceId, ana } = await team();
    const files = [
      { path: "Good.md", text: "# Good" },
      { path: "Also good.md", text: "fine" },
      { path: "Bad.md", text: "hello\u0000world" },
    ];
    expect(await status(ana.api.wiki.importWiki(workspaceId, { files }))).toEqual([400, "wiki.invalid_text"]);
    const linked = [...files.slice(0, 2), { path: "Linked.md", text: links(MAX_LINKS + 1) }];
    expect(await status(ana.api.wiki.importWiki(workspaceId, { files: linked }))).toEqual([
      400,
      "wiki.too_many_links",
    ]);
    expect(await ana.api.wiki.listWikiPages(workspaceId)).toHaveLength(0);
    expect((await ana.api.wiki.importWiki(workspaceId, { files: files.slice(0, 2) })).created).toBe(2);
  });

  test("an import that fails while writing its third note leaves none of them", async () => {
    const { workspaceId, ana } = await team();
    const { db } = server.deps;
    const original = db.transaction.bind(db);
    let pages = 0;
    db.transaction = ((fn: Parameters<typeof original>[0], ...rest: unknown[]) =>
      original(
        async (tx) => {
          const insert = tx.insert.bind(tx);
          tx.insert = ((table: Parameters<typeof insert>[0]) => {
            if (table === schema.knowledgePages && ++pages === 3) throw new Error("injected failure");
            return insert(table);
          }) as typeof insert;
          return fn(tx);
        },
        ...(rest as []),
      )) as typeof original;
    try {
      const files = ["One", "Two", "Three"].map((t) => ({ path: `${t}.md`, text: t }));
      expect((await apiError(ana.api.wiki.importWiki(workspaceId, { files }))).status).toBe(500);
    } finally {
      db.transaction = original;
    }
    expect(await ana.api.wiki.listWikiPages(workspaceId)).toHaveLength(0);
  });

  test("an import respects the property route's caps across the whole folder; the excess is reported", async () => {
    const { workspaceId, ana } = await team();
    const note = (from: number) => {
      const keys = Array.from({ length: 200 }, (_, i) => `p${from + i}: x`).join("\n");
      return `---\n${keys}\n---\nbody`;
    };
    const r = await ana.api.wiki.importWiki(workspaceId, {
      files: [
        { path: "One.md", text: note(0) },
        { path: "Two.md", text: note(1000) },
      ],
    });
    expect(r.created).toBe(2);
    expect(r.failed).toEqual([
      { path: "One.md", error: "wiki.import.too_many_props" },
      { path: "Two.md", error: "wiki.import.too_many_props" },
    ]);
    expect((await ana.api.wiki.listWikiProps(workspaceId)).defs).toHaveLength(100);
  });

  test("numbers past 32 bits are rejected with 400 at the border: version, diff range, parent version", async () => {
    const { workspaceId, ana } = await team();
    const page = await ana.api.wiki.createWikiPage(workspaceId, { title: "Numbers", body: "x" });
    const big = 2 ** 31;
    const url = `/api/v1/workspaces/${workspaceId}/wiki/pages/${page.slug}`;
    expect((await ana.browser.json(`${url}/versions/${big}`, "GET")).status).toBe(400);
    expect((await ana.browser.json(`${url}/diff?from=${big}`, "GET")).status).toBe(400);
    expect((await ana.browser.json(url, "PUT", { body: "y", parentVersion: big })).status).toBe(400);
    expect((await ana.browser.json(`${url}/versions/1/restore`, "POST", { parentVersion: big })).status).toBe(
      400,
    );
    expect(
      (
        await ana.browser.json(`/api/v1/workspaces/${workspaceId}/wiki/props`, "PUT", {
          defs: [],
          parentVersion: big,
        })
      ).status,
    ).toBe(400);
  });

  test("a JSON body past the wiki's cap is rejected with 413 before it is parsed", async () => {
    const { workspaceId, ana } = await team();
    const text = "x".repeat(400_000);
    const files = Array.from({ length: 90 }, (_, i) => ({ path: `N${i}.md`, text }));
    expect(await status(ana.api.wiki.importWiki(workspaceId, { files }))).toEqual([413, "payload_too_large"]);
    expect(await ana.api.wiki.listWikiPages(workspaceId)).toHaveLength(0);
  });

  test("the export streams: an attachment is read only when the reader gets to it", async () => {
    const { workspaceId, ana } = await team();
    const png = new Uint8Array(Buffer.from(VAULT_ATTACHMENTS[0]?.base64 ?? "", "base64"));
    await ana.api.wiki.importWikiVault(workspaceId, {
      file: new Blob([zipSync({ "Streamed.md": strToU8("![[photo.png]]"), "photo.png": png })]),
      fileName: "s.zip",
    });
    const { blobs } = server.deps;
    const get = blobs.get.bind(blobs);
    let reads = 0;
    blobs.get = ((...args: Parameters<typeof get>) => {
      reads++;
      return get(...args);
    }) as typeof get;
    try {
      const stream = await exportVault(server.deps, { workspaceId });
      expect(reads).toBe(0);
      const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
      expect(reads).toBe(1);
      const files = unzipSync(bytes);
      expect(new TextDecoder().decode(files["wiki/Streamed.md"])).toContain("photo.png");
      expect(files["wiki/photo.png"]).toEqual(png);
    } finally {
      blobs.get = get;
    }
  });
});

describe("a write decides on the page it reads locked in its own transaction", () => {
  test("every member write that read the page before a lock and commits after it is rejected with wiki.page_locked", async () => {
    const { workspaceId, ana, beto } = await team();
    // A live draft row, so publishing and discarding have something to write.
    const withDraft = async (title: string) => {
      const p = await beto.api.wiki.createWikiPage(workspaceId, { title, body: "Original.\n" });
      const row = await server.deps.db.query.knowledgePages.findFirst({
        where: (t, { and, eq }) => and(eq(t.workspaceId, workspaceId), eq(t.slug, p.slug)),
      });
      if (!row) throw new Error("page");
      const state = Y.encodeStateAsUpdate((await wikiMarkdown()).toYDoc("Original.\n"));
      await server.deps.db
        .insert(schema.wikiPageDocs)
        .values({ pageId: row.id, state: Buffer.from(state).toString("base64"), parentVersion: 1 });
      return p;
    };
    const writes: [string, (slug: string) => Promise<unknown>][] = [
      [
        "save",
        (slug) => beto.api.wiki.replaceWikiPage(workspaceId, slug, { body: "AFTER LOCK", parentVersion: 1 }),
      ],
      [
        "meta",
        (slug) => beto.api.wiki.updateWikiPageMeta(workspaceId, slug, { parentVersion: 1, tags: ["after"] }),
      ],
      ["rename", (slug) => beto.api.wiki.renameWikiPage(workspaceId, slug, `${slug} after lock`)],
      ["move", (slug) => beto.api.wiki.moveWikiPage(workspaceId, slug, "after-lock")],
      ["restore", (slug) => beto.api.wiki.restoreWikiPageVersion(workspaceId, slug, 1, 1)],
      ["trash", (slug) => beto.api.wiki.deleteWikiPage(workspaceId, slug)],
      ["publish", (slug) => beto.api.wiki.publishWikiPageDraft(workspaceId, slug, true)],
      ["discard", (slug) => beto.api.wiki.deleteWikiPageDraft(workspaceId, slug)],
    ];
    const outcomes: string[] = [];
    for (const [what, write] of writes) {
      const p = await withDraft(`Locked ${what}`);
      const hold = holdNextTransaction(server);
      const pending = write(p.slug).then(
        () => "accepted",
        (e: { status?: number; code?: string }) => `${e.status} ${e.code}`,
      );
      await hold.started;
      await ana.api.wiki.lockWikiPage(workspaceId, p.slug, true);
      hold.release();
      outcomes.push(`${what}: ${await pending}`);
      const now = await ana.api.wiki.getWikiPage(workspaceId, p.slug);
      expect([what, now.version, now.body, now.folder, now.title, now.tags]).toEqual([
        what,
        1,
        "Original.\n",
        "",
        `Locked ${what}`,
        [],
      ]);
    }
    expect(outcomes).toEqual(writes.map(([what]) => `${what}: 403 wiki.page_locked`));
  });

  for (const operation of ["create", "import", "properties"] as const)
    test(`a removed member cannot commit ${operation} after passing the request guard`, async () => {
      const { workspaceId, ana, beto } = await team();
      const hold = holdNextTransaction(server);
      const pending = apiError(
        operation === "create"
          ? beto.api.wiki.createWikiPage(workspaceId, { title: "After removal" })
          : operation === "import"
            ? beto.api.wiki.importWiki(workspaceId, {
                files: [{ path: "After removal.md", text: "---\nscore: 10\n---\nbody" }],
              })
            : beto.api.wiki.setWikiProps(
                workspaceId,
                [{ id: "prop_score", name: "score", type: "number" }],
                0,
              ),
      );
      await hold.started;
      await server.deps.db
        .delete(schema.members)
        .where(and(eq(schema.members.workspaceId, workspaceId), eq(schema.members.userId, beto.user.id)));
      hold.release();
      expect((await pending).status).toBe(403);
      expect(await ana.api.wiki.listWikiPages(workspaceId)).toEqual([]);
      expect((await ana.api.wiki.listWikiProps(workspaceId)).defs).toEqual([]);
    });

  test("restoring from the trash while an admin deletes for good: the restore finds nothing and the page stays gone", async () => {
    const { workspaceId, ana, beto } = await team();
    const p = await beto.api.wiki.createWikiPage(workspaceId, { title: "Restore race", body: "x" });
    await beto.api.wiki.deleteWikiPage(workspaceId, p.slug);
    const hold = holdNextTransaction(server);
    const restoring = beto.api.wiki.restoreWikiTrash(workspaceId, p.slug).then(
      () => "accepted",
      (e: { status?: number }) => String(e.status),
    );
    await hold.started;
    await ana.api.wiki.deleteWikiTrash(workspaceId, p.slug);
    hold.release();
    expect(await restoring).toBe("404");
    expect((await apiError(ana.api.wiki.getWikiPage(workspaceId, p.slug))).status).toBe(404);
    expect(await ana.api.wiki.getWikiTrash(workspaceId)).toEqual([]);
  });

  test("deleting for good from the trash while it is restored: the delete finds nothing and the page is back", async () => {
    const { workspaceId, ana, beto } = await team();
    const p = await beto.api.wiki.createWikiPage(workspaceId, { title: "Purge race", body: "x" });
    await beto.api.wiki.deleteWikiPage(workspaceId, p.slug);
    const hold = holdNextTransaction(server);
    const purging = ana.api.wiki.deleteWikiTrash(workspaceId, p.slug).then(
      () => "accepted",
      (e: { status?: number }) => String(e.status),
    );
    await hold.started;
    await beto.api.wiki.restoreWikiTrash(workspaceId, p.slug);
    hold.release();
    expect(await purging).toBe("404");
    expect((await ana.api.wiki.getWikiPage(workspaceId, p.slug)).body).toBe("x");
  });

  test("deleting for good from the trash while the daily tick deletes it: one of them does, the other finds nothing", async () => {
    const { workspaceId, ana } = await team();
    const p = await ana.api.wiki.createWikiPage(workspaceId, { title: "Tick race", body: "x" });
    await ana.api.wiki.deleteWikiPage(workspaceId, p.slug);
    const hold = holdNextTransaction(server);
    const purging = ana.api.wiki.deleteWikiTrash(workspaceId, p.slug).then(
      () => "accepted",
      (e: { status?: number }) => String(e.status),
    );
    await hold.started;
    skew = 31 * DAY;
    try {
      expect(await purgeWikiTrash(server.deps)).toBeGreaterThanOrEqual(1);
    } finally {
      skew = 0;
    }
    hold.release();
    expect(await purging).toBe("404");
    expect(await ana.api.wiki.getWikiTrash(workspaceId)).toEqual([]);
  });

  test("an admin demoted between the check and the commit can't lock any more", async () => {
    const { workspaceId, ana } = await team();
    const carla = withApi(await memberOf(server, workspaceId, "Carla", email("carla"), "admin"));
    const p = await ana.api.wiki.createWikiPage(workspaceId, { title: "Demote race", body: "x" });
    const hold = holdNextTransaction(server);
    const pending = carla.api.wiki.lockWikiPage(workspaceId, p.slug, true).then(
      () => "accepted",
      (e: { status?: number }) => String(e.status),
    );
    await hold.started;
    await server.deps.db
      .update(schema.members)
      .set({ role: "member" })
      .where(and(eq(schema.members.workspaceId, workspaceId), eq(schema.members.userId, carla.user.id)));
    hold.release();
    expect(await pending).toBe("403");
    expect((await ana.api.wiki.getWikiPage(workspaceId, p.slug)).locked).toBe(false);
  });
});

const UNLOCKED = process.env.VANR_TEST_WIKI_UNLOCKED === "1";
const FOR_UPDATE = process.env.VANR_TEST_WIKI_FOR_UPDATE === "1";

type RowRead = typeof pageLock.row;
type Tx = Parameters<RowRead>[0];
/** The page read with no row lock at all (a double of `pageLock.row`). */
const unlockedRead: RowRead = async (tx: Tx, id: string) => {
  const [row] = await tx.select().from(schema.knowledgePages).where(eq(schema.knowledgePages.id, id));
  return row ?? null;
};
/** The page read with the old FOR UPDATE, which conflicts with the key share a new link row takes. */
const forUpdateRead: RowRead = async (tx: Tx, id: string) => {
  const [row] = await tx
    .select()
    .from(schema.knowledgePages)
    .where(eq(schema.knowledgePages.id, id))
    .for("update");
  return row ?? null;
};

/** A row read whose first call holds its transaction, right after the read, until `release`. */
function holdFirstRead(read: RowRead) {
  let reached!: () => void;
  let release!: () => void;
  const reachedP = new Promise<void>((r) => {
    reached = r;
  });
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let held = false;
  const row: RowRead = async (tx, id) => {
    const found = await read(tx, id);
    if (!held) {
      held = true;
      reached();
      await gate;
    }
    return found;
  };
  return { row, reached: reachedP, release };
}

/** Resolves once a session of this database waits for a lock; fails with `why` past a short deadline. */
async function waitingForLock(pg: RunningServer, why: string) {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const rows = await pg.deps.db.execute(
      sql`select pid from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()`,
    );
    if (Array.isArray(rows) && rows.length) return;
    if (Date.now() > deadline) throw new Error(why);
    await new Promise((r) => setTimeout(r, 20));
  }
}
const onPostgres = (name: string) => (TEST_POSTGRES_URL ? name : `${name} (skipped: ${NO_POSTGRES})`);

describe.skipIf(!TEST_POSTGRES_URL)(onPostgres("wiki saves on Postgres"), () => {
  test(
    "simultaneous saves on the same parent version, with real concurrent transactions: exactly one wins",
    async () => {
      const pg = await startTestServer({ env: { DATABASE_URL: await testDatabaseUrl("wiki") } });
      try {
        const ana = withApi(await signedIn(pg, "Ana", email("ana")));
        const { workspaceId } = await seedWorkspace(pg, ana, "Postgres");
        const page = await ana.api.wiki.createWikiPage(workspaceId, { title: "Race", body: "base" });
        const results = await Promise.allSettled(
          Array.from({ length: 8 }, (_, i) =>
            ana.api.wiki.replaceWikiPage(workspaceId, page.slug, { body: `edit ${i}`, parentVersion: 1 }),
          ),
        );
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        const now = await ana.api.wiki.getWikiPage(workspaceId, page.slug);
        expect(now.history.map((h) => h.version)).toEqual([2, 1]);
        // The trash and a save that land together: the page leaves the search either way.
        await Promise.allSettled([
          ana.api.wiki.replaceWikiPage(workspaceId, page.slug, { body: "plugh", parentVersion: 2 }),
          ana.api.wiki.deleteWikiPage(workspaceId, page.slug),
        ]);
        expect(await pg.deps.search.search({ workspaceId, userId: ana.user.id }, "plugh")).toEqual([]);
      } finally {
        await pg.stop();
      }
    },
    SERVER_TEST_MS,
  );
  test("a member's save, move or trash that comes while a lock holds the page waits for it and is then rejected", async () => {
    const url = await testDatabaseUrl("wikilock");
    const pg = await startTestServer({ env: { DATABASE_URL: url } });
    const locked = pageLock.row;
    try {
      const ana = withApi(await signedIn(pg, "Ana", email("ana")));
      const { workspaceId } = await seedWorkspace(pg, ana, "Postgres lock");
      const beto = withApi(await memberOf(pg, workspaceId, "Beto", email("beto")));
      // VANR_TEST_WIKI_UNLOCKED=1: the same read without the row lock (the CI runs it and expects a failure).
      const read: typeof locked = UNLOCKED ? unlockedRead : locked;
      const writes: [string, (slug: string) => Promise<unknown>][] = [
        [
          "save",
          (slug) =>
            beto.api.wiki.replaceWikiPage(workspaceId, slug, { body: "DURING LOCK", parentVersion: 1 }),
        ],
        ["move", (slug) => beto.api.wiki.moveWikiPage(workspaceId, slug, "during-lock")],
        ["trash", (slug) => beto.api.wiki.deleteWikiPage(workspaceId, slug)],
      ];
      const outcomes: string[] = [];
      const states: unknown[][] = [];
      for (const [what, write] of writes) {
        // Beto created it: the lock alone decides whether he may write it.
        const page = await beto.api.wiki.createWikiPage(workspaceId, {
          title: `Lock race ${what}`,
          body: "Original",
        });
        const hold = holdFirstRead(read);
        pageLock.row = hold.row;
        const locking = ana.api.wiki.lockWikiPage(workspaceId, page.slug, true);
        await hold.reached;
        const writing = write(page.slug).then(
          () => 200,
          (e: { status?: number }) => e.status ?? 0,
        );
        // Release the lock once the write waits for the page's row lock (or already ended without one).
        await Promise.race([writing, waitingForLock(pg, "the write never waited for the page's lock")]);
        hold.release();
        // The lock answers with the page as Ana reads it now: 404 when the unlocked run let the trash in.
        await locking.catch((e: { status?: number }) => {
          if (e.status !== 404) throw e;
        });
        outcomes.push(`${what} ${await writing}`);
        const now = await ana.api.wiki.getWikiPage(workspaceId, page.slug).catch(() => null);
        states.push([what, now?.locked, now?.body, now?.folder]);
      }
      // Each write read the page after the lock committed: rejected (unlocked, it read it before and wrote).
      expect(outcomes).toEqual(["save 403", "move 403", "trash 403"]);
      expect(states).toEqual(writes.map(([what]) => [what, true, "Original", ""]));
    } finally {
      pageLock.row = locked;
      await pg.stop();
    }
  }, 60_000);

  test("two saves that link to each other, interleaved, both commit (no deadlock between the row lock and the link's key share)", async () => {
    const url = await testDatabaseUrl("wikideadlock");
    const pg = await startTestServer({ env: { DATABASE_URL: url } });
    const lock = pageLock.row;
    try {
      const ana = withApi(await signedIn(pg, "Ana", email("ana")));
      const { workspaceId } = await seedWorkspace(pg, ana, "Postgres deadlock");
      const a = await ana.api.wiki.createWikiPage(workspaceId, { title: "Alpha", body: "a" });
      const b = await ana.api.wiki.createWikiPage(workspaceId, { title: "Beta", body: "b" });
      // VANR_TEST_WIKI_FOR_UPDATE=1: the old FOR UPDATE row lock (the CI runs it and expects the deadlock).
      const read: typeof lock = FOR_UPDATE ? forUpdateRead : lock;
      const hold = holdFirstRead(read);
      pageLock.row = hold.row;
      const outcome = (p: Promise<unknown>) =>
        p.then(
          () => "200",
          (e: { status?: number; code?: string }) => `${e.status} ${e.code}`,
        );
      // Alpha's save locks Alpha and holds; Beta's save locks Beta and links to Alpha meanwhile.
      const savingA = outcome(
        ana.api.wiki.replaceWikiPage(workspaceId, a.slug, { body: "see [[Beta]]", parentVersion: 1 }),
      );
      await hold.reached;
      const savingB = outcome(
        ana.api.wiki.replaceWikiPage(workspaceId, b.slug, { body: "see [[Alpha]]", parentVersion: 1 }),
      );
      await Promise.race([savingB, waitingForLock(pg, "Beta's save neither ended nor waited")]);
      hold.release();
      expect([await savingA, await savingB]).toEqual(["200", "200"]);
      const panel = await ana.api.wiki.getWikiPagePanel(workspaceId, a.slug);
      expect(panel.inboundLinks.map((l) => l.slug)).toEqual([b.slug]);
    } finally {
      pageLock.row = lock;
      await pg.stop();
    }
  }, 60_000);
});

const MEMBER_UNLOCKED = process.env.VANR_TEST_WIKI_MEMBER_UNLOCKED === "1";

describe.skipIf(!TEST_POSTGRES_URL)(onPostgres("wiki attachments on Postgres"), () => {
  test("a removal that comes while an attachment is written waits for it: the attachment committed while a member", async () => {
    const pg = await startTestServer({ env: { DATABASE_URL: await testDatabaseUrl("wikiattach") } });
    const locked = memberLock.role;
    try {
      const ana = withApi(await signedIn(pg, "Ana", email("ana")));
      const { workspaceId } = await seedWorkspace(pg, ana, "Postgres attachments");
      const beto = withApi(await memberOf(pg, workspaceId, "Beto", email("beto")));
      // VANR_TEST_WIKI_MEMBER_UNLOCKED=1: the membership read without its lock (the CI expects a failure).
      const read: typeof locked = MEMBER_UNLOCKED
        ? async (tx, ws, userId) => {
            const [m] = await tx
              .select({ role: schema.members.role })
              .from(schema.members)
              .where(and(eq(schema.members.workspaceId, ws), eq(schema.members.userId, userId)));
            return m?.role ?? null;
          }
        : locked;
      // The attachment's transaction is held right after it read the membership.
      let reached!: () => void;
      let release!: () => void;
      const reachedP = new Promise<void>((r) => {
        reached = r;
      });
      const gate = new Promise<void>((r) => {
        release = r;
      });
      let held = false;
      memberLock.role = async (tx, ws, userId) => {
        const role = await read(tx, ws, userId);
        if (!held) {
          held = true;
          reached();
          await gate;
        }
        return role;
      };
      const importing = beto.api.wiki.importWikiVault(workspaceId, {
        file: new Blob([zipSync({ "photo.png": PNG })]),
        fileName: "p.zip",
      });
      await reachedP;
      const removing = removeMember(pg, workspaceId, beto.user.id);
      // With the lock the removal waits for the attachment's transaction; without it, it ends at once.
      const first = await Promise.race([
        removing.then(() => "the removal ended before the attachment"),
        waitingForLock(pg, "the removal neither ended nor waited").then(
          () => "the removal waited for the attachment",
        ),
      ]);
      release();
      const r = await importing;
      await removing;
      expect(first).toBe("the removal waited for the attachment");
      expect(r.attachments).toBe(1);
    } finally {
      memberLock.role = locked;
      await pg.stop();
    }
  }, 60_000);
});

describe.skipIf(!TEST_POSTGRES_URL)(onPostgres("wiki hierarchy moves on Postgres"), () => {
  test("concurrent opposite moves wait on the workspace advisory lock and never close a cycle", async () => {
    const pg = await startTestServer({ env: { DATABASE_URL: await testDatabaseUrl("wikimove") } });
    const originalRow = pageLock.row;
    try {
      const ana = withApi(await signedIn(pg, "Ana", email("ana")));
      const { workspaceId } = await seedWorkspace(pg, ana, "Postgres Move");

      // 1. Deterministic interleaving: hold A -> B after acquiring the workspace advisory lock and row lock,
      // verify B -> A waits on the advisory lock, then release and verify B -> A fails with wiki.move.cycle.
      const a = await ana.api.wiki.createWikiPage(workspaceId, { title: "Lock A", body: "a" });
      const b = await ana.api.wiki.createWikiPage(workspaceId, { title: "Lock B", body: "b" });
      const hold = holdFirstRead(originalRow);
      pageLock.row = hold.row;
      const moveA = ana.api.wiki.moveWikiPage(workspaceId, a.slug, { parentId: b.id });
      await hold.reached;
      const moveB = ana.api.wiki.moveWikiPage(workspaceId, b.slug, { parentId: a.id }).then(
        () => ({ status: 200, code: "ok" }),
        (e: { status?: number; code?: string }) => ({ status: e.status ?? 0, code: e.code ?? "" }),
      );
      await waitingForLock(pg, "concurrent hierarchy move never waited on pg_advisory_xact_lock");
      hold.release();
      expect((await moveA).parentId).toBe(b.id);
      expect(await moveB).toEqual({ status: 400, code: "wiki.move.cycle" });
      pageLock.row = originalRow;

      const pairRows = await pg.deps.db
        .select({ id: schema.knowledgePages.id, parentId: schema.knowledgePages.parentId })
        .from(schema.knowledgePages)
        .where(eq(schema.knowledgePages.workspaceId, workspaceId));
      const byId = new Map(pairRows.map((r) => [r.id, r.parentId]));
      expect(byId.get(a.id as string)).toBe(b.id as string);
      expect(byId.get(b.id as string)).toBeNull();

      // 2. Parallel Promise.all bursts (2-way A <-> B and 3-way X -> Y -> Z -> X): never closes a cycle.
      for (let i = 0; i < 6; i++) {
        const p1 = await ana.api.wiki.createWikiPage(workspaceId, { title: `Race ${i} A`, body: "1" });
        const p2 = await ana.api.wiki.createWikiPage(workspaceId, { title: `Race ${i} B`, body: "2" });
        const settled = await Promise.allSettled([
          ana.api.wiki.moveWikiPage(workspaceId, p1.slug, { parentId: p2.id }),
          ana.api.wiki.moveWikiPage(workspaceId, p2.slug, { parentId: p1.id }),
        ]);
        const okCount = settled.filter((r) => r.status === "fulfilled").length;
        const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === "rejected");
        expect(okCount).toBe(1);
        expect(rejected).toHaveLength(1);
        const reason = rejected[0]?.reason as { status?: number; code?: string } | undefined;
        expect(reason?.status).toBe(400);
        expect(reason?.code).toBe("wiki.move.cycle");
      }

      const x = await ana.api.wiki.createWikiPage(workspaceId, { title: "Tri X", body: "x" });
      const y = await ana.api.wiki.createWikiPage(workspaceId, { title: "Tri Y", body: "y" });
      const z = await ana.api.wiki.createWikiPage(workspaceId, { title: "Tri Z", body: "z" });
      const tri = await Promise.allSettled([
        ana.api.wiki.moveWikiPage(workspaceId, x.slug, { parentId: y.id }),
        ana.api.wiki.moveWikiPage(workspaceId, y.slug, { parentId: z.id }),
        ana.api.wiki.moveWikiPage(workspaceId, z.slug, { parentId: x.id }),
      ]);
      expect(tri.filter((r) => r.status === "fulfilled")).toHaveLength(2);
      const triRej = tri.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      expect(triRej).toHaveLength(1);
      const triReason = triRej[0]?.reason as { status?: number; code?: string } | undefined;
      expect(triReason?.code).toBe("wiki.move.cycle");

      // Verify the entire workspace parent graph in Postgres is strictly acyclic.
      const allRows = await pg.deps.db
        .select({ id: schema.knowledgePages.id, parentId: schema.knowledgePages.parentId })
        .from(schema.knowledgePages)
        .where(eq(schema.knowledgePages.workspaceId, workspaceId));
      const parentOf = new Map(allRows.map((r) => [r.id, r.parentId]));
      for (const r of allRows) {
        const seen = new Set<string>();
        let cur: string | null = r.id;
        while (cur !== null) {
          expect(seen.has(cur)).toBe(false);
          seen.add(cur);
          cur = parentOf.get(cur) ?? null;
        }
      }

      // 3. Interleave apply-template(A, B) with move(B, { parentId: A.id }) where A.id < B.id:
      // ascending ID lock order prevents deadlocks and both commit cleanly.
      const p1 = await ana.api.wiki.createWikiPage(workspaceId, { title: "Order P1", body: "" });
      const p2 = await ana.api.wiki.createWikiPage(workspaceId, { title: "Order P2", body: "" });
      const [low, highInit] = (p1.id as string) < (p2.id as string) ? [p1, p2] : [p2, p1];
      const high = await ana.api.wiki.replaceWikiPage(workspaceId, highInit.slug, {
        body: "Template body",
        parentVersion: 1,
      });
      const metaRes = await ana.browser.json(
        `/api/v1/workspaces/${workspaceId}/wiki/pages/${high.slug}/meta`,
        "PATCH",
        { parentVersion: high.version, isTemplate: true },
      );
      expect(metaRes.status).toBe(200);

      const tplHold = holdFirstRead(originalRow);
      pageLock.row = tplHold.row;
      const applying = ana.browser.json(
        `/api/v1/workspaces/${workspaceId}/wiki/pages/${low.slug}/apply-template`,
        "POST",
        { templateId: high.id },
      );
      await tplHold.reached;
      const movingHigh = ana.api.wiki.moveWikiPage(workspaceId, high.slug, { parentId: low.id });
      await waitingForLock(pg, "move(B -> A) never waited on A's row lock in ID order");
      tplHold.release();
      expect((await applying).status).toBe(200);
      expect((await movingHigh).parentId).toBe(low.id);
      expect((await ana.api.wiki.getWikiPage(workspaceId, low.slug)).body).toBe("Template body");
      pageLock.row = originalRow;

      // 4. Cross-workspace parentId never locks the foreign row (A3): editing a page in workspace B
      // completes immediately while a move in workspace A targeting it (with foreign.id < local.id) is paused.
      const otherWs = (await seedWorkspace(pg, ana, "Postgres Move Foreign")).workspaceId;
      const inWs1 = await ana.api.wiki.createWikiPage(workspaceId, { title: "Cross A", body: "a" });
      const inWs2 = await ana.api.wiki.createWikiPage(otherWs, { title: "Cross B", body: "b" });
      const [wsA, localPage, wsB, foreignPage] =
        (inWs1.id as string) > (inWs2.id as string)
          ? ([workspaceId, inWs1, otherWs, inWs2] as const)
          : ([otherWs, inWs2, workspaceId, inWs1] as const);
      const foreignHold = holdFirstRead(originalRow);
      pageLock.row = foreignHold.row;
      const badMove = ana.api.wiki.moveWikiPage(wsA, localPage.slug, { parentId: foreignPage.id }).then(
        () => 200,
        (e: { status?: number }) => e.status ?? 0,
      );
      await foreignHold.reached;
      const editedForeign = await ana.api.wiki.replaceWikiPage(wsB, foreignPage.slug, {
        body: "edited while cross-ws move paused",
        parentVersion: 1,
      });
      expect(editedForeign.version).toBe(2);
      foreignHold.release();
      expect(await badMove).toBe(404);
      pageLock.row = originalRow;

      // 5. Interleave importVault with expired trashed attachment purge (S3): files -> wiki_attachments
      // lock order completes with 0 deadlocks in both forced interleaving and parallel purgeTrash.
      const past = new Date(pg.deps.now().getTime() - 1000);
      const seedExpired = async (fileName: string) => {
        const created = (
          await createFile(pg.deps, {
            workspaceId,
            title: fileName,
            author: { type: "person", id: ana.user.id },
            file: { bytes: PNG, fileName, contentType: "image/png" },
          })
        ).row;
        await pg.deps.db.insert(schema.wikiAttachments).values({
          workspaceId,
          path: fileName,
          pathKey: fileName.toLowerCase(),
          fileId: created.id,
          createdAt: past,
        });
        await pg.deps.db
          .update(schema.files)
          .set({ deletedAt: past, expungeAt: past })
          .where(eq(schema.files.id, created.id));
        return created.id;
      };

      const forcedId = await seedExpired("forced-purge.png");
      let fileLocked!: () => void;
      const fileLockedP = new Promise<void>((r) => {
        fileLocked = r;
      });
      let proceedDelete!: () => void;
      const proceedDeleteP = new Promise<void>((r) => {
        proceedDelete = r;
      });
      const purgingTx = pg.deps.db.transaction(async (tx) => {
        await tx
          .select({ id: schema.files.id })
          .from(schema.files)
          .where(eq(schema.files.id, forcedId))
          .for("update");
        fileLocked();
        await proceedDeleteP;
        await tx.delete(schema.files).where(eq(schema.files.id, forcedId));
      });
      await fileLockedP;
      const importingForced = ana.api.wiki.importWikiVault(workspaceId, {
        file: new Blob([zipSync({ "forced-purge.png": PNG })]),
        fileName: "forced.zip",
      });
      await waitingForLock(pg, "importVault never waited on files FOR SHARE before locking wiki_attachments");
      proceedDelete();
      await purgingTx;
      expect((await importingForced).attachments).toBe(1);

      const batchNames = ["race-0.png", "race-1.png", "race-2.png", "race-3.png"];
      for (const name of batchNames) await seedExpired(name);
      const [impRes, purgedCount] = await Promise.all([
        ana.api.wiki.importWikiVault(workspaceId, {
          file: new Blob([zipSync(Object.fromEntries(batchNames.map((n) => [n, PNG])))]),
          fileName: "race.zip",
        }),
        purgeTrash(pg.deps),
      ]);
      expect(impRes.attachments).toBe(batchNames.length);
      expect(purgedCount).toBe(batchNames.length);
    } finally {
      pageLock.row = originalRow;
      await pg.stop();
    }
  }, 60_000);
});

describe("links that resolve through folders and alternate titles, and the rename's answer", () => {
  async function pair() {
    const ana = await signedIn(server, "Ana", email("ana"));
    const { workspaceId, general } = await seedWorkspace(server, ana, "Review");
    const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
    return { workspaceId, general, ana, beto, a: wikiApi(ana.browser), b: wikiApi(beto.browser) };
  }

  test("the rename names a linking page by its slug and title now, followed by id", async () => {
    const { workspaceId, a } = await pair();
    const target = await a.createWikiPage(workspaceId, { title: "Before", body: "main" });
    const linker = await a.createWikiPage(workspaceId, { title: "Linker", body: "[[Before]]" });
    const original = pageLock.row;
    // The linking page gets a new slug and title once the rename locks it.
    pageLock.row = async (tx, id) => {
      const row = await original(tx, id);
      if (row?.slug !== linker.slug) return row;
      const [moved] = await tx
        .update(schema.knowledgePages)
        .set({ slug: "new-linker", title: "New Linker" })
        .where(eq(schema.knowledgePages.id, id))
        .returning();
      return moved ?? null;
    };
    try {
      const renamed = await a.renameWikiPage(workspaceId, target.slug, "After");
      expect(renamed.relinked).toEqual({
        rewritten: [{ slug: "new-linker", title: "New Linker" }],
        skipped: [],
      });
      expect((await a.getWikiPage(workspaceId, "new-linker")).body).toBe("[[After]]");
    } finally {
      pageLock.row = original;
    }
  });

  test("a refused alias save after the rename still answers the committed rename", async () => {
    const { workspaceId, a } = await pair();
    const target = await a.createWikiPage(workspaceId, { title: "Sun", body: "main" });
    const text = "[[Sun]]";
    const linker = await a.createWikiPage(workspaceId, {
      title: "Full",
      body: text + "a".repeat(MAX_BODY - text.length),
    });
    const original = pageLock.row;
    let reads = 0;
    // The second lock of the renamed page is the alias save: it is refused as a newer version.
    pageLock.row = async (tx, id) => {
      const row = await original(tx, id);
      if (row?.slug === target.slug && ++reads === 2)
        throw new HttpError(409, "wiki.stale_draft", "Someone saved a newer version");
      return row;
    };
    try {
      const response = await a.renameWikiPage(workspaceId, target.slug, "Sunrise");
      expect(reads).toBe(2);
      expect(response).toMatchObject({
        title: "Sunrise",
        altTitles: [],
        relinked: { rewritten: [], skipped: [{ slug: linker.slug, title: "Full" }] },
      });
      expect((await a.getWikiPage(workspaceId, target.slug)).title).toBe("Sunrise");
    } finally {
      pageLock.row = original;
    }
  });

  test("folder-qualified links to a shared title and to alternate titles follow the reader's access", async () => {
    const { workspaceId, a, b } = await pair();
    const page = (title: string, folder: string, altTitles: string[] = []) =>
      a.createWikiPage(workspaceId, { title, folder, body: "fixture", altTitles });
    const first = await page("Database", "Architecture");
    const second = await page("Database", "Operations");
    const third = await page("Postgres", "Data", ["Database"]);
    const secret = await page("Private DB", "Vault", ["Database"]);
    const restricted = await a.setWikiPageAccess(workspaceId, secret.slug, {
      kind: "private",
      userIds: [],
      agentIds: [],
    });
    const source = await a.createWikiPage(workspaceId, {
      title: "Links",
      body: "[[Database]] [[Architecture/Database]] [[Operations/Database]] [[Data/Database]] [[Vault/Database]] [[Elsewhere/Database]]",
    });
    const destinations = async (w: typeof a) =>
      (await w.getWikiPagePanel(workspaceId, source.slug)).outgoing.map((o) => o.page?.slug ?? null);
    expect(await destinations(a)).toEqual([
      first.slug,
      first.slug,
      second.slug,
      third.slug,
      restricted.slug,
      null,
    ]);
    expect(await destinations(b)).toEqual([first.slug, first.slug, second.slug, third.slug, null, null]);
    expect((await b.getWikiPagePanel(workspaceId, third.slug)).inboundLinks.map((o) => o.slug)).toEqual([
      source.slug,
    ]);
  });

  test("an alternate title with a slash, under the folder, resolves to the same page on the server as in the engine", async () => {
    const { workspaceId, a } = await pair();
    const alias = await a.createWikiPage(workspaceId, {
      title: "Postgres",
      folder: "Architecture",
      body: "correct",
      altTitles: ["Q3/Database"],
    });
    const other = await a.createWikiPage(workspaceId, { title: "Architecture Q3 Database", body: "wrong" });
    const link = "Architecture/Q3/Database";
    const source = await a.createWikiPage(workspaceId, { title: "Links", body: `[[${link}]]` });
    const engine = resolveTarget(link, [
      { slug: alias.slug, title: alias.title, folder: alias.folder, aliases: alias.altTitles },
      { slug: other.slug, title: other.title, folder: other.folder },
    ]);
    expect(engine?.slug).toBe(alias.slug);
    expect((await a.getWikiPagePanel(workspaceId, source.slug)).outgoing[0]?.page?.slug).toBe(alias.slug);
  });

  test("a message's search text has the link, not a restricted page's content", async () => {
    const { workspaceId, general, ana, beto, a } = await pair();
    const secret = await a.createWikiPage(workspaceId, {
      title: "Restricted Wiki",
      body: "hippopotamuskumquat",
    });
    const restricted = await a.setWikiPageAccess(workspaceId, secret.slug, {
      kind: "private",
      userIds: [],
      agentIds: [],
    });
    const row = await pageBySlug(server.deps.db, { workspaceId, userId: ana.user.id }, restricted.slug);
    await reindex(server.deps, { kind: "wiki", id: row.id });
    const channel = await channelInWorkspace(server.deps.db, workspaceId, general);
    if (!channel) throw new Error("missing channel");
    const { message } = await postMessage(server.deps, {
      workspaceId,
      channel,
      author: { type: "person", id: ana.user.id },
      body: "antelope [[Restricted Wiki]]",
      clientId: null,
      threadId: null,
      replyTo: null,
    });
    const search = (who: Person, q: string) =>
      server.deps.search.search({ workspaceId, userId: who.user.id }, q);
    // The link's text is in the message's index (a term only the link has, past the page Beto doesn't read).
    expect((await search(beto, "Restricted")).map((h) => h.source)).toEqual([
      { kind: "message", id: message.id },
    ]);
    expect((await search(beto, "antelope")).map((h) => h.source)).toContainEqual({
      kind: "message",
      id: message.id,
    });
    expect(await search(beto, "hippopotamuskumquat")).toEqual([]);
    expect((await search(ana, "hippopotamuskumquat")).map((h) => h.source)).toContainEqual({
      kind: "wiki",
      id: row.id,
    });
  });

  test("a link written only with the folder finds the page by its alternate title", async () => {
    const { workspaceId, a } = await pair();
    const alias = await a.createWikiPage(workspaceId, {
      title: "Postgres",
      folder: "Architecture",
      body: "fixture",
      altTitles: ["Database"],
    });
    const source = await a.createWikiPage(workspaceId, { title: "Links", body: "[[Architecture/Database]]" });
    expect((await a.getWikiPagePanel(workspaceId, source.slug)).outgoing[0]?.page?.slug).toBe(alias.slug);
  });

  test("a link full of slashes saves without growing the candidate query", async () => {
    const { workspaceId, a } = await pair();
    // 20,000 "/" in one target: only the ends that can be a title are looked for.
    const body = `[[${"a/".repeat(20_000)}Name]]`;
    const started = performance.now();
    const page = await a.createWikiPage(workspaceId, { title: "Slashes", body });
    expect(performance.now() - started).toBeLessThan(5_000);
    expect((await a.getWikiPagePanel(workspaceId, page.slug)).outgoing[0]?.state).toBe("missing");
  });

  test("adding an alternate title re-resolves a stored folder-qualified link", async () => {
    const { workspaceId, a } = await pair();
    const alias = await a.createWikiPage(workspaceId, {
      title: "Postgres",
      folder: "Architecture",
      body: "fixture",
    });
    const source = await a.createWikiPage(workspaceId, { title: "Links", body: "[[Architecture/Database]]" });
    expect((await a.getWikiPagePanel(workspaceId, source.slug)).outgoing[0]?.state).toBe("missing");
    await a.updateWikiPageMeta(workspaceId, alias.slug, {
      parentVersion: alias.version,
      altTitles: ["Database"],
    });
    expect((await a.getWikiPagePanel(workspaceId, source.slug)).outgoing[0]?.page?.slug).toBe(alias.slug);
  });
});

function countSql<T>(db: Db, fn: () => Promise<T>): Promise<{ result: T; queries: number }> {
  const client = (
    db as unknown as {
      $client: {
        query: (...args: unknown[]) => unknown;
        transaction: (
          cb: (tx: { query: (...args: unknown[]) => unknown }) => Promise<unknown>,
        ) => Promise<unknown>;
      };
    }
  ).$client;
  const origQuery = client.query.bind(client);
  const origTx = client.transaction.bind(client);
  let queries = 0;
  client.query = ((...args: unknown[]) => {
    queries++;
    return origQuery(...args);
  }) as typeof client.query;
  client.transaction = ((cb) =>
    origTx((tx) => {
      const origTxQuery = tx.query.bind(tx);
      tx.query = ((...args: unknown[]) => {
        queries++;
        return origTxQuery(...args);
      }) as typeof tx.query;
      return cb(tx);
    })) as typeof client.transaction;
  return fn().then(
    (result) => {
      client.query = origQuery;
      client.transaction = origTx;
      return { result, queries };
    },
    (err) => {
      client.query = origQuery;
      client.transaction = origTx;
      throw err;
    },
  );
}

describe("wiki read-path projections and batching (W3A-12)", () => {
  test(
    "excerptFromPrefix and listPageSummaries match excerptOf byte-for-byte on unclosed fences, comments, long aliases, and boundary lengths",
    async () => {
      const { workspaceId, ana } = await team();
      const cases: { title: string; body: string; expectFallback: boolean }[] = [
        {
          title: "Unclosed fence",
          body: `Intro before fence\n\`\`\`ts\n${"const x = 1;\n".repeat(200)}\`\`\`\nAfter code block`,
          expectFallback: true,
        },
        {
          title: "Unclosed comment",
          body: `Lead %%${"hidden comment ".repeat(180)}%% visible tail`,
          expectFallback: true,
        },
        {
          title: "Long link alias across boundary",
          body: `Start [[TargetPage|${"a".repeat(EXCERPT_PREFIX_LEN + 200)}]] end`,
          expectFallback: true,
        },
        {
          title: "Embed heading across boundary",
          body: `Start ![[EmbedTarget#${"h".repeat(EXCERPT_PREFIX_LEN + 100)}]] tail`,
          expectFallback: true,
        },
        {
          title: "Markup-heavy prefix under 160 chars",
          body: `${"#".repeat(EXCERPT_PREFIX_LEN - 20)} short text ${"more text ".repeat(40)}`,
          expectFallback: true,
        },
        {
          title: "Exact 160 chars plus trailing spaces past boundary (no ellipsis)",
          body: `${" ".repeat(EXCERPT_PREFIX_LEN - 160)}${"a".repeat(160)}${" ".repeat(50)}`,
          expectFallback: true,
        },
        {
          title: "Exact 160 chars plus one letter past boundary (with ellipsis)",
          body: `${" ".repeat(EXCERPT_PREFIX_LEN - 160)}${"a".repeat(160)}${" ".repeat(49)}z`,
          expectFallback: true,
        },
        {
          title: "Normal long prose (fast path, no fallback)",
          body: `${"Plain documentation sentence without unclosed blocks. ".repeat(60)}`,
          expectFallback: false,
        },
        {
          title: "Trailing backticks at boundary after 200 plain chars",
          body: `${"word ".repeat(50)}${" ".repeat(EXCERPT_PREFIX_LEN - 251)}\`\`\`code\`\`\``,
          expectFallback: false,
        },
        {
          title: "Astral emoji body under 2048 code points",
          body: `${"🚀".repeat(1200)} tail`,
          expectFallback: false,
        },
        {
          title: "Opaque mention redacted in excerpt",
          body: "Assigned to @(vanr:person:usr_secret_1) for @(vanr:issue:iss_private_99) review.",
          expectFallback: false,
        },
        {
          title: "Opaque mention split across prefix boundary",
          body: `${"#".repeat(EXCERPT_PREFIX_LEN - 10)}@(vanr:issue:iss_boundary_42) visible after mention`,
          expectFallback: true,
        },
      ];

      for (const c of cases) {
        if ([...c.body].length > EXCERPT_PREFIX_LEN) {
          const prefix = [...c.body].slice(0, EXCERPT_PREFIX_LEN + 1).join("");
          const fast = excerptFromPrefix(prefix);
          if (c.expectFallback) {
            expect(fast).toBeNull();
          } else {
            expect(fast).toBe(excerptOf(c.body));
          }
        }
        await ana.api.wiki.createWikiPage(workspaceId, { title: c.title, body: c.body });
      }

      // Track snapshot transactions: prefix read + fallback full-body read MUST share one snapshot.
      const origSnapshot = wikiRead.snapshot;
      let snapshots = 0;
      wikiRead.snapshot = ((db, fn) => {
        snapshots++;
        return origSnapshot(db, fn);
      }) as typeof wikiRead.snapshot;
      let summaries: Awaited<ReturnType<typeof listPageSummaries>>;
      try {
        summaries = await listPageSummaries(server.deps.db, { workspaceId, userId: ana.user.id });
      } finally {
        wikiRead.snapshot = origSnapshot;
      }
      expect(snapshots).toBe(1);

      const byTitle = new Map(summaries.map((s) => [s.title, s.excerpt]));
      for (const c of cases) {
        expect(byTitle.get(c.title)).toBe(excerptOf(c.body));
      }
      const redacted = byTitle.get("Opaque mention redacted in excerpt") ?? "";
      expect(redacted).toBe("Assigned to for review.");
      expect(redacted).not.toContain("vanr:");
      expect(redacted).not.toContain("usr_secret_1");
      expect(redacted).not.toContain("iss_private_99");
      expect(byTitle.get("Opaque mention split across prefix boundary")).toBe("visible after mention");

      // Deterministic fuzz across boundary-crossing tokens.
      const tokens = [
        "```",
        "``",
        "`",
        "%%",
        "%",
        "[[",
        "![[",
        "![",
        "[",
        "!",
        "]]",
        "]",
        "|",
        "#",
        "@(vanr:person:usr_1)",
        "@(vanr:issue:iss_99)",
        "@(vanr:",
        "alpha ",
        "beta ",
        "   ",
        "🚀",
      ];
      let seed = 0x51a7c3d1;
      const next = () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed;
      };
      for (let t = 0; t < 200; t++) {
        let body = "";
        while (body.length < EXCERPT_PREFIX_LEN + 200) {
          body += tokens[next() % tokens.length];
        }
        const prefix = [...body].slice(0, EXCERPT_PREFIX_LEN + 1).join("");
        const fast = excerptFromPrefix(prefix);
        const resolved = fast ?? excerptOf(body);
        expect(resolved).toBe(excerptOf(body));
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "GET /wiki/graph projects nodes and executes O(1) SQL queries",
    async () => {
      const { workspaceId, ana } = await team();
      const p1 = await ana.api.wiki.createWikiPage(workspaceId, {
        title: "Root",
        body: "Links to [[Mid]]",
      });
      const p2 = await ana.api.wiki.createWikiPage(workspaceId, {
        title: "Mid",
        body: "Links to [[Leaf]]",
      });
      const p3 = await ana.api.wiki.createWikiPage(workspaceId, {
        title: "Leaf",
        body: "End",
      });

      const local = await ana.api.wiki.getWikiGraph(workspaceId, { pageId: p1.slug, depth: 1 });
      expect(local.nodes.map((n) => n.slug).sort()).toEqual([p1.slug, p2.slug].sort());
      expect(local.edges).toEqual([{ from: p1.slug, to: p2.slug }]);

      const deeper = await ana.api.wiki.getWikiGraph(workspaceId, { pageId: p1.slug, depth: 2 });
      expect(deeper.nodes.map((n) => n.slug).sort()).toEqual([p1.slug, p2.slug, p3.slug].sort());

      const { result: nodes, queries } = await countSql(server.deps.db, () =>
        listPageNodes(server.deps.db, { workspaceId, userId: ana.user.id }),
      );
      expect(nodes).toHaveLength(3);
      expect(queries).toBe(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "GET /wiki/trash batches canPurge in O(1) SQL and matches requireDeleter across drafts, locks, and sectors",
    async () => {
      const { workspaceId, ana, beto } = await team();
      const now = new Date();

      // Two sectors: Beto is lead of secLead, member of secMember.
      const secLead = "sec_trash_lead";
      const secMember = "sec_trash_member";
      await server.deps.db.insert(schema.sectors).values([
        {
          id: secLead,
          workspaceId,
          name: "Lead Sector",
          slug: "lead-sector",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: secMember,
          workspaceId,
          name: "Member Sector",
          slug: "member-sector",
          createdAt: now,
          updatedAt: now,
        },
      ]);
      await server.deps.db.insert(schema.sectorMembers).values([
        { workspaceId, sectorId: secLead, userId: beto.user.id, role: "lead", createdAt: now },
        { workspaceId, sectorId: secMember, userId: beto.user.id, role: "member", createdAt: now },
      ]);

      const fixtures: {
        id: string;
        slug: string;
        title: string;
        creatorId: string;
        locked: boolean;
        docStatus: "draft" | "official" | "archived";
        sectorId: string | null;
      }[] = [
        {
          id: "wiki_tr_ana_draft",
          slug: "tr-ana-draft",
          title: "Ana Draft",
          creatorId: ana.user.id,
          locked: false,
          docStatus: "draft",
          sectorId: null,
        },
        {
          id: "wiki_tr_beto_draft",
          slug: "tr-beto-draft",
          title: "Beto Draft",
          creatorId: beto.user.id,
          locked: false,
          docStatus: "draft",
          sectorId: null,
        },
        {
          id: "wiki_tr_beto_locked",
          slug: "tr-beto-locked",
          title: "Beto Locked Draft",
          creatorId: beto.user.id,
          locked: true,
          docStatus: "draft",
          sectorId: null,
        },
        {
          id: "wiki_tr_ws_official",
          slug: "tr-ws-official",
          title: "Workspace Official",
          creatorId: beto.user.id,
          locked: false,
          docStatus: "official",
          sectorId: null,
        },
        {
          id: "wiki_tr_lead_official",
          slug: "tr-lead-official",
          title: "Lead Sector Official",
          creatorId: ana.user.id,
          locked: false,
          docStatus: "official",
          sectorId: secLead,
        },
        {
          id: "wiki_tr_lead_archived",
          slug: "tr-lead-archived",
          title: "Lead Sector Archived",
          creatorId: ana.user.id,
          locked: false,
          docStatus: "archived",
          sectorId: secLead,
        },
        {
          id: "wiki_tr_lead_locked_official",
          slug: "tr-lead-locked-official",
          title: "Lead Sector Locked Official",
          creatorId: ana.user.id,
          locked: true,
          docStatus: "official",
          sectorId: secLead,
        },
        {
          id: "wiki_tr_member_official",
          slug: "tr-member-official",
          title: "Member Sector Official",
          creatorId: beto.user.id,
          locked: false,
          docStatus: "official",
          sectorId: secMember,
        },
      ];
      // Add 24 extra trashed pages so N=32 proves O(1) SQL count.
      for (let i = 0; i < 24; i++) {
        fixtures.push({
          id: `wiki_tr_extra_${i}`,
          slug: `tr-extra-${i}`,
          title: `Extra ${i}`,
          creatorId: i % 2 === 0 ? ana.user.id : beto.user.id,
          locked: false,
          docStatus: "draft",
          sectorId: null,
        });
      }

      await server.deps.db.insert(schema.knowledgePages).values(
        fixtures.map((f) => ({
          id: f.id,
          workspaceId,
          slug: f.slug,
          title: f.title,
          folder: "",
          tags: [],
          aliases: [],
          props: {},
          body: "trashed body",
          version: 1,
          locked: f.locked,
          docStatus: f.docStatus,
          officialVersion: f.docStatus === "official" ? 1 : null,
          sectorId: f.sectorId,
          updatedBy: { type: "person" as const, id: f.creatorId },
          createdAt: now,
          updatedAt: now,
          deletedAt: now,
          deletedBy: { type: "person" as const, id: ana.user.id },
          expungeAt: new Date(now.getTime() + 30 * DAY),
        })),
      );
      await server.deps.db.insert(schema.pageRevisions).values(
        fixtures.map((f) => ({
          pageId: f.id,
          version: 1,
          title: f.title,
          body: "trashed body",
          props: {},
          author: { type: "person" as const, id: f.creatorId },
          note: null,
          createdAt: now,
        })),
      );

      // Check parity against requireDeleter() for every row, for both admin (Ana) and member (Beto).
      const rows = await server.deps.db
        .select()
        .from(schema.knowledgePages)
        .where(eq(schema.knowledgePages.workspaceId, workspaceId));
      const rowBySlug = new Map(rows.map((r) => [r.slug, r]));

      const { result: anaTrash, queries: anaQueries } = await countSql(server.deps.db, () =>
        ana.api.wiki.getWikiTrash(workspaceId),
      );
      const { result: betoTrash, queries: betoQueries } = await countSql(server.deps.db, () =>
        beto.api.wiki.getWikiTrash(workspaceId),
      );

      expect(anaTrash).toHaveLength(fixtures.length);
      expect(betoTrash).toHaveLength(fixtures.length);

      // O(1) SQL regardless of N=32 trashed pages (includes auth/member middleware queries).
      expect(anaQueries).toBeGreaterThanOrEqual(1);
      expect(anaQueries).toBeLessThanOrEqual(8);
      expect(betoQueries).toBeGreaterThanOrEqual(3);
      expect(betoQueries).toBeLessThanOrEqual(10);

      for (const item of anaTrash) {
        const row = rowBySlug.get(item.slug);
        if (!row) throw new Error(`missing row ${item.slug}`);
        const expected = await requireDeleter(server.deps.db, row, {
          workspaceId,
          userId: ana.user.id,
          role: "owner",
          handle: "ana",
        }).then(
          () => true,
          () => false,
        );
        expect(item.canPurge).toBe(expected);
      }

      const betoBySlug = new Map(betoTrash.map((p) => [p.slug, p.canPurge]));
      for (const item of betoTrash) {
        const row = rowBySlug.get(item.slug);
        if (!row) throw new Error(`missing row ${item.slug}`);
        const expected = await requireDeleter(server.deps.db, row, {
          workspaceId,
          userId: beto.user.id,
          role: "member",
          handle: "beto",
        }).then(
          () => true,
          () => false,
        );
        expect(item.canPurge).toBe(expected);
      }
      expect(betoBySlug.get("tr-ana-draft")).toBe(false);
      expect(betoBySlug.get("tr-beto-draft")).toBe(true);
      expect(betoBySlug.get("tr-beto-locked")).toBe(false);
      expect(betoBySlug.get("tr-ws-official")).toBe(false);
      expect(betoBySlug.get("tr-lead-official")).toBe(true);
      expect(betoBySlug.get("tr-lead-archived")).toBe(true);
      expect(betoBySlug.get("tr-lead-locked-official")).toBe(false);
      expect(betoBySlug.get("tr-member-official")).toBe(false);
    },
    SERVER_TEST_MS,
  );
});

describe("wiki hierarchy move and attachment ACL (#392 PR 2b)", () => {
  test("POST /move distinguishes omitted parentId/sortOrder from null, preserves folder, and enforces lock", async () => {
    const { workspaceId, ana, beto } = await team();
    const root = await ana.api.wiki.createWikiPage(workspaceId, { title: "Root", body: "root" });
    const parent = await ana.api.wiki.createWikiPage(workspaceId, { title: "Parent", body: "parent" });
    const child = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "Child",
      folder: "Docs",
      body: "child",
      parentId: parent.id,
      sortOrder: 10,
    });
    expect(child.folder).toBe("Docs");
    expect(child.parentId).toBe(parent.id);
    expect(child.sortOrder).toBe(10);

    // Changing only folder leaves parentId and sortOrder intact.
    const folderOnly = await ana.api.wiki.moveWikiPage(workspaceId, child.slug, { folder: "Guides" });
    expect(folderOnly.folder).toBe("Guides");
    expect(folderOnly.parentId).toBe(parent.id);
    expect(folderOnly.sortOrder).toBe(10);

    // Reordering sortOrder leaves folder and parentId intact.
    const reordered = await ana.api.wiki.moveWikiPage(workspaceId, child.slug, { sortOrder: 2.5 });
    expect(reordered.folder).toBe("Guides");
    expect(reordered.parentId).toBe(parent.id);
    expect(reordered.sortOrder).toBe(2.5);

    // Explicitly passing sortOrder: null clears sort_order without touching folder or parentId.
    const clearedOrder = await ana.api.wiki.moveWikiPage(workspaceId, child.slug, { sortOrder: null });
    expect(clearedOrder.folder).toBe("Guides");
    expect(clearedOrder.parentId).toBe(parent.id);
    expect(clearedOrder.sortOrder).toBeNull();

    // Explicitly passing parentId: null moves the page to root while preserving folder.
    const toRoot = await ana.api.wiki.moveWikiPage(workspaceId, child.slug, { parentId: null });
    expect(toRoot.folder).toBe("Guides");
    expect(toRoot.parentId).toBeNull();
    expect(toRoot.sortOrder).toBeNull();

    // Moving under another parent with sortOrder: 0 works and preserves folder.
    const nested = await ana.api.wiki.moveWikiPage(workspaceId, child.slug, {
      parentId: root.id,
      sortOrder: 0,
    });
    expect(nested.folder).toBe("Guides");
    expect(nested.parentId).toBe(root.id);
    expect(nested.sortOrder).toBe(0);

    // Empty body is rejected with 400; non-finite sortOrder is rejected by movePage.
    const emptyErr = await apiError(ana.api.wiki.moveWikiPage(workspaceId, child.slug, {}));
    expect(emptyErr.status).toBe(400);
    const childRow = await pageBySlug(server.deps.db, { workspaceId, userId: ana.user.id }, child.slug);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      let thrown: unknown;
      try {
        await movePage(server.deps, childRow, { type: "person", id: ana.user.id }, { sortOrder: bad });
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(HttpError);
      expect((thrown as HttpError).status).toBe(400);
      expect((thrown as HttpError).code).toBe("wiki.move.sort_order");
    }

    // Lock guard still blocks non-admin hierarchy moves and allows admin moves.
    await ana.api.wiki.lockWikiPage(workspaceId, child.slug, true);
    const lockErr = await apiError(
      beto.api.wiki.moveWikiPage(workspaceId, child.slug, { parentId: null, sortOrder: 1 }),
    );
    expect(lockErr.status).toBe(403);
    expect(lockErr.code).toBe("wiki.page_locked");
    const adminMoved = await ana.api.wiki.moveWikiPage(workspaceId, child.slug, { parentId: null });
    expect(adminMoved.parentId).toBeNull();
  });

  test("POST /move rejects self-cycles, indirect cycles (including hidden/trashed ancestors without leaking), and unreadable/trashed/foreign parents", async () => {
    const { workspaceId, ana, beto } = await team();
    const otherWs = (await seedWorkspace(server, ana, "OtherMoveWS")).workspaceId;

    const a = await ana.api.wiki.createWikiPage(workspaceId, { title: "Alpha", body: "a" });
    const b = await ana.api.wiki.createWikiPage(workspaceId, { title: "Beta", body: "b", parentId: a.id });
    const c = await ana.api.wiki.createWikiPage(workspaceId, { title: "Gamma", body: "c", parentId: b.id });

    // Self-cycle and indirect cycle rejected with 400 wiki.move.cycle.
    const selfErr = await apiError(ana.api.wiki.moveWikiPage(workspaceId, a.slug, { parentId: a.id }));
    expect(selfErr.status).toBe(400);
    expect(selfErr.code).toBe("wiki.move.cycle");
    const indirectErr = await apiError(ana.api.wiki.moveWikiPage(workspaceId, a.slug, { parentId: c.id }));
    expect(indirectErr.status).toBe(400);
    expect(indirectErr.code).toBe("wiki.move.cycle");

    // Indirect cycle through a RESTRICTED ancestor: Beto cannot read SecretMid, yet moving A under PublicLeaf
    // must fail with 400 wiki.move.cycle without leaking SecretMid's title or slug.
    const secretMid = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "SecretMidTitle",
      body: "top secret",
      parentId: a.id,
    });
    const secretMidRestricted = await ana.api.wiki.setWikiPageAccess(workspaceId, secretMid.slug, {
      kind: "private",
      userIds: [],
      agentIds: [],
    });
    const publicLeaf = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "PublicLeaf",
      body: "leaf",
      parentId: secretMidRestricted.id,
    });
    expect((await beto.api.wiki.getWikiPage(workspaceId, publicLeaf.slug)).parentId).toBeNull();

    // Direct move to restricted parent (even though it is a descendant of A) MUST return 404, not 400.
    const hiddenParentErr = await apiError(
      beto.api.wiki.moveWikiPage(workspaceId, a.slug, { parentId: secretMidRestricted.id }),
    );
    expect(hiddenParentErr.status).toBe(404);

    // Indirect move through hidden ancestor returns 400 wiki.move.cycle with no title/slug leak.
    const hiddenCycleErr = await apiError(
      beto.api.wiki.moveWikiPage(workspaceId, a.slug, { parentId: publicLeaf.id }),
    );
    expect(hiddenCycleErr.status).toBe(400);
    expect(hiddenCycleErr.code).toBe("wiki.move.cycle");
    expect(hiddenCycleErr.message).not.toContain("SecretMidTitle");
    expect(hiddenCycleErr.message).not.toContain(secretMidRestricted.slug);

    // Indirect cycle through a TRASHED ancestor: direct trashed parent returns 404; moving A under ActiveLeaf
    // whose DB parent is TrashedMid fails with 400 wiki.move.cycle without leaking TrashedMid's title or slug.
    const trashedMid = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "TrashedMidTitle",
      body: "trash me",
      parentId: a.id,
    });
    const activeLeaf = await ana.api.wiki.createWikiPage(workspaceId, {
      title: "ActiveLeaf",
      body: "still active",
      parentId: trashedMid.id,
    });
    await ana.api.wiki.deleteWikiPage(workspaceId, trashedMid.slug);
    expect((await ana.api.wiki.getWikiPage(workspaceId, activeLeaf.slug)).parentId).toBeNull();

    const trashedParentErr = await apiError(
      ana.api.wiki.moveWikiPage(workspaceId, a.slug, { parentId: trashedMid.id }),
    );
    expect(trashedParentErr.status).toBe(404);

    const trashedCycleErr = await apiError(
      ana.api.wiki.moveWikiPage(workspaceId, a.slug, { parentId: activeLeaf.id }),
    );
    expect(trashedCycleErr.status).toBe(400);
    expect(trashedCycleErr.code).toBe("wiki.move.cycle");
    expect(trashedCycleErr.message).not.toContain("TrashedMidTitle");
    expect(trashedCycleErr.message).not.toContain(trashedMid.slug);

    // Cross-workspace parent returns 404.
    const foreignParent = await ana.api.wiki.createWikiPage(otherWs, { title: "Foreign", body: "other" });
    const foreignErr = await apiError(
      ana.api.wiki.moveWikiPage(workspaceId, a.slug, { parentId: foreignParent.id }),
    );
    expect(foreignErr.status).toBe(404);

    // Person + agent intersection: agent acting for Ana cannot set parent to a page only Ana can read.
    const aRow = await pageBySlug(server.deps.db, { workspaceId, userId: ana.user.id }, a.slug);
    let intersectionErr: unknown;
    try {
      await movePage(
        server.deps,
        aRow,
        { type: "agent", id: "ag_no_access", actingFor: ana.user.id },
        { parentId: secretMidRestricted.id },
      );
    } catch (err) {
      intersectionErr = err;
    }
    expect(intersectionErr).toBeInstanceOf(HttpError);
    expect((intersectionErr as HttpError).status).toBe(404);
  });

  test("GET /wiki/attachments and GET /wiki/export filter private channel files and trashed files per reader (F5)", async () => {
    const { workspaceId, ana, beto } = await team();

    // Create a private channel that only Ana belongs to (Beto is not a member).
    const chRes = await ana.browser.json(`/api/v1/workspaces/${workspaceId}/channels`, "POST", {
      name: "exec-attachments",
      visibility: "private",
    });
    expect(chRes.status).toBe(201);
    const privChannel = (await chRes.json()) as { id: string };

    const openBytes = strToU8("OPEN-ATTACHMENT-PAYLOAD");
    const secretBytes = strToU8("SECRET-CHANNEL-ATTACHMENT-PAYLOAD");
    const trashedBytes = strToU8("TRASHED-ATTACHMENT-PAYLOAD");

    const openFile = (
      await createFile(server.deps, {
        workspaceId,
        title: "open.txt",
        author: { type: "person", id: ana.user.id },
        file: { bytes: openBytes, fileName: "open.txt", contentType: "text/plain" },
      })
    ).row;
    const secretFile = (
      await createFile(server.deps, {
        workspaceId,
        channelId: privChannel.id,
        title: "secret.txt",
        author: { type: "person", id: ana.user.id },
        file: { bytes: secretBytes, fileName: "secret.txt", contentType: "text/plain" },
      })
    ).row;
    const trashedFile = (
      await createFile(server.deps, {
        workspaceId,
        title: "deleted.txt",
        author: { type: "person", id: ana.user.id },
        file: { bytes: trashedBytes, fileName: "deleted.txt", contentType: "text/plain" },
      })
    ).row;

    // Link all three files in wiki_attachments, then soft-delete trashedFile.
    const now = server.deps.now();
    await server.deps.db.insert(schema.wikiAttachments).values([
      {
        workspaceId,
        path: "assets/open.txt",
        pathKey: "assets/open.txt",
        fileId: openFile.id,
        createdAt: now,
      },
      {
        workspaceId,
        path: "assets/secret.txt",
        pathKey: "assets/secret.txt",
        fileId: secretFile.id,
        createdAt: now,
      },
      {
        workspaceId,
        path: "assets/deleted.txt",
        pathKey: "assets/deleted.txt",
        fileId: trashedFile.id,
        createdAt: now,
      },
    ]);
    await server.deps.db
      .update(schema.files)
      .set({ deletedAt: now })
      .where(eq(schema.files.id, trashedFile.id));

    // GET /wiki/attachments: Ana sees open + secret (not trashed); Beto sees ONLY open.
    const anaAttachments = await ana.api.wiki.listWikiAttachments(workspaceId);
    expect(anaAttachments.map((a) => a.path)).toEqual(["assets/open.txt", "assets/secret.txt"]);
    const betoAttachments = await beto.api.wiki.listWikiAttachments(workspaceId);
    expect(betoAttachments.map((a) => a.path)).toEqual(["assets/open.txt"]);

    // GET /wiki/export (.zip): Ana gets open + secret (not trashed); Beto gets ONLY open (no secret name or bytes).
    const anaZipBytes = new Uint8Array(await (await ana.api.wiki.exportWiki(workspaceId)).arrayBuffer());
    const anaFiles = unzipSync(anaZipBytes);
    expect(Object.keys(anaFiles).sort()).toEqual(["wiki/assets/open.txt", "wiki/assets/secret.txt"]);
    expect(anaFiles["wiki/assets/open.txt"]).toEqual(openBytes);
    expect(anaFiles["wiki/assets/secret.txt"]).toEqual(secretBytes);

    const betoZipBytes = new Uint8Array(await (await beto.api.wiki.exportWiki(workspaceId)).arrayBuffer());
    const betoFiles = unzipSync(betoZipBytes);
    expect(Object.keys(betoFiles)).toEqual(["wiki/assets/open.txt"]);
    expect(betoFiles["wiki/assets/open.txt"]).toEqual(openBytes);
    const betoAllText = Object.values(betoFiles)
      .map((u) => new TextDecoder().decode(u))
      .join("\n");
    expect(betoAllText).not.toContain("SECRET-CHANNEL-ATTACHMENT-PAYLOAD");
    expect(betoAllText).not.toContain("TRASHED-ATTACHMENT-PAYLOAD");

    // Person + agent intersection: Ana is in privChannel, agent ag_outside is not -> secret.txt hidden from both.
    const intersectViewer = { workspaceId, userId: ana.user.id, agentId: "ag_outside" };
    expect((await attachmentsOf(server.deps, intersectViewer)).map((a) => a.path)).toEqual([
      "assets/open.txt",
    ]);
    const intersectZip = unzipSync(
      new Uint8Array(await new Response(await exportVault(server.deps, intersectViewer)).arrayBuffer()),
    );
    expect(Object.keys(intersectZip)).toEqual(["wiki/assets/open.txt"]);

    // Re-importing a vault with a path occupied by a private-channel attachment preserves the active
    // wiki_attachments fileId and creates no duplicate Drive file (A1).
    const driveFilesBefore = await server.deps.db
      .select({ id: schema.files.id })
      .from(schema.files)
      .where(eq(schema.files.workspaceId, workspaceId));
    const reimport = await beto.api.wiki.importWikiVault(workspaceId, {
      file: new Blob([zipSync({ "Vault/assets/secret.txt": strToU8("OVERWRITE-ATTEMPT") })]),
      fileName: "overwrite.zip",
    });
    expect(reimport.skipped).toBe(1);
    expect(reimport.attachments).toBe(0);
    const [secretLinkAfter] = await server.deps.db
      .select({ fileId: schema.wikiAttachments.fileId })
      .from(schema.wikiAttachments)
      .where(
        and(
          eq(schema.wikiAttachments.workspaceId, workspaceId),
          eq(schema.wikiAttachments.pathKey, "assets/secret.txt"),
        ),
      );
    expect(secretLinkAfter?.fileId).toBe(secretFile.id);
    const driveFilesAfter = await server.deps.db
      .select({ id: schema.files.id })
      .from(schema.files)
      .where(eq(schema.files.workspaceId, workspaceId));
    expect(driveFilesAfter).toHaveLength(driveFilesBefore.length);

    // Streaming revocation guard: if secretFile is trashed after exportVault opens and before stream is read,
    // its bytes are never included in the zip.
    const lazyStream = await exportVault(server.deps, { workspaceId, userId: ana.user.id });
    await server.deps.db
      .update(schema.files)
      .set({ deletedAt: server.deps.now() })
      .where(eq(schema.files.id, secretFile.id));
    const lazyZip = unzipSync(new Uint8Array(await new Response(lazyStream).arrayBuffer()));
    expect(Object.keys(lazyZip)).toEqual(["wiki/assets/open.txt"]);
  });
});

// The text scans that replaced expressions which backtracked: the old code is the oracle on small texts.
const TOKENS = ["```", "~~~", "\n", "\n\n", "# h\n", "[[", "]]", "![[", "]", "|", "#", "%%", "`", "a b", " "];
function randomTexts(count: number, seed = 5): string[] {
  let s = seed;
  const next = () => {
    s = (s * 1103515245 + 12345) % 2 ** 31;
    return s;
  };
  return Array.from({ length: count }, () => {
    let t = "";
    const len = next() % 30;
    for (let i = 0; i < len; i++) t += TOKENS[next() % TOKENS.length];
    return t;
  });
}

function oldExcerpt(body: string): string {
  const plain = body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/%%[\s\S]*?%%/g, " ")
    .replace(/!?\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]/g, "$1")
    .replace(/[#>*_`~[\]()!-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > 160 ? `${plain.slice(0, 159)}…` : plain;
}

describe("linear scans of a page's text", () => {
  test("the excerpt comes out as with the old expressions", () => {
    for (const body of randomTexts(10_000)) {
      expect([body, excerptOf(body)]).toEqual([body, oldExcerpt(body)]);
    }
  });

  test("the worst texts at the page's maximum size take a few milliseconds", () => {
    const N = 500_000;
    const worst = {
      openLinks: `${"[[a".repeat(N / 3 - 1)}[[`,
      bangs: "![[".repeat(N / 3),
      fences: "```\n```\n\n".repeat(N / 9),
      backticks: "`".repeat(N),
    };
    for (const [name, body] of Object.entries(worst)) {
      const started = performance.now();
      excerptOf(body);
      expect([name, performance.now() - started < 1_000]).toEqual([name, true]);
    }
  });
});
