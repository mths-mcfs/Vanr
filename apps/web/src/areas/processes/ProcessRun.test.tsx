import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import { newServer, renderApp } from "../../../test/app.tsx";
import { run, runStep, WORKSPACE, withProcesses } from "./testing.test.ts";

const RUN = `/workspace/${WORKSPACE}/processes/prc_invoices/runs`;

async function openRun(
  prepare: (fake: ReturnType<typeof withProcesses>) => void,
  runId = "run_1",
  signedInAs = "usr_ana",
) {
  const server = newServer();
  const fake = withProcesses(server);
  prepare(fake);
  const app = await renderApp({ path: `${RUN}/${runId}`, signedInAs, server });
  await screen.findByRole("heading", { level: 1, name: `Run ${runId}` });
  return { app, fake };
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
  test("its header, its input and each step in order, with the decision a waiting step waits on", async () => {
    await openRun(waitingRun);
    expect(screen.getByText("Waiting", { selector: ".vr-status span" })).toBeDefined();
    expect(screen.getByText(/Live · Version 2 · Started by hand/)).toBeDefined();
    expect(screen.getByRole("link", { name: "Pay supplier invoices" })).toBeDefined();
    const facts = within(screen.getByRole("region", { name: "About this run" }));
    expect(facts.getByRole("link", { name: "Open the decision it waits on" }).getAttribute("href")).toBe(
      `/workspace/${WORKSPACE}/decisions/dec_9`,
    );
    expect(facts.getByRole("figure", { name: "Input" }).textContent).toContain('"invoice": "INV-7"');

    const timeline = within(await screen.findByRole("list", { name: "Steps" }));
    const items = timeline.getAllByRole("article");
    expect(items.map((item) => item.getAttribute("aria-label"))).toEqual(["check", "approve", "pay"]);
    const check = within(timeline.getByRole("article", { name: "check" }));
    expect(check.getByText("Done")).toBeDefined();
    expect(check.getByText(/42 seconds/)).toBeDefined();
    const approve = within(timeline.getByRole("article", { name: "approve" }));
    expect(approve.getByText("Ask a person")).toBeDefined();
    expect(approve.getByRole("link", { name: "Answer the decision it waits on" }).getAttribute("href")).toBe(
      `/workspace/${WORKSPACE}/decisions/dec_9`,
    );
    expect(within(timeline.getByRole("article", { name: "pay" })).getByText("Pending")).toBeDefined();
  });

  test("a run that has not ended is canceled after asking", async () => {
    const { app, fake } = await openRun(waitingRun);
    expect(screen.queryByRole("button", { name: "Resume run" })).toBeNull();
    await app.user.click(screen.getByRole("button", { name: "Cancel run" }));
    const confirm = within(await screen.findByRole("alertdialog", { name: "Cancel this run?" }));
    await app.user.click(confirm.getByRole("button", { name: "Cancel run" }));
    expect(await screen.findByText("Run canceled")).toBeDefined();
    expect(fake.callsOf("cancelProcessRun")).toHaveLength(1);
    await waitFor(() => expect(screen.getByText("Canceled", { selector: ".vr-status span" })).toBeDefined());
    expect(screen.queryByRole("button", { name: "Cancel run" })).toBeNull();
    const timeline = within(screen.getByRole("list", { name: "Steps" }));
    await waitFor(() =>
      expect(within(timeline.getByRole("article", { name: "pay" })).getByText("Canceled")).toBeDefined(),
    );
  });

  test("a paused run goes on; a finished dry run shows what it would have written", async () => {
    const { app, fake } = await openRun((fake) => {
      fake.runs = [run("run_1", { status: "paused" })];
    });
    await app.user.click(screen.getByRole("button", { name: "Resume run" }));
    expect(await screen.findByText(/Asked the run to go on/)).toBeDefined();
    expect(fake.callsOf("resumeProcessRun")).toHaveLength(1);
    await waitFor(() => expect(screen.getByText("Running", { selector: ".vr-status span" })).toBeDefined());
    app.unmount();

    await openRun((fake) => {
      fake.runs = [
        run("run_2", {
          mode: "dry_run",
          status: "succeeded",
          finishedAt: "2026-11-10T09:05:00.000Z",
          output: { paid: true },
          wouldDo: [{ tool: "base_row.update", title: "Mark it paid", effect: "K1", decision: "allow" }],
        }),
      ];
    }, "run_2");
    expect(screen.getByText(/Dry run · Version 2/)).toBeDefined();
    expect(screen.getByRole("row", { name: "Mark it paid base_row.update K1 Allowed" })).toBeDefined();
    expect(screen.getByRole("figure", { name: "Output" }).textContent).toContain('"paid": true');
    expect(screen.queryByRole("button", { name: "Cancel run" })).toBeNull();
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
    await app.user.click(screen.getByRole("button", { name: "Start a run" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Start a run" }));
    expect(dialog.getByText("Runs version 2 now.")).toBeDefined();
    const input = dialog.getByRole("textbox", { name: "Input" });
    await app.user.clear(input);
    await app.user.type(input, '{{"invoice": "INV-8"}');
    await app.user.click(dialog.getByRole("radio", { name: /Dry run/ }));
    await app.user.type(dialog.getByRole("textbox", { name: "Repeat key" }), "inv8");
    await app.user.click(dialog.getByRole("button", { name: "Start" }));
    await screen.findByRole("heading", { level: 1, name: "Run run_inv8" });
    expect(fake.callsOf("startProcessRun")[0]?.body).toEqual({
      input: { invoice: "INV-8" },
      mode: "dry_run",
      dedupeKey: "inv8",
    });

    await app.user.click(screen.getByRole("link", { name: "Pay supplier invoices" }));
    await app.user.click(await screen.findByRole("tab", { name: "Runs" }));
    const history = within(await screen.findByRole("list", { name: "Runs, newest first" }));
    const row = within(await history.findByRole("article", { name: "Run run_inv8" }));
    expect(row.getByText("Queued")).toBeDefined();
    expect(row.getByRole("link", { name: "Run run_inv8" }).getAttribute("href")).toBe(`${RUN}/run_inv8`);
    await app.user.selectOptions(screen.getByRole("combobox", { name: "Show" }), "Failed");
    expect(await screen.findByText("No runs yet.")).toBeDefined();
  });

  test("a plain member of the sector follows a run but is not offered to cancel or resume it", async () => {
    await openRun(
      (fake) => {
        fake.runs = [run("run_1", { status: "paused" })];
      },
      "run_1",
      "usr_iris",
    );
    await screen.findByRole("region", { name: "Steps" });
    expect(screen.queryByRole("button", { name: "Resume run" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel run" })).toBeNull();
  });
});
