// Interactive tests for PR-3A:
// 1. Composer structured context chips (#channel, [[wiki page]]) with keyboard navigation, removal,
//    loading/empty fallbacks, and clean body serialization preserving @mentions.
// 2. Inline Generative UI approval cards (Approve/Reject -> API call & settled state, deduped against
//    message cards) and structured tool-output cards (query_base, code_run, search) in LiveRuns & Steps.
// 3. Realtime `message.posted` updating the rendered channel with zero redundant list refetches.
import { describe, expect, test } from "bun:test";
import { act, screen, waitFor, within } from "@testing-library/react";
import type { Message } from "@vanr/contract";
import { newServer, renderApp, TEST_NOW } from "../../../test/app.tsx";
import {
  type ContextChip,
  channelChoices,
  pickerTriggerAt,
  serializeBodyWithChips,
  wikiChoices,
} from "./Composer.tsx";

const WS = "workspace_birchwood";
const at = (minutes: number) => new Date(TEST_NOW.getTime() + minutes * 60_000).toISOString();

function message(fields: Partial<Message> & Pick<Message, "id" | "body">): Message {
  return {
    actions: [],
    agentMentionIds: [],
    author: { type: "person", id: "usr_jonas" },
    channelId: "ch_general",
    clientId: null,
    createdAt: at(-5),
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

const open = (path: string, signedInAs = "usr_ana", server = newServer()) =>
  renderApp({ path: `/workspace/${WS}${path}`, server, signedInAs });

describe("Composer structured context helpers", () => {
  test("detects [[wiki, #channel, and @mention triggers and ignores mid-word #", () => {
    expect(pickerTriggerAt("Check #des", 10)).toEqual({ kind: "channel", from: 6, query: "des" });
    expect(pickerTriggerAt("Read [[Press ch", 15)).toEqual({ kind: "wiki", from: 5, query: "Press ch" });
    expect(pickerTriggerAt("Ask @sco", 8)).toEqual({ kind: "mention", from: 4, query: "sco" });
    expect(pickerTriggerAt("https://vanr.test#section", 25)).toBeNull();
    expect(pickerTriggerAt("[[Press checklist]] done", 24)).toBeNull();
  });

  test("serializes chips cleanly without duplicating references already typed in the body", () => {
    const chips: ContextChip[] = [
      { kind: "channel", id: "ch_design", name: "design" },
      { kind: "wiki", slug: "press-checklist", title: "Press checklist" },
    ];
    expect(serializeBodyWithChips("Review @scout please", chips)).toBe(
      "Review @scout please\n\n#design [[Press checklist]]",
    );
    expect(serializeBodyWithChips("Already in #design", chips)).toBe(
      "Already in #design\n\n[[Press checklist]]",
    );
    expect(serializeBodyWithChips("", chips)).toBe("#design [[Press checklist]]");
  });

  test("ranks prefix channel and wiki matches first", () => {
    const channels = [
      {
        id: "ch_1",
        name: "print-design",
        topic: "",
        visibility: "public" as const,
        isGeneral: false,
        isMember: true,
        unreadCount: 0,
        budgetPerMonthUsd: null,
        createdAt: at(-10),
      },
      {
        id: "ch_2",
        name: "design",
        topic: "",
        visibility: "public" as const,
        isGeneral: false,
        isMember: true,
        unreadCount: 0,
        budgetPerMonthUsd: null,
        createdAt: at(-10),
      },
    ];
    expect(channelChoices(channels, "des").map((c) => c.name)).toEqual(["design", "print-design"]);

    const pages = [
      {
        slug: "daily-press",
        title: "Daily press",
        folder: "",
        tags: [],
        altTitles: [],
        excerpt: "",
        locked: false,
        pinned: false,
        props: {},
        restricted: false,
        sourceType: null,
        agentEdits: "direct" as const,
        updatedAt: at(-10),
        updatedBy: { type: "person" as const, id: "usr_ana" },
        version: 1,
      },
      {
        slug: "press-checklist",
        title: "Press checklist",
        folder: "Print",
        tags: [],
        altTitles: [],
        excerpt: "",
        locked: false,
        pinned: false,
        props: {},
        restricted: false,
        sourceType: null,
        agentEdits: "direct" as const,
        updatedAt: at(-10),
        updatedBy: { type: "person" as const, id: "usr_ana" },
        version: 1,
      },
    ];
    expect(wikiChoices(pages, "press").map((p) => p.title)).toEqual(["Press checklist", "Daily press"]);
  });
});

describe("Composer #channel and [[wiki]] pickers", () => {
  test("picks #channel and [[wiki page]] via keyboard, removes chips, preserves @mentions, and submits clean body", async () => {
    const server = newServer();
    const app = await open("/channel/ch_general", "usr_ana", server);
    const field = (await screen.findByRole("textbox", { name: "Write in #general" })) as HTMLTextAreaElement;

    // Trigger # channel picker and navigate with ArrowDown / Enter.
    await app.user.type(field, "Compare #");
    const channelList = await screen.findByRole("listbox", { name: "Channels to reference" });
    const channelOptions = within(channelList).getAllByRole("option");
    expect(channelOptions.length).toBeGreaterThanOrEqual(2);
    await app.user.keyboard("{ArrowDown}{Enter}");

    const chipList = await screen.findByRole("list", { name: "Attached context" });
    expect(within(chipList).getByText("#print-queue")).toBeDefined();
    expect(field.value).toBe("Compare ");

    // Trigger [[ wiki picker (escaped as [[[[ in user-event) and select with Tab.
    await app.user.type(field, "[[[[Press");
    const wikiList = await screen.findByRole("listbox", { name: "Wiki pages to reference" });
    expect(await within(wikiList).findByRole("option", { name: /Press checklist/ })).toBeDefined();
    await app.user.keyboard("{Tab}");
    expect(within(chipList).getByText("Press checklist")).toBeDefined();

    // Remove #print-queue chip, then add #design via pointer click.
    await app.user.click(within(chipList).getByRole("button", { name: "Remove #print-queue" }));
    expect(within(chipList).queryByText("#print-queue")).toBeNull();
    await app.user.type(field, "#des");
    const listAgain = await screen.findByRole("listbox", { name: "Channels to reference" });
    await app.user.click(within(listAgain).getByRole("option", { name: /#design/ }));
    expect(within(chipList).getByText("#design")).toBeDefined();

    // Existing @mention routing still detects Scout alongside context chips.
    await app.user.type(field, "@scout check this");
    expect(screen.getByText("Scout will answer")).toBeDefined();

    await app.user.keyboard("{Enter}");
    await waitFor(() =>
      expect(server.calls.some((call) => call.method === "createChannelMessage")).toBe(true),
    );
    const sent = server.calls.find((call) => call.method === "createChannelMessage");
    expect(sent?.params.body).toBe("Compare @scout check this\n\n[[Press checklist]] #design");
    expect(field.value).toBe("");
    expect(screen.queryByRole("list", { name: "Attached context" })).toBeNull();
  });

  test("shows graceful loading and empty states for [[ and # without trapping Enter on unmatched #tokens", async () => {
    const server = newServer();
    const held = server.hold("listWikiPages");
    const app = await open("/channel/ch_general", "usr_ana", server);
    const field = (await screen.findByRole("textbox", { name: "Write in #general" })) as HTMLTextAreaElement;

    // While wiki pages are loading, shows loading notice; Escape dismisses.
    await app.user.type(field, "[[[[");
    const wikiList = await screen.findByRole("listbox", { name: "Wiki pages to reference" });
    expect(within(wikiList).getByText("Loading wiki pages…")).toBeDefined();
    held.release();
    expect(await within(wikiList).findByRole("option", { name: /Press checklist/ })).toBeDefined();
    await app.user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();

    // Typing an unmatched #token shows empty hint, and Enter still sends the message cleanly.
    await app.user.clear(field);
    await app.user.type(field, "See ticket #9999");
    const emptyList = await screen.findByRole("listbox", { name: "Channels to reference" });
    expect(within(emptyList).getByText("Nothing matches “9999”.")).toBeDefined();
    await app.user.keyboard("{Enter}");
    await waitFor(() =>
      expect(server.calls.some((call) => call.method === "createChannelMessage")).toBe(true),
    );
    expect(server.calls.find((call) => call.method === "createChannelMessage")?.params.body).toBe(
      "See ticket #9999",
    );
  });
});

describe("Generative UI inline cards and realtime cache patching", () => {
  test("renders inline approval card inside a paused live run and settles on Approve / Reject without duplicating message cards", async () => {
    const server = newServer();
    const run1 = server.chat.startRun({
      workspaceId: WS,
      runId: "run_post",
      agentId: "agt_scout",
      channelId: "ch_general",
      initiatedBy: "usr_ana",
    });
    const app = await open("/channel/ch_general", "usr_ana", server);
    const run = await screen.findByRole("region", { name: "Scout at work" });

    // Transition live run to paused_for_approval -> inline ApprovalCard appears for apr_post.
    run1.status = "paused_for_approval";
    await act(async () => {
      server.emit(WS, {
        type: "run.status_changed",
        runId: "run_post",
        agentId: "agt_scout",
        channelId: "ch_general",
        threadId: null,
        status: "paused_for_approval",
      });
    });
    const card = await within(run).findByRole("article", { name: "Post in #print-queue" });
    await app.user.click(within(card).getByRole("button", { name: "Let it send" }));
    await waitFor(() => expect(server.calls.some((call) => call.method === "approveApproval")).toBe(true));
    expect(await within(card).findByText("Approved")).toBeDefined();
    app.unmount();

    // Reject path on a fresh server instance, plus deduplication when a message already renders apr_post.
    const server2 = newServer();
    const run2Active = server2.chat.startRun({
      workspaceId: WS,
      runId: "run_post",
      agentId: "agt_scout",
      channelId: "ch_general",
      initiatedBy: "usr_ana",
    });
    const app2 = await open("/channel/ch_general", "usr_ana", server2);
    const run2 = await screen.findByRole("region", { name: "Scout at work" });
    run2Active.status = "paused_for_approval";
    await act(async () => {
      server2.emit(WS, {
        type: "run.status_changed",
        runId: "run_post",
        agentId: "agt_scout",
        channelId: "ch_general",
        threadId: null,
        status: "paused_for_approval",
      });
    });
    const card2 = await within(run2).findByRole("article", { name: "Post in #print-queue" });
    await app2.user.click(within(card2).getByRole("button", { name: "Reject" }));
    const dialog = await screen.findByRole("dialog");
    await app2.user.click(within(dialog).getByRole("button", { name: "Reject" }));
    await waitFor(() => expect(server2.calls.some((call) => call.method === "rejectApproval")).toBe(true));
    expect(await within(card2).findByText("Rejected")).toBeDefined();
    app2.unmount();

    // Deduplication check: when a message carries meta.approvalId, LiveRuns does not render a second copy.
    const server3 = newServer();
    const run3Active = server3.chat.startRun({
      workspaceId: WS,
      runId: "run_post",
      agentId: "agt_scout",
      channelId: "ch_general",
      initiatedBy: "usr_ana",
    });
    run3Active.status = "paused_for_approval";
    server3.state.messages.push(
      message({
        id: "msg_apr",
        author: { type: "agent", id: "agt_scout" },
        body: "",
        meta: { approvalId: "apr_post" },
      }),
    );
    await open("/channel/ch_general", "usr_ana", server3);
    expect(await screen.findAllByRole("article", { name: "Post in #print-queue" })).toHaveLength(1);
  });

  test("renders live and saved structured tool cards for query_base, code_run, and search with raw fallback", async () => {
    const server = newServer();
    server.chat.startRun({
      workspaceId: WS,
      runId: "run_cards",
      agentId: "agt_scout",
      channelId: "ch_general",
      initiatedBy: "usr_ana",
    });
    const app = await open("/channel/ch_general", "usr_ana", server);
    const run = await screen.findByRole("region", { name: "Scout at work" });
    const base = { runId: "run_cards", agentId: "agt_scout", channelId: "ch_general", threadId: null };

    await act(async () => {
      server.emit(WS, {
        type: "run.tool_call",
        ...base,
        toolUseId: "tu_qb",
        tool: "query_base",
        detail: "Kilns",
      });
      server.emit(WS, {
        type: "run.tool_result",
        ...base,
        toolUseId: "tu_qb",
        tool: "query_base",
        text: '2 rows match.\n{"id":"r1","parentVersion":1,"values":{"Kiln":"A","Temp":1200}}\n{"id":"r2","values":{"Kiln":\n[…cut]',
        isError: false,
      });
      server.emit(WS, { type: "run.tool_call", ...base, toolUseId: "tu_qb", tool: null });

      server.emit(WS, {
        type: "run.tool_call",
        ...base,
        toolUseId: "tu_cr",
        tool: "code_run",
        detail: "rollup",
      });
      server.emit(WS, {
        type: "run.tool_result",
        ...base,
        toolUseId: "tu_cr",
        tool: "code_run",
        text: 'Result:\n{"avgTemp":1200}\n\nConsole:\n[log] computed average',
        isError: false,
      });
      server.emit(WS, { type: "run.tool_call", ...base, toolUseId: "tu_cr", tool: null });

      server.emit(WS, {
        type: "run.tool_call",
        ...base,
        toolUseId: "tu_sr",
        tool: "search",
        detail: "press",
      });
      server.emit(WS, {
        type: "run.tool_result",
        ...base,
        toolUseId: "tu_sr",
        tool: "search",
        text: "[1] wiki · Press checklist · 2026-11-02 · /workspace/workspace_birchwood/wiki/press-checklist\nClean the rollers.",
        isError: false,
      });
      server.emit(WS, { type: "run.tool_call", ...base, toolUseId: "tu_sr", tool: null });
    });

    const qbCard = await within(run).findByRole("article", { name: "Base query · Kilns" });
    expect(within(qbCard).getByRole("table")).toBeDefined();
    expect(within(qbCard).getByText("1200")).toBeDefined();
    expect(within(qbCard).getByText("Truncated")).toBeDefined();
    // Raw output toggle expands the original text.
    await app.user.click(within(qbCard).getByRole("button", { name: "Raw output" }));
    expect(within(qbCard).getByText(/parentVersion/)).toBeDefined();

    const codeCard = within(run).getByRole("article", { name: "Code run · rollup" });
    expect(within(codeCard).getByText(/"avgTemp": 1200/)).toBeDefined();
    expect(within(codeCard).getByText("computed average")).toBeDefined();

    const searchCard = within(run).getByRole("article", { name: "Workspace search · press" });
    expect(within(searchCard).getByRole("link", { name: "Press checklist" }).getAttribute("href")).toBe(
      "/workspace/workspace_birchwood/wiki/press-checklist",
    );
    expect(within(searchCard).getByText("Clean the rollers.")).toBeDefined();

    // Now test SavedSteps structured cards on a completed answer.
    server.chat.endRun("run_cards", [
      {
        seq: 1,
        kind: "tool_call",
        createdAt: at(-2),
        data: { toolUseId: "tu_s1", name: "query_base", input: {} },
      },
      {
        seq: 2,
        kind: "tool_result",
        createdAt: at(-2),
        data: {
          toolUseId: "tu_s1",
          content: '1 rows match.\n{"id":"r1","parentVersion":1,"values":{"Kiln":"Saved Kiln","Temp":1180}}',
        },
      },
    ]);
    const answer = message({
      id: "msg_cards_done",
      author: { type: "agent", id: "agt_scout" },
      body: "Kiln summary ready.",
      runId: "run_cards",
      meta: { toolSteps: 1 },
    });
    server.state.messages.push(answer);
    await act(async () => {
      server.emit(WS, { type: "run.completed", ...base, status: "done", messageId: answer.id });
      server.emit(WS, { type: "message.posted", message: answer }, "ch_general");
    });
    await app.user.click(await screen.findByRole("button", { name: "Show the step behind this answer" }));
    expect(await screen.findByText("Saved Kiln")).toBeDefined();
  });

  test("realtime message.posted updates channel log with zero redundant listChannelMessages HTTP refetch", async () => {
    const server = newServer();
    server.state.messages.push(message({ id: "msg_init", body: "Initial post" }));
    await open("/channel/ch_general", "usr_ana", server);
    const log = await screen.findByRole("log", { name: "Messages" });
    await within(log).findByText("Initial post");

    // Let initial connection settle before counting.
    await waitFor(() =>
      expect(
        server.calls.filter((call) => call.method === "listChannelMessages").length,
      ).toBeGreaterThanOrEqual(1),
    );
    const callsBefore = server.calls.filter((call) => call.method === "listChannelMessages").length;

    const liveMsg = message({ id: "msg_live_patch", body: "Zero refetch arrival", createdAt: at(1) });
    server.state.messages.push(liveMsg);
    await act(async () => {
      server.emit(WS, { type: "message.posted", message: liveMsg }, "ch_general");
    });

    expect(await within(log).findByText("Zero refetch arrival")).toBeDefined();
    expect(server.calls.filter((call) => call.method === "listChannelMessages").length).toBe(callsBefore);
  });
});
