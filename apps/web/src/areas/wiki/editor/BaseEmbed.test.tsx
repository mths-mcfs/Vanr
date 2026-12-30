import { afterEach, beforeAll, describe, expect, mock, spyOn, test } from "bun:test";
import { Editor as Milkdown, parserCtx, serializerCtx } from "@milkdown/kit/core";
import type { Node } from "@milkdown/kit/prose/model";
import { RouterContextProvider } from "@tanstack/react-router";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QUERY_RETRIES } from "@vanr/client/react";
import { configureWikiMarkdown, wikiMarkdownPlugins } from "@vanr/core/wiki/milkdown";
import { createRef, Suspense } from "react";
import { prosemirrorToYXmlFragment, yXmlFragmentToProseMirrorRootNode } from "y-prosemirror";
import * as Y from "yjs";
import { newServer, newTestRuntime, renderApp } from "../../../../test/app.tsx";
import { FakeCollabSocket } from "../../../../test/live-socket.ts";
import { AppProviders } from "../../../app/context.tsx";
import * as catalogs from "../../../i18n/catalogs.ts";
import type { Catalog } from "../../../i18n/format.ts";
import type { Live } from "../page/collab.ts";
import { BasePickerDialog, parseBaseEmbed, serializeBaseEmbed } from "./BaseEmbed.tsx";
import { Editor, type EditorHandle } from "./Editor.tsx";

const WIKI = "/workspace/workspace_birchwood/wiki";
const PAGE = `${WIKI}/press-checklist`;

let parse: (markdown: string) => Node;
let serialize: (doc: Node) => string;
beforeAll(async () => {
  const editor = await Milkdown.make().config(configureWikiMarkdown).use(wikiMarkdownPlugins).create();
  parse = editor.action((ctx) => ctx.get(parserCtx));
  serialize = editor.action((ctx) => ctx.get(serializerCtx));
});

const textOf = (doc: Y.Doc) => doc.getXmlFragment("prosemirror");
const markdownOf = (doc: Y.Doc) =>
  serialize(yXmlFragmentToProseMirrorRootNode(textOf(doc), parse("").type.schema));

const editorHooks = {
  resolve: () => ({ kind: "missing" as const }),
  open: () => {},
  create: () => {},
  openFile: () => {},
  imageUrl: async () => "",
  href: () => "#",
};

const wikiSocket = FakeCollabSocket as unknown as new (url: string) => WebSocket;

function setPageBody(server: ReturnType<typeof newServer>, body: string) {
  const page = server.wiki.pages.find((each) => each.slug === "press-checklist");
  const latest = page?.versions.at(-1);
  if (latest === undefined) throw new Error("seeded press-checklist page missing");
  latest.body = body;
}

function sharedDocs(body: string): { mine: Y.Doc; theirs: Y.Doc } {
  const mine = new Y.Doc();
  prosemirrorToYXmlFragment(parse(body), textOf(mine));
  const theirs = new Y.Doc();
  Y.applyUpdate(theirs, Y.encodeStateAsUpdate(mine));
  for (const [from, to] of [
    [mine, theirs],
    [theirs, mine],
  ] as const) {
    from.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== "wire") Y.applyUpdate(to, update, "wire");
    });
  }
  return { mine, theirs };
}

afterEach(() => {
  FakeCollabSocket.instances = [];
  FakeCollabSocket.nextScope = "read-write";
  FakeCollabSocket.failHandshake = false;
  FakeCollabSocket.autoOpen = true;
  FakeCollabSocket.holdAcks = false;
  FakeCollabSocket.seed = null;
});

describe("parseBaseEmbed and serializeBaseEmbed", () => {
  test("round-trips JSON and accepts simple key: value lines", () => {
    const ref = { baseId: "db_0001", viewId: "bv_0002" };
    const serialized = serializeBaseEmbed(ref);
    expect(parseBaseEmbed(serialized)).toEqual({ ok: true, ref });
    expect(parseBaseEmbed("baseId: db_0001\nviewId: bv_0002\n")).toEqual({ ok: true, ref });
    expect(parseBaseEmbed("# embedded view\nbaseId: \"db_0001\"\nviewId: 'bv_0002'\n")).toEqual({
      ok: true,
      ref,
    });
  });

  test("falls back safely without throwing on empty, malformed, incomplete, or adversarial inputs", () => {
    expect(parseBaseEmbed("")).toEqual({ ok: false, reason: "empty" });
    expect(parseBaseEmbed("   \n\t  ")).toEqual({ ok: false, reason: "empty" });
    for (const bad of [
      "{not json",
      "[]",
      '{"baseId":"db_1"}',
      '{"viewId":"bv_1"}',
      '{"baseId":123,"viewId":"bv_1"}',
      '{"baseId":"db 1","viewId":"bv_1"}',
      '{"__proto__":{"baseId":"db_1","viewId":"bv_1"}}',
      "baseId: db_1\nextra: nope",
      "baseId: db_1\nbaseId: db_2\nviewId: bv_1",
      "view: table",
      `{"baseId":"${"a".repeat(201)}","viewId":"bv_1"}`,
      "x".repeat(5000),
    ]) {
      expect(parseBaseEmbed(bad)).toEqual({ ok: false, reason: "invalid" });
    }
  });

  test("fenced ```base block round-trips idempotently in the wiki Markdown schema (md1 === md2)", () => {
    const md1 = `Intro.\n\n\`\`\`base\n${serializeBaseEmbed({ baseId: "db_0001", viewId: "bv_0001" })}\n\`\`\`\n\nOutro.\n`;
    const md2 = serialize(parse(md1));
    expect(md2).toBe(md1);
  });
});

describe("embedded Base views on cold-opened wiki pages", () => {
  test("cold-opens a wiki page with a ```base table embed and renders its rows without visiting Files first", async () => {
    const server = newServer();
    const tasks = server.bases.bases.find((each) => each.title === "Tasks");
    const gridView = tasks?.views[0];
    if (tasks === undefined || gridView === undefined) throw new Error("seeded Tasks base missing");

    setPageBody(
      server,
      `# Ops\n\n\`\`\`base\n${serializeBaseEmbed({ baseId: tasks.id, viewId: gridView.id })}\n\`\`\`\n`,
    );

    await renderApp({ path: PAGE, signedInAs: "usr_ana", server });

    const embed = await screen.findByRole("region", { name: "Tasks: Grid" });
    const table = await within(embed).findByRole("table", { name: "Grid" });
    expect(within(table).getByDisplayValue("Wash")).toBeDefined();
    expect(within(table).getByDisplayValue("Dry")).toBeDefined();
    const openLink = within(embed).getByRole("link", { name: "Open Base" });
    expect(openLink.getAttribute("href")).toContain(`/bases/${tasks.id}`);
    expect(within(embed).queryByRole("button", { name: "Change view" })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Code language" })).toBeNull();
  });

  test("renders the exact configured non-default view (e.g. Board) rather than falling back to the first view", async () => {
    const server = newServer();
    const tasks = server.bases.bases.find((each) => each.title === "Tasks");
    if (tasks === undefined) throw new Error("seeded Tasks base missing");
    const statusProp = tasks.table.defs.find((def) => def.type === "status");
    const boardView = {
      id: "bv_custom_board",
      databaseId: tasks.id,
      tableId: tasks.table.id,
      name: "Sprint board",
      type: "board" as const,
      position: "b",
      config: statusProp ? { groupBy: { prop: statusProp.id } } : {},
    };
    tasks.views.push(boardView);

    setPageBody(
      server,
      `\`\`\`base\n${serializeBaseEmbed({ baseId: tasks.id, viewId: boardView.id })}\n\`\`\`\n`,
    );

    await renderApp({ path: PAGE, signedInAs: "usr_ana", server });

    const embed = await screen.findByRole("region", { name: "Tasks: Sprint board" });
    expect(embed.getAttribute("data-view-type")).toBe("board");
    expect(await within(embed).findByText("Wash")).toBeDefined();
    expect(within(embed).queryByRole("table")).toBeNull();
  });

  test("shows an explicit unavailable state when viewId no longer exists (NEVER falls back silently to views[0])", async () => {
    const server = newServer();
    const tasks = server.bases.bases.find((each) => each.title === "Tasks");
    if (tasks === undefined) throw new Error("seeded Tasks base missing");

    setPageBody(
      server,
      `\`\`\`base\n${serializeBaseEmbed({ baseId: tasks.id, viewId: "bv_deleted_view" })}\n\`\`\`\n`,
    );

    await renderApp({ path: PAGE, signedInAs: "usr_ana", server });

    expect(await screen.findByText("The configured view is no longer available in “Tasks”.")).toBeDefined();
    expect(screen.queryByRole("table", { name: "Grid" })).toBeNull();
    expect(screen.queryByDisplayValue("Wash")).toBeNull();
  });

  test("shows explicit forbidden (403) and not-found (404) unavailable states", async () => {
    const server403 = newServer();
    const tasks = server403.bases.bases[0];
    if (tasks === undefined) throw new Error("seeded base missing");
    server403.force("getBase", { kind: "error", status: 403, code: "forbidden" }, 1 + QUERY_RETRIES);
    setPageBody(
      server403,
      `\`\`\`base\n${serializeBaseEmbed({ baseId: tasks.id, viewId: "bv_any" })}\n\`\`\`\n`,
    );
    const first = await renderApp({ path: PAGE, signedInAs: "usr_ana", server: server403 });
    expect(await screen.findByText("You do not have access to this Base.")).toBeDefined();
    first.unmount();

    const server404 = newServer();
    setPageBody(
      server404,
      `\`\`\`base\n${serializeBaseEmbed({ baseId: "db_missing_404", viewId: "bv_any" })}\n\`\`\`\n`,
    );
    await renderApp({ path: PAGE, signedInAs: "usr_ana", server: server404 });
    expect(await screen.findByText("This Base could not be found or was removed.")).toBeDefined();
  });

  test("renders readable fallback for malformed ```base source without throwing", async () => {
    const server = newServer();
    setPageBody(server, "```base\n{broken json\n```\n");
    await renderApp({ path: PAGE, signedInAs: "usr_ana", server });
    expect(await screen.findByText("This Base embed block is invalid or incomplete.")).toBeDefined();
  });
});

describe("/base picker, stale-request protection, double-click guard, and 4409 lock", () => {
  async function mountLiveEditor(
    server: ReturnType<typeof newServer>,
    body: string,
    editable = true,
    existingDoc?: Y.Doc,
  ) {
    const doc = existingDoc ?? new Y.Doc();
    if (existingDoc === undefined) {
      prosemirrorToYXmlFragment(parse(body), textOf(doc));
    }
    const written: Uint8Array[] = [];
    doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== "wire") written.push(update);
    });
    const source = { kind: "live" as const, live: { doc, provider: { awareness: null } } as unknown as Live };
    const ref = createRef<EditorHandle>();
    const { runtime } = newTestRuntime({
      path: PAGE,
      signedInAs: "usr_ana",
      server,
    });
    const renderTree = (isEditable: boolean) => (
      <AppProviders runtime={runtime}>
        <RouterContextProvider router={runtime.router}>
          <Editor
            ref={ref}
            workspaceId="workspace_birchwood"
            source={source}
            editable={isEditable}
            label="Live page"
            pages={[]}
            hooks={editorHooks}
            proposed={{ body, changes: [] }}
            renderChange={() => null}
          />
        </RouterContextProvider>
      </AppProviders>
    );
    const view = await act(async () => render(renderTree(editable)));
    const textbox = await within(view.container).findByRole("textbox", { name: "Live page" });
    await waitFor(() => expect(ref.current).not.toBeNull());
    return {
      ...view,
      doc,
      written,
      ref,
      runtime,
      textbox,
      rerenderEditable: (next: boolean) => act(async () => view.rerender(renderTree(next))),
    };
  }

  test("/base opens picker, guards against stale Base responses and double-click, and inserts ```base", async () => {
    const server = newServer();
    const tasks = server.bases.bases.find((each) => each.title === "Tasks");
    const projects = server.bases.bases.find((each) => each.title === "Projects");
    if (tasks === undefined || projects === undefined) throw new Error("seeded bases missing");
    projects.views.push({
      id: "bv_projects_list",
      databaseId: projects.id,
      tableId: projects.table.id,
      name: "Project list",
      type: "list",
      position: "b",
      config: {},
    });

    let releaseTasks = () => {};
    const tasksGate = new Promise<void>((resolve) => {
      releaseTasks = resolve;
    });
    const originalFetch = server.fetch.bind(server);
    server.fetch = (jar) => {
      const inner = originalFetch(jar);
      return async (input, init) => {
        if (input.endsWith(`/bases/${tasks.id}`)) {
          await tasksGate;
        }
        return inner(input, init);
      };
    };

    const ed = await mountLiveEditor(server, "\n", true);
    try {
      await act(async () => {
        ed.ref.current?.selectRange(1, 1);
        ed.ref.current?.insertText("/base");
      });
      const option = await within(ed.container).findByRole("option", { name: "Base view" });
      await act(async () => {
        fireEvent.mouseDown(option);
      });

      const dialog = await screen.findByRole("dialog", { name: "Embed a Base view" });
      const baseSelect = within(dialog).getByRole("combobox", { name: /Base/ }) as HTMLSelectElement;
      const submitBtn = within(dialog).getByRole("button", { name: "Embed view" }) as HTMLButtonElement;

      await waitFor(() => expect(baseSelect.value).toBe(tasks.id));
      expect(submitBtn.disabled).toBe(true);

      await act(async () => {
        fireEvent.change(baseSelect, { target: { value: projects.id } });
      });

      const viewSelect = (await within(dialog).findByRole("combobox", { name: /View/ })) as HTMLSelectElement;
      await waitFor(() => expect(viewSelect.disabled).toBe(false));
      expect([...viewSelect.options].map((o) => o.value)).toContain("bv_projects_list");

      await act(async () => {
        releaseTasks();
        await Promise.resolve();
      });
      expect(baseSelect.value).toBe(projects.id);
      expect([...viewSelect.options].map((o) => o.value)).not.toContain(tasks.views[0]?.id);

      await act(async () => {
        fireEvent.change(viewSelect, { target: { value: "bv_projects_list" } });
      });
      expect(submitBtn.disabled).toBe(false);

      await act(async () => {
        fireEvent.click(submitBtn);
        fireEvent.click(submitBtn);
      });

      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Embed a Base view" })).toBeNull());
      const md = markdownOf(ed.doc);
      expect(md.match(/```base/g)).toHaveLength(1);
      expect(md).toContain(`"baseId": "${projects.id}"`);
      expect(md).toContain('"viewId": "bv_projects_list"');

      const embed = await screen.findByRole("region", { name: "Projects: Project list" });
      expect(embed.getAttribute("data-view-type")).toBe("list");
    } finally {
      ed.unmount();
    }
  });

  test("mounting a missing-view embed emits zero Yjs updates, and 4409 lock closes picker without writing", async () => {
    const server = newServer();
    const tasks = server.bases.bases.find((each) => each.title === "Tasks");
    if (tasks === undefined) throw new Error("seeded Tasks base missing");
    const body = `\`\`\`base\n${serializeBaseEmbed({ baseId: tasks.id, viewId: "bv_gone" })}\n\`\`\`\n`;

    const ed = await mountLiveEditor(server, body, true);
    try {
      expect(await screen.findByText("The configured view is no longer available in “Tasks”.")).toBeDefined();
      expect(ed.written).toHaveLength(0);

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Change view" }));
      });
      await screen.findByRole("dialog", { name: "Embed a Base view" });
      expect(ed.written).toHaveLength(0);

      await ed.rerenderEditable(false);
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Embed a Base view" })).toBeNull());
      expect(screen.queryByRole("button", { name: "Change view" })).toBeNull();
      expect(ed.written).toHaveLength(0);
      expect(markdownOf(ed.doc)).toBe(body);

      await ed.rerenderEditable(true);
      await act(async () => {
        fireEvent.click(await screen.findByRole("button", { name: "Change view" }));
      });
      const dialog = await screen.findByRole("dialog", { name: "Embed a Base view" });
      const viewSelect = (await within(dialog).findByRole("combobox", { name: /View/ })) as HTMLSelectElement;
      const saveBtn = within(dialog).getByRole("button", { name: "Update view" }) as HTMLButtonElement;
      expect(
        await within(dialog).findByText(
          "The previously selected view is no longer available. Choose a replacement view.",
        ),
      ).toBeDefined();
      expect(viewSelect.value).toBe("");
      expect(saveBtn.disabled).toBe(true);

      await act(async () => {
        fireEvent.change(viewSelect, { target: { value: tasks.views[0]?.id ?? "" } });
      });
      expect(saveBtn.disabled).toBe(false);
      await act(async () => {
        fireEvent.click(saveBtn);
      });

      const embed = await screen.findByRole("region", { name: "Tasks: Grid" });
      expect(await within(embed).findByRole("table", { name: "Grid" })).toBeDefined();
      expect(markdownOf(ed.doc)).toContain(`"viewId": "${tasks.views[0]?.id}"`);
    } finally {
      ed.unmount();
    }
  });

  test("A1: same-tick FakeCollabSocket.serverClose(4409) blocks language switch, source edit, and picker update with zero Yjs updates", async () => {
    const server = newServer();
    const tasks = server.bases.bases.find((each) => each.title === "Tasks");
    const projects = server.bases.bases.find((each) => each.title === "Projects");
    const gridView = tasks?.views[0];
    const projectsView = projects?.views[0];
    if (
      tasks === undefined ||
      projects === undefined ||
      gridView === undefined ||
      projectsView === undefined
    ) {
      throw new Error("seeded bases missing");
    }
    const body = `\`\`\`base\n${serializeBaseEmbed({ baseId: tasks.id, viewId: gridView.id })}\n\`\`\`\n`;
    setPageBody(server, body);
    FakeCollabSocket.seed = (doc) => prosemirrorToYXmlFragment(parse(body), textOf(doc));

    const app = await renderApp({
      path: `${PAGE}?mode=edit`,
      signedInAs: "usr_ana",
      server,
      wikiSocket,
    });
    try {
      const embed = await screen.findByRole("region", { name: "Tasks: Grid" });
      await within(embed).findByRole("table", { name: "Grid" });

      const socket = FakeCollabSocket.instances.at(-1);
      if (socket === undefined) throw new Error("expected live collab socket");

      const langSelect = screen.getByRole("combobox", { name: "Code language" }) as HTMLSelectElement;
      const showCodeBtn = screen.getByRole("button", { name: "Show code" });
      await act(async () => {
        fireEvent.click(showCodeBtn);
      });
      await act(async () => {
        fireEvent.click(within(embed).getByRole("button", { name: "Change view" }));
      });
      const dialog = await screen.findByRole("dialog", { name: "Embed a Base view" });
      const baseSelect = within(dialog).getByRole("combobox", { name: /Base/ }) as HTMLSelectElement;
      await act(async () => {
        fireEvent.change(baseSelect, { target: { value: projects.id } });
      });
      const viewSelect = (await within(dialog).findByRole("combobox", { name: /View/ })) as HTMLSelectElement;
      await waitFor(() => expect(viewSelect.disabled).toBe(false));
      await act(async () => {
        fireEvent.change(viewSelect, { target: { value: projectsView.id } });
      });
      const updateBtn = within(dialog).getByRole("button", { name: "Update view" }) as HTMLButtonElement;
      expect(updateBtn.disabled).toBe(false);

      const sentAfter4409: Uint8Array[] = [];
      const origSend = socket.send.bind(socket);
      socket.send = (data) => {
        const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
        sentAfter4409.push(bytes);
        return origSend(data);
      };

      const codeEl = document.querySelector<HTMLElement>(".wiki-base-embed__source code");

      await act(async () => {
        socket.serverClose(4409, "page-locked");
        fireEvent.change(langSelect, { target: { value: "typescript" } });
        fireEvent.click(updateBtn);
        if (codeEl !== null) {
          fireEvent.paste(codeEl, { clipboardData: { getData: () => "CORRUPTED" } });
        }
      });

      expect(sentAfter4409).toHaveLength(0);
      expect(langSelect.disabled).toBe(true);
      expect(document.querySelectorAll(".wiki-base-embed")).toHaveLength(1);
      expect(document.querySelector(".wiki-code")).toBeNull();
      expect(codeEl?.textContent).not.toContain("CORRUPTED");
      expect(codeEl?.textContent).toContain(tasks.id);
      expect(screen.queryByRole("dialog", { name: "Embed a Base view" })).toBeNull();
    } finally {
      app.unmount();
    }
  });

  test("S1/A5: Change view closes and refuses to overwrite when another Yjs peer edits or removes the base block", async () => {
    const server = newServer();
    const tasks = server.bases.bases.find((each) => each.title === "Tasks");
    const projects = server.bases.bases.find((each) => each.title === "Projects");
    if (tasks === undefined || projects === undefined) throw new Error("seeded bases missing");
    const tasksView = tasks.views[0];
    const projectsView = projects.views[0];
    if (tasksView === undefined || projectsView === undefined) throw new Error("seeded views missing");

    const initialBody = `\`\`\`base\n${serializeBaseEmbed({ baseId: tasks.id, viewId: tasksView.id })}\n\`\`\`\n`;
    const pair = sharedDocs(initialBody);
    const ed = await mountLiveEditor(server, initialBody, true, pair.mine);
    try {
      const embed = await screen.findByRole("region", { name: "Tasks: Grid" });
      await within(embed).findByRole("table", { name: "Grid" });

      await act(async () => {
        fireEvent.click(within(embed).getByRole("button", { name: "Change view" }));
      });
      const dialog = await screen.findByRole("dialog", { name: "Embed a Base view" });
      const saveBtn = within(dialog).getByRole("button", { name: "Update view" }) as HTMLButtonElement;
      await waitFor(() => expect(saveBtn.disabled).toBe(false));

      const peerJson = serializeBaseEmbed({ baseId: projects.id, viewId: projectsView.id });
      await act(async () => {
        const block = textOf(pair.theirs).get(0);
        const yText = block instanceof Y.XmlElement ? block.get(0) : undefined;
        if (!(yText instanceof Y.XmlText)) throw new Error("expected code block text");
        yText.delete(0, yText.length);
        yText.insert(0, peerJson);
        fireEvent.click(saveBtn);
      });

      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Embed a Base view" })).toBeNull());
      expect(markdownOf(pair.mine)).toContain(`"baseId": "${projects.id}"`);
      expect(markdownOf(pair.theirs)).toContain(`"baseId": "${projects.id}"`);

      const updatedEmbed = await screen.findByRole("region", { name: "Projects: Grid" });
      await act(async () => {
        fireEvent.click(within(updatedEmbed).getByRole("button", { name: "Change view" }));
      });
      await screen.findByRole("dialog", { name: "Embed a Base view" });

      await act(async () => {
        const frag = textOf(pair.theirs);
        frag.delete(0, frag.length);
        const para = new Y.XmlElement("paragraph");
        para.insert(0, [new Y.XmlText("Replaced by peer")]);
        frag.insert(0, [para]);
      });

      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Embed a Base view" })).toBeNull());
      expect(markdownOf(pair.mine)).toContain("Replaced by peer");
      expect(markdownOf(pair.mine)).not.toContain("```base");
    } finally {
      ed.unmount();
    }
  });

  test("S2: /base tracks its original paragraph across selection moves and cancels if another peer deletes it", async () => {
    const server = newServer();
    const tasks = server.bases.bases.find((each) => each.title === "Tasks");
    const tasksView = tasks?.views[0];
    if (tasks === undefined || tasksView === undefined) throw new Error("seeded Tasks base missing");

    const body1 = "Alpha\n\nTarget\n\nOmega\n";
    const pair1 = sharedDocs(body1);
    const ed1 = await mountLiveEditor(server, body1, true, pair1.mine);
    try {
      await act(async () => {
        ed1.ref.current?.selectRange(8, 14);
        ed1.ref.current?.insertText("/base");
      });
      const option = await within(ed1.container).findByRole("option", { name: "Base view" });
      await act(async () => {
        fireEvent.mouseDown(option);
      });
      const dialog = await screen.findByRole("dialog", { name: "Embed a Base view" });
      const embedBtn = within(dialog).getByRole("button", { name: "Embed view" }) as HTMLButtonElement;
      await waitFor(() => expect(embedBtn.disabled).toBe(false));

      await act(async () => {
        textOf(pair1.theirs).delete(1, 1);
      });

      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Embed a Base view" })).toBeNull());
      expect(markdownOf(pair1.mine)).not.toContain("```base");
      expect(markdownOf(pair1.mine)).toBe("Alpha\n\nOmega\n");
    } finally {
      ed1.unmount();
    }

    const body2 = "Alpha\n\nTarget\n\nOmega\n";
    const pair2 = sharedDocs(body2);
    const ed2 = await mountLiveEditor(server, body2, true, pair2.mine);
    try {
      await act(async () => {
        ed2.ref.current?.selectRange(8, 14);
        ed2.ref.current?.insertText("/base");
      });
      const option = await within(ed2.container).findByRole("option", { name: "Base view" });
      await act(async () => {
        fireEvent.mouseDown(option);
      });
      const dialog = await screen.findByRole("dialog", { name: "Embed a Base view" });
      const embedBtn = within(dialog).getByRole("button", { name: "Embed view" }) as HTMLButtonElement;
      await waitFor(() => expect(embedBtn.disabled).toBe(false));

      await act(async () => {
        ed2.ref.current?.selectRange(12, 12);
      });
      await act(async () => {
        fireEvent.click(embedBtn);
      });

      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Embed a Base view" })).toBeNull());
      const md = markdownOf(pair2.mine);
      expect(md.indexOf("Alpha")).toBeLessThan(md.indexOf("```base"));
      expect(md.indexOf("```base")).toBeLessThan(md.indexOf("Omega"));
    } finally {
      ed2.unmount();
    }
  });

  test("S2 survival: /base keeps the dialog open and inserts at the exact target after remote sibling edits and insertions before it", async () => {
    const server = newServer();
    const projects = server.bases.bases.find((each) => each.title === "Projects");
    const projectsView = projects?.views[0];
    if (projects === undefined || projectsView === undefined) throw new Error("seeded Projects base missing");

    const body1 = "One\n\nMiddle\n\nThree\n";
    const pair1 = sharedDocs(body1);
    const ed1 = await mountLiveEditor(server, body1, true, pair1.mine);
    try {
      await act(async () => {
        ed1.ref.current?.selectRange(6, 12);
        ed1.ref.current?.insertText("/base");
      });
      const option = await within(ed1.container).findByRole("option", { name: "Base view" });
      await act(async () => {
        fireEvent.mouseDown(option);
      });
      const dialog = await screen.findByRole("dialog", { name: "Embed a Base view" });
      const baseSelect = within(dialog).getByRole("combobox", { name: /Base/ }) as HTMLSelectElement;
      await waitFor(() => expect(baseSelect.disabled).toBe(false));
      await act(async () => {
        fireEvent.change(baseSelect, { target: { value: projects.id } });
      });
      const viewSelect = (await within(dialog).findByRole("combobox", { name: /View/ })) as HTMLSelectElement;
      const embedBtn = within(dialog).getByRole("button", { name: "Embed view" }) as HTMLButtonElement;
      await waitFor(() => {
        expect(viewSelect.value).toBe(projectsView.id);
        expect(embedBtn.disabled).toBe(false);
      });

      await act(async () => {
        const three = textOf(pair1.theirs).get(2);
        const yText = three instanceof Y.XmlElement ? three.get(0) : undefined;
        if (!(yText instanceof Y.XmlText)) throw new Error("expected Three paragraph text");
        yText.insert(yText.length, "!");
      });

      expect(screen.getByRole("dialog", { name: "Embed a Base view" })).toBeDefined();
      expect(baseSelect.value).toBe(projects.id);
      expect(viewSelect.value).toBe(projectsView.id);
      expect(embedBtn.disabled).toBe(false);

      await act(async () => {
        fireEvent.click(embedBtn);
      });
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Embed a Base view" })).toBeNull());
      const md1 = markdownOf(pair1.mine);
      expect(md1).toContain(`"baseId": "${projects.id}"`);
      expect(md1).toContain(`"viewId": "${projectsView.id}"`);
      expect(md1.indexOf("One")).toBeLessThan(md1.indexOf("```base"));
      expect(md1.indexOf("```base")).toBeLessThan(md1.indexOf("Three!"));
    } finally {
      ed1.unmount();
    }

    const body2 = "One\n\nMiddle\n\nThree\n";
    const pair2 = sharedDocs(body2);
    const ed2 = await mountLiveEditor(server, body2, true, pair2.mine);
    try {
      await act(async () => {
        ed2.ref.current?.selectRange(6, 12);
        ed2.ref.current?.insertText("/base");
      });
      const option = await within(ed2.container).findByRole("option", { name: "Base view" });
      await act(async () => {
        fireEvent.mouseDown(option);
      });
      const dialog = await screen.findByRole("dialog", { name: "Embed a Base view" });
      const baseSelect = within(dialog).getByRole("combobox", { name: /Base/ }) as HTMLSelectElement;
      await waitFor(() => expect(baseSelect.disabled).toBe(false));
      await act(async () => {
        fireEvent.change(baseSelect, { target: { value: projects.id } });
      });
      const viewSelect = (await within(dialog).findByRole("combobox", { name: /View/ })) as HTMLSelectElement;
      const embedBtn = within(dialog).getByRole("button", { name: "Embed view" }) as HTMLButtonElement;
      await waitFor(() => {
        expect(viewSelect.value).toBe(projectsView.id);
        expect(embedBtn.disabled).toBe(false);
      });

      await act(async () => {
        const zero = new Y.XmlElement("paragraph");
        zero.insert(0, [new Y.XmlText("Zero")]);
        textOf(pair2.theirs).insert(0, [zero]);
      });

      await act(async () => {
        ed2.ref.current?.selectRange(16, 16);
      });

      expect(screen.getByRole("dialog", { name: "Embed a Base view" })).toBeDefined();
      expect(baseSelect.value).toBe(projects.id);
      expect(viewSelect.value).toBe(projectsView.id);

      await act(async () => {
        fireEvent.click(embedBtn);
      });
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Embed a Base view" })).toBeNull());
      const md2 = markdownOf(pair2.mine);
      expect(md2).toContain(`"baseId": "${projects.id}"`);
      expect(md2.indexOf("Zero")).toBeLessThan(md2.indexOf("One"));
      expect(md2.indexOf("One")).toBeLessThan(md2.indexOf("```base"));
      expect(md2.indexOf("```base")).toBeLessThan(md2.indexOf("Three"));
    } finally {
      ed2.unmount();
    }
  });

  test("S3/A4: /base leaves caret in a visible trailing paragraph and folded base source blocks accidental typing/paste", async () => {
    const server = newServer();
    const tasks = server.bases.bases.find((each) => each.title === "Tasks");
    const tasksView = tasks?.views[0];
    if (tasks === undefined || tasksView === undefined) throw new Error("seeded Tasks base missing");

    const ed = await mountLiveEditor(server, "\n", true);
    try {
      await act(async () => {
        ed.ref.current?.selectRange(1, 1);
        ed.ref.current?.insertText("/base");
      });
      const option = await within(ed.container).findByRole("option", { name: "Base view" });
      await act(async () => {
        fireEvent.mouseDown(option);
      });
      const dialog = await screen.findByRole("dialog", { name: "Embed a Base view" });
      const embedBtn = within(dialog).getByRole("button", { name: "Embed view" }) as HTMLButtonElement;
      await waitFor(() => expect(embedBtn.disabled).toBe(false));
      await act(async () => {
        fireEvent.click(embedBtn);
      });
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Embed a Base view" })).toBeNull());

      await act(async () => {
        ed.ref.current?.insertText("My note");
      });
      const md = markdownOf(ed.doc);
      expect(md).toContain("My note");
      const fenceMatch = md.match(/```base\n([\s\S]*?)\n```/);
      expect(parseBaseEmbed(fenceMatch?.[1] ?? "")).toEqual({
        ok: true,
        ref: { baseId: tasks.id, viewId: tasksView.id },
      });

      await act(async () => {
        ed.ref.current?.selectRange(1, 1);
        ed.ref.current?.insertText("XYZ");
      });
      const mdAfterBlocked = markdownOf(ed.doc);
      expect(mdAfterBlocked).not.toContain("XYZ");
      expect(mdAfterBlocked).toBe(md);

      await act(async () => {
        fireEvent.click(within(ed.container).getByRole("button", { name: "Show code" }));
      });
      await act(async () => {
        ed.ref.current?.selectRange(1, 1);
        ed.ref.current?.insertText(" ");
      });
      expect(markdownOf(ed.doc)).toContain("```base\n {");
    } finally {
      ed.unmount();
    }

    const onlyBase = `\`\`\`base\n${serializeBaseEmbed({ baseId: tasks.id, viewId: tasksView.id })}\n\`\`\`\n`;
    setPageBody(server, onlyBase);
    FakeCollabSocket.seed = (doc) => prosemirrorToYXmlFragment(parse(onlyBase), textOf(doc));
    const app = await renderApp({
      path: `${PAGE}?mode=edit`,
      signedInAs: "usr_ana",
      server,
      wikiSocket,
    });
    try {
      await screen.findByRole("region", { name: "Tasks: Grid" });
      const titleInput = await screen.findByRole("textbox", { name: "Page title" });
      await act(async () => {
        fireEvent.keyDown(titleInput, { key: "Enter" });
      });
      const codeEl = document.querySelector<HTMLElement>(".wiki-base-embed__source code");
      expect(codeEl?.contentEditable).toBe("false");
      await act(async () => {
        if (codeEl !== null) {
          fireEvent.paste(codeEl, { clipboardData: { getData: () => "XYZ" } });
        }
      });
      expect(parseBaseEmbed(codeEl?.textContent ?? "")).toEqual({
        ok: true,
        ref: { baseId: tasks.id, viewId: tasksView.id },
      });
    } finally {
      app.unmount();
    }
  });

  test("S4/A2: cached data never enables submit when listBases or getBase fails with 403, 404, or 503", async () => {
    for (const status of [403, 404, 503] as const) {
      const server = newServer();
      const tasks = server.bases.bases.find((each) => each.title === "Tasks");
      const tasksView = tasks?.views[0];
      if (tasks === undefined || tasksView === undefined) throw new Error("seeded Tasks base missing");

      const body = `\`\`\`base\n${serializeBaseEmbed({ baseId: tasks.id, viewId: tasksView.id })}\n\`\`\`\n`;
      const ed = await mountLiveEditor(server, body, true);
      try {
        const embed = await screen.findByRole("region", { name: "Tasks: Grid" });
        await within(embed).findByRole("table", { name: "Grid" });

        server.force("getBase", { kind: "error", status, code: "failed" }, 1 + QUERY_RETRIES);
        await act(async () => {
          fireEvent.click(within(embed).getByRole("button", { name: "Change view" }));
        });
        const dialog = await screen.findByRole("dialog", { name: "Embed a Base view" });
        expect(await within(dialog).findByText("Could not load the views of this Base.")).toBeDefined();
        const saveBtn = within(dialog).getByRole("button", { name: "Update view" }) as HTMLButtonElement;
        expect(saveBtn.disabled).toBe(true);
        await act(async () => {
          fireEvent.click(saveBtn);
        });
        expect(ed.written).toHaveLength(0);
        await act(async () => {
          fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
        });

        server.unforce("getBase");
        server.force("listBases", { kind: "error", status, code: "failed" }, 1 + QUERY_RETRIES);
        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: "Change view" }));
        });
        const dialog2 = await screen.findByRole("dialog", { name: "Embed a Base view" });
        expect(await within(dialog2).findByText("Could not load Bases.")).toBeDefined();
        const saveBtn2 = within(dialog2).getByRole("button", { name: "Update view" }) as HTMLButtonElement;
        expect(saveBtn2.disabled).toBe(true);
        expect(ed.written).toHaveLength(0);
      } finally {
        ed.unmount();
      }
    }
  });

  test("A3: Change view clears selection and requires explicit choice when the selected view is removed on refresh", async () => {
    const server = newServer();
    const tasks = server.bases.bases.find((each) => each.title === "Tasks");
    if (tasks === undefined) throw new Error("seeded Tasks base missing");
    const extraView = {
      id: "bv_temp_list",
      databaseId: tasks.id,
      tableId: tasks.table.id,
      name: "Temporary list",
      type: "list" as const,
      position: "b",
      config: {},
    };
    tasks.views.push(extraView);

    const body = `\`\`\`base\n${serializeBaseEmbed({ baseId: tasks.id, viewId: extraView.id })}\n\`\`\`\n`;
    const ed = await mountLiveEditor(server, body, true);
    try {
      const embed = await screen.findByRole("region", { name: "Tasks: Temporary list" });
      await act(async () => {
        fireEvent.click(within(embed).getByRole("button", { name: "Change view" }));
      });
      const dialog = await screen.findByRole("dialog", { name: "Embed a Base view" });
      const viewSelect = (await within(dialog).findByRole("combobox", { name: /View/ })) as HTMLSelectElement;
      const saveBtn = within(dialog).getByRole("button", { name: "Update view" }) as HTMLButtonElement;
      await waitFor(() => expect(viewSelect.value).toBe(extraView.id));
      expect(saveBtn.disabled).toBe(false);

      tasks.views = tasks.views.filter((each) => each.id !== extraView.id);
      await act(async () => {
        await ed.runtime.queryClient.invalidateQueries();
      });

      await waitFor(() => expect(viewSelect.value).toBe(""));
      expect(saveBtn.disabled).toBe(true);
      expect(
        within(dialog).getByText(
          "The previously selected view is no longer available. Choose a replacement view.",
        ),
      ).toBeDefined();
      await act(async () => {
        fireEvent.click(saveBtn);
      });
      expect(ed.written).toHaveLength(0);
    } finally {
      ed.unmount();
    }
  });

  test("A6: New row failure (403/404/503) in an embedded Base view renders an explicit error alert", async () => {
    const server = newServer();
    const tasks = server.bases.bases.find((each) => each.title === "Tasks");
    if (tasks === undefined) throw new Error("seeded Tasks base missing");
    const statusProp = tasks.table.defs.find((def) => def.type === "status");
    const groupedList = {
      id: "bv_grouped_list",
      databaseId: tasks.id,
      tableId: tasks.table.id,
      name: "Grouped list",
      type: "list" as const,
      position: "b",
      config: statusProp ? { groupBy: { prop: statusProp.id } } : {},
    };
    tasks.views.push(groupedList);
    setPageBody(
      server,
      `\`\`\`base\n${serializeBaseEmbed({ baseId: tasks.id, viewId: groupedList.id })}\n\`\`\`\n`,
    );

    server.force("createBaseTableRow", { kind: "error", status: 403, code: "forbidden" }, 1 + QUERY_RETRIES);

    const app = await renderApp({ path: PAGE, signedInAs: "usr_ana", server });
    try {
      const embed = await screen.findByRole("region", { name: "Tasks: Grouped list" });
      const newRowButtons = await within(embed).findAllByRole("button", { name: /^New row in / });
      await act(async () => {
        fireEvent.click(newRowButtons[0] as HTMLElement);
      });
      const alert = await within(embed).findByRole("alert");
      expect(alert.textContent?.trim().length).toBeGreaterThan(0);
    } finally {
      app.unmount();
    }
  });

  async function deferFilesCatalog() {
    const originalLoadCatalog = catalogs.loadCatalog;
    const realFilesCatalog = await originalLoadCatalog("files", "en");
    let releaseFiles = (_catalog: Catalog) => {};
    const pendingFiles = new Promise<Catalog>((resolve) => {
      releaseFiles = resolve;
    });
    let calls = 0;
    const spy = spyOn(catalogs, "loadCatalog").mockImplementation((namespace, locale) => {
      if (namespace === "files" && locale === "en") {
        calls += 1;
        return pendingFiles;
      }
      return originalLoadCatalog(namespace, locale);
    });
    return {
      get calls() {
        return calls;
      },
      resolve: () =>
        act(async () => {
          releaseFiles(realFilesCatalog);
          await pendingFiles;
        }),
      restore: () => spy.mockRestore(),
    };
  }

  test("cold files catalog keeps editor mounted without triggering outer Suspense fallback when /base opens", async () => {
    const filesCatalog = await deferFilesCatalog();
    const server = newServer();
    const body = "Keep me alive\n";
    const doc = new Y.Doc();
    prosemirrorToYXmlFragment(parse(body), textOf(doc));
    const source = { kind: "live" as const, live: { doc, provider: { awareness: null } } as unknown as Live };
    const ref = createRef<EditorHandle>();
    const { runtime } = newTestRuntime({
      path: PAGE,
      signedInAs: "usr_ana",
      server,
    });
    let fallbackRenders = 0;
    function OuterFallback() {
      fallbackRenders += 1;
      return <div data-testid="outer-route-fallback" />;
    }

    const view = await act(async () =>
      render(
        <AppProviders runtime={runtime}>
          <RouterContextProvider router={runtime.router}>
            <Suspense fallback={<OuterFallback />}>
              <Editor
                ref={ref}
                workspaceId="workspace_birchwood"
                source={source}
                editable
                label="Live page"
                pages={[]}
                hooks={editorHooks}
                proposed={{ body, changes: [] }}
                renderChange={() => null}
              />
            </Suspense>
          </RouterContextProvider>
        </AppProviders>,
      ),
    );
    try {
      const initialTextbox = await within(view.container).findByRole("textbox", { name: "Live page" });
      await waitFor(() => expect(ref.current).not.toBeNull());

      await act(async () => {
        ref.current?.selectRange(14, 14);
        ref.current?.insertText(" /base");
      });
      const option = await within(view.container).findByRole("option", { name: "Base view" });
      await act(async () => {
        fireEvent.mouseDown(option);
      });

      expect(filesCatalog.calls).toBeGreaterThan(0);
      expect(fallbackRenders).toBe(0);
      expect(screen.queryByTestId("outer-route-fallback")).toBeNull();
      expect(screen.queryByRole("dialog", { name: "Embed a Base view" })).toBeNull();
      expect(within(view.container).getByRole("textbox", { name: "Live page", hidden: true })).toBe(
        initialTextbox,
      );
      expect(markdownOf(doc)).toContain("Keep me alive");

      await filesCatalog.resolve();

      const dialog = await screen.findByRole("dialog", { name: "Embed a Base view" });
      expect(dialog).toBeDefined();
      expect(fallbackRenders).toBe(0);
      expect(within(view.container).getByRole("textbox", { name: "Live page", hidden: true })).toBe(
        initialTextbox,
      );
      expect(markdownOf(doc)).toContain("Keep me alive");
    } finally {
      filesCatalog.restore();
      view.unmount();
    }
  });

  test("BasePickerDialog closes cleanly when editable becomes false while files catalog is suspended", async () => {
    const filesCatalog = await deferFilesCatalog();
    const server = newServer();
    const { runtime } = newTestRuntime({
      path: PAGE,
      signedInAs: "usr_ana",
      server,
    });
    const onClose = mock(() => {});
    let fallbackRenders = 0;
    function OuterFallback() {
      fallbackRenders += 1;
      return <div data-testid="outer-route-fallback" />;
    }

    const renderPicker = (editable: boolean) => (
      <AppProviders runtime={runtime}>
        <RouterContextProvider router={runtime.router}>
          <Suspense fallback={<OuterFallback />}>
            <BasePickerDialog
              workspaceId="workspace_birchwood"
              mode="insert"
              initial={null}
              editable={editable}
              onSelect={() => {}}
              onClose={onClose}
            />
          </Suspense>
        </RouterContextProvider>
      </AppProviders>
    );

    const view = await act(async () => render(renderPicker(true)));
    try {
      expect(filesCatalog.calls).toBeGreaterThan(0);
      expect(fallbackRenders).toBe(0);
      expect(onClose).not.toHaveBeenCalled();

      await act(async () => {
        view.rerender(renderPicker(false));
      });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(fallbackRenders).toBe(0);

      await filesCatalog.resolve();
      expect(screen.queryByRole("dialog", { name: "Embed a Base view" })).toBeNull();
      expect(fallbackRenders).toBe(0);
    } finally {
      filesCatalog.restore();
      view.unmount();
    }
  });
});
