// Where a wiki page stands as the workspace's knowledge: its scope (the workspace or a sector), its kind, its
// status, the promotion's check with each way out of its findings, and the premises watched against a Base.
// The fake server keeps none of the document fields, the check, the promotion, sectors or watchers: this file
// answers those, over the fake's own page reads and writes.
import { beforeEach, describe, expect, test } from "bun:test";
import { Editor as Milkdown, parserCtx } from "@milkdown/kit/core";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { WikiPromotionReport } from "@vanr/client";
import type { KnowledgeWatcher, Sector, SectorMember, WikiDraft } from "@vanr/contract";
import { configureWikiMarkdown, wikiMarkdownPlugins } from "@vanr/engine/wiki/milkdown";
import { prosemirrorToYXmlFragment } from "y-prosemirror";
import * as Y from "yjs";
import type { FakeServer } from "../../../../dev/fake-server.ts";
import { chooseOption, newServer, renderApp } from "../../../../test/app.tsx";
import { FakeCollabSocket, seedBlocks } from "../../../../test/live-socket.ts";

const PAGE = "/workspace/workspace_birchwood/wiki/press-checklist";
type App = Awaited<ReturnType<typeof renderApp>>;

const sector = (id: string, name: string): Sector => ({
  id,
  name,
  slug: id,
  description: "",
  executionProfile: {},
  status: "active",
  archivedAt: null,
  budgetPerMonthUsd: null,
  createdAt: "2026-11-01T10:00:00.000Z",
  updatedAt: "2026-11-01T10:00:00.000Z",
  pausedAt: null,
  pausedReason: null,
  policy: {} as Sector["policy"],
});
const SECTORS = [sector("sec_ops", "Operations"), sector("sec_sales", "Sales")];

const HASH = "a".repeat(64);

const report = (over: Partial<WikiPromotionReport> = {}): WikiPromotionReport => ({
  pageId: "kp_press",
  version: 2,
  document: { docKind: "policy", sectorId: null, policySpec: null },
  brokenLinks: [],
  contradictions: [],
  neighbors: [{ slug: "ink-suppliers", title: "Ink suppliers", docKind: "doc", sectorId: null }],
  impactedProcesses: [],
  impactedBases: [],
  modelChecked: true,
  uncheckedNeighbors: 0,
  officialSnapshot: "snap",
  reportHash: HASH,
  outOfBudget: false,
  testModel: false,
  ...over,
});
const CONFLICT = report({
  contradictions: [
    {
      page: { slug: "ink-suppliers", title: "Ink suppliers", version: 1 },
      summary: "Ink suppliers says rollers are cleaned weekly; this page says daily.",
    },
  ],
  impactedProcesses: [{ id: "prc_print", name: "Print run", sectorId: "sec_ops", status: "active" }],
});

type Call = { verb: string; path: string; body: Record<string, unknown> };
type Answer = { status?: number; body: unknown };
type Options = {
  meta?: { docKind?: string; docStatus?: string; officialVersion?: number | null; sectorId?: string | null };
  /** Overrides the page version returned by `GET /wiki/pages/press-checklist` (for preflight mismatch tests). */
  version?: number;
  /** Overrides the page Markdown body returned by `GET /wiki/pages/press-checklist`. */
  body?: string;
  /** The page's shared draft as the server reads it. */
  draft?: WikiDraft;
  /** Members of the sectors: each sector's list holds its own. */
  members?: SectorMember[];
  check?: () => WikiPromotionReport;
  /** Whether the nth check (from 1) fails. */
  checkFails?: (n: number) => boolean;
  /** The first write of the page's fields answers that someone saved in between. */
  metaConflict?: boolean;
  /** The promotion's answer; `page` reads the page as it is now (for a promoted outcome). */
  promote?: (body: Record<string, unknown>, page: () => Promise<unknown>) => Answer;
  watchers?: KnowledgeWatcher[];
  watcherValue?: number;
  /** The page's live document syncs over a socket that speaks the server's protocol. */
  live?: boolean;
};

/** Answers what the fake server doesn't keep, and records each such call. */
function governed(server: FakeServer, options: Options = {}) {
  const meta = {
    docKind: "doc",
    docStatus: "draft",
    officialVersion: options.meta?.docStatus === "official" ? (options.version ?? 2) : null,
    sectorId: null as string | null,
    ...options.meta,
  };
  const watchers = [...(options.watchers ?? [])];
  const calls: Call[] = [];
  let checks = 0;
  let conflicted = false;
  const original = server.fetch.bind(server);
  server.fetch = (jar) => {
    const inner = original(jar);
    const readPage = async (url: string) => {
      const res = await inner(url, { method: "GET" });
      return {
        ...((await res.json()) as object),
        ...meta,
        ...(options.version !== undefined && { version: options.version }),
        ...(options.body !== undefined && { body: options.body }),
        ...(options.draft && { draft: options.draft }),
      };
    };
    return async (url, init) => {
      const target = new URL(url, "https://vanr.test");
      const path = target.pathname.replace("/api/v1/workspaces/workspace_birchwood", "");
      const verb = (init.method ?? "GET").toUpperCase();
      const body =
        typeof init.body === "string" && init.body !== ""
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      const json = (answer: Answer) => Response.json(answer.body, { status: answer.status ?? 200 });
      const record = () => calls.push({ verb, path, body });
      const pageUrl = target.href.replace(/\/(meta|promote|promotion\/check)$/, "");
      if (verb === "GET" && path === "/wiki/pages/press-checklist")
        return json({ body: await readPage(target.href) });
      if (verb === "PATCH" && path === "/wiki/pages/press-checklist/meta") {
        record();
        if (options.metaConflict && !conflicted) {
          conflicted = true;
          return json({
            status: 409,
            body: { error: { code: "wiki.version_conflict", message: "Someone saved a newer version" } },
          });
        }
        const res = await inner(url, init);
        if (!res.ok) return res;
        for (const key of ["docKind", "docStatus", "sectorId"] as const)
          if (key in body) Object.assign(meta, { [key]: body[key] });
        if (body.docStatus === "draft" || body.docStatus === "archived") meta.officialVersion = null;
        return json({ body: await readPage(pageUrl) });
      }
      if (verb === "GET" && path === "/sectors") return json({ body: { sectors: SECTORS } });
      if (verb === "GET" && /^\/sectors\/[^/]+\/members$/.test(path)) {
        const sectorId = path.split("/")[2];
        return json({
          body: { members: (options.members ?? []).filter((member) => member.sectorId === sectorId) },
        });
      }
      if (verb === "POST" && path === "/wiki/pages/press-checklist/promotion/check") {
        record();
        checks += 1;
        if (options.checkFails?.(checks))
          return json({ status: 500, body: { error: { code: "internal", message: "down" } } });
        return json({ body: (options.check ?? (() => report()))() });
      }
      if (verb === "POST" && path === "/wiki/pages/press-checklist/promote") {
        record();
        const answer = (options.promote ?? ((): Answer => ({ body: { outcome: "cancelled" } })))(
          body,
          async () => {
            meta.docStatus = "official";
            meta.officialVersion = options.version ?? 2;
            return readPage(pageUrl);
          },
        );
        return json({
          body: await Promise.resolve(answer.body),
          ...(answer.status && { status: answer.status }),
        });
      }
      if (path.startsWith("/wiki/watchers")) {
        record();
        const id = path.split("/")[3];
        const watcher = watchers.find((each) => each.id === id);
        if (verb === "GET") return json({ body: { watchers } });
        if (verb === "POST" && id === undefined) {
          const made: KnowledgeWatcher = {
            id: `kw_${watchers.length + 1}`,
            name: String(body.name),
            databaseId: String(body.databaseId),
            pageId: "kp_press",
            sectorId: null,
            query: body.query as Record<string, unknown>,
            assertion: body.assertion as Record<string, unknown>,
            status: "active",
            fireCount: 0,
            lastCheckedAt: null,
            lastFiredAt: null,
            createdAt: "2026-11-14T12:00:00.000Z",
            updatedAt: "2026-11-14T12:00:00.000Z",
            createdBy: { type: "person", id: "usr_ana" },
          };
          watchers.push(made);
          return json({ status: 201, body: made });
        }
        if (watcher === undefined)
          return json({ status: 404, body: { error: { code: "not_found", message: "" } } });
        if (verb === "PATCH") {
          Object.assign(watcher, body);
          return json({ body: watcher });
        }
        if (verb === "DELETE") {
          watchers.splice(watchers.indexOf(watcher), 1);
          return new Response(null, { status: 204 });
        }
        const value = options.watcherValue ?? 0;
        const limit = Number(watcher.assertion.value);
        const holds = watcher.assertion.op === "lt" ? value < limit : value >= limit;
        watcher.lastCheckedAt = "2026-11-14T12:00:00.000Z";
        return json({ body: { watcher, value, holds, fired: !holds, skipped: null } });
      }
      return inner(url, init);
    };
  };
  return { calls, meta, watchers };
}

/**
 * Where the page stands, in its drawer, read again at each query: the drawer shows it again after a tool such
 * as the promotion takes its place.
 */
const bar = new Proxy({} as ReturnType<typeof within>, {
  get: (_, key) => Reflect.get(within(screen.getByRole("region", { name: "Where this page stands" })), key),
});

/** The page with its drawer open: on where it stands, or on its watched premises. */
async function open(options: Options = {}, signedInAs = "usr_ana", view: "page" | "watchers" = "page") {
  const server = newServer();
  const state = governed(server, options);
  const app = await renderApp({
    path: `${PAGE}?about=${view}`,
    signedInAs,
    server,
    ...(options.live && { wikiSocket: FakeCollabSocket as unknown as new (url: string) => WebSocket }),
  });
  if (view === "page") await screen.findByRole("region", { name: "Where this page stands" });
  if (options.live) {
    const label = options.draft?.dirty
      ? "Unpublished changes"
      : options.meta?.docStatus === "official"
        ? "Official (v2)"
        : "Published (v2)";
    await screen.findAllByText(label);
  }
  return { app, bar, ...state };
}

const DOC_NAME = "wiki/workspace_birchwood/press-checklist";
const DIRTY: WikiDraft = { dirty: true, editedAt: "2026-11-14T12:00:00.000Z", editors: [], parentVersion: 2 };

/** Seeds a Y.Doc from Markdown via the same Milkdown -> y-prosemirror conversion the server uses. */
async function seedMarkdown(markdown: string): Promise<(doc: Y.Doc) => void> {
  const editor = await Milkdown.make().config(configureWikiMarkdown).use(wikiMarkdownPlugins).create();
  const seeded = new Y.Doc();
  try {
    editor.action((ctx) => {
      const parsed = ctx.get(parserCtx)(markdown);
      prosemirrorToYXmlFragment(parsed, seeded.getXmlFragment("prosemirror"));
    });
    const update = Y.encodeStateAsUpdate(seeded);
    return (doc: Y.Doc) => Y.applyUpdate(doc, update);
  } finally {
    seeded.destroy();
    await editor.destroy();
  }
}

/** Someone else's text reaching the live document from the server, as the Hocuspocus sync update carries it. */
async function remoteEdit(text: string) {
  const other = new Y.Doc();
  seedBlocks([{ type: "paragraph", text }])(other);
  const out: number[] = [];
  const uint = (n: number) => {
    let rest = n;
    while (rest > 0x7f) {
      out.push(0x80 | (rest & 0x7f));
      rest = Math.floor(rest / 128);
    }
    out.push(rest);
  };
  const bytes = (data: Uint8Array) => {
    uint(data.length);
    out.push(...data);
  };
  bytes(new TextEncoder().encode(DOC_NAME));
  uint(0); // Sync
  uint(2); // Update
  bytes(Y.encodeStateAsUpdate(other));
  const socket = FakeCollabSocket.instances.at(-1) as unknown as {
    emit: (type: string, event: unknown) => void;
  };
  await act(async () => socket.emit("message", { data: new Uint8Array(out) }));
}

beforeEach(() => {
  FakeCollabSocket.instances = [];
  FakeCollabSocket.seed = null;
});

const member = (sectorId: string, userId: string, role: SectorMember["role"]): SectorMember => ({
  sectorId,
  userId,
  role,
  createdAt: "2026-11-01T10:00:00.000Z",
});

/** The options of an open select, by their names. */
async function optionsOf(app: App, combobox: HTMLElement) {
  await app.user.click(combobox);
  const names = (await screen.findAllByRole("option")).map((option) => option.textContent);
  await app.user.keyboard("{Escape}");
  return names;
}

async function startPromotion(app: App, bar: ReturnType<typeof within>) {
  await app.user.click(bar.getByRole("button", { name: "Make official" }));
  const drawer = within(await screen.findByRole("dialog", { name: "Make Press checklist official" }));
  await drawer.findByText(/Version 2 checked against 1 official page/);
  return drawer;
}

describe("where a wiki page stands", () => {
  test("a draft is put in a sector and made a policy, each a write over the version read", async () => {
    const { app, bar, calls } = await open();
    expect(bar.getByRole("note").textContent).toBe("Not official");
    await chooseOption(app, bar.getByRole("combobox", { name: "Belongs to" }), "Operations");
    await waitFor(() =>
      expect(calls.find((call) => call.verb === "PATCH")?.body).toEqual({
        parentVersion: 2,
        sectorId: "sec_ops",
      }),
    );
    await waitFor(() =>
      expect(bar.getByRole("combobox", { name: "Belongs to" }).textContent).toBe("Operations"),
    );
    await chooseOption(app, bar.getByRole("combobox", { name: "Kind" }), "Policy");
    await waitFor(() =>
      expect(calls.filter((call) => call.verb === "PATCH")[1]?.body).toMatchObject({ docKind: "policy" }),
    );
    // Back to the whole workspace is a null sector, not a missing one.
    await chooseOption(app, bar.getByRole("combobox", { name: "Belongs to" }), "The whole workspace");
    await waitFor(() =>
      expect(calls.filter((call) => call.verb === "PATCH")[2]?.body).toMatchObject({ sectorId: null }),
    );
  });

  test("archived (once confirmed) and back to draft through the page's fields, never official", async () => {
    const { app, bar, calls } = await open();
    await app.user.click(bar.getByRole("button", { name: "Archive" }));
    const confirm = within(await screen.findByRole("alertdialog", { name: "Archive Press checklist?" }));
    expect(calls.some((call) => call.verb === "PATCH")).toBe(false);
    await app.user.click(confirm.getByRole("button", { name: "Archive" }));
    await waitFor(() => expect(bar.getByRole("note").textContent).toBe("Archived"));
    await app.user.click(bar.getByRole("button", { name: "Restore from archive" }));
    await waitFor(() => expect(bar.getByRole("note").textContent).toBe("Not official"));
    expect(calls.filter((call) => call.verb === "PATCH").map((call) => call.body.docStatus)).toEqual([
      "archived",
      "draft",
    ]);
  });

  test("a member who doesn't govern the page reads where it stands and is told who makes it official", async () => {
    const { bar } = await open({}, "usr_iris");
    expect(bar.queryByRole("button", { name: "Make official" }) === null).toBe(true);
    expect(bar.getByText("Only an admin can make the workspace's pages official.")).toBeDefined();
  });

  test("the lead of the page's sector governs it; an official page is theirs to change", async () => {
    const lead: SectorMember = {
      sectorId: "sec_ops",
      userId: "usr_iris",
      role: "lead",
      createdAt: "2026-11-01T10:00:00.000Z",
    };
    const first = await open({ meta: { sectorId: "sec_ops" }, members: [lead] }, "usr_iris");
    expect(await first.bar.findByRole("button", { name: "Make official" })).toBeDefined();
    first.app.unmount();

    const member = { ...lead, role: "member" as const };
    const official = await open(
      { meta: { sectorId: "sec_ops", docStatus: "official", docKind: "policy" }, members: [member] },
      "usr_iris",
    );
    expect(official.bar.getByRole("note").textContent).toBe("Official (v2)");
    // Not the governor: no fields to change and no way back to draft.
    expect(official.bar.queryByRole("combobox", { name: "Kind" }) === null).toBe(true);
    expect(official.bar.queryByRole("button", { name: "Remove official status" }) === null).toBe(true);
    expect(official.bar.getByText("Policy")).toBeDefined();
    expect(official.bar.getByText("Operations")).toBeDefined();
  });
});

describe("who changes where a page stands", () => {
  test("a member doesn't archive, nor change an archived page, and puts a page only in their own sectors", async () => {
    const iris = [member("sec_ops", "usr_iris", "member")];
    const draft = await open({ members: iris }, "usr_iris");
    // Archiving is the governor's: the server refuses it to anyone else.
    expect(draft.bar.queryByRole("button", { name: "Archive" }) === null).toBe(true);
    const scope = draft.bar.getByRole("combobox", { name: "Belongs to" });
    await waitFor(async () =>
      expect(await optionsOf(draft.app, scope)).toEqual(["The whole workspace", "Operations"]),
    );
    draft.app.unmount();

    const archived = await open(
      { meta: { sectorId: "sec_ops", docStatus: "archived", docKind: "policy" }, members: iris },
      "usr_iris",
    );
    expect(archived.bar.getByRole("note").textContent).toBe("Archived");
    expect(archived.bar.queryByRole("button", { name: "Restore from archive" }) === null).toBe(true);
    expect(archived.bar.queryByRole("combobox", { name: "Kind" }) === null).toBe(true);
    expect(archived.bar.getByText("Policy")).toBeDefined();
  });

  test("a draft in a sector this person isn't in stays where it is for them", async () => {
    const { bar } = await open(
      { meta: { sectorId: "sec_sales" }, members: [member("sec_ops", "usr_iris", "member")] },
      "usr_iris",
    );
    const scope = bar.getByRole("combobox", { name: "Belongs to" });
    await waitFor(() => expect(scope.hasAttribute("disabled")).toBe(true));
    expect(scope.textContent).toBe("Sales");
  });

  test("a change to an official page is confirmed first; cancelled, nothing is written", async () => {
    const { app, bar, calls } = await open({ meta: { docStatus: "official", docKind: "policy" } });
    await chooseOption(app, bar.getByRole("combobox", { name: "Kind" }), "Document");
    const ask = within(
      await screen.findByRole("alertdialog", { name: "Change the official page Press checklist?" }),
    );
    expect(ask.getByText(/The new version becomes a Document in review/)).toBeDefined();
    expect(ask.getByText(/remains active in Business CI and the customer FAQ/)).toBeDefined();
    expect(ask.queryByText(/at once/) === null).toBe(true);
    await app.user.click(ask.getByRole("button", { name: "Cancel" }));
    expect(calls.some((call) => call.verb === "PATCH")).toBe(false);

    await app.user.click(bar.getByRole("button", { name: "Remove official status" }));
    const demote = within(
      await screen.findByRole("alertdialog", { name: "Remove official status from Press checklist?" }),
    );
    await app.user.click(demote.getByRole("button", { name: "Remove official status" }));
    await waitFor(() => expect(bar.getByRole("note").textContent).toBe("Not official"));
    expect(calls.filter((call) => call.verb === "PATCH").map((call) => call.body)).toEqual([
      { parentVersion: 2, docStatus: "draft" },
    ]);
  });

  test("a status, kind or sector decided on an older version is never sent again over a newer one", async () => {
    const { app, bar, calls } = await open({ metaConflict: true });
    await chooseOption(app, bar.getByRole("combobox", { name: "Belongs to" }), "Operations");
    expect(
      await screen.findByText(
        "Someone changed the page meanwhile. Look at where it stands now and choose again.",
      ),
    ).toBeDefined();
    expect(calls.filter((call) => call.verb === "PATCH").length).toBe(1);
    expect(bar.getByRole("combobox", { name: "Belongs to" }).textContent).toBe("The whole workspace");
  });

  test("with unpublished changes in the shared draft, the page is neither made official nor archived", async () => {
    const { bar } = await open({
      meta: { docKind: "policy" },
      draft: { dirty: true, editedAt: "2026-11-14T12:00:00.000Z", editors: [], parentVersion: 2 },
    });
    expect(bar.getByRole("button", { name: "Make official" }).hasAttribute("disabled")).toBe(true);
    expect(bar.getByRole("button", { name: "Archive" }).hasAttribute("disabled")).toBe(true);
    expect(bar.getByText(/Publish or discard the unpublished changes first/)).toBeDefined();
  });
});

describe("where a page stands waits for everyone's unpublished text", () => {
  test("someone else's live edit holds the promotion already open: nothing is promoted over it", async () => {
    const { app, bar, calls } = await open({ meta: { docKind: "policy" }, live: true });
    const drawer = await startPromotion(app, bar);
    expect(drawer.getByRole("button", { name: "Make official" })).toBeDefined();
    await remoteEdit("Jonas: rollers are cleaned twice a day.");
    expect(await drawer.findByText("The page has unpublished changes")).toBeDefined();
    expect(drawer.queryByRole("button", { name: "Make official" }) === null).toBe(true);
    // Back in the drawer, the page's own controls wait too.
    await app.user.click(screen.getByRole("button", { name: "Back to About this page" }));
    await screen.findByRole("region", { name: "Where this page stands" });
    expect(bar.getByRole("button", { name: "Make official" }).hasAttribute("disabled")).toBe(true);
    expect(bar.getByRole("button", { name: "Archive" }).hasAttribute("disabled")).toBe(true);
    expect(calls.some((call) => call.path.endsWith("/promote"))).toBe(false);
  });

  test("a collaborator's edit present in the first live sync blocks promotion before the server persists dirty", async () => {
    FakeCollabSocket.seed = seedBlocks([
      { type: "paragraph", text: "Jonas: rollers are cleaned twice a day." },
    ]);
    const server = newServer();
    const state = governed(server, { meta: { docKind: "policy" }, live: true });
    await renderApp({
      path: `${PAGE}?about=page`,
      signedInAs: "usr_ana",
      server,
      wikiSocket: FakeCollabSocket as unknown as new (url: string) => WebSocket,
    });
    await screen.findByRole("region", { name: "Where this page stands" });
    await waitFor(() =>
      expect(bar.getByRole("button", { name: "Make official" }).hasAttribute("disabled")).toBe(true),
    );
    expect(bar.getByRole("button", { name: "Archive" }).hasAttribute("disabled")).toBe(true);
    expect(bar.getByText(/Publish or discard the unpublished changes first/)).toBeDefined();
    expect(state.calls.some((call) => call.path.endsWith("/promote"))).toBe(false);
  });

  test("a version advance caught by preflight routes the promotion drawer to Check again", async () => {
    const options: Options = { meta: { docKind: "policy" } };
    const { app, bar, calls } = await open(options);
    const drawer = await startPromotion(app, bar);
    // Page moved to version 3 before the governor clicked Make official.
    options.version = 3;
    await app.user.click(drawer.getByRole("button", { name: "Make official" }));
    expect(await drawer.findByRole("button", { name: "Check again" })).toBeDefined();
    expect(calls.some((call) => call.path.endsWith("/promote"))).toBe(false);
  });

  test("a draft the server saved since the page was read stops the promotion when it's sent", async () => {
    const options: Options = { meta: { docKind: "policy" } };
    const { app, bar, calls } = await open(options);
    const drawer = await startPromotion(app, bar);
    // A member's text reached the shared draft; this screen hasn't read the page since.
    options.draft = DIRTY;
    await app.user.click(drawer.getByRole("button", { name: "Make official" }));
    expect(await drawer.findByText(/Publish or discard the unpublished changes first/)).toBeDefined();
    expect(calls.some((call) => call.path.endsWith("/promote"))).toBe(false);
  });

  test("an untouched page with bold wiki links, wrapped bold, or linked images stays promotable after live sync (R4-1)", async () => {
    const body =
      "Check **[[Ink suppliers]]**, **line one\nline two**, and [![press](https://example.com/p.png)](https://example.com).";
    FakeCollabSocket.seed = await seedMarkdown(body);
    const { app, bar, calls } = await open({
      meta: { docKind: "policy" },
      body,
      live: true,
      promote: (_sent, read) => ({
        body: read().then((page) => ({ outcome: "promoted", page, exception: false })),
      }),
    });
    expect(bar.getByRole("button", { name: "Make official" }).hasAttribute("disabled")).toBe(false);
    const drawer = await startPromotion(app, bar);
    await app.user.click(drawer.getByRole("button", { name: "Make official" }));
    await waitFor(() => expect(calls.some((call) => call.path.endsWith("/promote"))).toBe(true));
  });

  test("when the first live sync carries a newer published version before HTTP catches up, governance unlocks once HTTP matches", async () => {
    const publishedV3 = "Published version three text.";
    FakeCollabSocket.seed = await seedMarkdown(publishedV3);
    const options: Options = { meta: { docKind: "policy" }, live: true };
    const server = newServer();
    governed(server, options);
    const app = await renderApp({
      path: `${PAGE}?about=page`,
      signedInAs: "usr_ana",
      server,
      wikiSocket: FakeCollabSocket as unknown as new (url: string) => WebSocket,
    });
    await screen.findByRole("region", { name: "Where this page stands" });
    await waitFor(() =>
      expect(bar.getByRole("button", { name: "Make official" }).hasAttribute("disabled")).toBe(true),
    );
    options.version = 3;
    options.body = publishedV3;
    await app.runtime.queryClient.invalidateQueries();
    await waitFor(() =>
      expect(bar.getByRole("button", { name: "Make official" }).hasAttribute("disabled")).toBe(false),
    );
  });

  test("when HTTP advances to a clean newer version before the live editor catches up, preflight offers Check again", async () => {
    const bodyV2 = "Clean version two body.";
    FakeCollabSocket.seed = await seedMarkdown(bodyV2);
    const options: Options = { meta: { docKind: "policy" }, body: bodyV2, live: true };
    const { app, bar, calls } = await open(options);
    const drawer = await startPromotion(app, bar);
    options.version = 3;
    options.body = "Clean version three body.";
    await app.user.click(drawer.getByRole("button", { name: "Make official" }));
    expect(await drawer.findByRole("button", { name: "Check again" })).toBeDefined();
    expect(drawer.queryByText(/Publish or discard/) === null).toBe(true);
    expect(calls.some((call) => call.path.endsWith("/promote"))).toBe(false);
  });

  test("an official page's kind and scope wait for the shared draft: a policy never drops it", async () => {
    const held = await open({ meta: { docStatus: "official", docKind: "doc" }, draft: DIRTY });
    expect(held.bar.getByRole("combobox", { name: "Kind" }).hasAttribute("disabled")).toBe(true);
    expect(held.bar.getByRole("combobox", { name: "Belongs to" }).hasAttribute("disabled")).toBe(true);
    held.app.unmount();

    // Someone else's live edit holds them as well.
    const live = await open({ meta: { docStatus: "official", docKind: "doc" }, live: true });
    await remoteEdit("Iris: a new step.");
    await waitFor(() =>
      expect(live.bar.getByRole("combobox", { name: "Kind" }).hasAttribute("disabled")).toBe(true),
    );
    live.app.unmount();

    // A draft saved since the page was read stops the change when it's confirmed: nothing is written.
    const options: Options = { meta: { docStatus: "official", docKind: "doc" } };
    const { app, bar, calls } = await open(options);
    options.draft = DIRTY;
    await chooseOption(app, bar.getByRole("combobox", { name: "Kind" }), "Policy");
    const ask = within(
      await screen.findByRole("alertdialog", { name: "Change the official page Press checklist?" }),
    );
    await app.user.click(ask.getByRole("button", { name: "Change it" }));
    await waitFor(() =>
      expect(
        screen.getAllByRole("alert").some((alert) => /Publish or discard/.test(alert.textContent ?? "")),
      ).toBe(true),
    );
    expect(calls.some((call) => call.verb === "PATCH")).toBe(false);
  });

  test("an archived page's kind is confirmed before it changes", async () => {
    const { app, bar, calls } = await open({ meta: { docStatus: "archived", docKind: "doc" } });
    await chooseOption(app, bar.getByRole("combobox", { name: "Kind" }), "Policy");
    const ask = within(
      await screen.findByRole("alertdialog", { name: "Change the archived page Press checklist?" }),
    );
    expect(ask.getByText(/It becomes a Policy, still archived\./)).toBeDefined();
    expect(ask.queryByText(/remains active|in review/) === null).toBe(true);
    expect(calls.some((call) => call.verb === "PATCH")).toBe(false);
    await app.user.click(ask.getByRole("button", { name: "Change it" }));
    await waitFor(() =>
      expect(calls.filter((call) => call.verb === "PATCH").map((call) => call.body)).toEqual([
        { parentVersion: 2, docKind: "policy" },
      ]),
    );
    await chooseOption(app, bar.getByRole("combobox", { name: "Belongs to" }), "Operations");
    const askScope = within(
      await screen.findByRole("alertdialog", { name: "Change the archived page Press checklist?" }),
    );
    expect(askScope.getByText(/It will belong to Operations, still archived\./)).toBeDefined();
    expect(askScope.queryByText(/remains active|in review/) === null).toBe(true);
    await app.user.click(askScope.getByRole("button", { name: "Cancel" }));
  });

  test("a confirmation open when someone else changes the page closes, and nothing is written", async () => {
    const { app, bar, calls, meta } = await open({ live: true });
    await app.user.click(bar.getByRole("button", { name: "Archive" }));
    await screen.findByRole("alertdialog", { name: "Archive Press checklist?" });
    // Another governor makes it official as version 3, and the page hears of it.
    const page = app.server.wiki.pages.find((each) => each.slug === "press-checklist");
    const last = page?.versions.at(-1);
    if (page === undefined || last === undefined) throw new Error("no page");
    page.versions.push({ ...last, version: 3, author: { type: "person", id: "usr_jonas" } });
    meta.docStatus = "official";
    meta.officialVersion = 3;
    await act(async () =>
      FakeCollabSocket.instances.at(-1)?.pushStateless(DOC_NAME, { type: "published", version: 3 }),
    );
    await waitFor(() => expect(bar.getByRole("note").textContent).toBe("Official (v3)"));
    expect(screen.queryByRole("alertdialog", { name: "Archive Press checklist?" }) === null).toBe(true);
    expect(
      bar.getByText("Someone changed the page meanwhile. Look at where it stands now and choose again."),
    ).toBeDefined();
    expect(calls.some((call) => call.verb === "PATCH")).toBe(false);
  });
});

describe("making a page official", () => {
  test("nothing found: the governor promotes the version checked", async () => {
    const { app, bar, calls } = await open({
      promote: (_body, page) => ({
        body: page().then((read) => ({
          outcome: "promoted",
          report: report(),
          exception: false,
          page: read,
        })),
      }),
    });
    const drawer = await startPromotion(app, bar);
    expect(drawer.getByText("Nothing blocks it")).toBeDefined();
    await app.user.click(drawer.getByRole("button", { name: "Make official" }));
    expect(await screen.findByText("Press checklist is official")).toBeDefined();
    expect(calls.find((call) => call.path.endsWith("/promote"))?.body).toEqual({
      parentVersion: 2,
      expect: { reportHash: HASH },
    });
    await waitFor(() => expect(bar.getByRole("note").textContent).toBe("Official (v2)"));
    expect(screen.queryByRole("dialog", { name: "Make Press checklist official" }) === null).toBe(true);
  });

  test("a contradiction blocks it until the governor cancels: nothing is written", async () => {
    const { app, bar, calls } = await open({
      check: () => CONFLICT,
      promote: () => ({ body: { outcome: "cancelled" } }),
    });
    const drawer = await startPromotion(app, bar);
    expect(drawer.getByText("Contradicts 1 official page")).toBeDefined();
    expect(drawer.getByText(/rollers are cleaned weekly/)).toBeDefined();
    expect(drawer.getByText("The process Print run")).toBeDefined();
    // Nothing is chosen for the governor.
    expect(drawer.queryByRole("button", { name: /^Make official/ }) === null).toBe(true);
    await app.user.click(drawer.getByRole("radio", { name: "Cancel" }));
    await app.user.click(drawer.getByRole("button", { name: "Cancel the promotion" }));
    expect(await screen.findByText("Promotion cancelled. Nothing changed.")).toBeDefined();
    expect(calls.find((call) => call.path.endsWith("/promote"))?.body).toEqual({
      parentVersion: 2,
      resolution: "cancel",
    });
    expect(bar.getByRole("note").textContent).toBe("Not official");
  });

  test("promoted over its conflicts only with a reason, as an exception", async () => {
    const { app, bar, calls } = await open({
      check: () => CONFLICT,
      promote: (_body, page) => ({
        body: page().then((read) => ({ outcome: "promoted", report: CONFLICT, exception: true, page: read })),
      }),
    });
    const drawer = await startPromotion(app, bar);
    await app.user.click(drawer.getByRole("radio", { name: "Make it official anyway" }));
    const confirm = drawer.getByRole("button", { name: "Make official with an exception" });
    expect(confirm.hasAttribute("disabled")).toBe(true);
    await app.user.type(
      drawer.getByRole("textbox", { name: "Why it is official over the conflicts" }),
      "The supplier page is outdated.",
    );
    await app.user.click(confirm);
    expect(await screen.findByText("Press checklist is official, with an exception")).toBeDefined();
    expect(calls.find((call) => call.path.endsWith("/promote"))?.body).toEqual({
      parentVersion: 2,
      resolution: "override",
      reason: "The supplier page is outdated.",
      expect: { reportHash: HASH },
    });
  });

  test("fixes are proposed to the page in conflict, written inline, and the page stays a draft", async () => {
    const { app, bar, calls } = await open({
      check: () => CONFLICT,
      promote: () => ({
        body: { outcome: "proposed", report: CONFLICT, proposals: [{ slug: "ink-suppliers", id: "ann_1" }] },
      }),
    });
    const drawer = await startPromotion(app, bar);
    await app.user.click(drawer.getByRole("radio", { name: "Propose fixes to the pages in conflict" }));
    const fix = within(drawer.getByRole("group", { name: "Change to Ink suppliers" }));
    const send = drawer.getByRole("button", { name: "Propose changes to 0 pages" });
    expect(send.hasAttribute("disabled")).toBe(true);
    await app.user.type(fix.getByRole("textbox", { name: "Passage to replace (1)" }), "cleaned weekly");
    await app.user.type(fix.getByRole("textbox", { name: "Replace with (1)" }), "cleaned daily");
    await app.user.click(fix.getByRole("button", { name: "Add another change" }));
    await app.user.type(fix.getByRole("textbox", { name: "Passage to replace (2)" }), "once a week");
    await app.user.type(fix.getByRole("textbox", { name: "Replace with (2)" }), "every day");
    await app.user.type(
      fix.getByRole("textbox", { name: "Note for its editors" }),
      "Matches the press checklist",
    );
    await app.user.click(drawer.getByRole("button", { name: "Propose changes to 1 page" }));
    expect(await screen.findByText("Changes proposed to 1 page")).toBeDefined();
    expect(calls.find((call) => call.path.endsWith("/promote"))?.body).toEqual({
      parentVersion: 2,
      resolution: "propose",
      proposals: [
        {
          slug: "ink-suppliers",
          targetVersion: 1,
          note: "Matches the press checklist",
          edits: [
            { oldStr: "cleaned weekly", newStr: "cleaned daily" },
            { oldStr: "once a week", newStr: "every day" },
          ],
        },
      ],
      expect: { reportHash: HASH },
    });
    expect(bar.getByRole("note").textContent).toBe("Not official");
  });

  test("a newer version saved meanwhile asks for the check again, on the page as it is now", async () => {
    let checks = 0;
    const { app, bar, calls } = await open({
      check: () => {
        checks += 1;
        return report({ version: checks === 1 ? 2 : 3 });
      },
      promote: () => ({
        status: 409,
        body: {
          error: {
            code: "wiki.stale_draft",
            message: "Someone saved a newer version",
            params: { currentVersion: 3 },
          },
        },
      }),
    });
    const drawer = await startPromotion(app, bar);
    await app.user.click(drawer.getByRole("button", { name: "Make official" }));
    expect(await drawer.findByText("The page changed")).toBeDefined();
    expect(drawer.queryByRole("button", { name: "Make official" }) === null).toBe(true);
    await app.user.click(drawer.getByRole("button", { name: "Check again" }));
    expect(await drawer.findByText(/Version 3 checked/)).toBeDefined();
    expect(calls.filter((call) => call.path.endsWith("/promotion/check")).length).toBe(2);
  });
});

describe("the promotion's check on what the page is now", () => {
  test("the governor sees what becomes official: its kind, its scope and the policy's limits", async () => {
    const { app, bar } = await open({
      check: () =>
        report({ document: { docKind: "policy", sectorId: "sec_ops", policySpec: { discountMaxPct: 90 } } }),
    });
    const drawer = await startPromotion(app, bar);
    const approved = within(drawer.getByRole("region", { name: "What becomes official" }));
    expect(approved.getByText("Policy")).toBeDefined();
    expect(await approved.findByText("Operations")).toBeDefined();
    expect(approved.getByText("discountMaxPct")).toBeDefined();
    expect(approved.getByText("90")).toBeDefined();
  });

  test("a check again that fails keeps the promotion out of reach until one succeeds", async () => {
    const { app, bar, calls } = await open({
      checkFails: (n) => n === 2,
      check: () => report(),
      promote: () => ({
        status: 409,
        body: { error: { code: "wiki.official.changed", message: "The official pages changed" } },
      }),
    });
    const drawer = await startPromotion(app, bar);
    await app.user.click(drawer.getByRole("button", { name: "Make official" }));
    expect(await drawer.findByText("The page changed")).toBeDefined();
    await app.user.click(drawer.getByRole("button", { name: "Check again" }));
    // The check failed: the old report stays on screen, but nothing promotes it.
    await waitFor(() =>
      expect(calls.filter((call) => call.path.endsWith("/promotion/check")).length).toBe(2),
    );
    expect(await drawer.findByText("The page changed")).toBeDefined();
    expect(drawer.queryByRole("button", { name: "Make official" }) === null).toBe(true);
    await app.user.click(drawer.getByRole("button", { name: "Check again" }));
    expect(await drawer.findByRole("button", { name: "Make official" })).toBeDefined();
    expect(drawer.queryByText("The page changed") === null).toBe(true);
  });

  test("no conflicts any more asks for the check again, and an old exception's reason doesn't carry over", async () => {
    const { app, bar } = await open({
      check: () => CONFLICT,
      promote: () => ({
        status: 409,
        body: { error: { code: "wiki.official.no_conflicts", message: "No page contradicts it" } },
      }),
    });
    const drawer = await startPromotion(app, bar);
    await app.user.click(drawer.getByRole("radio", { name: "Make it official anyway" }));
    await app.user.type(
      drawer.getByRole("textbox", { name: "Why it is official over the conflicts" }),
      "The supplier page is outdated.",
    );
    await app.user.click(drawer.getByRole("button", { name: "Make official with an exception" }));
    await app.user.click(await drawer.findByRole("button", { name: "Check again" }));
    await drawer.findByText("Contradicts 1 official page");
    expect(
      (drawer.getByRole("radio", { name: "Make it official anyway" }) as HTMLElement).getAttribute(
        "aria-checked",
      ),
    ).toBe("false");
    expect(drawer.queryByRole("button", { name: "Make official with an exception" }) === null).toBe(true);
    await app.user.click(drawer.getByRole("radio", { name: "Make it official anyway" }));
    expect(
      (drawer.getByRole("textbox", { name: "Why it is official over the conflicts" }) as HTMLTextAreaElement)
        .value,
    ).toBe("");
  });
});

describe("premises watched against a Base", () => {
  test("a watcher is made on the page, checked now, changed, paused and deleted", async () => {
    const { app, calls, watchers } = await open({ watcherValue: 12 }, "usr_ana", "watchers");
    const side = within(await screen.findByRole("dialog", { name: "Premises watched" }));
    expect(await side.findByText(/Nothing watched yet/)).toBeDefined();
    await app.user.click(side.getByRole("button", { name: "Watch a premise" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Watch a premise" }));
    expect(dialog.getByRole("button", { name: "Start watching" }).hasAttribute("disabled")).toBe(true);
    await app.user.type(dialog.getByRole("textbox", { name: "Name" }), "Open hours");
    await chooseOption(app, dialog.getByRole("combobox", { name: "Base" }), "Tasks");
    await chooseOption(app, dialog.getByRole("combobox", { name: "Number" }), "Sum");
    await chooseOption(app, await dialog.findByRole("combobox", { name: "Column" }), "Hours");
    await chooseOption(app, dialog.getByRole("combobox", { name: "Only rows where" }), "Hours");
    await chooseOption(app, dialog.getByRole("combobox", { name: "Condition" }), "is over");
    await app.user.type(dialog.getByRole("textbox", { name: "Value" }), "1");
    await chooseOption(app, dialog.getByRole("combobox", { name: "Holds while it is" }), "under");
    const threshold = dialog.getByRole("textbox", { name: "This number" });
    await app.user.type(threshold, "ten");
    expect(dialog.getByText("Write a number, like 15 or 2.5.")).toBeDefined();
    await app.user.clear(threshold);
    await app.user.type(threshold, "10,5");
    await app.user.click(dialog.getByRole("button", { name: "Start watching" }));

    const item = within(await side.findByRole("listitem", { name: "Open hours" }));
    const made = calls.find((call) => call.verb === "POST" && call.path === "/wiki/watchers");
    expect(made?.body).toMatchObject({
      name: "Open hours",
      pageId: "press-checklist",
      query: { agg: "sum", prop: "hours", filter: { prop: "hours", op: "gt", value: 1 } },
      assertion: { op: "lt", value: 10.5 },
    });
    expect(String(made?.body.databaseId)).not.toBe("");
    expect(await item.findByText("Sum of Hours in Tasks stays under 10.5")).toBeDefined();
    expect(item.getByText("Only rows where Hours is over 1")).toBeDefined();

    await app.user.click(item.getByRole("button", { name: "Check Open hours now" }));
    expect(await item.findByText("Challenged: the number is 12 now.")).toBeDefined();

    await app.user.click(item.getByRole("button", { name: "Edit Open hours" }));
    const edit = within(await screen.findByRole("dialog", { name: "Edit Open hours" }));
    expect(edit.getByRole("combobox", { name: "Base" }).hasAttribute("disabled")).toBe(true);
    const limit = edit.getByRole("textbox", { name: "This number" });
    await app.user.clear(limit);
    await app.user.type(limit, "20");
    await app.user.click(edit.getByRole("button", { name: "Save" }));
    // Only what changed is sent: the same query would re-arm nothing, but it isn't sent either.
    await waitFor(() =>
      expect(calls.find((call) => call.verb === "PATCH")?.body).toEqual({
        assertion: { op: "lt", value: 20 },
      }),
    );
    expect(await item.findByText("Sum of Hours in Tasks stays under 20")).toBeDefined();

    await app.user.click(item.getByRole("button", { name: "Pause Open hours" }));
    expect(await item.findByText("Paused")).toBeDefined();
    expect(watchers[0]?.status).toBe("paused");

    await app.user.click(item.getByRole("button", { name: "Delete Open hours" }));
    const confirm = within(await screen.findByRole("alertdialog"));
    await app.user.click(confirm.getByRole("button", { name: "Delete" }));
    expect(await side.findByText(/Nothing watched yet/)).toBeDefined();
    expect(calls.some((call) => call.verb === "DELETE")).toBe(true);
  });

  test("whoever didn't make a watcher and doesn't govern only checks it", async () => {
    const watcher: KnowledgeWatcher = {
      id: "kw_1",
      name: "Few refunds",
      databaseId: "db_x",
      pageId: "kp_press",
      sectorId: null,
      query: { agg: "count" },
      assertion: { op: "lt", value: 5 },
      status: "active",
      fireCount: 2,
      lastCheckedAt: null,
      lastFiredAt: null,
      createdAt: "2026-11-14T12:00:00.000Z",
      updatedAt: "2026-11-14T12:00:00.000Z",
      createdBy: { type: "person", id: "usr_ana" },
    };
    const { app } = await open({ watchers: [watcher], watcherValue: 3 }, "usr_iris", "watchers");
    const item = within(await screen.findByRole("listitem", { name: "Few refunds" }));
    expect(item.getByText("Rows in a Base you can't open stays under 5")).toBeDefined();
    expect(item.getByText(/challenged 2 times/)).toBeDefined();
    expect(item.queryByRole("button", { name: "Edit Few refunds" }) === null).toBe(true);
    expect(item.queryByRole("button", { name: "Delete Few refunds" }) === null).toBe(true);
    await app.user.click(item.getByRole("button", { name: "Check Few refunds now" }));
    expect(await item.findByText("Holding: the number is 3 now.")).toBeDefined();
  });
});

describe("editing a watched premise", () => {
  const tasksOf = (server: FakeServer) => {
    const tasks = server.bases.bases.find((base) => base.title === "Tasks");
    if (tasks === undefined) throw new Error("no Tasks base in the seed");
    return tasks.id;
  };
  const watcherOn = (databaseId: string, over: Partial<KnowledgeWatcher> = {}): KnowledgeWatcher => ({
    id: "kw_1",
    name: "Few open tasks",
    databaseId,
    pageId: "kp_press",
    sectorId: null,
    query: { agg: "count", filter: { prop: "status", op: "eq", value: "todo" } },
    assertion: { op: "lt", value: 5 },
    status: "active",
    fireCount: 0,
    lastCheckedAt: null,
    lastFiredAt: null,
    createdAt: "2026-11-14T12:00:00.000Z",
    updatedAt: "2026-11-14T12:00:00.000Z",
    createdBy: { type: "person", id: "usr_ana" },
    ...over,
  });

  async function openWith(
    watcher: (databaseId: string) => KnowledgeWatcher,
    options: Options = {},
    as = "usr_ana",
  ) {
    const server = newServer();
    const made = watcher(tasksOf(server));
    const state = governed(server, { ...options, watchers: [made] });
    const app = await renderApp({ path: `${PAGE}?about=watchers`, signedInAs: as, server });
    const item = within(await screen.findByRole("listitem", { name: made.name }));
    return { app, item, ...state };
  }

  test("a rename keeps a filter the form can't show (a Status column) and sends only the name", async () => {
    const { app, item, calls } = await openWith((id) => watcherOn(id));
    await app.user.click(item.getByRole("button", { name: "Edit Few open tasks" }));
    const edit = within(await screen.findByRole("dialog", { name: "Edit Few open tasks" }));
    expect(await edit.findByText("Only the rows its saved filter keeps.")).toBeDefined();
    const name = edit.getByRole("textbox", { name: "Name" });
    await app.user.clear(name);
    await app.user.type(name, "Open tasks");
    await app.user.click(edit.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(calls.find((call) => call.verb === "PATCH")?.body).toEqual({ name: "Open tasks" }),
    );
  });

  test("nothing is saved while the Base can't be read", async () => {
    const { app, item, calls } = await openWith((_id) => watcherOn("db_gone"));
    await app.user.click(item.getByRole("button", { name: "Edit Few open tasks" }));
    const edit = within(await screen.findByRole("dialog", { name: "Edit Few open tasks" }));
    expect(
      await edit.findByText("The Base could not be read, so the premise can't be saved now."),
    ).toBeDefined();
    await app.user.type(edit.getByRole("textbox", { name: "Name" }), "!");
    expect(edit.getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(true);
    expect(calls.some((call) => call.verb === "PATCH")).toBe(false);
  });

  test("the lead of the watcher's own sector manages it, on a page of the whole workspace", async () => {
    const { item } = await openWith(
      (id) => watcherOn(id, { sectorId: "sec_sales" }),
      {
        members: [member("sec_sales", "usr_iris", "lead")],
      },
      "usr_iris",
    );
    expect(await item.findByRole("button", { name: "Edit Few open tasks" })).toBeDefined();
    expect(item.getByRole("button", { name: "Delete Few open tasks" })).toBeDefined();
  });
});

describe("official version pinning, simulated Wiki CI and history exception card (i411 PR 1)", () => {
  test("testModel=true shows a simulated check warning, never 'Nothing blocks it', and asks for human review", async () => {
    const { app, bar, calls } = await open({
      check: () => report({ testModel: true, modelChecked: false }),
      promote: (_body, page) => ({
        body: page().then((read) => ({
          outcome: "promoted",
          report: report({ testModel: true, modelChecked: false }),
          exception: false,
          page: read,
        })),
      }),
    });
    await app.user.click(bar.getByRole("button", { name: "Make official" }));
    const drawer = within(await screen.findByRole("dialog", { name: "Make Press checklist official" }));
    expect(await drawer.findByText("Simulated check")).toBeDefined();
    expect(drawer.queryByText("Nothing blocks it") === null).toBe(true);
    expect(drawer.queryByText(/Version 2 checked against/) === null).toBe(true);
    expect(drawer.getByText(/Simulated check of version 2/)).toBeDefined();
    await app.user.click(drawer.getByRole("button", { name: "Confirm review and make official" }));
    expect(await screen.findByText("Press checklist is official")).toBeDefined();
    expect(calls.some((call) => call.path.endsWith("/promote"))).toBe(true);
  });

  test("an in-review page shows 'In review · Official: v1', links to ?about=history&version=1 full text, and lets governors remove official status", async () => {
    const { app, bar, calls } = await open({
      meta: { docStatus: "draft", officialVersion: 1, docKind: "policy" },
    });
    expect(bar.getByRole("note").textContent).toBe("In review · Official: v1");
    await app.user.click(bar.getByRole("button", { name: "Official: v1" }));
    await waitFor(() => expect(app.address()).toBe(`${PAGE}?about=history&version=1`));
    const history = within(await screen.findByRole("dialog", { name: "History of Press checklist" }));
    expect(await history.findByText(/Clean the rollers\./)).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Back to About this page" }));
    await screen.findByRole("region", { name: "Where this page stands" });
    await app.user.click(bar.getByRole("button", { name: "Remove official status" }));
    const ask = within(
      await screen.findByRole("alertdialog", { name: "Remove official status from Press checklist?" }),
    );
    await app.user.click(ask.getByRole("button", { name: "Remove official status" }));
    await waitFor(() => expect(bar.getByRole("note").textContent).toBe("Not official"));
    expect(calls.filter((call) => call.verb === "PATCH").map((call) => call.body)).toEqual([
      { parentVersion: 2, docStatus: "draft" },
    ]);
  });

  test("a non-governor cannot edit kind/scope or remove official status on an in-review policy", async () => {
    const { bar } = await open(
      {
        meta: { docStatus: "draft", officialVersion: 1, docKind: "policy", sectorId: "sec_ops" },
        members: [member("sec_ops", "usr_iris", "member")],
      },
      "usr_iris",
    );
    expect(bar.getByRole("note").textContent).toBe("In review · Official: v1");
    expect(bar.queryByRole("combobox", { name: "Kind" }) === null).toBe(true);
    expect(bar.queryByRole("button", { name: "Remove official status" }) === null).toBe(true);
  });

  test("history shows the dedicated exception card outside the diff even when the promoted version has 0 lines changed", async () => {
    const server = newServer();
    const page = server.wiki.pages.find((each) => each.slug === "press-checklist");
    const last = page?.versions.at(-1);
    if (page === undefined || last === undefined) throw new Error("no page");
    page.versions.push({
      ...last,
      version: 3,
      note: "promoted with an exception",
      promotion: {
        exception: true,
        reason: "Approved during Q4 audit despite missing link",
        brokenLinks: 1,
        contradictions: 0,
        uncheckedNeighbors: 0,
        testModel: true,
      },
    });
    page.docStatus = "official";
    page.officialVersion = 3;
    governed(server, { meta: { docStatus: "official", officialVersion: 3 }, version: 3 });
    await renderApp({ path: `${PAGE}?about=history`, signedInAs: "usr_ana", server });
    const history = within(await screen.findByRole("dialog", { name: "History of Press checklist" }));
    expect(await history.findByText("Reason: Approved during Q4 audit despite missing link")).toBeDefined();
    expect(history.getByText(/1 broken link/)).toBeDefined();
    expect(history.getByText("Check ran in simulation (test model).")).toBeDefined();
    // Note in version list is translated, not raw English key string.
    expect(history.getAllByText("Made official with an exception").length).toBeGreaterThanOrEqual(2);
  });

  test("exiting edit mode with dirty changes keeps Publish visible in the header", async () => {
    const { app } = await open({ draft: DIRTY, live: true });
    await app.user.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Exit editing" })).toBeDefined());
    expect(screen.getByRole("button", { name: "Publish" })).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Exit editing" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Edit" })).toBeDefined());
    expect(screen.getByRole("button", { name: "Publish" })).toBeDefined();
  });

  test("S7: diverged conflict links to the compared official version in history and warns that proposals target the current version", async () => {
    const diverged = report({
      contradictions: [
        {
          page: { slug: "ink-suppliers", title: "Ink suppliers", version: 2, currentVersion: 3 },
          summary: "Official v2 says 48h; candidate says 120h.",
        },
      ],
    });
    const { app, bar, calls } = await open({
      check: () => diverged,
      promote: () => ({
        body: { outcome: "proposed", report: diverged, proposals: [{ slug: "ink-suppliers", id: "ann_1" }] },
      }),
    });
    const drawer = await startPromotion(app, bar);
    const conflictLink = drawer.getByRole("link", { name: "Ink suppliers" });
    expect(conflictLink.getAttribute("href")).toContain("/wiki/ink-suppliers?about=history&version=2");
    expect(drawer.getByText("(Official v2)")).toBeDefined();
    expect(drawer.getByText(/Conflict comes from official v2; proposals apply to current v3/)).toBeDefined();
    const currentLinks = drawer.getAllByRole("link", { name: "Open current v3" });
    expect(currentLinks[0]?.getAttribute("href")).toContain("/wiki/ink-suppliers");
    expect(currentLinks[0]?.getAttribute("href")).not.toContain("about=history");
    await app.user.click(drawer.getByRole("radio", { name: "Propose fixes to the pages in conflict" }));
    const fix = within(drawer.getByRole("group", { name: "Change to Ink suppliers" }));
    expect(fix.getByText(/Conflict comes from official v2; proposals apply to current v3/)).toBeDefined();
    await app.user.type(fix.getByRole("textbox", { name: "Passage to replace (1)" }), "48h");
    await app.user.type(fix.getByRole("textbox", { name: "Replace with (1)" }), "120h");
    await app.user.click(drawer.getByRole("button", { name: "Propose changes to 1 page" }));
    expect(await screen.findByText("Changes proposed to 1 page")).toBeDefined();
    expect(calls.find((call) => call.path.endsWith("/promote"))?.body).toMatchObject({
      resolution: "propose",
      proposals: [{ slug: "ink-suppliers", targetVersion: 3 }],
    });
  });

  test("S9: changing scope of an official page clarifies that the previous official version stays active until promoted", async () => {
    const { app, bar } = await open({ meta: { docStatus: "official", docKind: "policy" } });
    await chooseOption(app, bar.getByRole("combobox", { name: "Belongs to" }), "Operations");
    const ask = within(
      await screen.findByRole("alertdialog", { name: "Change the official page Press checklist?" }),
    );
    expect(
      ask.getByText(
        /The new version will belong to Operations in review\. The previous official version remains active in Business CI under its previous scope/,
      ),
    ).toBeDefined();
    expect(ask.queryByText(/at once/) === null).toBe(true);
  });
});

describe("discrete PageStatusStrip (status pill and watchers CI indicator)", () => {
  const watcher = (over: Partial<KnowledgeWatcher> = {}): KnowledgeWatcher => ({
    id: "kw_strip",
    name: "Discount ceiling",
    databaseId: "db_1",
    pageId: "kp_press",
    sectorId: null,
    query: { agg: "count" },
    assertion: { op: "lte", value: 10 },
    status: "active",
    fireCount: 0,
    lastCheckedAt: null,
    lastFiredAt: null,
    createdAt: "2026-11-14T12:00:00.000Z",
    updatedAt: "2026-11-14T12:00:00.000Z",
    createdBy: { type: "person", id: "usr_ana" },
    ...over,
  });

  test("shows calm status pills for Draft, Official, In review and Archived and opens About governance on click", async () => {
    const cases = [
      { meta: { docStatus: "draft", officialVersion: null }, label: "Draft", state: "draft" },
      { meta: { docStatus: "official", officialVersion: 2 }, label: "Official", state: "official" },
      { meta: { docStatus: "draft", officialVersion: 1 }, label: "In review · v1", state: "in_review" },
      { meta: { docStatus: "archived", officialVersion: null }, label: "Archived", state: "archived" },
    ] as const;

    for (const item of cases) {
      const server = newServer();
      governed(server, { meta: item.meta });
      const app = await renderApp({ path: PAGE, signedInAs: "usr_ana", server });
      const strip = await screen.findByRole("toolbar", { name: "Page status" });
      const pill = within(strip).getByRole("button", { name: item.label });
      expect(pill.getAttribute("data-status")).toBe(item.state);
      // Pages with no active watchers stay uncluttered.
      expect(within(strip).queryByRole("button", { name: /premise/i }) === null).toBe(true);
      await app.user.click(pill);
      expect(await screen.findByRole("region", { name: "Where this page stands" })).toBeDefined();
      await app.user.keyboard("{Escape}");
      await waitFor(() => expect(document.activeElement === pill).toBe(true));
      app.unmount();
    }
  });

  test("shows neutral active watcher count even with historical fireCount, and hides on 403/4403 revocation", async () => {
    const server = newServer();
    governed(server, {
      watchers: [watcher({ id: "kw_1", fireCount: 2, lastFiredAt: "2026-11-14T12:00:00.000Z" })],
    });
    const app = await renderApp({
      path: PAGE,
      signedInAs: "usr_ana",
      server,
      wikiSocket: FakeCollabSocket as unknown as new (url: string) => WebSocket,
    });
    const strip = await screen.findByRole("toolbar", { name: "Page status" });
    const watcherBtn = await within(strip).findByRole("button", { name: "1 watched premise" });
    expect(watcherBtn.getAttribute("data-watchers")).toBe("active");
    expect(within(strip).queryByRole("button", { name: /challenged/i }) === null).toBe(true);
    await app.user.click(watcherBtn);
    expect(await screen.findByRole("dialog", { name: "Premises watched" })).toBeDefined();
    await app.user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Premises watched" }) === null).toBe(true),
    );

    // 4403 revocation suppresses click immediately in the same tick and hides the cached pill.
    const sock = FakeCollabSocket.instances[0];
    expect(sock).toBeDefined();
    await act(async () => {
      sock?.serverClose(4403, "access-revoked");
      fireEvent.click(watcherBtn);
    });
    expect(screen.queryByRole("dialog", { name: "Premises watched" }) === null).toBe(true);
    await waitFor(() =>
      expect(within(strip).queryByRole("button", { name: /watched premise/i }) === null).toBe(true),
    );
    app.unmount();

    // A 403 on watchers refetch must synchronously block same-act clicks and hide the cached pill.
    const errServer = newServer();
    governed(errServer, { watchers: [watcher({ id: "kw_2", fireCount: 0 })] });
    const origFetch = errServer.fetch.bind(errServer);
    let failWatchers = false;
    errServer.fetch = (jar) => {
      const inner = origFetch(jar);
      return async (url, init) => {
        if (failWatchers && String(url).includes("/wiki/watchers")) {
          return Response.json({ error: { code: "forbidden", message: "Denied" } }, { status: 403 });
        }
        return inner(url, init);
      };
    };
    const errApp = await renderApp({ path: PAGE, signedInAs: "usr_ana", server: errServer });
    const errStrip = await screen.findByRole("toolbar", { name: "Page status" });
    const cachedPill = await within(errStrip).findByRole("button", { name: "1 watched premise" });
    failWatchers = true;
    await act(async () => {
      await errApp.runtime.queryClient.invalidateQueries({
        predicate: (query) => query.queryKey.includes("listWikiWatchers"),
      });
      // Same-act click before React re-renders must see the live error state and NOT open Watchers.
      fireEvent.click(cachedPill);
    });
    expect(screen.queryByRole("dialog", { name: "Premises watched" }) === null).toBe(true);
    await waitFor(() =>
      expect(within(errStrip).queryByRole("button", { name: /watched premise/i }) === null).toBe(true),
    );
    errApp.unmount();

    // Clicking during an in-flight refetch that resolves to 404 must hide stale cached rules in Watchers.
    const raceServer = newServer();
    governed(raceServer, { watchers: [watcher({ id: "kw_3", name: "Discount ceiling", fireCount: 0 })] });
    const raceOrigFetch = raceServer.fetch.bind(raceServer);
    let failNext = false;
    let releaseRace: (() => void) | null = null;
    raceServer.fetch = (jar) => {
      const inner = raceOrigFetch(jar);
      return async (url, init) => {
        if (failNext && String(url).includes("/wiki/watchers")) {
          await new Promise<void>((resolve) => {
            releaseRace = resolve;
          });
          return Response.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 });
        }
        return inner(url, init);
      };
    };
    const raceApp = await renderApp({ path: PAGE, signedInAs: "usr_ana", server: raceServer });
    const raceStrip = await screen.findByRole("toolbar", { name: "Page status" });
    const racePill = await within(raceStrip).findByRole("button", { name: "1 watched premise" });
    failNext = true;
    const refetchPromise = raceApp.runtime.queryClient.invalidateQueries({
      predicate: (query) => query.queryKey.includes("listWikiWatchers"),
    });
    // Click while the refetch is still in flight, then let the 404 arrive.
    await raceApp.user.click(racePill);
    const raceDialog = within(await screen.findByRole("dialog", { name: "Premises watched" }));
    await waitFor(() => expect(releaseRace !== null).toBe(true));
    await act(async () => {
      releaseRace?.();
      await refetchPromise;
    });
    await waitFor(() =>
      expect(raceDialog.queryByRole("listitem", { name: "Discount ceiling" }) === null).toBe(true),
    );
    expect(raceDialog.queryByRole("button", { name: "Watch a premise" }) === null).toBe(true);
    expect(raceDialog.getByText("The watched premises could not be loaded")).toBeDefined();
    expect(within(raceStrip).queryByRole("button", { name: /watched premise/i }) === null).toBe(true);
    raceApp.unmount();
  });

  test("A7: regular member cannot restore an official policy even before the collab read-only handshake finishes", async () => {
    FakeCollabSocket.autoOpen = false;
    try {
      const server = newServer();
      governed(server, { meta: { docKind: "policy", docStatus: "official", officialVersion: 2 } });
      const app = await renderApp({
        path: `${PAGE}?about=history`,
        signedInAs: "usr_iris",
        server,
        wikiSocket: FakeCollabSocket as unknown as new (url: string) => WebSocket,
      });
      const history = await screen.findByRole("dialog", { name: "History of Press checklist" });
      await app.user.click(within(history).getByRole("button", { name: /Version 1/ }));
      expect(within(history).queryByRole("button", { name: "Restore version 1" }) === null).toBe(true);
      expect(within(history).getByText("Read-only: restoring versions is disabled.")).toBeDefined();
      app.unmount();
    } finally {
      FakeCollabSocket.autoOpen = true;
    }
  });
});
