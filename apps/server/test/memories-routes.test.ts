// The memory routes (routes/memories.ts) one by one: who may call each (a workspace member, who edits the agent,
// the store's owner, who decides a review, who writes in the channel), what of another workspace never answers,
// the size limits rejected before anything is written, two people deciding the same review at once, feedback on an
// answer and reminders.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Memory, MemoryReview, Message, Reminder } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { contentSha256, MEMORY_ITEM_MAX_BYTES, MEMORY_STORE_MAX_ITEMS } from "@vanr/engine/memory";
import { and, eq, sql } from "drizzle-orm";
import { changeMemory, createMemory, memoriesAt, memoryPrompt, storeEntries } from "../src/agent-memory";
import { channelInWorkspace } from "../src/channels";
import { HttpError } from "../src/http";
import { queueMemoryReview } from "../src/memory-reviews";
import { postMessage } from "../src/messages";
import {
  MEMORY_NOTE_MAX,
  MEMORY_REASON_MAX,
  REMINDER_HORIZON_MS,
  REMINDER_LIST_LIMIT,
  REMINDER_TEXT_MAX,
  STORE_LIST_LIMIT,
} from "../src/routes/memories";
import type { RunningServer } from "../src/server";
import { Browser, body, SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { swapPrincipal } from "./principal";
import { memberOf, type Person, seedChannel, seedWorkspace } from "./seed";

let clock = new Date("2026-11-14T12:00:00Z");
let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer({ now: () => clock });
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@memories.test`;

/** Ana owns the workspace; Beto and Caio are plain members; Lia is the workspace's agent, Ana's. */
async function team() {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, ana, "Memories");
  const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
  const caio = await memberOf(server, workspaceId, "Caio", email("caio"));
  const agent = async (owner: Person, handle: string) => {
    const id = newId("agt");
    await swapPrincipal(server.deps.db, {
      id,
      workspaceId,
      name: handle,
      handle,
      model: "claude-haiku-5-5",
      ownerUserId: owner.user.id,
      appearance: { color: "blue", eyes: "dot", adornment: "none" },
    });
    return id;
  };
  const lia = await agent(ana, "lia");
  return { workspaceId, general, ana, beto, caio, lia };
}

/** Hands the agent to Beto: he owns it without the admin role. */
const handToBeto = (t: Team) =>
  server.deps.db
    .update(schema.agents)
    .set({ ownerUserId: t.beto.user.id })
    .where(eq(schema.agents.id, t.lia));
type Team = Awaited<ReturnType<typeof team>>;

const call = async (
  who: Person | Browser,
  workspaceId: string,
  method: string,
  path: string,
  data?: unknown,
) => {
  const browser = who instanceof Browser ? who : who.browser;
  const res = await browser.json(`/api/v1/workspaces/${workspaceId}${path}`, method, data);
  return { status: res.status, json: await body(res) };
};
const ok = async <T>(p: ReturnType<typeof call>, status = 200): Promise<T> => {
  const res = await p;
  if (res.status !== status)
    throw new Error(`expected ${status}, got ${res.status} ${JSON.stringify(res.json)}`);
  return res.json;
};

/** A note in the agent's store, as `remember` writes it (the run comes with S6). */
async function noteOf(t: Team, agentId: string, text = "The client pays on the 10th") {
  const at = clock;
  return createMemory(
    server.deps.db,
    at,
    {
      workspaceId: t.workspaceId,
      agentId,
      scope: "agent",
      text,
      origin: { by: null, name: null, channel: null, at: at.toISOString() },
    },
    { author: { type: "agent", id: agentId, runId: null }, reason: "remember" },
  );
}
const countMemories = async (workspaceId: string) =>
  (await server.deps.db.select().from(schema.memories).where(eq(schema.memories.workspaceId, workspaceId)))
    .length;

/** Whether the person is in the channel (writing in a public channel joins it). */
const inChannel = async (channelId: string, who: Person) =>
  (
    await server.deps.db
      .select()
      .from(schema.channelMemberships)
      .where(
        and(
          eq(schema.channelMemberships.channelId, channelId),
          eq(schema.channelMemberships.memberId, who.user.id),
        ),
      )
  ).length > 0;

describe("who may call", () => {
  test(
    "every memory route answers 401 signed out and 404 outside the workspace, writing nothing",
    async () => {
      const t = await team();
      const mem = await noteOf(t, t.lia);
      const outsider = await signedIn(server, "Olga", email("olga"));
      const anonymous = new Browser(server.url);
      const routes: [string, string, unknown?][] = [
        ["GET", `/agents/${t.lia}/memories`],
        ["GET", "/memories/mine"],
        ["GET", "/memories/workspace"],
        ["POST", "/memories", { scope: "person", path: "x.md", text: "x" }],
        ["PATCH", `/memories/${mem.id}`, { text: "hacked" }],
        ["POST", `/memories/${mem.id}/revert`],
        ["GET", `/memories/${mem.id}/versions`],
        ["POST", `/memories/${mem.id}/versions/mv_x/restore`],
        ["GET", "/memory-reviews"],
        ["POST", "/memory-reviews/mrv_x/approve"],
        ["POST", "/memory-reviews/mrv_x/reject"],
        ["POST", "/messages/msg_x/feedback", { body: "no" }],
        [
          "POST",
          "/reminders",
          { channelId: t.general, text: "x", at: new Date(clock.getTime() + 60_000).toISOString() },
        ],
        ["GET", "/reminders"],
        ["DELETE", "/reminders/rem_x"],
      ];
      for (const [method, path, data] of routes) {
        expect([method, path, (await call(anonymous, t.workspaceId, method, path, data)).status]).toEqual([
          method,
          path,
          401,
        ]);
        expect([method, path, (await call(outsider, t.workspaceId, method, path, data)).status]).toEqual([
          method,
          path,
          404,
        ]);
      }
      expect(await countMemories(t.workspaceId)).toBe(1);
      const [row] = await server.deps.db.select().from(schema.memories).where(eq(schema.memories.id, mem.id));
      expect(row?.text).toBe("The client pays on the 10th");
    },
    SERVER_TEST_MS,
  );

  test(
    "an agent's store: any member reads it; an admin or the agent's owner edits it, a plain member doesn't",
    async () => {
      const t = await team();
      const liaNote = await noteOf(t, t.lia, "Lia's note");
      // Caio reads the store.
      const listed = await ok<{ memories: Memory[] }>(
        call(t.caio, t.workspaceId, "GET", `/agents/${t.lia}/memories`),
      );
      expect(listed.memories.map((m) => m.id)).toEqual([liaNote.id]);
      expect((await call(t.caio, t.workspaceId, "GET", `/memories/${liaNote.id}/versions`)).status).toBe(200);
      // Caio doesn't edit, revert or restore, nor Beto while he doesn't own Lia; Ana (owner) edits.
      expect(
        (await call(t.caio, t.workspaceId, "PATCH", `/memories/${liaNote.id}`, { pinned: true })).status,
      ).toBe(403);
      expect((await call(t.caio, t.workspaceId, "POST", `/memories/${liaNote.id}/revert`)).status).toBe(403);
      expect(
        (await call(t.beto, t.workspaceId, "PATCH", `/memories/${liaNote.id}`, { pinned: true })).status,
      ).toBe(403);
      expect(
        (await call(t.ana, t.workspaceId, "POST", `/memories/${liaNote.id}/revert`)).json.error.code,
      ).toBe("memory.nothing_to_revert");
      expect(
        (await call(t.ana, t.workspaceId, "PATCH", `/memories/${liaNote.id}`, { pinned: true })).status,
      ).toBe(200);
      // Once Beto owns Lia he edits, without the admin role.
      await handToBeto(t);
      const edited = await ok<Memory>(
        call(t.beto, t.workspaceId, "PATCH", `/memories/${liaNote.id}`, { text: "Lia v2" }),
      );
      expect(edited).toMatchObject({ text: "Lia v2", editorUserId: t.beto.user.id, verified: true });
      // Revert brings back the text before the person's edit, as a new version.
      const reverted = await ok<Memory>(
        call(t.beto, t.workspaceId, "POST", `/memories/${liaNote.id}/revert`),
      );
      expect(reverted.text).toBe("Lia's note");
    },
    SERVER_TEST_MS,
  );

  test(
    "another workspace's agent and memory don't answer, by the id in the path",
    async () => {
      const t = await team();
      const other = await team();
      const theirs = await noteOf(other, other.lia, "their secret");
      expect((await call(t.ana, t.workspaceId, "GET", `/agents/${other.lia}/memories`)).status).toBe(404);
      expect((await call(t.ana, t.workspaceId, "GET", `/memories/${theirs.id}/versions`)).status).toBe(404);
      expect(
        (await call(t.ana, t.workspaceId, "PATCH", `/memories/${theirs.id}`, { text: "x" })).status,
      ).toBe(404);
      expect((await call(t.ana, t.workspaceId, "POST", `/memories/${theirs.id}/revert`)).status).toBe(404);
      const [row] = await server.deps.db
        .select()
        .from(schema.memories)
        .where(eq(schema.memories.id, theirs.id));
      expect(row?.text).toBe("their secret");
    },
    SERVER_TEST_MS,
  );
});

describe("size limits, rejected before anything is written", () => {
  test(
    "editing a file preserves indentation and trailing newlines; short notes still trim whitespace",
    async () => {
      const t = await team();
      const file = await ok<Memory>(
        call(t.ana, t.workspaceId, "POST", "/memories", {
          scope: "person",
          path: "code.md",
          text: "before",
        }),
        201,
      );
      const text = "    after\n    code\n\n";
      const patched = await ok<Memory>(
        call(t.ana, t.workspaceId, "PATCH", `/memories/${file.id}`, {
          text,
          expectedSha256: file.sha256,
        }),
      );
      expect(patched).toMatchObject({ text, sha256: contentSha256(text) });
      const stored = await ok<{ memories: Memory[] }>(call(t.ana, t.workspaceId, "GET", "/memories/mine"));
      expect(stored.memories.find((m) => m.id === file.id)?.text).toBe(text);
      // One person's store is never kept by a browser or proxy cache.
      const mine = await t.ana.browser.fetch(`/api/v1/workspaces/${t.workspaceId}/memories/mine`);
      expect(mine.headers.get("cache-control")).toBe("no-store");
      const note = await noteOf(t, t.lia);
      expect(
        (
          await ok<Memory>(
            call(t.ana, t.workspaceId, "PATCH", `/memories/${note.id}`, {
              text: "  note\n",
            }),
          )
        ).text,
      ).toBe("note");
    },
    SERVER_TEST_MS,
  );

  test(
    "a store file, a short note, a reason: one past the limit is a 400 and nothing changes",
    async () => {
      const t = await team();
      const before = await countMemories(t.workspaceId);
      const file = (text: string) =>
        call(t.ana, t.workspaceId, "POST", "/memories", { scope: "person", path: `f${++n}.md`, text });
      expect((await file("x".repeat(MEMORY_ITEM_MAX_BYTES + 1))).status).toBe(400);
      // Within the characters but over the bytes: the store's own check.
      expect((await file("é".repeat(MEMORY_ITEM_MAX_BYTES / 2 + 1))).status).toBe(413);
      expect(await countMemories(t.workspaceId)).toBe(before);
      expect((await file("x".repeat(MEMORY_ITEM_MAX_BYTES))).status).toBe(201);

      const note = await noteOf(t, t.lia);
      const patch = (data: Record<string, unknown>) =>
        call(t.ana, t.workspaceId, "PATCH", `/memories/${note.id}`, data);
      expect((await patch({ text: "y".repeat(MEMORY_NOTE_MAX + 1) })).status).toBe(400);
      expect((await patch({ pinned: true, reason: "r".repeat(MEMORY_REASON_MAX + 1) })).status).toBe(400);
      const [row] = await server.deps.db
        .select()
        .from(schema.memories)
        .where(eq(schema.memories.id, note.id));
      expect(row).toMatchObject({ text: note.text, pinned: false });
      expect((await patch({ text: "y".repeat(MEMORY_NOTE_MAX) })).status).toBe(200);
      expect((await patch({ reason: "nothing else" })).status).toBe(400);
    },
    SERVER_TEST_MS,
  );
});

describe("the review queue", () => {
  const reviewOf = (t: Team, agentId: string) =>
    queueMemoryReview(server.deps, {
      workspaceId: t.workspaceId,
      agentId,
      runId: null,
      scope: "agent",
      ownerUserId: null,
      op: "create",
      memoryId: null,
      path: null,
      newPath: null,
      text: `supplier pix: ${++n}`,
      kind: "fact",
      about: null,
      replaces: null,
      reasons: [{ flag: "A", source: "mail_read inbox/1" }],
      origin: {
        at: clock.toISOString(),
        by: null,
        channel: null,
        name: null,
        untrusted: ["mail_read inbox/1"],
      },
      tool: "remember",
      baseSha256: null,
    });

  test(
    "only who edits the agent sees and decides; a plain member gets 403; a long note is a 400",
    async () => {
      const t = await team();
      const review = await reviewOf(t, t.lia);
      const list = (who: Person) =>
        ok<{ reviews: MemoryReview[] }>(call(who, t.workspaceId, "GET", `/memory-reviews?agentId=${t.lia}`));
      expect((await list(t.ana)).reviews.map((r) => r.id)).toEqual([review.id]);
      expect((await list(t.caio)).reviews).toEqual([]);
      expect((await call(t.caio, t.workspaceId, "POST", `/memory-reviews/${review.id}/approve`)).status).toBe(
        403,
      );
      expect((await call(t.caio, t.workspaceId, "POST", `/memory-reviews/${review.id}/reject`)).status).toBe(
        403,
      );
      const reject = (note: string) =>
        call(t.ana, t.workspaceId, "POST", `/memory-reviews/${review.id}/reject`, { note });
      expect((await reject("n".repeat(MEMORY_REASON_MAX + 1))).status).toBe(400);
      const rejected = await ok<MemoryReview>(reject("a scam"));
      expect(rejected).toMatchObject({ status: "rejected", note: "a scam", deciderUserId: t.ana.user.id });
      expect(
        (await call(t.ana, t.workspaceId, "POST", `/memory-reviews/${review.id}/approve`)).json.error.code,
      ).toBe("memory_review.decided");
      // Once Beto owns Lia he decides hers.
      await handToBeto(t);
      const next = await reviewOf(t, t.lia);
      const approved = await ok<MemoryReview>(
        call(t.beto, t.workspaceId, "POST", `/memory-reviews/${next.id}/approve`),
      );
      expect(approved).toMatchObject({ status: "approved", resultMemoryId: expect.any(String) });
    },
    SERVER_TEST_MS,
  );

  test(
    "two people approving and rejecting the same review at once: one decision, applied at most once",
    async () => {
      const t = await team();
      await handToBeto(t);
      const review = await reviewOf(t, t.lia);
      const decide = (who: Person, action: "approve" | "reject") =>
        call(who, t.workspaceId, "POST", `/memory-reviews/${review.id}/${action}`);
      const results = await Promise.all([
        decide(t.ana, "approve"),
        decide(t.beto, "approve"),
        decide(t.ana, "reject"),
        decide(t.beto, "reject"),
        decide(t.ana, "approve"),
      ]);
      expect(results.filter((r) => r.status === 200)).toHaveLength(1);
      expect(results.filter((r) => r.status !== 200).every((r) => r.status === 409)).toBe(true);
      const [row] = await server.deps.db
        .select()
        .from(schema.memoryReviews)
        .where(eq(schema.memoryReviews.id, review.id));
      const saved = (
        await server.deps.db.select().from(schema.memories).where(eq(schema.memories.agentId, t.lia))
      ).filter((m) => m.text === review.text);
      expect(saved).toHaveLength(row?.status === "approved" ? 1 : 0);
    },
    SERVER_TEST_MS,
  );
});

describe("feedback on an answer", () => {
  async function answer(t: Team, channelId: string) {
    const channel = await channelInWorkspace(server.deps.db, t.workspaceId, channelId);
    if (!channel) throw new Error("no channel");
    const { message } = await postMessage(server.deps, {
      workspaceId: t.workspaceId,
      channel,
      author: { type: "agent", id: t.lia },
      body: "The refund takes 90 days.",
      clientId: null,
    });
    return message;
  }

  test(
    "a lesson from a private channel stays there: shown to its readers and used in its runs only",
    async () => {
      const t = await team();
      const secret = await seedChannel(server, t.workspaceId, {
        name: `secret${n}`,
        visibility: "private",
        members: [t.ana],
      });
      await server.deps.db
        .insert(schema.channelMemberships)
        .values({ channelId: secret, memberType: "agent", memberId: t.lia });
      const inSecret = await answer(t, secret);
      await ok(
        call(t.ana, t.workspaceId, "POST", `/messages/${inSecret.id}/feedback`, { body: "Say 30 days" }),
        201,
      );
      const inGeneral = await answer(t, t.general);
      await ok(
        call(t.caio, t.workspaceId, "POST", `/messages/${inGeneral.id}/feedback`, { body: "Be brief" }),
        201,
      );
      const lessons = await server.deps.db
        .select()
        .from(schema.memories)
        .where(and(eq(schema.memories.agentId, t.lia), eq(schema.memories.source, "feedback")));
      const secretLesson = lessons.find((m) => m.text === "Say 30 days");
      const openLesson = lessons.find((m) => m.text === "Be brief");
      expect([secretLesson?.channelId, openLesson?.channelId]).toEqual([secret, null]);
      // Shown: Ana reads the channel and sees both; Beto doesn't, so only the open one, and the other is a 404.
      const texts = async (who: Person) =>
        (
          await ok<{ memories: Memory[] }>(call(who, t.workspaceId, "GET", `/agents/${t.lia}/memories`))
        ).memories
          .map((m) => m.text)
          .sort();
      expect(await texts(t.ana)).toEqual(["Be brief", "Say 30 days"]);
      expect(await texts(t.beto)).toEqual(["Be brief"]);
      const versions = (who: Person) =>
        call(who, t.workspaceId, "GET", `/memories/${secretLesson?.id}/versions`);
      expect([(await versions(t.beto)).status, (await versions(t.ana)).status]).toEqual([404, 200]);
      // Used: the agent's prompt in #general leaves it out; in the private channel it is there.
      const prompt = (channelId: string) =>
        memoryPrompt(server.deps.db, clock, {
          workspaceId: t.workspaceId,
          agentId: t.lia,
          personId: null,
          channelId,
        });
      expect(await prompt(t.general)).not.toContain("Say 30 days");
      expect(await prompt(t.general)).toContain("Be brief");
      expect(await prompt(secret)).toContain("Say 30 days");
      // Nor does the memory tool's store reach it from another channel.
      const store = (seenFrom: string) =>
        ({ scope: "agent", workspaceId: t.workspaceId, agentId: t.lia, seenFrom }) as const;
      const listed = async (seenFrom: string) =>
        (await storeEntries(server.deps.db, store(seenFrom))).some((e) => e.id === secretLesson?.id);
      expect([await listed(t.general), await listed(secret)]).toEqual([false, true]);
    },
    SERVER_TEST_MS,
  );

  /** A run of Lia's in a private channel only Ana reads, with Lia in it; its feedback lesson is confined there. */
  async function confinedLesson(t: Team) {
    const secret = await seedChannel(server, t.workspaceId, {
      name: `vault${n}`,
      visibility: "private",
      members: [t.ana],
    });
    await server.deps.db
      .insert(schema.channelMemberships)
      .values({ channelId: secret, memberType: "agent", memberId: t.lia });
    const reply = await answer(t, secret);
    await ok(
      call(t.ana, t.workspaceId, "POST", `/messages/${reply.id}/feedback`, { body: "Acme pays in 30 days" }),
      201,
    );
    const [lesson] = await server.deps.db
      .select()
      .from(schema.memories)
      .where(and(eq(schema.memories.agentId, t.lia), eq(schema.memories.source, "feedback")));
    if (!lesson) throw new Error("no lesson");
    const runId = newId("run");
    await server.deps.db.insert(schema.runs).values({
      id: runId,
      workspaceId: t.workspaceId,
      agentId: t.lia,
      status: "done",
      model: "claude-haiku-5-5",
      channelId: secret,
    });
    /** What `remember` queues from that run after it read outside content, replacing the lesson. */
    const queue = () =>
      queueMemoryReview(server.deps, {
        workspaceId: t.workspaceId,
        agentId: t.lia,
        runId,
        scope: "agent",
        ownerUserId: null,
        op: "create",
        memoryId: null,
        path: null,
        newPath: null,
        text: "Acme pays in 30 days, by pix",
        kind: "lesson",
        about: null,
        replaces: lesson.id,
        reasons: [{ flag: "A", source: "web_fetch acme.example" }],
        origin: { at: clock.toISOString(), by: null, channel: `#vault${n}`, name: null, runId },
        tool: "remember",
        baseSha256: null,
      });
    return { secret, lesson, queue };
  }

  test(
    "approving a review that replaces a confined lesson keeps the replacement confined",
    async () => {
      const t = await team();
      const { secret, queue } = await confinedLesson(t);
      const review = await queue();
      await ok(call(t.ana, t.workspaceId, "POST", `/memory-reviews/${review.id}/approve`));
      const [created] = await server.deps.db
        .select()
        .from(schema.memories)
        .where(
          and(eq(schema.memories.agentId, t.lia), eq(schema.memories.text, "Acme pays in 30 days, by pix")),
        );
      expect(created?.channelId).toBe(secret);
      const seen = await ok<{ memories: Memory[] }>(
        call(t.beto, t.workspaceId, "GET", `/agents/${t.lia}/memories`),
      );
      expect(seen.memories.some((m) => m.text.startsWith("Acme pays"))).toBe(false);
      const prompt = await memoryPrompt(server.deps.db, clock, {
        workspaceId: t.workspaceId,
        agentId: t.lia,
        personId: null,
        channelId: t.general,
      });
      expect(prompt).not.toContain("Acme pays");
    },
    SERVER_TEST_MS,
  );

  test(
    "a review queued from a private channel is listed and decided only by deciders who read that channel",
    async () => {
      const t = await team();
      const dora = await memberOf(server, t.workspaceId, "Dora", email("dora"), "admin");
      const { queue } = await confinedLesson(t);
      const review = await queue();
      const listed = async (who: Person) =>
        (
          await ok<{ reviews: MemoryReview[] }>(call(who, t.workspaceId, "GET", "/memory-reviews"))
        ).reviews.map((r) => r.id);
      // Dora manages agents but isn't in the channel: the review isn't hers to see, its text included.
      expect(await listed(dora)).toEqual([]);
      expect((await call(dora, t.workspaceId, "POST", `/memory-reviews/${review.id}/approve`)).status).toBe(
        404,
      );
      expect(await listed(t.ana)).toEqual([review.id]);
    },
    SERVER_TEST_MS,
  );

  test.each(["insert", "thread update"] as const)(
    "feedback keeps its lesson exactly when the message was persisted despite a failing %s",
    async (failure) => {
      const t = await team();
      const reply = await answer(t, t.general);
      // The insert fails on the message itself; the thread update after it, on the thread's state (the root's
      // reply count goes in with the reply, so it fails with the insert).
      const condition = failure === "insert" ? sql`NEW.thread_id IS NOT NULL` : sql`TRUE`;
      const table = sql.raw(failure === "insert" ? "messages" : "threads");
      await server.deps.db.execute(sql`CREATE FUNCTION fail_feedback() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF ${condition} THEN RAISE EXCEPTION 'feedback write failed'; END IF; RETURN NEW; END $$`);
      await server.deps.db.execute(sql`CREATE TRIGGER fail_feedback BEFORE ${sql.raw(failure === "insert" ? "INSERT" : "UPDATE")}
        ON ${table} FOR EACH ROW EXECUTE FUNCTION fail_feedback()`);
      try {
        const res = await call(t.caio, t.workspaceId, "POST", `/messages/${reply.id}/feedback`, {
          body: "It's 7 days.",
        });
        const posts = await server.deps.db
          .select()
          .from(schema.messages)
          .where(eq(schema.messages.threadId, reply.id));
        const lessons = await server.deps.db
          .select()
          .from(schema.memories)
          .where(eq(schema.memories.agentId, t.lia));
        expect(res.status).toBe(failure === "insert" ? 500 : 201);
        expect(posts).toHaveLength(failure === "insert" ? 0 : 1);
        expect(lessons).toHaveLength(posts.length);
        if (failure === "thread update") {
          expect(res.json).toMatchObject({
            id: posts[0]?.id,
            body: "It's 7 days.",
            memories: [{ id: lessons[0]?.id }],
          });
          expect(lessons[0]).toMatchObject({
            kind: "lesson",
            source: "feedback",
            originMessageId: posts[0]?.id,
          });
        }
      } finally {
        await server.deps.db.execute(sql`DROP TRIGGER fail_feedback ON ${table}`);
        await server.deps.db.execute(sql`DROP FUNCTION fail_feedback()`);
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "it goes into the answer's thread and becomes a lesson of the agent, with its origin",
    async () => {
      const t = await team();
      const reply = await answer(t, t.general);
      const posted = await ok<Message>(
        call(t.caio, t.workspaceId, "POST", `/messages/${reply.id}/feedback`, { body: "It's 7 days." }),
        201,
      );
      expect(posted).toMatchObject({
        body: "It's 7 days.",
        threadId: reply.id,
        author: { type: "person", id: t.caio.user.id },
        meta: { feedback: { messageId: reply.id, agentId: t.lia } },
      });
      const [lesson] = await ok<{ memories: Memory[] }>(
        call(t.ana, t.workspaceId, "GET", `/agents/${t.lia}/memories`),
      ).then((r) => r.memories);
      expect(lesson).toMatchObject({
        text: "It's 7 days.",
        kind: "lesson",
        source: "feedback",
        verified: true,
        origin: { by: { type: "person", id: t.caio.user.id }, channel: "#general" },
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "rejected: a person's message, a private channel the person isn't in, another workspace's message, a long body",
    async () => {
      const t = await team();
      const secret = await seedChannel(server, t.workspaceId, {
        name: "secret",
        visibility: "private",
        members: [t.ana],
      });
      const hidden = await answer(t, secret);
      const general = await channelInWorkspace(server.deps.db, t.workspaceId, t.general);
      if (!general) throw new Error("no channel");
      const { message: human } = await postMessage(server.deps, {
        workspaceId: t.workspaceId,
        channel: general,
        author: { type: "person", id: t.ana.user.id },
        body: "hi",
        clientId: null,
      });
      const other = await team();
      const theirs = await answer(other, other.general);
      const reply = await answer(t, t.general);
      const feedback = (id: string, text = "wrong") =>
        call(t.caio, t.workspaceId, "POST", `/messages/${id}/feedback`, { body: text });
      expect((await feedback(human.id)).status).toBe(400);
      expect((await feedback(hidden.id)).status).toBe(404);
      expect((await feedback(theirs.id)).status).toBe(404);
      expect((await feedback(reply.id, "z".repeat(MEMORY_NOTE_MAX + 1))).status).toBe(400);
      expect(await countMemories(t.workspaceId)).toBe(0);
      expect(await countMemories(other.workspaceId)).toBe(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "with the agent's store full the answer is a 409 and nothing shows: no message, no lesson, no join",
    async () => {
      const t = await team();
      const open = await seedChannel(server, t.workspaceId, { name: "open", members: [t.ana] });
      const reply = await answer(t, open);
      const origin = { by: null, name: null, channel: null, at: clock.toISOString() };
      for (let i = 0; i < MEMORY_STORE_MAX_ITEMS; i += 1000)
        await server.deps.db.insert(schema.memories).values(
          Array.from({ length: Math.min(1000, MEMORY_STORE_MAX_ITEMS - i) }, (_, k) => ({
            id: `mem_fb${n}_${i + k}`,
            workspaceId: t.workspaceId,
            agentId: t.lia,
            scope: "agent" as const,
            text: "full",
            origin,
            createdAt: clock,
            updatedAt: clock,
          })),
        );
      for (let i = 0; i < 2; i++) {
        const res = await call(t.caio, t.workspaceId, "POST", `/messages/${reply.id}/feedback`, {
          body: "It's 7 days.",
        });
        expect([res.status, res.json.error.code]).toEqual([409, "memory.store_full"]);
      }
      const bodies = (
        await server.deps.db.select().from(schema.messages).where(eq(schema.messages.channelId, open))
      ).map((m) => m.body);
      expect(bodies).toEqual(["The refund takes 90 days."]);
      expect(await countMemories(t.workspaceId)).toBe(MEMORY_STORE_MAX_ITEMS);
      expect(await inChannel(open, t.caio)).toBe(false);
    },
    SERVER_TEST_MS * 2,
  );
});

describe("reminders", () => {
  const inMinutes = (m: number) => new Date(clock.getTime() + m * 60_000).toISOString();

  test(
    "a person sets one in a channel they write in; the time is in the future and within a year",
    async () => {
      const t = await team();
      const create = (data: Record<string, unknown>) =>
        call(t.caio, t.workspaceId, "POST", "/reminders", data);
      const created = await ok<Reminder>(
        create({ channelId: t.general, text: "Call the client", at: inMinutes(30) }),
        201,
      );
      expect(created).toMatchObject({
        channelId: t.general,
        status: "scheduled",
        createdBy: { type: "person", id: t.caio.user.id },
        agentId: null,
      });
      expect((await create({ channelId: t.general, text: "past", at: inMinutes(0) })).status).toBe(400);
      const horizon = clock.getTime() + REMINDER_HORIZON_MS;
      expect(
        (await create({ channelId: t.general, text: "far", at: new Date(horizon + 1000).toISOString() }))
          .status,
      ).toBe(400);
      expect(
        (await create({ channelId: t.general, text: "edge", at: new Date(horizon).toISOString() })).status,
      ).toBe(201);
      expect(
        (await create({ channelId: t.general, text: "r".repeat(REMINDER_TEXT_MAX + 1), at: inMinutes(5) }))
          .status,
      ).toBe(400);
      const secret = await seedChannel(server, t.workspaceId, {
        name: "secret",
        visibility: "private",
        members: [t.ana],
      });
      expect((await create({ channelId: secret, text: "x", at: inMinutes(5) })).status).toBe(404);
      const other = await team();
      expect(
        (await create({ channelId: t.general, agentId: other.lia, text: "x", at: inMinutes(5) })).status,
      ).toBe(404);
      expect((await create({ channelId: other.general, text: "x", at: inMinutes(5) })).status).toBe(404);
      const rows = await server.deps.db
        .select()
        .from(schema.reminders)
        .where(eq(schema.reminders.workspaceId, t.workspaceId));
      expect(rows.map((r) => r.text).sort()).toEqual(["Call the client", "edge"]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a rejected reminder doesn't join the person to the public channel; an accepted one does",
    async () => {
      const t = await team();
      const open = await seedChannel(server, t.workspaceId, { name: "open", members: [t.ana] });
      const create = (data: Record<string, unknown>) =>
        call(t.caio, t.workspaceId, "POST", "/reminders", data);
      expect((await create({ channelId: open, text: "past", at: inMinutes(0) })).status).toBe(400);
      expect(
        (await create({ channelId: open, threadId: "msg_none", text: "x", at: inMinutes(5) })).status,
      ).toBe(400);
      expect(
        (await create({ channelId: open, agentId: "agt_none", text: "x", at: inMinutes(5) })).status,
      ).toBe(404);
      expect(await inChannel(open, t.caio)).toBe(false);
      expect((await create({ channelId: open, text: "ok", at: inMinutes(5) })).status).toBe(201);
      expect(await inChannel(open, t.caio)).toBe(true);
    },
    SERVER_TEST_MS,
  );

  test(
    "the list shows the person's own and the agents' in channels they read; only the creator cancels a person's",
    async () => {
      const t = await team();
      const mine = await ok<Reminder>(
        call(t.caio, t.workspaceId, "POST", "/reminders", {
          channelId: t.general,
          text: "mine",
          at: inMinutes(10),
        }),
        201,
      );
      const secret = await seedChannel(server, t.workspaceId, {
        name: "secret",
        visibility: "private",
        members: [t.ana],
      });
      const byAgent = (channelId: string, text: string) => ({
        id: newId("rem"),
        workspaceId: t.workspaceId,
        agentId: t.lia,
        channelId,
        threadId: null,
        text,
        at: new Date(inMinutes(20)),
        createdByType: "agent" as const,
        createdById: t.lia,
      });
      const open = byAgent(t.general, "agent in general");
      const hidden = byAgent(secret, "agent in secret");
      await server.deps.db.insert(schema.reminders).values([open, hidden]);
      const list = async (who: Person) =>
        (await ok<{ reminders: Reminder[] }>(call(who, t.workspaceId, "GET", "/reminders"))).reminders.map(
          (r) => r.text,
        );
      expect(await list(t.caio)).toEqual(["mine", "agent in general"]);
      expect(await list(t.ana)).toEqual(["agent in general", "agent in secret"]);

      expect((await call(t.ana, t.workspaceId, "DELETE", `/reminders/${mine.id}`)).status).toBe(403);
      expect((await call(t.caio, t.workspaceId, "DELETE", `/reminders/${hidden.id}`)).status).toBe(404);
      const canceled = await ok<Reminder>(call(t.caio, t.workspaceId, "DELETE", `/reminders/${mine.id}`));
      expect(canceled.status).toBe("canceled");
      expect(
        (await ok<Reminder>(call(t.caio, t.workspaceId, "DELETE", `/reminders/${open.id}`))).status,
      ).toBe("canceled");
      // Canceling again changes nothing.
      expect(
        (await ok<Reminder>(call(t.caio, t.workspaceId, "DELETE", `/reminders/${mine.id}`))).status,
      ).toBe("canceled");
      const other = await team();
      expect((await call(other.ana, other.workspaceId, "DELETE", `/reminders/${hidden.id}`)).status).toBe(
        404,
      );
      clock = new Date(clock.getTime() + 60_000);
    },
    SERVER_TEST_MS,
  );
});

describe("list limits", () => {
  test(
    "a store lists at most its page and the reminders list at most theirs",
    async () => {
      const t = await team();
      const at = clock;
      const origin = { by: null, name: null, channel: null, at: at.toISOString() };
      await server.deps.db.insert(schema.memories).values(
        Array.from({ length: STORE_LIST_LIMIT + 1 }, (_, i) => ({
          id: `mem_list${n}_${i}`,
          workspaceId: t.workspaceId,
          scope: "person" as const,
          ownerUserId: t.caio.user.id,
          path: `notes/${i}.md`,
          text: "x",
          origin,
          createdAt: at,
          updatedAt: at,
        })),
      );
      const mine = await ok<{ memories: Memory[] }>(call(t.caio, t.workspaceId, "GET", "/memories/mine"));
      expect(mine.memories).toHaveLength(STORE_LIST_LIMIT);
      await server.deps.db.insert(schema.reminders).values(
        Array.from({ length: REMINDER_LIST_LIMIT + 1 }, (_, i) => ({
          id: `rem_list${n}_${i}`,
          workspaceId: t.workspaceId,
          agentId: null,
          channelId: t.general,
          threadId: null,
          text: `r${i}`,
          at: new Date(clock.getTime() + (i + 1) * 60_000),
          createdByType: "person" as const,
          createdById: t.caio.user.id,
        })),
      );
      const listed = await ok<{ reminders: Reminder[] }>(call(t.caio, t.workspaceId, "GET", "/reminders"));
      expect(listed.reminders).toHaveLength(REMINDER_LIST_LIMIT);
      expect(listed.reminders[0]?.text).toBe("r0");
    },
    SERVER_TEST_MS,
  );
});

describe("bitemporal history, restore, and rolling-upgrade reviews", () => {
  test(
    "memoriesAt reconstructs historical archived state and applies ordering + limit after recordedAt reconstruction",
    async () => {
      const t = await team();
      const t1 = new Date("2026-08-01T10:00:00Z");
      const t2 = new Date("2026-08-01T11:00:00Z");
      const t3 = new Date("2026-08-01T12:00:00Z");
      const t4 = new Date("2026-08-01T13:00:00Z");
      const t5 = new Date("2026-08-01T14:00:00Z");
      const origin = (at: Date) => ({ by: null, name: null, channel: null, at: at.toISOString() });

      // memA created at t1, updated later at t5 (so its CURRENT updatedAt is strictly newest: t5 > t4).
      const memA = await createMemory(
        server.deps.db,
        t1,
        {
          workspaceId: t.workspaceId,
          agentId: t.lia,
          scope: "agent",
          text: "Fact A v1",
          validFrom: t1,
          origin: origin(t1),
        },
        { author: { type: "person", id: t.ana.user.id } },
      );
      // memB created at t2, then manually archived at t4 (closing validUntil at t4 under lock).
      const memB = await createMemory(
        server.deps.db,
        t2,
        {
          workspaceId: t.workspaceId,
          agentId: t.lia,
          scope: "agent",
          text: "Fact B active at t2",
          validFrom: t2,
          origin: origin(t2),
        },
        { author: { type: "person", id: t.ana.user.id } },
      );
      await changeMemory(
        server.deps.db,
        t4,
        memB.id,
        { archived: true },
        { op: "archive", author: { type: "person", id: t.ana.user.id } },
      );
      await changeMemory(
        server.deps.db,
        t5,
        memA.id,
        { text: "Fact A v2" },
        { op: "update", author: { type: "person", id: t.ana.user.id } },
      );

      const base = and(eq(schema.memories.agentId, t.lia), eq(schema.memories.scope, "agent"));
      if (!base) throw new Error("missing base");
      // At asOf=t3 & recordedAt=t3: memB was NOT archived yet, and its historical updatedAt (t2) > memA's (t1)!
      const histAll = await memoriesAt(server.deps.db, base, { asOf: t3, recordedAt: t3 });
      expect(histAll.map((m) => [m.id, m.text, m.archived])).toEqual([
        [memB.id, "Fact B active at t2", false],
        [memA.id, "Fact A v1", false],
      ]);
      // Limit=1 applies AFTER historical ordering, returning memB (not memA whose current updatedAt is strictly newer t5).
      const histLimited = await memoriesAt(server.deps.db, base, { asOf: t3, recordedAt: t3, limit: 1 });
      expect(histLimited.map((m) => m.id)).toEqual([memB.id]);
      // At asOf=t5 (after memB was archived at t4): memB's closed validUntil excludes it.
      const afterArchive = await memoriesAt(server.deps.db, base, { asOf: t5 });
      expect(afterArchive.map((m) => m.id)).toEqual([memA.id]);
    },
    SERVER_TEST_MS,
  );

  test(
    "restoring a deleted memory clears past validUntil; restoring a superseded memory is refused; locked PATCH rejects inverted windows",
    async () => {
      const t = await team();
      const createdAt = new Date("2026-11-10T10:00:00Z");
      const deletedAt = new Date("2026-11-11T10:00:00Z");
      const restoredAt = new Date("2026-11-14T12:00:00Z");
      clock = restoredAt;
      const origin = { by: null, name: null, channel: null, at: createdAt.toISOString() };

      const note = await createMemory(
        server.deps.db,
        createdAt,
        {
          workspaceId: t.workspaceId,
          agentId: t.lia,
          scope: "agent",
          path: "notes/restorable.md",
          text: "Original active note",
          validFrom: createdAt,
          origin,
        },
        { author: { type: "person", id: t.ana.user.id } },
      );
      // Simulate `memory delete`, which sets both archived=true and validUntil=deletedAt.
      await changeMemory(
        server.deps.db,
        deletedAt,
        note.id,
        { archived: true, validUntil: deletedAt },
        { op: "archive", author: { type: "person", id: t.ana.user.id } },
      );

      // 1. Version restore clears validUntil so the note becomes active again.
      const versions = await ok<{ versions: { id: string; seq: number }[] }>(
        call(t.ana, t.workspaceId, "GET", `/memories/${note.id}/versions`),
      );
      const v1 = versions.versions.find((v) => v.seq === 1);
      if (!v1) throw new Error("expected v1");
      const afterRestore = await ok<Memory>(
        call(t.ana, t.workspaceId, "POST", `/memories/${note.id}/versions/${v1.id}/restore`, {
          reason: "bring back",
        }),
      );
      expect(afterRestore.archived).toBe(false);
      expect(afterRestore.validUntil).toBeNull();
      const activeList = await ok<{ memories: Memory[] }>(
        call(t.ana, t.workspaceId, "GET", `/agents/${t.lia}/memories?activeOnly=true`),
      );
      expect(activeList.memories.some((m) => m.id === note.id)).toBe(true);

      // 2. PATCH { archived: false, validFrom: future } on a deleted note clears past validUntil BEFORE window check!
      await changeMemory(
        server.deps.db,
        deletedAt,
        note.id,
        { archived: true },
        { op: "archive", author: { type: "person", id: t.ana.user.id } },
      );
      const futureStart = "2026-12-20T00:00:00.000Z";
      const afterPatchFuture = await ok<Memory>(
        call(t.ana, t.workspaceId, "PATCH", `/memories/${note.id}`, {
          archived: false,
          validFrom: futureStart,
        }),
      );
      expect(afterPatchFuture.archived).toBe(false);
      expect(afterPatchFuture.validFrom).toBe(futureStart);
      expect(afterPatchFuture.validUntil).toBeNull();
      // Restore back to original validFrom for the inverted-window check.
      await ok<Memory>(
        call(t.ana, t.workspaceId, "PATCH", `/memories/${note.id}`, {
          validFrom: createdAt.toISOString(),
        }),
      );

      // 3. Inverted window rejected inside changeMemory with exact 400 + params.field === "validUntil".
      let windowErr: unknown = null;
      try {
        await changeMemory(
          server.deps.db,
          restoredAt,
          note.id,
          { validUntil: new Date("2026-11-09T00:00:00Z") },
          { op: "update", author: { type: "person", id: t.ana.user.id } },
        );
      } catch (err) {
        windowErr = err;
      }
      expect(windowErr).toBeInstanceOf(HttpError);
      if (windowErr instanceof HttpError) {
        expect(windowErr.status).toBe(400);
        expect(windowErr.params).toEqual({ field: "validUntil" });
      }

      // 4. Superseded note cannot be restored via PATCH { archived: false } or version restore.
      const replacement = await createMemory(
        server.deps.db,
        restoredAt,
        {
          workspaceId: t.workspaceId,
          agentId: t.lia,
          scope: "agent",
          text: "Replacement note",
          validFrom: restoredAt,
          origin,
        },
        { author: { type: "person", id: t.ana.user.id } },
      );
      await changeMemory(
        server.deps.db,
        restoredAt,
        note.id,
        { archived: true, validUntil: restoredAt, supersededBy: replacement.id },
        { op: "archive", author: { type: "person", id: t.ana.user.id } },
      );
      const supersededPatch = await call(t.ana, t.workspaceId, "PATCH", `/memories/${note.id}`, {
        archived: false,
      });
      expect(supersededPatch.status).toBe(409);
      const supersededRestore = await call(
        t.ana,
        t.workspaceId,
        "POST",
        `/memories/${note.id}/versions/${v1.id}/restore`,
        {},
      );
      expect(supersededRestore.status).toBe(409);
    },
    SERVER_TEST_MS,
  );

  test(
    "GET /memory-reviews omits workspace scope by default for rolling-upgrade safety and includes it with includeWorkspace=1",
    async () => {
      const t = await team();
      const wsReview = await queueMemoryReview(server.deps, {
        workspaceId: t.workspaceId,
        agentId: t.lia,
        scope: "workspace",
        ownerUserId: null,
        op: "create",
        memoryId: null,
        path: "policies/rolling.md",
        newPath: null,
        text: "Workspace policy update",
        kind: "decision",
        about: null,
        replaces: null,
        baseSha256: null,
        reason: "contradiction",
        reasons: [{ flag: "contradiction", source: "contradiction" }],
        origin: { at: clock.toISOString(), by: null, channel: null, name: null },
        tool: "memory",
      });

      const defaultResp = await ok<{ reviews: MemoryReview[] }>(
        call(t.ana, t.workspaceId, "GET", "/memory-reviews"),
      );
      expect(defaultResp.reviews.some((r) => r.id === wsReview.id)).toBe(false);
      expect(defaultResp.reviews.every((r) => r.scope !== "workspace")).toBe(true);

      const optedIn = await ok<{ reviews: MemoryReview[] }>(
        call(t.ana, t.workspaceId, "GET", "/memory-reviews?includeWorkspace=1"),
      );
      expect(optedIn.reviews.some((r) => r.id === wsReview.id && r.scope === "workspace")).toBe(true);

      // Non-admin member still cannot see workspace reviews even with includeWorkspace=1.
      const memberOptedIn = await ok<{ reviews: MemoryReview[] }>(
        call(t.beto, t.workspaceId, "GET", "/memory-reviews?includeWorkspace=1"),
      );
      expect(memberOptedIn.reviews.some((r) => r.id === wsReview.id)).toBe(false);
    },
    SERVER_TEST_MS,
  );

  test(
    "PATCH reactivating an expired note (archived=false, validUntil<=now -> null or future) enforces the 10,000-item store quota",
    async () => {
      const t = await team();
      const now = new Date("2026-11-15T12:00:00.000Z");
      const earlier = new Date("2026-10-15T00:00:00.000Z");
      const past = new Date("2026-11-01T00:00:00.000Z");
      const futureIso = "2027-01-01T00:00:00.000Z";
      clock = now;
      const origin = { by: null, name: null, channel: null, at: earlier.toISOString() };

      // Insert an expired non-archived note plus MEMORY_STORE_MAX_ITEMS active items in the agent's store.
      const expired = await createMemory(
        server.deps.db,
        earlier,
        {
          workspaceId: t.workspaceId,
          agentId: t.lia,
          scope: "agent",
          text: "Expired temporary note",
          validFrom: earlier,
          validUntil: past,
          origin,
        },
        { author: { type: "person", id: t.ana.user.id } },
      );
      let firstActiveId = "";
      for (let i = 0; i < MEMORY_STORE_MAX_ITEMS; i += 1000) {
        const batch = Array.from({ length: Math.min(1000, MEMORY_STORE_MAX_ITEMS - i) }, (_, k) => ({
          id: `mem_q${n}_${i + k}`,
          workspaceId: t.workspaceId,
          agentId: t.lia,
          scope: "agent" as const,
          text: "active",
          origin,
          createdAt: now,
          updatedAt: now,
        }));
        if (i === 0 && batch[0]) firstActiveId = batch[0].id;
        await server.deps.db.insert(schema.memories).values(batch);
      }

      // Clearing validUntil or pushing it into the future reactivates the expired note -> 409 memory.store_full!
      const clearRes = await call(t.ana, t.workspaceId, "PATCH", `/memories/${expired.id}`, {
        validUntil: null,
      });
      expect([clearRes.status, clearRes.json.error.code]).toEqual([409, "memory.store_full"]);

      const extendRes = await call(t.ana, t.workspaceId, "PATCH", `/memories/${expired.id}`, {
        validUntil: futureIso,
      });
      expect([extendRes.status, extendRes.json.error.code]).toEqual([409, "memory.store_full"]);

      // Freeing 1 slot allows reactivation to succeed.
      await ok(call(t.ana, t.workspaceId, "PATCH", `/memories/${firstActiveId}`, { archived: true }));
      const reactivated = await ok<Memory>(
        call(t.ana, t.workspaceId, "PATCH", `/memories/${expired.id}`, { validUntil: null }),
      );
      expect(reactivated.archived).toBe(false);
      expect(reactivated.validUntil).toBeNull();
    },
    SERVER_TEST_MS * 2,
  );

  test(
    "bitemporal recordedAt queries reconstruct versioned validFrom/validUntil before applying asOf (Jan 3 vs Jan 4)",
    async () => {
      const t = await team();
      const jan1 = new Date("2026-01-01T00:00:00.000Z");
      const jan1Noon = new Date("2026-01-01T12:00:00.000Z");
      const jan2 = new Date("2026-01-02T00:00:00.000Z");
      const jan3 = new Date("2026-01-03T00:00:00.000Z");
      const jan4 = new Date("2026-01-04T00:00:00.000Z");
      const jan5 = new Date("2026-01-05T00:00:00.000Z");
      const jan6 = new Date("2026-01-06T00:00:00.000Z");

      const note = await createMemory(
        server.deps.db,
        jan1,
        {
          workspaceId: t.workspaceId,
          agentId: t.lia,
          scope: "agent",
          text: "On-call rotation starts Monday.",
          validFrom: jan1,
          validUntil: null,
          origin: { by: null, name: null, channel: null, at: jan1.toISOString() },
        },
        { author: { type: "person", id: t.ana.user.id } },
      );

      // Before retroactive edit: on Jan 3, asking (asOf=Jan 3, recordedAt=Jan 3) returns the note.
      const beforeEdit = await ok<{ memories: Memory[] }>(
        call(
          t.ana,
          t.workspaceId,
          "GET",
          `/agents/${t.lia}/memories?asOf=${encodeURIComponent(jan3.toISOString())}&recordedAt=${encodeURIComponent(jan3.toISOString())}`,
        ),
      );
      expect(beforeEdit.memories.map((m) => [m.id, m.validUntil])).toEqual([[note.id, null]]);

      // On Jan 4, a validity-only PATCH sets validUntil = Jan 2 (no text/path/archived change).
      clock = jan4;
      const patched = await ok<Memory>(
        call(t.ana, t.workspaceId, "PATCH", `/memories/${note.id}`, {
          validUntil: jan2.toISOString(),
          reason: "retroactive expiry",
        }),
      );
      expect(patched.validUntil).toBe(jan2.toISOString());

      // Validity-only edit recorded an immutable version carrying the updated validUntil.
      const versions = await ok<{
        versions: Array<{ seq: number; validFrom?: string | null; validUntil?: string | null }>;
      }>(call(t.ana, t.workspaceId, "GET", `/memories/${note.id}/versions`));
      expect(versions.versions.map((v) => [v.seq, v.validFrom, v.validUntil])).toEqual([
        [1, jan1.toISOString(), null],
        [2, jan1.toISOString(), jan2.toISOString()],
      ]);

      // Re-running (asOf=Jan 3, recordedAt=Jan 3) MUST STILL return the note as it was known on Jan 3!
      const replayJan3 = await ok<{ memories: Memory[] }>(
        call(
          t.ana,
          t.workspaceId,
          "GET",
          `/agents/${t.lia}/memories?asOf=${encodeURIComponent(jan3.toISOString())}&recordedAt=${encodeURIComponent(jan3.toISOString())}`,
        ),
      );
      expect(replayJan3.memories.map((m) => [m.id, m.validFrom, m.validUntil])).toEqual([
        [note.id, jan1.toISOString(), null],
      ]);

      // Asking (asOf=Jan 3, recordedAt=Jan 4) reflects the retroactive expiry -> omitted!
      const jan3AsOfJan4 = await ok<{ memories: Memory[] }>(
        call(
          t.ana,
          t.workspaceId,
          "GET",
          `/agents/${t.lia}/memories?asOf=${encodeURIComponent(jan3.toISOString())}&recordedAt=${encodeURIComponent(jan4.toISOString())}`,
        ),
      );
      expect(jan3AsOfJan4.memories.some((m) => m.id === note.id)).toBe(false);

      // Asking (asOf=Jan 1 12:00, recordedAt=Jan 4) still includes it with validUntil = Jan 2.
      const jan1AsOfJan4 = await ok<{ memories: Memory[] }>(
        call(
          t.ana,
          t.workspaceId,
          "GET",
          `/agents/${t.lia}/memories?asOf=${encodeURIComponent(jan1Noon.toISOString())}&recordedAt=${encodeURIComponent(jan4.toISOString())}`,
        ),
      );
      expect(jan1AsOfJan4.memories.map((m) => [m.id, m.validUntil])).toEqual([[note.id, jan2.toISOString()]]);

      // On Jan 6, a validity-only edit moves validFrom forward to Jan 5 (clearing validUntil):
      // (asOf=Jan 1 12:00, recordedAt=Jan 4) STILL returns it, while recordedAt=Jan 6 omits it.
      clock = jan6;
      await ok<Memory>(
        call(t.ana, t.workspaceId, "PATCH", `/memories/${note.id}`, {
          validFrom: jan5.toISOString(),
          validUntil: null,
        }),
      );
      const jan1ReplayJan4 = await ok<{ memories: Memory[] }>(
        call(
          t.ana,
          t.workspaceId,
          "GET",
          `/agents/${t.lia}/memories?asOf=${encodeURIComponent(jan1Noon.toISOString())}&recordedAt=${encodeURIComponent(jan4.toISOString())}`,
        ),
      );
      expect(jan1ReplayJan4.memories.map((m) => [m.id, m.validFrom, m.validUntil])).toEqual([
        [note.id, jan1.toISOString(), jan2.toISOString()],
      ]);
      const jan1AtJan6 = await ok<{ memories: Memory[] }>(
        call(
          t.ana,
          t.workspaceId,
          "GET",
          `/agents/${t.lia}/memories?asOf=${encodeURIComponent(jan1Noon.toISOString())}&recordedAt=${encodeURIComponent(jan6.toISOString())}`,
        ),
      );
      expect(jan1AtJan6.memories.some((m) => m.id === note.id)).toBe(false);
    },
    SERVER_TEST_MS,
  );

  test(
    "Round 2 Finding 4: legacy writer versions (valid_from=NULL, valid_until=NULL) preserve prior validity bounds while explicit bitemporal clears make them unbounded",
    async () => {
      const t = await team();
      const jan1 = new Date("2026-01-01T00:00:00.000Z");
      const jan2 = new Date("2026-01-02T00:00:00.000Z");
      const jan3 = new Date("2026-01-03T00:00:00.000Z");
      const jan4 = new Date("2026-01-04T00:00:00.000Z");
      const jan5 = new Date("2026-01-05T00:00:00.000Z");

      // 1. Bitemporal-aware create with validUntil = Jan 2 (version 1 gets non-null validFrom = Jan 1, validUntil = Jan 2).
      const bounded = await createMemory(
        server.deps.db,
        jan1,
        {
          workspaceId: t.workspaceId,
          agentId: t.lia,
          scope: "agent",
          text: "Holiday shipping cutoff is Jan 2.",
          validFrom: null, // omitted explicit validFrom still records createdAt on version 1!
          validUntil: jan2,
          origin: { by: null, name: null, channel: null, at: jan1.toISOString() },
        },
        { author: { type: "person", id: t.ana.user.id } },
      );

      // 2. Simulate a legacy rolling-upgrade writer updating text on Jan 3: it omits valid_from & valid_until
      //    when inserting seq=2 into memory_versions (leaving both NULL) while memories.valid_until stays Jan 2.
      const legacyText = "Holiday shipping cutoff is Jan 2 (edited by legacy binary).";
      await server.deps.db
        .update(schema.memories)
        .set({ text: legacyText, updatedAt: jan3 })
        .where(eq(schema.memories.id, bounded.id));
      await server.deps.db.insert(schema.memoryVersions).values({
        id: newId("mv"),
        workspaceId: t.workspaceId,
        memoryId: bounded.id,
        seq: 2,
        op: "update",
        text: legacyText,
        path: null,
        archived: false,
        sha256: contentSha256(legacyText),
        authorKind: "person",
        authorId: t.ana.user.id,
        reason: "legacy text edit",
        validFrom: null,
        validUntil: null,
        createdAt: jan3,
      });

      const base = and(eq(schema.memories.id, bounded.id), eq(schema.memories.scope, "agent"));
      if (!base) throw new Error("missing base");

      // At asOf = Jan 3 (> Jan 2) and recordedAt = Jan 3 (after legacy edit): expiry Jan 2 MUST still hold -> excluded!
      expect(await memoriesAt(server.deps.db, base, { asOf: jan3, recordedAt: jan3 })).toEqual([]);

      // At asOf = Jan 1 12:00 (< Jan 2) and recordedAt = Jan 3: returns the updated legacy text WITH validUntil = Jan 2!
      const jan1Noon = new Date("2026-01-01T12:00:00.000Z");
      const beforeExpiry = await memoriesAt(server.deps.db, base, { asOf: jan1Noon, recordedAt: jan3 });
      expect(beforeExpiry.map((m) => [m.id, m.text, m.validUntil?.toISOString()])).toEqual([
        [bounded.id, legacyText, jan2.toISOString()],
      ]);

      // 3. Explicit bitemporal-aware clear on Jan 4 (PATCH { validUntil: null }) writes seq=3 with
      //    validFrom != null and validUntil = null -> NOW unbounded at asOf = Jan 3, recordedAt = Jan 4!
      clock = jan4;
      await ok<Memory>(call(t.ana, t.workspaceId, "PATCH", `/memories/${bounded.id}`, { validUntil: null }));
      const afterExplicitClear = await memoriesAt(server.deps.db, base, { asOf: jan3, recordedAt: jan4 });
      expect(afterExplicitClear.map((m) => [m.id, m.validUntil])).toEqual([[bounded.id, null]]);
      // Historical replay at recordedAt = Jan 3 STILL excludes it at asOf = Jan 3!
      expect(await memoriesAt(server.deps.db, base, { asOf: jan3, recordedAt: jan3 })).toEqual([]);
      // And after a further legacy edit at Jan 5, it stays unbounded (inherits seq=3's explicit clear)!
      const legacyText2 = "Holiday shipping cutoff cleared (legacy edit 2).";
      await server.deps.db
        .update(schema.memories)
        .set({ text: legacyText2, updatedAt: jan5 })
        .where(eq(schema.memories.id, bounded.id));
      await server.deps.db.insert(schema.memoryVersions).values({
        id: newId("mv"),
        workspaceId: t.workspaceId,
        memoryId: bounded.id,
        seq: 4,
        op: "update",
        text: legacyText2,
        path: null,
        archived: false,
        sha256: contentSha256(legacyText2),
        authorKind: "person",
        authorId: t.ana.user.id,
        reason: "legacy edit after clear",
        validFrom: null,
        validUntil: null,
        createdAt: jan5,
      });
      const afterSecondLegacy = await memoriesAt(server.deps.db, base, { asOf: jan3, recordedAt: jan5 });
      expect(afterSecondLegacy.map((m) => [m.id, m.text, m.validUntil])).toEqual([
        [bounded.id, legacyText2, null],
      ]);
    },
    SERVER_TEST_MS,
  );
});
