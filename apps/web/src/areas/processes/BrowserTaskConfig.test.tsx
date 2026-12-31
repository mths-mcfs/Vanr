import { describe, expect, test } from "bun:test";
import { CompletionContext } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { screen, within } from "@testing-library/react";
import { validateProcessSpec } from "@vanr/core/process-spec";
import { newServer, renderApp } from "../../../test/app.tsx";
import { completeSpecWord } from "./CodeMode.tsx";
import { graphToSpec, specToGraph } from "./graph.ts";
import { freshStepId, newStep, type ProcessSpec } from "./spec.ts";
import { run as makeRun, runStep, WORKSPACE, withProcesses } from "./testing.test.ts";

const EDITOR = `/workspace/${WORKSPACE}/processes/prc_invoices`;

async function openEditor(prepare?: (fake: ReturnType<typeof withProcesses>) => void) {
  const server = newServer();
  const fake = withProcesses(server);
  prepare?.(fake);
  const app = await renderApp({ path: EDITOR, signedInAs: "usr_ana", server });
  await screen.findByRole("heading", { level: 1, name: "Pay supplier invoices" });
  return { app, fake };
}

async function saveDraft(
  app: Awaited<ReturnType<typeof openEditor>>["app"],
  fake: ReturnType<typeof withProcesses>,
): Promise<ProcessSpec> {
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

describe("browser_task visual editor and views", () => {
  test("creates, configures, binds fromStep (promoting to v2 + context.steps), and saves a valid browser_task step", async () => {
    const { app, fake } = await openEditor((state) => {
      const target = state.processes[0];
      if (!target) throw new Error("expected fixture process");
      const spec: ProcessSpec = {
        version: 1,
        name: "Pay supplier invoices",
        triggers: [{ kind: "manual" }],
        entry: "fetch",
        steps: [
          {
            id: "fetch",
            title: "Fetch order",
            kind: "deterministic_code",
            config: { source: "{}" },
          },
        ],
        edges: [],
      };
      target.draftSpec = spec;
      const latest = state.versions.at(-1);
      if (latest) latest.spec = spec;
    });

    await app.user.selectOptions(screen.getByLabelText("Kind of step"), "browser_task");
    await app.user.click(screen.getByRole("button", { name: "Add step" }));

    const fetchRow = screen.getByRole("link", { name: /Fetch order/ });
    await app.user.click(fetchRow);
    const fetchRegion = within(await screen.findByRole("region", { name: "Fetch order" }));
    await app.user.click(fetchRegion.getByRole("button", { name: "Add link" }));
    await app.user.click(screen.getByRole("link", { name: "Back to Pay supplier invoices" }));

    const browserRow = screen.getByRole("link", { name: /Browser task/ });
    await app.user.click(browserRow);
    const region = within(await screen.findByRole("region", { name: "Browser task" }));

    await app.user.type(region.getByLabelText("Browser profile id"), "bprof_crm");
    await app.user.selectOptions(region.getByLabelText("Browser action"), "fill");
    await app.user.type(region.getByLabelText("URL"), "https://portal.example.com/orders");
    await app.user.type(region.getByLabelText("Element selector"), "#order-code");

    await app.user.selectOptions(region.getByLabelText("Source for Text value"), "fromStep");
    await app.user.selectOptions(region.getByLabelText("Step for Text value"), "fetch");
    await app.user.type(region.getByLabelText("Output path for Text value"), "code");

    await app.user.type(region.getByLabelText("Timeout (seconds)"), "45");
    await app.user.click(region.getByLabelText("Open visible browser window (headed)"));
    await app.user.click(region.getByLabelText("Submits a form (requires approval)"));

    await app.user.click(screen.getByRole("link", { name: "Back to Pay supplier invoices" }));
    const saved = await saveDraft(app, fake);

    expect(saved.version).toBe(2);
    const step = saved.steps.find((s) => s.kind === "browser_task");
    expect(step).toBeDefined();
    expect(step?.context?.steps).toContain("fetch");
    expect(step?.kind === "browser_task" && step.config).toEqual({
      profileId: "bprof_crm",
      action: "fill",
      url: "https://portal.example.com/orders",
      selector: "#order-code",
      text: { fromStep: "fetch", path: "code" },
      timeoutMs: 45_000,
      headed: true,
      submits: true,
    });
    expect(validateProcessSpec(saved).ok).toBe(true);
  });

  test("upload action reveals file path input and saves a valid upload step", async () => {
    const { app, fake } = await openEditor((state) => {
      const target = state.processes[0];
      if (!target) throw new Error("expected fixture process");
      const spec: ProcessSpec = {
        version: 2,
        name: "Pay supplier invoices",
        triggers: [{ kind: "manual" }],
        entry: "up",
        steps: [
          {
            id: "up",
            title: "Upload receipt",
            kind: "browser_task",
            config: {
              profileId: "bprof_crm",
              action: "upload",
              url: "https://portal.example.com/upload",
              selector: "input[type=file]",
              text: "receipts/inv.pdf",
            },
          },
        ],
        edges: [],
      };
      target.draftSpec = spec;
      const latest = state.versions.at(-1);
      if (latest) latest.spec = spec;
    });

    await app.user.click(screen.getByRole("link", { name: /Upload receipt/ }));
    const region = within(await screen.findByRole("region", { name: "Upload receipt" }));
    const fileInput = region.getByLabelText("File path") as HTMLInputElement;
    expect(fileInput.value).toBe("receipts/inv.pdf");
    await app.user.clear(fileInput);
    await app.user.type(fileInput, "receipts/inv-2.pdf");

    await app.user.click(screen.getByRole("link", { name: "Back to Pay supplier invoices" }));
    const saved = await saveDraft(app, fake);
    expect(validateProcessSpec(saved).ok).toBe(true);
    expect(saved.steps[0]?.kind === "browser_task" && saved.steps[0].config.text).toBe("receipts/inv-2.pdf");
  });

  test("CodeMode autocomplete, graph round-trip, and freshStepId support browser_task", () => {
    expect(freshStepId("browser_task", ["browser_task-1"])).toBe("browser_task-2");
    const step = newStep("browser_task", "browser_task-1", "Browser task", "prompt");
    expect(step.kind).toBe("browser_task");

    const state = EditorState.create({ doc: '{"kind": "brow' });
    const completion = completeSpecWord(new CompletionContext(state, state.doc.length, true));
    const labels = completion?.options.map((o) => o.label) ?? [];
    expect(labels).toContain('"browser_task"');
    expect(labels).toContain('"profileId"');
    expect(labels).toContain('"headed"');
    expect(labels).toContain('"navigate"');

    const base: ProcessSpec = {
      version: 2,
      name: "Graph browser",
      triggers: [{ kind: "manual" }],
      entry: "browse",
      steps: [
        {
          id: "browse",
          title: "Check portal",
          kind: "browser_task",
          config: {
            profileId: "bprof_1",
            action: "read",
            url: "https://portal.example.com",
          },
        },
      ],
      edges: [],
    };
    const graph = specToGraph(base, (s) => ({ title: s.title, stepKind: s.kind }));
    const back = graphToSpec(base, graph.nodes, graph.edges, (id, kind) => newStep(kind, id, kind, "prompt"));
    expect(back.issues).toEqual([]);
    expect(back.spec.steps[0]?.kind).toBe("browser_task");
  });

  test("ProcessRun renders browser_task completion label and hides internal _risk", async () => {
    const server = newServer();
    const fake = withProcesses(server);
    const createdRun = makeRun("run_browser_1", { status: "succeeded", version: 2 });
    fake.runs.push(createdRun);
    fake.steps.push(
      runStep("pstep_b1", "browse", {
        runId: createdRun.id,
        kind: "browser_task",
        status: "succeeded",
        input: {},
        output: {
          url: "https://portal.example.com/status",
          title: "Status",
          _risk: { readExternal: true, sources: ["https://portal.example.com/status"] },
        },
        startedAt: "2026-11-10T09:00:00.000Z",
        finishedAt: "2026-11-10T09:00:02.000Z",
      }),
    );
    const latestVersion = fake.versions.at(-1);
    if (latestVersion) {
      latestVersion.spec = {
        version: 2,
        name: "Pay supplier invoices",
        triggers: [{ kind: "manual" }],
        entry: "browse",
        steps: [
          {
            id: "browse",
            title: "Check supplier portal",
            kind: "browser_task",
            config: { profileId: "bprof_1", action: "read", url: "https://portal.example.com/status" },
          },
        ],
        edges: [],
      };
    }

    const app = await renderApp({
      path: `/workspace/${WORKSPACE}/processes/prc_invoices/runs/${createdRun.id}`,
      signedInAs: "usr_ana",
      server,
    });
    expect(await screen.findByText("Check supplier portal")).toBeTruthy();
    expect(screen.getByText("Ran the browser task")).toBeTruthy();
    await app.user.click(screen.getByText("Check supplier portal"));
    const drawer = await screen.findByRole("dialog");
    expect(drawer.textContent).toContain("https://portal.example.com/status");
    expect(drawer.textContent).not.toContain("_risk");
  });

  test("Simulate panel displays browser_task trace and wouldDo preview", async () => {
    const server = newServer();
    const fake = withProcesses(server);
    fake.simulation = () => ({
      mode: "dry_run",
      status: "succeeded",
      steps: [
        {
          stepId: "browse",
          kind: "browser_task",
          status: "succeeded",
          outcome: null,
          output: { simulated: true, readExternal: true },
          error: null,
        },
      ],
      wouldDo: [{ tool: "browser.read", title: "Check portal", effect: "K0", decision: "allow" }],
      output: { browse: { simulated: true, readExternal: true } },
    });

    const app = await renderApp({
      path: `${EDITOR}?panel=simulate`,
      signedInAs: "usr_ana",
      server,
    });
    await app.user.click(await screen.findByRole("button", { name: "Run the dry run" }));
    expect(await screen.findByText("Browser task")).toBeTruthy();
    expect(screen.getByText("browser.read")).toBeTruthy();
  });
});
