// The top of a direct message with an agent, opened by its channel's address.
import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import type { FakeServer } from "../../../dev/fake-server.ts";
import { newServer, renderApp } from "../../../test/app.tsx";
import { firstSentence } from "./AgentDmHeader.tsx";

const WS = "workspace_birchwood";

/** A direct message with Scout, here not the Principal Agent. */
function serverWithDm(): FakeServer {
  const server = newServer();
  for (const agent of server.agents) agent.isPrimary = false;
  server.state.channels.push({
    id: "dm_scout",
    workspaceId: WS,
    name: "dm-scout",
    topic: "",
    isGeneral: false,
    visibility: "private",
    budgetPerMonthUsd: null,
    createdAt: "2026-11-14T10:00:00.000Z",
    memberIds: ["usr_ana"],
  });
  server.dms.set(WS, [
    { channelId: "dm_scout", unread: 0, with: { id: "agt_scout", name: "Scout", type: "agent" } },
  ]);
  return server;
}

const open = (path: string, server: FakeServer) =>
  renderApp({ path: `/workspace/${WS}${path}`, server, signedInAs: "usr_ana" });

describe("a direct message with an agent", () => {
  const path = "/channel/dm_scout";

  test("says who it is, what it remembers and reaches, and offers messages to begin with", async () => {
    const server = serverWithDm();
    const app = await open(path, server);
    const main = await screen.findByRole("main");
    expect(await within(main).findByRole("heading", { level: 1, name: "Scout" })).toBeDefined();
    const facts = within(main).getByRole("list", { name: "About this agent" });
    expect(await within(facts).findByText("Looked after by Ana Beatriz Souza")).toBeDefined();
    expect(await within(facts).findByText(/in memory/)).toBeDefined();
    expect(await within(facts).findByText(/^Reads |^Reaches /)).toBeDefined();

    const starters = within(main).getByRole("list", { name: "Messages to begin with" });
    const field = within(main).getByRole("textbox", { name: "Write a message" }) as HTMLTextAreaElement;
    await app.user.click(within(starters).getByRole("button", { name: "What can you help me with?" }));
    // Written, not sent: the person may change it first.
    expect(field.value).toBe("What can you help me with?");
    expect(document.activeElement === field).toBe(true);
    expect(server.calls.some((call) => call.method === "createChannelMessage")).toBe(false);

    // With something written there is nothing to press that would land in it, or over it.
    const offered = () => within(main).queryByRole("list", { name: "Messages to begin with" }) !== null;
    expect(offered()).toBe(false);
    await app.user.clear(field);
    expect(offered()).toBe(true);
  });

  test("leads to this conversation's last run, however many newer ones the agent has elsewhere", async () => {
    const server = serverWithDm();
    const [run] = server.agentWork.runs;
    const [sample] = server.state.messages;
    if (run === undefined || sample === undefined) throw new Error("nothing seeded");
    // The server lists the 50 newest: the run of this conversation is not among them.
    server.agentWork.runs = Array.from({ length: 50 }, (_, i) => ({ ...run, id: `run_elsewhere_${i}` }));
    const author = { type: "agent" as const, id: "agt_scout" };
    for (const runId of ["run_dm_first", "run_dm_last"])
      server.state.messages.push({ ...sample, id: `msg_${runId}`, channelId: "dm_scout", author, runId });
    const app = await open(path, server);
    await app.user.click(await screen.findByRole("button", { name: "View run" }));
    await waitFor(() => expect(server.calls.some((call) => call.method === "getRun")).toBe(true));
    expect(server.calls.find((call) => call.method === "getRun")?.params.runId).toBe("run_dm_last");
  });

  test("a conversation with more messages than were read leads to no other one's run", async () => {
    const server = serverWithDm();
    const [sample] = server.state.messages;
    if (sample === undefined) throw new Error("nothing seeded");
    const add = (id: string) => server.state.messages.push({ ...sample, id, channelId: "dm_scout" });
    for (let i = 0; i < 99; i++) add(`msg_long_${i}`);
    const app = await open(path, server);
    expect(await screen.findByRole("button", { name: "View run" })).toBeDefined();
    app.unmount();
    add("msg_long_99");
    await open(path, server);
    await screen.findByRole("list", { name: "Messages to begin with" });
    await screen.findByRole("log");
    expect(screen.queryByRole("button", { name: "View run" }) === null).toBe(true);
  });

  test("a short conversation leads to the agent's last run elsewhere, unless it has replies in a thread", async () => {
    const server = serverWithDm();
    const [run] = server.agentWork.runs;
    const [sample] = server.state.messages;
    if (run === undefined || sample === undefined) throw new Error("nothing seeded");
    server.agentWork.runs = Array.from({ length: 50 }, (_, i) => ({
      ...run,
      id: `run_elsewhere_${i}`,
      channelId: "ch_general",
    }));
    const root = { ...sample, id: "msg_root", channelId: "dm_scout", replyCount: 0 };
    server.state.messages.push(root);
    const app = await open(path, server);
    await app.user.click(await screen.findByRole("button", { name: "View run" }));
    await waitFor(() => expect(server.calls.some((call) => call.method === "getRun")).toBe(true));
    expect(server.calls.find((call) => call.method === "getRun")?.params.runId).toBe("run_elsewhere_0");
    app.unmount();

    // The agent answered in a thread: that run is older than the 50 listed, and the page has no replies.
    root.replyCount = 1;
    server.state.messages.push({
      ...sample,
      id: "msg_reply",
      channelId: "dm_scout",
      threadId: "msg_root",
      author: { type: "agent", id: "agt_scout" },
      runId: "run_dm_thread",
    });
    const again = await open(path, server);
    await screen.findByRole("button", { name: "1 reply" });
    await waitFor(() => expect(again.runtime.queryClient.isFetching()).toBe(0));
    expect(screen.queryByRole("button", { name: "View run" }) === null).toBe(true);
  });

  test("leads to the run going on here", async () => {
    const server = serverWithDm();
    server.chat.startRun({
      workspaceId: WS,
      runId: "run_dm",
      agentId: "agt_scout",
      channelId: "dm_scout",
      initiatedBy: "usr_ana",
    });
    const app = await open(path, server);
    await screen.findByRole("region", { name: "Scout at work" });
    await app.user.click(await screen.findByRole("button", { name: "View run" }));
    const panel = await screen.findByRole("dialog", { name: "Run" });
    expect(await within(panel).findByText("Scout is thinking…")).toBeDefined();
  });

  test("without any run to show there is no way to one", async () => {
    const server = serverWithDm();
    server.agentWork.runs = [];
    await open(path, server);
    await waitFor(() => expect(server.calls.some((call) => call.method === "listRuns")).toBe(true));
    expect(screen.queryByRole("button", { name: "View run" }) === null).toBe(true);
  });

  test("shows localized ACP harness name in the DM header and runner_old chat notice in en and pt-BR", async () => {
    const setupServer = () => {
      const server = serverWithDm();
      const scout = server.agents.find((agent) => agent.id === "agt_scout");
      if (scout !== undefined) {
        scout.harness = { ...scout.harness, kind: "acp", model: "", modelLabel: null };
      }
      const [sample] = server.state.messages;
      if (sample === undefined) throw new Error("nothing seeded");
      server.state.messages.push({
        ...sample,
        id: "msg_runner_old",
        channelId: "dm_scout",
        author: { type: "agent", id: "agt_scout" },
        body: "Antigravity requires a newer runner version (runner_old).",
        meta: {
          bodyTemplate: "harness.runner_old",
          templateVars: { harness: "Antigravity", code: "runner_old" },
          harnessUnavailable: {
            harness: "antigravity",
            code: "runner_old",
            runnerId: "rnr_studio",
            agentId: "agt_scout",
          },
        },
      });
      return server;
    };

    const enApp = await open(path, setupServer());
    const enMain = await screen.findByRole("main");
    const enFacts = within(enMain).getByRole("list", { name: "About this agent" });
    expect(await within(enFacts).findByText("Runs on ACP Agent")).toBeDefined();
    expect(await within(enMain).findByText("Antigravity requires a newer runner version.")).toBeDefined();
    enApp.unmount();

    await renderApp({
      path: `/workspace/${WS}${path}`,
      server: setupServer(),
      signedInAs: "usr_ana",
      languages: ["pt-BR"],
    });
    const ptMain = await screen.findByRole("main");
    const ptFacts = within(ptMain).getByRole("list", { name: "Sobre este agente" });
    expect(await within(ptFacts).findByText("Roda em Agente ACP")).toBeDefined();
    expect(
      await within(ptMain).findByText("Antigravity precisa de uma versão mais nova do runner."),
    ).toBeDefined();
  });
});

test("a direct message with a person and a channel offer no messages to begin with", async () => {
  const server = serverWithDm();
  const app = await open("/channel/ch_general", server);
  await screen.findByRole("textbox", { name: "Write in #general" });
  expect(screen.queryByRole("list", { name: "Messages to begin with" }) === null).toBe(true);
  app.unmount();
  await open("/dm/person/usr_jonas", server);
  await screen.findByRole("textbox", { name: "Write a message" });
  expect(await screen.findByRole("heading", { level: 1, name: "Jonas Lind" })).toBeDefined();
  expect(screen.queryByRole("list", { name: "Messages to begin with" }) === null).toBe(true);
  expect(server.calls.some((call) => call.method === "getAgentAccess")).toBe(false);
});

test.each([
  ["You plan the print queue. Ask before you post.", "You plan the print queue."],
  ["Uses v2.0 of the log! Always.", "Uses v2.0 of the log!"],
  ["  No full stop\nSecond line.", "No full stop"],
  ["", ""],
])("what the agent is for, from %j", (instructions, sentence) => {
  expect(firstSentence(instructions)).toBe(sentence);
});
