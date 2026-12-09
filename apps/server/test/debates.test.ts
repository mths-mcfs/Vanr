// Ported from the origin's debate tests, through routes/debates. An agent's turn and the synthesis ask the runtime
// for a text, which answers with the test's script (`script`): the debate calls follow it, anything else is the
// fake model.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { fakeProvider } from "@vanr/engine/models/fake";
import type { ModelRequest } from "@vanr/engine/models/types";
import { and, eq, sql } from "drizzle-orm";
import { textProvider } from "../src/debate-benchmark";
import {
  type DebatePostRow,
  debateById,
  POST_CHARS,
  resumeDebates,
  TRANSCRIPT_CHARS,
  transcript,
} from "../src/debates";
import type { RunningServer } from "../src/server";
import {
  Browser,
  type RealtimeFrame,
  SERVER_TEST_MS,
  signedIn,
  startTestServer,
  TestSocket,
} from "./harness";
import { addToChannel, call, seedAgent, ws } from "./route-calls";
import { memberOf, type Person, seedChannel, seedWorkspace } from "./seed";

const lastText = (req: ModelRequest) =>
  req.messages
    .at(-1)
    ?.content.flatMap((c) => (c.type === "text" ? [c.text] : []))
    .join("") ?? "";
/** An agent's turn: the argument, then the position as the debate protocol reads it. */
const position = (answer: string) =>
  `I say ${answer}.\n${JSON.stringify({ answer, confidence: 0.7, reason: "", evidence: [] })}`;
/** What a debate call answers, by the agent's name, the round (null: the synthesis). */
type Script = (agent: string, round: number | null) => string;
const byName: Script = (agent) => position(agent.toLowerCase());
let script: Script = byName;

let server: RunningServer;
beforeAll(async () => {
  const scripted = textProvider((req) => {
    const agent = /^You are (\S+)/.exec(req.system)?.[1] ?? "?";
    const round = /^Round (\d+)/.exec(lastText(req));
    return script(agent, round ? Number(round[1]) : null);
  });
  const fake = fakeProvider();
  const debateCall = (req: ModelRequest) => /^(Round \d+ of|Write the synthesis)/.test(lastText(req));
  server = await startTestServer({
    modelProvider: { kind: "fake", stream: (req) => (debateCall(req) ? scripted : fake).stream(req) },
  });
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@debates.test`;
const settle = () => server.deps.runtime.settle();
const ev = (f: RealtimeFrame) => f.event as RealtimeFrame;

async function team() {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, ana, "Debate");
  const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
  const caio = await memberOf(server, workspaceId, "Caio", email("caio"));
  // The workspace's one agent; a table of several agents was a multi-bot debate (sectors debate now, #287).
  const lia = await seedAgent(server, workspaceId, ana, "lia", [general]);
  const base = `${ws(workspaceId)}/debates`;
  const open = async (who: Person, input: Record<string, unknown>) => {
    const res = await call(who, "POST", base, input);
    if (res.status !== 201) throw new Error(`create failed: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body;
  };
  return { workspaceId, general, ana, beto, caio, lia, base, open };
}

describe("a turn's paid call", () => {
  test(
    "a round resumed after a fall between an agent's answer and its post posts the recorded answer, without a second call",
    async () => {
      const { open, ana, lia } = await team();
      let calls = 0;
      let armed = false;
      script = (agent, round) => {
        if (agent === "Lia" && round === 0 && ++calls === 1) armed = true;
        return byName(agent, round);
      };
      // The fall: the post's write fails once, right after the answer came back.
      const real = server.deps.db;
      server.deps.db = new Proxy(real, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (prop !== "transaction") return typeof value === "function" ? value.bind(target) : value;
          return (fn: (tx: unknown) => Promise<unknown>) =>
            target.transaction((tx) =>
              fn(
                new Proxy(tx, {
                  get(t, p) {
                    const v = Reflect.get(t, p, t);
                    if (p !== "insert") return typeof v === "function" ? v.bind(t) : v;
                    return (table: unknown) => {
                      if (armed && table === schema.debatePosts) {
                        armed = false;
                        throw new Error("fell before the post");
                      }
                      return t.insert(table as typeof schema.debatePosts);
                    };
                  },
                }),
              ),
            );
        },
      });
      try {
        const created = await open(ana, {
          title: "Paid once?",
          goal: "Decide",
          agentIds: [lia.id],
          rounds: 0,
          speakers: [{ type: "agent", id: lia.id }],
        });
        await settle();
        expect(calls).toBe(1);
        await resumeDebates(server.deps);
        await settle();
        const posts = await server.deps.db
          .select()
          .from(schema.debatePosts)
          .where(and(eq(schema.debatePosts.debateId, created.id), eq(schema.debatePosts.kind, "turn")));
        expect([calls, posts.map((p) => p.body)]).toEqual([1, ["I say lia."]]);
      } finally {
        server.deps.db = real;
        script = byName;
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "a turn whose answer can't be recorded posts it all the same, and leaves no claim behind",
    async () => {
      const { open, ana, lia } = await team();
      let calls = 0;
      script = (agent, round) => {
        if (agent === "Lia" && round === 0) calls++;
        return byName(agent, round);
      };
      let failed = false;
      const real = server.deps.db;
      server.deps.db = new Proxy(real, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (prop !== "update") return typeof value === "function" ? value.bind(target) : value;
          return (table: unknown) => {
            const builder = target.update(table as typeof schema.effectKeys);
            if (table !== schema.effectKeys || failed) return builder;
            return new Proxy(builder, {
              get(b, p) {
                const v = Reflect.get(b, p, b);
                if (p !== "set") return typeof v === "function" ? v.bind(b) : v;
                return (row: { status?: string }) => {
                  if (row.status === "done") {
                    failed = true;
                    throw new Error("record failed");
                  }
                  return v.call(b, row);
                };
              },
            });
          };
        },
      });
      try {
        const created = await open(ana, {
          title: "Recorded?",
          goal: "Decide",
          agentIds: [lia.id],
          rounds: 0,
          speakers: [{ type: "agent", id: lia.id }],
        });
        await settle();
        const posts = await server.deps.db
          .select()
          .from(schema.debatePosts)
          .where(and(eq(schema.debatePosts.debateId, created.id), eq(schema.debatePosts.kind, "turn")));
        const claims = await server.deps.db
          .select()
          .from(schema.effectKeys)
          .where(sql`${schema.effectKeys.key} like ${`debate-turn:${created.id}:%`}`);
        expect([failed, calls, posts.length, claims.length]).toEqual([true, 1, 1, 0]);
      } finally {
        server.deps.db = real;
        script = byName;
      }
    },
    SERVER_TEST_MS,
  );
});

describe("debates", () => {
  test(
    'two people at the table: both have the turn in "waiting for you" (the round runs in parallel)',
    async () => {
      const { workspaceId, base, open, ana, beto, caio, lia } = await team();
      const created = await open(ana, {
        title: "Change supplier?",
        goal: "Decide by Friday",
        agentIds: [lia.id],
        rounds: 1,
        speakers: [
          { type: "agent", id: lia.id },
          { type: "person", id: beto.user.id },
          { type: "person", id: caio.user.id },
        ],
      });
      expect(created.waitingUserIds.sort()).toEqual([beto.user.id, caio.user.id].sort());
      await settle();
      for (const who of [beto, caio]) {
        const waiting = (await call(who, "GET", `${ws(workspaceId)}/notifications?filter=waiting`)).body
          .items;
        expect(waiting.map((x: { kind: string }) => x.kind)).toContain("debate_turn");
      }
      expect((await call(beto, "GET", `${base}/${created.id}`)).body.awaitedUserId).not.toBeNull();
    },
    SERVER_TEST_MS,
  );
});

describe("the debates' debts (F2-3.2-P0-01)", () => {
  test(
    "a debate opened from an issue of a private channel: only whoever reads the channel may open it",
    async () => {
      const { workspaceId, base, ana, beto, lia } = await team();
      const secret = await seedChannel(server, workspaceId, {
        name: "deal",
        visibility: "private",
        members: [ana],
      });
      const issue = await call(ana, "POST", `${ws(workspaceId)}/issues`, {
        title: "Quiet merger",
        channelId: secret,
      });
      expect(issue.status).toBe(201);
      const input = { title: "Go or not", goal: "Decide", agentIds: [lia.id], rounds: 1 };
      const missing = await call(beto, "POST", base, { ...input, sourceIssueId: "iss_missing" });
      const refused = await call(beto, "POST", base, { ...input, sourceIssueId: issue.body.id });
      expect([refused.status, refused.body]).toEqual([404, missing.body]);
      expect((await call(ana, "POST", base, { ...input, sourceIssueId: issue.body.id })).status).toBe(201);
      await settle();
    },
    SERVER_TEST_MS,
  );

  test(
    "a debate of a private channel: whoever isn't in the channel doesn't see it in the list, the read, the search or the socket",
    async () => {
      const { workspaceId, base, open, ana, beto, caio, lia } = await team();
      const betoSocket = await TestSocket.open(beto.browser, workspaceId);
      const secret = await seedChannel(server, workspaceId, {
        name: "board",
        visibility: "private",
        members: [ana],
      });
      const hidden = await open(ana, {
        title: "Confidential layoffs",
        goal: "Plan to cut staff",
        agentIds: [lia.id],
        rounds: 1,
        channelId: secret,
      });
      const shown = await open(ana, {
        title: "Public layoffs",
        goal: "General policy",
        agentIds: [lia.id],
        rounds: 1,
      });
      await settle();

      // The list and the read.
      const ids = async (who: Person) =>
        ((await call(who, "GET", base)).body.debates as { id: string }[]).map((d) => d.id);
      expect(await ids(beto)).toEqual([shown.id]);
      expect((await ids(ana)).sort()).toEqual([hidden.id, shown.id].sort());
      expect((await call(beto, "GET", `${base}/${hidden.id}`)).status).toBe(404);
      expect((await call(beto, "POST", `${base}/${hidden.id}/posts`, { body: "hi" })).status).toBe(404);
      // The search.
      const hits = async (who: Person, q: string) =>
        (
          (await call(who, "GET", `${ws(workspaceId)}/search?q=${encodeURIComponent(q)}&kinds=debate`)).body
            .hits as { sourceId: string }[]
        ).map((h) => h.sourceId);
      expect(await hits(beto, "layoffs")).toEqual([shown.id]);
      expect(await hits(ana, "Confidential")).toEqual([hidden.id]);
      // The socket: Beto got the public debate's events and none of the private one's.
      const debateIds = betoSocket.frames
        .filter((f) => f.type === "event")
        .map((f) => ev(f))
        .filter((e) => String(e.type).startsWith("debate."))
        .map((e) => (e as { debateId?: string }).debateId);
      expect(debateIds).toContain(shown.id);
      expect(debateIds).not.toContain(hidden.id);
      betoSocket.close();

      // Nobody outside the channel is called to its table: the debate stays the channel's.
      const called = await call(ana, "PUT", `${base}/${hidden.id}/participants`, {
        peopleToAdd: [caio.user.id],
      });
      expect(called.status).toBe(400);
      expect((await call(caio, "GET", `${base}/${hidden.id}`)).status).toBe(404);
      expect(await ids(caio)).not.toContain(hidden.id);
      // Whoever joins the channel starts seeing it.
      await addToChannel(server, secret, { type: "person", id: beto.user.id });
      expect((await call(beto, "GET", `${base}/${hidden.id}`)).body.id).toBe(hidden.id);
    },
    SERVER_TEST_MS,
  );

  test("cutting the transcript: each post and the total have a ceiling, the latest stay", () => {
    const posts = Array.from({ length: 20 }, (_, i) => ({
      id: `p${i}`,
      author: { type: "agent", id: "ag" },
      kind: "turn",
      round: i + 1,
      body: `${String(i).padStart(2, "0")}${"x".repeat(5000)}`,
      meta: {},
    })) as unknown as DebatePostRow[];
    const text = transcript(posts, new Map([["ag", "Lia"]]));
    expect(text.length).toBeLessThanOrEqual(TRANSCRIPT_CHARS + 100);
    expect(text).toContain("earlier post(s) omitted");
    expect(text).toContain('<post round="20" from="Lia">\n19');
    expect(text).not.toContain('<post round="1" from="Lia">\n00');
    for (const line of text.split("\n\n").slice(1)) expect(line.length).toBeLessThan(POST_CHARS + 40);
  });
});

describe("anonymity through the routes", () => {});

describe("anonymity when the table changes", () => {});

describe("pseudonyms of the agents that only speak", () => {});

describe("anonymity when an agent leaves", () => {});

describe("an answer when closing its notice fails", () => {
  test(
    "the answer is saved and the debate still moves on: the round closes and goes to the synthesis",
    async () => {
      const { workspaceId, base, open, ana, beto, lia } = await team();
      const t = await open(ana, {
        title: "Notice",
        goal: "Close it?",
        agentIds: [lia.id],
        rounds: 3,
        speakers: [{ type: "person", id: beto.user.id }],
      });
      await settle();
      expect((await debateById(server.deps.db, workspaceId, t.id)).round).toBe(0);
      // The next write to the notifications fails, once.
      const db = server.deps.db;
      let failed = false;
      server.deps.db = new Proxy(db, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (prop !== "update") return typeof value === "function" ? value.bind(target) : value;
          return (table: unknown) => {
            if (table === schema.notifications && !failed) {
              failed = true;
              throw new Error("notifications down");
            }
            return target.update(table as typeof schema.notifications);
          };
        },
      });
      try {
        const res = await call(beto, "POST", `${base}/${t.id}/posts`, { body: "mine", answer: "yes" });
        expect(res.status).toBe(500);
      } finally {
        server.deps.db = db;
      }
      expect(failed).toBe(true);
      await settle();
      // The only voter answered: the round closed and the debate went on to its synthesis, which the lead wrote.
      const row = await debateById(server.deps.db, workspaceId, t.id);
      expect([row.round, row.status, row.endReason]).toEqual([0, "done", "unanimous"]);
    },
    SERVER_TEST_MS,
  );
});

describe("debate estimate", () => {});

describe("debates: who may call each route", () => {
  test(
    "another workspace, a non-member, a signed-out caller, the wrong role and a private channel are rejected",
    async () => {
      const { workspaceId, general, base, open, ana, beto, caio, lia } = await team();
      // Caio at the table keeps it open while the routes are tried.
      const t = await open(ana, {
        title: "Guarded",
        goal: "x",
        agentIds: [lia.id],
        rounds: 1,
        speakers: [
          { type: "agent", id: lia.id },
          { type: "person", id: caio.user.id },
        ],
      });
      await settle();
      const [m] = await server.deps.db
        .insert(schema.messages)
        .values({
          id: `msg_guard_${n}`,
          workspaceId,
          channelId: general,
          authorKind: "agent",
          authorId: lia.id,
          body: "Debate?",
          meta: { debateSuggestion: { title: "Guard", agentIds: [lia.id] } },
        })
        .returning();
      const sugg = `${ws(workspaceId)}/debate-suggestions/${m?.id}`;
      const routes: [string, string, unknown?][] = [
        ["GET", base],
        ["GET", `${base}/estimate?agentIds=${lia.id}&rounds=1`],
        ["GET", `${base}/metrics`],
        ["GET", `${base}/${t.id}`],
        ["POST", base, { title: "x", goal: "y", agentIds: [lia.id] }],
        ["POST", `${base}/${t.id}/posts`, { body: "x" }],
        ["POST", `${base}/${t.id}/skip`],
        ["POST", `${base}/${t.id}/conclude`],
        ["POST", `${base}/${t.id}/cancel`],
        ["POST", `${base}/${t.id}/resume`],
        ["PUT", `${base}/${t.id}/participants`, {}],
        ["POST", `${base}/${t.id}/issues`, { items: [{ title: "x" }] }],
        ["POST", `${base}/${t.id}/verdict`, { action: "accept" }],
        ["GET", `${base}/${t.id}/review`],
        ["POST", `${base}/${t.id}/review`, { pick: "a" }],
        ["POST", `${sugg}/accept`, {}],
        ["POST", `${sugg}/dismiss`],
      ];
      const outsider = await signedIn(server, "Out", email("out"));
      const other = await seedWorkspace(server, outsider, "Other");
      const anonymous: Person = { browser: new Browser(server.url), user: { id: "", name: "", email: "" } };
      for (const [method, path, payload] of routes) {
        expect([method, path, (await call(outsider, method, path, payload)).status]).toEqual([
          method,
          path,
          404,
        ]);
        expect([method, path, (await call(anonymous, method, path, payload)).status]).toEqual([
          method,
          path,
          401,
        ]);
      }
      // The debate through the outsider's own workspace isn't there.
      expect((await call(outsider, "GET", `${ws(other.workspaceId)}/debates/${t.id}`)).status).toBe(404);
      // A member who doesn't run the debate can't conclude, cancel, resume, change the table, make issues or judge.
      for (const action of ["conclude", "cancel", "resume", "issues", "verdict"])
        expect([
          action,
          (
            await call(
              beto,
              "POST",
              `${base}/${t.id}/${action}`,
              action === "issues"
                ? { items: [{ title: "x" }] }
                : action === "verdict"
                  ? { action: "accept" }
                  : undefined,
            )
          ).status,
        ]).toEqual([action, 403]);
      expect((await call(beto, "PUT", `${base}/${t.id}/participants`, {})).status).toBe(403);
      // Not their turn: skipping is rejected without saying whose turn it is.
      expect((await call(beto, "POST", `${base}/${t.id}/skip`)).body.error.code).toBe("debate.out_of_turn");
      // Whoever runs the debate can't bring to the table someone outside the workspace, as a reader or a speaker.
      const table = await debateById(server.deps.db, workspaceId, t.id);
      for (const body of [{ peopleToAdd: [outsider.user.id] }, { addSpeakerUserIds: [outsider.user.id] }]) {
        const res = await call(ana, "PUT", `${base}/${t.id}/participants`, body);
        expect([Object.keys(body)[0], res.status, res.body.error?.code]).toEqual([
          Object.keys(body)[0],
          404,
          "not_found",
        ]);
      }
      const untouched = await debateById(server.deps.db, workspaceId, t.id);
      expect([untouched.userIds, untouched.speakers]).toEqual([table.userIds, table.speakers]);
      // An admin runs anyone's debate.
      const admin = await memberOf(server, workspaceId, "Adm", email("adm"), "admin");
      expect((await call(admin, "POST", `${base}/${t.id}/cancel`)).body.status).toBe("canceled");

      // A private channel: its debate and its suggestions don't exist for whoever doesn't read it.
      const secret = await seedChannel(server, workspaceId, {
        name: "private",
        visibility: "private",
        members: [ana],
      });
      const hidden = await open(ana, {
        title: "Hidden",
        goal: "x",
        agentIds: [lia.id],
        rounds: 1,
        channelId: secret,
      });
      await settle();
      await server.deps.db
        .update(schema.debates)
        .set({
          status: "done",
          synthesis: sql`'{"format":"decision","revision":1,"structured":{"summary":"s"}}'::jsonb`,
        })
        .where(eq(schema.debates.id, hidden.id));
      for (const [method, path, payload] of [
        ["GET", `${base}/${hidden.id}`],
        ["POST", `${base}/${hidden.id}/posts`, { body: "x" }],
        ["POST", `${base}/${hidden.id}/skip`],
        ["GET", `${base}/${hidden.id}/review`],
        ["POST", `${base}/${hidden.id}/review`, { pick: "a" }],
        ["POST", `${base}/${hidden.id}/verdict`, { action: "accept" }],
      ] as [string, string, unknown?][])
        expect([method, path, (await call(beto, method, path, payload)).status]).toEqual([method, path, 404]);
      const [pm] = await server.deps.db
        .insert(schema.messages)
        .values({
          id: `msg_private_${n}`,
          workspaceId,
          channelId: secret,
          authorKind: "agent",
          authorId: lia.id,
          body: "Debate?",
          meta: { debateSuggestion: { title: "Private", agentIds: [lia.id] } },
        })
        .returning();
      expect(
        (await call(beto, "POST", `${ws(workspaceId)}/debate-suggestions/${pm?.id}/accept`, {})).status,
      ).toBe(404);
      // Opening a debate in a channel the person doesn't read is rejected as if it didn't exist.
      expect(
        (await call(beto, "POST", base, { title: "x", goal: "y", agentIds: [lia.id], channelId: secret }))
          .status,
      ).toBe(404);
    },
    SERVER_TEST_MS,
  );
});
