// Routines P1 through routes/routines: a test run and the draft, the event filter and the edit, many triggers per
// routine, versions and replay, the failure alert, and review mode tied to the control center. The access attacks
// keep what the base already does: an event from a private channel reaches only the routines that may see it, and
// configuring the workspace doesn't open a private channel's routine.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { MessageMeta, Routine, RoutineInput, RoutineTrigger } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { fakeProvider } from "@vanr/engine/models/fake";
import type { ModelRequest } from "@vanr/engine/models/types";
import { and, eq } from "drizzle-orm";
import { openDm } from "../src/channels";
import { eventMatches, patternProblem } from "../src/routines";
import { personSaid } from "../src/runtime/reviewer";
import type { RunningServer } from "../src/server";
import { signWebhook } from "../src/webhook-signature";
import { startFakeMcp } from "./fake-mcp";
import { SERVER_TEST_MS, signedIn, startTestServer, waitFor } from "./harness";
import { wrapQuery } from "./lock-double";
import { addToChannel, type Called, call, seedAgent, ws } from "./route-calls";
import { memberOf, type Person, seedChannel, seedWorkspace } from "./seed";

let skew = 0;
const MIN = 60_000;
const HOUR = 60 * MIN;
let server: RunningServer;
/** Every request the model got: what each run reads of its conversation. */
const seen: ModelRequest[] = [];
/** A connector whose `archive_item` asks a question before it acts (MRTR). */
const stock = startFakeMcp({ modern: true });
beforeAll(async () => {
  const fake = fakeProvider();
  server = await startTestServer({
    env: { ALLOW_PRIVATE_NETWORKS: "true" },
    fetchExternal: fetch,
    now: () => new Date(Date.now() + skew),
    modelProvider: {
      kind: "fake",
      stream: (req) => {
        seen.push({ ...req, messages: [...req.messages] });
        return fake.stream(req);
      },
    },
  });
}, SERVER_TEST_MS);
afterAll(async () => {
  await server.stop();
  stock.stop();
}, SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@routines-p1.test`;
const settle = () => server.deps.runtime.settle();
const tick = async () => {
  await server.runtime.tick();
  await settle();
};
/** CPU time of this process (PGlite runs in it): the machine's load doesn't inflate it. */
const cpuMs = () => {
  const u = process.cpuUsage();
  return (u.user + u.system) / 1000;
};

const ok = (res: Called, status = 200) => {
  if (res.status !== status)
    throw new Error(`expected ${status}, got ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
};

async function team() {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, ana, "Routines P1");
  const lia = await seedAgent(server, workspaceId, ana, "lia", [general]);
  // Every built-in tool, as the agents route grants a new agent.
  await server.deps.db
    .insert(schema.agentGrants)
    .values({ agentId: lia.id, workspaceId, connectionId: "", scope: "*" });
  const w = ws(workspaceId);
  const base = `${w}/routines`;
  const routine = (id: string) => `${base}/${id}`;
  const create = async (input: Partial<RoutineInput>, who: Person = ana) =>
    ok(
      await call(who, "POST", base, {
        agentId: lia.id,
        prompt: "Summary",
        target: { kind: "channel", channelId: general },
        ...input,
      }),
      201,
    );
  const listed = async (who: Person, id: string) =>
    (ok(await call(who, "GET", base)).routines as Routine[]).find((r) => r.id === id);
  const newIssue = (who: Person, body: Record<string, unknown>) => call(who, "POST", `${w}/issues`, body);
  return { workspaceId, w, general, ana, lia, base, routine, create, listed, newIssue };
}

const runsOf = (routineId: string) =>
  server.deps.db
    .select()
    .from(schema.routineExecutions)
    .where(eq(schema.routineExecutions.routineId, routineId));
const issuesOf = (workspaceId: string) =>
  server.deps.db.select().from(schema.issues).where(eq(schema.issues.workspaceId, workspaceId));
const agentMessages = async (channelId: string) =>
  (await server.deps.db.select().from(schema.messages).where(eq(schema.messages.channelId, channelId)))
    .filter((m) => m.authorKind === "agent")
    .map((m) => ({ ...m, meta: m.meta as MessageMeta }));
const dmOf = (workspaceId: string, userId: string, agentId: string) =>
  openDm(server.deps.db, { workspaceId, userId, other: { type: "agent", id: agentId } });

const hourly: RoutineTrigger = { kind: "schedule", rule: { freq: "hourly", timezone: "UTC" } };
const issueTool = (title: string) => `[[tool:create_issue ${JSON.stringify({ title })}]]`;

async function signedPost(url: string, secret: string, id: string, body: string) {
  const ts = Math.floor((Date.now() + skew) / 1000);
  return fetch(url, {
    method: "POST",
    body,
    headers: {
      "content-type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": String(ts),
      "webhook-signature": signWebhook(secret, id, ts, body),
    },
  });
}

async function pendingApprovals(who: Person, w: string) {
  let pending: { id: string; tool: string; payloadHash: string | null; rememberLabel: string | null }[] = [];
  await waitFor(async () => {
    pending = ok(await call(who, "GET", `${w}/approvals?status=pending`)).approvals;
    return pending.length > 0;
  });
  return pending;
}

describe("a test run and the draft against the published version", () => {
  test(
    "a test run writes nothing: the issue becomes 'would do', and nothing goes out in the target channel",
    async () => {
      const { workspaceId, ana, lia, general, routine, create } = await team();
      const r = await create({
        trigger: { kind: "webhook" },
        prompt: `Open the issue ${issueTool("Tested")}`,
      });
      const res = ok(await call(ana, "POST", `${routine(r.id)}/test`, { sample: '{"order":42}' }));
      expect(res.runId).toBeTruthy();
      await settle();
      const [run] = await runsOf(r.id);
      expect(run).toMatchObject({ trigger: "test", status: "ok" });
      expect(run?.wouldDo).toEqual([
        expect.objectContaining({ tool: "create_issue", decision: "allow" }),
        expect.objectContaining({ tool: "reply", title: "Reply in #general" }),
      ]);
      expect(await issuesOf(workspaceId)).toHaveLength(0);
      // The request and the reply stayed in the creator's DM; #general saw nothing.
      expect(await agentMessages(general)).toHaveLength(0);
      expect(run?.channelId).toBe(await dmOf(workspaceId, ana.user.id, lia.id));
      // The example goes in marked as outside content, as a webhook's body would.
      expect(run?.payload).toMatchObject({ untrusted: expect.stringContaining("test sample") });
      ok(await call(ana, "POST", `${routine(r.id)}/run`, {}));
      await settle();
      expect((await issuesOf(workspaceId)).map((i) => i.title)).toEqual(["Tested"]);
    },
    SERVER_TEST_MS,
  );

  test(
    "the draft: a test run runs the draft; the published one doesn't change until it is published (a new version)",
    async () => {
      const { workspaceId, ana, routine, create } = await team();
      const r = await create({ trigger: { kind: "webhook" }, prompt: `v1 ${issueTool("One")}` });
      const drafted = ok(
        await call(ana, "PUT", `${routine(r.id)}/draft`, { prompt: `v2 ${issueTool("Two")}` }),
      );
      expect(drafted).toMatchObject({ prompt: `v1 ${issueTool("One")}`, version: 1 });
      expect(drafted.draft?.prompt).toBe(`v2 ${issueTool("Two")}`);
      ok(await call(ana, "POST", `${routine(r.id)}/test`, {}));
      await settle();
      const [test] = await runsOf(r.id);
      expect(test?.wouldDo?.[0]).toMatchObject({
        tool: "create_issue",
        title: expect.stringContaining("Two"),
      });
      // "Run now" uses the published one.
      ok(await call(ana, "POST", `${routine(r.id)}/run`, {}));
      await settle();
      expect((await issuesOf(workspaceId)).map((i) => i.title)).toEqual(["One"]);
      const published = ok(
        await call(ana, "POST", `${routine(r.id)}/publish?revision=${drafted.draft?.revision}`),
      );
      expect(published).toMatchObject({ prompt: `v2 ${issueTool("Two")}`, version: 2, draft: null });
      const again = await call(ana, "POST", `${routine(r.id)}/publish`);
      expect([again.status, again.body.error?.code]).toEqual([400, "routine.no_draft"]);
      // Discarding the draft doesn't touch the published one.
      const v3 = ok(await call(ana, "PUT", `${routine(r.id)}/draft`, { prompt: "v3" })).draft;
      const discarded = ok(await call(ana, "DELETE", `${routine(r.id)}/draft?revision=${v3.revision}`));
      expect(discarded).toMatchObject({ version: 2, draft: null });
    },
    SERVER_TEST_MS,
  );

  test(
    "a test run that fails doesn't pause the routine, doesn't retry and doesn't alert",
    async () => {
      const { workspaceId, ana, lia, routine, create, listed } = await team();
      const r = await create({
        trigger: { kind: "webhook" },
        prompt: "[[fail]]",
        active: true,
        policy: { pauseAfterFailures: 1, retries: 2 },
      });
      ok(await call(ana, "POST", `${routine(r.id)}/test`, {}));
      await settle();
      expect((await runsOf(r.id)).map((x) => [x.trigger, x.status])).toEqual([["test", "failed"]]);
      expect((await listed(ana, r.id)) as unknown).toMatchObject({ active: true });
      const dm = await agentMessages(await dmOf(workspaceId, ana.user.id, lia.id));
      expect(dm.filter((m) => m.meta.routineAlert)).toHaveLength(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: whoever only reads the target channel sees neither the draft nor the test run",
    async () => {
      const { workspaceId, ana, general, routine, create, listed } = await team();
      const bob = await memberOf(server, workspaceId, "Bob", email("bob"));
      const r = await create({ trigger: { kind: "webhook" }, prompt: "Public summary" });
      ok(await call(ana, "PUT", `${routine(r.id)}/draft`, { target: { kind: "dm" }, prompt: "ANA-SECRET" }));
      ok(await call(ana, "POST", `${routine(r.id)}/test`, { sample: "SAMPLE-SECRET" }));
      await settle();
      ok(await call(ana, "POST", `${routine(r.id)}/run`, {}));
      await settle();
      // Bob reads #general, so he sees the published routine and the real run.
      const seen = await listed(bob, r.id);
      expect(seen).toMatchObject({
        prompt: "Public summary",
        target: { kind: "channel", channelId: general },
      });
      expect((seen as { draft: unknown }).draft).toBeNull();
      const runs = ok(await call(bob, "GET", `${routine(r.id)}/runs`)).runs as { trigger: string }[];
      expect(runs.map((x) => x.trigger)).toEqual(["manual"]);
      expect(JSON.stringify(runs)).not.toContain("SECRET");
      // Bob can't change it, so he can't test it or read its draft through an edit either.
      expect((await call(bob, "POST", `${routine(r.id)}/test`, {})).status).toBe(403);
      expect((await call(bob, "PUT", `${routine(r.id)}/draft`, { prompt: "x" })).status).toBe(403);
      // Ana, who edits it, sees both.
      expect((await listed(ana, r.id))?.draft?.prompt).toBe("ANA-SECRET");
      const hers = ok(await call(ana, "GET", `${routine(r.id)}/runs`)).runs as { trigger: string }[];
      expect(hers.map((x) => x.trigger).sort()).toEqual(["manual", "test"]);
    },
    SERVER_TEST_MS,
  );

  test(
    "the same test key runs once",
    async () => {
      const { ana, routine, create } = await team();
      const r = await create({ trigger: { kind: "webhook" } });
      await Promise.all([
        call(ana, "POST", `${routine(r.id)}/test`, { key: "k1" }),
        call(ana, "POST", `${routine(r.id)}/test`, { key: "k1" }),
      ]);
      await settle();
      expect(await runsOf(r.id)).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );
});

describe("the event filter and the edit", () => {
  test(
    "label, author and expression: an event that doesn't pass records no execution",
    async () => {
      const { workspaceId, ana, create, newIssue } = await team();
      const bob = await memberOf(server, workspaceId, "Bob", email("bob"));
      const r = await create({
        trigger: {
          kind: "event",
          event: "issue.created",
          filter: { labels: ["Bug"], authors: [`person:${ana.user.id}`], match: "urgent[e]?|broke" },
        },
        active: true,
      });
      ok(await newIssue(ana, { title: "Improvement", labels: ["bug"] }), 201); // without the expression
      ok(await newIssue(ana, { title: "Login broke", labels: ["idea"] }), 201); // without the label
      ok(await newIssue(bob, { title: "Screen broke", labels: ["bug"] }), 201); // another author
      await settle();
      expect(await runsOf(r.id)).toHaveLength(0);
      ok(await newIssue(ana, { title: "Payment broke", labels: ["bug"] }), 201);
      await settle();
      const runs = await runsOf(r.id);
      expect(runs.map((x) => x.trigger)).toEqual(["event"]);
      expect(runs[0]?.payload?.text).toContain("Payment broke");
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: an event from a private channel doesn't fire an outsider's routine, even when its filter matches",
    async () => {
      const { workspaceId, ana, lia, base, newIssue } = await team();
      const bob = await memberOf(server, workspaceId, "Bob", email("bob"));
      const secret = await seedChannel(server, workspaceId, {
        name: "secret",
        visibility: "private",
        members: [ana],
      });
      // Bob's routine answers in his DM with the agent, and its filter matches the issue exactly.
      const bobs = ok(
        await call(bob, "POST", base, {
          agentId: lia.id,
          prompt: "Tell me",
          target: { kind: "dm" },
          trigger: { kind: "event", event: "issue.created", filter: { match: "merger" } },
          active: true,
        }),
        201,
      );
      ok(await newIssue(ana, { title: "The merger plan", channelId: secret }), 201);
      await settle();
      expect(await runsOf(bobs.id)).toHaveLength(0);
      // The same issue in a public channel reaches him.
      ok(await newIssue(ana, { title: "The merger party" }), 201);
      await settle();
      expect(await runsOf(bobs.id)).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: an admin outside a private channel doesn't see, edit or test its routine",
    async () => {
      const { workspaceId, ana, lia, routine, create, listed } = await team();
      const carla = await memberOf(server, workspaceId, "Carla", email("carla"), "admin");
      const secret = await seedChannel(server, workspaceId, {
        name: "secret",
        visibility: "private",
        members: [ana],
      });
      await addToChannel(server, secret, { type: "agent", id: lia.id });
      const r = await create({
        trigger: { kind: "webhook" },
        target: { kind: "channel", channelId: secret },
      });
      ok(await call(ana, "PUT", `${routine(r.id)}/draft`, { prompt: "draft" }));
      expect(await listed(carla, r.id)).toBeUndefined();
      for (const [method, path] of [
        ["GET", `${routine(r.id)}/versions`],
        ["GET", `${routine(r.id)}/versions/1`],
        ["GET", `${routine(r.id)}/runs`],
        ["POST", `${routine(r.id)}/test`],
        ["POST", `${routine(r.id)}/publish`],
        ["PUT", `${routine(r.id)}/draft`],
      ] as const)
        expect([path, (await call(carla, method, path, method === "GET" ? undefined : {})).status]).toEqual([
          path,
          404,
        ]);
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: an invalid expression and a group reference are refused on save",
    async () => {
      const { lia, base, ana, create } = await team();
      const bad = async (match: string) => {
        const res = await call(ana, "POST", base, {
          agentId: lia.id,
          prompt: "x",
          target: { kind: "dm" },
          trigger: { kind: "event", event: "issue.created", filter: { match } },
        });
        return res.body.error?.code;
      };
      expect(await bad("(abc")).toBe("routine.pattern_invalid");
      expect(await bad("(a)\\1")).toBe("routine.pattern_backref");
      // A nested lookaround cost n⁴ in Postgres.
      for (const p of ["(?=a*(?=a*(?=a*(?=a*b))))", "x(?!y)", "(?<=a)b", "(?<!a)b"])
        expect(await bad(p)).toBe("routine.pattern_lookaround");
      // An unknown field in the filter doesn't vanish quietly.
      const unknown = await call(ana, "POST", base, {
        agentId: lia.id,
        prompt: "x",
        target: { kind: "dm" },
        trigger: { kind: "event", event: "issue.created", filter: { title: "x" } },
      });
      expect(unknown.status).toBe(400);
      expect(create).toBeDefined();
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: an exponential backtracking expression doesn't hang the server",
    async () => {
      const { create, ana, newIssue } = await team();
      const r = await create({
        trigger: { kind: "event", event: "issue.created", filter: { match: "^(a+)+$" } },
        active: true,
      });
      const started = cpuMs();
      ok(await newIssue(ana, { title: "x", description: `${"a".repeat(3900)}!` }), 201);
      await settle();
      expect(await runsOf(r.id)).toHaveLength(0);
      // In JavaScript, `^(a+)+$` against 3,900 "a" and a "!" doesn't end; in Postgres (PGlite, here in the process)
      // it is linear.
      expect(cpuMs() - started).toBeLessThan(5000);
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: a pathological expression is either refused on save or matches 4,000 letters in under 1 s",
    async () => {
      const { db } = server.deps;
      const text = `${"a".repeat(3999)}!`;
      const nasty = [
        "^(a+)+$",
        "(a*)*b",
        "(a|aa)+$",
        "(a|a)*b",
        "((a+)+)+b",
        "(.*a){20}b",
        "(a?){30}a{30}",
        "(\\w+\\s?)+$",
        "^(([a-z])+.)+[A-Z]([a-z])+$",
        "(.*){1,255}b",
        "((a{1,10}){1,10}){1,10}b",
        "(?=a*(?=a*(?=a*b)))",
        "(a)\\1*b",
      ];
      for (const match of nasty) {
        if (await patternProblem(db, match)) continue;
        const started = cpuMs();
        await eventMatches(db, { match }, { author: null, labels: [], text });
        expect({ match, slow: cpuMs() - started > 1000 }).toEqual({ match, slow: false });
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "an edit: PATCH changes the request, the target and the triggers and becomes a new version",
    async () => {
      const { ana, routine, create } = await team();
      const r = await create({ trigger: hourly, prompt: "before" });
      const edited = ok(
        await call(ana, "PATCH", routine(r.id), {
          prompt: "after",
          target: { kind: "dm" },
          triggers: [{ kind: "event", event: "issue.created", filter: { labels: ["bug"] } }],
        }),
      );
      expect(edited).toMatchObject({
        prompt: "after",
        target: { kind: "dm" },
        version: 2,
        triggers: [{ kind: "event", event: "issue.created", filter: { labels: ["bug"] } }],
      });
    },
    SERVER_TEST_MS,
  );
});

describe("publishing with the same triggers", () => {
  test(
    "the screen sends the triggers on every publication: the series doesn't restart and the `count` holds",
    async () => {
      const { ana, routine, create, listed } = await team();
      const trigger: RoutineTrigger = {
        kind: "schedule",
        rule: { freq: "hourly", timezone: "UTC", count: 3 },
      };
      const r = await create({ triggers: [trigger], target: { kind: "dm" }, active: true });
      skew += HOUR + MIN;
      await tick();
      const before = (await listed(ana, r.id)) as {
        triggers: RoutineTrigger[];
        policy: unknown;
        version: number;
        nextFireAt: string;
      };
      const saved = ok(
        await call(ana, "PATCH", routine(r.id), {
          prompt: "v2",
          target: { kind: "dm" },
          triggers: before.triggers,
          policy: before.policy,
          version: before.version,
        }),
      );
      expect(saved).toMatchObject({ prompt: "v2", version: 2, nextFireAt: before.nextFireAt });
      for (let i = 0; i < 5; i++) {
        skew += HOUR + MIN;
        await tick();
      }
      expect(await runsOf(r.id)).toHaveLength(3);
      // Sending the same ended schedule again to turn it on doesn't restart the count; a new one does.
      const same = await call(ana, "PATCH", routine(r.id), { triggers: [trigger], active: true });
      expect([same.status, same.body.error?.code]).toEqual([400, "rule.ended"]);
      const fresh = ok(
        await call(ana, "PATCH", routine(r.id), {
          triggers: [{ kind: "schedule", rule: { freq: "hourly", timezone: "UTC", count: 4 } }],
          active: true,
        }),
      );
      expect(fresh.active).toBe(true);
    },
    SERVER_TEST_MS,
  );

  test(
    "a 'once' that already ran: changing the request, publishing the draft and restoring stay possible",
    async () => {
      const { ana, routine, create } = await team();
      const once: RoutineTrigger = {
        kind: "once",
        at: new Date(Date.now() + skew + 2 * MIN).toISOString(),
        timezone: "UTC",
      };
      const r = await create({ trigger: once, target: { kind: "dm" }, prompt: "o1", active: true });
      skew += 5 * MIN;
      await tick();
      expect(await runsOf(r.id)).toHaveLength(1);
      const edited = ok(
        await call(ana, "PATCH", routine(r.id), { prompt: "o2", triggers: [once], version: 1 }),
      );
      expect(edited).toMatchObject({ prompt: "o2", version: 2 });
      const o3 = ok(await call(ana, "PUT", `${routine(r.id)}/draft`, { prompt: "o3" })).draft;
      expect(ok(await call(ana, "POST", `${routine(r.id)}/publish?revision=${o3.revision}`))).toMatchObject({
        prompt: "o3",
        version: 3,
      });
      expect(ok(await call(ana, "POST", `${routine(r.id)}/versions/1/restore?version=3`))).toMatchObject({
        prompt: "o1",
        version: 4,
      });
      // A new time that already passed is still refused.
      const past = { ...once, at: new Date(Date.now() + skew - MIN).toISOString() };
      const res = await call(ana, "PATCH", routine(r.id), { triggers: [past] });
      expect(res.body.error?.code).toBe("rule.past");
      expect(await runsOf(r.id)).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );
});

describe("many triggers per routine", () => {
  test(
    "a schedule, a webhook and an event on one routine: each fires and the history says which",
    async () => {
      const { ana, routine, create, newIssue } = await team();
      const r = await create({
        triggers: [hourly, { kind: "webhook" }, { kind: "event", event: "issue.created" }],
        active: true,
      });
      expect(r.triggers.map((t: RoutineTrigger) => t.kind)).toEqual(["schedule", "webhook", "event"]);
      expect(r.nextFireAt).not.toBeNull();
      expect(r.webhookUrl).toBeTruthy();
      const { secret, url } = ok(await call(ana, "POST", `${routine(r.id)}/webhook-secret`));
      expect((await signedPost(url, secret, "m1", '{"x":1}')).status).toBe(202);
      await settle();
      ok(await newIssue(ana, { title: "New" }), 201);
      await settle();
      skew += HOUR + MIN;
      await tick();
      expect((await runsOf(r.id)).map((x) => x.trigger).sort()).toEqual(["event", "schedule", "webhook"]);
    },
    SERVER_TEST_MS,
  );

  test(
    "two schedules, two inboxes or two webhooks on one routine: 400",
    async () => {
      const { ana, lia, base, general } = await team();
      const tried = (triggers: RoutineTrigger[]) =>
        call(ana, "POST", base, {
          agentId: lia.id,
          prompt: "x",
          target: { kind: "channel", channelId: general },
          triggers,
        });
      const once: RoutineTrigger = {
        kind: "once",
        at: new Date(Date.now() + skew + HOUR).toISOString(),
        timezone: "UTC",
      };
      expect((await tried([hourly, once])).status).toBe(400);
      expect((await tried([{ kind: "webhook" }, { kind: "webhook" }])).status).toBe(400);
      expect(
        (await tried(Array.from({ length: 9 }, () => ({ kind: "event", event: "issue.created" })))).status,
      ).toBe(400);
    },
    SERVER_TEST_MS,
  );

  test(
    "taking the webhook out of the list turns its address and secret off",
    async () => {
      const { ana, routine, create } = await team();
      const r = await create({ triggers: [{ kind: "webhook" }, hourly] });
      ok(await call(ana, "POST", `${routine(r.id)}/webhook-secret`));
      const edited = ok(await call(ana, "PATCH", routine(r.id), { triggers: [hourly] }));
      expect(edited).toMatchObject({ webhookUrl: null, webhookHasSecret: false });
    },
    SERVER_TEST_MS,
  );

  test(
    "the calendar shows the time of a timed trigger that comes after an event trigger",
    async () => {
      const { ana, w, create } = await team();
      const r = await create({
        triggers: [{ kind: "event", event: "issue.created" }, { kind: "webhook" }, hourly],
        active: true,
      });
      const from = new Date(Date.now() + skew);
      const to = new Date(from.getTime() + 3 * HOUR);
      const range = ok(
        await call(ana, "GET", `${w}/calendar?from=${from.toISOString()}&to=${to.toISOString()}`),
      ) as { routines: { routineId: string }[] };
      expect(range.routines.filter((x) => x.routineId === r.id).length).toBeGreaterThanOrEqual(2);
    },
    SERVER_TEST_MS,
  );
});

describe("versions and replay", () => {
  test(
    "each publication is a version; restoring publishes a new one with the old content; a run keeps its version",
    async () => {
      const { ana, routine, create } = await team();
      const r = await create({ trigger: { kind: "webhook" }, prompt: "first" });
      ok(await call(ana, "PATCH", routine(r.id), { prompt: "second" }));
      // Turning it on and off isn't a new version.
      ok(await call(ana, "PATCH", routine(r.id), { active: true }));
      ok(await call(ana, "PATCH", routine(r.id), { active: false }));
      let versions = ok(await call(ana, "GET", `${routine(r.id)}/versions`)).versions as {
        n: number;
        content: { prompt: string };
        author: unknown;
        restoredFrom: number | null;
      }[];
      expect(versions.map((v) => [v.n, v.content.prompt])).toEqual([
        [2, "second"],
        [1, "first"],
      ]);
      expect(versions[0]?.author).toEqual({ type: "person", id: ana.user.id });
      // One version at any age, as the list shows it.
      expect(ok(await call(ana, "GET", `${routine(r.id)}/versions/1`))).toMatchObject({
        n: 1,
        content: { prompt: "first" },
      });
      expect((await call(ana, "GET", `${routine(r.id)}/versions/9`)).status).toBe(404);
      expect(ok(await call(ana, "POST", `${routine(r.id)}/versions/1/restore?version=2`))).toMatchObject({
        prompt: "first",
        version: 3,
      });
      versions = ok(await call(ana, "GET", `${routine(r.id)}/versions`)).versions;
      expect(versions[0]).toMatchObject({ n: 3, restoredFrom: 1 });
      ok(await call(ana, "POST", `${routine(r.id)}/run`, {}));
      await settle();
      expect((await runsOf(r.id))[0]?.version).toBe(3);
      expect((await call(ana, "POST", `${routine(r.id)}/versions/9/restore?version=3`)).status).toBe(404);
    },
    SERVER_TEST_MS,
  );

  test(
    "two edits at once don't write the same version",
    async () => {
      const { ana, routine, create } = await team();
      const r = await create({ trigger: { kind: "webhook" }, prompt: "base" });
      const results = await Promise.all([
        call(ana, "PATCH", routine(r.id), { prompt: "A" }),
        call(ana, "PATCH", routine(r.id), { prompt: "B" }),
      ]);
      const done = results.filter((x) => x.status === 200).length;
      const versions = ok(await call(ana, "GET", `${routine(r.id)}/versions`)).versions as { n: number }[];
      expect(new Set(versions.map((v) => v.n)).size).toBe(versions.length);
      expect(versions[0]?.n).toBe(1 + done);
    },
    SERVER_TEST_MS,
  );

  test(
    "the screen that edited version 1 doesn't publish over someone else's version 2",
    async () => {
      const { ana, routine, create, listed } = await team();
      const r = await create({ trigger: { kind: "webhook" }, prompt: "base" });
      ok(await call(ana, "PATCH", routine(r.id), { prompt: "another tab", version: 1 }));
      const stale = await call(ana, "PATCH", routine(r.id), { prompt: "old tab", version: 1 });
      expect([stale.status, stale.body.error?.code]).toEqual([409, "routine.changed"]);
      expect(await listed(ana, r.id)).toMatchObject({ prompt: "another tab", version: 2 });
    },
    SERVER_TEST_MS,
  );

  test(
    "a replay runs again with the same payload, marked; the same key doesn't repeat; a test run can't be replayed",
    async () => {
      const { ana, routine, create } = await team();
      const r = await create({ trigger: { kind: "webhook" }, active: true });
      const { secret, url } = ok(await call(ana, "POST", `${routine(r.id)}/webhook-secret`));
      await signedPost(url, secret, "w7", '{"order":7}');
      await settle();
      const [first] = await runsOf(r.id);
      if (!first) throw new Error("no run");
      ok(await call(ana, "POST", `${routine(r.id)}/runs/${first.id}/replay`, { key: "k" }));
      ok(await call(ana, "POST", `${routine(r.id)}/runs/${first.id}/replay`, { key: "k" }));
      await settle();
      const replays = (await runsOf(r.id)).filter((x) => x.trigger === "replay");
      expect(replays).toHaveLength(1);
      expect(replays[0]).toMatchObject({ replayOf: first.id, payload: first.payload, status: "ok" });
      const runs = ok(await call(ana, "GET", `${routine(r.id)}/runs`)).runs as {
        trigger: string;
        replayOf: string;
      }[];
      expect(runs.find((x) => x.trigger === "replay")?.replayOf).toBe(first.id);
      const tested = ok(await call(ana, "POST", `${routine(r.id)}/test`, {}));
      await settle();
      const refused = await call(ana, "POST", `${routine(r.id)}/runs/${tested.runId}/replay`, {});
      expect([refused.status, refused.body.error?.code]).toEqual([400, "routine.replay_test"]);
    },
    SERVER_TEST_MS,
  );
});

describe("the failure alert", () => {
  test(
    "in the owner's DM on the first failure and when it pauses; the second failure in a row doesn't repeat it",
    async () => {
      const { workspaceId, ana, lia, routine, create } = await team();
      const r = await create({
        trigger: { kind: "webhook" },
        prompt: "[[fail]]",
        active: true,
        policy: { retries: 0, pauseAfterFailures: 3 },
      });
      const dm = await dmOf(workspaceId, ana.user.id, lia.id);
      for (let i = 0; i < 3; i++) {
        ok(await call(ana, "POST", `${routine(r.id)}/run`, {}));
        await settle();
      }
      const alerts = (await agentMessages(dm))
        .filter((m) => m.meta.routineAlert)
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      expect(alerts.map((m) => [m.meta.bodyTemplate, m.meta.routineAlert?.streak])).toEqual([
        ["routine.failed", 1],
        ["routine.paused", 3],
      ]);
      // The agent's message in the DM doesn't wake the agent itself.
      const runs = ok(await call(ana, "GET", `${routine(r.id)}/runs`)).runs as { status: string }[];
      expect(runs.filter((x) => x.status === "failed")).toHaveLength(3);
    },
    SERVER_TEST_MS,
  );

  test(
    "in the routine's channel, or off",
    async () => {
      const { ana, general, routine, create } = await team();
      const inChannel = await create({
        trigger: { kind: "webhook" },
        prompt: "[[fail]]",
        policy: { retries: 0, alert: "channel" },
      });
      ok(await call(ana, "POST", `${routine(inChannel.id)}/run`, {}));
      await settle();
      expect((await agentMessages(general)).filter((m) => m.meta.routineAlert)).toHaveLength(1);
      const off = await create({
        trigger: { kind: "webhook" },
        prompt: "[[fail]]",
        policy: { retries: 0, alert: "off" },
      });
      ok(await call(ana, "POST", `${routine(off.id)}/run`, {}));
      await settle();
      expect((await agentMessages(general)).filter((m) => m.meta.routineAlert)).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );
});

describe("approval during the run (review mode)", () => {
  test(
    "the routine's write waits for approval in the control center; approved, it runs",
    async () => {
      const { workspaceId, w, ana, routine, create } = await team();
      const r = await create({
        trigger: { kind: "webhook" },
        prompt: `Open ${issueTool("Reviewed")}`,
        policy: { review: true, maxMinutes: 10 },
      });
      ok(await call(ana, "POST", `${routine(r.id)}/run`, {}));
      const pending = await pendingApprovals(ana, w);
      expect(pending.map((a) => a.tool)).toEqual(["create_issue"]);
      // A request of review mode doesn't offer "always allow".
      expect(pending[0]?.rememberLabel ?? null).toBeNull();
      expect(await issuesOf(workspaceId)).toHaveLength(0);
      const [approval] = pending;
      if (!approval?.payloadHash) throw new Error("no hash");
      ok(
        await call(ana, "POST", `${w}/approvals/${approval.id}/approve`, {
          payloadHash: approval.payloadHash,
        }),
      );
      await settle();
      expect((await issuesOf(workspaceId)).map((i) => i.title)).toEqual(["Reviewed"]);
      expect((await runsOf(r.id))[0]?.status).toBe("ok");
    },
    SERVER_TEST_MS,
  );

  test(
    "a file and a debate don't take the mode: the routine saves the result without a tool",
    async () => {
      const { ana, lia, base, routine, create } = await team();
      const refused = async (input: Partial<RoutineInput>) =>
        (
          await call(ana, "POST", base, {
            agentId: lia.id,
            prompt: "x",
            trigger: { kind: "webhook" },
            ...input,
          })
        ).body.error?.code;
      expect(await refused({ target: { kind: "file" }, policy: { review: true } })).toBe(
        "routine.review_target",
      );
      expect(
        await refused({
          target: { kind: "debate", agentIds: [lia.id], roundLimit: 1 },
          policy: { review: true },
        }),
      ).toBe("routine.review_target");
      // Turning the mode on later, through the rules only, is refused too.
      const doc = await create({ trigger: { kind: "webhook" }, target: { kind: "file" } });
      expect((await call(ana, "PATCH", routine(doc.id), { policy: { review: true } })).body.error?.code).toBe(
        "routine.review_target",
      );
      expect(
        (await call(ana, "PUT", `${routine(doc.id)}/draft`, { policy: { review: true } })).body.error?.code,
      ).toBe("routine.review_target");
    },
    SERVER_TEST_MS,
  );

  test(
    "rejected, nothing is written; without the mode, the same write goes through on its own",
    async () => {
      const { workspaceId, w, ana, routine, create } = await team();
      const r = await create({
        trigger: { kind: "webhook" },
        prompt: issueTool("Rejected"),
        policy: { review: true },
      });
      ok(await call(ana, "POST", `${routine(r.id)}/run`, {}));
      const [approval] = await pendingApprovals(ana, w);
      if (!approval) throw new Error("no approval");
      ok(await call(ana, "POST", `${w}/approvals/${approval.id}/reject`, { reason: "not now" }));
      await settle();
      expect(await issuesOf(workspaceId)).toHaveLength(0);
      const free = await create({ trigger: { kind: "webhook" }, prompt: issueTool("Free") });
      ok(await call(ana, "POST", `${routine(free.id)}/run`, {}));
      await settle();
      expect((await issuesOf(workspaceId)).map((i) => i.title)).toEqual(["Free"]);
      const decisions = await server.deps.db
        .select()
        .from(schema.gateDecisions)
        .where(
          and(
            eq(schema.gateDecisions.workspaceId, workspaceId),
            eq(schema.gateDecisions.tool, "create_issue"),
          ),
        );
      expect(decisions.map((d) => d.decision).sort()).toEqual(["allow", "ask"]);
    },
    SERVER_TEST_MS,
  );
});

describe("review round 1", () => {
  test(
    "publishing a draft saved over an older version answers 409 and keeps what was published since",
    async () => {
      const { ana, routine, create, listed } = await team();
      const r = await create({ trigger: { kind: "webhook" }, name: "Old name", prompt: "Old prompt" });
      ok(await call(ana, "PUT", `${routine(r.id)}/draft`, { prompt: "Draft prompt" }));
      ok(await call(ana, "PATCH", routine(r.id), { name: "New name", version: 1 }));
      const res = await call(ana, "POST", `${routine(r.id)}/publish`);
      expect([res.status, res.body.error?.code]).toEqual([409, "routine.changed"]);
      // The web publishes a reopened draft with its base version: refused the same way.
      const patch = await call(ana, "PATCH", routine(r.id), { prompt: "Draft prompt", version: 1 });
      expect(patch.status).toBe(409);
      expect(await listed(ana, r.id)).toMatchObject({
        name: "New name",
        version: 2,
        draft: { baseVersion: 1 },
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "two partial draft saves at once both stay",
    async () => {
      const { ana, routine, create, listed } = await team();
      const r = await create({ trigger: { kind: "webhook" }, name: "Name", prompt: "Prompt" });
      // The first save is held right after it reads the routine; the second one saves meanwhile.
      const { db } = server.deps;
      const select = db.select.bind(db);
      let release = () => {};
      let held: () => void = () => {};
      const reached = new Promise<void>((done) => {
        held = done;
      });
      let once = false;
      db.select = ((...args: Parameters<typeof select>) =>
        wrapQuery(select(...args), async (q: { toSQL?: () => { sql: string } }) => {
          if (once || !q.toSQL?.().sql.includes('from "routines"')) return;
          once = true;
          held();
          await new Promise<void>((done) => {
            release = done;
          });
        })) as typeof db.select;
      try {
        const first = call(ana, "PUT", `${routine(r.id)}/draft`, { name: "Edited name" });
        await reached;
        db.select = select;
        ok(await call(ana, "PUT", `${routine(r.id)}/draft`, { prompt: "Edited prompt" }));
        release();
        ok(await first);
      } finally {
        db.select = select;
      }
      expect((await listed(ana, r.id))?.draft).toMatchObject({
        name: "Edited name",
        prompt: "Edited prompt",
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "a test runs the draft as it was asked for, even if the draft changes after it was asked",
    async () => {
      const { ana, routine, create } = await team();
      const r = await create({ trigger: { kind: "webhook" }, prompt: "Published" });
      ok(
        await call(ana, "PUT", `${routine(r.id)}/draft`, { prompt: `Draft ${issueTool("Selected draft")}` }),
      );
      ok(await call(ana, "POST", `${routine(r.id)}/test`, {}));
      ok(await call(ana, "PUT", `${routine(r.id)}/draft`, { prompt: `Draft ${issueTool("Replacement")}` }));
      await waitFor(async () =>
        (await runsOf(r.id)).some((x) => x.trigger === "test" && ["ok", "failed"].includes(x.status)),
      );
      await settle();
      const test = (await runsOf(r.id)).find((x) => x.trigger === "test");
      expect(test?.wouldDo?.[0]).toMatchObject({ title: expect.stringContaining("Selected draft") });
    },
    SERVER_TEST_MS,
  );

  test(
    "E11/E12: a spent one-off time keeps the routine on while another trigger remains, and it turns on again",
    async () => {
      const { ana, routine, create, listed, newIssue } = await team();
      const at = new Date(Date.now() + skew + 30 * MIN).toISOString();
      const once: RoutineTrigger = { kind: "once", at, timezone: "UTC" };
      const r = await create({ triggers: [once, { kind: "event", event: "issue.created" }], active: true });
      skew += HOUR;
      await tick();
      expect(await listed(ana, r.id)).toMatchObject({ active: true, nextFireAt: null });
      ok(await newIssue(ana, { title: "After the time" }), 201);
      await settle();
      expect((await runsOf(r.id)).map((x) => x.trigger).sort()).toEqual(["event", "once"]);
      // E12: paused after its time, it turns on with no next time; with only the time, it's refused.
      ok(await call(ana, "PATCH", routine(r.id), { active: false }));
      expect(ok(await call(ana, "PATCH", routine(r.id), { active: true }))).toMatchObject({
        active: true,
        nextFireAt: null,
      });
      const lone = await create({
        triggers: [{ ...once, at: new Date(Date.now() + skew + MIN).toISOString() }],
      });
      skew += HOUR;
      const refused = await call(ana, "PATCH", routine(lone.id), { active: true });
      expect([refused.status, refused.body.error?.code]).toEqual([400, "rule.past"]);
    },
    SERVER_TEST_MS,
  );

  test(
    "the every-third alert keeps coming past 100 failures in a row",
    async () => {
      const { workspaceId, ana, lia, routine, create } = await team();
      const r = await create({
        trigger: { kind: "webhook" },
        prompt: "[[fail]]",
        target: { kind: "dm" },
        policy: { retries: 0, pauseAfterFailures: 0, alert: "dm" },
      });
      const start = Date.now() + skew - 200 * MIN;
      await server.deps.db.insert(schema.routineExecutions).values(
        Array.from({ length: 104 }, (_, i) => ({
          routineId: r.id,
          at: new Date(start + i * MIN),
          finishedAt: new Date(start + i * MIN),
          status: "failed" as const,
          trigger: "manual" as const,
          id: `rex_old_${r.id}_${i}`,
        })),
      );
      ok(await call(ana, "POST", `${routine(r.id)}/run`, {}));
      await settle();
      const dm = await agentMessages(await dmOf(workspaceId, ana.user.id, lia.id));
      expect(dm.map((m) => m.meta.routineAlert?.streak).filter(Boolean)).toEqual([105]);
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: a test of a draft that writes a document leaves no run another member reads",
    async () => {
      const { workspaceId, w, ana, lia, routine, create } = await team();
      const bob = await memberOf(server, workspaceId, "Bob", email("bob"));
      const r = await create({ trigger: { kind: "webhook" }, target: { kind: "dm" } });
      ok(
        await call(ana, "PUT", `${routine(r.id)}/draft`, {
          name: "DRAFT-NAME-SECRET",
          target: { kind: "file" },
        }),
      );
      ok(await call(ana, "POST", `${routine(r.id)}/test`, {}));
      await settle();
      const runs = ok(await call(bob, "GET", `${w}/runs?agentId=${lia.id}`));
      expect(JSON.stringify(runs)).not.toContain("DRAFT-NAME-SECRET");
    },
    SERVER_TEST_MS,
  );

  test(
    "A6: an admin's test goes to the admin's own conversation with the agent, and the admin sees it",
    async () => {
      const { workspaceId, ana, lia, general, routine } = await team();
      const carla = await memberOf(server, workspaceId, "Carla", email("carla"), "admin");
      const bob = await memberOf(server, workspaceId, "Bob", email("bob"));
      const r = ok(
        await call(bob, "POST", `${ws(workspaceId)}/routines`, {
          agentId: lia.id,
          prompt: "Summary",
          trigger: { kind: "webhook" },
          target: { kind: "channel", channelId: general },
        }),
        201,
      );
      ok(await call(carla, "POST", `${routine(r.id)}/test`, { sample: "CARLA-SAMPLE" }));
      await settle();
      const [run] = await runsOf(r.id);
      expect(run?.channelId).toBe(await dmOf(workspaceId, carla.user.id, lia.id));
      const runs = ok(await call(carla, "GET", `${routine(r.id)}/runs`)).runs as { trigger: string }[];
      expect(runs.map((x) => x.trigger)).toEqual(["test"]);
      const bobDm = await dmOf(workspaceId, bob.user.id, lia.id);
      const inBobDm = await server.deps.db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.channelId, bobDm));
      expect(inBobDm).toHaveLength(0);
      expect(ana.user.id).not.toBe(carla.user.id);
    },
    SERVER_TEST_MS,
  );

  test(
    "A5: an older version's and a draft's content only for editors who read where it answers",
    async () => {
      const { workspaceId, ana, general, routine, create, listed } = await team();
      const carla = await memberOf(server, workspaceId, "Carla", email("carla"), "admin");
      const bob = await memberOf(server, workspaceId, "Bob", email("bob"));
      const r = await create({ trigger: { kind: "webhook" }, prompt: "PRIVATE-V1", target: { kind: "dm" } });
      ok(
        await call(ana, "PATCH", routine(r.id), {
          prompt: "Public v2",
          target: { kind: "channel", channelId: general },
        }),
      );
      ok(
        await call(ana, "PUT", `${routine(r.id)}/draft`, { prompt: "PRIVATE-DRAFT", target: { kind: "dm" } }),
      );
      const versions = async (who: Person) =>
        (
          ok(await call(who, "GET", `${routine(r.id)}/versions`)).versions as {
            n: number;
            content: unknown;
          }[]
        ).map((v) => [v.n, v.content === null]);
      // Bob only reads #general: numbers, authors and dates. Carla edits but doesn't read Ana's DM.
      expect(await versions(bob)).toEqual([
        [2, true],
        [1, true],
      ]);
      expect(await versions(carla)).toEqual([
        [2, false],
        [1, true],
      ]);
      expect(await versions(ana)).toEqual([
        [2, false],
        [1, false],
      ]);
      // Read alone, version 1 hides its content from the same people.
      const first = async (who: Person) =>
        ok(await call(who, "GET", `${routine(r.id)}/versions/1`)).content === null;
      expect([await first(bob), await first(carla), await first(ana)]).toEqual([true, true, false]);
      expect((await listed(carla, r.id))?.draft).toBeNull();
      expect((await listed(ana, r.id))?.draft?.prompt).toBe("PRIVATE-DRAFT");
    },
    SERVER_TEST_MS,
  );
});

describe("review round 2", () => {
  test(
    "a test of what's published runs the version it was asked on, not one published after it was asked",
    async () => {
      const { ana, routine, create } = await team();
      const r = await create({ trigger: { kind: "webhook" }, prompt: "Published" });
      ok(await call(ana, "PATCH", routine(r.id), { prompt: issueTool("Asked version"), version: 1 }));
      ok(await call(ana, "POST", `${routine(r.id)}/test`, { draft: false }));
      ok(await call(ana, "PATCH", routine(r.id), { prompt: issueTool("Later version"), version: 2 }));
      await waitFor(async () =>
        (await runsOf(r.id)).some((x) => x.trigger === "test" && ["ok", "failed"].includes(x.status)),
      );
      await settle();
      const test = (await runsOf(r.id)).find((x) => x.trigger === "test");
      expect(test?.version).toBe(2);
      expect(test?.wouldDo?.[0]).toMatchObject({ title: expect.stringContaining("Asked version") });
    },
    SERVER_TEST_MS,
  );

  test(
    "a draft saved from a screen opened on an older version is refused; publishing clears only the draft it opened",
    async () => {
      const { ana, routine, create, listed } = await team();
      const r = await create({ trigger: { kind: "webhook" }, name: "Opened name" });
      ok(await call(ana, "PATCH", routine(r.id), { name: "Newer name", version: 1 }));
      const stale = await call(ana, "PUT", `${routine(r.id)}/draft`, {
        name: "Opened name",
        version: 1,
        draftRevision: null,
      });
      expect([stale.status, stale.body.error?.code]).toEqual([409, "routine.changed"]);
      const first = ok(await call(ana, "PUT", `${routine(r.id)}/draft`, { prompt: "First", version: 2 }));
      ok(await call(ana, "PUT", `${routine(r.id)}/draft`, { prompt: "Saved meanwhile" }));
      // The editor opened the first draft: publishing it doesn't drop the one saved since.
      const publish = await call(ana, "PATCH", routine(r.id), {
        prompt: "First",
        version: 2,
        draftRevision: first.draft.revision,
      });
      expect([publish.status, publish.body.error?.code]).toEqual([409, "routine.changed"]);
      const current = (await listed(ana, r.id))?.draft;
      expect(current?.prompt).toBe("Saved meanwhile");
      ok(
        await call(ana, "PATCH", routine(r.id), {
          prompt: "Saved meanwhile",
          version: 2,
          draftRevision: current?.revision,
        }),
      );
      expect(await listed(ana, r.id)).toMatchObject({ version: 3, prompt: "Saved meanwhile", draft: null });
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: an editor who can't read the draft can't test, save over, publish or discard it, nor restore what they can't read",
    async () => {
      const { workspaceId, ana, lia, general, routine, create, listed } = await team();
      const carla = await memberOf(server, workspaceId, "Carla", email("carla"), "admin");
      const r = await create({ trigger: { kind: "webhook" }, prompt: "PRIVATE-V1", target: { kind: "dm" } });
      ok(
        await call(ana, "PATCH", routine(r.id), {
          prompt: "Public v2",
          target: { kind: "channel", channelId: general },
        }),
      );
      ok(
        await call(ana, "PUT", `${routine(r.id)}/draft`, { prompt: "HIDDEN-DRAFT", target: { kind: "dm" } }),
      );
      const refused = async (method: string, path: string, body?: unknown) => {
        const res = await call(carla, method, `${routine(r.id)}${path}`, body);
        return [res.status, res.body.error?.code];
      };
      expect(await refused("POST", "/test", { draft: true })).toEqual([409, "routine.draft_hidden"]);
      expect(await refused("PUT", "/draft", { target: { kind: "channel", channelId: general } })).toEqual([
        409,
        "routine.draft_hidden",
      ]);
      expect(await refused("POST", "/publish")).toEqual([409, "routine.draft_hidden"]);
      expect(await refused("DELETE", "/draft")).toEqual([409, "routine.draft_hidden"]);
      expect(await refused("POST", "/versions/1/restore?version=2")).toEqual([404, "not_found"]);
      // A test with no choice runs what's published, in Carla's DM.
      ok(await call(carla, "POST", `${routine(r.id)}/test`, {}));
      await settle();
      const dm = await dmOf(workspaceId, carla.user.id, lia.id);
      const posted = await server.deps.db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.channelId, dm));
      expect(JSON.stringify(posted)).not.toContain("HIDDEN-DRAFT");
      expect(posted.some((m) => m.body.includes("Public v2"))).toBe(true);
      expect(await listed(ana, r.id)).toMatchObject({ version: 2, draft: { prompt: "HIDDEN-DRAFT" } });
    },
    SERVER_TEST_MS,
  );
});

describe("review round 3", () => {
  test(
    "attack: an editor who stopped reading the draft can't clear it by publishing from the screen they opened",
    async () => {
      const { workspaceId, ana, lia, routine, create, listed } = await team();
      const carla = await memberOf(server, workspaceId, "Carla", email("carla"), "admin");
      const secret = await seedChannel(server, workspaceId, {
        name: "secret",
        visibility: "private",
        members: [ana, carla],
      });
      await addToChannel(server, secret, { type: "agent", id: lia.id });
      const r = await create({ trigger: { kind: "webhook" } });
      ok(
        await call(ana, "PUT", `${routine(r.id)}/draft`, {
          prompt: "SECRET-DRAFT",
          target: { kind: "channel", channelId: secret },
        }),
      );
      const opened = (await listed(carla, r.id))?.draft?.revision;
      expect(opened).toBeString();
      await server.deps.db
        .delete(schema.channelMemberships)
        .where(
          and(
            eq(schema.channelMemberships.channelId, secret),
            eq(schema.channelMemberships.memberId, carla.user.id),
          ),
        );
      const publish = await call(carla, "PATCH", routine(r.id), {
        name: "Carla's",
        version: 1,
        draftRevision: opened,
      });
      expect([publish.status, publish.body.error?.code]).toEqual([409, "routine.draft_hidden"]);
      expect((await listed(ana, r.id))?.draft?.prompt).toBe("SECRET-DRAFT");
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: a Discard that reads the routine before a new hidden draft is saved doesn't remove it",
    async () => {
      const { workspaceId, ana, general, routine, create, listed } = await team();
      const carla = await memberOf(server, workspaceId, "Carla", email("carla"), "admin");
      const r = await create({ trigger: { kind: "webhook" } });
      const first = ok(
        await call(ana, "PUT", `${routine(r.id)}/draft`, {
          prompt: "Shared draft",
          target: { kind: "channel", channelId: general },
        }),
      );
      // Carla's Discard is held right after it reads the routine; Ana saves a draft only Ana reads meanwhile.
      const { db } = server.deps;
      const select = db.select.bind(db);
      let release = () => {};
      let held = () => {};
      const reached = new Promise<void>((done) => {
        held = done;
      });
      db.select = ((...args: Parameters<typeof select>) =>
        wrapQuery(select(...args), async (q: { toSQL?: () => { sql: string } }) => {
          if (!q.toSQL?.().sql.includes('from "routines"')) return;
          db.select = select;
          held();
          await new Promise<void>((done) => {
            release = done;
          });
        })) as typeof db.select;
      const discard = call(carla, "DELETE", `${routine(r.id)}/draft?revision=${first.draft.revision}`);
      await reached;
      const draft = { prompt: "ANA-PRIVATE", target: { kind: "dm" }, draftRevision: first.draft.revision };
      ok(await call(ana, "PUT", `${routine(r.id)}/draft`, draft));
      release();
      const res = await discard;
      expect([res.status, res.body.error?.code]).toEqual([409, "routine.draft_hidden"]);
      expect((await listed(ana, r.id))?.draft?.prompt).toBe("ANA-PRIVATE");
      // The draft's own author discarding what they opened before a newer save: the newer one stays.
      const second = (await listed(ana, r.id))?.draft?.revision;
      ok(await call(ana, "PUT", `${routine(r.id)}/draft`, { prompt: "Newest", draftRevision: second }));
      const stale = await call(ana, "DELETE", `${routine(r.id)}/draft?revision=${second}`);
      expect([stale.status, stale.body.error?.code]).toEqual([409, "routine.changed"]);
      expect((await listed(ana, r.id))?.draft?.prompt).toBe("Newest");
    },
    SERVER_TEST_MS,
  );

  test(
    "E13: a draft kept over a newer version carries only what it changed; the draft wins a field both changed",
    async () => {
      const { workspaceId, ana, routine, create, listed } = await team();
      const carla = await memberOf(server, workspaceId, "Carla", email("carla"), "admin");
      const r = await create({ trigger: { kind: "webhook" }, name: "Old name", prompt: "Old prompt" });
      const opened = ok(
        await call(ana, "PUT", `${routine(r.id)}/draft`, {
          prompt: "Ana's prompt",
          policy: { retries: 5 },
          version: 1,
          draftRevision: null,
        }),
      ).draft;
      const v2 = { name: "Carla's name", prompt: "Carla's prompt", policy: { alert: "off" }, version: 1 };
      ok(await call(carla, "PATCH", routine(r.id), v2));
      // The screen still holds the draft's every field: what it didn't change stays as Carla published it.
      const form = { name: "Old name", prompt: "Ana's prompt", policy: { alert: "dm", retries: 5 } };
      const stale = await call(ana, "PUT", `${routine(r.id)}/draft`, {
        ...form,
        version: 1,
        draftRevision: opened.revision,
      });
      expect([stale.status, stale.body.error?.code]).toEqual([409, "routine.changed"]);
      const keep = { ...form, version: 2, draftRevision: opened.revision };
      const kept = ok(await call(ana, "PUT", `${routine(r.id)}/draft`, keep)).draft;
      expect(kept).toMatchObject({ baseVersion: 2, name: "Carla's name", prompt: "Ana's prompt" });
      // Each policy setting on its own: the draft's retries, Carla's alerts off.
      expect([kept.policy.retries, kept.policy.alert]).toEqual([5, "off"]);
      ok(await call(ana, "POST", `${routine(r.id)}/publish?revision=${kept.revision}`));
      expect(await listed(ana, r.id)).toMatchObject({
        version: 3,
        name: "Carla's name",
        prompt: "Ana's prompt",
      });
      // Publishing straight from the kept screen (the web's PATCH) merges the same way.
      const again = ok(
        await call(ana, "PUT", `${routine(r.id)}/draft`, { prompt: "Ana again", version: 3 }),
      ).draft;
      ok(await call(carla, "PATCH", routine(r.id), { name: "Carla again", version: 3 }));
      const published = ok(
        await call(ana, "PATCH", routine(r.id), {
          name: "Carla's name",
          prompt: "Ana again",
          version: 4,
          draftRevision: again.revision,
        }),
      );
      expect(published).toMatchObject({ version: 5, name: "Carla again", prompt: "Ana again", draft: null });
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: an edit waiting for the lock while the routine moves out of sight answers 404; SDK writes need what they saw",
    async () => {
      const { workspaceId, ana, lia, routine, create, listed } = await team();
      const carla = await memberOf(server, workspaceId, "Carla", email("carla"), "admin");
      const secret = await seedChannel(server, workspaceId, {
        name: "moved",
        visibility: "private",
        members: [ana],
      });
      await addToChannel(server, secret, { type: "agent", id: lia.id });
      const r = await create({ trigger: { kind: "webhook" } });
      const { db } = server.deps;
      const select = db.select.bind(db);
      let release = () => {};
      let held = () => {};
      const reached = new Promise<void>((done) => {
        held = done;
      });
      db.select = ((...args: Parameters<typeof select>) =>
        wrapQuery(select(...args), async (q: { toSQL?: () => { sql: string } }) => {
          if (!q.toSQL?.().sql.includes('from "routines"')) return;
          db.select = select;
          held();
          await new Promise<void>((done) => {
            release = done;
          });
        })) as typeof db.select;
      const rename = call(carla, "PATCH", routine(r.id), { name: "Admin rename" });
      await reached;
      const move = { prompt: "PRIVATE-AFTER-MOVE", target: { kind: "channel", channelId: secret } };
      ok(await call(ana, "PATCH", routine(r.id), move));
      release();
      const res = await rename;
      expect([res.status, JSON.stringify(res.body).includes("PRIVATE-AFTER-MOVE")]).toEqual([404, false]);
      expect((await listed(ana, r.id))?.name).not.toBe("Admin rename");
      // Discard and publish without the revision they opened, and restore without the version, are refused.
      const d = ok(await call(ana, "PUT", `${routine(r.id)}/draft`, { prompt: "Saved" })).draft;
      for (const path of ["/draft", "/publish", "/versions/1/restore"]) {
        const method = path === "/draft" ? "DELETE" : "POST";
        const refused = await call(ana, method, `${routine(r.id)}${path}`);
        expect([path, refused.status, refused.body.error?.code]).toEqual([path, 409, "routine.changed"]);
      }
      expect((await listed(ana, r.id))?.draft?.revision).toBe(d.revision);
      // A restore confirmed over version 2 after version 3 was published is refused.
      ok(await call(ana, "PATCH", routine(r.id), { prompt: "v3", version: 2 }));
      const restore = await call(ana, "POST", `${routine(r.id)}/versions/1/restore?version=2`);
      expect([restore.status, restore.body.error?.code]).toEqual([409, "routine.changed"]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a test answers in the tester's DM with the agent it tests; one with no DM stays off others' cards",
    async () => {
      const { workspaceId, w, ana, lia, general, routine, create, listed } = await team();
      const mia = await seedAgent(server, workspaceId, ana, "mia", [general]);
      const bob = await memberOf(server, workspaceId, "Bob", email("bob"));
      const r = await create({ trigger: { kind: "webhook" } });
      await server.deps.db
        .update(schema.agents)
        .set({ archivedAt: new Date() })
        .where(eq(schema.agents.id, lia.id));
      // No DM with the archived agent: the test fails, and Bob's card shows nothing of it.
      ok(await call(ana, "POST", `${routine(r.id)}/test`, {}));
      await settle();
      expect((await runsOf(r.id)).map((x) => [x.status, x.channelId])).toEqual([["failed", null]]);
      expect((await listed(bob, r.id))?.lastRun).toBeNull();
      // A file draft on another agent: the run is in Ana's DM with that agent, not in the workspace's runs.
      ok(
        await call(ana, "PUT", `${routine(r.id)}/draft`, {
          name: "PRIVATE-DRAFT-NAME",
          agentId: mia.id,
          target: { kind: "file" },
        }),
      );
      ok(await call(ana, "POST", `${routine(r.id)}/test`, { draft: true, key: "file" }));
      await settle();
      const run = (await runsOf(r.id)).find((x) => x.dedupeKey === "test:file");
      expect(run?.channelId).toBe(await dmOf(workspaceId, ana.user.id, mia.id));
      const seen = ok(await call(bob, "GET", `${w}/runs?agentId=${mia.id}`));
      expect(JSON.stringify(seen)).not.toContain("PRIVATE-DRAFT-NAME");
    },
    SERVER_TEST_MS,
  );

  test(
    "a PATCH that publishes the draft it opened needs the version it opened",
    async () => {
      const { ana, routine, create, listed } = await team();
      const r = await create({ trigger: { kind: "webhook" } });
      const d = ok(await call(ana, "PUT", `${routine(r.id)}/draft`, { prompt: "Drafted" })).draft;
      const res = await call(ana, "PATCH", routine(r.id), { name: "Renamed", draftRevision: d.revision });
      expect([res.status, res.body.error?.code]).toEqual([409, "routine.changed"]);
      expect((await listed(ana, r.id))?.draft?.revision).toBe(d.revision);
    },
    SERVER_TEST_MS,
  );

  test(
    "a PATCH that publishes the draft it opened with a partial body starts from that draft",
    async () => {
      const { ana, routine, create, listed } = await team();
      const r = await create({ trigger: { kind: "webhook" }, prompt: "Published" });
      const d = ok(await call(ana, "PUT", `${routine(r.id)}/draft`, { prompt: "Drafted" })).draft;
      ok(await call(ana, "PATCH", routine(r.id), { name: "Renamed", version: 1, draftRevision: d.revision }));
      expect(await listed(ana, r.id)).toMatchObject({
        version: 2,
        name: "Renamed",
        prompt: "Drafted",
        draft: null,
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "a scheduled fire during a test run still runs: a test doesn't count as already running",
    async () => {
      const { routine, create, ana } = await team();
      const at = new Date(Date.now() + skew + 2 * MIN).toISOString();
      const r = await create({ trigger: { kind: "once", at, timezone: "UTC" }, active: true });
      ok(await call(ana, "PUT", `${routine(r.id)}/draft`, { prompt: "[[slow:1500]] Draft" }));
      ok(await call(ana, "POST", `${routine(r.id)}/test`, {}));
      await waitFor(async () =>
        (await runsOf(r.id)).some((x) => x.trigger === "test" && x.status === "running"),
      );
      skew += 5 * MIN;
      await tick();
      const runs = await runsOf(r.id);
      expect(runs.map((x) => [x.trigger, x.status]).sort()).toEqual([
        ["once", "ok"],
        ["test", "ok"],
      ]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a scheduled fire in the creator's DM during a test there runs: the test has a thread of its own",
    async () => {
      const { routine, create, ana } = await team();
      const at = new Date(Date.now() + skew + 2 * MIN).toISOString();
      const r = await create({
        // The webhook keeps the routine on once the one-off time has fired (E11).
        triggers: [{ kind: "once", at, timezone: "UTC" }, { kind: "webhook" }],
        target: { kind: "dm" },
        active: true,
        policy: { retries: 0, pauseAfterFailures: 1 },
      });
      ok(await call(ana, "PUT", `${routine(r.id)}/draft`, { prompt: "[[slow:1500]] Draft" }));
      ok(await call(ana, "POST", `${routine(r.id)}/test`, {}));
      await waitFor(async () =>
        (await runsOf(r.id)).some((x) => x.trigger === "test" && x.status === "running"),
      );
      skew += 5 * MIN;
      await tick();
      const runs = await runsOf(r.id);
      expect(runs.map((x) => [x.trigger, x.status]).sort()).toEqual([
        ["once", "ok"],
        ["test", "ok"],
      ]);
      const [row] = await server.deps.db.select().from(schema.routines).where(eq(schema.routines.id, r.id));
      expect([row?.active, row?.pausedReason]).toEqual([true, null]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a test's opener stays in its thread: neither the DM's feed nor a real run there reads the draft",
    async () => {
      const { workspaceId, w, routine, create, ana, lia } = await team();
      const at = new Date(Date.now() + skew + 2 * MIN).toISOString();
      const r = await create({
        triggers: [{ kind: "once", at, timezone: "UTC" }, { kind: "webhook" }],
        target: { kind: "dm" },
        prompt: "Published request",
        active: true,
      });
      ok(
        await call(ana, "PUT", `${routine(r.id)}/draft`, { prompt: "[[slow:1500]] Draft-only instruction" }),
      );
      ok(await call(ana, "POST", `${routine(r.id)}/test`, {}));
      await waitFor(async () =>
        (await runsOf(r.id)).some((x) => x.trigger === "test" && x.status === "running"),
      );
      skew += 5 * MIN;
      await tick();
      await settle();
      const real = seen.filter((req) => JSON.stringify(req.messages).includes("Published request"));
      expect(real.length > 0).toBe(true);
      expect(real.some((req) => JSON.stringify(req.messages).includes("Draft-only"))).toBe(false);
      const dm = await dmOf(workspaceId, ana.user.id, lia.id);
      const feed = ok(await call(ana, "GET", `${w}/channels/${dm}/messages`)).messages as { body: string }[];
      expect(feed.some((m) => m.body.includes("Draft-only"))).toBe(false);
      // What a reviewer of the real run reads as the person's words in the DM.
      const [request] = (
        await server.deps.db.select().from(schema.messages).where(eq(schema.messages.channelId, dm))
      ).filter((m) => m.body === "Published request");
      const asked = request?.createdAt ?? new Date(0);
      const said = await personSaid(server.deps.db, {
        channelId: dm,
        threadId: null,
        requesterId: ana.user.id,
        requestAt: asked,
        upTo: asked,
      });
      expect(said).toEqual(["Published request"]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a test that ends without a reply still opens its thread",
    async () => {
      const { w, routine, create, ana } = await team();
      const r = await create({ trigger: { kind: "webhook" }, target: { kind: "dm" } });
      ok(await call(ana, "PUT", `${routine(r.id)}/draft`, { prompt: "[[silent]] Draft" }));
      ok(await call(ana, "POST", `${routine(r.id)}/test`, {}));
      await settle();
      const [run] = await runsOf(r.id);
      expect([run?.status, run?.threadId === null]).toEqual(["silent", false]);
      expect((await call(ana, "GET", `${w}/threads/${run?.threadId}`)).status).toBe(200);
    },
    SERVER_TEST_MS,
  );

  test(
    "a partial PATCH that publishes a draft's new trigger schedules it and refuses a time that passed",
    async () => {
      const { ana, routine, create, listed } = await team();
      const soon = () => ({
        kind: "once" as const,
        at: new Date(Date.now() + skew + 2 * MIN).toISOString(),
        timezone: "UTC",
      });
      const publish = (id: string, revision: string) =>
        call(ana, "PATCH", routine(id), { name: "Renamed", version: 1, draftRevision: revision });
      const r = await create({ trigger: { kind: "webhook" }, active: true });
      const once = soon();
      const d = ok(await call(ana, "PUT", `${routine(r.id)}/draft`, { triggers: [once] })).draft;
      expect(ok(await publish(r.id, d.revision))).toMatchObject({
        version: 2,
        nextFireAt: once.at,
        draft: null,
      });
      skew += 5 * MIN;
      await tick();
      expect((await runsOf(r.id)).map((x) => x.trigger)).toEqual(["once"]);

      const late = await create({ trigger: { kind: "webhook" }, active: true });
      const e = ok(await call(ana, "PUT", `${routine(late.id)}/draft`, { triggers: [soon()] })).draft;
      skew += 5 * MIN;
      const res = await publish(late.id, e.revision);
      expect([res.status, res.body.error?.code]).toEqual([400, "rule.past"]);
      const kept = await listed(ana, late.id);
      expect([kept?.version, kept?.triggers.map((t) => t.kind), kept?.draft?.revision]).toEqual([
        1,
        ["webhook"],
        e.revision,
      ]);
    },
    SERVER_TEST_MS,
  );
});

describe("review round 11", () => {
  test(
    "an issue drafted from a DM message after a test leaves the draft out; from the test's thread it reads the test",
    async () => {
      const { workspaceId, w, routine, create, ana, lia } = await team();
      const r = await create({ trigger: { kind: "webhook" }, target: { kind: "dm" } });
      ok(
        await call(ana, "PUT", `${routine(r.id)}/draft`, {
          prompt: "Draft-only instruction\n- Ship only the test plan",
        }),
      );
      ok(await call(ana, "POST", `${routine(r.id)}/test`, {}));
      await settle();
      const dm = await dmOf(workspaceId, ana.user.id, lia.id);
      const asked = ok(
        await call(ana, "POST", `${w}/channels/${dm}/messages`, {
          body: "Real DM request: count incoming inventory",
          clientId: "after-test",
        }),
        201,
      );
      await settle();
      const spec = (input: Record<string, unknown>) =>
        call(ana, "POST", `${w}/issues/spec`, { agentId: lia.id, channelId: dm, ...input });

      const before = seen.length;
      const fromDm = ok(await spec({ messageId: asked.id })).spec;
      expect(JSON.stringify(fromDm).includes("Draft-only")).toBe(false);
      expect(JSON.stringify(fromDm).includes("Ship only the test plan")).toBe(false);
      expect(seen.slice(before).some((req) => JSON.stringify(req).includes("Draft-only"))).toBe(false);
      expect(JSON.stringify(fromDm).includes("Real DM request")).toBe(true);

      const [run] = await runsOf(r.id);
      const fromTest = ok(await spec({ threadId: run?.threadId, messageId: run?.threadId })).spec;
      expect(JSON.stringify(fromTest).includes("Draft-only")).toBe(true);
    },
    SERVER_TEST_MS,
  );
});

describe("review round 12", () => {
  test(
    "a connector's question in a routine test goes to the tester; a real run of the routine still asks the owner",
    async () => {
      const { workspaceId, w, base, routine, ana, lia } = await team();
      const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
      const started = ok(
        await call(ana, "POST", `${w}/connectors/custom`, {
          serverUrl: stock.url,
          apiKey: stock.apiKey,
          label: "Stock",
          nextPath: "/",
        }),
      );
      const conn: string = started.server.id;
      ok(
        await call(ana, "PUT", `${w}/connectors/custom/${conn}/tools`, {
          label: "Stock",
          tools: ["archive_item", "count_stock"].map((name) => ({ name, access: "read", label: "" })),
        }),
      );
      ok(await call(ana, "PUT", `${w}/agents/${lia.id}/access`, { connectors: { [conn]: true } }));
      const archive = (name: string) => `[[tool:mcp_stock__archive_item ${JSON.stringify({ name })}]]`;
      const asked = async (text: string) => {
        let found: typeof schema.questions.$inferSelect | undefined;
        await waitFor(async () => {
          const open = await server.deps.db
            .select()
            .from(schema.questions)
            .where(and(eq(schema.questions.workspaceId, workspaceId), eq(schema.questions.status, "open")));
          found = open.find((q) => q.text.includes(text));
          return found !== undefined;
        });
        if (!found) throw new Error("no question");
        return found;
      };
      // Beto, who doesn't own the agent, tests a draft in his DM; the owner doesn't see that routine.
      const r = ok(
        await call(beto, "POST", base, {
          agentId: lia.id,
          prompt: archive("published-item"),
          target: { kind: "dm" },
          trigger: { kind: "webhook" },
          active: true,
        }),
        201,
      );
      ok(await call(beto, "PUT", `${routine(r.id)}/draft`, { prompt: archive("SECRETDRAFT-payroll") }));
      ok(await call(beto, "POST", `${routine(r.id)}/test`, {}));
      const question = await asked("SECRETDRAFT-payroll");
      expect([question.askedUserId, question.askedOwner]).toEqual([beto.user.id, false]);
      ok(await call(beto, "POST", `${w}/questions/${question.id}/answer`, { choice: "Yes" }));
      await settle();
      expect(stock.retries.some((x) => JSON.stringify(x.inputResponses).includes("true"))).toBe(true);
      const [tested] = (await runsOf(r.id)).filter((x) => x.trigger === "test");
      expect(tested?.status).toBe("ok");
      const owners = await server.deps.db
        .select()
        .from(schema.notifications)
        .where(eq(schema.notifications.userId, ana.user.id));
      expect(JSON.stringify(owners).includes("SECRETDRAFT")).toBe(false);
      // A long task that asks during a test: its question and its card are the tester's too.
      ok(
        await call(beto, "PUT", `${routine(r.id)}/draft`, {
          prompt: `SECRETDRAFT-count [[tool:mcp_stock__count_stock {"ask":true}]]`,
        }),
      );
      ok(await call(beto, "POST", `${routine(r.id)}/test`, {}));
      const batch = await asked("Stock");
      expect([batch.askedUserId, batch.askedOwner]).toEqual([beto.user.id, false]);
      ok(await call(beto, "POST", `${w}/questions/${batch.id}/answer`, { text: "B2" }));
      await settle();
      const tasks = await server.deps.db
        .select()
        .from(schema.connectorTasks)
        .where(eq(schema.connectorTasks.workspaceId, workspaceId));
      expect(tasks.map((x) => [x.requestedBy, x.status])).toEqual([[beto.user.id, "completed"]]);

      // The published version, fired for real: nobody waits on it, so rule A3 still asks the agent's owner.
      const { secret, url } = ok(await call(beto, "POST", `${routine(r.id)}/webhook-secret`));
      expect((await signedPost(url, secret, "r12", "{}")).status).toBe(202);
      const real = await asked("published-item");
      expect([real.askedUserId, real.askedOwner]).toEqual([ana.user.id, true]);
    },
    SERVER_TEST_MS,
  );
});
