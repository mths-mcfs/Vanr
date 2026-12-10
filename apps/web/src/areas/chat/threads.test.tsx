// Threads against the fake server: beside a channel and on their own page, following and managing
// them, the list with its groups by day, its choice of which threads and its search, correcting an agent's answer, and the Principal
// Agent's threads (started from its place, listed in the sidebar, lit while at work).
import { describe, expect, test } from "bun:test";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { Message } from "@vanr/contract";
import type { FakeServer } from "../../../dev/fake-server.ts";
import { newServer, renderApp, TEST_NOW } from "../../../test/app.tsx";
import { SEARCH_WAIT_MS } from "./Threads.tsx";

const WS = "workspace_birchwood";
const at = (minutes: number) => new Date(TEST_NOW.getTime() + minutes * 60_000).toISOString();

function message(fields: Partial<Message> & Pick<Message, "id" | "body">): Message {
  return {
    actions: [],
    agentMentionIds: [],
    author: { type: "person", id: "usr_jonas" },
    channelId: "ch_general",
    clientId: null,
    createdAt: at(-10),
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

/** A root by Jonas with one reply by Scout. */
function seedThread(server: FakeServer, record = true) {
  server.state.messages.push(
    message({ id: "msg_root", body: "Which paper for the Hartley cards?", replyCount: 1 }),
    message({
      id: "msg_reply",
      body: "Matte, like last time.",
      author: { type: "agent", id: "agt_scout" },
      threadId: "msg_root",
      createdAt: at(-8),
    }),
  );
  if (record) server.chat.thread("msg_root", "usr_jonas", { title: "Hartley paper" });
}

const open = (path: string, signedInAs = "usr_ana", server = newServer()) =>
  renderApp({ path: `/workspace/${WS}${path}`, server, signedInAs });

describe("a thread beside its channel", () => {
  test("opens from a message, shows the replies, and answers inside the thread", async () => {
    const server = newServer();
    seedThread(server);
    const app = await open("/channel/ch_general", "usr_ana", server);
    const root = await screen.findByRole("article", { name: /Jonas Lind/ });
    await app.user.click(within(root).getByRole("button", { name: "1 reply" }));
    const panel = await screen.findByRole("region", { name: "Thread" });
    expect(app.address()).toContain("thread=msg_root");
    expect(within(panel).getByRole("heading", { name: "Hartley paper" })).toBeDefined();
    expect(await within(panel).findByText("Matte, like last time.")).toBeDefined();
    const field = within(panel).getByRole("textbox", { name: "Reply in the thread" });
    // An agent that already spoke in the thread answers when nobody is mentioned.
    await app.user.type(field, "Thanks");
    expect(within(panel).getByText("Scout will answer")).toBeDefined();
    await app.user.type(field, "{Enter}");
    await waitFor(() =>
      expect(server.calls.find((call) => call.method === "createChannelMessage")?.params.threadId).toBe(
        "msg_root",
      ),
    );
    await app.user.click(within(panel).getByRole("button", { name: "Hide the thread" }));
    expect(screen.queryByRole("region", { name: "Thread" }) === null).toBe(true);
    expect(app.address()).not.toContain("thread=");
  });

  test("a message without a thread record still opens one, and following it makes the record", async () => {
    const server = newServer();
    server.state.messages.push(message({ id: "msg_lone", body: "Kiln B is warm" }));
    const app = await open("/channel/ch_general", "usr_ana", server);
    const item = await screen.findByRole("article", { name: /Jonas Lind/ });
    await app.user.click(within(item).getByRole("button", { name: "Reply in a thread" }));
    const panel = await screen.findByRole("region", { name: "Thread" });
    expect(await within(panel).findByText("No replies yet.")).toBeDefined();
    const follow = within(panel).getByRole("button", { name: "Follow" });
    expect(follow.getAttribute("aria-pressed")).toBe("false");
    await app.user.click(follow);
    expect(await within(panel).findByRole("button", { name: "Following" })).toBeDefined();
    expect(server.chat.threads.some((each) => each.id === "msg_lone")).toBe(true);
    expect(server.chat.followers.get("msg_lone")?.has("usr_ana")).toBe(true);
  });

  test("whoever manages the thread closes and reopens it; anyone else gets no such button", async () => {
    const server = newServer();
    seedThread(server);
    const app = await open("/channel/ch_general?thread=msg_root", "usr_jonas", server);
    const panel = await screen.findByRole("region", { name: "Thread" });
    await app.user.click(await within(panel).findByRole("button", { name: "More about this thread" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Close the thread" }));
    expect(await within(panel).findByText("Closed")).toBeDefined();
    await app.user.click(within(panel).getByRole("button", { name: "More about this thread" }));
    expect(await screen.findByRole("menuitem", { name: "Reopen" })).toBeDefined();
    app.unmount();

    const other = await open("/channel/ch_general?thread=msg_root", "usr_tomas", server);
    const seen = await screen.findByRole("region", { name: "Thread" });
    await within(seen).findByText("Matte, like last time.");
    // Tomas may mute the agent that spoke here, but not close or reopen the thread.
    await other.user.click(within(seen).getByRole("button", { name: "More about this thread" }));
    expect(await screen.findByRole("menuitem", { name: "Mute Scout in this thread" })).toBeDefined();
    expect(screen.queryByRole("menuitem", { name: "Reopen" }) === null).toBe(true);
  });
});

describe("a thread on its own page", () => {
  test("has the way back to the list and into its channel", async () => {
    const server = newServer();
    seedThread(server);
    await open("/threads/msg_root", "usr_ana", server);
    expect(await screen.findByRole("link", { name: "All threads" })).toBeDefined();
    const inChannel = screen.getByRole("link", { name: "Open in #general" });
    expect(inChannel.getAttribute("href")).toBe(`/workspace/${WS}/channel/ch_general?thread=msg_root`);
    expect(await screen.findByText("Matte, like last time.")).toBeDefined();
  });

  test("a thread that isn't there, or isn't readable, answers the same", async () => {
    await open("/threads/msg_nope");
    expect(await screen.findByRole("heading", { name: "There's no thread here" })).toBeDefined();
  });
});

describe("the list of threads", () => {
  test("lists threads with their signals, and searches after a pause", async () => {
    const server = newServer();
    seedThread(server);
    server.chat.thread("msg_other", "usr_ana", {
      title: "Kiln schedule",
      channelId: "ch_general",
      channelName: "general",
      working: true,
      actionNeeded: true,
    });
    const app = await open("/threads", "usr_ana", server);
    const list = await screen.findByRole("list", { name: "Today" });
    expect(within(list).getByRole("link", { name: /^Hartley paper/ })).toBeDefined();
    const kiln = within(list).getByRole("link", { name: /^Kiln schedule/ });
    expect(within(kiln).getByText("Agent at work")).toBeDefined();
    expect(within(kiln).getByText("Needs you")).toBeDefined();
    await app.user.type(screen.getByRole("searchbox", { name: "Search threads" }), "kiln");
    expect(within(list).getByRole("link", { name: /^Hartley paper/ })).toBeDefined();
    await app.advance(SEARCH_WAIT_MS);
    await waitFor(() => expect(screen.queryByRole("link", { name: /^Hartley paper/ }) === null).toBe(true));
    expect(screen.getByRole("link", { name: /^Kiln schedule/ })).toBeDefined();
    expect(server.calls.some((call) => call.method === "listThreads" && call.params.q === "kiln")).toBe(true);
  });

  test("the narrowings go with the view and live in the address, and an empty result says so", async () => {
    const server = newServer();
    seedThread(server);
    const app = await open("/threads", "usr_ana", server);
    await screen.findByRole("region", { name: "Threads" });
    await app.user.click(screen.getByRole("button", { name: "Which threads: All threads" }));
    await app.user.click(await screen.findByRole("menuitemcheckbox", { name: "Mine" }));
    expect(await screen.findByText("No threads here")).toBeDefined();
    expect(app.address()).toContain("mine=1");
    await app.user.click(await screen.findByRole("menuitemradio", { name: "Assignments" }));
    const last = () => server.calls.filter((call) => call.method === "listThreads").at(-1)?.params;
    await waitFor(() => expect(last()?.tab).toBe("assignments"));
    expect(last()?.mine).toBeUndefined();
    await app.user.click(screen.getByRole("button", { name: "Which threads: Assignments" }));
    await screen.findByRole("menuitemradio", { name: "Closed" });
    expect(screen.queryByRole("menuitemcheckbox", { name: "Mine" }) === null).toBe(true);
  });

  test("an empty result leads back to every thread", async () => {
    const server = newServer();
    seedThread(server);
    const app = await open("/threads?view=archived", "usr_ana", server);
    expect(await screen.findByText("No threads here")).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Show all threads" }));
    expect(await screen.findByRole("link", { name: /^Hartley paper/ })).toBeDefined();
    expect(app.address()).not.toContain("view=");
  });

  test("more pages come on demand", async () => {
    const server = newServer();
    for (let i = 0; i < 31; i += 1)
      server.chat.thread(`msg_${i}`, "usr_ana", {
        title: `Thread ${i}`,
        channelId: "ch_general",
        channelName: "general",
      });
    const app = await open("/threads", "usr_ana", server);
    const list = await screen.findByRole("region", { name: "Threads" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(30);
    await app.user.click(screen.getByRole("button", { name: "Show more threads" }));
    await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(31));
    expect(screen.queryByRole("button", { name: "Show more threads" }) === null).toBe(true);
  });

  test("a list that fails offers a retry", async () => {
    const server = newServer();
    server.force("listThreads", { kind: "error", status: 500, code: "internal" }, 8);
    await open("/threads", "usr_ana", server);
    expect(await screen.findByText("Threads didn't load")).toBeDefined();
  });
});

describe("correcting an agent's answer", () => {
  test("sends a correction of at most 4,000 characters", async () => {
    const server = newServer();
    server.state.messages.push(
      message({ id: "msg_wrong", author: { type: "agent", id: "agt_scout" }, body: "Gloss, always." }),
    );
    const app = await open("/channel/ch_general", "usr_ana", server);
    const item = await screen.findByRole("article", { name: /Scout/ });
    await app.user.click(within(item).getByRole("button", { name: "Correct this answer" }));
    const dialog = await screen.findByRole("dialog", { name: "Correct Scout" });
    const send = within(dialog).getByRole("button", { name: "Send correction" });
    expect(send.hasAttribute("disabled")).toBe(true);
    const field = within(dialog).getByRole("textbox", { name: "Your correction" });
    fireEvent.change(field, { target: { value: "x".repeat(4001) } });
    expect(within(dialog).getByText("Keep it to 4,000 characters.")).toBeDefined();
    expect(send.hasAttribute("disabled")).toBe(true);
    await app.user.clear(field);
    await app.user.type(field, "Hartley always takes matte.");
    await app.user.click(send);
    await waitFor(() =>
      expect(server.chat.feedback).toEqual([{ messageId: "msg_wrong", body: "Hartley always takes matte." }]),
    );
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
  });
});

/** A private board-room with a thread: its root and one reply. Íris is in it, then is taken out. */
function seedBoard(server: FakeServer) {
  server.state.channels.push({
    id: "ch_board",
    workspaceId: WS,
    name: "board-room",
    topic: "",
    isGeneral: false,
    visibility: "private",
    budgetPerMonthUsd: null,
    createdAt: at(-60),
    memberIds: ["usr_ana", "usr_iris"],
  });
  server.state.messages.push(
    message({ id: "msg_broot", channelId: "ch_board", body: "Secret pricing", replyCount: 1 }),
    message({
      id: "msg_breply",
      channelId: "ch_board",
      body: "Agreed, quietly",
      threadId: "msg_broot",
      createdAt: at(-9),
    }),
  );
  server.chat.thread("msg_broot", "usr_ana", {
    title: "Secret pricing",
    channelId: "ch_board",
    channelName: "board-room",
  });
  return () => {
    const board = server.state.channels.find((channel) => channel.id === "ch_board");
    if (board !== undefined) board.memberIds = ["usr_ana"];
    server.dropFromChannel("usr_iris", "ch_board");
  };
}

describe("losing a thread's channel", () => {
  test("on the thread's page, nothing of it stays: title, channel, controls", async () => {
    const server = newServer();
    const remove = seedBoard(server);
    await open("/threads/msg_broot", "usr_iris", server);
    expect(await screen.findByText("Agreed, quietly")).toBeDefined();
    await act(async () => remove());
    expect(await screen.findByRole("heading", { name: "There's no thread here" })).toBeDefined();
    expect(screen.queryAllByText(/Secret pricing|board-room|Agreed/).length).toBe(0);
    expect(screen.queryByRole("button", { name: "Follow" }) === null).toBe(true);
  });

  test("beside the channel, the thread leaves the cache too, so its page later draws nothing of it", async () => {
    const server = newServer();
    const remove = seedBoard(server);
    const app = await open("/channel/ch_board?thread=msg_broot", "usr_iris", server);
    expect(await screen.findByText("Agreed, quietly")).toBeDefined();
    await act(async () => remove());
    expect(await screen.findByText("There's no conversation here")).toBeDefined();
    const cachedThreads = () =>
      app.runtime.queryClient
        .getQueryCache()
        .findAll()
        .filter((query) => query.queryKey[2] === "getThread" && query.state.data !== undefined).length;
    expect(cachedThreads()).toBe(0);
    // The server's answer is held back: whatever shows now could only come from the cache.
    server.force("getThread", { kind: "offline" }, 2);
    await act(() => app.runtime.router.navigate({ to: `/workspace/${WS}/threads/msg_broot` }));
    expect(screen.queryAllByText(/Secret pricing|board-room/).length).toBe(0);
  });

  test("a root of another channel never shows in a readable channel's panel", async () => {
    const server = newServer();
    seedBoard(server);
    await open("/channel/ch_general?thread=msg_broot", "usr_tomas", server);
    const panel = await screen.findByRole("region", { name: "Thread" });
    expect(
      await within(panel).findByText("The message that started this thread isn't here anymore."),
    ).toBeDefined();
    expect(screen.queryAllByText(/Secret pricing|Agreed/).length).toBe(0);
  });
});

describe("the thread list holds what it showed", () => {
  const seed31 = () => {
    const server = newServer();
    for (let i = 0; i < 31; i += 1)
      server.chat.thread(`msg_${i}`, "usr_ana", {
        title: `Thread ${i}`,
        channelId: "ch_general",
        channelName: "general",
      });
    return server;
  };

  test("a failed next page keeps the list and says so under it", async () => {
    const server = seed31();
    const app = await open("/threads", "usr_ana", server);
    const list = await screen.findByRole("region", { name: "Threads" });
    server.force("listThreads", { kind: "error", status: 500, code: "internal" }, 8);
    await app.user.click(screen.getByRole("button", { name: "Show more threads" }));
    expect(await screen.findByText(/^Part of the list didn't load:/)).toBeDefined();
    expect(within(list).getAllByRole("listitem")).toHaveLength(30);
    expect(screen.queryByText("Threads didn't load") === null).toBe(true);
  });

  test("a failed refresh keeps the list too", async () => {
    const server = seed31();
    const app = await open("/threads", "usr_ana", server);
    await screen.findByRole("region", { name: "Threads" });
    server.force("listThreads", { kind: "error", status: 500, code: "internal" }, 8);
    await act(async () => {
      await app.runtime.queryClient.refetchQueries({
        predicate: (query) => query.queryKey[2] === "listThreads",
      });
    });
    expect(await screen.findByText(/^Part of the list didn't load:/)).toBeDefined();
    expect(screen.getByRole("region", { name: "Threads" })).toBeDefined();
  });

  test("Closed shows the closed threads and not the open ones", async () => {
    const server = newServer();
    server.chat.thread("msg_open", "usr_ana", {
      title: "Still going",
      channelId: "ch_general",
      channelName: "general",
    });
    server.chat.thread("msg_done", "usr_ana", {
      title: "All wrapped up",
      channelId: "ch_general",
      channelName: "general",
      state: "closed",
    });
    const app = await open("/threads", "usr_ana", server);
    // All holds both (only the archive leaves it), the closed one saying so; Closed holds only it.
    const list = await screen.findByRole("region", { name: "Threads" });
    expect(within(list).getByRole("link", { name: /^Still going/ })).toBeDefined();
    const done = within(list).getByRole("link", { name: /^All wrapped up/ });
    expect(within(done).getByText("Closed")).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Which threads: All threads" }));
    await app.user.click(await screen.findByRole("menuitemradio", { name: "Closed" }));
    await waitFor(() =>
      expect(
        within(screen.getByRole("region", { name: "Threads" })).getByRole("link", {
          name: /^All wrapped up/,
        }),
      ).toBeDefined(),
    );
    expect(screen.queryByRole("link", { name: /^Still going/ }) === null).toBe(true);
    expect(app.address()).toContain("view=closed");
  });
});

describe("a thread with no record yet", () => {
  test("opens beside its channel, without a page of its own to go to", async () => {
    const server = newServer();
    server.state.messages.push(message({ id: "msg_fresh", body: "Anyone checked the kiln?" }));
    await open("/channel/ch_general?thread=msg_fresh", "usr_ana", server);
    const panel = await screen.findByRole("region", { name: "Thread" });
    await within(panel).findByRole("log", { name: "Messages in this thread" });
    expect(within(panel).queryByRole("link", { name: "Open the thread on its own page" }) === null).toBe(
      true,
    );
  });
});

describe("a held-back receipt read by someone else", () => {
  test("names the author instead of saying you", async () => {
    const server = newServer();
    server.state.messages.push(
      message({
        id: "msg_held",
        body: "@scout price it",
        receipts: {
          claimedBy: [],
          handled: [],
          viewedBy: [],
          blocked: [{ agentId: "agt_scout", reason: "audience" }],
        },
      }),
    );
    await open("/channel/ch_general", "usr_tomas", server);
    expect(await screen.findByText("Scout doesn't take requests from Jonas Lind here.")).toBeDefined();
    expect(screen.queryByText("Scout doesn't take requests from you here.") === null).toBe(true);
  });
});

describe("a lost thread, and the next one", () => {
  test("the loss stays with that thread: another opens, and the first loads again once re-added", async () => {
    const server = newServer();
    seedBoard(server);
    seedThread(server);
    const app = await open("/threads/msg_broot", "usr_iris", server);
    expect(await screen.findByText("Agreed, quietly")).toBeDefined();
    const board = server.state.channels.find((channel) => channel.id === "ch_board");
    if (board !== undefined) board.memberIds = ["usr_ana"];
    // The history answers 404 first: the panel finds the loss before anything else does.
    await act(async () => {
      await app.runtime.queryClient.invalidateQueries({
        predicate: (query) => query.queryKey[2] === "listChannelMessages",
      });
    });
    expect(await screen.findByRole("heading", { name: "There's no thread here" })).toBeDefined();
    await act(() => app.runtime.router.navigate({ to: `/workspace/${WS}/threads/msg_root` }));
    expect(await screen.findByText("Matte, like last time.")).toBeDefined();
    if (board !== undefined) board.memberIds = ["usr_ana", "usr_iris"];
    // The thread answers first; the fresh channel list comes only later.
    const later = server.delay("listChannels");
    await act(() => app.runtime.router.navigate({ to: `/workspace/${WS}/threads/msg_broot` }));
    // The thread's answer against the old list: its channel isn't in it, so the page says gone.
    expect(await screen.findByRole("heading", { name: "There's no thread here" })).toBeDefined();
    await act(async () => later.release());
    expect(await screen.findByText("Agreed, quietly")).toBeDefined();
  });

  test("after the loss, the list of threads draws no row of the lost channel, even offline", async () => {
    const server = newServer();
    const remove = seedBoard(server);
    const app = await open("/threads", "usr_iris", server);
    expect(await screen.findByRole("link", { name: /^Secret pricing/ })).toBeDefined();
    await act(() =>
      app.runtime.router.navigate({ to: `/workspace/${WS}/channel/ch_board?thread=msg_broot` }),
    );
    expect(await screen.findByText("Agreed, quietly")).toBeDefined();
    await act(async () => remove());
    expect(await screen.findByText("There's no conversation here")).toBeDefined();
    server.force("listThreads", { kind: "offline" }, 4);
    await act(() => app.runtime.router.navigate({ to: `/workspace/${WS}/threads` }));
    expect(await screen.findByRole("heading", { name: "Threads" })).toBeDefined();
    expect(screen.queryAllByText(/Secret pricing|board-room/).length).toBe(0);
  });
});

describe("what CodeRabbit found on the thread round", () => {
  test("following is each person's own", async () => {
    const server = newServer();
    seedThread(server);
    server.chat.followers.set("msg_root", new Set(["usr_iris"]));
    await open("/channel/ch_general?thread=msg_root", "usr_tomas", server);
    const panel = await screen.findByRole("region", { name: "Thread" });
    expect(await within(panel).findByRole("button", { name: "Follow" })).toBeDefined();
  });

  test("replies far apart keep their own header, even from one author", async () => {
    const server = newServer();
    server.state.messages.push(
      message({ id: "msg_root", body: "Kiln log", replyCount: 2 }),
      message({ id: "msg_a", body: "First look", threadId: "msg_root", createdAt: at(-3 * 24 * 60) }),
      message({ id: "msg_b", body: "Second look", threadId: "msg_root", createdAt: at(-62) }),
      message({ id: "msg_c", body: "Third look", threadId: "msg_root", createdAt: at(-2) }),
    );
    await open("/channel/ch_general?thread=msg_root", "usr_ana", server);
    const panel = await screen.findByRole("region", { name: "Thread" });
    // Days apart, then an hour apart: each keeps its header and its time.
    for (const text of ["Second look", "Third look"]) {
      const item = (await within(panel).findByText(text)).closest("article");
      expect(item?.getAttribute("data-continued") === null).toBe(true);
    }
  });

  test("the panel holds at most a page of replies, live ones pushing the oldest out", async () => {
    const server = newServer();
    server.state.messages.push(message({ id: "msg_root", body: "Kiln log", replyCount: 100 }));
    for (let i = 1; i <= 100; i += 1)
      server.state.messages.push(
        message({ id: `msg_r${i}`, body: `reply ${i}`, threadId: "msg_root", createdAt: at(-200 + i) }),
      );
    await open("/channel/ch_general?thread=msg_root", "usr_ana", server);
    const panel = await screen.findByRole("region", { name: "Thread" });
    await within(panel).findByText("reply 100");
    const fresh = message({ id: "msg_r101", body: "reply 101", threadId: "msg_root", createdAt: at(-1) });
    server.state.messages.push(fresh);
    await act(async () => server.emit(WS, { type: "message.posted", message: fresh }, "ch_general"));
    expect(await within(panel).findByText("reply 101")).toBeDefined();
    expect(within(panel).queryByText("reply 1") === null).toBe(true);
    // The root stays at the top, whatever the cap pushes out.
    const log = within(panel).getByRole("log", { name: "Messages in this thread" });
    expect(within(log).getByText("Kiln log")).toBeDefined();
  });

  test("the search takes no more than the server accepts", async () => {
    const app = await open("/threads");
    const search = await screen.findByRole("searchbox", { name: "Search threads" });
    await app.user.click(search);
    await app.user.paste("k".repeat(250));
    expect((search as HTMLInputElement).value.length).toBe(200);
  });

  test("a person added back opens the thread even when the channel list in cache predates it", async () => {
    const server = newServer();
    seedBoard(server);
    const board = server.state.channels.find((channel) => channel.id === "ch_board");
    if (board !== undefined) board.memberIds = ["usr_ana"];
    // The list is read while the person is out of the channel, then they are added back.
    const app = await open("/channel/ch_general", "usr_iris", server);
    await screen.findByRole("textbox", { name: "Write in #general" });
    if (board !== undefined) board.memberIds = ["usr_ana", "usr_iris"];
    // The thread answers first; the fresh channel list comes only later.
    const later = server.delay("listChannels");
    await act(() => app.runtime.router.navigate({ to: `/workspace/${WS}/threads/msg_broot` }));
    // The thread's answer against the old list: its channel isn't in it, so the page says gone.
    expect(await screen.findByRole("heading", { name: "There's no thread here" })).toBeDefined();
    await act(async () => later.release());
    expect(await screen.findByText("Agreed, quietly")).toBeDefined();
  });

  test("a channel left out of the list keeps the page gone when the thread can't be read again", async () => {
    const server = newServer();
    seedBoard(server);
    const app = await open("/threads/msg_broot", "usr_iris", server);
    expect(await screen.findByText("Agreed, quietly")).toBeDefined();
    // Out of the channel with no word on the socket: only a fresh list tells, and then the thread
    // itself can't be read again.
    const board = server.state.channels.find((channel) => channel.id === "ch_board");
    if (board !== undefined) board.memberIds = ["usr_ana"];
    server.force("getThread", { kind: "offline" }, 20);
    await act(async () => {
      void app.runtime.queryClient.invalidateQueries({
        predicate: (query) => query.queryKey[2] === "listChannels",
      });
    });
    expect(await screen.findByRole("heading", { name: "There's no thread here" })).toBeDefined();
    await waitFor(() =>
      expect(server.calls.filter((call) => call.method === "getThread").length).toBeGreaterThan(1),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(screen.getByRole("heading", { name: "There's no thread here" })).toBeDefined();
    expect(screen.queryByText("This thread didn't load") === null).toBe(true);
    expect(screen.queryAllByText(/Secret pricing|board-room|Agreed/).length).toBe(0);
  });

  test("the count is the thread's, though the panel draws only the latest page", async () => {
    const server = newServer();
    server.state.messages.push(message({ id: "msg_root", body: "Kiln log", replyCount: 102 }));
    for (let i = 1; i <= 102; i += 1)
      server.state.messages.push(
        message({ id: `msg_r${i}`, body: `reply ${i}`, threadId: "msg_root", createdAt: at(-300 + i * 2) }),
      );
    server.chat.thread("msg_root", "usr_jonas", { title: "Kiln log", replyCount: 102 });
    await open("/channel/ch_general?thread=msg_root", "usr_ana", server);
    const panel = await screen.findByRole("region", { name: "Thread" });
    await within(panel).findByText("reply 102");
    expect(within(panel).queryByText("reply 1") === null).toBe(true);
    const log = within(panel).getByRole("log", { name: "Messages in this thread" });
    expect(within(log).getByText("102 replies")).toBeDefined();
    // Said once, between the root and its replies: the head does not repeat it.
    expect(within(panel).getAllByText("102 replies").length).toBe(1);
    expect(within(panel).queryByText("100 replies") === null).toBe(true);
  });

  test("replies close together from one author run on under one header", async () => {
    const server = newServer();
    server.state.messages.push(
      message({ id: "msg_root", body: "Kiln log", replyCount: 3 }),
      message({ id: "msg_a", body: "First look", threadId: "msg_root", createdAt: at(-5) }),
      message({ id: "msg_b", body: "Second look", threadId: "msg_root", createdAt: at(-4) }),
      message({
        id: "msg_c",
        body: "Scout's look",
        author: { type: "agent", id: "agt_scout" },
        threadId: "msg_root",
        createdAt: at(-3),
      }),
    );
    await open("/channel/ch_general?thread=msg_root", "usr_ana", server);
    const panel = await screen.findByRole("region", { name: "Thread" });
    const item = async (text: string) => (await within(panel).findByText(text)).closest("article");
    expect((await item("First look"))?.getAttribute("data-continued") === null).toBe(true);
    expect((await item("Second look"))?.getAttribute("data-continued") === null).toBe(false);
    // Another author starts a header of its own.
    expect((await item("Scout's look"))?.getAttribute("data-continued") === null).toBe(true);
  });
});

describe("a thread's page against a list it can't trust", () => {
  const count = (server: FakeServer, method: string) =>
    server.calls.filter((call) => call.method === method).length;

  test("a stale list that can't be read again shows gone once, without asking again and again", async () => {
    const server = newServer();
    seedBoard(server);
    const board = server.state.channels.find((channel) => channel.id === "ch_board");
    if (board !== undefined) board.memberIds = ["usr_ana"];
    // The list is read while the person is out, then they are added back and the list stops answering.
    const app = await open("/channel/ch_general", "usr_iris", server);
    await screen.findByRole("textbox", { name: "Write in #general" });
    if (board !== undefined) board.memberIds = ["usr_ana", "usr_iris"];
    server.force("listChannels", { kind: "offline" }, 1000);
    const threads = count(server, "getThread");
    const lists = count(server, "listChannels");
    await act(() => app.runtime.router.navigate({ to: `/workspace/${WS}/threads/msg_broot` }));
    expect(await screen.findByRole("heading", { name: "There's no thread here" })).toBeDefined();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 1000)));
    expect(screen.getByRole("heading", { name: "There's no thread here" })).toBeDefined();
    expect(count(server, "getThread") - threads).toBeLessThanOrEqual(3);
    expect(count(server, "listChannels") - lists).toBeLessThanOrEqual(6);
  });

  test("gone while the thread couldn't be read, then added back: the thread opens without a retry", async () => {
    const server = newServer();
    seedBoard(server);
    const app = await open("/threads/msg_broot", "usr_iris", server);
    expect(await screen.findByText("Agreed, quietly")).toBeDefined();
    const board = server.state.channels.find((channel) => channel.id === "ch_board");
    if (board !== undefined) board.memberIds = ["usr_ana"];
    server.force("getThread", { kind: "offline" }, 1000);
    const relist = () =>
      act(async () => {
        void app.runtime.queryClient.invalidateQueries({
          predicate: (query) => query.queryKey[2] === "listChannels",
        });
      });
    await relist();
    expect(await screen.findByRole("heading", { name: "There's no thread here" })).toBeDefined();
    // Every read of the thread has failed by now, retries included.
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(screen.getByRole("heading", { name: "There's no thread here" })).toBeDefined();
    if (board !== undefined) board.memberIds = ["usr_ana", "usr_iris"];
    server.unforce("getThread");
    await relist();
    expect(await screen.findByText("Agreed, quietly")).toBeDefined();
    expect(screen.queryByText("This thread didn't load") === null).toBe(true);
  });

  test("added back while the thread still can't be read: one more read, then the error with its retry", async () => {
    const server = newServer();
    seedBoard(server);
    const app = await open("/threads/msg_broot", "usr_iris", server);
    expect(await screen.findByText("Agreed, quietly")).toBeDefined();
    const board = server.state.channels.find((channel) => channel.id === "ch_board");
    if (board !== undefined) board.memberIds = ["usr_ana"];
    server.force("getThread", { kind: "offline" }, 100_000);
    const relist = () =>
      act(async () => {
        void app.runtime.queryClient.invalidateQueries({
          predicate: (query) => query.queryKey[2] === "listChannels",
        });
      });
    await relist();
    expect(await screen.findByRole("heading", { name: "There's no thread here" })).toBeDefined();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    if (board !== undefined) board.memberIds = ["usr_ana", "usr_iris"];
    const before = count(server, "getThread");
    await relist();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 2000)));
    // The read and its retries, and no more.
    expect(count(server, "getThread") - before).toBeLessThanOrEqual(5);
    expect(screen.getByRole("heading", { name: "This thread didn't load" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Retry" })).toBeDefined();
  }, 15_000);

  const wait = (ms: number) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
  const relistOf = (app: Awaited<ReturnType<typeof open>>) => () =>
    act(async () => {
      void app.runtime.queryClient.invalidateQueries({
        predicate: (query) => query.queryKey[2] === "listChannels",
      });
    });
  const members = (server: FakeServer, ids: string[]) => {
    const board = server.state.channels.find((channel) => channel.id === "ch_board");
    if (board !== undefined) board.memberIds = ids;
  };

  test("refused while out of the list, the thread opens once the list has its channel back", async () => {
    const server = newServer();
    seedBoard(server);
    const app = await open("/threads/msg_broot", "usr_iris", server);
    expect(await screen.findByText("Agreed, quietly")).toBeDefined();
    const relist = relistOf(app);
    // Out: the list leaves the channel out, and the thread read again is refused.
    members(server, ["usr_ana"]);
    await relist();
    expect(await screen.findByRole("heading", { name: "There's no thread here" })).toBeDefined();
    await waitFor(() => expect(count(server, "getThread")).toBeGreaterThan(1));
    await wait(50);
    members(server, ["usr_ana", "usr_iris"]);
    await relist();
    expect(await screen.findByText("Agreed, quietly")).toBeDefined();
  });

  test("refused while its channel is listed, the page stays gone", async () => {
    const server = newServer();
    seedBoard(server);
    const app = await open("/threads/msg_broot", "usr_iris", server);
    expect(await screen.findByText("Agreed, quietly")).toBeDefined();
    server.force("getThread", { kind: "error", status: 403, code: "forbidden" }, 100);
    await act(async () => {
      void app.runtime.queryClient.invalidateQueries({
        predicate: (query) => query.queryKey[2] === "getThread",
      });
    });
    expect(await screen.findByRole("heading", { name: "There's no thread here" })).toBeDefined();
    server.unforce("getThread");
    await relistOf(app)();
    await wait(200);
    expect(screen.getByRole("heading", { name: "There's no thread here" })).toBeDefined();
    expect(screen.queryAllByText(/Secret pricing|Agreed/).length).toBe(0);
  });

  test("a second return to the list reads the thread again too", async () => {
    const server = newServer();
    seedBoard(server);
    const app = await open("/threads/msg_broot", "usr_iris", server);
    expect(await screen.findByText("Agreed, quietly")).toBeDefined();
    const relist = relistOf(app);
    for (const round of [1, 2]) {
      // Out, with every read of the thread failing; then back, with the thread readable again.
      server.force("getThread", { kind: "error", status: 500, code: "internal" }, 100_000);
      members(server, ["usr_ana"]);
      await relist();
      expect(await screen.findByRole("heading", { name: "There's no thread here" })).toBeDefined();
      await wait(300);
      server.unforce("getThread");
      members(server, ["usr_ana", "usr_iris"]);
      await relist();
      expect(await screen.findByText("Agreed, quietly")).toBeDefined();
      expect([round, screen.queryByText("This thread didn't load") === null]).toEqual([round, true]);
    }
  }, 15_000);

  test("a refusal given while out but arriving once the channel is back doesn't keep the page gone", async () => {
    const server = newServer();
    seedBoard(server);
    const app = await open("/threads/msg_broot", "usr_iris", server);
    expect(await screen.findByText("Agreed, quietly")).toBeDefined();
    const relist = relistOf(app);
    // Read while out (refused), but the answer only reaches the page after the list has the channel.
    const late = server.delay("getThread");
    members(server, ["usr_ana"]);
    await relist();
    expect(await screen.findByRole("heading", { name: "There's no thread here" })).toBeDefined();
    await wait(300);
    members(server, ["usr_ana", "usr_iris"]);
    await relist();
    await wait(200);
    await act(async () => late.release());
    expect(await screen.findByText("Agreed, quietly", {}, { timeout: 1500 })).toBeDefined();
  });

  test("a second refusal held in flight while out doesn't keep the page gone either", async () => {
    const server = newServer();
    seedBoard(server);
    const app = await open("/threads/msg_broot", "usr_iris", server);
    expect(await screen.findByText("Agreed, quietly")).toBeDefined();
    const relist = relistOf(app);
    members(server, ["usr_ana"]);
    await relist();
    expect(await screen.findByRole("heading", { name: "There's no thread here" })).toBeDefined();
    await wait(300);
    const late = server.delay("getThread");
    await act(async () => {
      void app.runtime.queryClient.invalidateQueries({
        predicate: (query) => query.queryKey[2] === "getThread",
      });
    });
    await wait(100);
    members(server, ["usr_ana", "usr_iris"]);
    await relist();
    await wait(200);
    await act(async () => late.release());
    expect(await screen.findByText("Agreed, quietly", {}, { timeout: 1500 })).toBeDefined();
  });

  test("replies loaded past the record's count are counted", async () => {
    const server = newServer();
    server.state.messages.push(message({ id: "msg_root", body: "Kiln log", replyCount: 3 }));
    for (let i = 1; i <= 3; i += 1)
      server.state.messages.push(
        message({ id: `msg_r${i}`, body: `reply ${i}`, threadId: "msg_root", createdAt: at(-60 + i * 10) }),
      );
    // The record was read before the last two replies came in.
    server.chat.thread("msg_root", "usr_jonas", { title: "Kiln log", replyCount: 1 });
    await open("/channel/ch_general?thread=msg_root", "usr_ana", server);
    const panel = await screen.findByRole("region", { name: "Thread" });
    await within(panel).findByText("reply 3");
    const log = within(panel).getByRole("log", { name: "Messages in this thread" });
    expect(within(log).getByText("3 replies")).toBeDefined();
  });
});

describe("a thread beside its channel, by what the channel holds", () => {
  test("a thread of another channel lends the panel none of its record", async () => {
    const server = newServer();
    seedBoard(server);
    // Ana reads both channels and started the board's thread; its id is opened beside #general.
    await open("/channel/ch_general?thread=msg_broot", "usr_ana", server);
    const panel = await screen.findByRole("region", { name: "Thread" });
    expect(
      await within(panel).findByText("The message that started this thread isn't here anymore."),
    ).toBeDefined();
    await waitFor(() => expect(server.calls.some((call) => call.method === "getThread")).toBe(true));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(within(panel).queryAllByText(/Secret pricing|board-room/).length).toBe(0);
    expect(within(panel).queryByRole("button", { name: "Follow" }) === null).toBe(true);
    expect(within(panel).queryByRole("button", { name: "Close" }) === null).toBe(true);
  });

  test("an agent's own message with no replies yet: that agent answers, unless another is named", async () => {
    const server = newServer();
    server.state.messages.push(
      message({ id: "msg_aroot", body: "Kiln B finished", author: { type: "agent", id: "agt_scout" } }),
    );
    const app = await open("/channel/ch_general?thread=msg_aroot", "usr_ana", server);
    const panel = await screen.findByRole("region", { name: "Thread" });
    const field = await within(panel).findByRole("textbox", { name: "Reply in the thread" });
    await app.user.type(field, "Thanks");
    expect(within(panel).getByText("Scout will answer")).toBeDefined();
    await app.user.clear(field);
    await app.user.type(field, "@ledger check it");
    expect(within(panel).getByText("Ledger will answer")).toBeDefined();
    expect(within(panel).queryByText("Scout will answer") === null).toBe(true);
  });

  test("the root's count counts too, past what the record says", async () => {
    const server = newServer();
    server.state.messages.push(message({ id: "msg_root", body: "Kiln log", replyCount: 101 }));
    for (let i = 1; i <= 101; i += 1)
      server.state.messages.push(
        message({ id: `msg_r${i}`, body: `reply ${i}`, threadId: "msg_root", createdAt: at(-300 + i * 2) }),
      );
    // The record was read before the last reply came in.
    server.chat.thread("msg_root", "usr_jonas", { title: "Kiln log", replyCount: 100 });
    await open("/channel/ch_general?thread=msg_root", "usr_ana", server);
    const panel = await screen.findByRole("region", { name: "Thread" });
    await within(panel).findByText("reply 101");
    const log = within(panel).getByRole("log", { name: "Messages in this thread" });
    expect(within(log).getByText("101 replies")).toBeDefined();
  });
});

describe("a thread with more replies than its counts say", () => {
  test("past the panel's page, the replies it knows count when the record and the root lag", async () => {
    const server = newServer();
    server.state.messages.push(message({ id: "msg_root", body: "Kiln log", replyCount: 100 }));
    for (let i = 1; i <= 100; i += 1)
      server.state.messages.push(
        message({ id: `msg_r${i}`, body: `reply ${i}`, threadId: "msg_root", createdAt: at(-300 + i * 2) }),
      );
    // The record and the root were both read when the thread had 100 replies.
    server.chat.thread("msg_root", "usr_jonas", { title: "Kiln log", replyCount: 100 });
    await open("/channel/ch_general?thread=msg_root", "usr_ana", server);
    const panel = await screen.findByRole("region", { name: "Thread" });
    await within(panel).findByText("reply 100");
    // Three more arrive live; neither the record nor the root is read again.
    for (let i = 101; i <= 103; i += 1) {
      const fresh = message({
        id: `msg_r${i}`,
        body: `reply ${i}`,
        threadId: "msg_root",
        createdAt: at(-5 + i - 100),
      });
      await act(async () => server.emit(WS, { type: "message.posted", message: fresh }, "ch_general"));
    }
    await within(panel).findByText("reply 103");
    // The panel draws the latest 100; the count is of all 103 it knows.
    expect(within(panel).queryByText("reply 3") === null).toBe(true);
    const log = within(panel).getByRole("log", { name: "Messages in this thread" });
    expect(within(log).getByText("103 replies")).toBeDefined();
  });
});

describe("the thread list after a lost channel", () => {
  test("a first page the loss empties still leads to the next one", async () => {
    const server = newServer();
    seedBoard(server);
    for (let i = 0; i < 30; i += 1)
      server.chat.thread(`msg_b${i}`, "usr_ana", {
        title: `Board ${i}`,
        channelId: "ch_board",
        channelName: "board-room",
      });
    server.chat.thread("msg_g", "usr_jonas", {
      title: "Lunch run",
      channelId: "ch_general",
      channelName: "general",
    });
    const app = await open("/threads", "usr_iris", server);
    const list = await screen.findByRole("region", { name: "Threads" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(30);
    // The board's thread page finds the channel gone and clears it from what the list holds.
    await act(() => app.runtime.router.navigate({ to: `/workspace/${WS}/threads/msg_broot` }));
    expect(await screen.findByText("Agreed, quietly")).toBeDefined();
    const board = server.state.channels.find((channel) => channel.id === "ch_board");
    if (board !== undefined) board.memberIds = ["usr_ana"];
    await act(async () => {
      void app.runtime.queryClient.invalidateQueries({
        predicate: (query) => query.queryKey[2] === "listChannels",
      });
    });
    expect(await screen.findByRole("heading", { name: "There's no thread here" })).toBeDefined();
    // Back on the list, it can't be read again: only what was cleared shows.
    server.force("listThreads", { kind: "offline" }, 100);
    await act(() => app.runtime.router.navigate({ to: `/workspace/${WS}/threads` }));
    expect(await screen.findByRole("heading", { name: "Threads" })).toBeDefined();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(screen.queryAllByText(/Board \d+|Secret pricing/).length).toBe(0);
    expect(screen.queryByText("No threads here") === null).toBe(true);
    server.unforce("listThreads");
    await app.user.click(screen.getByRole("button", { name: "Show more threads" }));
    // The next page is asked for (the fake's cursor is an offset, so it can't stand for what follows).
    await waitFor(() =>
      expect(server.calls.some((call) => call.method === "listThreads" && call.params.cursor === "30")).toBe(
        true,
      ),
    );
  });
});

describe("the Principal Agent's threads", () => {
  const sidebar = () => screen.getByRole("complementary", { name: "Workspace sidebar" });
  const listed = () =>
    within(within(sidebar()).getByRole("region", { name: "Conversations" }))
      .queryAllByRole("link")
      .map((link) => link.textContent);

  test("each first message from the start page opens a thread of its own, and both list in the sidebar, no channel's", async () => {
    const server = newServer();
    seedThread(server);
    const app = await open("/agent", "usr_ana", server);
    const starters = await screen.findByRole("list", { name: "Messages to begin with" });
    expect(
      within(starters)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["Set up a purchasing sector", "Draw a refund process", "Summarize the sectors' week"]);
    // The field says what to ask for; its name says what it does.
    expect(screen.getByRole("textbox", { name: "Start a new thread" }).getAttribute("placeholder")).toBe(
      "Ask Scout: set up a sector, draw a process, ask how the work is going",
    );
    expect(await within(sidebar()).findByText("No threads yet. Start one with the + above.")).toBeDefined();

    await app.user.type(screen.getByRole("textbox", { name: "Start a new thread" }), "Set up support{Enter}");
    const panel = await screen.findByRole("region", { name: "Thread" });
    expect(app.address()).toMatch(new RegExp(`/workspace/${WS}/agent/msg_\\w+$`));
    expect(within(panel).getByRole("heading", { level: 2, name: "Set up support" })).toBeDefined();
    expect(within(panel).getByRole("textbox", { name: "Reply in the thread" })).toBeDefined();
    // No header repeats who the agent is above the thread: the page's heading is the thread's, for screen readers.
    expect(screen.queryByRole("heading", { level: 1, name: "Scout" }) === null).toBe(true);
    expect(screen.getByRole("heading", { level: 1, name: "Set up support" }).className).toBe(
      "vr-visually-hidden",
    );
    await waitFor(() => expect(listed()).toEqual(["Set up support"]));

    await app.user.click(within(sidebar()).getByRole("button", { name: "New conversation" }));
    await app.user.type(
      await screen.findByRole("textbox", { name: "Start a new thread" }),
      "Summarize the week{Enter}",
    );
    await waitFor(() => expect(listed().sort()).toEqual(["Set up support", "Summarize the week"]));
    const started = server.calls.filter((call) => call.method === "createPrincipalThread");
    expect(started.map((call) => call.params.body)).toEqual(["Set up support", "Summarize the week"]);
    // The channel's thread never shows among them.
    expect(listed().includes("Hartley paper")).toBe(false);
    const current = within(sidebar()).getByRole("link", { name: "Summarize the week" });
    expect(current.getAttribute("aria-current")).toBe("page");
  });

  test("a thread is lit in the sidebar while a run works in it", async () => {
    const server = newServer();
    const app = await open("/agent", "usr_ana", server);
    await app.user.type(await screen.findByRole("textbox", { name: "Start a new thread" }), "Busy{Enter}");
    await screen.findByRole("region", { name: "Thread" });
    await app.user.click(within(sidebar()).getByRole("button", { name: "New conversation" }));
    await app.user.type(await screen.findByRole("textbox", { name: "Start a new thread" }), "Idle{Enter}");
    await waitFor(() => expect(listed().sort()).toEqual(["Busy", "Idle"]));
    const busy = server.chat.threads.find((each) => each.openingText === "Busy");
    if (busy === undefined) throw new Error("no thread");
    const run = {
      workspaceId: WS,
      runId: "run_busy",
      agentId: "agt_scout",
      channelId: busy.channelId,
      initiatedBy: "usr_ana",
      threadId: busy.id,
    };
    await act(async () => {
      server.chat.startRun(run);
      server.emit(WS, { type: "run.status_changed", ...run, status: "running" }, busy.channelId);
    });
    const link = (name: string) => within(sidebar()).getByRole("link", { name: new RegExp(`^${name}`) });
    await waitFor(() => expect(link("Busy").textContent).toBe("Busyat work"));
    expect(link("Idle").textContent).toBe("Idle");
    await act(async () => {
      server.chat.endRun("run_busy");
      server.emit(WS, { type: "run.stopped", ...run }, busy.channelId);
    });
    await waitFor(() => expect(link("Busy").textContent).toBe("Busy"));
  });

  test("a thread that didn't start says why, and the retry sends the same message once more", async () => {
    const server = newServer();
    server.force("createPrincipalThread", { kind: "error", status: 500, code: "internal" });
    const app = await open("/agent", "usr_ana", server);
    await app.user.type(await screen.findByRole("textbox", { name: "Start a new thread" }), "Hello{Enter}");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/^The thread didn't start: /);
    await app.user.click(within(alert).getByRole("button", { name: "Retry" }));
    await screen.findByRole("region", { name: "Thread" });
    const sent = server.calls.filter((call) => call.method === "createPrincipalThread");
    expect(sent.length).toBe(2);
    expect(sent[1]?.params.clientId).toBe(sent[0]?.params.clientId);
    expect(server.chat.threads.filter((each) => each.openingText === "Hello").length).toBe(1);
  });

  test("a channel's thread at the Principal Agent's address opens on the threads' own page", async () => {
    const server = newServer();
    seedThread(server);
    const app = await open("/agent/msg_root", "usr_ana", server);
    await waitFor(() => expect(app.address()).toBe(`/workspace/${WS}/threads/msg_root`));
    expect(await screen.findByRole("link", { name: "Open in #general" })).toBeDefined();
  });

  test("a thread that isn't there says so and leads to a new one", async () => {
    await open("/agent/msg_nope");
    expect(await within(screen.getByRole("main")).findByText("There's no thread here")).toBeDefined();
    expect(screen.getByRole("link", { name: "Start a new thread" }).getAttribute("href")).toBe(
      `/workspace/${WS}/agent`,
    );
  });

  test("a workspace with no Principal Agent says so, and its sidebar offers no retry of a list there isn't", async () => {
    const server = newServer();
    for (const agent of server.agents) agent.isPrimary = false;
    await open("/agent", "usr_ana", server);
    expect(await screen.findByText("This workspace has no Principal Agent yet")).toBeDefined();
    await waitFor(() =>
      expect(server.calls.some((call) => call.method === "listPrincipalThreads")).toBe(true),
    );
    const band = within(sidebar()).getByRole("region", { name: "Conversations" });
    await waitFor(() => expect(within(band).queryByText("Threads didn't load.") === null).toBe(true));
    expect(within(band).queryByRole("button", { name: "Retry" }) === null).toBe(true);
  });

  /** Ana's DM with Scout, with one thread in it opened from "Draft a refund process". */
  function seedPrincipalThread(server: FakeServer) {
    server.state.channels.push({
      id: "dm_scout",
      workspaceId: WS,
      name: "dm-scout",
      topic: "",
      isGeneral: false,
      visibility: "private",
      budgetPerMonthUsd: null,
      createdAt: at(-60),
      memberIds: ["usr_ana"],
    });
    server.dms.set(WS, [
      { channelId: "dm_scout", unread: 0, with: { id: "agt_scout", name: "Scout", type: "agent" } },
    ]);
    server.state.messages.push(
      message({
        id: "msg_refund",
        channelId: "dm_scout",
        author: { type: "person", id: "usr_ana" },
        body: "Draft a refund process",
        meta: { spawnsThread: true },
      }),
    );
    return server.chat.thread("msg_refund", "usr_ana", { venue: "dm" });
  }

  const run = {
    runId: "run_refund",
    agentId: "agt_scout",
    channelId: "dm_scout",
    threadId: "msg_refund",
  };

  test("a thread whose run ends without a word goes dark at once, not at the next read", async () => {
    const server = newServer();
    const thread = seedPrincipalThread(server);
    // The server says the thread works, though no run of it was listed yet: it ended before that.
    thread.working = true;
    await open("/agent", "usr_ana", server);
    const link = await within(sidebar()).findByRole("link", { name: /^Draft a refund process/ });
    expect(link.getAttribute("data-working")).toBe("true");
    thread.working = false;
    await act(async () => {
      server.emit(WS, { type: "run.stopped", ...run }, "dm_scout");
      server.emit(WS, { type: "run.idle", ...run }, "dm_scout");
    });
    await waitFor(() => expect(link.getAttribute("data-working")).toBe(null));
    expect(link.textContent).toBe("Draft a refund process");
  });

  test("the start page follows the runs of the threads already there", async () => {
    const server = newServer();
    seedPrincipalThread(server);
    await open("/agent", "usr_ana", server);
    await screen.findByRole("textbox", { name: "Start a new thread" });
    const link = await within(sidebar()).findByRole("link", { name: /^Draft a refund process/ });
    expect(link.getAttribute("data-working")).toBe(null);
    // The run's events go to the conversation's subscribers alone.
    await act(async () => {
      server.chat.startRun({ workspaceId: WS, initiatedBy: "usr_ana", ...run });
      server.emit(WS, { type: "run.status_changed", ...run, status: "running" }, "dm_scout");
    });
    await waitFor(() => expect(link.getAttribute("data-working")).toBe("true"));
  });

  test("a thread started elsewhere shows as soon as its first answer gives it a record", async () => {
    const server = newServer();
    seedPrincipalThread(server);
    server.chat.threads = [];
    await open("/agent", "usr_ana", server);
    await screen.findByRole("textbox", { name: "Start a new thread" });
    expect(await within(sidebar()).findByText("No threads yet. Start one with the + above.")).toBeDefined();
    // A routine's thread: the agent answered, the server made its record and told the conversation.
    server.chat.thread("msg_refund", "usr_ana", { venue: "dm" });
    await act(async () => {
      server.emit(
        WS,
        { type: "thread.info_changed", threadId: "msg_refund", channelId: "dm_scout", replyCount: 1 },
        "dm_scout",
      );
    });
    expect(await within(sidebar()).findByRole("link", { name: "Draft a refund process" })).toBeDefined();
  });

  test("a thread address that is a dot segment is not followed", async () => {
    const app = await open("/dm/agent/agt_scout?thread=..");
    await screen.findByRole("textbox", { name: "Start a new thread" });
    expect(app.address()).toBe(`/workspace/${WS}/agent`);
  });
});
