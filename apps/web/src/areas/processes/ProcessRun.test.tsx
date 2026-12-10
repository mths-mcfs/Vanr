import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import type { DecisionItem } from "@vanr/contract";
import type { FakeServer } from "../../../dev/fake-server.ts";
import { newServer, renderApp } from "../../../test/app.tsx";
import { invoiceSpec, run, runStep, WORKSPACE, withProcesses } from "./testing.test.ts";

const RUN = `/workspace/${WORKSPACE}/processes/prc_invoices/runs`;

const question = (extra: Partial<DecisionItem> = {}): DecisionItem => ({
  id: "dec_9",
  approvalId: null,
  createdAt: "2026-11-10T09:00:42.000Z",
  createdBy: null,
  dueAt: null,
  effect: null,
  kind: "process_ask",
  payload: { stepId: "approve", options: ["approve", "reject"], allowFreeText: false },
  processRunId: "run_1",
  resolution: null,
  resolvedAt: null,
  resolvedBy: null,
  sectorId: "sec_finance",
  status: "pending",
  subjectId: null,
  subjectKind: null,
  summary: "INV-7 is above the US$ 3,000 the process pays on its own.",
  title: "Pay US$ 4,280 to Acme Print",
  updatedAt: "2026-11-10T09:00:42.000Z",
  ...extra,
});

/** The decision a waiting step asks, answered in front of the process fake. */
function withDecision(server: FakeServer, item: DecisionItem) {
  const state = { item, resolved: [] as Record<string, unknown>[] };
  const fetchOf = server.fetch.bind(server);
  server.fetch = (jar) => {
    const inner = fetchOf(jar);
    return async (url, init) => {
      const path = new URL(url, "http://vanr.test").pathname;
      if (path.endsWith(`/decisions/${item.id}`)) return Response.json(state.item);
      if (path.endsWith(`/decisions/${item.id}/resolve`)) {
        state.resolved.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        state.item = { ...state.item, status: "resolved" };
        return Response.json(state.item);
      }
      return inner(url, init);
    };
  };
  return state;
}

async function openRun(
  prepare: (fake: ReturnType<typeof withProcesses>) => void,
  runId = "run_1",
  signedInAs = "usr_ana",
) {
  const server = newServer();
  const fake = withProcesses(server);
  const decision = withDecision(server, question());
  prepare(fake);
  const app = await renderApp({ path: `${RUN}/${runId}`, signedInAs, server });
  await screen.findByRole("heading", { level: 1, name: "Pay supplier invoices" });
  return { app, fake, decision };
}

const waitingRun = (fake: ReturnType<typeof withProcesses>) => {
  fake.runs = [
    run("run_1", {
      status: "waiting",
      wait: { kind: "decision", stepId: "approve", decisionItemId: "dec_9", until: null },
    }),
  ];
  fake.steps = [
    runStep("st_1", "check", {
      status: "succeeded",
      startedAt: "2026-11-10T09:00:00.000Z",
      finishedAt: "2026-11-10T09:00:42.000Z",
      output: { matched: true },
    }),
    runStep("st_2", "approve", {
      kind: "wait_decision",
      status: "waiting",
      decisionItemId: "dec_9",
      startedAt: "2026-11-10T09:00:42.000Z",
    }),
    runStep("st_3", "pay", { kind: "mutate_workspace" }),
  ];
};

describe("a process run", () => {
  test("opens with who started it and where it stands, then each step in order", async () => {
    await openRun(waitingRun);
    const identity = screen.getByRole("link", { name: /Pay supplier invoices/ });
    expect(identity.getAttribute("href")).toBe(`/workspace/${WORKSPACE}/processes/prc_invoices`);
    expect(await within(identity).findByText(/^Started by Ana Beatriz Souza, Nov 10, 2026 at/)).toBeDefined();
    expect(within(identity).getByText("Waits for you")).toBeDefined();
    expect(screen.getByText("US$ 0.0123")).toBeDefined();

    // The steps before the question and the steps after it: two lists around the question's group.
    const [before, after] = await screen.findAllByRole("list", { name: "Steps" });
    if (before === undefined || after === undefined)
      throw new Error("the steps are not split around the question");
    const check = within(await within(before).findByRole("button", { name: /Check the invoice/ }));
    expect(check.getByText("Did the task")).toBeDefined();
    expect(check.getByText("42 seconds")).toBeDefined();
    expect(within(after).getByText("Mark it paid")).toBeDefined();
    expect(within(after).getByText("Not started yet")).toBeDefined();
  });

  test("the question a waiting step asks is answered in place", async () => {
    const { app, decision } = await openRun(waitingRun);
    const ask = within(await screen.findByRole("heading", { level: 3, name: "Pay US$ 4,280 to Acme Print" }))
      .getByText("Pay US$ 4,280 to Acme Print")
      .closest(".vr-group");
    if (!(ask instanceof HTMLElement)) throw new Error("the question has no group");
    const group = within(ask);
    expect(group.getByText("Asked at Finance signs off")).toBeDefined();
    expect(group.getByRole("link", { name: /Why it stopped/ }).getAttribute("href")).toBe(
      `/workspace/${WORKSPACE}/decisions/dec_9`,
    );
    await app.user.click(group.getByRole("button", { name: "Approve" }));
    expect(await screen.findByText("Answer sent: the run goes on")).toBeDefined();
    expect(decision.resolved).toEqual([{ choice: "approve" }]);
    await waitFor(() => expect(group.queryByRole("button", { name: "Approve" }) === null).toBe(true));
    expect(group.getByText("Answered")).toBeDefined();
  });

  test("a run that has not ended is canceled from the more menu, after asking", async () => {
    const { app, fake } = await openRun(waitingRun);
    expect(screen.queryByRole("button", { name: "Run again" }) === null).toBe(true);
    await app.user.click(screen.getByRole("button", { name: "More" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Cancel run" }));
    const confirm = within(await screen.findByRole("alertdialog", { name: "Cancel this run?" }));
    await app.user.click(confirm.getByRole("button", { name: "Cancel run" }));
    expect(await screen.findByText("Run canceled")).toBeDefined();
    expect(fake.callsOf("cancelProcessRun")).toHaveLength(1);
    await waitFor(() => expect(screen.getByText("Canceled")).toBeDefined());
    expect(await screen.findAllByText("Canceled with the run")).toHaveLength(2);
    expect(await screen.findByRole("button", { name: "Run again" })).toBeDefined();
  });

  test("a paused run goes on; an ended one runs again with the same input", async () => {
    const { app, fake } = await openRun((fake) => {
      fake.runs = [run("run_1", { status: "paused" })];
    });
    await app.user.click(screen.getByRole("button", { name: "Resume run" }));
    expect(await screen.findByText(/Asked the run to go on/)).toBeDefined();
    expect(fake.callsOf("resumeProcessRun")).toHaveLength(1);
    await waitFor(() => expect(screen.getByText("Running")).toBeDefined());
    app.unmount();

    const next = await openRun((fake) => {
      fake.runs = [
        run("run_9", {
          status: "succeeded",
          input: { invoice: "INV-9" },
          finishedAt: "2026-11-10T09:00:40.000Z",
        }),
      ];
    }, "run_9");
    expect(screen.getByText("Done in 40 seconds")).toBeDefined();
    await next.app.user.click(screen.getByRole("button", { name: "Run again" }));
    expect(await screen.findByText("Started a new run with the same input")).toBeDefined();
    expect(next.fake.callsOf("startProcessRun")[0]?.body).toEqual({
      input: { invoice: "INV-9" },
      mode: "live",
    });
    // The new run's page opens.
    expect(await screen.findByText("Queued")).toBeDefined();
  });

  test("a failed step says why in its row and opens its full output in a drawer", async () => {
    const { app } = await openRun((fake) => {
      fake.runs = [
        run("run_1", {
          status: "failed",
          finishedAt: "2026-11-10T09:01:00.000Z",
          error: "The column Paid is read-only",
        }),
      ];
      fake.steps = [
        runStep("st_3", "pay", {
          kind: "mutate_workspace",
          status: "failed",
          error: "The column Paid is read-only",
          output: { column: "Paid" },
        }),
      ];
    });
    expect(screen.getByText("Failed")).toBeDefined();
    const row = await screen.findByRole("button", { name: /Mark it paid/ });
    expect(within(row).getByText("The column Paid is read-only")).toBeDefined();
    // The step carries the run's error: it is not said twice.
    expect(screen.queryByText("Why it failed") === null).toBe(true);
    await app.user.click(row);
    const drawer = within(await screen.findByRole("dialog", { name: "What Mark it paid did" }));
    expect(drawer.getByText("The column Paid is read-only")).toBeDefined();
    expect(drawer.getByRole("figure").textContent).toContain('"column": "Paid"');
  });

  test("the raw input, output and log open from the more menu", async () => {
    const { app } = await openRun((fake) => {
      fake.runs = [run("run_1", { status: "succeeded", output: { paid: true } })];
    });
    await app.user.click(screen.getByRole("button", { name: "More" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Input" }));
    const input = within(await screen.findByRole("dialog", { name: "Input" }));
    expect(input.getByRole("figure", { name: "Input" }).textContent).toContain('"invoice": "INV-7"');
    await app.user.click(input.getByRole("button", { name: "Close" }));
    await app.user.click(screen.getByRole("button", { name: "More" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Output" }));
    const output = within(await screen.findByRole("dialog", { name: "Output" }));
    expect(output.getByRole("figure", { name: "Output" }).textContent).toContain('"paid": true');
  });

  test("a page the run wrote to the wiki links to the page by its address, not by its id", async () => {
    await openRun((fake) => {
      const spec = invoiceSpec();
      const pay = spec.steps.find((step) => step.id === "pay");
      if (pay?.kind === "mutate_workspace")
        pay.config = { target: "wiki_page", operation: "create", input: {} };
      const published = fake.versions.at(-1);
      if (published !== undefined) published.spec = spec;
      fake.runs = [run("run_1", { status: "succeeded", finishedAt: "2026-11-10T09:00:40.000Z" })];
      fake.steps = [
        runStep("st_3", "pay", {
          kind: "mutate_workspace",
          status: "succeeded",
          output: { pageId: "pg_press-checklist", version: 1 },
        }),
      ];
    });
    const produced = within(await screen.findByRole("list", { name: "What it produced" }));
    const made = await produced.findByRole("link", { name: /Mark it paid/ });
    expect(made.getAttribute("href")).toBe(`/workspace/${WORKSPACE}/wiki/press-checklist`);
  });

  test("what the run produced links to where it lives; a dry run says what it would write", async () => {
    const { app } = await openRun((fake) => {
      fake.runs = [run("run_1", { status: "succeeded", finishedAt: "2026-11-10T09:00:40.000Z" })];
      fake.steps = [
        runStep("st_3", "pay", {
          kind: "mutate_workspace",
          status: "succeeded",
          output: { id: "row_7", baseId: "base_invoices", tableId: "tbl_1" },
        }),
      ];
    });
    const produced = within(await screen.findByRole("list", { name: "What it produced" }));
    const made = produced.getByRole("link", { name: /Mark it paid/ });
    expect(made.getAttribute("href")).toBe(`/workspace/${WORKSPACE}/bases/base_invoices/rows/row_7`);
    expect(within(made).getByText("A row of a base")).toBeDefined();
    expect(within(made).getByText("Updated")).toBeDefined();
    app.unmount();

    await openRun((fake) => {
      fake.runs = [
        run("run_2", {
          mode: "dry_run",
          status: "succeeded",
          wouldDo: [{ tool: "base_row.update", title: "Mark it paid", effect: "K1", decision: "allow" }],
        }),
      ];
    }, "run_2");
    expect(screen.getByText(/^Dry run\. Started by/)).toBeDefined();
    const would = within(screen.getByRole("list", { name: "What it would write" }));
    expect(would.getByText("Mark it paid")).toBeDefined();
    expect(would.getByText("base_row.update · K1")).toBeDefined();
    expect(would.getByText("Allowed")).toBeDefined();
    expect(screen.queryByRole("list", { name: "What it produced" }) === null).toBe(true);
  });

  test("a run started from the editor opens its page, and the history lists it", async () => {
    const server = newServer();
    const fake = withProcesses(server);
    const app = await renderApp({
      path: `/workspace/${WORKSPACE}/processes/prc_invoices`,
      signedInAs: "usr_ana",
      server,
    });
    await screen.findByRole("heading", { level: 1, name: "Pay supplier invoices" });
    await app.user.click(screen.getByRole("button", { name: "More actions" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Start a run" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Start a run" }));
    expect(dialog.getByText("Runs version 2 now.")).toBeDefined();
    const input = dialog.getByRole("textbox", { name: "Input" });
    await app.user.clear(input);
    await app.user.type(input, '{{"invoice": "INV-8"}');
    await app.user.click(dialog.getByRole("radio", { name: /Dry run/ }));
    await app.user.type(dialog.getByRole("textbox", { name: "Repeat key" }), "inv8");
    await app.user.click(dialog.getByRole("button", { name: "Start" }));
    await screen.findByText("Queued");
    expect(fake.callsOf("startProcessRun")[0]?.body).toEqual({
      input: { invoice: "INV-8" },
      mode: "dry_run",
      dedupeKey: "inv8",
    });

    await app.user.click(screen.getByRole("link", { name: "Pay supplier invoices" }));
    await app.user.click(await screen.findByRole("link", { name: /^Runs/ }));
    const history = within(await screen.findByRole("list", { name: "Runs, newest first" }));
    const row = await history.findByRole("link", { name: /Queued/ });
    expect(row.getAttribute("href")).toBe(`${RUN}/run_inv8`);
    await app.user.selectOptions(screen.getByRole("combobox", { name: "Show" }), "Failed");
    expect(await screen.findByText("No runs yet.")).toBeDefined();
  });

  test("a plain member of the sector follows a run but cannot act on it", async () => {
    const { app } = await openRun(waitingRun, "run_1", "usr_iris");
    await screen.findByRole("heading", { level: 3, name: "Pay US$ 4,280 to Acme Print" });
    expect(screen.queryByRole("button", { name: "Approve" }) === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Resume run" }) === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Run again" }) === null).toBe(true);
    await app.user.click(screen.getByRole("button", { name: "More" }));
    expect(await screen.findByRole("menuitem", { name: "Log" })).toBeDefined();
    expect(screen.queryByRole("menuitem", { name: "Cancel run" }) === null).toBe(true);
  });

  test("a fan_out step renders parallel subagent counts, items, summary, and hides internal metadata", async () => {
    const { app } = await openRun((fake) => {
      const spec = {
        version: 1 as const,
        name: "Pay supplier invoices",
        triggers: [{ kind: "manual" as const }],
        entry: "fan",
        steps: [
          {
            id: "fan",
            kind: "fan_out" as const,
            title: "Audit accounts",
            config: { mode: "map" as const, itemsPath: "input.items", instructions: "Audit each account." },
          },
        ],
        edges: [],
      };
      const published = fake.versions.at(-1);
      if (published !== undefined) published.spec = spec;
      const fanOutOutput = {
        mode: "map",
        total: 3,
        succeeded: 2,
        failed: 1,
        costUsd: 0.0042,
        summary: "Two accounts passed; Gamma timed out.",
        items: [
          { id: "Alpha", status: "succeeded", output: "Alpha clean", turns: 1, costUsd: 0.0014 },
          {
            id: "Beta",
            role: "Compliance",
            status: "succeeded",
            output: "Beta approved",
            turns: 2,
            costUsd: 0.0018,
          },
          { id: "Gamma", status: "failed", error: "Upstream timeout", turns: 1, costUsd: 0.001 },
        ],
        _risk: { readExternal: true, readPrivate: true },
        _progress: { inFlight: false, completed: {}, recordedCostUsd: 0.0042 },
      };
      fake.runs = [
        run("run_1", {
          status: "succeeded",
          finishedAt: "2026-11-10T09:00:20.000Z",
          output: fanOutOutput,
        }),
      ];
      fake.steps = [
        runStep("st_fan", "fan", {
          kind: "fan_out",
          status: "succeeded",
          startedAt: "2026-11-10T09:00:00.000Z",
          finishedAt: "2026-11-10T09:00:20.000Z",
          output: fanOutOutput,
        }),
      ];
    });

    const stepButton = await screen.findByRole("button", { name: /Audit accounts/ });
    expect(within(stepButton).getByText("2/3 succeeded · 1 failed")).toBeDefined();

    const breakdown = within(await screen.findByRole("group", { name: "Subagents: Audit accounts" }));
    expect(breakdown.getByText("Parallel map")).toBeDefined();
    expect(breakdown.getByText("2/3 succeeded · 1 failed")).toBeDefined();
    expect(breakdown.getByText("Two accounts passed; Gamma timed out.")).toBeDefined();

    const items = within(breakdown.getByRole("list", { name: "Subagent results" }));
    expect(items.getByText("Alpha")).toBeDefined();
    expect(items.getByText("Alpha clean")).toBeDefined();
    expect(items.getByText("Beta · Compliance")).toBeDefined();
    expect(items.getByText("Beta approved")).toBeDefined();
    expect(items.getByText("Gamma")).toBeDefined();
    expect(items.getByText("Upstream timeout")).toBeDefined();

    // Opening the step drawer and raw output drawer must never leak internal `_risk` or `_progress`.
    await app.user.click(stepButton);
    const stepDrawer = within(await screen.findByRole("dialog", { name: "What Audit accounts did" }));
    expect(stepDrawer.getByText("Alpha clean")).toBeDefined();
    const stepJson = stepDrawer.getByRole("figure").textContent ?? "";
    expect(stepJson).toContain('"Alpha"');
    expect(stepJson).not.toContain("_risk");
    expect(stepJson).not.toContain("_progress");
    await app.user.click(stepDrawer.getByRole("button", { name: "Close" }));

    await app.user.click(screen.getByRole("button", { name: "More" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Output" }));
    const outDrawer = within(await screen.findByRole("dialog", { name: "Output" }));
    const outJson = outDrawer.getByRole("figure", { name: "Output" }).textContent ?? "";
    expect(outJson).not.toContain("_risk");
    expect(outJson).not.toContain("_progress");
  });
});
