// The Usage section of the settings, against the fake server. Birchwood's Principal Agent is Scout; Ledger
// and Tally are left from before, so the workspace's budget is still the sum of three $20 defaults. The
// sectors come from the sectors area's fake. Jonas is an admin there, Íris a member.
import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import { chooseOption, newServer, renderApp } from "../../../../test/app.tsx";
import { FakeSectors } from "../../sectors/fake-sectors.test.ts";

const WS = "workspace_birchwood";
const PATH = `/workspace/${WS}/settings/usage`;

const spending = () => {
  const server = newServer();
  server.usage.push(
    { workspaceId: WS, agentId: "agt_scout", kind: "model", calls: 10, costUsd: 12.5 },
    { workspaceId: WS, agentId: null, kind: "search", calls: 3, costUsd: 1.2 },
    { workspaceId: WS, agentId: null, kind: "embedding", calls: 40, costUsd: 0.5 },
  );
  return server;
};
/** The workspace's budget this month. */
const month = () => screen.findByRole("list", { name: "This month" });
const budgetMeter = async () => within(await month()).getByRole("meter", { name: /budget$/ });
const spent = () => screen.findByRole("list", { name: "Spent this month" });
const kinds = () => screen.findByRole("list", { name: "Where it went" });
const rowOf = (list: HTMLElement, text: string) => {
  const found = within(list)
    .getAllByRole("listitem")
    .find((item) => item.textContent?.includes(text));
  if (found === undefined) throw new Error(`no row for ${text}`);
  return found;
};

describe("usage", () => {
  test("a member is kept out of the section", async () => {
    await renderApp({ path: PATH, signedInAs: "usr_iris" });
    expect(await screen.findByText("This section is for admins")).toBeDefined();
    expect(screen.queryByRole("list", { name: "This month" }) === null).toBe(true);
  });

  test("an admin reads the month against the budget, and the Principal Agent against its own", async () => {
    await renderApp({ path: PATH, signedInAs: "usr_jonas", server: spending() });
    const part = await month();
    expect(await within(part).findByText("$13.70")).toBeDefined();
    expect(within(part).getByText("of $60.00")).toBeDefined();
    expect((await budgetMeter()).getAttribute("aria-valuetext")).toBe("$13.70 of $60.00, 23%");
    expect(screen.queryByText(/The budget is spent/) === null).toBe(true);

    const scout = rowOf(await spent(), "Scout");
    expect(scout.textContent).toContain("$12.50");
    expect(scout.textContent).toContain("of $20.00, the default");
    expect(
      within(scout)
        .getByRole("meter", { name: "Share of Scout's budget spent" })
        .getAttribute("aria-valuetext"),
    ).toBe("$12.50 of $20.00, 63%");
    // The Principal Agent's row leads to its settings section; the agents left from before don't show.
    expect(within(scout).getByRole("link").getAttribute("href")).toBe(`/workspace/${WS}/settings/agent`);
    expect(within(await spent()).queryByText("Ledger") === null).toBe(true);
  });

  test("where it went, by kind: the search index shows but doesn't count", async () => {
    await renderApp({ path: PATH, signedInAs: "usr_jonas", server: spending() });
    const rows = within(await kinds())
      .getAllByRole("listitem")
      .map((item) => item.textContent);
    expect(rows).toEqual([
      "The agent's runs10 calls$12.50",
      "Search index40 calls, not counted in the budget$0.50",
      "Search answers3 calls$1.20",
    ]);
  });

  test("another period asks the server for the spend since its first day", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_jonas", server: spending() });
    await kinds();
    await chooseOption(app, screen.getByRole("combobox", { name: "Period" }), "Last 30 days");
    await waitFor(() =>
      expect(
        app.server.calls.some(
          (call) =>
            call.method === "getUsageReport" &&
            typeof call.params.since === "string" &&
            /^\d{4}-\d{2}-\d{2}$/.test(call.params.since),
        ),
      ).toBe(true),
    );
    expect(await within(await kinds()).findByText("The agent's runs")).toBeDefined();
  });

  test("an agent's own budget reads as its own, and a spent budget says what stops", async () => {
    const server = newServer();
    server.agentBudgets.set("agt_scout", 5);
    server.usage.push({ workspaceId: WS, agentId: "agt_scout", kind: "model", calls: 2, costUsd: 46 });
    await renderApp({ path: PATH, signedInAs: "usr_jonas", server });
    expect(
      await screen.findByText(/The budget is spent\. Search answers, wiki checks and agent drafts/),
    ).toBeDefined();
    expect((await budgetMeter()).getAttribute("aria-valuetext")).toBe("$46.00 of $45.00, 102%");
    expect(rowOf(await spent(), "Scout").textContent).toContain("of $5.00, its own");
  });

  test("a budget not quite spent is near its end, not past it", async () => {
    const server = newServer();
    server.agentBudgets.set("agt_scout", 5);
    server.usage.push({ workspaceId: WS, agentId: "agt_scout", kind: "model", calls: 2, costUsd: 44.9 });
    await renderApp({ path: PATH, signedInAs: "usr_jonas", server });
    await month();
    await waitFor(async () => expect((await budgetMeter()).getAttribute("aria-valuetext")).toContain("99%"));
    expect(screen.queryByText(/The budget is spent/) === null).toBe(true);
  });

  describe("the budget reads as the server's cap counts it", () => {
    const capped = (budget: number) => {
      const server = newServer();
      for (const id of ["agt_scout", "agt_ledger", "agt_tally"]) server.agentBudgets.set(id, budget);
      return server;
    };

    test("an anonymous debate's turns spend it, though no row names them", async () => {
      const server = capped(1);
      server.usage.push({
        workspaceId: WS,
        agentId: "agt_scout",
        kind: "debate",
        calls: 1,
        costUsd: 3,
        anonymous: true,
      });
      await renderApp({ path: PATH, signedInAs: "usr_jonas", server });
      expect(await screen.findByText(/The budget is spent\./)).toBeDefined();
      expect(screen.getByText("Nothing spent in this period.")).toBeDefined();
    });

    test("an old index row that comes as search doesn't spend it", async () => {
      const server = capped(1);
      server.usage.push({
        workspaceId: WS,
        agentId: null,
        kind: "search",
        calls: 1,
        costUsd: 3,
        platform: true,
      });
      await renderApp({ path: PATH, signedInAs: "usr_jonas", server });
      await month();
      expect((await budgetMeter()).getAttribute("aria-valuetext")).toBe("$0.00 of $3.00, 0%");
      expect(screen.queryByText(/The budget is spent/) === null).toBe(true);
    });

    test("three 10-cent budgets are spent by 30 cents, to the micro", async () => {
      const server = capped(0.1);
      server.usage.push({ workspaceId: WS, agentId: null, kind: "search", calls: 1, costUsd: 0.3 });
      await renderApp({ path: PATH, signedInAs: "usr_jonas", server });
      expect(await screen.findByText(/The budget is spent\./)).toBeDefined();
    });
  });

  test("an amount under a cent is not shown as nothing", async () => {
    const server = newServer();
    server.usage.push({ workspaceId: WS, agentId: null, kind: "wiki", calls: 1, costUsd: 0.004 });
    await renderApp({ path: PATH, signedInAs: "usr_jonas", server });
    const list = await kinds();
    expect(await within(list).findByText("under $0.01")).toBeDefined();
    expect(within(list).getByText("Wiki checks")).toBeDefined();
  });

  test("a month with nothing spent says so", async () => {
    await renderApp({ path: PATH, signedInAs: "usr_jonas" });
    expect(await screen.findByText("Nothing spent in this period.")).toBeDefined();
    expect((await budgetMeter()).getAttribute("aria-valuetext")).toBe("$0.00 of $60.00, 0%");
  });

  test("a report that fails to load offers a retry", async () => {
    const server = spending();
    server.force("getUsageReport", { kind: "error", status: 500, code: "internal" }, 4);
    const app = await renderApp({ path: PATH, signedInAs: "usr_jonas", server });
    expect(await screen.findByText("The usage could not be loaded")).toBeDefined();
    server.unforce("getUsageReport");
    await app.user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await within(await month()).findByText("$13.70")).toBeDefined();
  });
});

describe("the sectors' spend", () => {
  test("each live sector shows this month's spend against its cap, and leads to its page", async () => {
    const server = spending();
    new FakeSectors(server);
    await renderApp({ path: PATH, signedInAs: "usr_jonas", server });
    const list = await spent();
    const print = await waitFor(() => {
      const row = rowOf(list, "Print");
      expect(row.textContent).toContain("$50.00");
      return row;
    });
    expect(print.textContent).toContain("of $200.00");
    expect(
      within(print)
        .getByRole("meter", { name: "Share of Print's budget spent" })
        .getAttribute("aria-valuetext"),
    ).toBe("$50.00 of $200.00, 25%");
    expect(within(print).getByRole("link").getAttribute("href")).toBe(`/workspace/${WS}/sectors/sec_print`);
    await waitFor(() => expect(rowOf(list, "Shipping").textContent).toContain("no cap"));
    expect(within(list).queryByText("Wholesale") === null).toBe(true);
  });
});

describe("the default budget", () => {
  const form = () => screen.findByRole("form", { name: "Default budget" });

  test("an admin changes it, and the workspace's budget follows", async () => {
    const server = spending();
    const app = await renderApp({ path: PATH, signedInAs: "usr_jonas", server });
    const field = within(await form()).getByLabelText(/^Per month/);
    expect((field as HTMLInputElement).value).toBe("20");
    await app.user.clear(field);
    await app.user.type(field, "10,000");
    expect(within(await form()).getByText("An amount from 0 to $100,000.00, such as 12.50.")).toBeDefined();
    expect(
      within(await form())
        .getByRole("button", { name: "Save default" })
        .hasAttribute("disabled"),
    ).toBe(true);
    await app.user.clear(field);
    await app.user.type(field, "12.50");
    await app.user.click(within(await form()).getByRole("button", { name: "Save default" }));
    expect(await screen.findByText("The default budget is now $12.50 a month.")).toBeDefined();
    expect(
      app.server.calls.find((call) => call.method === "updateSettings")?.params.agentBudgetDefaultUsd,
    ).toBe(12.5);
    expect(await within(await month()).findByText("of $37.50")).toBeDefined();
  });

  test("with no active agents the workspace's budget is one agent's default, and no one is listed", async () => {
    const server = newServer();
    for (const agent of server.agents) agent.archivedAt = "2026-11-01T00:00:00.000Z";
    await renderApp({ path: PATH, signedInAs: "usr_jonas", server });
    expect(await within(await month()).findByText("of $20.00")).toBeDefined();
    expect(screen.queryByRole("list", { name: "Spent this month" }) === null).toBe(true);
  });
});
