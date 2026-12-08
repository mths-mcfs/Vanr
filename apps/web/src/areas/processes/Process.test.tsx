import { describe, expect, test } from "bun:test";
import { EditorView } from "@codemirror/view";
import { act, screen, waitFor, within } from "@testing-library/react";
import { newServer, renderApp } from "../../../test/app.tsx";
import { invoiceSpec, WORKSPACE, withProcesses } from "./testing.test.ts";

const EDITOR = `/workspace/${WORKSPACE}/processes/prc_invoices`;

async function openEditor(prepare?: (fake: ReturnType<typeof withProcesses>) => void) {
  const server = newServer();
  const fake = withProcesses(server);
  prepare?.(fake);
  const app = await renderApp({ path: EDITOR, signedInAs: "usr_ana", server });
  await screen.findByRole("heading", { level: 1, name: "Pay supplier invoices" });
  return { app, fake };
}

const mode = (name: "Document" | "Flow" | "Code") =>
  within(screen.getByRole("group", { name: "View" })).getByRole("button", { name });
const step = (name: string) => within(screen.getByRole("region", { name }));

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
    const check = step("Check the invoice");
    expect(check.getByRole("textbox", { name: "Instructions" })).toHaveProperty(
      "value",
      "Match the invoice to the order.",
    );
    expect(check.getByText("First")).toBeDefined();
    await app.user.clear(check.getByRole("textbox", { name: "Title" }));
    await app.user.type(check.getByRole("textbox", { name: "Title" }), "Check it");
    expect(screen.getByText(/unsaved changes/)).toBeDefined();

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
    expect(step("Pay it").getByRole("combobox", { name: "What changes" })).toHaveProperty(
      "value",
      "base_row",
    );
    expect(screen.queryByRole("region", { name: "Mark it paid" })).toBeNull();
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
    expect(screen.getByRole("button", { name: "Save draft" })).toHaveProperty("disabled", true);

    // A value of the wrong shape is refused the same way, placed on its field.
    await setCode(good.replace('"kind": "agent_task"', '"kind": "teleport"'));
    expect((await screen.findByRole("list", { name: "Problems in the code" })).textContent).toContain(
      "steps › 0",
    );

    await app.user.click(screen.getByRole("button", { name: "Put the code back" }));
    await waitFor(() => expect(mode("Document")).toHaveProperty("disabled", false));
    expect(code()).toBe(good);
    await app.user.click(mode("Document"));
    expect(screen.getByRole("region", { name: "Check the invoice" })).toBeDefined();
    expect(screen.getByText("Ready to publish.")).toBeDefined();
  });

  test("a step added on the canvas is a step in the document, with what it still lacks", async () => {
    const { app } = await openEditor();
    await app.user.click(mode("Flow"));
    const toolbar = within(await screen.findByRole("toolbar", { name: "Edit steps" }));
    await app.user.click(toolbar.getByRole("button", { name: "Agent task" }));
    expect(await screen.findByText("1 thing keeps it from being published")).toBeDefined();

    await app.user.click(mode("Document"));
    const added = step("Agent task");
    expect(added.getByText("agent_task-1")).toBeDefined();
    expect(added.getByRole("textbox", { name: "Instructions" })).toHaveProperty(
      "value",
      "Say what this step should do.",
    );
    expect(added.getByText("Nothing leads to agent_task-1 from the first step.")).toBeDefined();

    const pay = step("Mark it paid");
    await app.user.selectOptions(
      pay.getByRole("combobox", { name: "Next step after Mark it paid" }),
      "Agent task",
    );
    await app.user.click(pay.getByRole("button", { name: "Add link" }));
    expect(await screen.findByText("Ready to publish.")).toBeDefined();
  });
});

describe("saving, publishing and the versions", () => {
  test("save sends the working copy; publish asks for a note and makes the next version", async () => {
    const { app, fake } = await openEditor();
    const check = step("Check the invoice");
    await app.user.clear(check.getByRole("textbox", { name: "Title" }));
    await app.user.type(check.getByRole("textbox", { name: "Title" }), "Check it");
    await app.user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByText("Draft saved")).toBeDefined();
    const sent = fake.callsOf("updateProcess")[0]?.body.draftSpec as ReturnType<typeof invoiceSpec>;
    expect(sent.steps[0]?.title).toBe("Check it");
    expect(sent.steps[1]).toEqual(invoiceSpec().steps[1] as (typeof sent.steps)[number]);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Save draft" })).toHaveProperty("disabled", true),
    );

    await app.user.click(screen.getByRole("button", { name: "Publish" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Publish version 3" }));
    await app.user.type(dialog.getByRole("textbox", { name: "What changed" }), "Clearer first step");
    await app.user.click(dialog.getByRole("button", { name: "Publish" }));
    expect(await screen.findByText("Version 3 published")).toBeDefined();
    expect(fake.callsOf("publishProcess")[0]?.body).toEqual({ note: "Clearer first step" });
    await waitFor(() =>
      expect(screen.getByText(/Version 3/, { selector: ".processes__meta" })).toBeDefined(),
    );
  });

  test("an unsaved edit is saved on the way to publishing", async () => {
    const { app, fake } = await openEditor();
    await app.user.type(step("Check the invoice").getByRole("textbox", { name: "Title" }), "!");
    await app.user.click(screen.getByRole("button", { name: "Publish" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Publish version 3" }));
    await app.user.click(dialog.getByRole("button", { name: "Save and publish" }));
    expect(await screen.findByText("Version 3 published")).toBeDefined();
    expect(fake.callsOf("updateProcess")).toHaveLength(1);
    expect(fake.callsOf("publishProcess")[0]?.body).toEqual({ note: null });
  });

  test("an older version opens in the editor, or is restored as the next one", async () => {
    const { app, fake } = await openEditor();
    await app.user.click(screen.getByRole("tab", { name: "Versions" }));
    const current = within(await screen.findByRole("article", { name: "Version 2" }));
    expect(current.getByText("Finance signs off", { selector: "p" })).toBeDefined();
    expect(current.getByRole("button", { name: "Restore" })).toHaveProperty("disabled", true);

    await app.user.selectOptions(screen.getByRole("combobox", { name: "Version" }), "1");
    const first = within(await screen.findByRole("article", { name: "Version 1" }));
    expect(first.getByText("First cut")).toBeDefined();
    expect(
      within(first.getByRole("list", { name: "Steps of version 1" })).getAllByRole("listitem"),
    ).toHaveLength(1);

    await app.user.click(first.getByRole("button", { name: "Open in the editor" }));
    expect(
      await screen.findByText("Version 1 is open as the working copy. Save it to make it the draft."),
    ).toBeDefined();
    expect(screen.queryByRole("region", { name: "Finance signs off" })).toBeNull();
    expect(screen.getByRole("region", { name: "Check the invoice" })).toBeDefined();

    await app.user.click(screen.getByRole("tab", { name: "Versions" }));
    await app.user.selectOptions(screen.getByRole("combobox", { name: "Version" }), "1");
    await app.user.click(
      within(await screen.findByRole("article", { name: "Version 1" })).getByRole("button", {
        name: "Restore",
      }),
    );
    const dialog = within(await screen.findByRole("dialog", { name: "Restore version 1" }));
    expect(dialog.getByText(/published again as version 3/)).toBeDefined();
    await app.user.click(dialog.getByRole("button", { name: "Restore" }));
    expect(await screen.findByText("Version 1 restored as version 3")).toBeDefined();
    expect(fake.callsOf("restoreProcessVersion")).toHaveLength(1);
    expect(fake.versions.at(-1)).toMatchObject({ n: 3, restoredFrom: 1 });
  });
});

describe("the dry run", () => {
  test("walks a version with the answers given and shows each step and every write it would make", async () => {
    const { app, fake } = await openEditor();
    await app.user.click(screen.getByRole("button", { name: "Dry run" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Dry run" }));
    expect(dialog.getByRole("combobox", { name: "What to walk" })).toHaveProperty("value", "2");
    const input = dialog.getByRole("textbox", { name: "Input" });
    await app.user.clear(input);
    await app.user.type(input, "[[");
    expect(dialog.getByText("This is not a JSON object yet.")).toBeDefined();
    expect(dialog.getByRole("button", { name: "Run the dry run" })).toHaveProperty("disabled", true);
    await app.user.clear(input);
    await app.user.click(dialog.getByRole("button", { name: "Run the dry run" }));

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

    await app.user.type(dialog.getByRole("textbox", { name: "Finance signs off" }), "reject");
    await app.user.click(dialog.getByRole("button", { name: "Run the dry run" }));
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
    await app.user.type(step("Check the invoice").getByRole("textbox", { name: "Title" }), "!");
    await app.user.click(screen.getByRole("button", { name: "Dry run" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Dry run" }));
    expect(dialog.getByRole("combobox", { name: "What to walk" })).toHaveProperty("value", "draft");
    expect(dialog.getByText(/changes you have not saved are not in it/)).toBeDefined();
    await app.user.click(dialog.getByRole("button", { name: "Run the dry run" }));
    await screen.findByRole("region", { name: "What the run would do" });
    expect(fake.callsOf("simulateProcess")[0]?.body).toEqual({ input: {}, draft: true });
  });
});
