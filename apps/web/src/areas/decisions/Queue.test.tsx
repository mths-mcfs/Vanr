import { describe, expect, test } from "bun:test";
import { act, screen, waitFor, within } from "@testing-library/react";
import { chooseOption, renderApp } from "../../../test/app.tsx";
import { item } from "./fixtures.ts";
import { decisionsServer, WORKSPACE } from "./testing.test.ts";

const QUEUE = `/workspace/${WORKSPACE}/decisions`;

const open = async (setup?: (fake: ReturnType<typeof decisionsServer>) => void) => {
  const fake = decisionsServer();
  setup?.(fake);
  const app = await renderApp({ path: QUEUE, signedInAs: "usr_ana", server: fake.server });
  await screen.findByRole("heading", { level: 1, name: "Decisions" });
  return { app, ...fake };
};

const listCalls = (server: ReturnType<typeof decisionsServer>["server"]) =>
  server.calls.filter((call) => call.method === "listDecisions").map((call) => call.params);

describe("the decision queue", () => {
  test("lists every open item with its kind, sector, effect and urgency, each linking to its page", async () => {
    await open();
    const list = within(await screen.findByRole("list", { name: "Open decisions" }));
    await list.findByRole("article", { name: "Post in #print-queue" });
    for (const kind of [
      "Approval",
      "Knowledge gap",
      "Process question",
      "Debate between sectors",
      "Page contradicted",
      "Promotion conflict",
      "Desk handoff",
    ])
      expect(list.getAllByText(kind).length).toBeGreaterThan(0);
    const approval = within(list.getByRole("article", { name: "Post in #print-queue" }));
    expect(approval.getByRole("meter", { name: "Effect" }).getAttribute("aria-valuetext")).toBe(
      "K2 · Acts outside the workspace",
    );
    expect(await approval.findByText("Print room")).toBeDefined();
    expect(approval.getByRole("link", { name: "Post in #print-queue" }).getAttribute("href")).toBe(
      `/workspace/${WORKSPACE}/decisions/dec_approval`,
    );
    // Due within the day: said in words.
    const ask = within(list.getByRole("article", { name: "Which paper for the Hartley job?" }));
    expect(ask.getByText(/^Due /)).toBeDefined();
    // No sector, no badge.
    const promote = within(list.getByRole("article", { name: "Press checklist" }));
    expect(promote.queryByText("Print room") === null).toBe(true);
  });

  test("the closed tab lists what ended, and says so when nothing did", async () => {
    const { app, state } = await open();
    await app.user.click(screen.getByRole("tab", { name: "Closed" }));
    expect(await screen.findByText("Nothing closed yet")).toBeDefined();
    expect(listCalls(app.server).at(-1)?.status).toBe("closed");

    const done = item("dec_done", "knowledge_gap", { title: "Old refund question", status: "dismissed" });
    state.items.push(done);
    app.unmount();
    const again = await renderApp({ path: QUEUE, signedInAs: "usr_ana", server: app.server });
    await again.user.click(await screen.findByRole("tab", { name: "Closed" }));
    const card = within(await screen.findByRole("article", { name: "Old refund question" }));
    expect(card.getByText("Dismissed")).toBeDefined();
  });

  test("a kind chip filters the queue, and pressing it again shows every kind", async () => {
    const { app } = await open();
    await screen.findByRole("article", { name: "Post in #print-queue" });
    await app.user.click(screen.getByRole("button", { name: "Process question" }));
    await waitFor(() =>
      expect(screen.queryByRole("article", { name: "Post in #print-queue" }) === null).toBe(true),
    );
    expect(screen.getByRole("article", { name: "Which paper for the Hartley job?" })).toBeDefined();
    expect(listCalls(app.server).at(-1)?.kind).toBe("process_ask");
    expect(screen.getByRole("button", { name: "Process question" }).getAttribute("aria-pressed")).toBe(
      "true",
    );

    await app.user.click(screen.getByRole("button", { name: "Process question" }));
    expect(await screen.findByRole("article", { name: "Post in #print-queue" })).toBeDefined();
    expect(listCalls(app.server).at(-1)?.kind).toBeUndefined();
  });

  test("the sector filters the queue and the coverage together", async () => {
    const { app } = await open();
    await screen.findByRole("article", { name: "Press checklist" });
    await chooseOption(app, screen.getByRole("combobox", { name: "Sector" }), "Sales");
    await waitFor(() => expect(listCalls(app.server).at(-1)?.sectorId).toBe("sec_sales"));
    expect(await screen.findByText("Nothing waits on you")).toBeDefined();
    const coverage = app.server.calls.filter((call) => call.method === "getDecisionCoverage");
    expect(coverage.at(-1)?.params.sectorId).toBe("sec_sales");
    expect(screen.getByRole("region", { name: "Knowledge coverage of this sector" })).toBeDefined();

    await chooseOption(app, screen.getByRole("combobox", { name: "Sector" }), "Every sector");
    expect(await screen.findByRole("article", { name: "Press checklist" })).toBeDefined();
  });

  test("Load more adds the next page after the last one", async () => {
    const { app } = await open(({ state }) => {
      state.items = Array.from({ length: 60 }, (_, n) =>
        item(`dec_${String(n).padStart(2, "0")}`, "knowledge_gap", { title: `Question ${n}` }),
      );
    });
    await screen.findByRole("article", { name: "Question 49" });
    expect(screen.queryByRole("article", { name: "Question 50" }) === null).toBe(true);
    await app.user.click(screen.getByRole("button", { name: "Load more" }));
    expect(await screen.findByRole("article", { name: "Question 59" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Load more" }) === null).toBe(true);
    expect(listCalls(app.server).at(-1)?.cursor).toBe("dec_49");
  });

  test("S6: an item that leaves the first page moves the next page's start, so no row shows twice", async () => {
    const { app, state } = await open(({ state }) => {
      state.items = Array.from({ length: 60 }, (_, n) =>
        item(`dec_${String(n).padStart(2, "0")}`, "knowledge_gap", { title: `Question ${n}` }),
      );
    });
    await screen.findByRole("article", { name: "Question 49" });
    await app.user.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByRole("article", { name: "Question 59" });
    // Someone resolves an item of the first page: the queue refetches.
    state.items = state.items.filter((each) => each.id !== "dec_10");
    await act(async () => {
      app.server.emit(WORKSPACE, { type: "approval.resolved", approvalId: "apr_x", agentId: "agt_scout" });
    });
    await waitFor(() => expect(screen.queryByRole("article", { name: "Question 10" }) === null).toBe(true));
    await waitFor(() => expect(listCalls(app.server).at(-1)?.cursor).toBe("dec_50"));
    await screen.findByRole("article", { name: "Question 59" });
    expect(screen.getAllByRole("article", { name: "Question 50" })).toHaveLength(1);
    expect(screen.getAllByRole("article")).toHaveLength(59);
  });
});

describe("the knowledge coverage", () => {
  test("shows what decided itself, what a rule stopped and the gaps, for the chosen period", async () => {
    const { app } = await open();
    const panel = within(await screen.findByRole("region", { name: "Knowledge coverage" }));
    const bar = await panel.findByRole("figure", { name: "Knowledge coverage, Last 7 days" });
    expect(within(bar).getByText("Decided automatically").nextElementSibling?.textContent).toBe("60%");
    expect(within(bar).getByText("Knowledge gap").nextElementSibling?.textContent).toBe("30%");
    expect(within(bar).getByText("Stopped by a rule").nextElementSibling?.textContent).toBe("10%");
    expect(panel.getByText("12 of 20 decided automatically, 6 gaps, 2 stopped by a rule.")).toBeDefined();

    await app.user.click(panel.getByRole("tab", { name: "Last 30 days" }));
    expect(await panel.findByRole("figure", { name: "Knowledge coverage, Last 30 days" })).toBeDefined();
    const windows = app.server.calls.filter((call) => call.method === "getDecisionCoverage");
    expect(windows.at(-1)?.params.window).toBe("30d");
  });

  test("whoever may not see the numbers gets a quiet line, not an error", async () => {
    const { app } = await open(({ server }) =>
      server.force("getDecisionCoverage", { kind: "error", status: 403, code: "forbidden" }),
    );
    const panel = within(await screen.findByRole("region", { name: "Knowledge coverage" }));
    expect(await panel.findByText(/Coverage is shown to the sector's members/)).toBeDefined();
    expect(panel.queryByRole("alert") === null).toBe(true);
    expect(app.server.calls.filter((call) => call.method === "getDecisionCoverage").length).toBe(1);
  });

  test("a window with nothing decided says so", async () => {
    await open(({ state }) => {
      state.coverage = () => ({
        status: 200,
        body: { automatic: 0, blocked: 0, gaps: 0, sectorId: null, total: 0, window: "7d" },
      });
    });
    expect(await screen.findByText("Nothing was decided in this period.")).toBeDefined();
  });
});
