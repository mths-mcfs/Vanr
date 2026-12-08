// A routine linked to the rest of the workspace: one that starts a sector's process with an input mapped from
// what fired it, and one that waits for a domain event (a Base's row, a process run). The fake server doesn't
// know processes or sectors, so those reads are answered here.
import { describe, expect, test } from "bun:test";

process.env.TZ = "UTC";

import { screen, waitFor, within } from "@testing-library/react";
import type { Process, Routine, Sector } from "@vanr/contract";
import type { FakeServer } from "../../../../dev/fake-server.ts";
import { chooseOption, newServer, renderApp } from "../../../../test/app.tsx";
import { buildRoutineGraph, type RoutineGraphLabels } from "./RoutineGraph.tsx";

const ROUTINES = "/workspace/workspace_birchwood/routines";
const card = (name: string) => within(screen.getByRole("article", { name }));

const sector = (id: string, name: string): Sector => ({
  id,
  name,
  slug: id,
  description: "",
  status: "active",
  archivedAt: null,
  budgetPerMonthUsd: null,
  createdAt: "2026-11-01T10:00:00.000Z",
  updatedAt: "2026-11-01T10:00:00.000Z",
  pausedAt: null,
  pausedReason: null,
  policy: {} as Sector["policy"],
});
const process_ = (id: string, name: string, sectorId: string, status: Process["status"]): Process => ({
  id,
  name,
  sectorId,
  status,
  description: "",
  createdAt: "2026-11-01T10:00:00.000Z",
  createdBy: "usr_ana",
  draftSpec: null,
  pausedReason: null,
  updatedAt: "2026-11-01T10:00:00.000Z",
  version: status === "draft" ? null : 1,
});
const SECTORS = [sector("sec_ops", "Operations"), sector("sec_sales", "Sales")];
const PROCESSES = [
  process_("prc_onboard", "Onboarding", "sec_ops", "active"),
  process_("prc_refund", "Refunds", "sec_sales", "paused"),
  process_("prc_old", "Old intake", "sec_ops", "archived"),
];

/** Answers the processes and sectors reads the fake server doesn't know. */
function withProcesses(server: FakeServer) {
  const original = server.fetch.bind(server);
  server.fetch = (jar) => {
    const inner = original(jar);
    return async (url, init) => {
      const path = new URL(url, "https://vanr.test").pathname;
      if ((init.method ?? "GET") === "GET" && path.endsWith("/processes"))
        return Response.json({ processes: PROCESSES });
      if ((init.method ?? "GET") === "GET" && path.endsWith("/sectors"))
        return Response.json({ sectors: SECTORS });
      return inner(url, init);
    };
  };
  return server;
}

async function openEditor(app: Awaited<ReturnType<typeof renderApp>>, name: string) {
  await screen.findByRole("article", { name });
  await app.user.click(card(name).getByRole("button", { name: "Edit" }));
  return within(await screen.findByRole("dialog", { name: `Edit ${name}` }));
}

function digestOf(server: FakeServer): Routine {
  const digest = server.work.routines.find((routine) => routine.id === "rtn_digest");
  if (digest === undefined) throw new Error("no digest in the seed");
  return digest;
}

describe("a routine that starts a process", () => {
  test("picks a process with its sector and status, maps the run's input and moves to the process's sector", async () => {
    const server = withProcesses(newServer());
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana", server });
    const dialog = await openEditor(app, "Morning digest");
    await app.user.click(dialog.getByRole("combobox", { name: "Where it answers" }));
    await app.user.click(await screen.findByRole("option", { name: "Process" }));
    // An archived process isn't offered; the others say whose they are and whether they run.
    await chooseOption(
      app,
      await dialog.findByRole("combobox", { name: "Process" }),
      "Onboarding · Operations · Running",
    );
    expect(screen.queryByRole("option", { name: /Old intake/ }) === null).toBe(true);
    expect(dialog.getByText(/publishing moves the routine to it/)).toBeDefined();
    // Asking first has nothing to hold in a process: it is off.
    await app.user.click(dialog.getByText("Limits"));
    expect(
      dialog.getByRole("checkbox", { name: "Ask me before it writes anything" }).hasAttribute("disabled"),
    ).toBe(true);

    await app.user.click(dialog.getByRole("button", { name: "Add an input field" }));
    const field = dialog.getByRole("textbox", { name: "Input field" });
    await app.user.type(field, "9row");
    expect(dialog.getByText("Start with a letter or _, then letters, digits or _.")).toBeDefined();
    expect(dialog.getByRole("button", { name: "Publish" }).hasAttribute("disabled")).toBe(true);
    await app.user.clear(field);
    await app.user.type(field, "rowId");
    await app.user.type(dialog.getByRole("textbox", { name: "Read from" }), "event.payload.rowId");
    await app.user.click(dialog.getByRole("button", { name: "Publish" }));

    expect(await screen.findByText("Morning digest published as version 2")).toBeDefined();
    const sent = app.server.calls.find((call) => call.method === "updateRoutine");
    expect(sent?.params.target).toEqual({
      kind: "process",
      processId: "prc_onboard",
      inputMapping: { rowId: "event.payload.rowId" },
    });
    expect(sent?.params.sectorId).toBe("sec_ops");
    expect(sent?.params.policy).toMatchObject({ review: false });
    expect(await card("Morning digest").findByText("Starts the process Onboarding")).toBeDefined();
  });

  test("a draft keeps the routine's sector: only publishing moves it", async () => {
    const server = withProcesses(newServer());
    digestOf(server).sectorId = "sec_sales";
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana", server });
    const dialog = await openEditor(app, "Morning digest");
    await app.user.click(dialog.getByRole("combobox", { name: "Where it answers" }));
    await app.user.click(await screen.findByRole("option", { name: "Process" }));
    const process = await dialog.findByRole("combobox", { name: "Process" });
    // Another sector's process: the server checks a draft against the routine's sector, so only publishing can.
    await chooseOption(app, process, "Onboarding · Operations · Running");
    expect(dialog.getByText(/a draft can't/)).toBeDefined();
    expect(dialog.getByRole("button", { name: "Save draft" }).hasAttribute("disabled")).toBe(true);
    // The routine's own sector's process saves as a draft, with no sector in it.
    await chooseOption(app, process, "Refunds · Sales · Paused");
    expect(dialog.getByText(/isn't running now/)).toBeDefined();
    expect(dialog.queryByText(/a draft can't/) === null).toBe(true);
    await app.user.click(dialog.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByText("Draft of Morning digest saved")).toBeDefined();
    const saved = app.server.calls.find((call) => call.method === "saveRoutineDraft");
    expect(saved?.params.target).toEqual({ kind: "process", processId: "prc_refund", inputMapping: {} });
    expect("sectorId" in (saved?.params ?? {})).toBe(false);
  });

  test("an existing process target opens with its mapping, and the details name what it is linked to", async () => {
    const server = withProcesses(newServer());
    const digest = digestOf(server);
    digest.sectorId = "sec_ops";
    digest.target = {
      kind: "process",
      processId: "prc_onboard",
      inputMapping: { rowId: "event.payload.rowId" },
    };
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana", server });
    await screen.findByRole("article", { name: "Morning digest" });
    expect(await card("Morning digest").findByText("Starts the process Onboarding")).toBeDefined();
    await app.user.click(card("Morning digest").getByRole("button", { name: "Details of Morning digest" }));
    const linked = within(await screen.findByRole("region", { name: "What it's linked to" }));
    expect(await linked.findByText("Onboarding")).toBeDefined();
    expect(linked.getByText("Operations")).toBeDefined();
    expect(linked.getByText("Running")).toBeDefined();
    expect(linked.getByText("rowId")).toBeDefined();
    expect(linked.getByText("event.payload.rowId")).toBeDefined();

    const dialog = await openEditor(app, "Morning digest");
    expect((dialog.getByRole("textbox", { name: "Input field" }) as HTMLInputElement).value).toBe("rowId");
    // Same sector as the routine: nothing says it moves, and publishing doesn't send one.
    expect(dialog.queryByText(/publishing moves the routine to it/) === null).toBe(true);
    await app.user.type(dialog.getByRole("textbox", { name: "Name" }), "!");
    await app.user.click(dialog.getByRole("button", { name: "Publish" }));
    expect(await screen.findByText("Morning digest! published as version 2")).toBeDefined();
    const sent = app.server.calls.find((call) => call.method === "updateRoutine");
    expect(sent?.params.target).toEqual(digest.target);
    expect("sectorId" in (sent?.params ?? {})).toBe(false);
  });
});

describe("a routine that waits for a domain event", () => {
  test("picks an event from the list or types one in, with a filter", async () => {
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana" });
    const dialog = await openEditor(app, "Morning digest");
    await app.user.click(dialog.getByRole("button", { name: "Add a trigger" }));
    const second = within(dialog.getAllByRole("listitem")[1] as HTMLElement);
    await app.user.click(second.getByRole("combobox", { name: "Runs" }));
    await app.user.click(
      await screen.findByRole("option", { name: "When something changes in the workspace" }),
    );
    await chooseOption(app, second.getByRole("combobox", { name: "What changes" }), "a process run fails");
    await app.user.type(
      second.getByRole("textbox", { name: "Only when the title or text matches" }),
      "refund",
    );

    await app.user.click(dialog.getByRole("button", { name: "Add a trigger" }));
    const third = within(dialog.getAllByRole("listitem")[2] as HTMLElement);
    await app.user.click(third.getByRole("combobox", { name: "Runs" }));
    await app.user.click(
      await screen.findByRole("option", { name: "When something changes in the workspace" }),
    );
    await chooseOption(
      app,
      third.getByRole("combobox", { name: "What changes" }),
      "Another event, by its name",
    );
    const type = third.getByRole("textbox", { name: "Event name" });
    await app.user.type(type, "Invoice Paid");
    expect(third.getByText(/Write it as area.what_happened/)).toBeDefined();
    expect(dialog.getByRole("button", { name: "Publish" }).hasAttribute("disabled")).toBe(true);
    await app.user.clear(type);
    await app.user.type(type, "invoice.paid");

    await app.user.click(dialog.getByRole("button", { name: "Publish" }));
    expect(await screen.findByText("Morning digest published as version 2")).toBeDefined();
    const sent = app.server.calls.find((call) => call.method === "updateRoutine");
    expect((sent?.params.triggers as unknown[] | undefined)?.slice(1)).toEqual([
      { kind: "event", event: "process.run_failed", filter: { match: "refund" } },
      { kind: "event", event: "invoice.paid" },
    ]);
    expect(
      await card("Morning digest").findByText(
        "Every day at 09:00; When a process run fails, filtered; When invoice.paid happens",
      ),
    ).toBeDefined();
  });

  test("a saved domain event opens as one, and the details list it with its filter", async () => {
    const server = newServer();
    const digest = digestOf(server);
    const trigger = { kind: "event" as const, event: "base.row_created", filter: { labels: ["vip"] } };
    digest.triggers = [trigger];
    digest.trigger = trigger;
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana", server });
    await screen.findByRole("article", { name: "Morning digest" });
    expect(await card("Morning digest").findByText("When a row is added to a Base, filtered")).toBeDefined();
    await app.user.click(card("Morning digest").getByRole("button", { name: "Details of Morning digest" }));
    const linked = within(await screen.findByRole("region", { name: "What it's linked to" }));
    expect(linked.getByText("Workspace events it waits for")).toBeDefined();
    expect(linked.getByText("base.row_created")).toBeDefined();
    expect(linked.getByText("vip")).toBeDefined();

    const dialog = await openEditor(app, "Morning digest");
    expect(dialog.getByRole("combobox", { name: "Runs" }).textContent).toBe(
      "When something changes in the workspace",
    );
    expect(dialog.getByRole("combobox", { name: "What changes" }).textContent).toBe(
      "a row is added to a Base",
    );
    await app.user.type(dialog.getByRole("textbox", { name: "Name" }), "!");
    await app.user.click(dialog.getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(app.server.calls.some((call) => call.method === "updateRoutine")).toBe(true));
    expect(app.server.calls.find((call) => call.method === "updateRoutine")?.params.triggers).toEqual([
      trigger,
    ]);
  });
});

describe("the routine's graph", () => {
  const labels: RoutineGraphLabels = {
    trigger: "Trigger",
    agent: "Agent",
    target: "Target",
    triggersEdge: "triggers",
    deliversEdge: "delivers",
    agentName: "Scout",
    statusLabel: "Active",
    versionLabel: "v1",
    instructionLabel: "Instruction",
    policyLabel: "Policy",
    reviewOnLabel: "Review on",
    triggerLabel: (trigger) => (trigger.kind === "event" ? `When ${trigger.event}` : trigger.kind),
    targetLabel: "Starts the process Onboarding",
    eventTypeLabel: "event",
    processDetails: [
      { label: "Sector", value: "Operations" },
      { label: "Input", value: "rowId ← event.payload.rowId" },
    ],
  };

  test("draws the domain event's type on its trigger and the process with its sector and input", () => {
    const routine = {
      ...digestOf(newServer()),
      triggers: [{ kind: "event" as const, event: "process.run_failed", filter: { match: "refund" } }],
      target: {
        kind: "process" as const,
        processId: "prc_onboard",
        inputMapping: { rowId: "event.payload.rowId" },
      },
    };
    const { nodes, edges } = buildRoutineGraph(routine, labels);
    const trigger = nodes.find((node) => node.id === "trigger:0");
    expect(trigger?.data.title).toBe("When process.run_failed");
    expect(trigger?.data.details).toEqual([
      { label: "event", value: "process.run_failed" },
      { label: "match", value: "refund" },
    ]);
    const target = nodes.find((node) => node.id.startsWith("target:"));
    expect(target?.data.title).toBe("Starts the process Onboarding");
    expect(target?.data.details).toEqual(labels.processDetails);
    expect(edges.map((edge) => edge.id)).toEqual([
      "edge:trigger:0->agent:agt_scout",
      `edge:agent:agt_scout->target:${routine.id}`,
    ]);
  });

  test("an issue event has no type line, and a channel target no process details", () => {
    const routine = {
      ...digestOf(newServer()),
      triggers: [{ kind: "event" as const, event: "issue.created" }],
      target: { kind: "dm" as const },
    };
    const { nodes } = buildRoutineGraph(routine, { ...labels, targetLabel: "In a DM" });
    expect(nodes.find((node) => node.id === "trigger:0")?.data.details).toBeUndefined();
    expect(nodes.find((node) => node.id.startsWith("target:"))?.data.details).toBeUndefined();
  });
});
