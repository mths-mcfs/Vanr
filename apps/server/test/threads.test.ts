// The threads routes over HTTP: create, read, edit, the state actions, the lists and who may do what.
//
// Messages come from `postMessage` (messages.ts), the function the chat route calls when it saves a post:
// the chat route (S6) comes later. Following and unfollowing a thread are chat routes too, so they wait
// with it. Ana owns the workspace; Beto and Caio are members; #sales is private with Ana and Beto.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { eq, inArray } from "drizzle-orm";
import { roleOf, waitingFor } from "../src/assignments/core";
import { MAX_TURNS } from "../src/assignments/state";
import { channelInWorkspace } from "../src/channels";
import { listMessages, postMessage } from "../src/messages";
import type { RealtimeEvent } from "../src/realtime/hub";
import type { RunningServer } from "../src/server";
import { threadInfos } from "../src/threads";
import { Browser, body, SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { swapPrincipal } from "./principal";
import { memberOf, type Person, seedChannel, seedWorkspace } from "./seed";

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@threads.test`;
const W = (workspaceId: string) => `/api/v1/workspaces/${workspaceId}`;

async function team() {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, ana, "Team");
  const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
  const caio = await memberOf(server, workspaceId, "Caio", email("caio"));
  const sales = await seedChannel(server, workspaceId, {
    name: "sales",
    visibility: "private",
    members: [ana, beto],
  });
  return { workspaceId, general, sales, ana, beto, caio };
}

async function post(
  workspaceId: string,
  channelId: string,
  who: Person,
  text: string,
  opts: { threadId?: string; clientId?: string } = {},
) {
  const channel = await channelInWorkspace(server.deps.db, workspaceId, channelId);
  if (!channel) throw new Error("no channel");
  const { message } = await postMessage(server.deps, {
    workspaceId,
    channel,
    author: { type: "person", id: who.user.id },
    body: text,
    clientId: opts.clientId ?? null,
    threadId: opts.threadId ?? null,
  });
  return message;
}

const call = (who: Person, path: string, method = "GET", data?: unknown) =>
  who.browser.json(path, method, data);
const ok = async (res: Response, status = 200) => {
  if (res.status !== status) throw new Error(`expected ${status}, got ${res.status}: ${await res.text()}`);
  return body(res);
};
const failure = async (res: Response) => ({ status: res.status, code: (await body(res)).error?.code });

describe("threads", () => {
  test(
    "moving hides the root before the channel page limit, preserves the thread, and return restores it",
    async () => {
      const { workspaceId, general, ana } = await team();
      const older = await post(workspaceId, general, ana, "Earlier channel message");
      const root = await post(workspaceId, general, ana, "Move this topic");
      const reply = await post(workspaceId, general, ana, "Keep this reply", { threadId: root.id });
      const path = `${W(workspaceId)}/threads/${root.id}`;
      const channelPage = () => listMessages(server.deps.db, { channelId: general, limit: 1 });
      expect((await channelPage()).map((m) => m.id)).toEqual([root.id]);
      expect((await ok(await call(ana, `${path}/move`, "POST"))).context.moved).toBe(true);
      expect((await channelPage()).map((m) => m.id)).toEqual([older.id]);
      expect(await ok(await call(ana, path))).toMatchObject({
        openingText: "Move this topic",
        replyCount: 1,
        context: { moved: true },
      });
      expect((await ok(await call(ana, `${W(workspaceId)}/threads`))).threads).toContainEqual(
        expect.objectContaining({ id: root.id }),
      );
      expect(
        (await listMessages(server.deps.db, { channelId: general, threadId: root.id, limit: 1 })).map(
          (m) => m.id,
        ),
      ).toEqual([reply.id]);
      expect((await ok(await call(ana, `${path}/return`, "POST"))).context.moved).toBe(false);
      expect((await channelPage()).map((m) => m.id)).toEqual([root.id]);
    },
    SERVER_TEST_MS,
  );

  test(
    "an explicitly opened thread records its first reply once, including concurrent replies",
    async () => {
      const { workspaceId, general, ana } = await team();
      const root = await post(workspaceId, general, ana, "Opened before replies");
      const path = `${W(workspaceId)}/threads/${root.id}`;
      const opened = await ok(
        await call(ana, `${W(workspaceId)}/threads`, "POST", {
          channelId: general,
          messageId: root.id,
          title: "Topic",
        }),
        201,
      );
      expect(opened.firstReplyAt).toBeNull();
      const channel = await channelInWorkspace(server.deps.db, workspaceId, general);
      if (!channel) throw new Error("no channel");
      const replyAt = (at: string) =>
        postMessage(
          { ...server.deps, now: () => new Date(at) },
          {
            workspaceId,
            channel,
            author: { type: "person", id: ana.user.id },
            body: "Reply",
            clientId: null,
            threadId: root.id,
          },
        );
      const firstTimes = ["2030-01-01T00:00:00.000Z", "2030-01-01T00:00:01.000Z"];
      await Promise.all(firstTimes.map(replyAt));
      const first = await ok(await call(ana, path));
      expect(first.replyCount).toBe(2);
      expect(firstTimes).toContain(first.firstReplyAt);
      await replyAt("2030-01-02T00:00:00.000Z");
      await Promise.all([replyAt("2030-01-03T00:00:00.000Z"), replyAt("2030-01-04T00:00:00.000Z")]);
      expect(await ok(await call(ana, path))).toMatchObject({
        replyCount: 5,
        firstReplyAt: first.firstReplyAt,
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "create, edit, close, move, archive, list and remove",
    async () => {
      const { workspaceId, general, ana, beto } = await team();
      const root = await post(workspaceId, general, ana, "Website launch");
      const info = await ok(
        await call(ana, `${W(workspaceId)}/threads`, "POST", {
          channelId: general,
          messageId: root.id,
          title: "Site",
        }),
        201,
      );
      expect(info).toMatchObject({
        id: root.id,
        state: "open",
        title: "Site",
        openingText: "Website launch",
        channelName: "general",
        venue: "channel",
        following: true,
        manageable: true,
        opener: { type: "person", id: ana.user.id },
      });
      await post(workspaceId, general, beto, "I'll review it", { threadId: root.id });
      const seen = await ok(await call(beto, `${W(workspaceId)}/threads/${root.id}`));
      expect(seen).toMatchObject({ replyCount: 1, following: true, manageable: false });
      expect(seen.participants).toEqual([
        { type: "person", id: ana.user.id },
        { type: "person", id: beto.user.id },
      ]);
      expect(seen.lastMessage).toMatchObject({
        author: { type: "person", id: beto.user.id },
        excerpt: "I'll review it",
      });

      expect(
        (await failure(await call(beto, `${W(workspaceId)}/threads/${root.id}`, "PATCH", { title: "x" })))
          .status,
      ).toBe(403);
      expect(
        (await ok(await call(ana, `${W(workspaceId)}/threads/${root.id}`, "PATCH", { title: "New site" })))
          .title,
      ).toBe("New site");

      const act = (action: string) => call(ana, `${W(workspaceId)}/threads/${root.id}/${action}`, "POST");
      expect((await ok(await act("close"))).state).toBe("closed");
      expect(await failure(await act("close"))).toEqual({ status: 409, code: "thread.invalid_state" });
      expect((await ok(await act("reopen"))).state).toBe("open");
      expect((await ok(await act("move"))).context.moved).toBe(true);
      expect(await failure(await act("move"))).toEqual({ status: 409, code: "thread.already_moved" });
      expect((await ok(await act("return"))).context.moved).toBe(false);
      expect(await failure(await act("return"))).toEqual({ status: 409, code: "thread.not_moved" });
      expect((await failure(await act("explode"))).status).toBe(404);

      const all = await ok(await call(beto, `${W(workspaceId)}/threads`));
      expect(all.threads.map((t: { id: string }) => t.id)).toContain(root.id);
      const inGeneral = (q: string) =>
        call(beto, `${W(workspaceId)}/channels/${general}/threads?q=${encodeURIComponent(q)}`);
      expect((await ok(await inGeneral("launch"))).threads).toHaveLength(1);
      expect((await ok(await inGeneral("none of that"))).threads).toHaveLength(0);

      await ok(await act("archive"));
      expect(
        (await ok(await call(beto, `${W(workspaceId)}/threads`))).threads.some(
          (t: { id: string }) => t.id === root.id,
        ),
      ).toBe(false);
      expect(
        (await ok(await call(beto, `${W(workspaceId)}/threads?tab=archived`))).threads.map(
          (t: { id: string }) => t.id,
        ),
      ).toEqual([root.id]);
      expect((await ok(await act("unarchive"))).state).toBe("open");

      expect((await failure(await call(beto, `${W(workspaceId)}/threads/${root.id}`, "DELETE"))).status).toBe(
        403,
      );
      expect((await call(ana, `${W(workspaceId)}/threads/${root.id}`, "DELETE")).status).toBe(204);
      expect((await failure(await call(ana, `${W(workspaceId)}/threads/${root.id}`))).status).toBe(404);
      // The replies stay: only the thread's state went.
      const [kept] = await server.deps.db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.threadId, root.id));
      expect(kept?.body).toBe("I'll review it");
    },
    SERVER_TEST_MS,
  );

  test(
    "the limits of what a thread request takes: title and search 200, a cut of 500 messages, ids of 64",
    async () => {
      const { workspaceId, general, ana } = await team();
      const root = await post(workspaceId, general, ana, "limits");
      const reply = await post(workspaceId, general, ana, "r", { threadId: root.id });
      const thread = `${W(workspaceId)}/threads/${root.id}`;
      expect((await call(ana, thread, "PATCH", { title: "t".repeat(200) })).status).toBe(200);
      expect((await failure(await call(ana, thread, "PATCH", { title: "t".repeat(201) }))).status).toBe(400);
      expect((await call(ana, `${W(workspaceId)}/threads?q=${"q".repeat(200)}`)).status).toBe(200);
      expect((await failure(await call(ana, `${W(workspaceId)}/threads?q=${"q".repeat(201)}`))).status).toBe(
        400,
      );
      expect(
        (await call(ana, thread, "PATCH", { omittedMessageIds: Array(500).fill(reply.id) })).status,
      ).toBe(200);
      expect(
        (await failure(await call(ana, thread, "PATCH", { omittedMessageIds: Array(501).fill(reply.id) })))
          .status,
      ).toBe(400);
      expect(
        (await failure(await call(ana, thread, "PATCH", { lastMessageId: "m".repeat(65) }))).status,
      ).toBe(400);
      expect(
        (await failure(await call(ana, `${W(workspaceId)}/threads?cursor=${"c".repeat(201)}`))).status,
      ).toBe(400);
      const create = (title: string) =>
        call(ana, `${W(workspaceId)}/threads`, "POST", { channelId: general, messageId: root.id, title });
      expect((await failure(await create("t".repeat(201)))).status).toBe(400);
    },
    SERVER_TEST_MS,
  );

  test(
    "the list pages by cursor",
    async () => {
      const { workspaceId, general, ana } = await team();
      for (let i = 0; i < 5; i++) {
        const m = await post(workspaceId, general, ana, `subject ${i}`);
        await post(workspaceId, general, ana, "reply", { threadId: m.id });
      }
      const first = await ok(await call(ana, `${W(workspaceId)}/threads?limit=3`));
      expect(first.threads).toHaveLength(3);
      expect(first.nextCursor).not.toBeNull();
      const second = await ok(
        await call(ana, `${W(workspaceId)}/threads?limit=3&cursor=${first.nextCursor}`),
      );
      expect(second.threads).toHaveLength(2);
      expect(second.nextCursor).toBeNull();
      expect(new Set([...first.threads, ...second.threads].map((t: { id: string }) => t.id)).size).toBe(5);
      expect((await failure(await call(ana, `${W(workspaceId)}/threads?cursor=not-a-cursor`))).status).toBe(
        400,
      );
      expect((await failure(await call(ana, `${W(workspaceId)}/threads?limit=101`))).status).toBe(400);
    },
    SERVER_TEST_MS,
  );

  test(
    "opening a thread that already exists answers it as it is: a reader can't rename, reopen or take it over",
    async () => {
      const { workspaceId, general, ana, beto, caio } = await team();
      const root = await post(workspaceId, general, ana, "Ana's topic");
      const open = (who: Person, title?: string) =>
        call(who, `${W(workspaceId)}/threads`, "POST", { channelId: general, messageId: root.id, title });
      await ok(await open(ana, "Original"), 201);
      await post(workspaceId, general, beto, "a reply", { threadId: root.id });
      await ok(await call(ana, `${W(workspaceId)}/threads/${root.id}/close`, "POST"));
      const before = await ok(await call(ana, `${W(workspaceId)}/threads/${root.id}`));

      const events: RealtimeEvent[] = [];
      const off = server.deps.hub.onPublish((_, e) => {
        if (e.type === "thread.info_changed") events.push(e);
      });
      try {
        const again = await ok(await open(caio, "Hijacked"), 200);
        expect(again).toMatchObject({
          title: "Original",
          state: "closed",
          manageable: false,
          following: false,
        });
        await ok(await open(ana, "Renamed by POST"), 200);
      } finally {
        off();
      }
      expect(events).toEqual([]);
      const after = await ok(await call(ana, `${W(workspaceId)}/threads/${root.id}`));
      expect(after).toEqual(before);
      const [row] = await server.deps.db.select().from(schema.threads).where(eq(schema.threads.id, root.id));
      expect(row).toMatchObject({ title: "Original", state: "closed", createdById: ana.user.id });
      const follows = await server.deps.db
        .select({ userId: schema.threadSubscriptions.userId })
        .from(schema.threadSubscriptions)
        .where(eq(schema.threadSubscriptions.threadId, root.id));
      expect(follows.map((f) => f.userId)).not.toContain(caio.user.id);
    },
    SERVER_TEST_MS,
  );

  test(
    "a PATCH with nothing to change is rejected at the edge with 400, for whoever manages the thread",
    async () => {
      const { workspaceId, general, ana } = await team();
      const root = await post(workspaceId, general, ana, "empty patch");
      await post(workspaceId, general, ana, "r", { threadId: root.id });
      const patch = (data: unknown) => call(ana, `${W(workspaceId)}/threads/${root.id}`, "PATCH", data);
      expect(await failure(await patch({}))).toEqual({ status: 400, code: "invalid_request" });
      expect(await failure(await patch({ unknown: "field" }))).toEqual({
        status: 400,
        code: "invalid_request",
      });
      expect((await call(ana, `${W(workspaceId)}/threads/${root.id}`, "PATCH")).status).toBe(400);
      expect((await ok(await patch({ title: "" }))).title).toBe("");
    },
    SERVER_TEST_MS,
  );

  test(
    "a thread starts only from a top-level message of that channel, and the context cut stays in the thread",
    async () => {
      const { workspaceId, general, sales, ana, beto } = await team();
      const root = await post(workspaceId, general, ana, "root");
      const reply = await post(workspaceId, general, beto, "reply", { threadId: root.id });
      const other = await post(workspaceId, sales, ana, "elsewhere");
      const create = (messageId: string, channelId = general) =>
        call(ana, `${W(workspaceId)}/threads`, "POST", { channelId, messageId });
      expect(await failure(await create(reply.id))).toEqual({ status: 409, code: "thread.not_root" });
      expect((await failure(await create(other.id))).status).toBe(404);
      expect((await failure(await create(root.id, sales))).status).toBe(404);

      const patch = (data: unknown) => call(ana, `${W(workspaceId)}/threads/${root.id}`, "PATCH", data);
      expect((await failure(await patch({ omittedMessageIds: [other.id] }))).status).toBe(400);
      const cut = await ok(await patch({ omittedMessageIds: [reply.id], lastMessageId: reply.id }));
      expect(cut.context).toMatchObject({ omittedMessageIds: [reply.id], lastMessageId: reply.id });
    },
    SERVER_TEST_MS,
  );

  test(
    "two people acting on the same thread at once: one action wins and the other gets a conflict",
    async () => {
      const { workspaceId, general, ana } = await team();
      const root = await post(workspaceId, general, ana, "race");
      await post(workspaceId, general, ana, "reply", { threadId: root.id });
      const act = (action: string) => call(ana, `${W(workspaceId)}/threads/${root.id}/${action}`, "POST");

      const closes = await Promise.all(Array.from({ length: 6 }, () => act("close")));
      expect(closes.map((r) => r.status).sort()).toEqual([200, 409, 409, 409, 409, 409]);
      await ok(await act("reopen"));

      const moves = await Promise.all(Array.from({ length: 4 }, () => act("move")));
      expect(moves.map((r) => r.status).sort()).toEqual([200, 409, 409, 409]);

      // archive (open or closed -> archived) against close (open -> closed): close then archive is fine, but
      // once an archive went through nothing closes the thread again.
      // The winners are counted by the action asked: the body is read after the write and may already
      // show the other action's state.
      const asked = ["archive", "close", "archive", "close"];
      const mixed = await Promise.all(asked.map(act));
      const won = asked.filter((_, i) => mixed[i]?.status === 200);
      expect(won.filter((s) => s === "archive").length).toBeLessThanOrEqual(1);
      expect(won.filter((s) => s === "close").length).toBeLessThanOrEqual(1);
      const [row] = await server.deps.db.select().from(schema.threads).where(eq(schema.threads.id, root.id));
      expect(row?.state).toBe(won.includes("archive") ? "archived" : "closed");
    },
    SERVER_TEST_MS,
  );
});

describe("threads: who may see and change them", () => {
  test(
    "a private channel's thread is invisible to whoever isn't in it, in the lists and by id",
    async () => {
      const { workspaceId, sales, ana, beto, caio } = await team();
      const root = await post(workspaceId, sales, ana, "private plan");
      await post(workspaceId, sales, beto, "ok", { threadId: root.id });
      const ids = async (who: Person, path: string) =>
        (await ok(await call(who, path))).threads.map((t: { id: string }) => t.id);
      expect(await ids(beto, `${W(workspaceId)}/threads`)).toContain(root.id);
      expect(await ids(caio, `${W(workspaceId)}/threads`)).not.toContain(root.id);
      expect(await ids(caio, `${W(workspaceId)}/threads?mine=true`)).not.toContain(root.id);
      expect((await failure(await call(caio, `${W(workspaceId)}/threads/${root.id}`))).status).toBe(404);
      expect((await failure(await call(caio, `${W(workspaceId)}/channels/${sales}/threads`))).status).toBe(
        404,
      );
      expect(
        (await failure(await call(caio, `${W(workspaceId)}/threads/${root.id}/close`, "POST"))).status,
      ).toBe(404);
      expect((await failure(await call(caio, `${W(workspaceId)}/threads/${root.id}`, "DELETE"))).status).toBe(
        404,
      );
      expect(
        (
          await failure(
            await call(caio, `${W(workspaceId)}/threads`, "POST", { channelId: sales, messageId: root.id }),
          )
        ).status,
      ).toBe(404);
    },
    SERVER_TEST_MS,
  );

  test(
    "who opened the thread and an admin manage it; a member who only replied doesn't",
    async () => {
      const { workspaceId, general, ana, beto, caio } = await team();
      const admin = await memberOf(server, workspaceId, "Dora", email("dora"), "admin");
      const root = await post(workspaceId, general, beto, "Beto's topic");
      await ok(
        await call(beto, `${W(workspaceId)}/threads`, "POST", { channelId: general, messageId: root.id }),
        201,
      );
      await post(workspaceId, general, caio, "a reply", { threadId: root.id });
      const close = (who: Person) => call(who, `${W(workspaceId)}/threads/${root.id}/close`, "POST");
      expect((await failure(await close(caio))).status).toBe(403);
      expect((await ok(await close(beto))).state).toBe("closed");
      expect((await ok(await call(admin, `${W(workspaceId)}/threads/${root.id}/reopen`, "POST"))).state).toBe(
        "open",
      );
      expect((await ok(await call(ana, `${W(workspaceId)}/threads/${root.id}`))).manageable).toBe(true);
    },
    SERVER_TEST_MS,
  );

  test(
    "without a session the threads answer 401, and another workspace's person gets 404",
    async () => {
      const { workspaceId, general, ana } = await team();
      const root = await post(workspaceId, general, ana, "root");
      const anon = new Browser(server.url);
      expect((await anon.json(`${W(workspaceId)}/threads`, "GET")).status).toBe(401);
      expect((await anon.json(`${W(workspaceId)}/threads/${root.id}/close`, "POST")).status).toBe(401);
      const stranger = await signedIn(server, "Eva", email("eva"));
      expect((await failure(await call(stranger, `${W(workspaceId)}/threads`))).status).toBe(404);
      expect(
        (await failure(await call(stranger, `${W(workspaceId)}/threads/${root.id}`, "PATCH", { title: "x" })))
          .status,
      ).toBe(404);
    },
    SERVER_TEST_MS,
  );

  test(
    "every change tells the channel with thread.info_changed",
    async () => {
      const { workspaceId, general, ana, beto } = await team();
      const events: { target: string; event: RealtimeEvent }[] = [];
      const off = server.deps.hub.onPublish((target, event) => {
        if (event.type === "thread.info_changed") events.push({ target, event });
      });
      try {
        const root = await post(workspaceId, general, ana, "watched");
        await post(workspaceId, general, beto, "first reply", { threadId: root.id });
        await ok(await call(ana, `${W(workspaceId)}/threads/${root.id}/close`, "POST"));
        await ok(await call(ana, `${W(workspaceId)}/threads/${root.id}`, "PATCH", { title: "Renamed" }));
        expect((await call(ana, `${W(workspaceId)}/threads/${root.id}`, "DELETE")).status).toBe(204);
        expect(
          events.map((e) => [
            e.event.threadId,
            e.event.state ?? null,
            e.event.title ?? null,
            e.event.removed ?? false,
          ]),
        ).toEqual([
          [root.id, "open", "", false],
          [root.id, "closed", "", false],
          [root.id, "closed", "Renamed", false],
          [root.id, null, null, true],
        ]);
        expect(events.every((e) => e.event.channelId === general)).toBe(true);
      } finally {
        off();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "threadInfos hides retracted last-reply and root excerpts, keeps first-seen participant order, and batches assignments in O(1) SQL",
    async () => {
      const { workspaceId, general, sales, ana, beto, caio } = await team();
      const db = server.deps.db;
      const now = new Date("2030-06-01T12:00:00.000Z");

      // 1. Retracted root + retracted last reply + participant order with same-timestamp tie-breaker
      const root1 = await post(workspaceId, general, ana, "Secret opening text");
      await db
        .update(schema.messages)
        .set({ meta: { retracted: { at: now.toISOString(), by: { type: "person", id: ana.user.id } } } })
        .where(eq(schema.messages.id, root1.id));
      await ok(
        await call(ana, `${W(workspaceId)}/threads`, "POST", { channelId: general, messageId: root1.id }),
        201,
      );
      const t1 = new Date("2030-06-01T12:00:01.000Z");
      const t2 = new Date("2030-06-01T12:00:02.000Z");
      const t3 = new Date("2030-06-01T12:00:03.000Z");
      // Same timestamp t1: Caio has smaller id than Beto, and Beto posts again at t2 with an even smaller id.
      // First-seen order must still be [Ana (opener), Caio (t1, msg_b), Beto (t1, msg_c)].
      await db.insert(schema.messages).values([
        {
          id: `msg_c_${newId("r")}`,
          workspaceId,
          channelId: general,
          threadId: root1.id,
          authorKind: "person",
          authorId: beto.user.id,
          body: "Beto first",
          createdAt: t1,
        },
        {
          id: `msg_b_${newId("r")}`,
          workspaceId,
          channelId: general,
          threadId: root1.id,
          authorKind: "person",
          authorId: caio.user.id,
          body: "Caio earlier id at t1",
          createdAt: t1,
        },
        {
          id: `msg_a_${newId("r")}`,
          workspaceId,
          channelId: general,
          threadId: root1.id,
          authorKind: "person",
          authorId: beto.user.id,
          body: "Beto second smaller id at t2",
          createdAt: t2,
        },
        {
          id: `msg_d_${newId("r")}`,
          workspaceId,
          channelId: general,
          threadId: root1.id,
          authorKind: "person",
          authorId: ana.user.id,
          body: "Retracted last reply body should never leak",
          meta: { retracted: { at: t3.toISOString(), by: { type: "person", id: ana.user.id } } },
          createdAt: t3,
        },
      ]);

      // 2. Long (>140 chars) last reply excerpt truncation parity
      const root2 = await post(workspaceId, general, beto, "A".repeat(200));
      await post(workspaceId, general, caio, "B".repeat(200), { threadId: root2.id });

      // 3. Multiple threads with assignments covering role/blockedOnYou rules and O(1) SQL
      const agent = await swapPrincipal(db, {
        id: newId("agt"),
        workspaceId,
        name: "Helper",
        handle: "helper",
        ownerUserId: ana.user.id,
        model: "fake",
        appearance: { color: "#5e6ad2", eyes: "dots", adornment: "none" },
      });
      const asgThreadIds: string[] = [];
      const asgIds: string[] = [];
      const specs: {
        channelId: string;
        ownerId: string;
        status: "active" | "paused" | "done";
        ceiling?: "usd" | null;
        betoRole?: "decide" | "comment";
        pendingDecision?: boolean;
        pendingJoin?: boolean;
        stuckTurns?: boolean;
      }[] = [
        { channelId: general, ownerId: ana.user.id, status: "active", pendingDecision: true },
        {
          channelId: general,
          ownerId: ana.user.id,
          status: "paused",
          ceiling: "usd",
          betoRole: "decide",
        },
        { channelId: general, ownerId: ana.user.id, status: "active", betoRole: "decide", stuckTurns: true },
        { channelId: sales, ownerId: beto.user.id, status: "active", pendingJoin: true },
        { channelId: general, ownerId: ana.user.id, status: "done", pendingDecision: true },
      ];
      for (const [i, sp] of specs.entries()) {
        const r = await post(workspaceId, sp.channelId, sp.ownerId === ana.user.id ? ana : beto, `Asg ${i}`);
        await post(workspaceId, sp.channelId, beto, `Reply ${i}`, { threadId: r.id });
        asgThreadIds.push(r.id);
        const asgId = newId("asg");
        asgIds.push(asgId);
        await db.insert(schema.assignments).values({
          id: asgId,
          workspaceId,
          channelId: sp.channelId,
          threadId: r.id,
          agentId: agent.id,
          ownerId: sp.ownerId,
          title: `Asg ${i}`,
          goal: "Goal",
          status: sp.status,
          ceiling: sp.ceiling ?? null,
          createdAt: now,
          updatedAt: now,
        });
        if (sp.betoRole) {
          await db.insert(schema.assignmentParticipants).values({
            assignmentId: asgId,
            userId: beto.user.id,
            role: sp.betoRole,
          });
        }
        await db.insert(schema.assignmentPlanItems).values([
          {
            assignmentId: asgId,
            id: "p1",
            ord: 0,
            title: "Done step",
            status: "done",
            createdBy: { type: "agent", id: agent.id },
            updatedBy: { type: "agent", id: agent.id },
            createdAt: now,
            updatedAt: now,
          },
          {
            assignmentId: asgId,
            id: "p2",
            ord: 1,
            title: "Dropped step",
            status: "dropped",
            createdBy: { type: "agent", id: agent.id },
            updatedBy: { type: "agent", id: agent.id },
            createdAt: now,
            updatedAt: now,
          },
          {
            assignmentId: asgId,
            id: "p3",
            ord: 2,
            title: "Todo step",
            status: "todo",
            turns: sp.stuckTurns ? MAX_TURNS : 0,
            createdBy: { type: "agent", id: agent.id },
            updatedBy: { type: "agent", id: agent.id },
            createdAt: now,
            updatedAt: now,
          },
        ]);
        if (sp.pendingDecision) {
          await db.insert(schema.assignmentDecisions).values({
            id: newId("dec"),
            assignmentId: asgId,
            question: "Pick one",
            options: ["A", "B"],
            status: "pending",
            createdAt: now,
          });
        }
        if (sp.pendingJoin) {
          await db.insert(schema.assignmentJoinRequests).values({
            assignmentId: asgId,
            userId: caio.user.id,
            status: "pending",
            createdAt: now,
          });
        }
      }

      const allThreadIds = [root1.id, root2.id, ...asgThreadIds];
      const threadRows = await db
        .select()
        .from(schema.threads)
        .where(inArray(schema.threads.id, allThreadIds));
      const asgRows = new Map(
        (await db.select().from(schema.assignments).where(inArray(schema.assignments.id, asgIds))).map(
          (a) => [a.id, a],
        ),
      );

      // Count SQL statements for threadInfos across all 7 threads (with 5 assignments)
      const client = (db as unknown as { $client: { query: (...a: unknown[]) => unknown } }).$client;
      const origQuery = client.query.bind(client);
      let sqlCount = 0;
      client.query = (...args: unknown[]) => {
        sqlCount++;
        return origQuery(...args);
      };
      const anaViewer = { workspaceId, userId: ana.user.id, role: "owner" as const };
      let anaInfos: Awaited<ReturnType<typeof threadInfos>>;
      try {
        anaInfos = await threadInfos(db, anaViewer, threadRows);
      } finally {
        client.query = origQuery;
      }
      expect(sqlCount).toBeLessThanOrEqual(11);

      const byId = new Map(anaInfos.map((t) => [t.id, t]));
      const info1 = byId.get(root1.id);
      if (!info1) throw new Error("missing root1 thread info");
      expect(info1.openingText).toBe("");
      expect(info1.lastMessage?.excerpt).toBe("");
      expect(info1.lastMessage?.author).toEqual({ type: "person", id: ana.user.id });
      expect(info1.context.count).toBe(4);
      expect(info1.participants).toEqual([
        { type: "person", id: ana.user.id },
        { type: "person", id: caio.user.id },
        { type: "person", id: beto.user.id },
      ]);

      const info2 = byId.get(root2.id);
      if (!info2) throw new Error("missing root2 thread info");
      expect(info2.openingText).toBe(`${"A".repeat(139)}…`);
      expect(info2.lastMessage?.excerpt).toBe(`${"B".repeat(139)}…`);

      // Verify exact parity with roleOf + waitingFor for both owner (Ana) and member (Beto) and outsider (Caio)
      for (const viewer of [
        anaViewer,
        { workspaceId, userId: beto.user.id, role: "member" as const },
        { workspaceId, userId: caio.user.id, role: "member" as const },
      ]) {
        const infos = await threadInfos(db, viewer, threadRows);
        for (const info of infos) {
          if (!info.assignment) continue;
          const row = asgRows.get(info.assignment.assignmentId);
          if (!row) throw new Error("missing assignment row");
          expect(info.assignment.stepsDone).toBe(1);
          expect(info.assignment.stepsTotal).toBe(2);
          expect(info.assignment.role).toBe(await roleOf(db, viewer, row));
          expect(info.assignment.blockedOnYou).toBe(await waitingFor(db, viewer, row));
        }
      }
    },
    SERVER_TEST_MS,
  );
});
