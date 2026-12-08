// A routine linked to the rest of the workspace: one that starts a sector's process with an input mapped from
// what fired it, and one that waits for a domain event (a Base's row, a process run). The fake server doesn't
// know processes or sectors, so those reads are answered here.
import { describe, expect, test } from "bun:test";

process.env.TZ = "UTC";

import { screen, waitFor, within } from "@testing-library/react";
import type { Process, Routine, RoutineTarget, Sector, SectorMember } from "@vanr/contract";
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

/** Answers the processes, sectors and sectors' members reads the fake server doesn't know. */
function withProcesses(server: FakeServer, members: SectorMember[] = []) {
  const original = server.fetch.bind(server);
  server.fetch = (jar) => {
    const inner = original(jar);
    return async (url, init) => {
      const path = new URL(url, "https://vanr.test").pathname;
      if ((init.method ?? "GET") === "GET" && path.endsWith("/processes"))
        return Response.json({ processes: PROCESSES });
      if ((init.method ?? "GET") === "GET" && path.endsWith("/sectors"))
        return Response.json({ sectors: SECTORS });
      const sectorMembers = /\/sectors\/([^/]+)\/members$/.exec(path);
      if ((init.method ?? "GET") === "GET" && sectorMembers !== null)
        return Response.json({ members: members.filter((each) => each.sectorId === sectorMembers[1]) });
      return inner(url, init);
    };
  };
  return server;
}

const processTarget = (processId: string): RoutineTarget => ({
  kind: "process",
  processId,
  inputMapping: {},
});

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
    const path = dialog.getByRole("textbox", { name: "Read from" });
    // The example is the path a Base's row event really carries its row in.
    expect(path.getAttribute("placeholder")).toBe("event.subjectId");
    expect(dialog.getByText(/like event\.subjectId/)).toBeDefined();
    await app.user.type(path, "event.subjectId");
    await app.user.click(dialog.getByRole("button", { name: "Publish" }));

    expect(await screen.findByText("Morning digest published as version 2")).toBeDefined();
    const sent = app.server.calls.find((call) => call.method === "updateRoutine");
    expect(sent?.params.target).toEqual({
      kind: "process",
      processId: "prc_onboard",
      inputMapping: { rowId: "event.subjectId" },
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
    // A paused process skips the routine's fires: they aren't kept for later.
    expect(
      dialog.getByText(/each fire of the routine is skipped while it is, not kept for later/),
    ).toBeDefined();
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
      inputMapping: { rowId: "event.subjectId" },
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
    expect(linked.getByText("event.subjectId")).toBeDefined();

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

describe("who a routine's process is offered to", () => {
  test("a member is offered only the processes of a sector they lead", async () => {
    const server = withProcesses(newServer(), [
      { sectorId: "sec_ops", userId: "usr_iris", role: "member", createdAt: "2026-11-01T10:00:00.000Z" },
      { sectorId: "sec_sales", userId: "usr_iris", role: "lead", createdAt: "2026-11-01T10:00:00.000Z" },
    ]);
    digestOf(server).createdBy = "usr_iris";
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_iris", server });
    const dialog = await openEditor(app, "Morning digest");
    await app.user.click(dialog.getByRole("combobox", { name: "Where it answers" }));
    await app.user.click(await screen.findByRole("option", { name: "Process" }));
    await app.user.click(await dialog.findByRole("combobox", { name: "Process" }));
    await waitFor(async () =>
      expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual([
        "Refunds · Sales · Paused",
      ]),
    );
  });

  test("a member who leads no sector is told why there's no process to pick", async () => {
    const server = withProcesses(newServer(), [
      { sectorId: "sec_ops", userId: "usr_iris", role: "member", createdAt: "2026-11-01T10:00:00.000Z" },
    ]);
    digestOf(server).createdBy = "usr_iris";
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_iris", server });
    const dialog = await openEditor(app, "Morning digest");
    await app.user.click(dialog.getByRole("combobox", { name: "Where it answers" }));
    await app.user.click(await screen.findByRole("option", { name: "Process" }));
    expect(await dialog.findByText(/No process of a sector you lead/)).toBeDefined();
  });
});

describe("a kept draft and the routine's sector", () => {
  test("the sector follows the target the server keeps once it rebases the draft, not the draft's own", async () => {
    const server = withProcesses(newServer());
    const digest = digestOf(server);
    const first = server.work.versions.find((each) => each.routineId === "rtn_digest");
    const content = first?.content;
    if (first === undefined || content == null) throw new Error("no first version in the seed");
    // Version 1 started Onboarding (Operations); a draft over it only renamed the routine. Someone then
    // published version 2, which starts Refunds and moved the routine to Sales.
    first.content = { ...content, target: processTarget("prc_onboard") };
    digest.draft = {
      ...digest,
      target: processTarget("prc_onboard"),
      name: "My name",
      updatedAt: "2026-11-14T10:00:00.000Z",
      updatedBy: "usr_ana",
      baseVersion: 1,
      revision: "rdr_1",
    };
    server.work.versions.push({
      ...first,
      n: 2,
      content: { ...content, target: processTarget("prc_refund") },
    });
    digest.version = 2;
    digest.target = processTarget("prc_refund");
    digest.sectorId = "sec_sales";
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana", server });
    const dialog = await openEditor(app, "Morning digest");
    await waitFor(() =>
      expect((dialog.getByRole("button", { name: "Keep my draft" }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    await app.user.click(dialog.getByRole("button", { name: "Keep my draft" }));
    // The target the draft didn't change becomes Refunds again: nothing moves, and a draft may be saved.
    await waitFor(() =>
      expect((dialog.getByRole("button", { name: "Save draft" }) as HTMLButtonElement).disabled).toBe(false),
    );
    expect(dialog.queryByText(/publishing moves the routine to it/) === null).toBe(true);
    await app.user.click(dialog.getByRole("button", { name: "Publish" }));
    expect(await screen.findByText("My name published as version 3")).toBeDefined();
    const sent = app.server.calls.find((call) => call.method === "updateRoutine");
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
    // A run's event carries no labels or text: only who did it can filter it.
    expect(second.getByRole("combobox", { name: "Only when done by" })).toBeDefined();
    expect(second.queryByRole("textbox", { name: "Only when the title or text matches" }) === null).toBe(
      true,
    );
    expect(second.queryByRole("textbox", { name: "Only with one of the labels" }) === null).toBe(true);
    // Nor does a challenged premise have anyone behind it.
    await chooseOption(
      app,
      second.getByRole("combobox", { name: "What changes" }),
      "a premise of the wiki stops holding",
    );
    expect(second.queryByRole("combobox", { name: "Only when done by" }) === null).toBe(true);
    await chooseOption(app, second.getByRole("combobox", { name: "What changes" }), "a process run fails");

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
    // An event typed in may carry any of them.
    await app.user.type(
      third.getByRole("textbox", { name: "Only when the title or text matches" }),
      "refund",
    );

    await app.user.click(dialog.getByRole("button", { name: "Publish" }));
    expect(await screen.findByText("Morning digest published as version 2")).toBeDefined();
    const sent = app.server.calls.find((call) => call.method === "updateRoutine");
    expect((sent?.params.triggers as unknown[] | undefined)?.slice(1)).toEqual([
      { kind: "event", event: "process.run_failed" },
      { kind: "event", event: "invoice.paid", filter: { match: "refund" } },
    ]);
    expect(
      await card("Morning digest").findByText(
        "Every day at 09:00; When a process run fails; When invoice.paid happens, filtered",
      ),
    ).toBeDefined();
  });

  test("a listed event typed in by its name gets the same filters as picked from the list", async () => {
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana" });
    const dialog = await openEditor(app, "Morning digest");
    await app.user.click(dialog.getByRole("button", { name: "Add a trigger" }));
    const second = within(dialog.getAllByRole("listitem")[1] as HTMLElement);
    await app.user.click(second.getByRole("combobox", { name: "Runs" }));
    await app.user.click(
      await screen.findByRole("option", { name: "When something changes in the workspace" }),
    );
    await chooseOption(
      app,
      second.getByRole("combobox", { name: "What changes" }),
      "Another event, by its name",
    );
    // A text filter written while the name is still unknown…
    await app.user.type(
      second.getByRole("textbox", { name: "Only when the title or text matches" }),
      "refund",
    );
    await app.user.type(second.getByRole("textbox", { name: "Event name" }), " process.run_failed ");
    // …goes once the name is a run's event, whose payload carries no text: it would never let the routine run.
    expect(second.queryByRole("textbox", { name: "Only when the title or text matches" }) === null).toBe(
      true,
    );
    expect(second.queryByRole("textbox", { name: "Only with one of the labels" }) === null).toBe(true);
    expect(second.getByRole("combobox", { name: "Only when done by" })).toBeDefined();

    await app.user.click(dialog.getByRole("button", { name: "Publish" }));
    expect(await screen.findByText("Morning digest published as version 2")).toBeDefined();
    const sent = app.server.calls.find((call) => call.method === "updateRoutine");
    expect((sent?.params.triggers as unknown[] | undefined)?.slice(1)).toEqual([
      { kind: "event", event: "process.run_failed" },
    ]);
  });

  test("typing a custom event name that extends process.run_failed keeps its entered match filter", async () => {
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana" });
    const dialog = await openEditor(app, "Morning digest");
    await app.user.click(dialog.getByRole("button", { name: "Add a trigger" }));
    const second = within(dialog.getAllByRole("listitem")[1] as HTMLElement);
    await app.user.click(second.getByRole("combobox", { name: "Runs" }));
    await app.user.click(
      await screen.findByRole("option", { name: "When something changes in the workspace" }),
    );
    await chooseOption(
      app,
      second.getByRole("combobox", { name: "What changes" }),
      "Another event, by its name",
    );
    await app.user.type(
      second.getByRole("textbox", { name: "Only when the title or text matches" }),
      "refund",
    );
    await app.user.type(
      second.getByRole("textbox", { name: "Event name" }),
      "process.run_failed.retry_requested",
    );
    const matchInput = second.getByRole("textbox", {
      name: "Only when the title or text matches",
    }) as HTMLInputElement;
    expect(matchInput.value).toBe("refund");

    await app.user.click(dialog.getByRole("button", { name: "Publish" }));
    expect(await screen.findByText("Morning digest published as version 2")).toBeDefined();
    const sent = app.server.calls.find((call) => call.method === "updateRoutine");
    expect((sent?.params.triggers as unknown[] | undefined)?.slice(1)).toEqual([
      { kind: "event", event: "process.run_failed.retry_requested", filter: { match: "refund" } },
    ]);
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
      { label: "Input", value: "rowId ← event.subjectId" },
    ],
  };

  test("draws the domain event's type on its trigger and the process it starts straight from it", () => {
    const routine = {
      ...digestOf(newServer()),
      triggers: [{ kind: "event" as const, event: "process.run_failed", filter: { match: "refund" } }],
      target: {
        kind: "process" as const,
        processId: "prc_onboard",
        inputMapping: { rowId: "event.subjectId" },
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
    // The server launches the process from the fire: no agent or instruction between them.
    expect(nodes.some((node) => node.id.startsWith("agent:"))).toBe(false);
    expect(edges.map((edge) => edge.id)).toEqual([`edge:trigger:0->target:${routine.id}`]);
  });

  test("an issue event has no type line, and a channel target no process details", () => {
    const routine = {
      ...digestOf(newServer()),
      triggers: [{ kind: "event" as const, event: "issue.created" }],
      target: { kind: "dm" as const },
    };
    const { nodes, edges } = buildRoutineGraph(routine, { ...labels, targetLabel: "In a DM" });
    expect(edges.map((edge) => edge.id)).toEqual([
      "edge:trigger:0->agent:agt_scout",
      `edge:agent:agt_scout->target:${routine.id}`,
    ]);
    expect(nodes.find((node) => node.id === "trigger:0")?.data.details).toBeUndefined();
    expect(nodes.find((node) => node.id.startsWith("target:"))?.data.details).toBeUndefined();
  });
});
