// A process draft the Principal Agent posted, in place in its thread: name, sector, steps, dry run and the
// way into the process editor, in English and in Portuguese.
import { describe, expect, test } from "bun:test";
import { screen, within } from "@testing-library/react";
import type { Message, Sector } from "@vanr/contract";
import type { FakeServer } from "../../../dev/fake-server.ts";
import { newServer, renderApp } from "../../../test/app.tsx";
import type { ProcessDraft } from "./ProcessDraftCard.tsx";

const WS = "workspace_birchwood";

const SUPPORT: Sector = {
  id: "sec_support",
  name: "Support",
  archivedAt: null,
  budgetPerMonthUsd: null,
  createdAt: "2026-11-01T09:00:00.000Z",
  description: "",
  executionProfile: {},
  pausedAt: null,
  pausedReason: null,
  policy: {},
  slug: "support",
  status: "active",
  updatedAt: "2026-11-01T09:00:00.000Z",
};

const DRAFT: ProcessDraft = {
  name: "Refund request",
  processId: "prc_refund",
  sectorId: "sec_support",
  stepCount: 7,
  steps: [
    { id: "s1", kind: "agent_task", title: "Read the request" },
    { id: "s2", kind: "business_ci", title: "Check the refund policy" },
    { id: "s3", kind: "agent_task", title: "Draft the answer" },
    { id: "s4", kind: "approval", title: "A lead approves" },
    { id: "s5", kind: "connector_action", title: "Refund in the shop" },
    { id: "s6", kind: "agent_task", title: "Tell the customer" },
  ],
  version: null,
  dryRunSummary: "would refund 1 order and send 1 email",
};

function post(id: string, fields: Partial<Message>): Message {
  return {
    id,
    actions: [],
    agentMentionIds: [],
    author: { type: "person", id: "usr_ana" },
    body: "",
    channelId: "dm_scout",
    clientId: null,
    createdAt: "2026-11-14T10:00:00.000Z",
    editedAt: null,
    memories: [],
    meta: {},
    reactions: [],
    receipts: { claimedBy: [], handled: [], viewedBy: [] },
    replyCount: 0,
    runId: null,
    threadId: null,
    usage: null,
    ...fields,
  };
}

/** Ana's thread with Scout, the Principal Agent, where Scout answered with a draft. */
function serverWithDraft(draft: ProcessDraft): FakeServer {
  const server = newServer();
  server.state.channels.push({
    id: "dm_scout",
    workspaceId: WS,
    name: "dm-scout",
    topic: "",
    isGeneral: false,
    visibility: "private",
    budgetPerMonthUsd: null,
    createdAt: "2026-11-14T09:00:00.000Z",
    memberIds: ["usr_ana"],
  });
  server.dms.set(WS, [
    { channelId: "dm_scout", unread: 0, with: { id: "agt_scout", name: "Scout", type: "agent" } },
  ]);
  server.state.messages.push(
    post("msg_ask", { body: "Draft a refund process", replyCount: 1, meta: { spawnsThread: true } }),
    post("msg_draft", {
      author: { type: "agent", id: "agt_scout" },
      body: "Here is a first draft.",
      threadId: "msg_ask",
      createdAt: "2026-11-14T10:01:00.000Z",
      meta: { processDraft: draft },
    }),
  );
  server.chat.thread("msg_ask", "usr_ana", { venue: "dm" });
  // The fake server has no sectors yet: this one answers their list.
  const fetch = server.fetch.bind(server);
  server.fetch = (jar) => {
    const inner = fetch(jar);
    return (url, init) =>
      new URL(url, "http://vanr.test").pathname.endsWith("/sectors") && (init.method ?? "GET") === "GET"
        ? Promise.resolve(Response.json({ sectors: [SUPPORT] }))
        : inner(url, init);
  };
  return server;
}

const open = (server: FakeServer, languages: readonly string[] = ["en-US"]) =>
  renderApp({ path: `/workspace/${WS}/agent/msg_ask`, server, signedInAs: "usr_ana", languages });

describe("a process draft in a thread with the Principal Agent", () => {
  test("names the process and its sector, lists its first steps, and opens it in the process editor", async () => {
    await open(serverWithDraft(DRAFT));
    const card = await screen.findByRole("region", { name: "Refund request" });
    expect(within(card).getByText("Process draft")).toBeDefined();
    expect(await within(card).findByText("Support")).toBeDefined();
    expect(within(card).getByText("New process, never published")).toBeDefined();
    expect(within(card).getByText("7 steps")).toBeDefined();
    const steps = within(card).getByRole("list", { name: "Steps of Refund request" });
    expect(
      within(steps)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual([
      "Read the request",
      "Check the refund policy",
      "Draft the answer",
      "A lead approves",
      "Refund in the shop",
    ]);
    expect(within(card).getByText("and 2 more steps")).toBeDefined();
    expect(within(card).getByText("Dry run: would refund 1 order and send 1 email")).toBeDefined();
    const editor = within(card).getByRole("link", { name: "Open in the process editor" });
    expect(editor.getAttribute("href")).toBe(`/workspace/${WS}/processes/prc_refund`);
  });

  test("a draft over a published version says which, and one with no dry run says nothing of it", async () => {
    await open(serverWithDraft({ ...DRAFT, version: 3, stepCount: 1, steps: [], dryRunSummary: null }));
    const card = await screen.findByRole("region", { name: "Refund request" });
    expect(within(card).getByText("Draft over version 3")).toBeDefined();
    expect(within(card).getByText("1 step")).toBeDefined();
    expect(within(card).queryByRole("list") === null).toBe(true);
    expect(within(card).queryByText(/^Dry run/) === null).toBe(true);
  });

  test("a draft with no process id to address has no way into the editor", async () => {
    for (const processId of ["", "..", "."]) {
      const app = await open(serverWithDraft({ ...DRAFT, processId }));
      const card = await screen.findByRole("region", { name: "Refund request" });
      expect(within(card).queryByRole("link", { name: "Open in the process editor" }) === null).toBe(true);
      app.unmount();
    }
  });

  test("em português", async () => {
    await open(serverWithDraft({ ...DRAFT, version: 2 }), ["pt-BR"]);
    const card = await screen.findByRole("region", { name: "Refund request" });
    expect(within(card).getByText("Rascunho de processo")).toBeDefined();
    expect(within(card).getByText("Rascunho sobre a versão 2")).toBeDefined();
    expect(within(card).getByText("7 passos")).toBeDefined();
    expect(within(card).getByRole("list", { name: "Passos de Refund request" })).toBeDefined();
    expect(within(card).getByText("e mais 2 passos")).toBeDefined();
    expect(within(card).getByText("Simulação: would refund 1 order and send 1 email")).toBeDefined();
    expect(
      within(card).getByRole("link", { name: "Abrir no editor de processos" }).getAttribute("href"),
    ).toBe(`/workspace/${WS}/processes/prc_refund`);
  });
});
