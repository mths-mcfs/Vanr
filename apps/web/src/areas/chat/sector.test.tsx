// A channel that belongs to a sector: its sector beside the topic, a paused one saying what that means
// here, and persisted sector-stopped notes rendering consistently without rewriting historical budget notes.
import { describe, expect, test } from "bun:test";
import { act, screen, waitFor, within } from "@testing-library/react";
import type { Channel, Message, Sector } from "@vanr/contract";
import type { FakeServer } from "../../../dev/fake-server.ts";
import { type App, newServer, renderApp, TEST_NOW } from "../../../test/app.tsx";
import { channelSectorId } from "./sector.tsx";

const WS = "workspace_birchwood";

function sector(id: string, name: string, status: Sector["status"]): Sector {
  return {
    id,
    name,
    archivedAt: null,
    budgetPerMonthUsd: 200,
    createdAt: "2026-11-01T09:00:00.000Z",
    description: "",
    executionProfile: {},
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

/** A persisted note that a run stopped because its sector was paused or out of budget. */
const sectorStoppedNote: Message = {
  ...budgetNote,
  id: "msg_sector_stopped",
  createdAt: new Date(TEST_NOW.getTime() - 30_000).toISOString(),
  meta: { bodyTemplate: "run.sectorStopped", templateVars: { code: "budget_exhausted" } },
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
  server.state.messages.push(budgetNote, sectorStoppedNote);
  const app = await renderApp({ path: `/workspace/${WS}/channel/ch_general`, server, signedInAs: "usr_ana" });
  await screen.findByText("I stopped because I spent my budget for the month.");
  return app;
}

describe("a channel's sector", () => {
  test("a paused sector shows beside the topic, says why agents are quiet, and keeps historical budget notes intact", async () => {
    const app = await open();
    await inSector(app, "sec_ops");
    const main = screen.getByRole("main");
    const link = await within(main).findByRole("link", { name: "Sector: Operations, paused" });
    expect(link.getAttribute("href")).toBe(`/workspace/${WS}/sectors/sec_ops`);
    expect(link.textContent).toContain("Paused");
    expect(
      within(main).getByText(/Operations is paused: its agents won't answer or use tools/),
    ).toBeDefined();
    expect(
      within(main).getByText("I stopped because this sector is paused or spent its budget for the month."),
    ).toBeDefined();
    expect(within(main).getByText("I stopped because I spent my budget for the month.")).toBeDefined();
  });

  test("an active sector is only a quiet link, and persisted sector-stopped and budget notes keep their words", async () => {
    const app = await open();
    await inSector(app, "sec_sales");
    const main = screen.getByRole("main");
    const link = await within(main).findByRole("link", { name: "Sector: Sales" });
    expect(link.getAttribute("href")).toBe(`/workspace/${WS}/sectors/sec_sales`);
    expect(within(main).queryByText(/is paused: its agents/) === null).toBe(true);
    expect(
      within(main).getByText("I stopped because this sector is paused or spent its budget for the month."),
    ).toBeDefined();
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

describe("reading a channel's sector id", () => {
  test("a channel's sector is read only when the server sends one", () => {
    const channel = { id: "ch_general" } as Channel;
    expect(channelSectorId(channel)).toBe(null);
    expect(channelSectorId(undefined)).toBe(null);
    expect(channelSectorId({ ...channel, sectorId: "sec_ops" } as Channel)).toBe("sec_ops");
  });
});
