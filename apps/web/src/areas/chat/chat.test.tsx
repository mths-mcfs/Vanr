// The chat area against the fake server: the sidebar's conversations, who sees a private channel,
// writing and retrying, mentions, an agent's run drawn live and stopped, a withdrawn post, and the
// approval card in place.
import { describe, expect, test } from "bun:test";
import { act, screen, waitFor, within } from "@testing-library/react";
import type { Message } from "@vanr/contract";
import type { FakeServer } from "../../../dev/fake-server.ts";
import { newServer, renderApp, TEST_NOW } from "../../../test/app.tsx";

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

/** A private channel Ana and Jonas are in, and Íris is not. */
function addBoard(server: FakeServer, unread = false) {
  server.state.channels.push({
    id: "ch_board",
    workspaceId: WS,
    name: "board-room",
    topic: "Pricing for next year",
    isGeneral: false,
    visibility: "private",
    budgetPerMonthUsd: null,
    createdAt: at(-60),
    memberIds: ["usr_ana", "usr_jonas"],
  });
  if (unread)
    server.state.messages.push(message({ id: "msg_secret", channelId: "ch_board", body: "Raise it 4%" }));
}

const open = (path: string, signedInAs = "usr_ana", server = newServer()) =>
  renderApp({ path: `/workspace/${WS}${path}`, server, signedInAs });

describe("the conversations in the sidebar", () => {
  test("channels and people, with private ones only for their members, and no list of agents", async () => {
    const server = newServer();
    addBoard(server, true);
    server.dms.set(WS, [
      { channelId: "dm_jonas", unread: 2, with: { id: "usr_jonas", name: "Jonas Lind", type: "person" } },
    ]);
    await open("/channel/ch_general", "usr_ana", server);
    const sidebar = await screen.findByRole("complementary");
    expect(await within(sidebar).findByRole("link", { name: /general/ })).toBeDefined();
    const board = within(sidebar).getByRole("link", { name: /board-room/ });
    expect(within(board).getByText("Private, members only")).toBeDefined();
    expect(within(board).getByText("1 unread message")).toBeDefined();
    // The agents have no group here: the Principal Agent has a place of its own.
    expect(within(sidebar).queryByRole("button", { name: /with agents/ }) === null).toBe(true);
    expect(within(sidebar).queryByRole("link", { name: "Scout" }) === null).toBe(true);
    const jonas = within(sidebar).getByRole("link", { name: /Jonas Lind/ });
    expect(within(jonas).getByText("2 unread messages")).toBeDefined();
    // Folding a group keeps its unread count on the heading.
    await act(async () =>
      within(sidebar)
        .getByRole("button", { name: /with people/ })
        .click(),
    );
    expect(within(sidebar).queryByRole("link", { name: /Jonas Lind/ }) === null).toBe(true);
    expect(
      within(sidebar)
        .getByRole("button", { name: /with people/ })
        .getAttribute("aria-expanded"),
    ).toBe("false");
  });

  test("someone outside a private channel sees neither its name nor its unread count", async () => {
    const server = newServer();
    addBoard(server, true);
    await open("/channel/ch_general", "usr_iris", server);
    const sidebar = await screen.findByRole("complementary");
    await within(sidebar).findByRole("link", { name: /general/ });
    expect(within(sidebar).queryByText("board-room") === null).toBe(true);
  });

  test("a private channel's address answers like one that does not exist", async () => {
    const server = newServer();
    addBoard(server, true);
    await open("/channel/ch_board", "usr_iris", server);
    expect(await screen.findByText("There's no conversation here")).toBeDefined();
    expect(screen.queryByText("board-room") === null).toBe(true);
    expect(screen.queryByText("Raise it 4%") === null).toBe(true);
    expect(screen.queryByText("Pricing for next year") === null).toBe(true);
    expect(server.calls.some((call) => call.method === "listChannelMessages")).toBe(false);
  });

  test("a failed list offers a retry", async () => {
    const server = newServer();
    server.force("getDms", { kind: "error", status: 500, code: "internal" }, 8);
    await open("/channel/ch_general", "usr_ana", server);
    const sidebar = await screen.findByRole("complementary");
    expect(await within(sidebar).findByText("Direct messages didn't load.")).toBeDefined();
  });
});

describe("a channel", () => {
  test("shows its header and history, and a post goes out on Enter", async () => {
    const server = newServer();
    server.state.messages.push(message({ id: "msg_hi", body: "Proofs **ready** at noon" }));
    const app = await open("/channel/ch_general", "usr_ana", server);
    const log = await screen.findByRole("log", { name: "Messages" });
    expect(within(log).getByText("ready").tagName).toBe("STRONG");
    expect(screen.getByRole("heading", { name: /general/ })).toBeDefined();
    const field = screen.getByRole("textbox", { name: "Write in #general" });
    await app.user.type(field, "First line{Shift>}{Enter}{/Shift}second line");
    expect((field as HTMLTextAreaElement).value).toBe("First line\nsecond line");
    await app.user.type(field, "{Enter}");
    expect(await within(log).findByText(/second line/)).toBeDefined();
    const sent = server.calls.find((call) => call.method === "createChannelMessage");
    expect(sent?.params.body).toBe("First line\nsecond line");
    expect((field as HTMLTextAreaElement).value).toBe("");
  });

  test("a routine test's opener posted live stays in its thread, out of the feed", async () => {
    const server = newServer();
    await open("/channel/ch_general", "usr_ana", server);
    const log = await screen.findByRole("log", { name: "Messages" });
    const opener = message({
      id: "msg_test",
      body: "Draft-only instruction",
      meta: { routine: { routineId: "rtn_1", name: "Digest", test: true }, spawnsThread: true },
    });
    await act(async () => {
      server.emit(WS, { type: "message.posted", message: opener }, "ch_general");
      server.emit(
        WS,
        { type: "message.posted", message: message({ id: "msg_after", body: "Later post" }) },
        "ch_general",
      );
    });
    expect(await within(log).findByText("Later post")).toBeDefined();
    expect(within(log).queryByText("Draft-only instruction") === null).toBe(true);
  });

  test("an agent's proposal confirmed before it had options still shows its booked time; a reader who isn't in it can't pick", async () => {
    const server = newServer();
    const [sync] = server.work.proposals;
    if (sync !== undefined)
      server.work.proposals.push(
        {
          ...sync,
          id: "prp_old",
          title: "Old booking",
          options: [],
          status: "confirmed",
          chosen: null,
          channelId: "ch_general",
        },
        { ...sync, id: "prp_new", title: "New booking", channelId: "ch_general" },
      );
    await open("/channel/ch_general", "usr_iris", server);
    const log = await screen.findByRole("log", { name: "Messages" });
    await act(async () => {
      for (const id of ["prp_old", "prp_new"])
        server.emit(
          WS,
          {
            type: "message.posted",
            message: message({
              id: `msg_${id}`,
              body: "",
              author: { type: "agent", id: "agt_scout" },
              meta: { calendarProposal: { proposalId: id } },
            }),
          },
          "ch_general",
        );
    });
    const old = within(await within(log).findByRole("article", { name: "Old booking" }));
    expect(old.getByText(/^On the calendar: /)).toBeDefined();
    const fresh = within(await within(log).findByRole("article", { name: "New booking" }));
    expect(fresh.getByText("Only the people invited pick a time.")).toBeDefined();
    expect(fresh.queryByRole("button", { name: /^Pick |Add to calendar/ }) === null).toBe(true);
  });

  test("an admin who reads the conversation decides a proposal as the server lets them; one in a conversation they don't read stays hidden", async () => {
    const server = newServer();
    const [sync] = server.work.proposals;
    if (sync !== undefined)
      server.work.proposals.push(
        { ...sync, id: "prp_open", title: "Open booking", channelId: "ch_general" },
        { ...sync, id: "prp_hidden", title: "Hidden booking", channelId: "ch_ana_only" },
      );
    server.state.channels.push({
      id: "ch_ana_only",
      workspaceId: WS,
      name: "ana-notes",
      topic: "",
      isGeneral: false,
      visibility: "private",
      budgetPerMonthUsd: null,
      createdAt: at(-60),
      memberIds: ["usr_ana"],
    });
    const app = await open("/channel/ch_general", "usr_jonas", server);
    const log = await screen.findByRole("log", { name: "Messages" });
    await act(async () => {
      for (const id of ["prp_open", "prp_hidden"])
        server.emit(
          WS,
          {
            type: "message.posted",
            message: message({
              id: `msg_${id}`,
              body: "",
              author: { type: "agent", id: "agt_scout" },
              meta: { calendarProposal: { proposalId: id } },
            }),
          },
          "ch_general",
        );
    });
    const card = within(await within(log).findByRole("article", { name: "Open booking" }));
    await app.user.click(await card.findByRole("button", { name: /^Pick |Add to calendar/ }));
    expect(await card.findByText(/^On the calendar: /)).toBeDefined();
    expect(server.work.proposals.find((p) => p.id === "prp_open")?.decidedBy).toBe("usr_jonas");
    // The other proposal's card is in a conversation Jonas doesn't read: being an admin doesn't open it.
    expect(await within(log).findByText("The proposal could not be loaded")).toBeDefined();
    expect(within(log).queryByRole("article", { name: "Hidden booking" }) === null).toBe(true);
  });

  test("text that is only spaces is not sent", async () => {
    const app = await open("/channel/ch_general");
    const field = await screen.findByRole("textbox", { name: "Write in #general" });
    await app.user.type(field, "   {Enter}");
    expect(app.server.calls.some((call) => call.method === "createChannelMessage")).toBe(false);
    expect(screen.getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(true);
  });

  test("a post that fails says so and goes out once on retry", async () => {
    const server = newServer();
    server.force("createChannelMessage", { kind: "offline" }, 1);
    const app = await open("/channel/ch_general", "usr_ana", server);
    const field = await screen.findByRole("textbox", { name: "Write in #general" });
    await app.user.type(field, "Kiln is warm{Enter}");
    expect(await screen.findByText("Not sent. It stays here only until you leave this page.")).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Send again" }));
    await waitFor(() =>
      expect(screen.queryByText("Not sent. It stays here only until you leave this page.") === null).toBe(
        true,
      ),
    );
    const posts = server.calls.filter((call) => call.method === "createChannelMessage");
    expect(posts).toHaveLength(2);
    expect(posts[0]?.params.clientId).toBe(posts[1]?.params.clientId);
    expect(server.state.messages.filter((m) => m.body === "Kiln is warm")).toHaveLength(1);
  });

  test("@ offers agents first; Enter puts the handle in and names who will answer", async () => {
    const app = await open("/channel/ch_general");
    const field = await screen.findByRole("textbox", { name: "Write in #general" });
    await app.user.type(field, "ask @sc");
    const list = await screen.findByRole("listbox", { name: "People and agents to mention" });
    const options = within(list).getAllByRole("option");
    expect(options[0]?.textContent).toContain("Scout");
    await app.user.keyboard("{Enter}");
    expect((field as HTMLTextAreaElement).value).toBe("ask @scout ");
    expect(screen.queryByRole("listbox") === null).toBe(true);
    expect(screen.getByText("Scout will answer")).toBeDefined();
    await app.user.type(field, "x @");
    await screen.findByRole("listbox");
    await app.user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox") === null).toBe(true);
  });

  test("the @ button opens the same list, with a space before it when a word is there", async () => {
    const app = await open("/channel/ch_general");
    const field = await screen.findByRole("textbox", { name: "Write in #general" });
    await app.user.type(field, "ask");
    await app.user.click(screen.getByRole("button", { name: "Mention someone" }));
    expect((field as HTMLTextAreaElement).value).toBe("ask @");
    expect(screen.getByRole("listbox", { name: "People and agents to mention" })).toBeDefined();
    expect(document.activeElement === field).toBe(true);
  });

  test("Ctrl+B makes the selection bold and leaves the workspace's list where it is", async () => {
    const app = await open("/channel/ch_general");
    const field = (await screen.findByRole("textbox", { name: "Write in #general" })) as HTMLTextAreaElement;
    await app.user.type(field, "warm kiln");
    field.setSelectionRange(0, 4);
    await app.user.keyboard("{Control>}b{/Control}");
    expect(field.value).toBe("**warm** kiln");
    expect(screen.getByRole("button", { name: "Hide navigation" })).toBeDefined();
  });

  test("the formatting buttons show on demand", async () => {
    const app = await open("/channel/ch_general");
    const field = (await screen.findByRole("textbox", { name: "Write in #general" })) as HTMLTextAreaElement;
    expect(screen.queryByRole("toolbar", { name: "Formatting" }) === null).toBe(true);
    await app.user.click(screen.getByRole("button", { name: "Formatting" }));
    const marks = screen.getByRole("toolbar", { name: "Formatting" });
    await app.user.click(within(marks).getByRole("button", { name: "Italic" }));
    expect(field.value).toBe("__");
  });

  test("the screen's heading names the channel, and its people, pins and settings are above the history", async () => {
    const app = await open("/channel/ch_general");
    const main = await screen.findByRole("main");
    expect(await within(main).findByRole("heading", { level: 1, name: /general/ })).toBeDefined();
    for (const [button, dialog] of [
      [/in the channel$/, "People in #general"],
      ["Pinned", "Pinned messages"],
      ["Settings", "Settings for #general"],
    ] as const) {
      await app.user.click(await within(main).findByRole("button", { name: button }));
      await screen.findByRole("dialog", { name: dialog });
      await app.user.keyboard("{Escape}");
    }
  });

  test("a quote rides along and can be dropped before sending", async () => {
    const server = newServer();
    server.state.messages.push(message({ id: "msg_hi", body: "Proofs at noon" }));
    const app = await open("/channel/ch_general", "usr_ana", server);
    const item = await screen.findByRole("article", { name: /Jonas Lind/ });
    await app.user.click(within(item).getByRole("button", { name: "Quote in your reply" }));
    expect(screen.getByRole("button", { name: "Remove the quote" })).toBeDefined();
    await app.user.type(screen.getByRole("textbox", { name: "Write in #general" }), "On it{Enter}");
    await waitFor(() =>
      expect(server.calls.find((call) => call.method === "createChannelMessage")?.params.replyTo).toBe(
        "msg_hi",
      ),
    );
    expect(screen.queryByRole("button", { name: "Remove the quote" }) === null).toBe(true);
  });

  test("a post an agent's undo withdrew hides its text for everyone", async () => {
    const server = newServer();
    server.state.messages.push(
      message({
        id: "msg_gone",
        author: { type: "agent", id: "agt_scout" },
        body: "Wrong price list",
        meta: { retracted: { actorUserId: "usr_ana", at: at(-1) } },
      }),
    );
    await open("/channel/ch_general", "usr_tomas", server);
    expect(
      await screen.findByText("Withdrawn by Ana Beatriz Souza. Its text is no longer shown."),
    ).toBeDefined();
    expect(screen.queryByText("Wrong price list") === null).toBe(true);
  });

  test("an agent's post carries the face it was given, the same one the agent list shows", async () => {
    const server = newServer();
    const scout = server.agents.find((agent) => agent.id === "agt_scout");
    if (scout !== undefined)
      scout.appearance = { color: "clay", eyes: "happy", adornment: "crown", body: "round" };
    server.state.messages.push(
      message({ id: "msg_face", author: { type: "agent", id: "agt_scout" }, body: "Price list is up" }),
    );
    await open("/channel/ch_general", "usr_tomas", server);
    const post = (await screen.findByText("Price list is up")).closest("article, li");
    await waitFor(() =>
      expect(
        post !== null && post.querySelector('.vr-sigil[data-tone="coral"][data-body="pebble"]') !== null,
      ).toBe(true),
    );
  });

  test("someone reading a public channel they have not joined gets a way in instead of the composer", async () => {
    const server = newServer();
    const design = server.state.channels.find((channel) => channel.id === "ch_design");
    if (design !== undefined) design.memberIds = design.memberIds.filter((id) => id !== "usr_tomas");
    const app = await open("/channel/ch_design", "usr_tomas", server);
    expect(await screen.findByText("You're reading #design. Join to write here.")).toBeDefined();
    expect(screen.queryByRole("textbox", { name: "Write in #design" }) === null).toBe(true);
    await app.user.click(screen.getByRole("button", { name: "Join channel" }));
    expect(await screen.findByRole("textbox", { name: "Write in #design" })).toBeDefined();
  });

  test("the approval a message carries shows as the control center's card", async () => {
    const server = newServer();
    server.state.messages.push(
      message({
        id: "msg_ask",
        author: { type: "agent", id: "agt_scout" },
        body: "",
        meta: { approvalId: "apr_post" },
      }),
    );
    await open("/channel/ch_general", "usr_ana", server);
    expect(await screen.findByRole("article", { name: "Post in #print-queue" })).toBeDefined();
  });

  test("a reaction shows who reacted, and the person's own toggles off", async () => {
    const server = newServer();
    server.state.messages.push(
      message({
        id: "msg_hi",
        body: "Proofs at noon",
        reactions: [{ reaction: "👍", count: 1, userIds: ["usr_ana"], agentIds: [] }],
      }),
    );
    const app = await open("/channel/ch_general", "usr_ana", server);
    const chip = await screen.findByRole("button", { name: "👍 from you" });
    expect(chip.getAttribute("aria-pressed")).toBe("true");
    await app.user.click(chip);
    await waitFor(() =>
      expect(server.calls.some((call) => call.method === "clearMessageReactions")).toBe(true),
    );
  });
});

describe("an agent at work", () => {
  const live = (server: FakeServer, initiatedBy: string | null = "usr_ana") =>
    server.chat.startRun({
      workspaceId: WS,
      runId: "run_live",
      agentId: "agt_scout",
      channelId: "ch_general",
      initiatedBy,
    });
  const base = { runId: "run_live", agentId: "agt_scout", channelId: "ch_general", threadId: null };

  test("streams its text and steps, then gives way to the answer", async () => {
    const server = newServer();
    live(server);
    const app = await open("/channel/ch_general", "usr_ana", server);
    const run = await screen.findByRole("region", { name: "Scout at work" });
    await act(async () => {
      server.emit(WS, { type: "run.text_delta", ...base, seq: 0, text: "Checking the " });
      server.emit(WS, { type: "run.text_delta", ...base, seq: 1, text: "kiln log" });
      // A repeated delta is dropped.
      server.emit(WS, { type: "run.text_delta", ...base, seq: 1, text: "kiln log" });
    });
    expect(within(run).getByText("Checking the kiln log")).toBeDefined();
    await act(async () => {
      server.emit(WS, { type: "run.commentary", ...base, text: "Checking the kiln log" });
      server.emit(WS, {
        type: "run.tool_call",
        ...base,
        toolUseId: "tu_1",
        tool: "remember",
        detail: "Kiln B runs hot",
      });
      server.emit(WS, {
        type: "run.tool_result",
        ...base,
        toolUseId: "tu_1",
        tool: "remember",
        text: "saved mem_1",
        isError: false,
      });
      server.emit(WS, { type: "run.tool_call", ...base, toolUseId: "tu_1", tool: null });
    });
    const row = within(run).getByRole("button", { name: /Scout.*remember.*Kiln B runs hot/ });
    expect(within(run).queryByRole("list", { name: "What Scout did so far" }) === null).toBe(true);
    await app.user.click(row);
    const steps = within(run).getByRole("list", { name: "What Scout did so far" });
    const tool = within(steps).getByRole("button", { name: /remember/ });
    await app.user.click(tool);
    expect(within(run).getByRole("region", { name: "What the tool returned" }).textContent).toBe(
      "saved mem_1",
    );

    server.state.messages.push(
      message({
        id: "msg_answer",
        author: { type: "agent", id: "agt_scout" },
        body: "Saved: Kiln B runs hot",
        runId: "run_live",
      }),
    );
    server.chat.endRun("run_live");
    await act(async () => {
      server.emit(WS, { type: "run.completed", ...base, status: "done", messageId: "msg_answer" });
      server.emit(WS, { type: "message.posted", message: server.state.messages.at(-1) }, "ch_general");
    });
    expect(await screen.findByText("Saved: Kiln B runs hot")).toBeDefined();
    await waitFor(() => expect(screen.queryByRole("region", { name: "Scout at work" }) === null).toBe(true));
  });

  test("a row says how far the plan is, opens into the latest steps, and leads to the whole run", async () => {
    const server = newServer();
    live(server);
    const app = await open("/channel/ch_general", "usr_ana", server);
    const run = await screen.findByRole("region", { name: "Scout at work" });
    expect(within(run).queryByText(/ of /) === null).toBe(true);
    await act(async () => {
      server.emit(WS, {
        type: "run.tool_call",
        ...base,
        toolUseId: "tu_plan",
        tool: "update_plan",
        input: {
          steps: [
            { text: "Read the log", status: "done" },
            { text: "Ask Jonas", status: "canceled" },
            { text: "Write the notice", status: "in_progress" },
          ],
        },
      });
      for (let i = 1; i <= 6; i += 1) {
        const call = { ...base, toolUseId: `tu_${i}`, tool: `tool_${i}` };
        server.emit(WS, { type: "run.tool_call", ...call });
        if (i < 6) server.emit(WS, { type: "run.tool_result", ...call, text: "ok", isError: false });
      }
      server.emit(WS, {
        type: "run.tool_terminal",
        ...base,
        toolUseId: "tu_6",
        offset: 0,
        chunk: "\u001b[32mfirst line\u001b[0m\r\n",
      });
    });
    expect(within(run).getByText("1 of 2")).toBeDefined();
    const row = within(run).getByRole("button", { name: /tool_6/ });
    expect(row.getAttribute("aria-expanded")).toBe("false");
    await app.user.click(row);
    expect(row.getAttribute("aria-expanded")).toBe("true");
    expect(within(run).getByText("Write the notice")).toBeDefined();
    const steps = within(run).getByRole("list", { name: "What Scout did so far" });
    expect(within(steps).getAllByRole("button")).toHaveLength(5);
    expect(within(steps).queryByRole("button", { name: /tool_1/ }) === null).toBe(true);
    expect(within(run).getByText(/earlier step/)).toBeDefined();
    expect(within(run).getByRole("region", { name: "The command's terminal" }).textContent).toBe(
      "first line",
    );
    await app.user.click(within(run).getByRole("button", { name: "View details" }));
    const panel = await screen.findByRole("dialog", { name: "Run" });
    expect(await within(panel).findByRole("button", { name: /tool_1/ })).toBeDefined();
  });

  test("whoever asked may stop it after confirming; someone else gets no stop button", async () => {
    const server = newServer();
    live(server, "usr_iris");
    const iris = await open("/channel/ch_general", "usr_iris", server);
    const run = await screen.findByRole("region", { name: "Scout at work" });
    await iris.user.click(within(run).getByRole("button", { name: "Stop" }));
    await iris.user.click(await screen.findByRole("button", { name: "Stop the run" }));
    await waitFor(() => expect(server.calls.some((call) => call.method === "cancelRun")).toBe(true));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Scout at work" }) === null).toBe(true));
    iris.unmount();

    const other = newServer();
    other.chat.startRun({
      workspaceId: WS,
      runId: "run_2",
      agentId: "agt_scout",
      channelId: "ch_general",
      initiatedBy: "usr_iris",
    });
    await open("/channel/ch_general", "usr_tomas", other);
    const seen = await screen.findByRole("region", { name: "Scout at work" });
    expect(within(seen).queryByRole("button", { name: "Stop" }) === null).toBe(true);
  });

  test("a run that already ended says so when stopped", async () => {
    const server = newServer();
    live(server);
    const app = await open("/channel/ch_general", "usr_ana", server);
    const run = await screen.findByRole("region", { name: "Scout at work" });
    server.chat.endRun("run_live");
    await app.user.click(within(run).getByRole("button", { name: "Stop" }));
    await app.user.click(await screen.findByRole("button", { name: "Stop the run" }));
    expect(await screen.findByText("That run had already finished.")).toBeDefined();
  });

  test("an answer's saved steps open on demand", async () => {
    const server = newServer();
    server.chat.startRun({
      workspaceId: WS,
      runId: "run_old",
      agentId: "agt_scout",
      channelId: "ch_general",
      initiatedBy: null,
    });
    server.chat.endRun("run_old", [
      {
        seq: 1,
        kind: "tool_call",
        createdAt: at(-3),
        data: { toolUseId: "tu_9", name: "search", input: { query: "kiln" } },
      },
      {
        seq: 2,
        kind: "tool_result",
        createdAt: at(-3),
        data: { toolUseId: "tu_9", content: "3 pages", isError: true },
      },
    ]);
    server.state.messages.push(
      message({
        id: "msg_done",
        author: { type: "agent", id: "agt_scout" },
        body: "Found it",
        runId: "run_old",
        meta: { toolSteps: 1 },
      }),
    );
    const app = await open("/channel/ch_general", "usr_ana", server);
    await app.user.click(await screen.findByRole("button", { name: "Show the step behind this answer" }));
    const steps = await screen.findByRole("list", { name: "Steps behind this answer" });
    await app.user.click(within(steps).getByRole("button", { name: /search/ }));
    expect(within(steps).getByRole("region", { name: "What the tool was asked" }).textContent).toContain(
      '"query": "kiln"',
    );
    expect(within(steps).getByRole("region", { name: "What went wrong" }).textContent).toBe("3 pages");
    // No browser tool in the run: its browser steps are never asked for.
    expect(app.server.calls.some((call) => call.method === "listAgentBrowserLog")).toBe(false);
    await app.user.click(screen.getByRole("button", { name: "View details" }));
    expect(await screen.findByRole("dialog", { name: "Run" })).toBeDefined();
  });

  test("a run that used the browser shows its browser steps under the saved ones", async () => {
    const server = newServer();
    server.chat.startRun({
      workspaceId: WS,
      runId: "run_web",
      agentId: "agt_scout",
      channelId: "ch_general",
      initiatedBy: null,
    });
    server.chat.endRun("run_web", [
      {
        seq: 1,
        kind: "tool_call",
        createdAt: at(-3),
        data: { toolUseId: "tu_1", name: "browser_navigate", input: { url: "https://bank.test/" } },
      },
      { seq: 2, kind: "tool_result", createdAt: at(-3), data: { toolUseId: "tu_1", content: "Blocked" } },
    ]);
    server.runnerWork.browserLog.push({
      id: "ble_1",
      action: {},
      agentId: "agt_scout",
      at: at(-3),
      blocked: [{ reason: "sensitive", url: "https://bank.test/" }],
      channelId: "ch_general",
      hasShot: false,
      message: null,
      outcome: "blocked",
      runId: "run_web",
      signals: [],
      tool: "browser_navigate",
      url: "https://bank.test/",
    });
    server.state.messages.push(
      message({
        id: "msg_web",
        author: { type: "agent", id: "agt_scout" },
        body: "The bank needs a person",
        runId: "run_web",
        meta: { toolSteps: 1 },
      }),
    );
    const app = await open("/channel/ch_general", "usr_ana", server);
    await app.user.click(await screen.findByRole("button", { name: "Show the step behind this answer" }));
    const history = await screen.findByRole("region", { name: "Browser steps" });
    expect(await within(history).findByText("Blocked")).toBeDefined();
    expect(within(history).getByText("bank.test")).toBeDefined();
  });
});

describe("direct messages", () => {
  test("opening an agent's address opens its direct message", async () => {
    const app = await open("/dm/agent/agt_ledger");
    expect(await screen.findByRole("heading", { name: "Ledger" })).toBeDefined();
    expect(screen.getByText("Looked after by Ana Beatriz Souza")).toBeDefined();
    const field = screen.getByRole("textbox", { name: "Write a message" });
    await app.user.type(field, "hello");
    expect(screen.getByText("Ledger will answer")).toBeDefined();
    expect(
      app.server.calls.some((call) => call.method === "createDm" && call.params.agentId === "agt_ledger"),
    ).toBe(true);
  });

  test("the Principal Agent's address leads to its own place, and a thread there to that thread", async () => {
    const app = await open("/dm/agent/agt_scout");
    await screen.findByRole("textbox", { name: "Start a new thread" });
    expect(app.address()).toBe(`/workspace/${WS}/agent`);
    app.unmount();
    const inThread = await open("/dm/agent/agt_scout?thread=msg_root");
    await waitFor(() => expect(inThread.address()).toBe(`/workspace/${WS}/agent/msg_root`));
  });

  test("a direct message that can't be opened offers a retry", async () => {
    const server = newServer();
    server.force("createDm", { kind: "error", status: 403, code: "forbidden" }, 8);
    await open("/dm/agent/agt_tally", "usr_tomas", server);
    expect(await screen.findByText("The conversation couldn't be opened")).toBeDefined();
    expect(screen.getByRole("button", { name: "Retry" })).toBeDefined();
  });
});

describe("what CodeRabbit found on the first head", () => {
  test("a message that slides out of the latest page stays once earlier ones were loaded", async () => {
    const server = newServer();
    for (let i = 1; i <= 150; i += 1)
      server.state.messages.push(message({ id: `msg_${i}`, body: `line ${i}`, createdAt: at(-200 + i) }));
    const app = await open("/channel/ch_general", "usr_ana", server);
    await screen.findByText("line 150");
    await app.user.click(screen.getByRole("button", { name: "Show earlier messages" }));
    expect(await screen.findByText("line 1")).toBeDefined();
    server.state.messages.push(message({ id: "msg_151", body: "line 151", createdAt: at(-40) }));
    await act(async () => {
      server.emit(WS, { type: "message.posted", message: server.state.messages.at(-1) }, "ch_general");
    });
    expect(await screen.findByText("line 151")).toBeDefined();
    expect(screen.getByText("line 51")).toBeDefined();
  });

  test("marking read is tried again when the tab comes back after a failure", async () => {
    const server = newServer();
    server.state.messages.push(message({ id: "msg_hi", body: "Proofs at noon" }));
    server.force("markChannelRead", { kind: "error", status: 503, code: "unavailable" }, 1);
    await open("/channel/ch_general", "usr_ana", server);
    const marks = () => server.calls.filter((call) => call.method === "markChannelRead").length;
    await waitFor(() => expect(marks()).toBe(1));
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(marks()).toBe(2));
  });

  test("a direct message opened for the first time shows in the sidebar at once", async () => {
    await open("/dm/person/usr_jonas");
    const sidebar = await screen.findByRole("complementary");
    expect(await within(sidebar).findByRole("link", { name: /Jonas Lind/ })).toBeDefined();
  });

  test("Escape held down does not stop a run; two presses do", async () => {
    const server = newServer();
    server.chat.startRun({
      workspaceId: WS,
      runId: "run_esc",
      agentId: "agt_scout",
      channelId: "ch_general",
      initiatedBy: "usr_ana",
    });
    await open("/channel/ch_general", "usr_ana", server);
    await screen.findByRole("region", { name: "Scout at work" });
    const field = screen.getByRole("textbox", { name: "Write in #general" });
    const press = (repeat: boolean) =>
      act(async () => {
        field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, repeat }));
      });
    const cancels = () => server.calls.filter((call) => call.method === "cancelRun").length;
    await press(false);
    await press(true);
    expect(cancels()).toBe(0);
    await press(false);
    await waitFor(() => expect(cancels()).toBe(1));
  });
});
