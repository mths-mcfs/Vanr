import { describe, expect, test } from "bun:test";
import { EditorView } from "@codemirror/view";
import { act, screen, waitFor, within } from "@testing-library/react";
import type { FakeServer } from "../../../dev/fake-server.ts";
import { newServer, renderApp } from "../../../test/app.tsx";
import { givenAnswers } from "./Simulate.tsx";
import { invoiceSpec, run, sector, WORKSPACE, withProcesses } from "./testing.test.ts";

const EDITOR = `/workspace/${WORKSPACE}/processes/prc_invoices`;

async function openEditor(
  prepare?: (fake: ReturnType<typeof withProcesses>, server: FakeServer) => void,
  signedInAs = "usr_ana",
  path = EDITOR,
  title = "Pay supplier invoices",
) {
  const server = newServer();
  const fake = withProcesses(server);
  prepare?.(fake, server);
  const app = await renderApp({ path, signedInAs, server });
  await screen.findByRole("heading", { level: 1, name: title });
  return { app, fake };
}

type App = Awaited<ReturnType<typeof openEditor>>["app"];

/** Holds every save of a process (its PATCH) until the returned function is called. */
function holdSaves(server: FakeServer): () => void {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fetchOf = server.fetch.bind(server);
  server.fetch = (jar) => {
    const inner = fetchOf(jar);
    return async (url, init) => {
      if ((init.method ?? "GET").toUpperCase() === "PATCH") await held;
      return inner(url, init);
    };
  };
  return () => release();
}

const ONBOARD = `/workspace/${WORKSPACE}/processes/prc_onboard`;

const mode = (name: "Document" | "Flow" | "Code") =>
  within(screen.getByRole("group", { name: "View" })).getByRole("button", { name });

const KINDS = [
  "Code",
  "Read a base",
  "Agent task",
  "Parallel fan-out",
  "Policy check",
  "Debate",
  "Wait",
  "Wait for an event",
  "Ask a person",
  "Connector action",
  "Change the workspace",
].join("|");
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The row of a step in the document: its place, its title, then its kind. */
const stepRow = (name: string) =>
  screen.queryByRole("link", { name: new RegExp(`^\\d+\\s?${escaped(name)}\\s?(${KINDS})`) });

/** Opens a step of the document on its own. */
async function openStep(app: App, name: string) {
  const row = stepRow(name);
  if (row === null) throw new Error(`no step ${name} in the document`);
  await app.user.click(row);
  return within(await screen.findByRole("region", { name }));
}

/** Back from a sub-view to the process. */
async function back(app: App, name = "Pay supplier invoices") {
  await app.user.click(screen.getByRole("link", { name: `Back to ${name}` }));
  await screen.findByRole("group", { name: "View" });
}

/** Opens one of the process's sub-views from its row. */
async function openPanel(app: App, name: "Versions" | "Dry run" | "Runs") {
  await app.user.click(screen.getByRole("link", { name: new RegExp(`^${name}`) }));
}

/** The screen's "more" menu, open. */
async function more(app: App) {
  await app.user.click(await screen.findByRole("button", { name: "More actions" }));
  return within(await screen.findByRole("menu"));
}

/** Picks an action of the "more" menu. */
async function choose(app: App, name: string) {
  await app.user.click((await more(app)).getByRole("menuitem", { name }));
}

/** Whether an action of the "more" menu is offered but cannot be taken now; the menu closes again. */
async function unavailable(app: App, name: string) {
  const item = (await more(app)).getByRole("menuitem", { name });
  const off = item.getAttribute("aria-disabled") === "true";
  await app.user.keyboard("{Escape}");
  return off;
}

function codeView(): EditorView {
  const content = document.querySelector<HTMLElement>(".processes__code-editor .cm-content");
  const view = content === null ? null : EditorView.findFromDOM(content);
  if (view === null) throw new Error("the code view is not open");
  return view;
}
const code = () => codeView().state.doc.toString();
const setCode = (text: string) =>
  act(() => {
    const view = codeView();
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
  });

describe("the process editor's three views", () => {
  test("an edit in any view shows in the other two, over one spec", async () => {
    const { app } = await openEditor();
    // With no draft, the editor starts from the version runs use.
    const check = await openStep(app, "Check the invoice");
    expect(check.getByRole("textbox", { name: "Instructions" })).toHaveProperty(
      "value",
      "Match the invoice to the order.",
    );
    expect(check.getByText("First")).toBeDefined();
    await app.user.clear(check.getByRole("textbox", { name: "Title" }));
    await app.user.type(check.getByRole("textbox", { name: "Title" }), "Check it");
    await back(app);
    expect(screen.getByText("Unsaved changes")).toBeDefined();
    expect(stepRow("Check it") !== null).toBe(true);

    await app.user.click(mode("Flow"));
    const canvas = await screen.findByRole("region", { name: "Process flow" });
    const card = canvas.querySelector<HTMLElement>('.react-flow__node[data-id="check"]');
    expect(card?.textContent).toContain("Check it");
    expect(card?.style.transform).toBe("translate(0px,0px)");

    await app.user.click(mode("Code"));
    const text = code();
    expect(JSON.parse(text).steps[0].title).toBe("Check it");
    expect(JSON.parse(text).steps[1].context).toEqual({ steps: ["check"] });

    const edited = JSON.parse(text);
    edited.steps[2].title = "Pay it";
    await setCode(JSON.stringify(edited, null, 2));
    expect(await screen.findByText("No problems.")).toBeDefined();
    await app.user.click(mode("Document"));
    expect(stepRow("Mark it paid") === null).toBe(true);
    const pay = await openStep(app, "Pay it");
    expect(pay.getByRole("combobox", { name: "What changes" })).toHaveProperty("value", "base_row");
  });

  test("the view, each step and each sub-view have an address, and back returns to the process", async () => {
    const { app } = await openEditor((fake) => {
      fake.runs.push(run("run_1", { status: "waiting" }));
    });
    expect(screen.getByRole("link", { name: /^Runs/ }).textContent).toContain("Waiting");
    await app.user.click(mode("Flow"));
    await waitFor(() => expect(app.address()).toBe(`${EDITOR}?view=flow`));

    await openPanel(app, "Runs");
    await waitFor(() => expect(app.address()).toBe(`${EDITOR}?view=flow&panel=runs`));
    expect(await screen.findByRole("link", { name: /Waiting/ })).toBeDefined();
    await act(() => app.runtime.router.history.back());
    expect(await screen.findByRole("region", { name: "Process flow" })).toBeDefined();

    await app.user.click(mode("Document"));
    await openStep(app, "Finance signs off");
    expect(app.address()).toBe(`${EDITOR}?step=approve`);
    await back(app);
    expect(app.address()).toBe(EDITOR);
  });

  test("broken code keeps the person in the code view and never wipes the spec", async () => {
    const { app } = await openEditor();
    await app.user.click(mode("Code"));
    const good = code();
    await setCode(good.replace('"Check the invoice",', '"Check the invoice"'));
    await screen.findByText(/This is not a process yet/);
    expect(screen.getByRole("list", { name: "Problems in the code" }).textContent).toMatch(
      /Line \d+: Unexpected “"” here\./,
    );
    expect(screen.getByText("Fix the code before leaving it")).toBeDefined();
    expect(mode("Document")).toHaveProperty("disabled", true);
    expect(mode("Flow")).toHaveProperty("disabled", true);
    expect(await unavailable(app, "Save draft")).toBe(true);
    expect(screen.getByRole("button", { name: "Publish" })).toHaveProperty("disabled", true);

    // A value of the wrong shape is refused the same way, placed on its field.
    await setCode(good.replace('"kind": "agent_task"', '"kind": "teleport"'));
    expect((await screen.findByRole("list", { name: "Problems in the code" })).textContent).toContain(
      "steps › 0",
    );

    await app.user.click(screen.getByRole("button", { name: "Put the code back" }));
    await waitFor(() => expect(mode("Document")).toHaveProperty("disabled", false));
    expect(code()).toBe(good);
    await app.user.click(mode("Document"));
    expect(stepRow("Check the invoice") !== null).toBe(true);
    // Nothing is left to publish: the published version is what the editor holds again.
    expect(screen.queryByRole("button", { name: "Publish" }) === null).toBe(true);
  });

  test("a step added on the canvas is a step in the document, with what it still lacks", async () => {
    const { app } = await openEditor();
    await app.user.click(mode("Flow"));
    const toolbar = within(await screen.findByRole("toolbar", { name: "Edit steps" }));
    await app.user.click(toolbar.getByRole("button", { name: "Agent task" }));
    expect(await screen.findByText("1 thing to fix")).toBeDefined();

    await app.user.click(mode("Document"));
    expect(stepRow("Agent task")?.textContent).toContain("1 to fix");
    const added = await openStep(app, "Agent task");
    expect(added.getByText("agent_task-1")).toBeDefined();
    expect(added.getByRole("textbox", { name: "Instructions" })).toHaveProperty(
      "value",
      "Say what this step should do.",
    );
    expect(added.getByText("Nothing leads to agent_task-1 from the first step.")).toBeDefined();

    await back(app);
    const pay = await openStep(app, "Mark it paid");
    await app.user.selectOptions(
      pay.getByRole("combobox", { name: "Next step after Mark it paid" }),
      "Agent task",
    );
    await app.user.click(pay.getByRole("button", { name: "Add link" }));
    await back(app);
    expect(await screen.findByText("Ready to publish")).toBeDefined();
  });
});

describe("a step's model", () => {
  test("a task names its own model or leaves it to the sector, keeping the rest of its profile", async () => {
    const { app } = await openEditor();
    const check = await openStep(app, "Check the invoice");
    // A step runs on its sector: there is no agent to pick.
    expect(check.queryByRole("textbox", { name: /Agent/ }) === null).toBe(true);
    const model = check.getByRole("combobox", { name: /^Model/ });
    expect(model).toHaveProperty("value", "");
    await app.user.selectOptions(model, "Claude Opus 5.5");
    await back(app);
    await app.user.click(mode("Code"));
    expect(JSON.parse(code()).steps[0].model).toEqual({ effort: "medium", model: "claude-opus-5-5" });

    await app.user.click(mode("Document"));
    await app.user.selectOptions(
      (await openStep(app, "Check the invoice")).getByRole("combobox", { name: /^Model/ }),
      "The sector's model",
    );
    await back(app);
    await app.user.click(mode("Code"));
    expect(JSON.parse(code()).steps[0].model).toEqual({ effort: "medium" });
  });

  test("an older spec that names an agent opens, keeps it, and never offers it", async () => {
    const { app } = await openEditor((fake) => {
      const [first, ...rest] = invoiceSpec().steps;
      if (first?.kind !== "agent_task") throw new Error("the invoice spec changed");
      const invoices = fake.processes.find((each) => each.id === "prc_invoices");
      if (invoices === undefined) throw new Error("no invoices process");
      invoices.draftSpec = {
        ...invoiceSpec(),
        steps: [{ ...first, config: { ...first.config, agentId: "agt_scout" } }, ...rest],
      };
    });
    const check = await openStep(app, "Check the invoice");
    expect(check.getByRole("textbox", { name: "Instructions" })).toHaveProperty(
      "value",
      "Match the invoice to the order.",
    );
    expect(check.queryByText("agt_scout") === null).toBe(true);
    await back(app);
    await app.user.click(mode("Code"));
    expect(JSON.parse(code()).steps[0].config).toEqual({
      instructions: "Match the invoice to the order.",
      agentId: "agt_scout",
    });
  });
});

describe("the canvas's Undo", () => {
  test("two steps from the palette, linked, the first removed and brought back: it is the first step again", async () => {
    const { app } = await openEditor(undefined, "usr_ana", ONBOARD, "Onboard a client");
    await app.user.click(mode("Flow"));
    const canvas = await screen.findByRole("region", { name: "Process flow" });
    await app.user.click(
      within(screen.getByRole("group", { name: "Add the first step" })).getByRole("button", {
        name: "Agent task",
      }),
    );
    const toolbar = within(await screen.findByRole("toolbar", { name: "Edit steps" }));
    await app.user.click(toolbar.getByRole("button", { name: "Agent task" }));
    const card = (id: string) => {
      const found = canvas.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`);
      if (found === null) throw new Error(`no card ${id}`);
      return found;
    };
    const handle = (id: string, side: string) => {
      const found = card(id).querySelector<HTMLElement>(`.react-flow__handle[data-handleid="${side}"]`);
      if (found === null) throw new Error(`no handle ${side} on ${id}`);
      return found;
    };
    await app.user.click(handle("agent_task-1", "source-right"));
    await app.user.click(handle("agent_task-2", "target-left"));
    expect(await screen.findByText("Ready to publish")).toBeDefined();

    card("agent_task-1").focus();
    await app.user.keyboard("{Enter}");
    await app.user.click(toolbar.getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(canvas.querySelector('.react-flow__node[data-id="agent_task-1"]') === null).toBe(true),
    );
    await app.user.click(toolbar.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(card("agent_task-1")).toBeDefined());
    expect(await screen.findByText("Ready to publish")).toBeDefined();

    await app.user.click(mode("Code"));
    const spec = JSON.parse(code());
    expect(spec.entry).toBe("agent_task-1");
    expect(spec.edges).toEqual([{ from: "agent_task-1", to: "agent_task-2" }]);
  });

  test("deleting the entry step and adding a replacement that reuses its ID keeps the surviving step as entry (S1)", async () => {
    const { app } = await openEditor(
      (fake) => {
        const onboard = fake.processes.find((each) => each.id === "prc_onboard");
        if (onboard === undefined) throw new Error("no prc_onboard");
        onboard.draftSpec = {
          version: 1,
          name: "Onboard a client",
          triggers: [{ kind: "manual" }],
          entry: "agent_task-2",
          steps: [
            {
              id: "agent_task-1",
              kind: "agent_task",
              title: "First",
              config: { instructions: "One" },
              ui: { x: 0, y: 0 },
            },
            {
              id: "agent_task-2",
              kind: "agent_task",
              title: "Second",
              config: { instructions: "Two" },
              ui: { x: 320, y: 0 },
            },
          ],
          edges: [],
        };
      },
      "usr_ana",
      ONBOARD,
      "Onboard a client",
    );
    await app.user.click(mode("Flow"));
    const canvas = await screen.findByRole("region", { name: "Process flow" });
    const toolbar = within(await screen.findByRole("toolbar", { name: "Edit steps" }));
    const card = (id: string) => {
      const found = canvas.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`);
      if (found === null) throw new Error(`no card ${id}`);
      return found;
    };
    const handle = (id: string, side: string) => {
      const found = card(id).querySelector<HTMLElement>(`.react-flow__handle[data-handleid="${side}"]`);
      if (found === null) throw new Error(`no handle ${side} on ${id}`);
      return found;
    };
    card("agent_task-2").focus();
    await app.user.keyboard("{Enter}");
    await app.user.click(toolbar.getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(canvas.querySelector('.react-flow__node[data-id="agent_task-2"]') === null).toBe(true),
    );

    await app.user.click(toolbar.getByRole("button", { name: "Agent task" }));
    await waitFor(() => expect(card("agent_task-2")).toBeDefined());
    await app.user.click(handle("agent_task-1", "source-right"));
    await app.user.click(handle("agent_task-2", "target-left"));
    expect(await screen.findByText("Ready to publish")).toBeDefined();

    await app.user.click(mode("Code"));
    const spec = JSON.parse(code());
    expect(spec.entry).toBe("agent_task-1");
    expect(spec.edges).toEqual([{ from: "agent_task-1", to: "agent_task-2" }]);
  });

  test("removing an edge before deleting and undoing the entry step restores the entry so reconnecting stays publishable", async () => {
    const { app } = await openEditor(undefined, "usr_ana", ONBOARD, "Onboard a client");
    await app.user.click(mode("Flow"));
    const canvas = await screen.findByRole("region", { name: "Process flow" });
    await app.user.click(
      within(screen.getByRole("group", { name: "Add the first step" })).getByRole("button", {
        name: "Agent task",
      }),
    );
    const toolbar = within(await screen.findByRole("toolbar", { name: "Edit steps" }));
    await app.user.click(toolbar.getByRole("button", { name: "Agent task" }));
    await app.user.click(toolbar.getByRole("button", { name: "Agent task" }));
    const card = (id: string) => {
      const found = canvas.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`);
      if (found === null) throw new Error(`no card ${id}`);
      return found;
    };
    const handle = (id: string, side: string) => {
      const found = card(id).querySelector<HTMLElement>(`.react-flow__handle[data-handleid="${side}"]`);
      if (found === null) throw new Error(`no handle ${side} on ${id}`);
      return found;
    };

    // Delete A (agent_task-1), connect B -> C, then delete the edge B -> C.
    card("agent_task-1").focus();
    await app.user.keyboard("{Enter}");
    await app.user.click(toolbar.getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(canvas.querySelector('.react-flow__node[data-id="agent_task-1"]') === null).toBe(true),
    );
    await app.user.click(handle("agent_task-2", "source-right"));
    await app.user.click(handle("agent_task-3", "target-left"));
    expect(await screen.findByText("Ready to publish")).toBeDefined();

    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const edgeEl = svg.appendChild(document.createElementNS("http://www.w3.org/2000/svg", "g"));
    edgeEl.setAttribute("class", "react-flow__edge");
    edgeEl.setAttribute("data-id", "edge-1");
    edgeEl.setAttribute("tabindex", "0");
    canvas.querySelector(".react-flow")?.append(svg);
    edgeEl.focus();
    await app.user.keyboard("{Enter}");
    await app.user.click(toolbar.getByRole("button", { name: "Remove" }));
    svg.remove();

    // Delete B (agent_task-2) so C becomes entry, then Undo to restore B and its entry.
    card("agent_task-2").focus();
    await app.user.keyboard("{Enter}");
    await app.user.click(toolbar.getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(canvas.querySelector('.react-flow__node[data-id="agent_task-2"]') === null).toBe(true),
    );
    await app.user.click(toolbar.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(card("agent_task-2")).toBeDefined());

    // Reconnect B -> C: entry must be B (agent_task-2), not C, so the process is ready to publish.
    await app.user.click(handle("agent_task-2", "source-right"));
    await app.user.click(handle("agent_task-3", "target-left"));
    expect(await screen.findByText("Ready to publish")).toBeDefined();

    await app.user.click(mode("Code"));
    const spec = JSON.parse(code());
    expect(spec.entry).toBe("agent_task-2");
    expect(spec.edges).toEqual([{ from: "agent_task-2", to: "agent_task-3" }]);
  });

  test("undoing twice and redoing once to a no-entry draft clears entry so connecting B to C stays publishable", async () => {
    const { app } = await openEditor(undefined, "usr_ana", ONBOARD, "Onboard a client");
    await app.user.click(mode("Flow"));
    const canvas = await screen.findByRole("region", { name: "Process flow" });
    await app.user.click(
      within(screen.getByRole("group", { name: "Add the first step" })).getByRole("button", {
        name: "Agent task",
      }),
    );
    const toolbar = within(await screen.findByRole("toolbar", { name: "Edit steps" }));
    await app.user.click(toolbar.getByRole("button", { name: "Agent task" }));
    await app.user.click(toolbar.getByRole("button", { name: "Agent task" }));
    const card = (id: string) => {
      const found = canvas.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`);
      if (found === null) throw new Error(`no card ${id}`);
      return found;
    };
    const handle = (id: string, side: string) => {
      const found = card(id).querySelector<HTMLElement>(`.react-flow__handle[data-handleid="${side}"]`);
      if (found === null) throw new Error(`no handle ${side} on ${id}`);
      return found;
    };

    // Delete A (agent_task-1) -> B and C have no entry; connect C -> B (entry = C).
    card("agent_task-1").focus();
    await app.user.keyboard("{Enter}");
    await app.user.click(toolbar.getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(canvas.querySelector('.react-flow__node[data-id="agent_task-1"]') === null).toBe(true),
    );
    await app.user.click(handle("agent_task-3", "source-right"));
    await app.user.click(handle("agent_task-2", "target-left"));
    expect(await screen.findByText("Ready to publish")).toBeDefined();

    // Undo twice (removes C -> B, then restores A), then Redo once (returns to B and C with NO entry).
    await app.user.click(toolbar.getByRole("button", { name: "Undo" }));
    await app.user.click(toolbar.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(card("agent_task-1")).toBeDefined());
    await app.user.click(toolbar.getByRole("button", { name: "Redo" }));
    await waitFor(() =>
      expect(canvas.querySelector('.react-flow__node[data-id="agent_task-1"]') === null).toBe(true),
    );

    // Connect B -> C: entry must be B (agent_task-2), not stale C, so the draft is ready to publish.
    await app.user.click(handle("agent_task-2", "source-right"));
    await app.user.click(handle("agent_task-3", "target-left"));
    expect(await screen.findByText("Ready to publish")).toBeDefined();

    await app.user.click(mode("Code"));
    const spec = JSON.parse(code());
    expect(spec.entry).toBe("agent_task-2");
    expect(spec.edges).toEqual([{ from: "agent_task-2", to: "agent_task-3" }]);
  });
});

describe("saving, publishing and the versions", () => {
  test("save sends the working copy; publish asks for a note and makes the next version", async () => {
    const { app, fake } = await openEditor();
    // A published process with nothing new in it has nothing to publish.
    expect(screen.queryByRole("button", { name: "Publish" }) === null).toBe(true);
    const check = await openStep(app, "Check the invoice");
    await app.user.clear(check.getByRole("textbox", { name: "Title" }));
    await app.user.type(check.getByRole("textbox", { name: "Title" }), "Check it");
    await back(app);
    await choose(app, "Save draft");
    expect(await screen.findByText("Draft saved")).toBeDefined();
    const sent = fake.callsOf("updateProcess")[0]?.body.draftSpec as ReturnType<typeof invoiceSpec>;
    expect(sent.steps[0]?.title).toBe("Check it");
    expect(sent.steps[1]).toEqual(invoiceSpec().steps[1] as (typeof sent.steps)[number]);
    expect(await unavailable(app, "Save draft")).toBe(true);
    expect(await screen.findByText("Changes not published yet")).toBeDefined();

    await app.user.click(await screen.findByRole("button", { name: "Publish" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Publish version 3" }));
    await app.user.type(dialog.getByRole("textbox", { name: "What changed" }), "Clearer first step");
    await app.user.click(dialog.getByRole("button", { name: "Publish" }));
    expect(await screen.findByText("Version 3 published")).toBeDefined();
    expect(fake.callsOf("publishProcess")[0]?.body).toEqual({ note: "Clearer first step" });
    expect(await screen.findByText("Version 3 in use")).toBeDefined();
  });

  test("an unsaved edit is saved on the way to publishing", async () => {
    const { app, fake } = await openEditor();
    await app.user.type(
      (await openStep(app, "Check the invoice")).getByRole("textbox", { name: "Title" }),
      "!",
    );
    await back(app);
    await app.user.click(screen.getByRole("button", { name: "Publish" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Publish version 3" }));
    await app.user.click(dialog.getByRole("button", { name: "Save and publish" }));
    expect(await screen.findByText("Version 3 published")).toBeDefined();
    expect(fake.callsOf("updateProcess")).toHaveLength(1);
    expect(fake.callsOf("publishProcess")[0]?.body).toEqual({ note: null });
  });

  test("an older version opens in the editor, or is restored as the next one", async () => {
    const { app, fake } = await openEditor();
    expect(screen.getByRole("link", { name: /^Versions/ }).textContent).toContain("Version 2 in use");
    await openPanel(app, "Versions");
    const current = within(await screen.findByRole("article", { name: "Version 2" }));
    expect(current.getByText("Finance signs off", { selector: "p" })).toBeDefined();
    expect(current.getByRole("button", { name: "Restore" })).toHaveProperty("disabled", true);

    await app.user.click(screen.getByRole("link", { name: /^Version 1/ }));
    expect(app.address()).toBe(`${EDITOR}?panel=versions&version=1`);
    const first = within(await screen.findByRole("article", { name: "Version 1" }));
    expect(first.getByText("First cut", { selector: "p" })).toBeDefined();
    expect(
      within(first.getByRole("list", { name: "Steps of version 1" })).getAllByRole("listitem"),
    ).toHaveLength(1);

    await app.user.click(first.getByRole("button", { name: "Open in the editor" }));
    expect(
      await screen.findByText("Version 1 is open as the working copy. Save it to make it the draft."),
    ).toBeDefined();
    expect(stepRow("Finance signs off") === null).toBe(true);
    expect(stepRow("Check the invoice") !== null).toBe(true);

    await openPanel(app, "Versions");
    await app.user.click(await screen.findByRole("link", { name: /^Version 1/ }));
    await app.user.click(
      within(await screen.findByRole("article", { name: "Version 1" })).getByRole("button", {
        name: "Restore",
      }),
    );
    // The opened version is a working copy not saved, so restoring asks first.
    const ask = within(await screen.findByRole("alertdialog", { name: "Replace your unsaved changes?" }));
    await app.user.click(ask.getByRole("button", { name: "Restore version 1" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Restore version 1" }));
    expect(dialog.getByText(/published again as version 3/)).toBeDefined();
    await app.user.click(dialog.getByRole("button", { name: "Restore" }));
    expect(await screen.findByText("Version 1 restored as version 3")).toBeDefined();
    expect(fake.callsOf("restoreProcessVersion")).toHaveLength(1);
    expect(fake.versions.at(-1)).toMatchObject({ n: 3, restoredFrom: 1 });
  });
});

/** Opens the dry run and returns it. */
async function openDryRun(app: App) {
  await openPanel(app, "Dry run");
  return within(await screen.findByRole("region", { name: "Dry run" }));
}

describe("the dry run", () => {
  test("walks a version with the answers given and shows each step and every write it would make", async () => {
    const { app, fake } = await openEditor();
    const panel = await openDryRun(app);
    expect(app.address()).toBe(`${EDITOR}?panel=simulate`);
    expect(panel.getByRole("combobox", { name: "What to walk" })).toHaveProperty("value", "2");
    const input = panel.getByRole("textbox", { name: "Input" });
    await app.user.clear(input);
    await app.user.type(input, "[[");
    expect(panel.getByText("This is not a JSON object yet.")).toBeDefined();
    expect(panel.getByRole("button", { name: "Run the dry run" })).toHaveProperty("disabled", true);
    await app.user.clear(input);
    await app.user.click(panel.getByRole("button", { name: "Run the dry run" }));

    const result = within(await screen.findByRole("region", { name: "What the run would do" }));
    expect(result.getByText("The run would finish")).toBeDefined();
    expect(result.getByText("This was a dry run: nothing was written.")).toBeDefined();
    expect(
      within(result.getByRole("list", { name: "Steps, in the order they would run" })).getAllByRole(
        "listitem",
      ),
    ).toHaveLength(3);
    const writes = within(result.getByRole("table", { name: "What it would write" }));
    expect(writes.getByRole("row", { name: "Mark it paid base_row.update K1 Asks a person" })).toBeDefined();
    expect(fake.callsOf("simulateProcess")[0]?.body).toEqual({ input: {}, version: 2 });

    await app.user.type(panel.getByRole("textbox", { name: "Finance signs off" }), "reject");
    await app.user.click(panel.getByRole("button", { name: "Run the dry run" }));
    await waitFor(() =>
      expect(
        within(screen.getByRole("region", { name: "What the run would do" })).getByText("The run would stop"),
      ).toBeDefined(),
    );
    const stopped = within(screen.getByRole("region", { name: "What the run would do" }));
    expect(stopped.getByText("Not approved: reject")).toBeDefined();
    expect(stopped.getByText("It would write nothing.")).toBeDefined();
    expect(fake.callsOf("simulateProcess")[1]?.body).toEqual({
      input: {},
      version: 2,
      answers: { approve: "reject" },
    });
  });

  test("the saved draft can be walked, with a warning while there are unsaved edits", async () => {
    const { app, fake } = await openEditor((fake) => {
      const invoices = fake.processes[0];
      if (invoices !== undefined) fake.processes[0] = { ...invoices, draftSpec: invoiceSpec() };
    });
    await app.user.type(
      (await openStep(app, "Check the invoice")).getByRole("textbox", { name: "Title" }),
      "!",
    );
    await back(app);
    const panel = await openDryRun(app);
    expect(panel.getByRole("combobox", { name: "What to walk" })).toHaveProperty("value", "draft");
    expect(panel.getByText(/changes you have not saved are not in it/)).toBeDefined();
    await app.user.click(panel.getByRole("button", { name: "Run the dry run" }));
    await screen.findByRole("region", { name: "What the run would do" });
    expect(fake.callsOf("simulateProcess")[0]?.body).toEqual({ input: {}, draft: true });
  });
});

describe("what the editor never loses or overwrites", () => {
  test("broken code survives a look at a sub-view; the editor is blocked only while the code is broken", async () => {
    const { app } = await openEditor();
    await app.user.click(mode("Code"));
    const broken = code().replace('"Check the invoice",', '"Check the invoice"');
    await setCode(broken);
    await screen.findByText(/This is not a process yet/);

    await openPanel(app, "Runs");
    await screen.findByRole("region", { name: "Runs" });
    await back(app);
    expect(code()).toBe(broken);
    expect(await screen.findByText(/This is not a process yet/)).toBeDefined();
    expect(screen.getByText("Fix the code before leaving it")).toBeDefined();

    await setCode(broken.replace('"Check the invoice"', '"Check the invoice",'));
    expect(await screen.findByText("No problems.")).toBeDefined();
    await waitFor(() => expect(mode("Document")).toHaveProperty("disabled", false));
    expect(screen.queryByText("Fix the code before leaving it") === null).toBe(true);
  });

  test("typing a link's outcome keeps the field in focus", async () => {
    const { app } = await openEditor();
    const name = "Outcome from Finance signs off to Mark it paid";
    await app.user.type((await openStep(app, "Finance signs off")).getByRole("textbox", { name }), "ok");
    const field = screen.getByRole("textbox", { name });
    expect(field).toHaveProperty("value", "approveok");
    expect(document.activeElement).toBe(field);
  });

  test("closing the publish dialog while it saves leaves the draft saved and publishes nothing", async () => {
    let release = () => {};
    const { app, fake } = await openEditor((_fake, server) => {
      release = holdSaves(server);
    });
    await app.user.type(
      (await openStep(app, "Check the invoice")).getByRole("textbox", { name: "Title" }),
      "!",
    );
    await back(app);
    await app.user.click(screen.getByRole("button", { name: "Publish" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Publish version 3" }));
    await app.user.click(dialog.getByRole("button", { name: "Save and publish" }));
    await app.user.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Publish version 3" }) === null).toBe(true),
    );

    release();
    expect(await screen.findByText("Draft saved")).toBeDefined();
    expect(fake.callsOf("updateProcess")).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fake.callsOf("publishProcess")).toEqual([]);
  });

  test("a restored version becomes the editor's spec, so a later save keeps it", async () => {
    const { app, fake } = await openEditor();
    await openPanel(app, "Versions");
    await app.user.click(await screen.findByRole("link", { name: /^Version 1/ }));
    await app.user.click(
      within(await screen.findByRole("article", { name: "Version 1" })).getByRole("button", {
        name: "Restore",
      }),
    );
    const dialog = within(await screen.findByRole("dialog", { name: "Restore version 1" }));
    expect(dialog.getByText(/the saved draft is put away/)).toBeDefined();
    expect(screen.queryByRole("alertdialog") === null).toBe(true);
    await app.user.click(dialog.getByRole("button", { name: "Restore" }));
    expect(await screen.findByText("Version 1 restored as version 3")).toBeDefined();

    await back(app);
    expect(stepRow("Finance signs off") === null).toBe(true);
    expect(await unavailable(app, "Save draft")).toBe(true);
    await app.user.type(
      (await openStep(app, "Check the invoice")).getByRole("textbox", { name: "Title" }),
      "!",
    );
    await back(app);
    await choose(app, "Save draft");
    expect(await screen.findByText("Draft saved")).toBeDefined();
    const sent = fake.callsOf("updateProcess")[0]?.body.draftSpec as ReturnType<typeof invoiceSpec>;
    expect(sent.steps.map((each) => each.id)).toEqual(["check"]);
  });

  test("restoring over unsaved changes asks first", async () => {
    const { app } = await openEditor();
    await app.user.type(
      (await openStep(app, "Check the invoice")).getByRole("textbox", { name: "Title" }),
      "!",
    );
    await back(app);
    await openPanel(app, "Versions");
    await app.user.click(await screen.findByRole("link", { name: /^Version 1/ }));
    const restore = async () =>
      app.user.click(
        within(await screen.findByRole("article", { name: "Version 1" })).getByRole("button", {
          name: "Restore",
        }),
      );
    await restore();
    const ask = within(await screen.findByRole("alertdialog", { name: "Replace your unsaved changes?" }));
    expect(ask.getByText(/Restoring version 1 replaces the changes you have not saved/)).toBeDefined();
    await app.user.click(ask.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: "Restore version 1" }) === null).toBe(true);

    await restore();
    const again = within(await screen.findByRole("alertdialog", { name: "Replace your unsaved changes?" }));
    await app.user.click(again.getByRole("button", { name: "Restore version 1" }));
    expect(await screen.findByRole("dialog", { name: "Restore version 1" })).toBeDefined();
  });

  test("opening a version over code that is not a process yet asks first, and keeps the code", async () => {
    const { app } = await openEditor();
    await app.user.click(mode("Code"));
    const broken = code().replace('"Check the invoice",', '"Check the invoice"');
    await setCode(broken);
    await screen.findByText(/This is not a process yet/);
    // The spec under the code is still the clean one: only the code is not saved.
    expect(await unavailable(app, "Save draft")).toBe(true);

    await openPanel(app, "Versions");
    await app.user.click(await screen.findByRole("link", { name: /^Version 1/ }));
    await app.user.click(
      within(await screen.findByRole("article", { name: "Version 1" })).getByRole("button", {
        name: "Open in the editor",
      }),
    );
    const ask = within(await screen.findByRole("alertdialog", { name: "Replace your unsaved changes?" }));
    await app.user.click(ask.getByRole("button", { name: "Cancel" }));
    await back(app);
    expect(code()).toBe(broken);
    expect(screen.queryByText(/Version 1 is open as the working copy/) === null).toBe(true);
  });

  test("starting a run over unsaved changes asks first", async () => {
    const { app } = await openEditor();
    await app.user.type(
      (await openStep(app, "Check the invoice")).getByRole("textbox", { name: "Title" }),
      "!",
    );
    await back(app);
    await choose(app, "Start a run");
    const ask = within(await screen.findByRole("alertdialog", { name: "Leave your unsaved changes?" }));
    await app.user.click(ask.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: "Start a run" }) === null).toBe(true);
    expect(stepRow("Check the invoice!") !== null).toBe(true);

    await choose(app, "Start a run");
    const again = within(await screen.findByRole("alertdialog", { name: "Leave your unsaved changes?" }));
    await app.user.click(again.getByRole("button", { name: "Start a run anyway" }));
    expect(await screen.findByRole("dialog", { name: "Start a run" })).toBeDefined();
  });

  test("with nothing unsaved, starting a run opens its dialog at once", async () => {
    const { app } = await openEditor();
    await choose(app, "Start a run");
    expect(await screen.findByRole("dialog", { name: "Start a run" })).toBeDefined();
    expect(screen.queryByRole("alertdialog") === null).toBe(true);
  });

  test("opening an older version over unsaved changes asks first", async () => {
    const { app } = await openEditor();
    await app.user.type(
      (await openStep(app, "Check the invoice")).getByRole("textbox", { name: "Title" }),
      "!",
    );
    await back(app);
    const openFirst = async () => {
      await openPanel(app, "Versions");
      await app.user.click(await screen.findByRole("link", { name: /^Version 1/ }));
      await app.user.click(
        within(await screen.findByRole("article", { name: "Version 1" })).getByRole("button", {
          name: "Open in the editor",
        }),
      );
    };
    await openFirst();
    const ask = within(await screen.findByRole("alertdialog", { name: "Replace your unsaved changes?" }));
    await app.user.click(ask.getByRole("button", { name: "Cancel" }));
    await back(app);
    expect(stepRow("Check the invoice!") !== null).toBe(true);

    await openFirst();
    const again = within(await screen.findByRole("alertdialog", { name: "Replace your unsaved changes?" }));
    await app.user.click(again.getByRole("button", { name: "Open version 1" }));
    expect(
      await screen.findByText("Version 1 is open as the working copy. Save it to make it the draft."),
    ).toBeDefined();
    expect(stepRow("Finance signs off") === null).toBe(true);
  });

  /** Leaves for another process and changes the invoices' draft on the server meanwhile. */
  async function leaveAndChange(app: App, fake: ReturnType<typeof withProcesses>) {
    await act(() => app.runtime.router.history.push(ONBOARD));
    await screen.findByRole("heading", { level: 1, name: "Onboard a client" });
    const invoices = fake.processes[0];
    if (invoices === undefined) throw new Error("no invoices process");
    fake.processes[0] = {
      ...invoices,
      draftSpec: { ...invoiceSpec(), steps: invoiceSpec().steps.slice(0, 1), edges: [] },
      updatedAt: "2026-11-15T09:00:00.000Z",
    };
  }

  test("reopening the editor starts from the server's draft, not from an earlier read", async () => {
    const { app, fake } = await openEditor();
    expect(stepRow("Finance signs off") !== null).toBe(true);
    await leaveAndChange(app, fake);
    await act(() => app.runtime.router.history.push(EDITOR));
    await screen.findByRole("heading", { level: 1, name: "Pay supplier invoices" });
    await waitFor(() => expect(stepRow("Check the invoice") !== null).toBe(true));
    expect(stepRow("Finance signs off") === null).toBe(true);
    expect(screen.queryByText("Unsaved changes") === null).toBe(true);
  });

  test("a cached process whose fresh read fails shows the failure, never the old copy to edit", async () => {
    const { app, fake } = await openEditor();
    expect(stepRow("Finance signs off") !== null).toBe(true);
    await leaveAndChange(app, fake);
    fake.failing.add("getProcess");
    await act(() => app.runtime.router.history.push(EDITOR));
    expect(await screen.findByText("The process could not be loaded")).toBeDefined();
    expect(stepRow("Finance signs off") === null).toBe(true);
    expect(stepRow("Check the invoice") === null).toBe(true);
    expect(screen.queryByRole("button", { name: "More actions" }) === null).toBe(true);

    fake.failing.delete("getProcess");
    await app.user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(stepRow("Check the invoice") !== null).toBe(true));
    expect(stepRow("Finance signs off") === null).toBe(true);
    expect(screen.queryByText("Unsaved changes") === null).toBe(true);
  });

  test("a version that could not be read is said so, never shown as an empty process", async () => {
    let all: ReturnType<typeof withProcesses>["versions"] = [];
    const { app, fake } = await openEditor((fake) => {
      all = fake.versions;
      fake.versions = fake.versions.filter((each) => each.n !== 2);
    });
    expect(await screen.findByText("Version 2 of the process could not be loaded")).toBeDefined();
    expect(screen.queryByText(/No steps yet/) === null).toBe(true);
    expect(screen.queryByRole("button", { name: "More actions" }) === null).toBe(true);

    fake.versions = all;
    await app.user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(stepRow("Finance signs off") !== null).toBe(true));
  });

  test("archiving warns that runs under way are canceled and that it cannot be undone", async () => {
    const { app } = await openEditor();
    await choose(app, "Archive");
    const dialog = within(await screen.findByRole("alertdialog", { name: "Archive Pay supplier invoices?" }));
    expect(dialog.getByText(/Runs still under way are canceled/)).toBeDefined();
    expect(dialog.getByText(/This cannot be undone/)).toBeDefined();
  });
});

describe("who may change a process", () => {
  test("a plain member of the sector reads it, with nothing offered that the server would refuse", async () => {
    await openEditor(undefined, "usr_iris");
    expect(
      await screen.findByText(
        "You can read this process. Only the sector's leads and workspace admins change or run it.",
      ),
    ).toBeDefined();
    expect(screen.queryByRole("toolbar", { name: "Process actions" }) === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Publish" }) === null).toBe(true);
    expect(screen.queryByRole("button", { name: "More actions" }) === null).toBe(true);
    expect(screen.getByRole("link", { name: /^Dry run/ })).toBeDefined();
    expect(screen.queryByText("Redraft from a description") === null).toBe(true);
  });

  test("a plain member cannot change the document, the canvas or the code", async () => {
    const { app } = await openEditor(undefined, "usr_iris");
    await screen.findByText(/You can read this process/);
    await expectLocked(app);
  });

  test("a plain member reading an unpublished process sees no steps, with nothing to add or fix", async () => {
    const { app } = await openEditor(
      (fake) => {
        fake.processes = fake.processes.map((each) =>
          each.id === "prc_onboard" ? { ...each, sectorId: "sec_finance" } : each,
        );
      },
      "usr_iris",
      ONBOARD,
      "Onboard a client",
    );
    await screen.findByText(/You can read this process/);
    expect(screen.getByText("No steps yet.")).toBeDefined();
    expect(screen.queryByText(/Add the first one/) === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Add step" }) === null).toBe(true);
    expect(screen.queryByText("Before publishing") === null).toBe(true);
    expect(screen.queryByText(/to fix/) === null).toBe(true);

    await app.user.click(mode("Flow"));
    expect(await screen.findByText("No steps yet.")).toBeDefined();
    expect(screen.queryByRole("group", { name: "Add the first step" }) === null).toBe(true);
    expect(screen.queryByRole("toolbar", { name: "Edit steps" }) === null).toBe(true);
  });

  test("the sector's lead gets the changes", async () => {
    const { app } = await openEditor(undefined, "usr_tomas");
    const menu = await more(app);
    expect(menu.getByRole("menuitem", { name: "Save draft" })).toBeDefined();
    expect(menu.getByRole("menuitem", { name: "Start a run" })).toBeDefined();
    expect(screen.queryByText(/You can read this process/) === null).toBe(true);
  });

  test("an archived process is read, not changed or run", async () => {
    const { app } = await openEditor(
      (fake) => {
        fake.processes = fake.processes.map((each) =>
          each.id === "prc_old" ? { ...each, draftSpec: { ...invoiceSpec(), name: "Old payroll" } } : each,
        );
      },
      "usr_ana",
      `/workspace/${WORKSPACE}/processes/prc_old`,
      "Old payroll",
    );
    expect(await screen.findByText(/This process is archived/)).toBeDefined();
    expect(screen.queryByRole("button", { name: "Publish" }) === null).toBe(true);
    const menu = await more(app);
    expect(menu.queryByRole("menuitem", { name: "Save draft" }) === null).toBe(true);
    expect(menu.getByRole("menuitem", { name: "Start a run" }).getAttribute("aria-disabled")).toBe("true");
    expect(menu.getByRole("menuitem", { name: "Archive" }).getAttribute("aria-disabled")).toBe("true");
  });

  test("an archived process cannot be changed in the document, the canvas or the code", async () => {
    const { app } = await openEditor(
      (fake) => {
        fake.processes = fake.processes.map((each) =>
          each.id === "prc_old" ? { ...each, draftSpec: { ...invoiceSpec(), name: "Old payroll" } } : each,
        );
      },
      "usr_ana",
      `/workspace/${WORKSPACE}/processes/prc_old`,
      "Old payroll",
    );
    await screen.findByText(/This process is archived/);
    await expectLocked(app, "Old payroll");
  });
});

/** Every view of the invoice spec is shown but takes no change, and nothing is left unsaved. */
async function expectLocked(app: App, name = "Pay supplier invoices") {
  const check = await openStep(app, "Check the invoice");
  const title = check.getByRole("textbox", { name: "Title" });
  expect(title.closest("fieldset[disabled]") !== null).toBe(true);
  await app.user.type(title, "!");
  expect(title).toHaveProperty("value", "Check the invoice");
  expect(check.queryByRole("button", { name: "Remove Check the invoice" }) === null).toBe(true);
  expect(check.queryByRole("button", { name: "Add link" }) === null).toBe(true);
  await back(app, name);
  expect(screen.queryByRole("button", { name: "Add step" }) === null).toBe(true);
  expect(screen.queryByText("Redraft from a description") === null).toBe(true);

  await app.user.click(mode("Flow"));
  await screen.findByRole("region", { name: "Process flow" });
  expect(screen.queryByRole("toolbar", { name: "Edit steps" }) === null).toBe(true);
  expect(document.querySelector(".work-graph--editable") === null).toBe(true);

  await app.user.click(mode("Code"));
  expect(codeView().contentDOM.getAttribute("contenteditable")).toBe("false");
  await setCode(code().replace('"Check the invoice",', '"Check the invoice"'));
  expect(screen.queryByText("Fix the code before leaving it") === null).toBe(true);
  await app.user.click(mode("Document"));
  expect(stepRow("Finance signs off") !== null).toBe(true);
  expect(screen.queryByText("Unsaved changes") === null).toBe(true);
}

describe("a paused or archived sector", () => {
  test("a paused sector says so and offers no run", async () => {
    const { app } = await openEditor((fake) => {
      fake.sectors = [
        sector("sec_finance", "Finance", { status: "paused" }),
        sector("sec_ops", "Operations"),
      ];
    });
    expect(
      await screen.findByText(
        "The Finance sector is paused: no run of this process starts until it is resumed.",
      ),
    ).toBeDefined();
    expect(await unavailable(app, "Start a run")).toBe(true);
  });

  test("an archived sector, which the server lists only when asked, says so and offers no run", async () => {
    const { app, fake } = await openEditor((fake) => {
      fake.sectors = [
        sector("sec_finance", "Finance", { archivedAt: "2026-11-12T09:00:00.000Z" }),
        sector("sec_ops", "Operations"),
      ];
    });
    expect(
      await screen.findByText("The Finance sector is archived: no run of this process starts."),
    ).toBeDefined();
    expect(await unavailable(app, "Start a run")).toBe(true);
    expect(fake.callsOf("listSectors").every((call) => call.query.archived === "1")).toBe(true);
  });
});

describe("the dry run's answers", () => {
  test("a dry run of the saved draft offers the saved draft's decisions, not the working copy's", async () => {
    const { app, fake } = await openEditor((fake) => {
      const invoices = fake.processes[0];
      if (invoices !== undefined) fake.processes[0] = { ...invoices, draftSpec: invoiceSpec() };
    });
    await app.user.click(mode("Code"));
    const edited = JSON.parse(code());
    edited.steps[1].id = "sign";
    edited.steps[1].title = "Sign it";
    edited.edges = [
      { from: "check", to: "sign" },
      { from: "sign", to: "pay", when: "approve" },
    ];
    await setCode(JSON.stringify(edited, null, 2));
    expect(await screen.findByText("No problems.")).toBeDefined();

    const panel = await openDryRun(app);
    expect(panel.queryByRole("textbox", { name: "Sign it" }) === null).toBe(true);
    await app.user.type(panel.getByRole("textbox", { name: "Finance signs off" }), "reject");
    await app.user.click(panel.getByRole("button", { name: "Run the dry run" }));
    await screen.findByRole("region", { name: "What the run would do" });
    expect(fake.callsOf("simulateProcess")[0]?.body).toEqual({
      input: {},
      draft: true,
      answers: { approve: "reject" },
    });
  });

  test("an answer for a step named like an object's own field reaches that step", () => {
    const spec = {
      ...invoiceSpec(),
      steps: invoiceSpec().steps.map((each) =>
        each.id === "approve" ? { ...each, id: "constructor" } : each,
      ),
    };
    expect(givenAnswers(spec, new Map())).toEqual({});
    expect(givenAnswers(spec, new Map([["constructor", " reject "]]))).toEqual({ constructor: "reject" });
    expect(givenAnswers(spec, new Map([["toString", "reject"]]))).toEqual({});
  });
});

describe("worker tools and parallel fan-out configuration", () => {
  test("agent_task edits tools, skills and maxTurns and strips them when cleared", async () => {
    const { app } = await openEditor();
    const check = await openStep(app, "Check the invoice");
    await app.user.click(check.getByRole("checkbox", { name: "Search wiki" }));
    await app.user.click(check.getByRole("checkbox", { name: "Query base" }));
    await app.user.type(check.getByRole("textbox", { name: "Skills" }), "triage, billing");
    await app.user.type(check.getByRole("spinbutton", { name: "Max turns" }), "5");
    await back(app);

    await app.user.click(mode("Code"));
    expect(JSON.parse(code()).steps[0].config).toEqual({
      instructions: "Match the invoice to the order.",
      tools: ["search_wiki", "query_base"],
      skills: ["triage", "billing"],
      maxTurns: 5,
    });

    await app.user.click(mode("Document"));
    const again = await openStep(app, "Check the invoice");
    await app.user.click(again.getByRole("checkbox", { name: "Search wiki" }));
    await app.user.click(again.getByRole("checkbox", { name: "Query base" }));
    await app.user.clear(again.getByRole("textbox", { name: "Skills" }));
    await app.user.clear(again.getByRole("spinbutton", { name: "Max turns" }));
    await back(app);

    await app.user.click(mode("Code"));
    expect(JSON.parse(code()).steps[0].config).toEqual({
      instructions: "Match the invoice to the order.",
    });
  });

  test("fan_out edits map and orchestrate modes cleanly and renders distinctly on the flow canvas", async () => {
    const { app } = await openEditor(undefined, "usr_ana", ONBOARD, "Onboard a client");
    await app.user.selectOptions(screen.getByRole("combobox", { name: "Kind of step" }), "fan_out");
    await app.user.click(screen.getByRole("button", { name: "Add step" }));
    const step = await openStep(app, "Parallel fan-out");

    const itemsPath = step.getByRole("textbox", { name: "Items path" });
    expect(itemsPath).toHaveProperty("value", "$.input.items");
    await app.user.clear(itemsPath);
    await app.user.type(itemsPath, "input.accounts");
    await app.user.clear(step.getByRole("textbox", { name: "Instructions" }));
    await app.user.type(step.getByRole("textbox", { name: "Instructions" }), "Audit each account.");
    await app.user.click(step.getByRole("checkbox", { name: "Search wiki" }));
    await app.user.type(step.getByRole("textbox", { name: "Skills" }), "audit");
    await app.user.type(step.getByRole("spinbutton", { name: "Max turns" }), "4");
    await app.user.type(step.getByRole("spinbutton", { name: "Max parallel subagents" }), "6");
    await app.user.type(step.getByRole("spinbutton", { name: "Max items" }), "25");
    await app.user.selectOptions(step.getByRole("combobox", { name: "When an item fails" }), "fail_fast");
    await app.user.type(step.getByRole("textbox", { name: "Reduce instructions" }), "Summarize findings.");
    await app.user.selectOptions(step.getByRole("combobox", { name: /^Model/ }), "Claude Opus 5.5");

    await back(app, "Onboard a client");
    await app.user.click(mode("Code"));
    expect(JSON.parse(code()).steps[0]).toMatchObject({
      kind: "fan_out",
      model: { model: "claude-opus-5-5" },
      config: {
        mode: "map",
        itemsPath: "input.accounts",
        instructions: "Audit each account.",
        tools: ["search_wiki"],
        skills: ["audit"],
        maxTurns: 4,
        maxConcurrency: 6,
        maxItems: 25,
        onItemError: "fail_fast",
        reduceInstructions: "Summarize findings.",
      },
    });

    // Flow canvas styles fan_out distinctly with violet tone and concurrency subtitle.
    await app.user.click(mode("Flow"));
    const canvas = await screen.findByRole("region", { name: "Process flow" });
    const node = canvas.querySelector<HTMLElement>(
      '.react-flow__node[data-id="fan_out-1"] .work-graph__node',
    );
    expect(node?.getAttribute("data-tone")).toBe("violet");
    expect(node?.textContent).toContain("Map over items · up to 6 parallel");

    // Switching to orchestrate drops itemsPath; switching back to map restores a valid default.
    await app.user.click(mode("Document"));
    const editing = await openStep(app, "Parallel fan-out");
    await app.user.selectOptions(editing.getByRole("combobox", { name: "Mode" }), "orchestrate");
    expect(editing.queryByRole("textbox", { name: "Items path" }) === null).toBe(true);
    await back(app, "Onboard a client");
    await app.user.click(mode("Code"));
    const orchestrateConfig = JSON.parse(code()).steps[0].config;
    expect(orchestrateConfig.mode).toBe("orchestrate");
    expect("itemsPath" in orchestrateConfig).toBe(false);

    await app.user.click(mode("Document"));
    const backToMap = await openStep(app, "Parallel fan-out");
    await app.user.selectOptions(backToMap.getByRole("combobox", { name: "Mode" }), "map");
    expect(backToMap.getByRole("textbox", { name: "Items path" })).toHaveProperty("value", "$.input.items");
  });
});
