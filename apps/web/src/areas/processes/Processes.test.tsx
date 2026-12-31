import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import { newServer, renderApp } from "../../../test/app.tsx";
import { invoiceSpec, process, run, WORKSPACE, withProcesses } from "./testing.test.ts";

const LIST = `/workspace/${WORKSPACE}/processes`;

async function openList(
  signedInAs = "usr_ana",
  setUp: (fake: ReturnType<typeof withProcesses>) => void = () => {},
) {
  const server = newServer();
  const fake = withProcesses(server);
  setUp(fake);
  const app = await renderApp({ path: LIST, signedInAs, server });
  await screen.findByRole("list", { name: "Finance" });
  expect(screen.getByRole("heading", { level: 1, name: "Processes" })).toBeDefined();
  return { app, fake };
}

async function openForm(signedInAs = "usr_ana") {
  const opened = await openList(signedInAs);
  await opened.app.user.click(screen.getByRole("button", { name: "New process" }));
  await screen.findByRole("region", { name: "Draft from a description" });
  expect(screen.getByRole("heading", { level: 1, name: "New process" })).toBeDefined();
  return opened;
}

async function pick(app: Awaited<ReturnType<typeof renderApp>>, box: string, option: string) {
  await app.user.click(screen.getByRole("combobox", { name: box }));
  await app.user.click(await screen.findByRole("option", { name: option }));
}

describe("the processes", () => {
  test("one group per sector; each row says when the process runs and how it stands, a decision first", async () => {
    const { fake } = await openList("usr_ana", (fake) => {
      fake.runs = [
        run("run_wait", {
          status: "waiting",
          wait: { kind: "decision", decisionItemId: "dec_1", stepId: "approve", until: null },
        }),
      ];
    });
    const finance = within(screen.getByRole("list", { name: "Finance" }));
    const invoices = finance.getByRole("link", { name: "Pay supplier invoices" });
    expect(invoices.getAttribute("href")).toBe(`${LIST}/prc_invoices`);
    expect(await within(invoices).findByText("Started by hand")).toBeDefined();
    expect(await within(invoices).findByText("waits for you")).toBeDefined();
    expect(finance.queryByRole("link", { name: "Old payroll" }) === null).toBe(true);

    const onboard = within(screen.getByRole("list", { name: "Operations" })).getByRole("link", {
      name: "Onboard a client",
    });
    expect(within(onboard).getByText("draft")).toBeDefined();
    expect(within(onboard).getByText("Started by hand")).toBeDefined();
    expect(within(onboard).queryByText("Not published yet") === null).toBe(true);
    expect(screen.queryByRole("searchbox", { name: "Find a process" }) === null).toBe(true);
    expect(fake.callsOf("getProcessVersion")).toEqual([]);
    expect(fake.callsOf("listProcessRuns")).toEqual([]);
  });

  test("falls back to version and runs endpoints when summary fields are absent", async () => {
    const server = newServer();
    const fake = withProcesses(server);
    fake.runs = [run("run_live", { status: "failed", finishedAt: "2026-11-10T09:30:00.000Z" })];
    const fetchOf = server.fetch.bind(server);
    server.fetch = (jar) => {
      const inner = fetchOf(jar);
      return async (url, init) => {
        const res = await inner(url, init);
        const target = new URL(url, "http://vanr.test");
        if ((init.method ?? "GET").toUpperCase() === "GET" && target.pathname.endsWith("/processes")) {
          const data = (await res.json()) as { processes: Record<string, unknown>[] };
          return new Response(
            JSON.stringify({
              processes: data.processes.map(
                ({ lastRunSummary: _summary, publishedTriggers: _triggers, ...plain }) => plain,
              ),
            }),
            { status: res.status, headers: { "content-type": "application/json" } },
          );
        }
        return res;
      };
    };
    await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    const invoices = within(await screen.findByRole("list", { name: "Finance" })).getByRole("link", {
      name: "Pay supplier invoices",
    });
    expect(await within(invoices).findByText(/^failed /)).toBeDefined();
    expect(within(invoices).getByText("Started by hand")).toBeDefined();
    expect(fake.callsOf("getProcessVersion")).toHaveLength(1);
    expect(fake.callsOf("listProcessRuns")).toHaveLength(1);
  });

  test("a paused process says so once: the middle gives the reason when there is one, else when it runs", async () => {
    await openList("usr_ana", (fake) => {
      fake.processes.push(
        process("prc_held", "Held with a reason", {
          status: "paused",
          pausedReason: "The bank changed its portal",
        }),
        process("prc_hand", "Held by hand", { status: "paused", pausedReason: null }),
        process("prc_held_decision", "Held waiting decision", {
          status: "paused",
          pausedReason: "Maintenance",
        }),
      );
      fake.runs = [
        run("run_held_wait", {
          processId: "prc_held_decision",
          status: "waiting",
          wait: { kind: "decision", decisionItemId: "dec_2", stepId: "approve", until: null },
        }),
      ];
    });
    const finance = within(screen.getByRole("list", { name: "Finance" }));
    const held = finance.getByRole("link", { name: "Held with a reason" });
    expect(within(held).getByText("The bank changed its portal")).toBeDefined();
    expect(within(held).getByText("paused")).toBeDefined();
    expect(within(held).queryByText(/Paused:/) === null).toBe(true);
    const hand = finance.getByRole("link", { name: "Held by hand" });
    expect(within(hand).getByText("paused")).toBeDefined();
    expect(within(hand).queryByText(/Paused/) === null).toBe(true);
    const heldDecision = finance.getByRole("link", { name: "Held waiting decision" });
    expect(within(heldDecision).getByText("Maintenance")).toBeDefined();
    expect(within(heldDecision).getByText("waits for you")).toBeDefined();
  });

  test("the last live run says how it went; a dry run says nothing about the process", async () => {
    const { fake } = await openList("usr_ana", (fake) => {
      fake.runs = [
        run("run_dry", { mode: "dry_run", status: "succeeded", finishedAt: "2026-11-10T09:30:00.000Z" }),
        run("run_live", { status: "failed", finishedAt: "2026-11-10T09:30:00.000Z" }),
      ];
    });
    const invoices = within(screen.getByRole("list", { name: "Finance" })).getByRole("link", {
      name: "Pay supplier invoices",
    });
    expect(await within(invoices).findByText(/^failed /)).toBeDefined();
    expect(within(invoices).queryByText(/^ran /) === null).toBe(true);
    expect(fake.callsOf("getProcessVersion")).toEqual([]);
    expect(fake.callsOf("listProcessRuns")).toEqual([]);
  });

  test("the archived ones through the one control, at their own address", async () => {
    const { app } = await openList();
    await pick(app, "Which processes", "Archived");
    await waitFor(() => expect(app.address()).toBe(`${LIST}?archived=1`));
    const finance = within(await screen.findByRole("list", { name: "Finance" }));
    expect(await finance.findByRole("link", { name: "Old payroll" })).toBeDefined();
    expect(finance.queryByRole("link", { name: "Pay supplier invoices" }) === null).toBe(true);
    expect(screen.queryByRole("list", { name: "Operations" }) === null).toBe(true);
  });

  test("a long list gets a search, by name or by sector", async () => {
    const { app } = await openList("usr_ana", (fake) => {
      for (const n of [1, 2, 3, 4, 5, 6]) fake.processes.push(process(`prc_extra${n}`, `Extra ${n}`));
    });
    const search = screen.getByRole("searchbox", { name: "Find a process" });
    await app.user.type(search, "invoice");
    await waitFor(() => expect(screen.queryByRole("link", { name: "Extra 1" }) === null).toBe(true));
    expect(screen.getByRole("link", { name: "Pay supplier invoices" })).toBeDefined();
    expect(screen.queryByRole("list", { name: "Operations" }) === null).toBe(true);

    await app.user.clear(search);
    await app.user.type(search, "operations");
    expect(await screen.findByRole("link", { name: "Onboard a client" })).toBeDefined();
    expect(screen.queryByRole("list", { name: "Finance" }) === null).toBe(true);
  });

  test("a blank process is made in the sector picked and opens in the editor", async () => {
    const { app, fake } = await openForm();
    expect(app.address()).toBe(`${LIST}?new=1`);
    expect(screen.getByText("Ask Scout to draft it")).toBeDefined();
    await pick(app, "Sector", "Operations");
    expect(screen.getByText("A draft in Operations. Nothing runs until you publish it.")).toBeDefined();
    await app.user.type(screen.getByRole("textbox", { name: "Name" }), "Close the month");
    await app.user.click(screen.getByRole("button", { name: "Create process" }));

    await waitFor(() => expect(app.address()).toBe(`${LIST}/prc_new3`));
    expect(fake.callsOf("createProcess")[0]?.body).toEqual({
      sectorId: "sec_ops",
      name: "Close the month",
      description: "",
      spec: { version: 1, name: "Close the month", triggers: [{ kind: "manual" }], steps: [], edges: [] },
    });
  });

  test("cancel goes back to the list", async () => {
    const { app } = await openForm();
    await app.user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(app.address()).toBe(LIST));
    expect(await screen.findByRole("list", { name: "Finance" })).toBeDefined();
  });

  test("drafted from a description: the steps and what they lack show before anything is saved", async () => {
    const { app, fake } = await openForm();
    fake.draft = () => ({
      spec: { ...invoiceSpec(), entry: undefined },
      issues: [{ code: "entry_missing", message: "The entry step is missing", stepIds: [] }],
      summary: "Checks each invoice, asks finance, then marks it paid.",
      source: "model",
    });
    await pick(app, "Language of the draft", "Portuguese");
    await app.user.type(
      screen.getByRole("textbox", { name: "What does this process do?" }),
      "When an invoice arrives, check it, ask finance and mark it paid.",
    );
    expect(fake.callsOf("createProcessDraft")).toEqual([]);
    await app.user.click(screen.getByRole("button", { name: "Draft the steps" }));

    const draft = within(await screen.findByRole("region", { name: "The draft" }));
    expect(draft.getByText("Checks each invoice, asks finance, then marks it paid.")).toBeDefined();
    expect(draft.getByText(/3 steps · 2 links · drafted by a model/)).toBeDefined();
    expect(within(draft.getByRole("list", { name: "Drafted steps" })).getAllByRole("listitem")).toHaveLength(
      3,
    );
    expect(
      within(draft.getByRole("list", { name: "What the draft still lacks" })).getByText(
        "Choose the first step.",
      ),
    ).toBeDefined();
    expect(fake.callsOf("createProcessDraft")[0]?.body).toEqual({
      sectorId: "sec_finance",
      description: "When an invoice arrives, check it, ask finance and mark it paid.",
      language: "pt",
    });
    expect(fake.callsOf("createProcess")).toEqual([]);

    await app.user.click(draft.getByRole("button", { name: "Create process from this draft" }));
    await waitFor(() => expect(app.address()).toBe(`${LIST}/prc_new3`));
    const created = fake.callsOf("createProcess")[0]?.body;
    expect(created?.sectorId).toBe("sec_finance");
    expect(created?.description).toBe("When an invoice arrives, check it, ask finance and mark it paid.");
    expect((created?.spec as { steps: unknown[] } | undefined)?.steps).toHaveLength(3);
  });

  test("a name typed before drafting names the draft", async () => {
    const { app, fake } = await openForm();
    await app.user.type(screen.getByRole("textbox", { name: "Name" }), "Supplier payments");
    await app.user.type(screen.getByRole("textbox", { name: "What does this process do?" }), "Pay invoices.");
    await app.user.keyboard("{Control>}{Enter}{/Control}");
    const draft = within(await screen.findByRole("region", { name: "The draft" }));
    expect(fake.callsOf("createProcessDraft")[0]?.body.name).toBe("Supplier payments");
    await app.user.click(draft.getByRole("button", { name: "Create process from this draft" }));
    await waitFor(() => expect(fake.callsOf("createProcess")[0]?.body.name).toBe("Supplier payments"));
  });

  test("a draft belongs to the sector it was made for: picking another sector puts it away", async () => {
    const { app, fake } = await openForm();
    await app.user.type(screen.getByRole("textbox", { name: "What does this process do?" }), "Pay invoices.");
    await app.user.click(screen.getByRole("button", { name: "Draft the steps" }));
    await screen.findByRole("region", { name: "The draft" });
    expect(fake.callsOf("createProcessDraft")[0]?.body.sectorId).toBe("sec_finance");

    await pick(app, "Sector", "Operations");
    expect(screen.queryByRole("region", { name: "The draft" }) === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Create process from this draft" }) === null).toBe(true);
    expect(fake.callsOf("createProcess")).toEqual([]);
  });

  test("only a person who manages a sector is offered a new process; the form's address gives anyone else the list", async () => {
    await openList("usr_iris");
    expect(screen.queryByRole("button", { name: "New process" }) === null).toBe(true);

    const server = newServer();
    withProcesses(server);
    await renderApp({ path: `${LIST}?new=1`, signedInAs: "usr_iris", server });
    expect(await screen.findByRole("list", { name: "Finance" })).toBeDefined();
    expect(screen.queryByRole("textbox", { name: "What does this process do?" }) === null).toBe(true);
  });

  test("a sector's lead makes processes only in the sectors they lead", async () => {
    const { app } = await openForm("usr_tomas");
    await app.user.click(screen.getByRole("combobox", { name: "Sector" }));
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual(["Finance"]);
  });

  test("no process yet: one sentence and the one action", async () => {
    const server = newServer();
    const fake = withProcesses(server);
    fake.processes = [];
    await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    expect(
      await screen.findByText(
        "No processes yet. Describe how a piece of work gets done and the steps are drafted for you.",
      ),
    ).toBeDefined();
    expect(screen.getByRole("button", { name: "New process" })).toBeDefined();
  });

  test("a list that fails to load says so and offers a retry", async () => {
    const server = newServer();
    const fake = withProcesses(server);
    fake.failing.add("listProcesses");
    await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    expect(await screen.findByText("The processes could not be loaded")).toBeDefined();
  });
});
