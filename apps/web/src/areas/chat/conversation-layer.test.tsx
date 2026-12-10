// The conversation layer against the fake server: editing and deleting a message, a queued message sent
// into the run, the composer's attachments and its choice of when a busy agent reads, the "New" line, the
// agent's private draft, the recap's sources, and muting an agent in a thread.
import { describe, expect, test } from "bun:test";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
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

const open = (path: string, signedInAs = "usr_ana", server = newServer()) =>
  renderApp({ path: `/workspace/${WS}${path}`, server, signedInAs });

const post = async (name: RegExp) => {
  const log = await screen.findByRole("log", { name: "Messages" });
  return within(log).findByRole("article", { name });
};

describe("editing and deleting", () => {
  test("the author edits in place without the agent answering again, then deletes it leaving a mark", async () => {
    const server = newServer();
    server.state.messages.push(
      message({ id: "msg_price", author: { type: "person", id: "usr_ana" }, body: "The price is 10" }),
    );
    const app = await open("/channel/ch_general", "usr_ana", server);
    const mine = await post(/Ana Beatriz Souza/);
    await app.user.click(within(mine).getByRole("button", { name: "Edit" }));
    const field = within(mine).getByRole("textbox", { name: "Edit your message" });
    await app.user.clear(field);
    await app.user.type(field, "The price is 12{Enter}");
    expect(await within(mine).findByText("The price is 12")).toBeDefined();
    expect(within(mine).getByText("edited")).toBeDefined();
    const edits = server.calls.filter((call) => call.method === "editMessage");
    expect(edits.map((call) => call.params.body)).toEqual(["The price is 12"]);

    await app.user.click(within(mine).getByRole("button", { name: "Delete" }));
    await app.user.click(await screen.findByRole("button", { name: "Delete" }));
    expect(await within(mine).findByText("This message was deleted.")).toBeDefined();
    expect(within(mine).queryByText("The price is 12") === null).toBe(true);
    // A deleted message offers nothing more to do.
    expect(within(mine).queryByRole("toolbar", { name: "Message actions" }) === null).toBe(true);
  });

  test("someone else's message has no edit, and a plain member can't delete it", async () => {
    const server = newServer();
    server.state.messages.push(message({ id: "msg_jonas", body: "Kiln B runs hot" }));
    server.state.messages.push(
      message({ id: "msg_ana", author: { type: "person", id: "usr_ana" }, body: "Noted", createdAt: at(-4) }),
    );
    await open("/channel/ch_general", "usr_iris", server);
    const jonas = await post(/Jonas Lind/);
    expect(within(jonas).queryByRole("button", { name: "Edit" }) === null).toBe(true);
    expect(within(jonas).queryByRole("button", { name: "Delete" }) === null).toBe(true);
  });

  test("a message deleted elsewhere becomes the mark at once", async () => {
    const server = newServer();
    server.state.messages.push(message({ id: "msg_gone", body: "secret-word" }));
    await open("/channel/ch_general", "usr_ana", server);
    const gone = await post(/Jonas Lind/);
    await act(async () =>
      server.emit(WS, {
        type: "message.deleted",
        messageId: "msg_gone",
        channelId: "ch_general",
        threadId: null,
      }),
    );
    expect(within(gone).getByText("This message was deleted.")).toBeDefined();
    expect(screen.queryByText("secret-word") === null).toBe(true);
    // Its post, still going out when the delete came, arrives after it: the mark stays.
    await act(async () =>
      server.emit(WS, {
        type: "message.posted",
        message: message({ id: "msg_gone", body: "secret-word" }),
      }),
    );
    expect(within(gone).getByText("This message was deleted.")).toBeDefined();
    expect(screen.queryByText("secret-word") === null).toBe(true);
  });
});

describe("the queue", () => {
  test("work that ended inside someone else's private draft stops reading as working, and reads as unfinished", async () => {
    const server = newServer();
    server.state.messages.push(
      message({
        id: "msg_held",
        author: { type: "person", id: "usr_ana" },
        body: "@scout the brake discs?",
        receipts: { claimedBy: ["agt_scout"], handled: [], viewedBy: ["agt_scout"] },
      }),
    );
    await open("/channel/ch_general", "usr_ana", server);
    const held = await post(/Ana Beatriz Souza/);
    expect(within(held).getByText("Scout picked this up")).toBeDefined();
    // The server's receipts now: no longer working, ended unfinished, and no run named.
    const stored = server.state.messages.find((m) => m.id === "msg_held");
    if (stored)
      stored.receipts = { claimedBy: [], handled: [], viewedBy: ["agt_scout"], interruptedBy: ["agt_scout"] };
    await act(async () => {
      server.emit(
        WS,
        {
          type: "message.routed",
          messageId: "msg_held",
          claimedBy: [],
          viewedBy: ["agt_scout"],
          interruptedBy: ["agt_scout"],
        },
        "ch_general",
      );
    });
    await waitFor(() => expect(within(held).queryByText("Scout picked this up") === null).toBe(true));
    expect(within(held).getByText("Scout couldn't answer")).toBeDefined();
  });

  test("a queued message whose handoff failed drops its queue: no Send now next to couldn't answer", async () => {
    const server = newServer();
    server.state.messages.push(
      message({
        id: "msg_cut",
        author: { type: "person", id: "usr_ana" },
        body: "@scout and the rims?",
        receipts: { claimedBy: [], handled: [], viewedBy: ["agt_scout"], queuedBy: ["agt_scout"] },
      }),
    );
    await open("/channel/ch_general", "usr_ana", server);
    const cut = await post(/Ana Beatriz Souza/);
    expect(within(cut).getByRole("button", { name: "Send now" })).toBeDefined();
    await act(async () => {
      server.emit(
        WS,
        {
          type: "message.routed",
          messageId: "msg_cut",
          claimedBy: [],
          viewedBy: ["agt_scout"],
          interruptedBy: ["agt_scout"],
          queuedBy: [],
        },
        "ch_general",
      );
    });
    await waitFor(() => expect(within(cut).getByText("Scout couldn't answer")).toBeDefined());
    expect(within(cut).queryByRole("button", { name: "Send now" }) === null).toBe(true);
  });

  test("a message waiting for the agent's run is sent into it now by its author", async () => {
    const server = newServer();
    server.state.messages.push(
      message({
        id: "msg_wait",
        author: { type: "person", id: "usr_ana" },
        body: "@scout and the tyres?",
        receipts: { claimedBy: [], handled: [], viewedBy: [], queuedBy: ["agt_scout"] },
      }),
    );
    const app = await open("/channel/ch_general", "usr_ana", server);
    const waiting = await post(/Ana Beatriz Souza/);
    expect(within(waiting).getByText("Waits for Scout to finish what it is doing")).toBeDefined();
    await app.user.click(within(waiting).getByRole("button", { name: "Send now" }));
    await waitFor(() =>
      expect(within(waiting).queryByText("Waits for Scout to finish what it is doing") === null).toBe(true),
    );
    expect(server.calls.filter((call) => call.method === "steerMessage")).toHaveLength(1);
  });

  test("with the agent at work, the composer asks when it reads, and the choice goes with the message", async () => {
    const server = newServer();
    server.chat.startRun({
      workspaceId: WS,
      runId: "run_busy",
      agentId: "agt_scout",
      channelId: "ch_general",
      initiatedBy: "usr_ana",
    });
    const app = await open("/channel/ch_general", "usr_ana", server);
    await screen.findByRole("region", { name: "Scout at work" });
    const field = screen.getByRole("textbox", { name: "Write in #general" });
    await app.user.type(field, "hello");
    // Nobody is called: nothing to choose.
    expect(screen.queryByRole("radio") === null).toBe(true);
    await app.user.clear(field);
    await app.user.type(field, "@scout and the tyres? ");
    const when = screen.getByRole("group", { name: "Scout is at work. When should it read this?" });
    const now = within(when).getByRole("radio", { name: "Now, in its current work" });
    expect(now instanceof HTMLInputElement && now.checked).toBe(true);
    await app.user.click(within(when).getByRole("radio", { name: "After it finishes" }));
    await app.user.click(screen.getByRole("button", { name: "Send after it finishes" }));
    await waitFor(() =>
      expect(server.calls.some((call) => call.method === "createChannelMessage")).toBe(true),
    );
    const sent = server.calls.find((call) => call.method === "createChannelMessage");
    expect(sent?.params.delivery).toBe("queue");
  });
});

describe("attachments", () => {
  test("a picked file uploads to the conversation and goes with the message", async () => {
    const server = newServer();
    const app = await open("/channel/ch_general", "usr_ana", server);
    const field = await screen.findByRole("textbox", { name: "Write in #general" });
    expect(screen.getByRole("button", { name: "Attach files" })).toBeDefined();
    const input = document.querySelector<HTMLInputElement>(".chat-composer input[type=file]");
    if (input === null) throw new Error("no file input");
    const file = new File(["kiln readings"], "kiln.txt", { type: "text/plain" });
    await act(async () => {
      fireEvent.change(input, { target: { files: [file] } });
    });
    const strip = await screen.findByRole("list", { name: "Attachments" });
    expect(await within(strip).findByText("Ready")).toBeDefined();
    const started = server.calls.find((call) => call.method === "createFileUpload");
    expect(started?.params.channelId).toBe("ch_general");
    await app.user.type(field, "the log{Enter}");
    await waitFor(() =>
      expect(server.calls.some((call) => call.method === "createChannelMessage")).toBe(true),
    );
    const sent = server.calls.find((call) => call.method === "createChannelMessage");
    expect(Array.isArray(sent?.params.attachments) && sent.params.attachments.length === 1).toBe(true);
    // The strip empties once the message went out.
    await waitFor(() => expect(screen.queryByRole("list", { name: "Attachments" }) === null).toBe(true));
  });

  test("a pasted screenshot is attached instead of pasted as text", async () => {
    await open("/channel/ch_general", "usr_ana");
    const field = await screen.findByRole("textbox", { name: "Write in #general" });
    const shot = new File(["png"], "screenshot.png", { type: "image/png" });
    await act(async () => {
      fireEvent.paste(field, { clipboardData: { files: [shot], types: ["Files"], getData: () => "" } });
    });
    const strip = await screen.findByRole("list", { name: "Attachments" });
    expect(within(strip).getByText("screenshot.png")).toBeDefined();
  });
});

describe("the New line", () => {
  test("marks the first message the person hadn't read", async () => {
    const server = newServer();
    server.state.messages.push(
      // After every message the fake starts with, so they are the newest.
      message({ id: "msg_old", body: "Yesterday's batch is out", createdAt: at(1) }),
      message({ id: "msg_new1", body: "Kiln B runs hot", createdAt: at(2) }),
      message({ id: "msg_new2", body: "Lowering it 20 degrees", createdAt: at(3) }),
    );
    server.state.reads.set("usr_ana:ch_general", "msg_old");
    await open("/channel/ch_general", "usr_ana", server);
    const log = await screen.findByRole("log", { name: "Messages" });
    expect(await within(log).findByText("New messages from here")).toBeDefined();
    const rows = [...log.querySelectorAll("[data-row]")].map((row) => row.getAttribute("data-row"));
    expect(rows.indexOf("new")).toBe(rows.indexOf("msg_new1") - 1);
  });
});

describe("the agent's private draft", () => {
  const draft = (server: FakeServer, forUserId = "usr_ana") =>
    server.chat.addDraft(WS, {
      channelId: "ch_general",
      threadId: null,
      agentId: "agt_scout",
      runId: "run_draft",
      body: "Saturday we open 8 to 12.",
      forUserId,
    });

  test("only its person sees it; posting it edited puts the agent's answer in the channel", async () => {
    const server = newServer();
    draft(server);
    const app = await open("/channel/ch_general", "usr_ana", server);
    const card = await screen.findByRole("region", { name: "Scout's private draft" });
    expect(within(card).getByText("Only you see this")).toBeDefined();
    const field = within(card).getByRole("textbox", { name: "Scout's draft" });
    await app.user.clear(field);
    await app.user.type(field, "Saturday we open 8 to noon.");
    await app.user.click(within(card).getByRole("button", { name: "Post edited" }));
    const answer = await post(/Scout/);
    expect(within(answer).getByText("Saturday we open 8 to noon.")).toBeDefined();
    expect(within(answer).getByText("edited by Ana Beatriz Souza")).toBeDefined();
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Scout's private draft" }) === null).toBe(true),
    );
  });

  test("someone else's draft never shows", async () => {
    const server = newServer();
    draft(server, "usr_jonas");
    await open("/channel/ch_general", "usr_ana", server);
    await screen.findByRole("log", { name: "Messages" });
    await act(async () => {});
    expect(screen.queryByRole("region", { name: "Scout's private draft" }) === null).toBe(true);
  });

  test("discarding it takes it away without posting", async () => {
    const server = newServer();
    draft(server);
    const app = await open("/channel/ch_general", "usr_ana", server);
    const card = await screen.findByRole("region", { name: "Scout's private draft" });
    await app.user.click(within(card).getByRole("button", { name: "Discard" }));
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Scout's private draft" }) === null).toBe(true),
    );
    expect(server.calls.some((call) => call.method === "postDraft")).toBe(false);
  });
});

describe("the recap", () => {
  test("each point cites its message, and a citation takes the person to it", async () => {
    const server = newServer();
    server.state.messages.push(
      message({ id: "msg_supplier", body: "Shall we change the clay supplier?", createdAt: at(-10) }),
    );
    const app = await open("/channel/ch_general", "usr_ana", server);
    await app.user.click(await screen.findByRole("button", { name: "Catch up" }));
    const dialog = await screen.findByRole("dialog", { name: "What happened here" });
    expect(within(dialog).getByText(/Sample recap/)).toBeDefined();
    const cite = await within(dialog).findByRole("button", {
      name: /Shall we change the clay supplier\?/,
    });
    await app.user.click(cite);
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    const row = document.querySelector('[data-row="msg_supplier"]');
    expect(row?.getAttribute("data-flash")).toBe("true");
  });
});

describe("muting an agent in a thread", () => {
  test("whoever is in the thread mutes the agent there and lets it carry on again", async () => {
    const server = newServer();
    server.state.messages.push(
      message({ id: "msg_root", body: "The kiln quote", replyCount: 1 }),
      message({
        id: "msg_reply",
        author: { type: "agent", id: "agt_scout" },
        body: "About 400",
        threadId: "msg_root",
        createdAt: at(-4),
      }),
    );
    const app = await open("/channel/ch_general?thread=msg_root", "usr_ana", server);
    const thread = await screen.findByRole("region", { name: "Thread" });
    await within(thread).findByText("About 400");
    await app.user.click(within(thread).getByRole("button", { name: "More about this thread" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Mute Scout in this thread" }));
    expect(await screen.findByText("Scout answers here only when mentioned.")).toBeDefined();
    // Muted: a message without a mention reaches nobody here.
    const field = within(thread).getByRole("textbox");
    await app.user.type(field, "and with glaze?");
    expect(within(thread).queryByText("Scout will answer") === null).toBe(true);
    await app.user.click(within(thread).getByRole("button", { name: "More about this thread" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Let Scout carry on here" }));
    expect(await within(thread).findByText("Scout will answer")).toBeDefined();
  });
});
