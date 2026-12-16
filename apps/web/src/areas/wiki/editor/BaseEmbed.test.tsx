// Embedded Base views in wiki pages: safe parsing/serialization, Markdown round-trip, cold-open
// rendering across view types, explicit unavailable/missing-view states (never silently falling back
// to the first view), `/base` picker with stale-request and double-click guards, and zero-Yjs-write
// isolation in read-only and 4409-locked states.
import { beforeAll, describe, expect, test } from "bun:test";
import { Editor as Milkdown, parserCtx, serializerCtx } from "@milkdown/kit/core";
import type { Node } from "@milkdown/kit/prose/model";
import { RouterContextProvider } from "@tanstack/react-router";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QUERY_RETRIES } from "@vanr/client/react";
import { configureWikiMarkdown, wikiMarkdownPlugins } from "@vanr/engine/wiki/milkdown";
import { createRef } from "react";
import { prosemirrorToYXmlFragment, yXmlFragmentToProseMirrorRootNode } from "y-prosemirror";
import * as Y from "yjs";
import { newServer, newTestRuntime, renderApp } from "../../../../test/app.tsx";
import { AppProviders } from "../../../app/context.tsx";
import type { Live } from "../page/collab.ts";
import { parseBaseEmbed, serializeBaseEmbed } from "./BaseEmbed.tsx";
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

function setPageBody(server: ReturnType<typeof newServer>, body: string) {
  const page = server.wiki.pages.find((each) => each.slug === "press-checklist");
  const latest = page?.versions.at(-1);
  if (latest === undefined) throw new Error("seeded press-checklist page missing");
  latest.body = body;
}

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
    // Read-only page hides change-view and language-picker controls.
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
  async function mountLiveEditor(server: ReturnType<typeof newServer>, body: string, editable = true) {
    const doc = new Y.Doc();
    prosemirrorToYXmlFragment(parse(body), textOf(doc));
    const written: Uint8Array[] = [];
    doc.on("update", (update: Uint8Array) => written.push(update));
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

    // Hold only Tasks' getBase response so Projects resolves first and Tasks arrives late (stale).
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

      // While Tasks' getBase is still pending, submit stays disabled.
      await waitFor(() => expect(baseSelect.value).toBe(tasks.id));
      expect(submitBtn.disabled).toBe(true);

      // Switch to Projects while Tasks is still in flight.
      await act(async () => {
        fireEvent.change(baseSelect, { target: { value: projects.id } });
      });

      const viewSelect = (await within(dialog).findByRole("combobox", { name: /View/ })) as HTMLSelectElement;
      await waitFor(() => expect(viewSelect.disabled).toBe(false));
      expect([...viewSelect.options].map((o) => o.value)).toContain("bv_projects_list");

      // Now release the stale Tasks response: Projects' view list and selection stay intact.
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

      // Double-click submit rapidly: only one ```base block is inserted.
      await act(async () => {
        fireEvent.click(submitBtn);
        fireEvent.click(submitBtn);
      });

      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Embed a Base view" })).toBeNull());
      const md = markdownOf(ed.doc);
      expect(md.match(/```base/g)).toHaveLength(1);
      expect(md).toContain(`"baseId": "${projects.id}"`);
      expect(md).toContain('"viewId": "bv_projects_list"');

      // The inserted block mounts and renders the chosen Projects list view.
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

      // Open reconfigure picker in edit mode.
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Change view" }));
      });
      await screen.findByRole("dialog", { name: "Embed a Base view" });
      expect(ed.written).toHaveLength(0);

      // Lock 4409 drops editable to false: picker closes immediately, edit controls vanish, zero Yjs writes.
      await ed.rerenderEditable(false);
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Embed a Base view" })).toBeNull());
      expect(screen.queryByRole("button", { name: "Change view" })).toBeNull();
      expect(ed.written).toHaveLength(0);
      expect(markdownOf(ed.doc)).toBe(body);

      // Re-enable edit mode and successfully reconfigure to the valid Grid view.
      await ed.rerenderEditable(true);
      await act(async () => {
        fireEvent.click(await screen.findByRole("button", { name: "Change view" }));
      });
      const dialog = await screen.findByRole("dialog", { name: "Embed a Base view" });
      const saveBtn = within(dialog).getByRole("button", { name: "Update view" }) as HTMLButtonElement;
      await waitFor(() => expect(saveBtn.disabled).toBe(false));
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
});
