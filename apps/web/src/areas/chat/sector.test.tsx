// A channel that belongs to a sector: its sector beside the topic, a paused one saying what that means
// here, and an agent's "budget ran out" note read as the pause when the sector is paused.
import { describe, expect, test } from "bun:test";
import { act, screen, waitFor, within } from "@testing-library/react";
import type { Channel, Message, Sector } from "@vanr/contract";
import type { FakeServer } from "../../../dev/fake-server.ts";
import { type App, newServer, renderApp, TEST_NOW } from "../../../test/app.tsx";
import { channelSectorId, pausedTemplate } from "./sector.tsx";

const WS = "workspace_birchwood";

function sector(id: string, name: string, status: Sector["status"]): Sector {
  return {
    id,
    name,
    archivedAt: null,
    budgetPerMonthUsd: 200,
    createdAt: "2026-11-01T09:00:00.000Z",
    description: "",
    pausedAt: status === "paused" ? "2026-11-10T09:00:00.000Z" : null,
    pausedReason: null,
    policy: {},
    slug: name.toLowerCase(),
    status,
    updatedAt: "2026-11-01T09:00:00.000Z",
  };
}

const SECTORS = [sector("sec_sales", "Sales", "active"), sector("sec_ops", "Operations", "paused")];

/** How many times the sectors were listed, across the tests' servers. */
let sectorLists = 0;

/** The fake server has no sectors yet: this one answers their list. */
function withSectors(server: FakeServer) {
  const fetch = server.fetch.bind(server);
  server.fetch = (jar) => {
    const inner = fetch(jar);
    return (url, init) => {
      if (!new URL(url, "http://vanr.test").pathname.endsWith("/sectors") || (init.method ?? "GET") !== "GET")
        return inner(url, init);
      sectorLists += 1;
      return Promise.resolve(Response.json({ sectors: SECTORS }));
    };
  };
  return server;
}

/** An agent's note that it stopped because "its" monthly budget ran out. */
const budgetNote: Message = {
  id: "msg_budget",
  body: "I stopped: this sector is paused or its monthly budget ran out.",
  actions: [],
  agentMentionIds: [],
  author: { type: "agent", id: "agt_scout" },
  channelId: "ch_general",
  clientId: null,
  createdAt: new Date(TEST_NOW.getTime() - 60_000).toISOString(),
  editedAt: null,
  memories: [],
  meta: { bodyTemplate: "run.budgetExhausted", templateVars: { code: "budget_exhausted" } },
  reactions: [],
  receipts: { claimedBy: [], handled: [], viewedBy: [] },
  replyCount: 0,
  runId: null,
  threadId: null,
  usage: null,
};

/** The channel as a server that sends its sector would: #general belongs to `sectorId`. */
async function inSector(app: App, sectorId: string) {
  const client = app.runtime.queryClient;
  const query = client
    .getQueryCache()
    .findAll()
    .find((each) => each.queryKey[2] === "listChannels");
  if (query === undefined) throw new Error("the channels were not asked for");
  await act(async () => {
    client.setQueryData(query.queryKey, (channels: Channel[] | undefined) =>
      (channels ?? []).map((channel) => (channel.id === "ch_general" ? { ...channel, sectorId } : channel)),
    );
  });
}

async function open() {
  const server = withSectors(newServer());
  server.state.messages.push(budgetNote);
  const app = await renderApp({ path: `/workspace/${WS}/channel/ch_general`, server, signedInAs: "usr_ana" });
  await screen.findByText("I stopped because I spent my budget for the month.");
  return app;
}

describe("a channel's sector", () => {
  test("a paused sector shows beside the topic, says why agents are quiet, and rewords the budget note", async () => {
    const app = await open();
    await inSector(app, "sec_ops");
    const main = screen.getByRole("main");
    const link = await within(main).findByRole("link", { name: "Sector: Operations, paused" });
    expect(link.getAttribute("href")).toBe(`/workspace/${WS}/sectors/sec_ops`);
    expect(link.textContent).toContain("Paused");
    expect(
      within(main).getByText(/Operations is paused: its agents won't answer or use tools/),
    ).toBeDefined();
    expect(await within(main).findByText("I stopped because the Operations sector is paused.")).toBeDefined();
    expect(within(main).queryByText("I stopped because I spent my budget for the month.") === null).toBe(
      true,
    );
  });

  test("an active sector is only a quiet link, and the budget note keeps its words", async () => {
    const app = await open();
    await inSector(app, "sec_sales");
    const main = screen.getByRole("main");
    const link = await within(main).findByRole("link", { name: "Sector: Sales" });
    expect(link.getAttribute("href")).toBe(`/workspace/${WS}/sectors/sec_sales`);
    expect(within(main).queryByText(/is paused: its agents/) === null).toBe(true);
    expect(within(main).getByText("I stopped because I spent my budget for the month.")).toBeDefined();
  });

  test("a channel of no sector asks for no sectors and shows none", async () => {
    const before = sectorLists;
    const app = await open();
    await waitFor(() => expect(app.server.calls.some((call) => call.method === "listChannels")).toBe(true));
    expect(screen.queryByRole("link", { name: /^Sector:/ }) === null).toBe(true);
    expect(sectorLists).toBe(before);
    // Once the channel says it has one, its sector is asked for.
    await inSector(app, "sec_sales");
    await waitFor(() => expect(sectorLists).toBe(before + 1));
  });
});

describe("which words a stopped run's note takes", () => {
  test("a budget note in a paused sector's channel is the pause", () => {
    expect(pausedTemplate("run.budgetExhausted", { status: "paused" })).toBe("run.sectorPaused");
    expect(pausedTemplate("run.budgetExhausted", { status: "active" })).toBe("run.budgetExhausted");
    expect(pausedTemplate("run.budgetExhausted", null)).toBe("run.budgetExhausted");
    expect(pausedTemplate("run.channelBudgetExhausted", { status: "paused" })).toBe(
      "run.channelBudgetExhausted",
    );
  });

  test("a channel's sector is read only when the server sends one", () => {
    const channel = { id: "ch_general" } as Channel;
    expect(channelSectorId(channel)).toBe(null);
    expect(channelSectorId(undefined)).toBe(null);
    expect(channelSectorId({ ...channel, sectorId: "sec_ops" } as Channel)).toBe("sec_ops");
  });
});
