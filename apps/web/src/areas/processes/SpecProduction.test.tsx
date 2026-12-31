import { describe, expect, test } from "bun:test";
import { CompletionContext } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { screen, waitFor, within } from "@testing-library/react";
import { validateProcessSpec } from "@vanr/core/process-spec";
import { newServer, renderApp } from "../../../test/app.tsx";
import { completeSpecWord } from "./CodeMode.tsx";
import type { ProcessSpec } from "./spec.ts";
import { invoiceSpec, WORKSPACE, withProcesses } from "./testing.test.ts";

const EDITOR = `/workspace/${WORKSPACE}/processes/prc_invoices`;
const ARCHIVED = `/workspace/${WORKSPACE}/processes/prc_old`;
const NEW_PROCESS = `/workspace/${WORKSPACE}/processes?new=1`;

const RULES_WARNING =
  "Built from local rules without an AI model. Review the steps and bindings before publishing.";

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

const stepRow = (name: string) =>
  screen.queryByRole("link", { name: new RegExp(`^\\d+\\s?${escaped(name)}\\s?(${KINDS})`) });

const mode = (name: "Document" | "Flow" | "Code") =>
  within(screen.getByRole("group", { name: "View" })).getByRole("button", { name });

type App = Awaited<ReturnType<typeof openEditor>>["app"];

function setPublishedSpec(fake: ReturnType<typeof withProcesses>, spec: ProcessSpec) {
  const latest = fake.versions.at(-1);
  if (latest !== undefined) latest.spec = spec;
}

async function openEditor(
  prepare?: (fake: ReturnType<typeof withProcesses>) => void,
  signedInAs = "usr_ana",
  path = EDITOR,
  title = "Pay supplier invoices",
) {
  const server = newServer();
  const fake = withProcesses(server);
  prepare?.(fake);
  const app = await renderApp({ path, signedInAs, server });
  await screen.findByRole("heading", { level: 1, name: title });
  return { app, fake };
}

async function openStep(app: App, name: string) {
  const row = stepRow(name);
  if (row === null) throw new Error(`no step ${name} in the document`);
  await app.user.click(row);
  return within(await screen.findByRole("region", { name }));
}

async function back(app: App, name = "Pay supplier invoices") {
  await app.user.click(screen.getByRole("link", { name: `Back to ${name}` }));
  await screen.findByRole("group", { name: "View" });
}

function codeView(): EditorView {
  const content = document.querySelector<HTMLElement>(".processes__code-editor .cm-content");
  const view = content === null ? null : EditorView.findFromDOM(content);
  if (view === null) throw new Error("the code view is not open");
  return view;
}

async function openCode(app: App) {
  await app.user.click(mode("Code"));
  await waitFor(() => {
    codeView();
  });
}

const codeSpec = () => JSON.parse(codeView().state.doc.toString()) as ProcessSpec;

async function saveDraft(app: App, fake: ReturnType<typeof withProcesses>): Promise<ProcessSpec> {
  const before = fake.callsOf("updateProcess").length;
  await app.user.click(await screen.findByRole("button", { name: "More actions" }));
  await app.user.click(
    await within(await screen.findByRole("menu")).findByRole("menuitem", { name: "Save draft" }),
  );
  await screen.findByText("Draft saved");
  const saved = fake.callsOf("updateProcess")[before]?.body.draftSpec as ProcessSpec | undefined;
  if (saved === undefined) throw new Error("draft was not sent");
  return saved;
}

async function addBindingField(app: App, scope: ReturnType<typeof within>, key: string) {
  const name = scope.getByRole("textbox", { name: "New field name" });
  await app.user.clear(name);
  await app.user.type(name, key);
  await app.user.click(scope.getByRole("button", { name: "Add field" }));
}

describe("desk trigger, customer return, and deliverables", () => {
  test("activating desk on a v1 process initializes customerReturn and promotes version to 2", async () => {
    const { app, fake } = await openEditor();
    expect(screen.queryByRole("group", { name: "Customer return" }) === null).toBe(true);

    await app.user.selectOptions(screen.getByRole("combobox", { name: "Trigger 1" }), "desk");
    const ret = within(await screen.findByRole("group", { name: "Customer return" }));
    expect(ret.getByRole("combobox", { name: "How this process ends for the customer" })).toHaveProperty(
      "value",
      "none",
    );

    const saved = await saveDraft(app, fake);
    expect(saved.version).toBe(2);
    expect(saved.triggers).toEqual([{ kind: "desk" }]);
    expect(saved.customerReturn).toEqual({ kind: "none" });
    expect(validateProcessSpec(saved).ok).toBe(true);

    await openCode(app);
    const live = codeSpec();
    expect(live.version).toBe(2);
    expect(live.customerReturn).toEqual({ kind: "none" });
  });

  test("configures deliverables and customerReturn reply/handoff into a valid v2 spec", async () => {
    const { app, fake } = await openEditor();
    await app.user.selectOptions(screen.getByRole("combobox", { name: "Trigger 1" }), "desk");

    const deliv = within(await screen.findByRole("group", { name: "Deliverables" }));
    await app.user.selectOptions(deliv.getByRole("combobox", { name: "Expected outputs" }), "list");
    await app.user.clear(deliv.getByRole("textbox", { name: "Deliverable 1 title" }));
    await app.user.type(deliv.getByRole("textbox", { name: "Deliverable 1 title" }), "Summary note");
    await app.user.clear(deliv.getByRole("textbox", { name: "Deliverable 1 key" }));
    await app.user.type(deliv.getByRole("textbox", { name: "Deliverable 1 key" }), "summary");
    await app.user.selectOptions(deliv.getByRole("combobox", { name: "Deliverable 1 kind" }), "file");
    await app.user.type(deliv.getByRole("textbox", { name: "Deliverable 1 destination id" }), "folder_1");
    await app.user.click(deliv.getByRole("checkbox", { name: "Required deliverable 1" }));

    await app.user.click(deliv.getByRole("button", { name: "Add deliverable" }));
    await app.user.clear(deliv.getByRole("textbox", { name: "Deliverable 2 title" }));
    await app.user.type(deliv.getByRole("textbox", { name: "Deliverable 2 title" }), "Ledger row");
    await app.user.clear(deliv.getByRole("textbox", { name: "Deliverable 2 key" }));
    await app.user.type(deliv.getByRole("textbox", { name: "Deliverable 2 key" }), "ledger");
    await app.user.selectOptions(deliv.getByRole("combobox", { name: "Deliverable 2 kind" }), "base_row");
    await app.user.type(deliv.getByRole("textbox", { name: "Deliverable 2 destination id" }), "base_inv");

    await app.user.click(deliv.getByRole("button", { name: "Add deliverable" }));
    await app.user.click(deliv.getByRole("button", { name: "Remove deliverable 3" }));

    const ret = within(await screen.findByRole("group", { name: "Customer return" }));
    await app.user.selectOptions(
      ret.getByRole("combobox", { name: "How this process ends for the customer" }),
      "reply",
    );
    await app.user.selectOptions(ret.getByRole("combobox", { name: "Source for Reply text" }), "fromStep");
    await app.user.selectOptions(ret.getByRole("combobox", { name: "Step for Reply text" }), "pay");
    await app.user.type(ret.getByRole("textbox", { name: "Output path for Reply text" }), "summary");
    await app.user.type(ret.getByRole("textbox", { name: "Fallback value for Reply text" }), "Done.");

    await openCode(app);
    const replySpec = codeSpec();
    expect(replySpec.version).toBe(2);
    expect(replySpec.deliverables).toEqual([
      {
        key: "summary",
        kind: "file",
        title: "Summary note",
        destinationId: "folder_1",
        required: false,
      },
      {
        key: "ledger",
        kind: "base_row",
        title: "Ledger row",
        destinationId: "base_inv",
        required: true,
      },
    ]);
    expect(replySpec.customerReturn).toEqual({
      kind: "reply",
      text: { fromStep: "pay", path: "summary", default: "Done." },
    });
    expect(validateProcessSpec(replySpec)).toEqual({ ok: true, spec: replySpec });

    await app.user.click(mode("Document"));
    const retAgain = within(await screen.findByRole("group", { name: "Customer return" }));
    await app.user.selectOptions(
      retAgain.getByRole("combobox", { name: "How this process ends for the customer" }),
      "handoff",
    );
    await app.user.type(retAgain.getByRole("textbox", { name: "Reason" }), "Needs finance review");
    await app.user.type(
      retAgain.getByRole("textbox", { name: "Handoff summary" }),
      "INV-7 exceeded auto-pay limit.",
    );

    const saved = await saveDraft(app, fake);
    expect(saved.version).toBe(2);
    expect(saved.customerReturn).toEqual({
      kind: "handoff",
      reason: "Needs finance review",
      summary: "INV-7 exceeded auto-pay limit.",
    });
    expect(saved.deliverables).toHaveLength(2);
    expect(validateProcessSpec(saved).ok).toBe(true);
  });
});

describe("step input bindings and runner exclusion", () => {
  test("mutate_workspace preserves nested fields, promotes v2, and adds context.steps on fromStep", async () => {
    const { app } = await openEditor((fake) => {
      const spec = invoiceSpec();
      const pay = spec.steps[2];
      if (pay?.kind === "mutate_workspace") {
        pay.config = {
          target: "base_row",
          operation: "update",
          input: { paid: true, nested: { tags: ["a", 1] } },
        };
      }
      setPublishedSpec(fake, spec);
    });

    const pay = await openStep(app, "Mark it paid");
    await addBindingField(app, pay, "customer");
    await app.user.selectOptions(pay.getByRole("combobox", { name: "Source for customer" }), "fromInput");
    await app.user.clear(pay.getByRole("textbox", { name: "Input path for customer" }));
    await app.user.type(pay.getByRole("textbox", { name: "Input path for customer" }), "customer.name");
    await app.user.type(pay.getByRole("textbox", { name: "Fallback value for customer" }), "anon");

    await addBindingField(app, pay, "amount");
    await app.user.selectOptions(pay.getByRole("combobox", { name: "Source for amount" }), "fromStep");
    await app.user.selectOptions(pay.getByRole("combobox", { name: "Step for amount" }), "check");
    await app.user.type(pay.getByRole("textbox", { name: "Output path for amount" }), "total");
    await app.user.selectOptions(
      pay.getByRole("combobox", { name: "Format for Fallback value for amount" }),
      "json",
    );
    await app.user.type(pay.getByRole("textbox", { name: "Fallback value for amount" }), "0");

    expect(pay.getByRole("switch", { name: "Check the invoice" }).getAttribute("aria-checked")).toBe("true");

    await back(app);
    await openCode(app);
    const live = codeSpec();
    expect(live.version).toBe(2);
    const payStep = live.steps[2];
    if (payStep?.kind !== "mutate_workspace") throw new Error("expected mutate_workspace step");
    expect(payStep.config.input).toEqual({
      paid: true,
      nested: { tags: ["a", 1] },
      customer: { fromInput: "customer.name", default: "anon" },
      amount: { fromStep: "check", path: "total", default: 0 },
    });
    expect(payStep.context?.steps).toContain("check");
    expect(validateProcessSpec(live)).toEqual({ ok: true, spec: live });
  });

  test("connector_action uses BindingInputEditor for common services and JsonField for runner services", async () => {
    const { app } = await openEditor((fake) => {
      const spec = invoiceSpec();
      spec.steps[2] = {
        id: "pay",
        kind: "connector_action",
        title: "Mark it paid",
        config: { service: "slack", action: "post_message", effect: "K1" },
        ui: { x: 640, y: 0 },
      };
      setPublishedSpec(fake, spec);
    });

    const step = await openStep(app, "Mark it paid");
    expect(step.getByRole("textbox", { name: "New field name" })).toBeDefined();
    expect(step.queryByRole("textbox", { name: "Input" }) === null).toBe(true);

    await addBindingField(app, step, "channel");
    await app.user.selectOptions(step.getByRole("combobox", { name: "Source for channel" }), "fromStep");
    await app.user.selectOptions(step.getByRole("combobox", { name: "Step for channel" }), "approve");
    await app.user.type(step.getByRole("textbox", { name: "Output path for channel" }), "channelId");
    expect(step.getByRole("switch", { name: "Finance signs off" }).getAttribute("aria-checked")).toBe("true");

    await back(app);
    await openCode(app);
    const live = codeSpec();
    expect(live.version).toBe(2);
    expect(live.steps[2]?.context?.steps).toEqual(["approve"]);
    expect(validateProcessSpec(live).ok).toBe(true);

    await app.user.click(mode("Document"));
    const reopened = await openStep(app, "Mark it paid");
    const service = reopened.getByRole("textbox", { name: "Service" });
    await app.user.clear(service);
    await app.user.type(service, "runner:r_1");
    expect(reopened.queryByRole("textbox", { name: "New field name" }) === null).toBe(true);
    expect(reopened.queryByRole("button", { name: "Add field" }) === null).toBe(true);
    expect(reopened.getByRole("textbox", { name: "Input" })).toBeDefined();
  });

  test.each([
    {
      name: "decimal 1.05 in JSON mode keeps intermediate text and saves 1.05",
      format: "json" as const,
      typed: "1.05",
      expectedText: "1.05",
      expectedValue: 1.05,
    },
    {
      name: "negative decimal -0.5 in JSON mode keeps sign and saves -0.5",
      format: "json" as const,
      typed: "-0.5",
      expectedText: "-0.5",
      expectedValue: -0.5,
    },
    {
      name: "spaced JSON object preserves typed spacing while saving parsed object",
      format: "json" as const,
      typed: '{{"a": 1}',
      expectedText: '{"a": 1}',
      expectedValue: { a: 1 },
    },
    {
      name: "long numeric string in text mode stays an exact string",
      format: "text" as const,
      typed: "1234567890123456789",
      expectedText: "1234567890123456789",
      expectedValue: "1234567890123456789",
    },
    {
      name: "bracketed text in text mode stays a plain string without JSON error",
      format: "text" as const,
      typed: "[[Urgent] hi",
      expectedText: "[Urgent] hi",
      expectedValue: "[Urgent] hi",
    },
  ])("fixed literal typing: $name", async ({ format, typed, expectedText, expectedValue }) => {
    const { app } = await openEditor();
    const pay = await openStep(app, "Mark it paid");
    await addBindingField(app, pay, "val");
    if (format === "json") {
      await app.user.selectOptions(pay.getByRole("combobox", { name: "Format for Value for val" }), "json");
    }
    const input = pay.getByRole("textbox", { name: "Value for val" });
    await app.user.type(input, typed);
    expect(input).toHaveProperty("value", expectedText);
    expect(pay.queryByText("This is not valid JSON yet.") === null).toBe(true);

    await back(app);
    await openCode(app);
    const payStep = codeSpec().steps[2];
    if (payStep?.kind !== "mutate_workspace") throw new Error("expected mutate_workspace step");
    expect(payStep.config.input?.val).toEqual(expectedValue);
  });

  test.each([
    { label: "plain integer", typed: "9007199254740993" },
    { label: "decimal integer notation", typed: "9007199254740993.0" },
    { label: "exponent integer notation", typed: "9007199254740993e0" },
    { label: "nested object unsafe integer", typed: '{{"id": 9007199254740993.0}' },
    { label: "nested array unsafe integer", typed: "[[9007199254740993e0]" },
  ])(
    "JSON mode rejects $label and restores original value instead of truncated prefix",
    async ({ typed }) => {
      const { app } = await openEditor((fake) => {
        const spec = invoiceSpec();
        const pay = spec.steps[2];
        if (pay?.kind === "mutate_workspace") {
          pay.config = { target: "base_row", operation: "update", input: { big: 42 } };
        }
        setPublishedSpec(fake, spec);
      });
      const pay = await openStep(app, "Mark it paid");
      const input = pay.getByRole("textbox", { name: "Value for big" });
      await app.user.clear(input);
      await app.user.type(input, typed);
      expect(pay.getByText("This is not valid JSON yet.")).toBeDefined();

      await back(app);
      await openCode(app);
      const payStep = codeSpec().steps[2];
      if (payStep?.kind !== "mutate_workspace") throw new Error("expected mutate_workspace step");
      expect(payStep.config.input?.big).toBe(42);
    },
  );

  test("desk spec missing customerReturn starts unselected and allows picking No reply", async () => {
    const { app } = await openEditor((fake) => {
      const spec: ProcessSpec = {
        ...invoiceSpec(),
        version: 2,
        triggers: [{ kind: "desk" }],
      };
      setPublishedSpec(fake, spec);
    });

    const ret = within(await screen.findByRole("group", { name: "Customer return" }));
    const select = ret.getByRole("combobox", { name: "How this process ends for the customer" });
    expect(select).toHaveProperty("value", "");
    expect(
      screen.getByText("A process started from the desk must define how it returns to the customer."),
    ).toBeDefined();

    await app.user.selectOptions(select, "none");
    expect(select).toHaveProperty("value", "none");
    expect(await screen.findByText("Ready to publish")).toBeDefined();

    await openCode(app);
    expect(codeSpec().customerReturn).toEqual({ kind: "none" });
    expect(validateProcessSpec(codeSpec()).ok).toBe(true);
  });

  test("root input binding uses JsonField and BindingInputEditor rejects fromInput/fromStep field names", async () => {
    const { app } = await openEditor((fake) => {
      const spec: ProcessSpec = {
        ...invoiceSpec(),
        version: 2,
        steps: invoiceSpec().steps.map((step) =>
          step.id === "pay" && step.kind === "mutate_workspace"
            ? {
                ...step,
                context: { steps: ["check"] },
                config: { ...step.config, input: { fromStep: "check", path: "row" } },
              }
            : step,
        ),
      };
      setPublishedSpec(fake, spec);
    });

    const rootBound = await openStep(app, "Mark it paid");
    expect(rootBound.getByRole("textbox", { name: "Input" })).toBeDefined();
    expect(rootBound.queryByRole("textbox", { name: "New field name" }) === null).toBe(true);

    app.unmount();

    const normal = await openEditor();
    const pay = await openStep(normal.app, "Mark it paid");
    const nameInput = pay.getByRole("textbox", { name: "New field name" });
    const addBtn = pay.getByRole("button", { name: "Add field" });
    for (const forbidden of ["fromInput", "fromStep"]) {
      await normal.app.user.clear(nameInput);
      await normal.app.user.type(nameInput, forbidden);
      expect(addBtn, forbidden).toHaveProperty("disabled", true);
    }
  });

  test("v1 spec with binding-shaped literal payloads stays v1 across edits and blocks silent v2 promotion", async () => {
    const legacyInput = {
      nested: { fromInput: "region" },
      metadata: { fromInput: "region", label: "old" },
    };
    const { app } = await openEditor((fake) => {
      const spec = invoiceSpec();
      const pay = spec.steps[2];
      if (pay?.kind === "mutate_workspace") {
        pay.config = { target: "base_row", operation: "update", input: legacyInput };
      }
      spec.steps.push({
        id: "notify",
        kind: "mutate_workspace",
        title: "Log note",
        config: { target: "memory", operation: "create", input: { note: "ok" } },
      });
      spec.edges.push({ from: "pay", to: "notify" });
      setPublishedSpec(fake, spec);
    });

    const check = await openStep(app, "Check the invoice");
    await app.user.clear(check.getByRole("textbox", { name: "Title" }));
    await app.user.type(check.getByRole("textbox", { name: "Title" }), "Verify invoice");
    await back(app);

    const pay = await openStep(app, "Mark it paid");
    expect(pay.getByText(/This v1 step contains literal keys named fromInput or fromStep/)).toBeDefined();
    expect(pay.getByRole("textbox", { name: "Input" })).toBeDefined();
    await back(app);

    const notify = await openStep(app, "Log note");
    expect(notify.getByText(/Process bindings are locked while v1 steps \(pay\)/)).toBeDefined();
    const sourceSelect = notify.getByRole("combobox", { name: "Source for note" }) as HTMLSelectElement;
    expect(Array.from(sourceSelect.options).map((option) => option.value)).toEqual(["literal"]);
    await back(app);

    await app.user.selectOptions(screen.getByRole("combobox", { name: "Trigger 1" }), "desk");
    await openCode(app);
    const live = codeSpec();
    expect(live.version).toBe(1);
    const payStep = live.steps[2];
    if (payStep?.kind !== "mutate_workspace") throw new Error("expected mutate_workspace step");
    expect(payStep.config.input).toEqual(legacyInput);
    expect(validateProcessSpec(live).ok).toBe(true);
  });

  test("existing multiline string literal preserves line breaks across edits", async () => {
    const { app } = await openEditor((fake) => {
      const spec = invoiceSpec();
      const pay = spec.steps[2];
      if (pay?.kind === "mutate_workspace") {
        pay.config = { target: "base_row", operation: "update", input: { body: "First\nSecond" } };
      }
      setPublishedSpec(fake, spec);
    });

    const pay = await openStep(app, "Mark it paid");
    const body = pay.getByRole("textbox", { name: "Value for body" });
    expect(body).toHaveProperty("value", "First\nSecond");
    await app.user.type(body, " updated");
    expect(body).toHaveProperty("value", "First\nSecond updated");

    await back(app);
    await openCode(app);
    const payStep = codeSpec().steps[2];
    if (payStep?.kind !== "mutate_workspace") throw new Error("expected mutate_workspace step");
    expect(payStep.config.input?.body).toBe("First\nSecond updated");
  });

  test.each([
    {
      name: "reply binding default",
      customerReturn: {
        kind: "reply" as const,
        text: { fromStep: "pay", path: "summary", default: "First\nSecond" },
      },
      textbox: "Fallback value for Reply text",
      extract: (spec: ProcessSpec) =>
        spec.customerReturn?.kind === "reply" && typeof spec.customerReturn.text !== "string"
          ? spec.customerReturn.text.default
          : undefined,
    },
    {
      name: "none reason",
      customerReturn: { kind: "none" as const, reason: "First\nSecond" },
      textbox: "Reason",
      extract: (spec: ProcessSpec) =>
        spec.customerReturn?.kind === "none" ? spec.customerReturn.reason : undefined,
    },
    {
      name: "handoff reason",
      customerReturn: { kind: "handoff" as const, reason: "First\nSecond" },
      textbox: "Reason",
      extract: (spec: ProcessSpec) =>
        spec.customerReturn?.kind === "handoff" ? spec.customerReturn.reason : undefined,
    },
  ])(
    "customerReturn $name preserves line breaks across edits",
    async ({ customerReturn, textbox, extract }) => {
      const { app } = await openEditor((fake) => {
        const spec: ProcessSpec = {
          ...invoiceSpec(),
          version: 2,
          triggers: [{ kind: "desk" }],
          customerReturn,
        };
        setPublishedSpec(fake, spec);
      });

      const ret = within(await screen.findByRole("group", { name: "Customer return" }));
      const field = ret.getByRole("textbox", { name: textbox });
      expect(field).toHaveProperty("value", "First\nSecond");
      await app.user.type(field, " updated");
      expect(field).toHaveProperty("value", "First\nSecond updated");

      await openCode(app);
      expect(extract(codeSpec())).toBe("First\nSecond updated");
    },
  );
});

describe("readOnly SpecProduction and BindingInputEditor", () => {
  const lockedSpec = (name: string): ProcessSpec => ({
    ...invoiceSpec(),
    version: 2,
    name,
    triggers: [{ kind: "desk" }],
    deliverables: [{ key: "doc", kind: "wiki_page", title: "Summary", required: true }],
    customerReturn: { kind: "reply", text: "Done." },
  });

  test.each([
    { label: "plain member", user: "usr_iris", path: EDITOR, title: "Pay supplier invoices" },
    { label: "archived process", user: "usr_ana", path: ARCHIVED, title: "Old payroll" },
  ])("$label sees disabled controls without add/remove buttons", async ({ user, path, title }) => {
    const { app } = await openEditor(
      (fake) => {
        const spec = lockedSpec(title);
        if (path === ARCHIVED) {
          fake.processes = fake.processes.map((each) =>
            each.id === "prc_old" ? { ...each, draftSpec: spec } : each,
          );
        } else {
          setPublishedSpec(fake, spec);
        }
      },
      user,
      path,
      title,
    );

    const deliv = within(await screen.findByRole("group", { name: "Deliverables" }));
    expect(
      deliv.getByRole("combobox", { name: "Expected outputs" }).closest("fieldset[disabled]"),
    ).not.toBeNull();
    expect(
      deliv.getByRole("textbox", { name: "Deliverable 1 title" }).closest("fieldset[disabled]"),
    ).not.toBeNull();
    expect(deliv.getByRole("checkbox", { name: "Required deliverable 1" })).toHaveProperty("disabled", true);
    expect(deliv.queryByRole("button", { name: "Add deliverable" }) === null).toBe(true);
    expect(deliv.queryByRole("button", { name: "Remove deliverable 1" }) === null).toBe(true);

    const ret = within(screen.getByRole("group", { name: "Customer return" }));
    expect(
      ret
        .getByRole("combobox", { name: "How this process ends for the customer" })
        .closest("fieldset[disabled]"),
    ).not.toBeNull();
    expect(ret.getByRole("textbox", { name: "Reply text" }).closest("fieldset[disabled]")).not.toBeNull();
    expect(ret.queryByRole("button", { name: "Remove customer return" }) === null).toBe(true);

    const pay = await openStep(app, "Mark it paid");
    expect(
      pay.getByRole("combobox", { name: "Source for paid" }).closest("fieldset[disabled]"),
    ).not.toBeNull();
    expect(pay.getByRole("textbox", { name: "Value for paid" }).closest("fieldset[disabled]")).not.toBeNull();
    expect(pay.queryByRole("textbox", { name: "New field name" }) === null).toBe(true);
    expect(pay.queryByRole("button", { name: "Add field" }) === null).toBe(true);
    expect(pay.queryByRole("button", { name: "Remove field paid" }) === null).toBe(true);
  });
});

describe("CodeMode v2 autocomplete and translated v2 issues", () => {
  test("completeSpecWord includes v2 keywords and excludes agentId", () => {
    const state = EditorState.create({ doc: '"', selection: { anchor: 1 } });
    const result = completeSpecWord(new CompletionContext(state, 1, true));
    if (result === null) throw new Error("expected completion options");
    const labels = new Set(result.options.map((option) => option.label));

    for (const word of [
      "deliverables",
      "customerReturn",
      "fromInput",
      "fromStep",
      "path",
      "default",
      "desk",
      "reply",
      "handoff",
      "none",
      "destinationId",
      "required",
    ]) {
      expect(labels.has(`"${word}"`), word).toBe(true);
    }
    expect(labels.has('"agentId"')).toBe(false);
  });

  test.each([
    {
      name: "desk_missing_customer_return",
      expected: "A process started from the desk must define how it returns to the customer.",
      stepName: null as string | null,
      mutate: (spec: ProcessSpec): ProcessSpec => ({
        ...spec,
        version: 2,
        triggers: [{ kind: "desk" }],
      }),
    },
    {
      name: "binding_not_upstream",
      expected: "check binds to a step that does not run before it.",
      stepName: "Check the invoice",
      mutate: (spec: ProcessSpec): ProcessSpec => ({
        ...spec,
        version: 2,
        steps: spec.steps.map((step) =>
          step.id === "check"
            ? {
                ...step,
                kind: "mutate_workspace",
                config: {
                  target: "base_row",
                  operation: "update",
                  input: { paid: { fromStep: "pay", path: "ok" } },
                },
              }
            : step,
        ),
      }),
    },
    {
      name: "binding_missing_context_step",
      expected: "pay binds to an earlier step that is not listed in its read steps.",
      stepName: "Mark it paid",
      mutate: (spec: ProcessSpec): ProcessSpec => ({
        ...spec,
        version: 2,
        steps: spec.steps.map((step) =>
          step.id === "pay" && step.kind === "mutate_workspace"
            ? {
                ...step,
                config: {
                  ...step.config,
                  input: { total: { fromStep: "check", path: "total" } },
                },
              }
            : step,
        ),
      }),
    },
  ])("translates $name in CodeMode and DocumentMode", async ({ expected, stepName, mutate }) => {
    const { app } = await openEditor((fake) => {
      setPublishedSpec(fake, mutate(invoiceSpec()));
    });

    if (stepName === null) {
      expect(
        within(screen.getByRole("list", { name: "What the process still lacks" })).getByText(expected),
      ).toBeDefined();
    } else {
      const step = await openStep(app, stepName);
      expect(
        within(step.getByRole("list", { name: `What ${stepName} still lacks` })).getByText(expected),
      ).toBeDefined();
      await back(app);
    }

    await openCode(app);
    const problems = within(await screen.findByRole("list", { name: "Problems in the code" }));
    expect(problems.getByText(new RegExp(escaped(expected)))).toBeDefined();
  });
});

describe("Drafter rules warning", () => {
  test.each([
    { source: "rules" as const, showsWarning: true },
    { source: "model" as const, showsWarning: false },
  ])("source=$source warning visible=$showsWarning", async ({ source, showsWarning }) => {
    const server = newServer();
    const fake = withProcesses(server);
    fake.draft = () => ({
      spec: invoiceSpec(),
      issues: [],
      summary: "Checks each invoice.",
      source,
    });
    const app = await renderApp({ path: NEW_PROCESS, signedInAs: "usr_ana", server });
    await screen.findByRole("textbox", { name: "What does this process do?" });
    await app.user.type(
      screen.getByRole("textbox", { name: "What does this process do?" }),
      "Check and pay invoices.",
    );
    await app.user.click(screen.getByRole("button", { name: "Draft the steps" }));
    const draft = within(await screen.findByRole("region", { name: "The draft" }));
    if (showsWarning) {
      expect(within(draft.getByRole("status")).getByText(RULES_WARNING)).toBeDefined();
    } else {
      expect(draft.queryByText(RULES_WARNING) === null).toBe(true);
    }
  });
});
