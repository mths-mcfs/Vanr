// The conversation layer through the real routes and runtime (the engine's fake model): edit and delete, when the
// agent speaks (reply modes, the no-@ triage, muting in a thread), the queue and "send now", the 👀 ack, the activity
// contract for whoever joins mid-run, the recap with sources, and the agent's private draft, whose run stays the
// requester's until the posted message exists (a slow and a failed post included).
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { ActiveRun, Message, Recap, ReplyDraft, Run, ThreadInfo } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { ModelError } from "@vanr/engine/models/types";
import { and, eq, inArray, sql } from "drizzle-orm";
import { resumePost, resumeUnsettledAgentPosts } from "../src/messages";
import { notifyForMessage } from "../src/notify-sources";
import { TRIAGE_SYSTEM } from "../src/runtime/triage";
import type { RunningServer } from "../src/server";
import {
  isEvent,
  type RealtimeFrame,
  SERVER_TEST_MS,
  settle,
  signedIn,
  startTestServer,
  TestSocket,
  waitFor,
} from "./harness";
import { gate, wrapQuery } from "./lock-double";
import { addToChannel, call, seedAgent, ws } from "./route-calls";
import { memberOf, type Person, seedChannel, seedWorkspace } from "./seed";

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(() => server?.stop(), SERVER_TEST_MS);

/** What a test holds (a gate, a patched method) is let go after it, passed or failed: nothing waits forever. */
const holds: (() => void)[] = [];
afterEach(() => {
  for (const release of holds.splice(0)) release();
});

/**
 * Patches `target[key]` to wait on a gate before running the original, once (`once`) or until released; `begun`
 * resolves when a call waits. The original comes back on release, and after the test anyway.
 */
function gateMethod(target: object, key: string, once = false) {
  type Fn = (...args: unknown[]) => unknown;
  const holder = target as Record<string, Fn>;
  const original = holder[key] as Fn;
  let open = () => {};
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  let started = () => {};
  const begun = new Promise<void>((resolve) => {
    started = resolve;
  });
  holder[key] = async (...args: unknown[]) => {
    if (once) holder[key] = original;
    started();
    await gate;
    return original.apply(target, args);
  };
  const release = () => {
    if (holder[key] !== original && !once) holder[key] = original;
    open();
  };
  holds.push(() => {
    holder[key] = original;
    open();
  });
  return { begun, release };
}

/**
 * Holds every model call until `release`; `begun` resolves once one waits. A run stays open on this gate rather than
 * on a delay, so what the test sends meanwhile meets a live run.
 */
function holdModel() {
  const opts = server.runtime["opts"];
  const providerFor = opts.providerFor;
  let open = () => {};
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  let started = () => {};
  const begun = new Promise<void>((resolve) => {
    started = resolve;
  });
  opts.providerFor = async (agent) => {
    const provider = await providerFor(agent);
    if ("error" in provider) return provider;
    return {
      kind: provider.kind,
      stream: (req) =>
        (async function* () {
          started();
          await gate;
          yield* provider.stream(req);
        })(),
    };
  };
  const release = () => {
    opts.providerFor = providerFor;
    open();
  };
  holds.push(release);
  return { begun, release };
}

/** Holds each of the next `count` model calls apart: call `i` waits until `calls[i].release()`. */
function holdModelCalls(count: number) {
  const opts = server.runtime["opts"];
  const providerFor = opts.providerFor;
  const calls = Array.from({ length: count }, () => {
    let open = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let started = () => {};
    const begun = new Promise<void>((resolve) => {
      started = resolve;
    });
    return { gate, begun, started, release: () => open() };
  });
  let made = 0;
  opts.providerFor = async (agent) => {
    const provider = await providerFor(agent);
    if ("error" in provider) return provider;
    return {
      kind: provider.kind,
      stream: (req) =>
        (async function* () {
          const call = calls[made++];
          if (call) {
            call.started();
            await call.gate;
          }
          yield* provider.stream(req);
        })(),
    };
  };
  holds.push(() => {
    opts.providerFor = providerFor;
    for (const c of calls) c.release();
  });
  return calls;
}

let n = 0;
const email = (who: string) => `${who}${++n}@conversation.test`;
const done = () => settle(server);

/** A workspace with Ana (owner), Beto (member) and the agent Lia in #general. */
async function team() {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, ana, "Garage");
  const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
  const lia = await seedAgent(server, workspaceId, ana, `lia${n}`, [general]);
  return { workspaceId, w: ws(workspaceId), general, ana, beto, lia };
}

async function ok<T>(p: Promise<{ status: number; body: unknown }>): Promise<T> {
  const res = await p;
  if (res.status >= 300) throw new Error(`HTTP ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body as T;
}

const post = (who: Person, w: string, channelId: string, body: Record<string, unknown>) =>
  ok<Message>(call(who, "POST", `${w}/channels/${channelId}/messages`, body));
const list = async (who: Person, w: string, channelId: string, threadId?: string) =>
  (
    await ok<{ messages: Message[] }>(
      call(who, "GET", `${w}/channels/${channelId}/messages${threadId ? `?threadId=${threadId}` : ""}`),
    )
  ).messages;
const runsOf = async (who: Person, w: string, agentId: string) =>
  (await ok<{ runs: Run[] }>(call(who, "GET", `${w}/runs?agentId=${agentId}`))).runs;
const agentLines = async (who: Person, w: string, channelId: string, threadId?: string) =>
  (await list(who, w, channelId, threadId)).filter((m) => m.author.type === "agent");
const setChannels = (who: Person, w: string, agentId: string, channels: object[]) =>
  ok(call(who, "PUT", `${w}/agents/${agentId}/channels`, { channels }));
const drafts = async (who: Person, w: string, channelId: string) =>
  (await ok<{ drafts: ReplyDraft[] }>(call(who, "GET", `${w}/channels/${channelId}/drafts`))).drafts;
const eventFor = (
  s: TestSocket,
  type: string,
  match: (e: RealtimeFrame) => boolean = () => true,
  timeoutMs?: number,
) => s.next((f) => isEvent(f, type) && match(f.event), timeoutMs).then((f) => f.event as RealtimeFrame);
const started = (s: TestSocket, messageId: string, agentId?: string) =>
  eventFor(
    s,
    "run.status_changed",
    (e) => e.sourceMessageId === messageId && e.status === "running" && (!agentId || e.agentId === agentId),
    8000,
  );

/**
 * The next `times` "unread" announcements to `userId` throw: a post's message is written and its effects fail
 * midway. `failed()` counts the throws so far.
 */
function failUnread(userId: string, times = 1) {
  const { hub } = server.deps;
  const toUser = hub.toUser;
  let failures = 0;
  const restore = () => {
    hub.toUser = toUser;
  };
  hub.toUser = (...args: Parameters<typeof toUser>) => {
    if (args[2].type !== "channel.unread" || args[1] !== userId) return toUser.apply(hub, args);
    if (++failures >= times) restore();
    throw new Error("effects down");
  };
  holds.push(restore);
  return { failed: () => failures };
}

/** The next "deleted" announcement to a channel throws: the delete is written and what follows it fails. */
function failNextDeleteAnnouncement() {
  const { hub } = server.deps;
  const toChannel = hub.toChannel;
  const restore = () => {
    hub.toChannel = toChannel;
  };
  hub.toChannel = (...args: Parameters<typeof toChannel>) => {
    if (args[1].type !== "message.deleted") return toChannel.apply(hub, args);
    restore();
    throw new Error("announce down");
  };
  holds.push(restore);
}

/** The next insert into `table` throws (the database fails for that one write); `skip` lets that many through first. */
async function failNextInsert<T>(table: object, body: () => Promise<T>, skip = 0): Promise<T> {
  const { db } = server.deps;
  const insert = db.insert;
  let left = skip;
  db.insert = ((target: Parameters<typeof insert>[0]) => {
    if (target !== table || left-- > 0) return insert.call(db, target);
    db.insert = insert;
    throw new Error("database down");
  }) as typeof insert;
  try {
    return await body();
  } finally {
    db.insert = insert;
  }
}

/** The next database transaction throws before it starts (the database fails for that one write). */
async function failNextTransaction<T>(body: () => Promise<T>): Promise<T> {
  const { db } = server.deps;
  const transaction = db.transaction;
  db.transaction = (async () => {
    db.transaction = transaction;
    throw new Error("database down");
  }) as typeof transaction;
  try {
    return await body();
  } finally {
    db.transaction = transaction;
  }
}

/** Holds the next database transaction until `release`; `begun` resolves when it is waiting. */
const holdNextTransaction = () => gateMethod(server.deps.db, "transaction", true);

/**
 * Holds the next database transaction that code in `file` opens (after letting `skip` of them through) until
 * `release`; `begun` resolves when it waits.
 */
function holdTransactionFrom(file: string, skip = 0) {
  const { db } = server.deps;
  const transaction = db.transaction;
  let open = () => {};
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  let started = () => {};
  const begun = new Promise<void>((resolve) => {
    started = resolve;
  });
  db.transaction = ((...args: Parameters<typeof transaction>) => {
    if (!new Error().stack?.includes(file) || skip-- > 0) return transaction.apply(db, args);
    db.transaction = transaction;
    started();
    return gate.then(() => transaction.apply(db, args));
  }) as typeof transaction;
  const release = () => {
    db.transaction = transaction;
    open();
  };
  holds.push(release);
  return { begun, release };
}

/**
 * The database where the `n`th read of a message row (in a transaction or not) holds until `release`, after its
 * result came back; `begun` resolves when it holds.
 */
function holdMessageRead(n: number) {
  const held = gate();
  const release = gate();
  let reads = 0;
  // biome-ignore lint/suspicious/noExplicitAny: the double wraps drizzle's builders, whatever their type
  const done = async (q: any) => {
    if (!q.toSQL().sql.includes('from "messages"') || ++reads !== n) return;
    held.open();
    await release.opened;
  };
  const tap = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(t, p) {
        const value = Reflect.get(t, p, t);
        if (typeof value !== "function") return value;
        if (p === "select") return (...args: unknown[]) => wrapQuery(value.apply(t, args), done);
        if (p === "transaction")
          return (fn: (tx: object) => unknown, ...rest: unknown[]) =>
            value.call(t, (tx: object) => fn(tap(tx)), ...rest);
        return value.bind(t);
      },
    });
  holds.push(release.open);
  return { db: tap(server.deps.db) as Db, begun: held.opened, release: release.open };
}

/**
 * Holds every call of the runtime's `triage` (before it reads the message) or `classify` (the model's call, after
 * that read) until `release`; `begun` resolves when the first one is waiting.
 */
const holdTriage = (step: "triage" | "classify" = "triage") => gateMethod(server.runtime, step);

describe("edit and delete", () => {
  test(
    "editing changes the text without calling the agent again; only the author edits",
    async () => {
      const { workspaceId, w, general, ana, beto, lia } = await team();
      const socket = await TestSocket.open(beto.browser, workspaceId);
      await socket.subscribe(general);
      const asked = await post(ana, w, general, {
        body: `@${lia.handle} what time on Saturday?`,
        clientId: "e1",
      });
      await done();
      expect(await runsOf(ana, w, lia.id)).toHaveLength(1);

      const edited = await ok<Message>(
        call(ana, "PATCH", `${w}/messages/${asked.id}`, { body: `@${lia.handle} what time on Sunday?` }),
      );
      expect(edited).toMatchObject({ body: `@${lia.handle} what time on Sunday?`, deletedAt: null });
      expect(edited.editedAt).not.toBeNull();
      const ev = await eventFor(socket, "message.updated", (e) => (e.message as Message).id === asked.id);
      expect(ev.message).toMatchObject({ body: `@${lia.handle} what time on Sunday?` });
      await done();
      // No new run and no new answer: an edit doesn't run again.
      expect(await runsOf(ana, w, lia.id)).toHaveLength(1);
      expect(await agentLines(ana, w, general)).toHaveLength(1);

      // Beto doesn't edit Ana's message; nobody edits the agent's answer.
      expect((await call(beto, "PATCH", `${w}/messages/${asked.id}`, { body: "other" })).status).toBe(403);
      const [reply] = await agentLines(ana, w, general);
      expect((await call(ana, "PATCH", `${w}/messages/${reply?.id}`, { body: "swapped" })).status).toBe(403);
      // Empty text without a file: 400.
      expect((await call(ana, "PATCH", `${w}/messages/${asked.id}`, { body: "   " })).status).toBe(400);
      socket.close();
    },
    SERVER_TEST_MS,
  );

  test(
    "a deleted message's text leaves a reply's quote and the mention notice",
    async () => {
      const { workspaceId, w, general, ana, beto } = await team();
      const socket = await TestSocket.open(beto.browser, workspaceId);
      await socket.subscribe(general);
      const [member] = await server.deps.db
        .select({ handle: schema.members.handle })
        .from(schema.members)
        .where(and(eq(schema.members.workspaceId, workspaceId), eq(schema.members.userId, beto.user.id)));
      const secret = await post(ana, w, general, {
        body: `@${member?.handle} the vault code is SECRET-4242`,
        clientId: "q1",
      });
      const reply = await post(beto, w, general, { body: "noted", clientId: "q2", replyTo: secret.id });
      expect(JSON.stringify(reply.meta.replyTo)).toContain("SECRET-4242");
      await done();
      const notices = () =>
        server.deps.db
          .select()
          .from(schema.notifications)
          .where(eq(schema.notifications.workspaceId, workspaceId));
      expect(JSON.stringify(await notices())).toContain("SECRET-4242");

      expect((await call(ana, "DELETE", `${w}/messages/${secret.id}`)).status).toBe(204);
      const shown = (await list(beto, w, general)).find((m) => m.id === reply.id);
      expect(JSON.stringify(shown)).not.toContain("SECRET-4242");
      expect(JSON.stringify(await notices())).not.toContain("SECRET-4242");
      // The quoting reply goes out again without the excerpt.
      await eventFor(
        socket,
        "message.posted",
        (e) => (e.message as Message).id === reply.id && (e.message as Message).meta.replyTo?.excerpt === "",
      );
      socket.close();
    },
    SERVER_TEST_MS,
  );

  test(
    "a post deleted before its mention notice is written leaves no notice of its text",
    async () => {
      const { workspaceId, w, general, ana, beto } = await team();
      const socket = await TestSocket.open(beto.browser, workspaceId);
      const [member] = await server.deps.db
        .select({ handle: schema.members.handle })
        .from(schema.members)
        .where(and(eq(schema.members.workspaceId, workspaceId), eq(schema.members.userId, beto.user.id)));
      // The author sees the post and deletes it while the notice is still on its way.
      const hold = holdTransactionFrom("notifications.ts");
      const posting = post(ana, w, general, {
        body: `@${member?.handle} the code is SECRET-188B`,
        clientId: "dn1",
      });
      await hold.begun;
      const [said] = await server.deps.db
        .select({ id: schema.messages.id })
        .from(schema.messages)
        .where(and(eq(schema.messages.channelId, general), eq(schema.messages.clientId, "dn1")));
      expect((await call(ana, "DELETE", `${w}/messages/${said?.id}`)).status).toBe(204);
      hold.release();
      await posting;
      const notices = await server.deps.db
        .select()
        .from(schema.notifications)
        .where(eq(schema.notifications.workspaceId, workspaceId));
      expect(JSON.stringify(notices)).not.toContain("SECRET-188B");
      // Frames come in order: once a later notice arrives, any the post sent has arrived before it.
      await post(ana, w, general, { body: `@${member?.handle} next topic`, clientId: "dn2" });
      await eventFor(socket, "notification.shown", (e) => JSON.stringify(e).includes("next topic"));
      expect(JSON.stringify(socket.frames)).not.toContain("SECRET-188B");
      socket.close();
    },
    SERVER_TEST_MS,
  );

  test(
    "a post deleted before it goes out reaches no one: no message and no notice with its text",
    async () => {
      const { workspaceId, w, general, ana, beto } = await team();
      const socket = await TestSocket.open(beto.browser, workspaceId);
      await socket.subscribe(general);
      const [member] = await server.deps.db
        .select({ handle: schema.members.handle })
        .from(schema.members)
        .where(and(eq(schema.members.workspaceId, workspaceId), eq(schema.members.userId, beto.user.id)));
      // The post is written and held before its broadcast (at its search entry); the delete lands meanwhile.
      const hold = holdTransactionFrom("search-index.ts");
      const posting = post(ana, w, general, {
        body: `@${member?.handle} the code is SECRET-188A`,
        clientId: "da1",
      });
      await hold.begun;
      const [said] = await server.deps.db
        .select({ id: schema.messages.id })
        .from(schema.messages)
        .where(and(eq(schema.messages.channelId, general), eq(schema.messages.clientId, "da1")));
      expect((await call(ana, "DELETE", `${w}/messages/${said?.id}`)).status).toBe(204);
      await eventFor(socket, "message.deleted", (e) => e.messageId === said?.id);
      hold.release();
      await posting;
      const later = await post(ana, w, general, { body: "next topic", clientId: "da2" });
      await eventFor(socket, "message.posted", (e) => (e.message as Message).id === later.id);
      expect(JSON.stringify(socket.frames)).not.toContain("SECRET-188A");
      const notices = await server.deps.db
        .select()
        .from(schema.notifications)
        .where(eq(schema.notifications.workspaceId, workspaceId));
      expect(JSON.stringify(notices)).not.toContain("SECRET-188A");
      socket.close();
    },
    SERVER_TEST_MS,
  );

  test(
    "a refused edit joins no one to the channel",
    async () => {
      const { workspaceId, w, ana, beto } = await team();
      const town = await seedChannel(server, workspaceId, { name: `town${n}`, members: [ana] });
      const said = await post(ana, w, town, { body: "the market opens at nine", clientId: "j1" });
      expect((await call(beto, "PATCH", `${w}/messages/${said.id}`, { body: "other" })).status).toBe(403);
      const joined = await server.deps.db
        .select()
        .from(schema.channelMemberships)
        .where(
          and(
            eq(schema.channelMemberships.channelId, town),
            eq(schema.channelMemberships.memberId, beto.user.id),
          ),
        );
      expect(joined).toHaveLength(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "a delete that lands between a post's last read and its send waits until the post went out",
    async () => {
      const { workspaceId, w, general, ana, beto } = await team();
      const socket = await TestSocket.open(beto.browser, workspaceId);
      await socket.subscribe(general);
      const said = await post(ana, w, general, { body: "the code is SECRET-188W", clientId: "dw1" });
      await done();
      // Its effects left pending, as after a first request that fell midway: a resume sends it.
      const [row] = await server.deps.db
        .update(schema.messages)
        .set({ effectsPending: true })
        .where(eq(schema.messages.id, said.id))
        .returning();
      const [channel] = await server.deps.db
        .select()
        .from(schema.channels)
        .where(eq(schema.channels.id, general));
      if (!row || !channel) throw new Error("missing rows");
      // The resume's second read of the post (its search entry's is the first) has come back, before the send.
      const read = holdMessageRead(2);
      const resuming = resumePost({ ...server.deps, db: read.db }, row, channel);
      await read.begun;
      const deleting = call(ana, "DELETE", `${w}/messages/${said.id}`);
      await Promise.race([deleting, Bun.sleep(300)]);
      read.release();
      await resuming;
      expect((await deleting).status).toBe(204);
      const later = await post(ana, w, general, { body: "next topic", clientId: "dw2" });
      await eventFor(socket, "message.posted", (e) => (e.message as Message).id === later.id);
      const seen = socket.frames.flatMap((f) => {
        if (isEvent(f, "message.deleted") && f.event.messageId === said.id) return ["deleted"];
        const message = isEvent(f, "message.posted") ? (f.event.message as Message) : null;
        return message?.id === said.id ? [message.body ? "posted:text" : "posted:mark"] : [];
      });
      // The first send (before the resume) and the resume's both come before the delete.
      expect(seen.slice(-2)).toEqual(["deleted", "posted:mark"]);
      expect(seen.lastIndexOf("posted:text")).toBeLessThan(seen.indexOf("deleted"));
      expect(seen.filter((x) => x === "posted:text")).toHaveLength(2);
      socket.close();
    },
    SERVER_TEST_MS,
  );

  /** The quote excerpts of `id`'s live posts that reached `socket` after `quoted`'s delete, once a later post did. */
  const quotesAfterDelete = async (
    socket: TestSocket,
    { quoted, id, by, w, channel }: { quoted: string; id: string; by: Person; w: string; channel: string },
  ) => {
    const later = await post(by, w, channel, { body: "next topic", clientId: `later-${id}` });
    await eventFor(socket, "message.posted", (e) => (e.message as Message).id === later.id);
    return socket.frames
      .slice(socket.frames.findIndex((f) => isEvent(f, "message.deleted") && f.event.messageId === quoted))
      .flatMap((f) => {
        const message = isEvent(f, "message.posted") ? (f.event.message as Message) : null;
        return message?.id === id ? [message.meta.replyTo?.excerpt] : [];
      });
  };

  test(
    "a reply whose quoted message is deleted while the reply goes out carries no quoted text, in its answer too",
    async () => {
      const { workspaceId, w, general, ana, beto } = await team();
      const socket = await TestSocket.open(beto.browser, workspaceId);
      await socket.subscribe(general);
      const said = await post(ana, w, general, { body: "the code is SECRET-Q682A", clientId: "qa1" });
      await done();
      // The reply has copied the quote and is in the table; its send waits behind its search entry.
      const hold = holdTransactionFrom("search-index.ts");
      const replying = post(beto, w, general, { body: "agreed", clientId: "qa2", replyTo: said.id });
      await hold.begun;
      expect((await call(ana, "DELETE", `${w}/messages/${said.id}`)).status).toBe(204);
      hold.release();
      const reply = await replying;
      expect(reply.meta.replyTo?.excerpt).toBe("");
      await done();
      const quotes = await quotesAfterDelete(socket, {
        quoted: said.id,
        id: reply.id,
        by: ana,
        w,
        channel: general,
      });
      expect(quotes.length).toBeGreaterThan(0);
      expect(quotes.every((q) => q === "")).toBe(true);
      socket.close();
    },
    SERVER_TEST_MS,
  );

  test(
    "a pending reply resent after its quoted message's delete carries no quoted text",
    async () => {
      const { workspaceId, w, general, ana, beto } = await team();
      const socket = await TestSocket.open(beto.browser, workspaceId);
      await socket.subscribe(general);
      const said = await post(ana, w, general, { body: "the code is SECRET-Q682B", clientId: "qb1" });
      const reply = await post(beto, w, general, { body: "agreed", clientId: "qb2", replyTo: said.id });
      await done();
      // The reply's effects left pending, as after a first request that fell midway: a resume sends it again.
      await server.deps.db
        .update(schema.messages)
        .set({ effectsPending: true })
        .where(eq(schema.messages.id, reply.id));
      expect((await call(ana, "DELETE", `${w}/messages/${said.id}`)).status).toBe(204);
      const [row] = await server.deps.db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, reply.id));
      const [channel] = await server.deps.db
        .select()
        .from(schema.channels)
        .where(eq(schema.channels.id, general));
      if (!row || !channel) throw new Error("missing rows");
      await resumePost(server.deps, row, channel);
      const quotes = await quotesAfterDelete(socket, {
        quoted: said.id,
        id: reply.id,
        by: ana,
        w,
        channel: general,
      });
      expect(quotes.length).toBeGreaterThan(1);
      expect(quotes.every((q) => q === "")).toBe(true);
      socket.close();
    },
    SERVER_TEST_MS,
  );

  test(
    "an edit of a reply whose quoted message is deleted before the edit goes out carries no quoted text",
    async () => {
      const { workspaceId, w, general, ana, beto } = await team();
      const socket = await TestSocket.open(ana.browser, workspaceId);
      await socket.subscribe(general);
      const said = await post(ana, w, general, { body: "the code is SECRET-Q-EDIT", clientId: "qe1" });
      const reply = await post(beto, w, general, { body: "agreed", clientId: "qe2", replyTo: said.id });
      await done();
      // The edit is written and read back with its quote; its send (after its search entry's) waits.
      const hold = holdTransactionFrom("messages.ts", 1);
      const editing = call(beto, "PATCH", `${w}/messages/${reply.id}`, { body: "agreed, really" });
      await hold.begun;
      expect((await call(ana, "DELETE", `${w}/messages/${said.id}`)).status).toBe(204);
      hold.release();
      const answer = await editing;
      expect(answer.status).toBe(200);
      expect((answer.body as Message).meta.replyTo?.excerpt).toBe("");
      const updated = await eventFor(
        socket,
        "message.updated",
        (e) => (e.message as Message).id === reply.id,
      );
      expect((updated.message as Message).meta.replyTo?.excerpt).toBe("");
      socket.close();
    },
    SERVER_TEST_MS,
  );

  test(
    "an edit whose message is deleted before the edit goes out sends no text and answers 409",
    async () => {
      const { workspaceId, w, general, ana, beto } = await team();
      const socket = await TestSocket.open(beto.browser, workspaceId);
      await socket.subscribe(general);
      const said = await post(ana, w, general, { body: "first words", clientId: "ed1" });
      await done();
      // The edit is written; its send waits behind its search entry.
      const hold = holdTransactionFrom("search-index.ts");
      const editing = call(ana, "PATCH", `${w}/messages/${said.id}`, { body: "now it says SECRET-E925" });
      await hold.begun;
      expect((await call(ana, "DELETE", `${w}/messages/${said.id}`)).status).toBe(204);
      hold.release();
      expect((await editing).status).toBe(409);
      await done();
      expect(JSON.stringify(socket.frames)).not.toContain("SECRET-E925");
      socket.close();
    },
    SERVER_TEST_MS,
  );

  test(
    "a blank edit by an author who left the public channel joins no one",
    async () => {
      const { workspaceId, w, ana, beto } = await team();
      const town = await seedChannel(server, workspaceId, { name: `town${n}`, members: [ana, beto] });
      const said = await post(ana, w, town, { body: "the market opens at nine", clientId: "jb1" });
      expect(
        (await call(ana, "DELETE", `${w}/channels/${town}/members/people/${ana.user.id}`)).status,
      ).toBeLessThan(300);
      const member = () =>
        server.deps.db
          .select()
          .from(schema.channelMemberships)
          .where(
            and(
              eq(schema.channelMemberships.channelId, town),
              eq(schema.channelMemberships.memberId, ana.user.id),
            ),
          );
      expect(await member()).toHaveLength(0);
      expect((await call(ana, "PATCH", `${w}/messages/${said.id}`, { body: "   " })).status).toBe(400);
      expect(await member()).toHaveLength(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "a mention delivered again (its effects retried) counts once",
    async () => {
      const { workspaceId, w, general, ana, beto } = await team();
      const [member] = await server.deps.db
        .select({ handle: schema.members.handle })
        .from(schema.members)
        .where(and(eq(schema.members.workspaceId, workspaceId), eq(schema.members.userId, beto.user.id)));
      const said = await post(ana, w, general, {
        body: `@${member?.handle} the pads came in`,
        clientId: "mc1",
      });
      await done();
      const notice = async () =>
        (
          await server.deps.db
            .select({ count: schema.notifications.count })
            .from(schema.notifications)
            .where(
              and(
                eq(schema.notifications.userId, beto.user.id),
                eq(schema.notifications.groupKey, `mention:${said.id}`),
              ),
            )
        )[0]?.count;
      expect(await notice()).toBe(1);
      const [row] = await server.deps.db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, said.id));
      const [channel] = await server.deps.db
        .select()
        .from(schema.channels)
        .where(eq(schema.channels.id, general));
      if (!row || !channel) throw new Error("missing rows");
      await notifyForMessage(server.deps, { row, channel, author: { type: "person", id: ana.user.id } });
      await notifyForMessage(server.deps, { row, channel, author: { type: "person", id: ana.user.id } });
      expect(await notice()).toBe(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "a delete whose announcement fails is finished by the repeat",
    async () => {
      const { workspaceId, w, general, ana, beto } = await team();
      const socket = await TestSocket.open(beto.browser, workspaceId);
      await socket.subscribe(general);
      const said = await post(ana, w, general, { body: "the old price list", clientId: "rd1" });
      const reply = await post(beto, w, general, { body: "seen", clientId: "rd2", replyTo: said.id });
      await done();
      failNextDeleteAnnouncement();
      expect((await call(ana, "DELETE", `${w}/messages/${said.id}`)).status).toBe(500);
      expect((await call(ana, "DELETE", `${w}/messages/${said.id}`)).status).toBe(204);
      await eventFor(socket, "message.deleted", (e) => e.messageId === said.id);
      await eventFor(
        socket,
        "message.posted",
        (e) => (e.message as Message).id === reply.id && (e.message as Message).meta.replyTo?.excerpt === "",
      );
      socket.close();
    },
    SERVER_TEST_MS,
  );

  test(
    "delete: author or admin; the mark stays, and it leaves search, pins and reactions; a later edit is 409",
    async () => {
      const { workspaceId, w, general, ana, beto } = await team();
      const socket = await TestSocket.open(ana.browser, workspaceId);
      await socket.subscribe(general);
      const mine = await post(beto, w, general, { body: "secret-word-xyz from Beto", clientId: "d1" });
      const anas = await post(ana, w, general, { body: "Ana's message", clientId: "d2" });
      await ok(call(beto, "POST", `${w}/messages/${mine.id}/reactions`, { reaction: "👍" }));
      await ok(call(ana, "POST", `${w}/channels/${general}/pinned-messages/${mine.id}`));
      const found = async () =>
        (await ok<{ hits: unknown[] }>(call(ana, "GET", `${w}/search?q=secret-word-xyz`))).hits;
      expect((await found()).length).toBeGreaterThan(0);

      // A plain member doesn't delete someone else's message.
      expect((await call(beto, "DELETE", `${w}/messages/${anas.id}`)).status).toBe(403);
      // The owner (an admin) deletes Beto's.
      expect((await call(ana, "DELETE", `${w}/messages/${mine.id}`)).status).toBe(204);
      const ev = await eventFor(socket, "message.deleted", (e) => e.messageId === mine.id);
      expect(ev).toMatchObject({ channelId: general, threadId: null });
      const gone = (await list(beto, w, general)).find((m) => m.id === mine.id);
      expect(gone).toMatchObject({ body: "", reactions: [], meta: {} });
      expect(gone?.deletedAt).not.toBeNull();
      expect(await found()).toEqual([]);
      const pins = await ok<{ pins: { messageId: string }[] }>(
        call(ana, "GET", `${w}/channels/${general}/pinned-messages`),
      );
      expect(pins.pins.map((p) => p.messageId)).not.toContain(mine.id);
      const late = await call(beto, "PATCH", `${w}/messages/${mine.id}`, { body: "back" });
      expect([late.status, late.body.error.code]).toEqual([409, "message.deleted"]);
      // Nor can a deleted message take a reaction or a pin again.
      expect(
        (await call(beto, "POST", `${w}/messages/${mine.id}/reactions`, { reaction: "👍" })).status,
      ).toBe(409);
      expect((await call(ana, "POST", `${w}/channels/${general}/pinned-messages/${mine.id}`)).status).toBe(
        409,
      );
      // Deleting twice changes nothing.
      expect((await call(ana, "DELETE", `${w}/messages/${mine.id}`)).status).toBe(204);
      // The author deletes their own.
      expect((await call(ana, "DELETE", `${w}/messages/${anas.id}`)).status).toBe(204);
      expect((await list(ana, w, general)).find((m) => m.id === anas.id)?.deletedAt).not.toBeNull();
      socket.close();
    },
    SERVER_TEST_MS,
  );

  test(
    "a queued message edited before the agent reads it: it reads the new text; a deleted one it never reads",
    async () => {
      const { workspaceId, w, ana, lia } = await team();
      const { channelId: dm } = await ok<{ channelId: string }>(
        call(ana, "POST", `${w}/dms`, { agentId: lia.id }),
      );
      const socket = await TestSocket.open(ana.browser, workspaceId);
      await socket.subscribe(dm);
      const first = await post(ana, w, dm, {
        body: "[[slow:60]] tell me a long story about engines and valves",
        clientId: "q1",
      });
      await started(socket, first.id);
      const queued = await post(ana, w, dm, {
        body: "talk about old-tyres",
        clientId: "q2",
        delivery: "queue",
      });
      await eventFor(socket, "message.queued", (e) => e.messageId === queued.id);
      const dropped = await post(ana, w, dm, {
        body: "talk about wipers-xyz",
        clientId: "q3",
        delivery: "queue",
      });
      await eventFor(socket, "message.queued", (e) => e.messageId === dropped.id);
      await ok(call(ana, "PATCH", `${w}/messages/${queued.id}`, { body: "talk about new-tyres" }));
      expect((await call(ana, "DELETE", `${w}/messages/${dropped.id}`)).status).toBe(204);
      await done();
      const answers = (await agentLines(ana, w, dm)).map((m) => m.body);
      expect(answers.some((b) => b.includes("new-tyres"))).toBe(true);
      expect(answers.some((b) => b.includes("old-tyres"))).toBe(false);
      expect(answers.some((b) => b.includes("wipers-xyz"))).toBe(false);
      socket.close();
    },
    SERVER_TEST_MS,
  );
});

describe("the queue and send now", () => {
  test(
    "a queued message deleted while the next run starts doesn't reach it",
    async () => {
      const { workspaceId, w, general, ana, lia } = await team();
      const socket = await TestSocket.open(ana.browser, workspaceId);
      await socket.subscribe(general);
      // The first run waits in its model call, so the two messages after it queue for its end.
      const model = holdModel();
      await post(ana, w, general, {
        body: `@${lia.handle} tell a long story about gearboxes`,
        clientId: "h1",
      });
      await model.begun;
      const kept = await post(ana, w, general, {
        body: `@${lia.handle} and tyres?`,
        clientId: "h2",
        delivery: "queue",
      });
      const gone = await post(ana, w, general, {
        body: `@${lia.handle} the alarm code is ZEBRA-77`,
        clientId: "h3",
        delivery: "queue",
      });
      // The first run ends and the next one starts with the queue already copied: it waits there.
      const next = gateMethod(server.runtime, "startRun", true);
      model.release();
      await next.begun;
      expect((await call(ana, "DELETE", `${w}/messages/${gone.id}`)).status).toBe(204);
      next.release();
      await done();
      // The next run took the message that stayed, and nothing of the deleted one.
      const [taken] = await server.deps.db
        .select()
        .from(schema.runs)
        .where(eq(schema.runs.sourceMessageId, kept.id));
      expect(taken?.status).toBe("done");
      const events = await server.deps.db
        .select({ data: schema.runEvents.data })
        .from(schema.runEvents)
        .where(eq(schema.runEvents.runId, String(taken?.id)));
      expect(events.length).toBeGreaterThan(0);
      expect(JSON.stringify(events)).not.toContain("ZEBRA-77");
      const said = (await agentLines(ana, w, general)).map((m) => m.body).join("\n");
      expect(said).toContain("tyres");
      expect(said).not.toContain("ZEBRA-77");
      socket.close();
    },
    SERVER_TEST_MS,
  );

  test(
    "a queued request whose handoff read fails is failed with the run, not left waiting",
    async () => {
      const { workspaceId, w, general, ana, lia } = await team();
      const socket = await TestSocket.open(ana.browser, workspaceId);
      await socket.subscribe(general);
      const model = holdModel();
      await post(ana, w, general, {
        body: `@${lia.handle} tell a long story about gearboxes`,
        clientId: "hr1",
      });
      await model.begun;
      const waiting = await post(ana, w, general, {
        body: `@${lia.handle} and tyres?`,
        clientId: "hr2",
        delivery: "queue",
      });
      await eventFor(socket, "message.queued", (e) => e.messageId === waiting.id);
      // The run ends and the read of its queue fails once.
      const runtime = server.runtime as unknown as Record<string, (...args: unknown[]) => unknown>;
      const current = runtime.current;
      const restore = () => {
        runtime.current = current as (...args: unknown[]) => unknown;
      };
      holds.push(restore);
      runtime.current = async () => {
        restore();
        throw new Error("database down");
      };
      model.release();
      await done();
      const [dispatch] = await server.deps.db
        .select()
        .from(schema.messageDispatches)
        .where(
          and(
            eq(schema.messageDispatches.messageId, waiting.id),
            eq(schema.messageDispatches.agentId, lia.id),
          ),
        );
      expect(dispatch).toMatchObject({ state: "handled", status: "failed" });
      socket.close();
    },
    SERVER_TEST_MS,
  );

  test(
    "queued requests whose handoff and its failure both fall are failed by the next sweep, each once",
    async () => {
      const { workspaceId, w, general, ana, lia } = await team();
      const socket = await TestSocket.open(ana.browser, workspaceId);
      await socket.subscribe(general);
      const model = holdModel();
      await post(ana, w, general, {
        body: `@${lia.handle} tell a long story about gearboxes`,
        clientId: "hd1",
      });
      await model.begun;
      const waiting: string[] = [];
      for (const [i, body] of ["and tyres?", "and brakes?"].entries()) {
        const row = await post(ana, w, general, {
          body: `@${lia.handle} ${body}`,
          clientId: `hd${i + 2}`,
          delivery: "queue",
        });
        await eventFor(socket, "message.queued", (e) => e.messageId === row.id);
        waiting.push(row.id);
      }
      // The run ends, the read of its queue fails, and so does the second write that fails what waited.
      const runtime = server.runtime as unknown as Record<string, (...args: unknown[]) => unknown>;
      const current = runtime.current;
      const { db } = server.deps;
      const update = db.update;
      let writes = -1;
      const restore = () => {
        runtime.current = current as (...args: unknown[]) => unknown;
        db.update = update;
      };
      holds.push(restore);
      runtime.current = async () => {
        runtime.current = current as (...args: unknown[]) => unknown;
        writes = 0;
        throw new Error("database down");
      };
      db.update = ((target: Parameters<typeof update>[0]) => {
        if (target !== schema.messageDispatches || writes < 0 || ++writes !== 2)
          return update.call(db, target);
        db.update = update;
        throw new Error("database down");
      }) as typeof update;
      model.release();
      await done();
      restore();
      const dispatches = () =>
        server.deps.db
          .select({ state: schema.messageDispatches.state, status: schema.messageDispatches.status })
          .from(schema.messageDispatches)
          .where(
            and(
              inArray(schema.messageDispatches.messageId, waiting),
              eq(schema.messageDispatches.agentId, lia.id),
            ),
          );
      expect((await dispatches()).map((d) => d.state).sort()).toEqual(["handled", "queued"]);
      await server.runtime.tick();
      expect(await dispatches()).toEqual([
        { state: "handled", status: "failed" },
        { state: "handled", status: "failed" },
      ]);
      const later = await post(ana, w, general, { body: "next topic", clientId: "hd4" });
      await eventFor(socket, "message.posted", (e) => (e.message as Message).id === later.id);
      for (const id of waiting) {
        const ends = socket.frames.filter((f) => isEvent(f, "message.handled") && f.event.messageId === id);
        expect(ends).toHaveLength(1);
      }
      socket.close();
    },
    SERVER_TEST_MS,
  );

  test(
    "a message deleted while it joins a live run doesn't reach the model",
    async () => {
      const { w, general, ana, lia } = await team();
      const model = holdModel();
      const first = await post(ana, w, general, {
        body: `@${lia.handle} tell me about gearboxes`,
        clientId: "j1",
      });
      await model.begun;
      // The follow-up joins the run and waits on its way in (the 👀 for it).
      const joining = gateMethod(server.runtime, "ack", true);
      const sent = post(ana, w, general, {
        body: `@${lia.handle} the alarm code is ZEBRA-88`,
        clientId: "j2",
      });
      await joining.begun;
      const [follow] = await server.deps.db
        .select()
        .from(schema.messages)
        .where(and(eq(schema.messages.channelId, general), eq(schema.messages.clientId, "j2")));
      expect((await call(ana, "DELETE", `${w}/messages/${follow?.id}`)).status).toBe(204);
      joining.release();
      await sent;
      model.release();
      await done();
      const [run] = await server.deps.db
        .select()
        .from(schema.runs)
        .where(eq(schema.runs.sourceMessageId, first.id));
      expect(run?.status).toBe("done");
      const events = await server.deps.db
        .select({ data: schema.runEvents.data })
        .from(schema.runEvents)
        .where(eq(schema.runEvents.runId, String(run?.id)));
      expect(JSON.stringify(events)).not.toContain("ZEBRA-88");
      expect((await agentLines(ana, w, general)).map((m) => m.body).join("\n")).not.toContain("ZEBRA-88");
    },
    SERVER_TEST_MS,
  );

  test(
    "the first queued message deleted while its run starts starts nothing: the next one goes, and no title keeps it",
    async () => {
      const { w, general, ana, beto, lia } = await team();
      const model = holdModel();
      await post(ana, w, general, { body: `@${lia.handle} tell me about gearboxes`, clientId: "fq1" });
      await model.begun;
      const gone = await post(ana, w, general, {
        body: `@${lia.handle} the safe code is ZEBRA-55`,
        clientId: "fq2",
        delivery: "queue",
      });
      const kept = await post(ana, w, general, {
        body: `@${lia.handle} and tyres?`,
        clientId: "fq3",
        delivery: "queue",
      });
      // The first run ends and the next one is about to start from the first queued message: it waits there.
      const next = gateMethod(server.runtime, "startRun", true);
      model.release();
      await next.begun;
      expect((await call(ana, "DELETE", `${w}/messages/${gone.id}`)).status).toBe(204);
      next.release();
      await done();
      const started = await server.deps.db
        .select({ source: schema.runs.sourceMessageId, what: schema.runs.what })
        .from(schema.runs)
        .where(eq(schema.runs.agentId, lia.id));
      expect(started.map((r) => r.source)).not.toContain(gone.id);
      expect(started.map((r) => r.source)).toContain(kept.id);
      expect(JSON.stringify(await runsOf(beto, w, lia.id))).not.toContain("ZEBRA-55");
    },
    SERVER_TEST_MS,
  );

  /** Every title a runs row was ever written with, from here on (a trigger keeps them past a later delete). */
  async function runTitlesWritten() {
    const { db } = server.deps;
    await db.execute(sql`create table if not exists test_run_titles (what text)`);
    await db.execute(
      sql.raw(
        "create or replace function test_log_run_title() returns trigger language plpgsql as $$ begin insert into test_run_titles values (new.what); return new; end $$",
      ),
    );
    await db.execute(sql`drop trigger if exists test_run_titles on runs`);
    await db.execute(
      sql`create trigger test_run_titles after insert on runs for each row execute function test_log_run_title()`,
    );
    holds.push(() => void db.execute(sql`drop trigger if exists test_run_titles on runs`));
    return async () =>
      (
        (await db.execute(sql`select what from test_run_titles`)) as unknown as { rows: { what: string }[] }
      ).rows.map((r) => r.what);
  }

  /**
   * Holds the next run's start at its first write (its row, or the transaction that writes it): `begun` resolves
   * there, and `release` lets it go on.
   */
  async function holdRunWrite() {
    const next = gateMethod(server.runtime, "startRun", true);
    const { db } = server.deps;
    const insert = db.insert;
    const transaction = db.transaction;
    let open = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let started = () => {};
    const begun = new Promise<void>((resolve) => {
      started = resolve;
    });
    const restore = () => {
      db.insert = insert;
      db.transaction = transaction;
    };
    holds.push(() => {
      restore();
      open();
    });
    return {
      /** Once the run's start began: from here its first write waits. */
      arm: async () => {
        await next.begun;
        db.insert = ((target: Parameters<typeof insert>[0]) => {
          if (target !== schema.runs) return insert.call(db, target);
          restore();
          return {
            values: (row: never) => {
              started();
              return gate.then(() => insert.call(db, target).values(row));
            },
          };
        }) as unknown as typeof insert;
        db.transaction = ((...args: Parameters<typeof transaction>) => {
          restore();
          started();
          return gate.then(() => transaction.apply(db, args));
        }) as unknown as typeof transaction;
        next.release();
        await begun;
      },
      release: open,
    };
  }

  test(
    "a queued message deleted just before its run's row is written: no row ever holds its text",
    async () => {
      const { w, general, ana, beto, lia } = await team();
      const titles = await runTitlesWritten();
      const model = holdModel();
      await post(ana, w, general, { body: `@${lia.handle} tell me about clutches`, clientId: "fw1" });
      await model.begun;
      const gone = await post(ana, w, general, {
        body: `@${lia.handle} the alarm code is ZEBRA-77`,
        clientId: "fw2",
        delivery: "queue",
      });
      const write = await holdRunWrite();
      model.release();
      await write.arm();
      expect((await call(ana, "DELETE", `${w}/messages/${gone.id}`)).status).toBe(204);
      write.release();
      await done();
      expect((await titles()).filter((t) => t.includes("ZEBRA-77"))).toEqual([]);
      const written = await server.deps.db
        .select({ source: schema.runs.sourceMessageId })
        .from(schema.runs)
        .where(eq(schema.runs.agentId, lia.id));
      expect(written.map((r) => r.source)).not.toContain(gone.id);
      expect(JSON.stringify(await runsOf(beto, w, lia.id))).not.toContain("ZEBRA-77");
    },
    SERVER_TEST_MS,
  );

  test(
    "a run whose start fails while checking its message leaves no row with the message's title",
    async () => {
      const { w, general, ana, beto, lia } = await team();
      const model = holdModel();
      await post(ana, w, general, { body: `@${lia.handle} tell me about brakes`, clientId: "fw3" });
      await model.begun;
      const queued = await post(ana, w, general, {
        body: `@${lia.handle} the gate code is ZEBRA-78`,
        clientId: "fw4",
        delivery: "queue",
      });
      // The next run's start: its first write waits, and the transaction after it fails.
      const next = gateMethod(server.runtime, "startRun", true);
      const { db } = server.deps;
      const transaction = db.transaction;
      holds.push(() => {
        db.transaction = transaction;
      });
      model.release();
      await next.begun;
      db.transaction = (() => {
        db.transaction = transaction;
        return Promise.reject(new Error("database down"));
      }) as unknown as typeof transaction;
      next.release();
      await done();
      const written = await server.deps.db
        .select({ source: schema.runs.sourceMessageId })
        .from(schema.runs)
        .where(eq(schema.runs.agentId, lia.id));
      expect(written.map((r) => r.source)).not.toContain(queued.id);
      expect(JSON.stringify(await runsOf(beto, w, lia.id))).not.toContain("ZEBRA-78");
    },
    SERVER_TEST_MS,
  );

  test(
    "a message deleted after its run started leaves the run's title",
    async () => {
      const { w, general, ana, beto, lia } = await team();
      const asked = await post(ana, w, general, {
        body: `@${lia.handle} the vault code is ZEBRA-66`,
        clientId: "dt1",
      });
      await done();
      const [run] = await runsOf(beto, w, lia.id);
      expect(JSON.stringify(run)).toContain("ZEBRA-66");
      expect((await call(ana, "DELETE", `${w}/messages/${asked.id}`)).status).toBe(204);
      // The run stays in the history, without the words.
      const [after] = (await runsOf(beto, w, lia.id)).filter((r) => r.id === run?.id);
      expect(after?.id).toBe(String(run?.id));
      expect(JSON.stringify(after)).not.toContain("ZEBRA-66");
    },
    SERVER_TEST_MS,
  );

  test(
    "a queued message whose receipt failed to write is queued again by its resend",
    async () => {
      const { w, general, ana, lia } = await team();
      const model = holdModel();
      await post(ana, w, general, { body: `@${lia.handle} the oil filter?`, clientId: "qf1" });
      await model.begun;
      const body = { body: `@${lia.handle} and the air filter?`, clientId: "qf2", delivery: "queue" };
      // The message's routing is written first; the queue's receipt is the next write, and it fails.
      await failNextInsert(
        schema.messageDispatches,
        () => call(ana, "POST", `${w}/channels/${general}/messages`, body),
        1,
      );
      // The write did fail: the message shows no agent waiting yet.
      const sent = (await list(ana, w, general)).find((m) => m.body === body.body);
      expect(sent).toBeDefined();
      expect(sent?.receipts.queuedBy ?? []).toEqual([]);
      const queued = await post(ana, w, general, body);
      expect((await list(ana, w, general)).find((m) => m.id === queued.id)?.receipts.queuedBy).toEqual([
        lia.id,
      ]);
      model.release();
      await done();
    },
    SERVER_TEST_MS,
  );

  test(
    "a queued message deleted while it waits leaves the queue receipt",
    async () => {
      const { w, general, ana, lia } = await team();
      const model = holdModel();
      await post(ana, w, general, { body: `@${lia.handle} the brake pads?`, clientId: "qd1" });
      await model.begun;
      const queued = await post(ana, w, general, {
        body: `@${lia.handle} and the discs?`,
        clientId: "qd2",
        delivery: "queue",
      });
      const receipts = async () => (await list(ana, w, general)).find((m) => m.id === queued.id)?.receipts;
      expect((await receipts())?.queuedBy).toEqual([lia.id]);
      expect((await call(ana, "DELETE", `${w}/messages/${queued.id}`)).status).toBe(204);
      expect((await receipts())?.queuedBy ?? []).toEqual([]);
      model.release();
      await done();
    },
    SERVER_TEST_MS,
  );

  test(
    "a message queued for a run the restart cut doesn't wait forever",
    async () => {
      const { w, general, ana, lia } = await team();
      const first = await post(ana, w, general, { body: `@${lia.handle} the tyre stock?`, clientId: "rs1" });
      const waiting = await post(ana, w, general, { body: "and the rims?", clientId: "rs2" });
      const second = await post(ana, w, general, { body: `@${lia.handle} the valves?`, clientId: "rs3" });
      const late = await post(ana, w, general, { body: "and the caps?", clientId: "rs4" });
      await done();
      const { db } = server.deps;
      const [run] = await db.select().from(schema.runs).where(eq(schema.runs.sourceMessageId, first.id));
      // As the server left it when it fell: the run going, the second message queued for its end.
      await db
        .update(schema.runs)
        .set({ status: "running" })
        .where(eq(schema.runs.id, String(run?.id)));
      await db
        .insert(schema.messageDispatches)
        .values({ messageId: waiting.id, agentId: lia.id, state: "queued", runId: String(run?.id) });
      // And a run whose end was written, the fall coming before its queue moved on.
      const [ended] = await db.select().from(schema.runs).where(eq(schema.runs.sourceMessageId, second.id));
      await db
        .insert(schema.messageDispatches)
        .values({ messageId: late.id, agentId: lia.id, state: "queued", runId: String(ended?.id) });
      expect((await list(ana, w, general)).find((m) => m.id === waiting.id)?.receipts.queuedBy).toEqual([
        lia.id,
      ]);
      // Its 👀, put there when the agent took it, would say work that never ends.
      await db
        .insert(schema.emojiReactions)
        .values({ messageId: waiting.id, reaction: "👀", actorType: "agent", actorId: lia.id });
      await server.runtime.start();
      expect(
        await db.select().from(schema.emojiReactions).where(eq(schema.emojiReactions.messageId, waiting.id)),
      ).toEqual([]);
      const shown = (await list(ana, w, general)).find((m) => m.id === waiting.id)?.receipts;
      expect(shown?.queuedBy ?? []).toEqual([]);
      expect(shown?.handled).toEqual([{ agentId: lia.id, runId: String(run?.id), status: "failed" }]);
      const lateShown = (await list(ana, w, general)).find((m) => m.id === late.id)?.receipts;
      expect(lateShown?.queuedBy ?? []).toEqual([]);
      expect(lateShown?.handled).toEqual([{ agentId: lia.id, runId: String(ended?.id), status: "failed" }]);
    },
    SERVER_TEST_MS,
  );

  test(
    "delivery queue waits for the end; send now joins the run; only the author sends it now",
    async () => {
      const { workspaceId, w, general, ana, beto, lia } = await team();
      const socket = await TestSocket.open(ana.browser, workspaceId);
      await socket.subscribe(general);
      const first = await post(ana, w, general, {
        body: `@${lia.handle} [[slow:300]] tell a long story about gearboxes and clutches`,
        clientId: "f1",
      });
      const run = await started(socket, first.id);
      const later = await post(ana, w, general, {
        body: `@${lia.handle} and about tyres`,
        clientId: "f2",
        delivery: "queue",
      });
      expect(await eventFor(socket, "message.queued", (e) => e.messageId === later.id)).toMatchObject({
        agentId: lia.id,
        runId: run.runId,
      });
      expect((await list(ana, w, general)).find((m) => m.id === later.id)?.receipts.queuedBy).toEqual([
        lia.id,
      ]);
      // It didn't join the run: no steer for it.
      expect(socket.frames.some((f) => isEvent(f, "run.steered") && f.event.messageId === later.id)).toBe(
        false,
      );

      expect((await call(beto, "POST", `${w}/messages/${later.id}/steer`)).status).toBe(403);
      // A send now whose claim fails leaves the message waiting, so the retry still sends it.
      const failed = await failNextInsert(schema.messageDispatches, () =>
        call(ana, "POST", `${w}/messages/${later.id}/steer`),
      );
      expect(failed.status).toBe(500);
      expect(await ok(call(ana, "POST", `${w}/messages/${later.id}/steer`))).toEqual({ steered: true });
      expect(await eventFor(socket, "run.steered", (e) => e.messageId === later.id)).toMatchObject({
        runId: run.runId,
      });
      // Again: it no longer waits.
      expect(await ok(call(ana, "POST", `${w}/messages/${later.id}/steer`))).toEqual({ steered: false });
      await done();
      const receipts = (await list(ana, w, general)).find((m) => m.id === later.id)?.receipts;
      expect(receipts?.handled).toEqual([{ agentId: lia.id, runId: String(run.runId), status: "answered" }]);
      expect(receipts?.queuedBy ?? []).toEqual([]);
      // One run only: the message went into the one running.
      expect(await runsOf(ana, w, lia.id)).toHaveLength(1);
      socket.close();
    },
    SERVER_TEST_MS,
  );

  test(
    "send now joins the run of every agent the message waits on",
    async () => {
      const { workspaceId, w, general, ana, lia } = await team();
      const rui = await seedAgent(server, workspaceId, ana, `rui${n}`, [general]);
      const socket = await TestSocket.open(ana.browser, workspaceId);
      await socket.subscribe(general);
      const first = await post(ana, w, general, {
        body: `@${lia.handle} @${rui.handle} [[slow:300]] tell a long story about gearboxes`,
        clientId: "m1",
      });
      const liaRun = await started(socket, first.id, lia.id);
      const ruiRun = await started(socket, first.id, rui.id);
      const later = await post(ana, w, general, {
        body: `@${lia.handle} @${rui.handle} and about tyres`,
        clientId: "m2",
        delivery: "queue",
      });
      await eventFor(socket, "message.queued", (e) => e.messageId === later.id && e.agentId === lia.id);
      await eventFor(socket, "message.queued", (e) => e.messageId === later.id && e.agentId === rui.id);
      expect(await ok(call(ana, "POST", `${w}/messages/${later.id}/steer`))).toEqual({ steered: true });
      await eventFor(socket, "run.steered", (e) => e.messageId === later.id && e.runId === liaRun.runId);
      await eventFor(socket, "run.steered", (e) => e.messageId === later.id && e.runId === ruiRun.runId);
      await done();
      expect((await list(ana, w, general)).find((m) => m.id === later.id)?.receipts.queuedBy ?? []).toEqual(
        [],
      );
      // Neither opened a new run for it.
      expect(await runsOf(ana, w, lia.id)).toHaveLength(1);
      expect(await runsOf(ana, w, rui.id)).toHaveLength(1);
      socket.close();
    },
    SERVER_TEST_MS,
  );

  test(
    "queued without send now: it becomes the next request after the end",
    async () => {
      const { workspaceId, w, general, ana, lia } = await team();
      const socket = await TestSocket.open(ana.browser, workspaceId);
      await socket.subscribe(general);
      const first = await post(ana, w, general, {
        body: `@${lia.handle} [[slow:40]] a story about brakes`,
        clientId: "n1",
      });
      await started(socket, first.id);
      const later = await post(ana, w, general, {
        body: `@${lia.handle} and about oil`,
        clientId: "n2",
        delivery: "queue",
      });
      await eventFor(socket, "message.queued", (e) => e.messageId === later.id);
      await done();
      expect(await runsOf(ana, w, lia.id)).toHaveLength(2);
      const handled = (await list(ana, w, general)).find((m) => m.id === later.id)?.receipts.handled;
      expect(handled?.map((h) => h.status)).toEqual(["answered"]);
      socket.close();
    },
    SERVER_TEST_MS,
  );
});

describe("when the agent speaks", () => {
  test(
    "mention only by default; auto answers without an @; silent doesn't speak even when mentioned",
    async () => {
      const { w, general, ana, lia } = await team();
      const detail = await ok<{ channels: unknown[] }>(call(ana, "GET", `${w}/agents/${lia.id}`));
      expect(detail.channels).toEqual([{ id: general, replyMode: "mention", draftFirst: false }]);
      await post(ana, w, general, { body: "good morning everyone", clientId: "m1" });
      await done();
      expect(await runsOf(ana, w, lia.id)).toHaveLength(0);

      await setChannels(ana, w, lia.id, [{ channelId: general, replyMode: "auto" }]);
      await post(ana, w, general, { body: "anyone knows the opening hours?", clientId: "m2" });
      await done();
      expect(await runsOf(ana, w, lia.id)).toHaveLength(1);

      await setChannels(ana, w, lia.id, [{ channelId: general, replyMode: "silent" }]);
      const asked = await post(ana, w, general, { body: `@${lia.handle} are you there?`, clientId: "m3" });
      await done();
      expect(await runsOf(ana, w, lia.id)).toHaveLength(1);
      expect((await list(ana, w, general)).find((m) => m.id === asked.id)?.receipts.blocked).toEqual([
        { agentId: lia.id, reason: "silent" },
      ]);
      // The DM doesn't follow the channel's mode.
      const { channelId: dm } = await ok<{ channelId: string }>(
        call(ana, "POST", `${w}/dms`, { agentId: lia.id }),
      );
      await post(ana, w, dm, { body: "hi", clientId: "m4" });
      await done();
      expect(await runsOf(ana, w, lia.id)).toHaveLength(2);
    },
    SERVER_TEST_MS,
  );

  test(
    "a message deleted while the triage waits starts no run; one edited meanwhile runs with the new text",
    async () => {
      const { w, general, ana, lia } = await team();
      await setChannels(ana, w, lia.id, [{ channelId: general, replyMode: "auto" }]);
      // The post's request routes it, so it answers only after the triage: the message is found by its text.
      const written = async (text: string) =>
        (await list(ana, w, general)).find((m) => m.body === text)?.id ?? "missing";
      let held = holdTriage();
      let posting = post(ana, w, general, { body: "the vault code is 4411", clientId: "t1" });
      await held.begun;
      const gone = await written("the vault code is 4411");
      expect((await call(ana, "DELETE", `${w}/messages/${gone}`)).status).toBe(204);
      held.release();
      await posting;
      await done();
      expect(await runsOf(ana, w, lia.id)).toEqual([]);

      held = holdTriage();
      posting = post(ana, w, general, { body: "anyone knows the old filter?", clientId: "t2" });
      await held.begun;
      const asked = await written("anyone knows the old filter?");
      await ok(call(ana, "PATCH", `${w}/messages/${asked}`, { body: "anyone knows the new filter?" }));
      held.release();
      await posting;
      await done();
      const [run] = await runsOf(ana, w, lia.id);
      expect(run?.what).toContain("new filter");
    },
    SERVER_TEST_MS,
  );

  test(
    "an earlier message deleted while the triage looks up its model is not in what the model reads",
    async () => {
      const { w, general, ana, lia } = await team();
      // Said while Lia answers only when called: no triage reads it then.
      const pin = await post(ana, w, general, { body: "my card pin is 4343", clientId: "tc1" });
      await setChannels(ana, w, lia.id, [{ channelId: general, replyMode: "auto" }]);
      const opts = server.runtime["opts"];
      const providerFor = opts.providerFor;
      const prompts: string[] = [];
      let open = () => {};
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      let started = () => {};
      const begun = new Promise<void>((resolve) => {
        started = resolve;
      });
      let first = true;
      opts.providerFor = async (agent) => {
        if (first) {
          first = false;
          started();
          await gate;
        }
        const provider = await providerFor(agent);
        if ("error" in provider) return provider;
        return {
          kind: provider.kind,
          stream: (req) => {
            if (req.system === TRIAGE_SYSTEM) prompts.push(JSON.stringify(req.messages));
            return provider.stream(req);
          },
        };
      };
      holds.push(() => {
        opts.providerFor = providerFor;
        open();
      });
      const posting = post(ana, w, general, { body: "anyone know the printer queue?", clientId: "tc2" });
      await begun;
      expect((await call(ana, "DELETE", `${w}/messages/${pin.id}`)).status).toBe(204);
      open();
      await posting;
      await done();
      // The triage still decided, from the conversation as it was by then.
      expect(prompts.some((p) => p.includes("printer queue"))).toBe(true);
      expect(prompts.filter((p) => p.includes("4343"))).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "an earlier message deleted while the triage looks up names is not in what the model reads",
    async () => {
      const { w, general, ana, lia } = await team();
      const pin = await post(ana, w, general, { body: "my card pin is 4545", clientId: "tn1" });
      await setChannels(ana, w, lia.id, [{ channelId: general, replyMode: "auto" }]);
      const opts = server.runtime["opts"];
      const providerFor = opts.providerFor;
      const prompts: string[] = [];
      opts.providerFor = async (agent) => {
        const provider = await providerFor(agent);
        if ("error" in provider) return provider;
        return {
          kind: provider.kind,
          stream: (req) => {
            if (req.system === TRIAGE_SYSTEM) prompts.push(JSON.stringify(req.messages));
            return provider.stream(req);
          },
        };
      };
      // The triage's last read of the people's names waits (its second one, after the reservation).
      const { db } = server.deps;
      const select = db.select;
      let lookups = 0;
      let open = () => {};
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      let started = () => {};
      const begun = new Promise<void>((resolve) => {
        started = resolve;
      });
      db.select = ((fields: Parameters<typeof select>[0]) => {
        const builder = select.call(db, fields);
        if (!fields || !("name" in fields) || Object.keys(fields).length !== 2) return builder;
        return new Proxy(builder, {
          get(b, p) {
            const v = Reflect.get(b, p, b);
            if (p !== "from") return typeof v === "function" ? v.bind(b) : v;
            return (t: unknown) => {
              const q = v.call(b, t);
              if (t !== schema.users || ++lookups !== 2) return q;
              return {
                where: (...args: unknown[]) => {
                  started();
                  return gate.then(() => q.where(...args));
                },
              };
            };
          },
        });
      }) as typeof select;
      holds.push(() => {
        db.select = select;
        opts.providerFor = providerFor;
        open();
      });
      const posting = post(ana, w, general, { body: "who knows the printer queue?", clientId: "tn2" });
      await begun;
      expect((await call(ana, "DELETE", `${w}/messages/${pin.id}`)).status).toBe(204);
      open();
      await posting;
      await done();
      expect(prompts.some((p) => p.includes("printer queue"))).toBe(true);
      expect(prompts.filter((p) => p.includes("4545"))).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a message deleted while the triage looks up its model reaches no model",
    async () => {
      const { workspaceId, w, general, ana, lia } = await team();
      await setChannels(ana, w, lia.id, [{ channelId: general, replyMode: "auto" }]);
      // The triage's provider lookup waits; every prompt that reaches a model is kept.
      const opts = server.runtime["opts"];
      const providerFor = opts.providerFor;
      const prompts: string[] = [];
      let open = () => {};
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      let started = () => {};
      const begun = new Promise<void>((resolve) => {
        started = resolve;
      });
      opts.providerFor = async (agent) => {
        started();
        await gate;
        const provider = await providerFor(agent);
        if ("error" in provider) return provider;
        return {
          kind: provider.kind,
          stream: (req) => {
            prompts.push(JSON.stringify(req.messages));
            return provider.stream(req);
          },
        };
      };
      holds.push(() => {
        opts.providerFor = providerFor;
        open();
      });
      const posting = post(ana, w, general, { body: "my card pin is 4242", clientId: "tb1" });
      await begun;
      const pin = (await list(ana, w, general)).find((m) => m.body === "my card pin is 4242")?.id;
      expect((await call(ana, "DELETE", `${w}/messages/${pin}`)).status).toBe(204);
      open();
      await posting;
      await done();
      expect(prompts.filter((p) => p.includes("4242"))).toEqual([]);
      expect(await runsOf(ana, w, lia.id)).toEqual([]);
      const triaged = await server.deps.db
        .select()
        .from(schema.usageLines)
        .where(and(eq(schema.usageLines.agentId, lia.id), eq(schema.usageLines.source, "triage")));
      expect(triaged).toEqual([]);
      // Its budget reservation doesn't stay open.
      const reserved = await server.deps.db
        .select()
        .from(schema.usageReservations)
        .where(
          and(
            eq(schema.usageReservations.workspaceId, workspaceId),
            eq(schema.usageReservations.status, "open"),
          ),
        );
      expect(reserved).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a triage that fails leaves the agent to answer",
    async () => {
      const { w, general, ana, lia } = await team();
      await setChannels(ana, w, lia.id, [{ channelId: general, replyMode: "auto" }]);
      const runtime = server.runtime as unknown as Record<string, (...args: unknown[]) => unknown>;
      const triage = runtime.triage;
      const restore = () => {
        runtime.triage = triage as (...args: unknown[]) => unknown;
      };
      holds.push(restore);
      runtime.triage = async () => {
        restore();
        throw new Error("database down");
      };
      await post(ana, w, general, { body: "anyone knows the shelf sizes?", clientId: "tf1" });
      await done();
      expect(await runsOf(ana, w, lia.id)).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );

  /**
   * The triage's model calls, recorded; the first one fails in transit, after `onFail` ran (the test's change to
   * the conversation while the request was out).
   */
  function failFirstTriage(onFail: () => Promise<void>) {
    const opts = server.runtime["opts"];
    const providerFor = opts.providerFor;
    const sent: { retries: number | undefined; prompt: string }[] = [];
    opts.providerFor = async (agent) => {
      const provider = await providerFor(agent);
      if ("error" in provider) return provider;
      return {
        kind: provider.kind,
        stream: (req) =>
          (async function* () {
            if (req.system === TRIAGE_SYSTEM) {
              sent.push({ retries: req.retries, prompt: JSON.stringify(req.messages) });
              if (sent.length === 1) {
                await onFail();
                throw new ModelError("network", "connection reset");
              }
            }
            yield* provider.stream(req);
          })(),
      };
    };
    holds.push(() => {
      opts.providerFor = providerFor;
    });
    return sent;
  }

  test(
    "a triage call that fails in transit goes again from a fresh read, never as the transport's own retry",
    async () => {
      const { w, general, ana, lia } = await team();
      await setChannels(ana, w, lia.id, [{ channelId: general, replyMode: "auto" }]);
      const sent = failFirstTriage(async () => {});
      await post(ana, w, general, { body: "anyone knows the shelf sizes?", clientId: "tr1" });
      await done();
      expect(sent.map((s) => s.retries)).toEqual([0, 0]);
      expect(await runsOf(ana, w, lia.id)).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "a message deleted while a failed triage call was out reaches no model again",
    async () => {
      const { w, general, ana, lia } = await team();
      await setChannels(ana, w, lia.id, [{ channelId: general, replyMode: "auto" }]);
      const sent = failFirstTriage(async () => {
        const pin = (await list(ana, w, general)).find((m) => m.body === "my card pin is 5151")?.id;
        expect((await call(ana, "DELETE", `${w}/messages/${pin}`)).status).toBe(204);
      });
      await post(ana, w, general, { body: "my card pin is 5151", clientId: "tr2" });
      await done();
      expect(sent).toHaveLength(1);
      expect(await runsOf(ana, w, lia.id)).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a triage verdict holds only for the words it read: a deleted message is dropped, an edited one is answered",
    async () => {
      const { w, general, ana, lia } = await team();
      await setChannels(ana, w, lia.id, [{ channelId: general, replyMode: "auto" }]);
      const written = async (text: string) =>
        (await list(ana, w, general)).find((m) => m.body === text)?.id ?? "missing";
      const triaged = async () =>
        (
          await server.deps.db
            .select()
            .from(schema.usageLines)
            .where(and(eq(schema.usageLines.agentId, lia.id), eq(schema.usageLines.source, "triage")))
        ).length;

      // Deleted before the triage reads it: no model sees it, no run, no receipt.
      let held = holdTriage("triage");
      let posting = post(ana, w, general, { body: "my card pin is 9911", clientId: "v1" });
      await held.begun;
      const pin = await written("my card pin is 9911");
      expect((await call(ana, "DELETE", `${w}/messages/${pin}`)).status).toBe(204);
      held.release();
      await posting;
      await done();
      expect(await triaged()).toBe(0);
      expect(await runsOf(ana, w, lia.id)).toEqual([]);
      expect((await list(ana, w, general)).find((m) => m.id === pin)?.receipts.blocked ?? []).toEqual([]);

      // A greeting the model read as SKIP, edited meanwhile into a request: the verdict no longer holds.
      held = holdTriage("classify");
      posting = post(ana, w, general, { body: "morning all [[reply:SKIP]]", clientId: "v2" });
      await held.begun;
      const greeting = await written("morning all [[reply:SKIP]]");
      await ok(call(ana, "PATCH", `${w}/messages/${greeting}`, { body: "can someone check invoice 42?" }));
      held.release();
      await posting;
      await done();
      expect(await runsOf(ana, w, lia.id)).toHaveLength(1);
      expect((await list(ana, w, general)).find((m) => m.id === greeting)?.receipts.blocked ?? []).toEqual(
        [],
      );

      // Deleted while the model reads it: dropped, with no receipt.
      held = holdTriage("classify");
      posting = post(ana, w, general, { body: "who has the spare key?", clientId: "v3" });
      await held.begun;
      const key = await written("who has the spare key?");
      expect((await call(ana, "DELETE", `${w}/messages/${key}`)).status).toBe(204);
      held.release();
      await posting;
      await done();
      expect(await runsOf(ana, w, lia.id)).toHaveLength(1);
      expect((await list(ana, w, general)).find((m) => m.id === key)?.receipts.blocked ?? []).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "the no-@ triage: SKIP keeps the agent quiet and costs only the triage; a mention skips it",
    async () => {
      const { w, workspaceId, general, ana, lia } = await team();
      await setChannels(ana, w, lia.id, [{ channelId: general, replyMode: "auto" }]);
      // The test provider answers exactly the [[reply:...]] text in a call without tools.
      const chatter = await post(ana, w, general, { body: "morning, folks [[reply:SKIP]]", clientId: "g1" });
      await done();
      expect(await runsOf(ana, w, lia.id)).toHaveLength(0);
      expect((await list(ana, w, general)).find((m) => m.id === chatter.id)?.receipts.blocked).toEqual([
        { agentId: lia.id, reason: "triage" },
      ]);
      const triaged = () =>
        server.deps.db
          .select()
          .from(schema.usageLines)
          .where(and(eq(schema.usageLines.agentId, lia.id), eq(schema.usageLines.source, "triage")));
      const lines = await triaged();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ model: "claude-haiku-5-5", runId: null, channelId: general });

      // An answer out of format: the agent answers (the auto mode of before). In another channel, because the
      // triage rereads the latest messages and the SKIP above would be among them.
      const shop = await seedChannel(server, workspaceId, { name: "shop", members: [ana] });
      await addToChannel(server, shop, { type: "agent", id: lia.id });
      await setChannels(ana, w, lia.id, [
        { channelId: general, replyMode: "auto" },
        { channelId: shop, replyMode: "auto" },
      ]);
      await post(ana, w, shop, { body: "anyone knows how to change the filter?", clientId: "g2" });
      await done();
      expect(await runsOf(ana, w, lia.id)).toHaveLength(1);
      // With a mention there is no triage, even with SKIP in the text.
      await post(ana, w, general, { body: `@${lia.handle} and you? [[reply:SKIP]]`, clientId: "g3" });
      await done();
      expect(await runsOf(ana, w, lia.id)).toHaveLength(2);
      expect(await triaged()).toHaveLength(2);
    },
    SERVER_TEST_MS,
  );

  test(
    "muting in a thread: without a mention the agent doesn't carry on; with one, it does",
    async () => {
      const { w, general, ana, beto, lia } = await team();
      const root = await post(ana, w, general, { body: "the service's quote", clientId: "t0" });
      await post(ana, w, general, { body: `@${lia.handle} how much?`, clientId: "t1", threadId: root.id });
      await done();
      await post(ana, w, general, { body: "and with an oil change?", clientId: "t2", threadId: root.id });
      await done();
      expect(await runsOf(ana, w, lia.id)).toHaveLength(2);

      const mute = `${w}/threads/${root.id}/muted-agents/${lia.id}`;
      expect((await ok<ThreadInfo>(call(beto, "PUT", mute))).mutedAgentIds).toEqual([lia.id]);
      // Again doesn't repeat it.
      expect((await ok<ThreadInfo>(call(beto, "PUT", mute))).mutedAgentIds).toEqual([lia.id]);
      await post(ana, w, general, { body: "and the alignment?", clientId: "t3", threadId: root.id });
      await done();
      expect(await runsOf(ana, w, lia.id)).toHaveLength(2);
      await post(ana, w, general, {
        body: `@${lia.handle} and the alignment?`,
        clientId: "t4",
        threadId: root.id,
      });
      await done();
      expect(await runsOf(ana, w, lia.id)).toHaveLength(3);

      expect((await ok<ThreadInfo>(call(beto, "DELETE", mute))).mutedAgentIds).toEqual([]);
      await post(ana, w, general, { body: "and the balancing?", clientId: "t5", threadId: root.id });
      await done();
      expect(await runsOf(ana, w, lia.id)).toHaveLength(4);

      // Another workspace's agent: 404.
      const zed = await signedIn(server, "Zed", email("zed"));
      const other = await seedWorkspace(server, zed, "Other");
      const stranger = await seedAgent(server, other.workspaceId, zed, `zeca${n}`);
      expect((await call(ana, "PUT", `${w}/threads/${root.id}/muted-agents/${stranger.id}`)).status).toBe(
        404,
      );
      // A reply isn't a thread root: 404.
      const [reply] = (await list(ana, w, general, root.id)).filter((m) => m.id !== root.id);
      expect((await call(ana, "PUT", `${w}/threads/${reply?.id}/muted-agents/${lia.id}`)).status).toBe(404);
    },
    SERVER_TEST_MS,
  );

  test(
    "a private channel's thread: whoever doesn't read it can't mute its agent",
    async () => {
      const { workspaceId, w, ana, beto, lia } = await team();
      const board = await seedChannel(server, workspaceId, {
        name: "board",
        visibility: "private",
        members: [ana],
      });
      await addToChannel(server, board, { type: "agent", id: lia.id });
      const root = await post(ana, w, board, { body: "salaries", clientId: "p0" });
      expect((await call(beto, "PUT", `${w}/threads/${root.id}/muted-agents/${lia.id}`)).status).toBe(404);
    },
    SERVER_TEST_MS,
  );
});

describe("ack and activity", () => {
  test(
    "the agent's 👀 arrives before the first piece of the answer, without waiting for the model, and leaves when it ends",
    async () => {
      const { workspaceId, w, general, ana, lia } = await team();
      const socket = await TestSocket.open(ana.browser, workspaceId);
      await socket.subscribe(general);
      const asked = await post(ana, w, general, {
        body: `@${lia.handle} [[slow:200]] explain the full service to me`,
        clientId: "a1",
      });
      const ack = await eventFor(
        socket,
        "message.reactions_updated",
        (e) =>
          e.messageId === asked.id &&
          (e.reactions as { reaction: string; agentIds: string[] }[]).some(
            (r) => r.reaction === "👀" && r.agentIds.includes(lia.id),
          ),
      );
      expect(ack).toBeTruthy();
      // The ack comes before the first piece of the answer: it doesn't wait for the model. The order proves it; a
      // clock changes with the machine's load and stays out of the test.
      expect(socket.frames.some((f) => isEvent(f, "run.text_delta"))).toBe(false);
      await done();
      expect((await list(ana, w, general)).find((m) => m.id === asked.id)?.reactions).toEqual([]);
      socket.close();
    },
    SERVER_TEST_MS,
  );

  test(
    "whoever opens the conversation mid-run gets the stored activities and the plan",
    async () => {
      const { workspaceId, w, general, ana, beto, lia } = await team();
      const socket = await TestSocket.open(ana.browser, workspaceId);
      await socket.subscribe(general);
      const plan = JSON.stringify({
        steps: [
          { text: "Read the request", status: "done" },
          { text: "Note the payment method", status: "in_progress" },
        ],
      });
      const asked = await post(ana, w, general, {
        body: `@${lia.handle} [[tool:update_plan ${plan}]] [[tool:react {"emoji":"👍"}]] [[slow:300]] noted, I'll answer calmly and with plenty of detail`,
        clientId: "p1",
      });
      const run = await started(socket, asked.id);
      // The test provider calls the tools at the end of turn 0; turn 1 writes slowly.
      await eventFor(socket, "run.text_delta", (e) => e.runId === run.runId && Number(e.turn) >= 1, 8000);
      const active = await ok<{ runs: ActiveRun[] }>(
        call(beto, "GET", `${w}/channels/${general}/active-runs`),
      );
      const mine = active.runs.find((r) => r.runId === run.runId);
      expect(mine?.plan).toEqual([
        { text: "Read the request", status: "done" },
        { text: "Note the payment method", status: "in_progress" },
      ]);
      const actions = (mine?.activities ?? []).filter((a) => a.kind === "action");
      expect(actions.map((a) => [a.tool, a.ok, a.output])).toEqual([["react", true, "Reacted with 👍."]]);
      expect(actions[0]?.toolUseId).toBeTruthy();
      // The plan doesn't become a tool line.
      expect((mine?.activities ?? []).some((a) => a.tool === "update_plan")).toBe(false);
      await done();
      socket.close();
    },
    SERVER_TEST_MS,
  );
});

describe("recap with sources", () => {
  test(
    "channel and thread: the sources point at messages read, a deleted one stays out; without a key it is a marked sample",
    async () => {
      const { w, general, ana, beto } = await team();
      const first = await post(ana, w, general, {
        body: "Shall we change the tyre supplier?",
        clientId: "r1",
      });
      const gone = await post(beto, w, general, { body: "deleted-text-qwe", clientId: "r2" });
      await post(beto, w, general, { body: "Done, Beto calls tomorrow.", clientId: "r3" });
      expect((await call(beto, "DELETE", `${w}/messages/${gone.id}`)).status).toBe(204);
      await post(ana, w, general, { body: "a reply in the thread", clientId: "r4", threadId: first.id });

      const recap = await ok<Recap>(call(beto, "POST", `${w}/channels/${general}/recap`, {}));
      expect(recap.testModel).toBe(true);
      // Only the main conversation: the thread's reply and the deleted one stay out.
      expect(recap.covered).toBe(2);
      expect(recap.sources.map((s) => s.excerpt)).toEqual([
        "Shall we change the tyre supplier?",
        "Done, Beto calls tomorrow.",
      ]);
      expect(recap.sources[0]).toMatchObject({ n: 1, messageId: first.id, author: { type: "person" } });
      for (const p of recap.points) {
        expect(p.sources.length).toBeGreaterThan(0);
        for (const k of p.sources) expect(recap.sources.some((s) => s.n === k)).toBe(true);
      }
      expect(JSON.stringify(recap)).not.toContain("deleted-text-qwe");

      const thread = await ok<Recap>(
        call(ana, "POST", `${w}/channels/${general}/recap`, { threadId: first.id }),
      );
      expect(thread.sources.map((s) => s.messageId)).toEqual([
        first.id,
        ...(await list(ana, w, general, first.id)).filter((m) => m.id !== first.id).map((m) => m.id),
      ]);
      expect(thread.covered).toBe(2);
    },
    SERVER_TEST_MS,
  );

  test(
    "whoever doesn't read the channel gets no recap; another channel's thread is 404; the per-person cap is 429",
    async () => {
      const { workspaceId, w, general, ana, beto } = await team();
      const board = await seedChannel(server, workspaceId, {
        name: "board",
        visibility: "private",
        members: [ana],
      });
      await post(ana, w, board, { body: "the team's salaries", clientId: "s1" });
      expect((await call(beto, "POST", `${w}/channels/${board}/recap`, {})).status).toBe(404);
      const root = await post(ana, w, board, { body: "secret root", clientId: "s2" });
      // The private channel's thread asked through #general doesn't leak.
      expect((await call(beto, "POST", `${w}/channels/${general}/recap`, { threadId: root.id })).status).toBe(
        404,
      );

      await post(ana, w, general, { body: "hi", clientId: "s3" });
      for (let i = 0; i < 10; i++) await ok(call(ana, "POST", `${w}/channels/${general}/recap`, {}));
      const limited = await call(ana, "POST", `${w}/channels/${general}/recap`, {});
      expect([limited.status, limited.body.error.code]).toEqual([429, "recap.limit"]);
      // The cap is each person's.
      expect((await ok<Recap>(call(beto, "POST", `${w}/channels/${general}/recap`, {}))).covered).toBe(1);
    },
    SERVER_TEST_MS,
  );
});

describe("access to the new routes (E4)", () => {
  test(
    "a member who lost a private channel, or never had it, gets 404 on every conversation route",
    async () => {
      const { workspaceId, w, ana, beto, lia } = await team();
      const caio = await memberOf(server, workspaceId, "Caio", email("caio"));
      const board = await seedChannel(server, workspaceId, {
        name: "board",
        visibility: "private",
        members: [ana, beto],
      });
      await addToChannel(server, board, { type: "agent", id: lia.id });
      const mine = await post(beto, w, board, { body: "Beto's numbers", clientId: "e4a" });
      const anas = await post(ana, w, board, { body: `@${lia.handle} the board pack?`, clientId: "e4b" });
      await done();
      const routes = (who: Person, messageId: string) => [
        call(who, "PATCH", `${w}/messages/${messageId}`, { body: "changed" }),
        call(who, "DELETE", `${w}/messages/${messageId}`),
        call(who, "POST", `${w}/messages/${messageId}/steer`),
        call(who, "POST", `${w}/channels/${board}/recap`, {}),
        call(who, "PUT", `${w}/threads/${anas.id}/muted-agents/${lia.id}`, {}),
        call(who, "DELETE", `${w}/threads/${anas.id}/muted-agents/${lia.id}`),
        call(who, "GET", `${w}/channels/${board}/drafts`),
        call(who, "GET", `${w}/channels/${board}/active-runs`),
      ];
      // Beto had the channel and loses it: his own message included.
      await server.deps.db
        .delete(schema.channelMemberships)
        .where(
          and(
            eq(schema.channelMemberships.channelId, board),
            eq(schema.channelMemberships.memberId, beto.user.id),
          ),
        );
      expect((await Promise.all(routes(beto, mine.id))).map((r) => r.status)).toEqual(Array(8).fill(404));
      // Caio never had it.
      expect((await Promise.all(routes(caio, anas.id))).map((r) => r.status)).toEqual(Array(8).fill(404));
      // Nothing changed.
      const kept = await list(ana, w, board);
      expect(kept.find((m) => m.id === mine.id)).toMatchObject({ body: "Beto's numbers", deletedAt: null });
      expect(kept.find((m) => m.id === anas.id)).toMatchObject({ deletedAt: null });
    },
    SERVER_TEST_MS,
  );
});

describe("the agent's private draft", () => {
  const draftFirst = (who: Person, w: string, agentId: string, channels: string[]) =>
    setChannels(
      who,
      w,
      agentId,
      channels.map((channelId) => ({ channelId, replyMode: "mention", draftFirst: true })),
    );

  test(
    "the agent's owner stops someone else's private draft without seeing it, as an admin learns of it; a plain member can't",
    async () => {
      const { workspaceId, w, general, ana, beto, lia } = await team();
      const caio = await memberOf(server, workspaceId, "Caio", email("caio"));
      await draftFirst(ana, w, lia.id, [general]);
      const anaSocket = await TestSocket.open(ana.browser, workspaceId);
      await anaSocket.subscribe(general);
      const model = holdModel();
      const asked = await post(beto, w, general, {
        body: `@${lia.handle} draft my resignation, reason ZEBRA-88`,
        clientId: "ps1",
      });
      await model.begun;
      const [run] = await server.deps.db
        .select()
        .from(schema.runs)
        .where(eq(schema.runs.sourceMessageId, asked.id));
      const privateDrafts = `${w}/agents/${lia.id}/private-drafts`;
      // A plain member neither learns of it nor stops it; the requester has their own Stop.
      expect((await call(caio, "GET", privateDrafts)).status).toBe(403);
      expect((await call(caio, "POST", `${privateDrafts}/stop`)).status).toBe(403);
      expect((await call(beto, "GET", privateDrafts)).status).toBe(403);
      // An admin learns only that one is running.
      expect((await call(ana, "GET", privateDrafts)).body).toEqual({ running: 1 });
      expect((await call(ana, "GET", `${w}/runs/${run?.id}`)).status).toBe(404);
      // So does the agent's owner without manage_agents (Caio made the owner), who stops it.
      await server.deps.db
        .update(schema.agents)
        .set({ ownerUserId: caio.user.id })
        .where(eq(schema.agents.id, lia.id));
      expect((await call(caio, "GET", privateDrafts)).body).toEqual({ running: 1 });
      expect((await call(caio, "GET", `${w}/runs/${run?.id}`)).status).toBe(404);
      const stopped = await call(caio, "POST", `${privateDrafts}/stop`);
      expect(stopped.body).toEqual({ stopped: 1 });
      model.release();
      await done();
      // A round trip on the same socket: every frame sent before it has arrived.
      await anaSocket.subscribe(general);
      const [after] = await server.deps.db
        .select()
        .from(schema.runs)
        .where(eq(schema.runs.id, String(run?.id)));
      expect(after?.status).toBe("canceled");
      expect((await call(ana, "GET", privateDrafts)).body).toEqual({ running: 0 });
      // Nothing the owner got names the run or carries its work: no run frame reached them.
      expect(JSON.stringify(anaSocket.frames)).not.toContain(String(run?.id));
      expect(
        anaSocket.frames.filter((f) => f.type === "event" && (f.event as RealtimeFrame).runId),
      ).toHaveLength(0);
      expect((await call(ana, "GET", `${w}/runs/${run?.id}`)).status).toBe(404);
      anaSocket.close();
    },
    SERVER_TEST_MS,
  );

  test(
    "a private draft stopped mid-sentence leaves the requester no draft of the half-written text",
    async () => {
      const { w, general, ana, beto, lia } = await team();
      await draftFirst(ana, w, lia.id, [general]);
      // The run's model streams half a sentence, then waits until the stop aborts it.
      const opts = server.runtime["opts"];
      const providerFor = opts.providerFor;
      let typed = () => {};
      const halfway = new Promise<void>((resolve) => {
        typed = resolve;
      });
      opts.providerFor = async (agent) => {
        const provider = await providerFor(agent);
        if ("error" in provider) return provider;
        return {
          kind: provider.kind,
          stream: (req) =>
            (async function* () {
              yield { type: "text" as const, text: "Dear boss, the reason is ZEBRA-91 and" };
              typed();
              await new Promise<void>((resolve) => req.signal.addEventListener("abort", () => resolve()));
              throw new Error("aborted");
            })(),
        };
      };
      holds.push(() => {
        opts.providerFor = providerFor;
      });
      await post(beto, w, general, { body: `@${lia.handle} draft my notice`, clientId: "ps4" });
      await halfway;
      expect((await call(ana, "POST", `${w}/agents/${lia.id}/private-drafts/stop`)).body).toEqual({
        stopped: 1,
      });
      await done();
      expect(await drafts(beto, w, general)).toEqual([]);
      expect(JSON.stringify(await list(beto, w, general))).not.toContain("ZEBRA-91");
    },
    SERVER_TEST_MS,
  );

  test(
    "a stop typed by the agent's owner stops someone else's private draft",
    async () => {
      const { workspaceId, w, general, ana, beto, lia } = await team();
      await draftFirst(ana, w, lia.id, [general]);
      const model = holdModel();
      const asked = await post(beto, w, general, { body: `@${lia.handle} write my notice`, clientId: "ps2" });
      await model.begun;
      const halt = await post(ana, w, general, { body: `@${lia.handle} stop`, clientId: "ps3" });
      model.release();
      await done();
      const started = await server.deps.db
        .select({ source: schema.runs.sourceMessageId, status: schema.runs.status })
        .from(schema.runs)
        .where(eq(schema.runs.agentId, lia.id));
      expect(started).toEqual([{ source: asked.id, status: "canceled" }]);
      // The stop asked for nothing: it reads neither as answered nor as unfinished, and names no run.
      const receipts = (await list(ana, w, general)).find((m) => m.id === halt.id)?.receipts;
      expect(receipts?.handled).toEqual([]);
      expect(receipts?.claimedBy).toEqual([]);
      expect(receipts?.interruptedBy ?? []).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "only the requester sees the draft and the run; it posts once, with the edit mark",
    async () => {
      const { workspaceId, w, general, ana, beto, lia } = await team();
      await draftFirst(ana, w, lia.id, [general]);
      const anaSocket = await TestSocket.open(ana.browser, workspaceId);
      const betoSocket = await TestSocket.open(beto.browser, workspaceId);
      await betoSocket.subscribe(general);
      const asked = await post(ana, w, general, {
        body: `@${lia.handle} what time on Saturday?`,
        clientId: "d1",
      });
      await done();
      const handledFor = async (who: Person, messageId: string) =>
        (await list(who, w, general)).find((m) => m.id === messageId)?.receipts.handled;

      const [run] = await runsOf(ana, w, lia.id);
      const created = await eventFor(anaSocket, "draft.created");
      const [draft] = await drafts(ana, w, general);
      expect(created.draft).toMatchObject({ id: draft?.id });
      expect(draft).toMatchObject({ agentId: lia.id, runId: run?.id, threadId: null });
      expect(draft?.body.length).toBeGreaterThan(0);
      // Nothing in the channel: no agent message, and no live text for Beto.
      expect(await agentLines(beto, w, general)).toHaveLength(0);
      const seen = betoSocket.frames
        .filter((f) => f.type === "event" && (f.event as RealtimeFrame).runId === run?.id)
        .map((f) => (f.event as RealtimeFrame).type);
      // Nothing names the run: the claim says who picked the message up, without the run's id.
      expect(seen).toEqual([]);
      expect(
        betoSocket.frames.some((f) => isEvent(f, "message.claimed") && f.event.messageId === asked.id),
      ).toBe(true);
      // Nor does the message's receipt, for anyone: the requester has the draft card.
      expect(await handledFor(beto, asked.id)).toEqual([]);
      expect(await handledFor(ana, asked.id)).toEqual([]);
      expect(await drafts(beto, w, general)).toEqual([]);
      expect((await call(beto, "POST", `${w}/drafts/${draft?.id}/post`, {})).status).toBe(404);
      expect((await call(beto, "POST", `${w}/drafts/${draft?.id}/discard`)).status).toBe(404);
      expect((await call(beto, "GET", `${w}/runs/${run?.id}`)).status).toBe(404);
      expect((await ok<{ run: Run }>(call(ana, "GET", `${w}/runs/${run?.id}`))).run.id).toBe(String(run?.id));

      const posted = await ok<Message>(
        call(ana, "POST", `${w}/drafts/${draft?.id}/post`, { body: "Saturday we open 8 to 12." }),
      );
      expect(posted).toMatchObject({
        author: { type: "agent", id: lia.id },
        body: "Saturday we open 8 to 12.",
        runId: null,
        meta: { draft: { by: ana.user.id, edited: true } },
      });
      await eventFor(betoSocket, "message.posted", (e) => (e.message as Message).id === posted.id);
      const again = await call(ana, "POST", `${w}/drafts/${draft?.id}/post`, {});
      expect(again.body.error.code).toBe("draft.gone");
      expect(await drafts(ana, w, general)).toEqual([]);
      // Changed before it was posted: the others read only what was posted. The run, with what the agent first
      // wrote, stays Ana's, and nothing names it.
      expect(await agentLines(beto, w, general)).toHaveLength(1);
      expect((await call(beto, "GET", `${w}/runs/${run?.id}`)).status).toBe(404);
      expect((await runsOf(beto, w, lia.id)).map((r) => r.id)).not.toContain(run?.id);
      expect(await handledFor(beto, asked.id)).toEqual([]);
      expect(JSON.stringify(await list(beto, w, general))).not.toContain(String(run?.id));

      // Posted as the agent wrote it, the run is no longer a secret.
      const monday = await post(ana, w, general, { body: `@${lia.handle} and Monday?`, clientId: "d3" });
      await done();
      const [third] = await drafts(ana, w, general);
      await ok(call(ana, "POST", `${w}/drafts/${third?.id}/post`, {}));
      expect((await ok<{ run: Run }>(call(beto, "GET", `${w}/runs/${third?.runId}`))).run.id).toBe(
        String(third?.runId),
      );
      expect(await agentLines(beto, w, general)).toHaveLength(2);
      expect(await handledFor(beto, monday.id)).toEqual([
        { agentId: lia.id, runId: String(third?.runId), status: "answered" },
      ]);

      // Discarding: it leaves the list and never posts afterwards.
      const sunday = await post(ana, w, general, { body: `@${lia.handle} and Sunday?`, clientId: "d2" });
      await done();
      const [second] = await drafts(ana, w, general);
      expect((await call(ana, "POST", `${w}/drafts/${second?.id}/discard`)).status).toBe(204);
      expect(await drafts(ana, w, general)).toEqual([]);
      expect((await call(ana, "POST", `${w}/drafts/${second?.id}/post`, {})).status).toBe(409);
      expect(await agentLines(beto, w, general)).toHaveLength(2);
      // A discarded draft's run stays the requester's, and nothing says it answered.
      expect((await call(beto, "GET", `${w}/runs/${second?.runId}`)).status).toBe(404);
      expect(await handledFor(beto, sunday.id)).toEqual([]);
      anaSocket.close();
      betoSocket.close();
    },
    SERVER_TEST_MS,
  );

  test(
    "a proposal or a debate opened from a draft run writes nothing others can list",
    async () => {
      const { workspaceId, w, general, ana, lia } = await team();
      const rui = await seedAgent(server, workspaceId, ana, `rui${n}`, [general]);
      await draftFirst(ana, w, lia.id, [general]);
      await post(ana, w, general, {
        body: `@${lia.handle} [[tool:propose_context_change {"context":"Client X gets 40% off, keep it quiet","title":"Discount","why":"asked"}]]`,
        clientId: "pr1",
      });
      await done();
      await post(ana, w, general, {
        body: `@${lia.handle} [[tool:open_debate {"title":"Price","goal":"Agree a price","agents":["${rui.handle}"],"open":true}]]`,
        clientId: "pr2",
      });
      await done();
      expect(
        await server.deps.db.select().from(schema.proposals).where(eq(schema.proposals.agentId, lia.id)),
      ).toEqual([]);
      expect(
        await server.deps.db.select().from(schema.debates).where(eq(schema.debates.workspaceId, workspaceId)),
      ).toEqual([]);
      expect(await agentLines(ana, w, general)).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "once a draft run ends, nobody reads the agent as still working, and after a discard neither",
    async () => {
      const { workspaceId, w, general, ana, beto, lia } = await team();
      await draftFirst(ana, w, lia.id, [general]);
      const betoSocket = await TestSocket.open(beto.browser, workspaceId);
      await betoSocket.subscribe(general);
      const asked = await post(ana, w, general, {
        body: `@${lia.handle} the stock of pads?`,
        clientId: "wk1",
      });
      await done();
      // The live receipts Beto got end with the agent no longer working on it, and no run named: no later claim
      // or receipt puts the agent back to work.
      const lastWord = () =>
        betoSocket.frames
          .filter(
            (f) =>
              (isEvent(f, "message.routed") || isEvent(f, "message.claimed")) &&
              f.event.messageId === asked.id,
          )
          .at(-1);
      // A round trip on the same socket: every frame sent before it has arrived.
      await betoSocket.subscribe(general);
      const last = lastWord();
      expect(last && isEvent(last, "message.routed") && last.event.claimedBy).toEqual([]);
      expect(JSON.stringify(last)).not.toContain("run_");
      const [draft] = await drafts(ana, w, general);
      expect((await call(ana, "POST", `${w}/drafts/${draft?.id}/discard`)).status).toBe(204);
      for (const who of [ana, beto]) {
        const receipts = (await list(who, w, general)).find((m) => m.id === asked.id)?.receipts;
        expect(receipts?.claimedBy).not.toContain(lia.id);
        expect(receipts?.handled).toEqual([]);
      }
      betoSocket.close();
    },
    SERVER_TEST_MS,
  );

  test(
    "someone's request queued behind another's draft, whose handoff to the next run fails, leaves the queue",
    async () => {
      const { workspaceId, w, general, ana, beto, lia } = await team();
      await draftFirst(ana, w, lia.id, [general]);
      const betoSocket = await TestSocket.open(beto.browser, workspaceId);
      await betoSocket.subscribe(general);
      const model = holdModel();
      await post(ana, w, general, { body: `@${lia.handle} the stock of pads?`, clientId: "wk4" });
      await model.begun;
      const waiting = await post(beto, w, general, {
        body: `@${lia.handle} and the discs?`,
        clientId: "wk5",
        delivery: "queue",
      });
      // The draft run ends and its queue goes to the next run, whose start fails.
      const runtime = server.runtime as unknown as Record<string, (...args: unknown[]) => unknown>;
      const startRun = runtime.startRun;
      const restore = () => {
        runtime.startRun = startRun as (...args: unknown[]) => unknown;
      };
      holds.push(restore);
      runtime.startRun = async () => {
        restore();
        throw new Error("database down");
      };
      model.release();
      await done();
      await betoSocket.subscribe(general);
      const last = betoSocket.frames
        .filter((f) => isEvent(f, "message.routed") && f.event.messageId === waiting.id)
        .at(-1);
      expect(last && isEvent(last, "message.routed") && last.event).toMatchObject({
        interruptedBy: [lia.id],
        queuedBy: [],
      });
      betoSocket.close();
    },
    SERVER_TEST_MS,
  );

  test(
    "someone's request held behind another's draft and cut at boot reads as unfinished, with no run named",
    async () => {
      const { w, general, ana, beto, lia } = await team();
      await draftFirst(ana, w, lia.id, [general]);
      await post(ana, w, general, { body: `@${lia.handle} the stock of pads?`, clientId: "wk2" });
      await done();
      const [run] = await runsOf(ana, w, lia.id);
      const waiting = await post(beto, w, general, {
        body: `@${lia.handle} and the discs?`,
        clientId: "wk3",
      });
      await done();
      // As a fall leaves it: Beto's message queued for the draft run's end.
      await server.deps.db
        .insert(schema.messageDispatches)
        .values({ messageId: waiting.id, agentId: lia.id, state: "queued", runId: String(run?.id) })
        .onConflictDoUpdate({
          target: [schema.messageDispatches.messageId, schema.messageDispatches.agentId],
          set: { state: "queued", runId: String(run?.id) },
        });
      await server.runtime.start();
      const receipts = (await list(beto, w, general)).find((m) => m.id === waiting.id)?.receipts;
      expect(receipts?.claimedBy).not.toContain(lia.id);
      expect(receipts?.interruptedBy).toEqual([lia.id]);
      expect(JSON.stringify(receipts)).not.toContain(String(run?.id));
    },
    SERVER_TEST_MS,
  );

  test(
    "a reaction from a draft run reaches no one else",
    async () => {
      const { workspaceId, w, general, ana, beto, lia } = await team();
      await draftFirst(ana, w, lia.id, [general]);
      const betoSocket = await TestSocket.open(beto.browser, workspaceId);
      await betoSocket.subscribe(general);
      const asked = await post(ana, w, general, {
        body: `@${lia.handle} [[tool:react {"emoji":"👍"}]] noted`,
        clientId: "mr1",
      });
      await done();
      expect(await drafts(ana, w, general)).toHaveLength(1);
      const reactions = await server.deps.db
        .select({ reaction: schema.emojiReactions.reaction })
        .from(schema.emojiReactions)
        .where(eq(schema.emojiReactions.messageId, asked.id));
      expect(reactions.map((r) => r.reaction)).not.toContain("👍");
      // Beto saw Ana's message, and nothing the run did.
      const seen = betoSocket.frames.filter((f) => isEvent(f, "message.reactions_updated"));
      expect(JSON.stringify(seen)).not.toContain("👍");
      betoSocket.close();
    },
    SERVER_TEST_MS,
  );

  test(
    "a draft posted while its run still works keeps the run closed until it ends",
    async () => {
      const { w, general, ana, beto, lia } = await team();
      await draftFirst(ana, w, lia.id, [general]);
      const [one, two] = holdModelCalls(2);
      await post(ana, w, general, { body: `@${lia.handle} the kiln temperature?`, clientId: "mid1" });
      await one?.begun;
      const [run] = await runsOf(ana, w, lia.id);
      await post(ana, w, general, { body: `@${lia.handle} and how long to cool?`, clientId: "mid2" });
      one?.release();
      // The first answer is a draft, and the run goes on to the second question.
      await two?.begun;
      await waitFor(async () => (await drafts(ana, w, general)).length === 1);
      const [first] = await drafts(ana, w, general);
      await ok(call(ana, "POST", `${w}/drafts/${first?.id}/post`, {}));
      expect((await call(beto, "GET", `${w}/runs/${run?.id}`)).status).toBe(404);
      two?.release();
      await done();
      const [second] = await drafts(ana, w, general);
      await ok(call(ana, "POST", `${w}/drafts/${second?.id}/post`, {}));
      expect((await call(beto, "GET", `${w}/runs/${run?.id}`)).status).toBe(200);
    },
    SERVER_TEST_MS,
  );

  test(
    "a run with two drafts opens only once both are posted: posting one keeps the other's text private",
    async () => {
      const { w, general, ana, beto, lia } = await team();
      await draftFirst(ana, w, lia.id, [general]);
      // The run waits in its model call, so the follow-up joins it instead of starting another.
      const model = holdModel();
      await post(ana, w, general, { body: `@${lia.handle} tell a long story about kilns`, clientId: "two1" });
      await model.begun;
      const [run] = await runsOf(ana, w, lia.id);
      await post(ana, w, general, { body: `@${lia.handle} and the cooling time?`, clientId: "two2" });
      model.release();
      await done();
      const both = await drafts(ana, w, general);
      expect(both.map((d) => d.runId)).toEqual([String(run?.id), String(run?.id)]);
      const [one, two] = both;
      await ok(call(ana, "POST", `${w}/drafts/${one?.id}/post`, {}));
      // The second draft still waits: its text is in the run, so the run stays the requester's.
      expect((await call(beto, "GET", `${w}/runs/${run?.id}`)).status).toBe(404);
      expect(await runsOf(beto, w, lia.id)).toEqual([]);
      await ok(call(ana, "POST", `${w}/drafts/${two?.id}/post`, {}));
      expect((await call(beto, "GET", `${w}/runs/${run?.id}`)).status).toBe(200);
    },
    SERVER_TEST_MS,
  );

  test(
    "a run with two drafts, one edited before its post: only the requester's view names the run",
    async () => {
      const { workspaceId, w, general, ana, beto, lia } = await team();
      await draftFirst(ana, w, lia.id, [general]);
      const anaSocket = await TestSocket.open(ana.browser, workspaceId);
      const betoSocket = await TestSocket.open(beto.browser, workspaceId);
      await anaSocket.subscribe(general);
      await betoSocket.subscribe(general);
      const model = holdModel();
      await post(ana, w, general, { body: `@${lia.handle} tell a long story about kilns`, clientId: "ed1" });
      await model.begun;
      const [run] = await runsOf(ana, w, lia.id);
      // The follow-up's answer has a tool step: its post shows the steps control to whoever has the run.
      await post(ana, w, general, {
        body: `@${lia.handle} [[tool:list_reminders {}]] and the cooling time?`,
        clientId: "ed2",
      });
      model.release();
      await done();
      const [one, two] = await drafts(ana, w, general);
      // One edited: the run stays Ana's. The unedited sibling names it to Ana alone.
      await ok(call(ana, "POST", `${w}/drafts/${one?.id}/post`, { body: "A short story." }));
      const sibling = await ok<Message>(call(ana, "POST", `${w}/drafts/${two?.id}/post`, {}));
      const posted = (s: TestSocket) =>
        eventFor(s, "message.posted", (e) => (e.message as Message).id === sibling.id);
      expect(((await posted(betoSocket)).message as Message).runId).toBeNull();
      expect(((await posted(anaSocket)).message as Message).runId).toBe(String(run?.id));
      // A resend of that post answers Ana with the run too.
      const [row] = await server.deps.db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, sibling.id));
      const [channel] = await server.deps.db
        .select()
        .from(schema.channels)
        .where(eq(schema.channels.id, general));
      if (!row || !channel) throw new Error("missing rows");
      expect((await resumePost(server.deps, row, channel)).runId).toBe(String(run?.id));
      // Ana's history keeps the run and its steps; she opens it.
      const mine = (await list(ana, w, general)).find((m) => m.id === sibling.id);
      expect(mine?.runId).toBe(String(run?.id));
      expect(mine?.meta.toolSteps ?? 0).toBeGreaterThan(0);
      expect((await call(ana, "GET", `${w}/runs/${run?.id}`)).status).toBe(200);
      // Beto: no run anywhere, and 404.
      expect((await call(beto, "GET", `${w}/runs/${run?.id}`)).status).toBe(404);
      expect(JSON.stringify(await list(beto, w, general))).not.toContain(String(run?.id));
      await betoSocket.subscribe(general);
      expect(JSON.stringify(betoSocket.frames)).not.toContain(String(run?.id));
      anaSocket.close();
      betoSocket.close();
    },
    SERVER_TEST_MS,
  );

  test(
    "the draft doesn't leak through a card or the runs list",
    async () => {
      const { workspaceId, w, general, ana, beto, lia } = await team();
      const sales = await seedChannel(server, workspaceId, { name: "sales", members: [ana, beto] });
      await draftFirst(ana, w, lia.id, [general]);
      // A question and an approval become cards in the channel, in everyone's sight: in a draft, neither goes out.
      await post(ana, w, general, {
        body: `@${lia.handle} [[tool:ask_user {"question":"Ana, do you confirm the 40% discount for client X?","choices":["yes","no"]}]]`,
        clientId: "v1",
      });
      await done();
      await post(ana, w, general, {
        body: `@${lia.handle} tell sales [[tool:post_message {"channel":"sales","text":"40% discount for client X"}]]`,
        clientId: "v2",
      });
      await done();
      expect(await agentLines(beto, w, general)).toEqual([]);
      expect(await agentLines(beto, w, sales)).toEqual([]);
      const { db } = server.deps;
      const runIds = (await runsOf(ana, w, lia.id)).map((r) => r.id);
      expect(runIds).toHaveLength(2);
      expect(await db.select().from(schema.questions).where(inArray(schema.questions.runId, runIds))).toEqual(
        [],
      );
      expect(await db.select().from(schema.approvals).where(inArray(schema.approvals.runId, runIds))).toEqual(
        [],
      );
      const mine = await drafts(ana, w, general);
      expect(mine).toHaveLength(2);

      // The runs list keeps the secret until the draft becomes a message, and so do the live runs.
      expect(await runsOf(beto, w, lia.id)).toEqual([]);
      await ok(call(ana, "POST", `${w}/drafts/${mine[0]?.id}/post`, {}));
      expect((await runsOf(beto, w, lia.id)).map((r) => r.id)).toEqual([String(mine[0]?.runId)]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a draft run's live state stays the requester's: the channel's live runs and the working list leave it out",
    async () => {
      const { workspaceId, w, general, ana, beto, lia } = await team();
      await draftFirst(ana, w, lia.id, [general]);
      const anaSocket = await TestSocket.open(ana.browser, workspaceId);
      const asked = await post(ana, w, general, {
        body: `@${lia.handle} [[slow:300]] client X's margin?`,
        clientId: "l1",
      });
      const run = await started(anaSocket, asked.id);
      const live = async (who: Person) =>
        (await ok<{ runs: ActiveRun[] }>(call(who, "GET", `${w}/channels/${general}/active-runs`))).runs.map(
          (r) => r.runId,
        );
      const working = async (who: Person) =>
        (await ok<{ runs: { runId: string }[] }>(call(who, "GET", `${w}/active-runs`))).runs.map(
          (r) => r.runId,
        );
      expect(await live(ana)).toEqual([String(run.runId)]);
      expect(await live(beto)).toEqual([]);
      expect(await working(beto)).toEqual([]);
      await done();
      anaSocket.close();
    },
    SERVER_TEST_MS,
  );

  test(
    "another person's request during a draft run gets its own run and draft",
    async () => {
      const { workspaceId, w, general, ana, beto, lia } = await team();
      await draftFirst(ana, w, lia.id, [general]);
      const anaSocket = await TestSocket.open(ana.browser, workspaceId);
      const first = await post(ana, w, general, {
        body: `@${lia.handle} [[slow:300]] client X's margin?`,
        clientId: "s1",
      });
      await started(anaSocket, first.id);
      await post(beto, w, general, { body: `@${lia.handle} the price of an oil change?`, clientId: "s2" });
      await done();
      expect(await drafts(ana, w, general)).toHaveLength(1);
      const [betoDraft] = await drafts(beto, w, general);
      expect(betoDraft).toBeDefined();
      // Two runs, one each: Ana's didn't read Beto's question, and each sees only their own.
      const anaRuns = await runsOf(ana, w, lia.id);
      const betoRuns = await runsOf(beto, w, lia.id);
      expect(anaRuns).toHaveLength(1);
      expect(betoRuns.map((r) => r.id)).toEqual([String(betoDraft?.runId)]);
      expect(anaRuns[0]?.id).not.toBe(betoRuns[0]?.id);
      anaSocket.close();
    },
    SERVER_TEST_MS,
  );

  test(
    "posting again a draft left posted without a message posts once",
    async () => {
      const { w, general, ana, beto, lia } = await team();
      await draftFirst(ana, w, lia.id, [general]);
      await post(ana, w, general, { body: `@${lia.handle} Saturday hours?`, clientId: "r1" });
      await done();
      const [draft] = await drafts(ana, w, general);
      const crash = () =>
        server.deps.db
          .update(schema.agentDrafts)
          .set({ status: "posted", decidedAt: new Date(), messageId: null })
          .where(eq(schema.agentDrafts.id, String(draft?.id)));
      // The process fell between closing the draft and posting: it stayed `posted` without a message. Posting again posts.
      await crash();
      // Meanwhile the run is still the requester's: `posted` alone doesn't open it.
      expect((await call(beto, "GET", `${w}/runs/${draft?.runId}`)).status).toBe(404);
      const posted = await ok<Message>(call(ana, "POST", `${w}/drafts/${draft?.id}/post`, {}));
      expect(await agentLines(beto, w, general)).toHaveLength(1);
      // It fell after posting and before keeping the message: posting again returns the same one, without a copy.
      await crash();
      expect((await ok<Message>(call(ana, "POST", `${w}/drafts/${draft?.id}/post`, {}))).id).toBe(posted.id);
      expect(await agentLines(beto, w, general)).toHaveLength(1);
      expect((await call(ana, "POST", `${w}/drafts/${draft?.id}/post`, {})).body.error.code).toBe(
        "draft.gone",
      );
    },
    SERVER_TEST_MS,
  );

  test(
    "a slow post: another member can't read the run until the posted message exists",
    async () => {
      const { w, general, ana, beto, lia } = await team();
      await draftFirst(ana, w, lia.id, [general]);
      await post(ana, w, general, { body: `@${lia.handle} Saturday hours?`, clientId: "w1" });
      await done();
      const [draft] = await drafts(ana, w, general);
      const runPath = `${w}/runs/${draft?.runId}`;
      // The message's insert, with the draft's link in the same transaction, waits.
      const hold = holdNextTransaction();
      const sent = call(ana, "POST", `${w}/drafts/${draft?.id}/post`, {});
      await hold.begun;
      // Midway: the draft is closed and its message isn't written yet.
      const [row] = await server.deps.db
        .select()
        .from(schema.agentDrafts)
        .where(eq(schema.agentDrafts.id, String(draft?.id)));
      expect([row?.status, row?.messageId]).toEqual(["posted", null]);
      expect((await call(beto, "GET", runPath)).status).toBe(404);
      expect(await runsOf(beto, w, lia.id)).toEqual([]);
      hold.release();
      const posted = await ok<Message>(sent);
      expect(posted.runId).toBe(String(draft?.runId));
      expect((await call(beto, "GET", runPath)).status).toBe(200);
    },
    SERVER_TEST_MS,
  );

  test(
    "a post that fails before its message goes in: the draft waits again and the run stays the requester's",
    async () => {
      const { w, general, ana, beto, lia } = await team();
      await draftFirst(ana, w, lia.id, [general]);
      await post(ana, w, general, { body: `@${lia.handle} Saturday hours?`, clientId: "x1" });
      await done();
      const [draft] = await drafts(ana, w, general);
      const failed = await failNextTransaction(() => call(ana, "POST", `${w}/drafts/${draft?.id}/post`, {}));
      expect(failed.status).toBe(500);
      expect((await drafts(ana, w, general)).map((d) => d.id)).toEqual([String(draft?.id)]);
      expect(await agentLines(ana, w, general)).toEqual([]);
      expect((await call(beto, "GET", `${w}/runs/${draft?.runId}`)).status).toBe(404);
      const posted = await ok<Message>(call(ana, "POST", `${w}/drafts/${draft?.id}/post`, {}));
      expect((await agentLines(ana, w, general)).map((m) => m.id)).toEqual([posted.id]);
      expect((await call(beto, "GET", `${w}/runs/${draft?.runId}`)).status).toBe(200);
    },
    SERVER_TEST_MS,
  );

  test(
    "a post whose effects fail is still one post, linked to its draft; the effects run again apart",
    async () => {
      const { workspaceId, w, general, ana, beto, lia } = await team();
      await draftFirst(ana, w, lia.id, [general]);
      await post(ana, w, general, { body: `@${lia.handle} Sunday hours?`, clientId: "x2" });
      await done();
      const [draft] = await drafts(ana, w, general);
      const betoSocket = await TestSocket.open(beto.browser, workspaceId);
      const unread = failUnread(beto.user.id);
      const res = await call(ana, "POST", `${w}/drafts/${draft?.id}/post`, {});
      expect(res.status).toBe(200);
      expect(unread.failed()).toBe(1);
      const posted = res.body as Message;
      // The unread count that failed reaches Beto from the retry.
      await eventFor(betoSocket, "channel.unread", (e) => e.channelId === general);
      betoSocket.close();
      expect(await drafts(ana, w, general)).toEqual([]);
      expect((await agentLines(beto, w, general)).map((m) => m.id)).toEqual([posted.id]);
      expect((await call(beto, "GET", `${w}/runs/${draft?.runId}`)).status).toBe(200);
      await done();
      const [row] = await server.deps.db
        .select({ pending: schema.messages.effectsPending })
        .from(schema.messages)
        .where(eq(schema.messages.id, posted.id));
      expect(row?.pending).toBe(false);
    },
    SERVER_TEST_MS,
  );

  test(
    "a post whose effects fail twice is finished by the tick a minute later",
    async () => {
      const { workspaceId, w, general, ana, beto, lia } = await team();
      await draftFirst(ana, w, lia.id, [general]);
      await post(ana, w, general, { body: `@${lia.handle} Saturday hours?`, clientId: "x3" });
      await done();
      const [draft] = await drafts(ana, w, general);
      const betoSocket = await TestSocket.open(beto.browser, workspaceId);
      // The post's effects fail, and so does the retry right after it.
      const unread = failUnread(beto.user.id, 2);
      const posted = await ok<Message>(call(ana, "POST", `${w}/drafts/${draft?.id}/post`, {}));
      await waitFor(async () => unread.failed() === 2);
      const pending = async () =>
        (
          await server.deps.db
            .select({ pending: schema.messages.effectsPending })
            .from(schema.messages)
            .where(eq(schema.messages.id, posted.id))
        )[0]?.pending;
      await server.runtime.tick();
      expect(await pending()).toBe(true);
      // A minute later the tick takes it up.
      await server.deps.db
        .update(schema.messages)
        .set({ createdAt: new Date(Date.now() - 2 * 60_000) })
        .where(eq(schema.messages.id, posted.id));
      await server.runtime.tick();
      expect(await pending()).toBe(false);
      await eventFor(betoSocket, "channel.unread", (e) => e.channelId === general);
      betoSocket.close();
    },
    SERVER_TEST_MS,
  );

  test(
    "a post whose effects keep failing doesn't hold back the next one",
    async () => {
      const { workspaceId, general, ana, beto, lia } = await team();
      const quiet = await seedChannel(server, workspaceId, { name: `quiet${n}`, members: [ana] });
      // Two agent posts left unsettled long ago: the older one's effects keep failing (Beto's unread count).
      const left = (channelId: string, at: string) => ({
        id: newId("msg"),
        workspaceId,
        channelId,
        authorKind: "agent" as const,
        authorId: lia.id,
        body: "left unsettled",
        effectsPending: true,
        createdAt: new Date(at),
      });
      const [stuck, next] = [left(general, "2000-01-01T00:00:00Z"), left(quiet, "2000-01-02T00:00:00Z")];
      await server.deps.db.insert(schema.messages).values([stuck, next]);
      failUnread(beto.user.id, 100);
      const pending = async (id: string) =>
        (
          await server.deps.db
            .select({ pending: schema.messages.effectsPending })
            .from(schema.messages)
            .where(eq(schema.messages.id, id))
        )[0]?.pending;
      // One at a time: the first sweep tries the stuck one, the next one gets its turn after.
      await resumeUnsettledAgentPosts(server.deps, 1);
      expect([await pending(stuck.id), await pending(next.id)]).toEqual([true, true]);
      await resumeUnsettledAgentPosts(server.deps, 1);
      expect([await pending(stuck.id), await pending(next.id)]).toEqual([true, false]);
      await server.deps.db
        .update(schema.messages)
        .set({ effectsPending: false })
        .where(eq(schema.messages.id, stuck.id));
    },
    SERVER_TEST_MS,
  );

  test(
    "a post deleted before its effects are resumed never goes out again",
    async () => {
      const { workspaceId, w, general, ana, beto, lia } = await team();
      await draftFirst(ana, w, lia.id, [general]);
      await post(ana, w, general, { body: `@${lia.handle} Monday hours?`, clientId: "x4" });
      await done();
      const [draft] = await drafts(ana, w, general);
      const unread = failUnread(beto.user.id, 2);
      const posted = await ok<Message>(call(ana, "POST", `${w}/drafts/${draft?.id}/post`, {}));
      await waitFor(async () => unread.failed() === 2);
      // A resume read the post before the delete, and runs after it.
      const [stale] = await server.deps.db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, posted.id));
      expect(stale?.effectsPending).toBe(true);
      expect((await call(ana, "DELETE", `${w}/messages/${posted.id}`)).status).toBe(204);
      const betoSocket = await TestSocket.open(beto.browser, workspaceId);
      await betoSocket.subscribe(general);
      const [channel] = await server.deps.db
        .select()
        .from(schema.channels)
        .where(eq(schema.channels.id, general));
      if (!stale || !channel) throw new Error("missing rows");
      await resumePost(server.deps, stale, channel);
      // Frames come in order: once a later message arrives, anything the resume sent has arrived before it.
      const later = await post(ana, w, general, { body: "next topic", clientId: "x5" });
      await eventFor(betoSocket, "message.posted", (e) => (e.message as Message).id === later.id);
      expect(
        betoSocket.frames.some(
          (f) => isEvent(f, "message.posted") && (f.event.message as Message).id === posted.id,
        ),
      ).toBe(false);
      const [row] = await server.deps.db
        .select({ pending: schema.messages.effectsPending })
        .from(schema.messages)
        .where(eq(schema.messages.id, posted.id));
      expect(row?.pending).toBe(false);
      betoSocket.close();
    },
    SERVER_TEST_MS,
  );

  test(
    "a discard that lands while another post is midway wins: that post writes nothing",
    async () => {
      const { w, general, ana, lia } = await team();
      await draftFirst(ana, w, lia.id, [general]);
      await post(ana, w, general, { body: `@${lia.handle} Monday hours?`, clientId: "x3" });
      await done();
      const [draft] = await drafts(ana, w, general);
      const id = String(draft?.id);
      const status = async () =>
        (
          await server.deps.db
            .select({ status: schema.agentDrafts.status })
            .from(schema.agentDrafts)
            .where(eq(schema.agentDrafts.id, id))
        )[0]?.status;
      // A first click closed the draft and is midway; a second click goes on to write the message.
      await server.deps.db
        .update(schema.agentDrafts)
        .set({ status: "posted" })
        .where(eq(schema.agentDrafts.id, id));
      const held = holdNextTransaction();
      const second = call(ana, "POST", `${w}/drafts/${id}/post`, {});
      await held.begun;
      // The first click fails and puts the draft back; the person discards it.
      await server.deps.db
        .update(schema.agentDrafts)
        .set({ status: "pending" })
        .where(eq(schema.agentDrafts.id, id));
      expect((await call(ana, "POST", `${w}/drafts/${id}/discard`, {})).status).toBe(204);
      held.release();
      const late = await second;
      expect([late.status, late.body?.error?.code]).toEqual([409, "draft.gone"]);
      expect(await agentLines(ana, w, general)).toEqual([]);
      expect(await status()).toBe("discarded");
    },
    SERVER_TEST_MS,
  );

  test(
    "a delegation from a draft's run stays the asker's until the draft is posted",
    async () => {
      const { workspaceId, w, general, ana, beto, lia } = await team();
      const rui = await seedAgent(server, workspaceId, ana, `rui${n}`, [general]);
      await draftFirst(ana, w, lia.id, [general]);
      await post(ana, w, general, {
        body: `@${lia.handle} [[tool:delegate_to_agent {"handle":"${rui.handle}","question":"the secret price list?"}]]`,
        clientId: "dl1",
      });
      await done();
      const [asked] = await runsOf(ana, w, rui.id);
      expect(asked?.what).toContain("secret price list");
      expect(await runsOf(beto, w, rui.id)).toEqual([]);
      expect((await call(beto, "GET", `${w}/runs/${asked?.id}`)).status).toBe(404);
    },
    SERVER_TEST_MS,
  );

  test(
    "a draft closed for a post that never went in stays its person's to post or to discard",
    async () => {
      const { w, general, ana, lia } = await team();
      await draftFirst(ana, w, lia.id, [general]);
      await post(ana, w, general, { body: `@${lia.handle} Monday hours?`, clientId: "x4" });
      await done();
      await post(ana, w, general, { body: `@${lia.handle} Tuesday hours?`, clientId: "x5" });
      await done();
      const [first, second] = await drafts(ana, w, general);
      // The process fell after a click closed them and before their messages went in.
      await server.deps.db
        .update(schema.agentDrafts)
        .set({ status: "posted" })
        .where(inArray(schema.agentDrafts.id, [String(first?.id), String(second?.id)]));
      expect((await drafts(ana, w, general)).map((d) => d.id)).toEqual([
        String(first?.id),
        String(second?.id),
      ]);
      expect((await call(ana, "POST", `${w}/drafts/${first?.id}/discard`, {})).status).toBe(204);
      const posted = await ok<Message>(call(ana, "POST", `${w}/drafts/${second?.id}/post`, {}));
      expect((await agentLines(ana, w, general)).map((m) => m.id)).toEqual([posted.id]);
      expect(await drafts(ana, w, general)).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a private channel and a DM answer directly, even with draft-first on",
    async () => {
      const { workspaceId, w, general, ana, lia } = await team();
      const board = await seedChannel(server, workspaceId, {
        name: "board",
        visibility: "private",
        members: [ana],
      });
      await addToChannel(server, board, { type: "agent", id: lia.id });
      await draftFirst(ana, w, lia.id, [general, board]);
      await post(ana, w, board, { body: `@${lia.handle} the month's summary?`, clientId: "p1" });
      const { channelId: dm } = await ok<{ channelId: string }>(
        call(ana, "POST", `${w}/dms`, { agentId: lia.id }),
      );
      await post(ana, w, dm, { body: "hi", clientId: "p2" });
      await done();
      expect(await agentLines(ana, w, board)).toHaveLength(1);
      expect(await agentLines(ana, w, dm)).toHaveLength(1);
      expect(await drafts(ana, w, board)).toEqual([]);
    },
    SERVER_TEST_MS,
  );
});
