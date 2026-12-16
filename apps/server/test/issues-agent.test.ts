// Issues with an agent: a delegate apart from the assignee, the agent's session tied to the issue and moving with
// the run, the delegation triggers (create, edit, column, @mention, ask, the agent's own tool), "My sessions",
// the delegation limit, `issue.updated`, sub-issues and blocking without cycles, editable criteria, the order in
// a column and the spending cap per session. The attacks: delegating without talking to the agent, and a
// private channel's issue reaching someone outside it (an event, a sub-issue, a blocker, a session).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Issue, IssueActivity, IssueColumn, IssueSession } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, sql } from "drizzle-orm";
import { replaceGrants } from "../src/integrations/access";
import type { RunningServer } from "../src/server";
import {
  Browser,
  body,
  isEvent,
  type RealtimeFrame,
  SERVER_TEST_MS,
  settle,
  signedIn,
  startTestServer,
  TestSocket,
  waitFor,
} from "./harness";
import { swapPrincipal } from "./principal";
import { memberOf, type Person, seedChannel, seedWorkspace } from "./seed";
import { seedAgent, toolRun } from "./tool-run";

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@issues-agent.test`;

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
const failed = async (p: ReturnType<typeof call>) => {
  const res = await p;
  return { status: res.status, code: res.json?.error?.code as string | undefined };
};

async function team() {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, ana, "Board");
  const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
  const agent = async (handle: string, extra: Partial<typeof schema.agents.$inferInsert> = {}) => {
    const id = newId("agt");
    await swapPrincipal(server.deps.db, {
      id,
      workspaceId,
      name: handle,
      handle,
      role: "support",
      instructions: "Helps.",
      model: "claude-haiku-5-5",
      ownerUserId: ana.user.id,
      appearance: { color: "blue", eyes: "dot", adornment: "none" },
      ...extra,
    });
    await replaceGrants(server.deps.db, workspaceId, id, [{ connectionId: "", scope: "*" }]);
    return id;
  };
  const lia = await agent(`lia${n}`);
  const api = (who: Person) => ({
    create: (data: unknown) => ok<Issue>(call(who, workspaceId, "POST", "/issues", data), 201),
    update: (id: string, data: unknown) => ok<Issue>(call(who, workspaceId, "PATCH", `/issues/${id}`, data)),
    get: (number: number) => ok<Issue>(call(who, workspaceId, "GET", `/issues/seq/${number}`)),
    list: async () => (await ok<{ issues: Issue[] }>(call(who, workspaceId, "GET", "/issues"))).issues,
    ask: (id: string, agentId: string, delegation?: unknown) =>
      ok<Issue>(call(who, workspaceId, "POST", `/issues/${id}/ask-agent`, { agentId, delegation })),
    comment: (id: string, text: string) =>
      ok<IssueActivity>(call(who, workspaceId, "POST", `/issues/${id}/comments`, { text }), 201),
    activity: async (id: string) =>
      (await ok<{ activity: IssueActivity[] }>(call(who, workspaceId, "GET", `/issues/${id}/activity`)))
        .activity,
    sessions: async (id: string) =>
      (await ok<{ sessions: IssueSession[] }>(call(who, workspaceId, "GET", `/issues/${id}/sessions`)))
        .sessions,
    mine: async () =>
      (await ok<{ sessions: IssueSession[] }>(call(who, workspaceId, "GET", "/issue-sessions"))).sessions,
    columns: async () =>
      (await ok<{ columns: IssueColumn[] }>(call(who, workspaceId, "GET", "/issue-columns"))).columns,
    block: (id: string, blockerId: string) =>
      call(who, workspaceId, "POST", `/issues/${id}/blocked-by`, { issueId: blockerId }),
  });
  return { workspaceId, general, ana, beto, lia, agent, api };
}

const updated = (f: RealtimeFrame, id: string) => isEvent(f, "issue.updated") && f.event.issueId === id;

/** Holds the request whose issue write matches right after that write commits, outside its transaction. */
function holdAfterWrite(match: (row: { id: string; delegate: { id: string } | null }) => boolean) {
  const db = server.deps.db as unknown as { transaction: (...args: unknown[]) => Promise<unknown> };
  const original = db.transaction.bind(db);
  let reached = () => {};
  let release = () => {};
  const at = new Promise<void>((r) => {
    reached = r;
  });
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let armed = true;
  db.transaction = async (...args: unknown[]) => {
    const out = await original(...args);
    const row = (out as { updated?: { id: string; delegate: { id: string } | null } } | undefined)?.updated;
    if (armed && row && match(row)) {
      armed = false;
      Reflect.deleteProperty(db, "transaction");
      reached();
      await gate;
    }
    return out;
  };
  return { at, release: () => release() };
}

describe("issues with an agent", () => {
  test(
    "the delegate is an agent and the assignee stays a person",
    async () => {
      const { workspaceId, ana, beto, lia, api } = await team();
      const created = await api(ana).create({
        title: "Cost sheet",
        assignee: { type: "person", id: beto.user.id },
        delegate: { type: "agent", id: lia },
      });
      expect(created).toMatchObject({
        assignee: { type: "person", id: beto.user.id },
        delegate: { type: "agent", id: lia },
      });
      // An agent's id isn't a member's: the assignee only takes a person.
      expect(
        (
          await failed(
            call(ana, workspaceId, "PATCH", `/issues/${created.id}`, {
              assignee: { type: "person", id: lia },
            }),
          )
        ).status,
      ).toBe(404);
      // A delegate with no assignee: whoever delegated becomes the assignee.
      const solo = await api(ana).create({ title: "[[slow:300]] Alone" });
      const delegated = await api(ana).update(solo.id, { delegate: { type: "agent", id: lia } });
      expect(delegated.assignee).toEqual({ type: "person", id: ana.user.id });
      const back = await api(ana).update(solo.id, { delegate: null });
      expect(back).toMatchObject({ delegate: null, assignee: { type: "person", id: ana.user.id } });
      expect(back.session?.state).toBe("canceled");
      const events = (await api(ana).activity(solo.id)).map((a) => a.event);
      expect(events).toContain("delegated");
      expect(events).toContain("undelegated");
      await settle(server);
    },
    SERVER_TEST_MS,
  );

  test(
    "an older request to the same agent (ask, edit or column move) neither replaces the newer session nor sends its stale brief",
    async () => {
      const { workspaceId, ana, lia, api } = await team();
      const working = (await api(ana).columns()).find((c) => c.stage === "in_progress");
      await ok(call(ana, workspaceId, "PATCH", `/issue-columns/${working?.id}`, { agentId: lia }));
      const older = { objective: "older instructions" };
      for (const send of [
        (id: string) => api(ana).ask(id, lia, older),
        (id: string) => api(ana).update(id, { delegate: { type: "agent", id: lia }, delegation: older }),
        (id: string) => api(ana).update(id, { columnId: working?.id }),
      ]) {
        const issue = await api(ana).create({ title: "[[slow:300]] Same agent twice", delegation: older });
        const hold = holdAfterWrite((row) => row.id === issue.id && row.delegate?.id === lia);
        const first = send(issue.id);
        await hold.at;
        await api(ana).ask(issue.id, lia, { objective: "newer instructions" });
        hold.release();
        await first;
        const sessions = await api(ana).sessions(issue.id);
        // The newer one stands (open or already done). The older one opened with its edit, so the newer one
        // replaced it, and its stale brief was never posted.
        expect(
          sessions.filter((s) => s.state !== "canceled").map((s) => [s.agentId, s.brief?.objective]),
        ).toEqual([[lia, "newer instructions"]]);
        const replaced = sessions.filter((s) => s.reason === "replaced");
        expect(replaced.map((s) => s.brief?.objective)).toEqual(["older instructions"]);
        const posted = await server.deps.db
          .select({ id: schema.messages.id })
          .from(schema.messages)
          .where(sql`${schema.messages.meta}->'workedIssue'->>'sessionId' = ${replaced[0]?.id ?? ""}`);
        expect(posted.length).toBe(0);
      }
      await settle(server);
    },
    SERVER_TEST_MS,
  );

  test(
    "a delegation taken back before the runtime took its request starts no run",
    async () => {
      const { ana, lia, api } = await team();
      const issue = await api(ana).create({ title: "Taken back" });
      const runtime = server.deps.runtime as unknown as {
        onPersonMessage: (...args: unknown[]) => Promise<unknown>;
      };
      const original = runtime.onPersonMessage.bind(runtime);
      let reached = () => {};
      let release = () => {};
      const at = new Promise<void>((r) => {
        reached = r;
      });
      const gate = new Promise<void>((r) => {
        release = r;
      });
      runtime.onPersonMessage = async (...args: unknown[]) => {
        runtime.onPersonMessage = original;
        reached();
        await gate;
        return original(...args);
      };
      const delegating = api(ana).update(issue.id, { delegate: { type: "agent", id: lia } });
      await at;
      await api(ana).update(issue.id, { delegate: null });
      release();
      await delegating;
      await settle(server);
      const [session] = await server.deps.db
        .select()
        .from(schema.issueSessions)
        .where(eq(schema.issueSessions.issueId, issue.id));
      expect(session?.state).toBe("canceled");
      const started = await server.deps.db
        .select({ status: schema.runs.status })
        .from(schema.runs)
        .where(eq(schema.runs.sourceMessageId, session?.messageId ?? ""));
      expect(started.length).toBe(1);
      expect(started.map((r) => r.status).filter((s) => s !== "canceled")).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a cap saved while a delegation is on its way is the new session's cap",
    async () => {
      const { ana, lia, api } = await team();
      const issue = await api(ana).create({ title: "[[slow:3000]] Capped" });
      const hold = holdAfterWrite((row) => row.id === issue.id && row.delegate?.id === lia);
      const delegating = api(ana).update(issue.id, { delegate: { type: "agent", id: lia } });
      await hold.at;
      await api(ana).update(issue.id, { sessionCapUsd: 0.5 });
      hold.release();
      await delegating;
      expect((await api(ana).sessions(issue.id)).map((s) => s.capUsd)).toEqual([0.5]);
      await settle(server);
    },
    SERVER_TEST_MS,
  );

  test(
    "the session moves with the run (pending, active, waiting on you, done) and shows its activities only to who reads the conversation",
    async () => {
      const { ana, beto, lia, api, workspaceId } = await team();
      const issue = await api(ana).create({
        title: 'Confirm [[tool:ask_user {"question":"Tuesday?","choices":["yes","no"]}]]',
      });
      const asked = await api(ana).ask(issue.id, lia);
      expect(["pending", "active", "awaiting_input"]).toContain(asked.session?.state ?? "");
      await waitFor(async () => (await api(ana).get(issue.number)).session?.state === "awaiting_input");
      // The question is the run's: answering it moves the session to its end.
      const [question] = await server.deps.db
        .select()
        .from(schema.questions)
        .where(and(eq(schema.questions.workspaceId, workspaceId), eq(schema.questions.status, "open")));
      await ok(call(ana, workspaceId, "POST", `/questions/${question?.id}/answer`, { choice: "yes" }));
      await settle(server);
      const done = await api(ana).get(issue.number);
      expect(done.session).toMatchObject({ state: "complete", agentId: lia, trigger: "ask" });
      expect(done.session?.runId).toMatch(/^run_/);
      expect(done.work).toMatchObject({ state: "idle", reason: null });

      const [mine] = await api(ana).sessions(issue.id);
      const kinds = mine?.activities?.map((a) => a.kind) ?? [];
      expect(kinds).toContain("elicitation");
      expect(kinds.at(-1)).toBe("response");
      // Beto sees the issue, but doesn't read Ana's DM with the agent: the state, not the content.
      const [theirs] = await api(beto).sessions(issue.id);
      expect(theirs?.state).toBe("complete");
      expect(theirs?.activities === null).toBe(true);
    },
    SERVER_TEST_MS,
  );

  test(
    "an open session with no news for over 30 minutes shows as stale",
    async () => {
      const { ana, lia, api } = await team();
      const issue = await api(ana).create({ title: "Stopped" });
      await api(ana).ask(issue.id, lia);
      await settle(server);
      const session = (await api(ana).get(issue.number)).session;
      // Another instance ran it and fell without coming back: the session stayed open and nothing more was heard.
      const old = new Date(Date.now() - 40 * 60_000);
      await server.deps.db
        .update(schema.issueSessions)
        .set({ state: "active", endedAt: null, updatedAt: old })
        .where(eq(schema.issueSessions.id, session?.id ?? ""));
      await server.deps.db
        .update(schema.runs)
        .set({ lastPingAt: old })
        .where(eq(schema.runs.id, session?.runId ?? ""));
      await server.deps.db
        .update(schema.runEvents)
        .set({ createdAt: old })
        .where(eq(schema.runEvents.runId, session?.runId ?? ""));
      const stale = await api(ana).get(issue.number);
      expect(stale.session?.state).toBe("stale");
      expect(stale.work).toMatchObject({ state: "blocked", reason: "stale" });
      // With recent news it is active again.
      await server.deps.db
        .update(schema.runs)
        .set({ lastPingAt: new Date() })
        .where(eq(schema.runs.id, session?.runId ?? ""));
      expect((await api(ana).get(issue.number)).session?.state).toBe("active");
    },
    SERVER_TEST_MS,
  );

  test(
    "delegating starts work on every path: create, edit, a column with an agent, @mention, ask and the agent's tool",
    async () => {
      const { workspaceId, ana, beto, lia, api } = await team();
      const triggerOf = async (number: number) => (await api(ana).get(number)).session?.trigger;

      const a = await api(ana).create({ title: "A", delegate: { type: "agent", id: lia } });
      expect(a.session?.trigger).toBe("create");
      const b = await api(ana).create({ title: "B" });
      await api(ana).update(b.id, { delegate: { type: "agent", id: lia } });
      expect(await triggerOf(b.number)).toBe("assign");

      // A column with an agent: only an admin sets it; whoever moves an issue into it starts the work.
      const reviewing = (await api(ana).columns()).find((c) => c.stage === "reviewing");
      const path = `/issue-columns/${reviewing?.id}`;
      expect((await failed(call(beto, workspaceId, "PATCH", path, { agentId: lia }))).status).toBe(403);
      await ok(call(ana, workspaceId, "PATCH", path, { agentId: lia }));
      expect((await api(ana).columns()).find((c) => c.id === reviewing?.id)?.agentId).toBe(lia);
      const c = await api(beto).create({ title: "C" });
      const moved = await api(beto).update(c.id, { columnId: reviewing?.id });
      expect(moved).toMatchObject({
        delegate: { type: "agent", id: lia },
        assignee: { type: "person", id: beto.user.id },
        session: { trigger: "column", requestedBy: beto.user.id },
      });

      const d = await api(ana).create({ title: "D" });
      const liaHandle = (
        await server.deps.db.select().from(schema.agents).where(eq(schema.agents.id, lia))
      )[0]?.handle;
      await api(ana).comment(d.id, `@${liaHandle} take a look here`);
      const mentioned = await api(ana).get(d.number);
      expect(mentioned.session).toMatchObject({ trigger: "mention", agentId: lia });
      // A mention opens a session without changing the delegate.
      expect(mentioned.delegate).toBeNull();

      const e = await api(ana).create({ title: "E" });
      expect((await api(ana).ask(e.id, lia)).session?.trigger).toBe("ask");
      await settle(server);

      // The agent creates the issue and takes it in the middle of a run: the session is that run's.
      const dm = (
        await server.deps.db
          .select({ id: schema.channels.id })
          .from(schema.channels)
          .innerJoin(schema.channelMemberships, eq(schema.channelMemberships.channelId, schema.channels.id))
          .where(
            and(
              eq(schema.channels.workspaceId, workspaceId),
              eq(schema.channels.kind, "dm"),
              eq(schema.channelMemberships.memberId, lia),
            ),
          )
      )[0];
      await ok(
        call(ana, workspaceId, "POST", `/channels/${dm?.id}/messages`, {
          body: '[[tool:create_issue {"title":"Made by Lia","assignToMe":true}]]',
          clientId: "tool-create",
        }),
        201,
      );
      await settle(server);
      const byAgent = (await api(ana).list()).find((i) => i.title === "Made by Lia");
      expect(byAgent).toMatchObject({
        delegate: { type: "agent", id: lia },
        assignee: { type: "person", id: ana.user.id },
        session: { trigger: "agent", state: "complete" },
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: whoever can't talk to the agent delegates on no path; a closed issue gets no session",
    async () => {
      const { workspaceId, ana, beto, agent, api } = await team();
      const own = await agent(`own${n}`, { visibilityMode: "owner" });
      const issue = await api(beto).create({ title: "Attempt" });
      expect(
        (
          await failed(
            call(beto, workspaceId, "PATCH", `/issues/${issue.id}`, { delegate: { type: "agent", id: own } }),
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await failed(
            call(beto, workspaceId, "POST", "/issues", { title: "x", delegate: { type: "agent", id: own } }),
          )
        ).status,
      ).toBe(403);
      expect(
        (await failed(call(beto, workspaceId, "POST", `/issues/${issue.id}/ask-agent`, { agentId: own })))
          .status,
      ).toBe(403);
      // A column with that agent: Beto can't move an issue into it (the agent would start working).
      const cols = await api(ana).columns();
      const reviewing = cols.find((c) => c.stage === "reviewing");
      await ok(call(ana, workspaceId, "PATCH", `/issue-columns/${reviewing?.id}`, { agentId: own }));
      expect(
        (await failed(call(beto, workspaceId, "PATCH", `/issues/${issue.id}`, { columnId: reviewing?.id })))
          .status,
      ).toBe(403);
      // @mention: the comment stays, but no session is born.
      await api(beto).comment(issue.id, `@own${n} do it`);
      expect(await api(beto).get(issue.number)).toMatchObject({
        delegate: null,
        session: null,
        status: "todo",
      });

      const done = cols.find((c) => c.stage === "done");
      const closed = await api(ana).create({ title: "Closed", columnId: done?.id });
      expect(
        await failed(call(ana, workspaceId, "POST", `/issues/${closed.id}/ask-agent`, { agentId: own })),
      ).toEqual({ status: 409, code: "issue.closed" });
    },
    SERVER_TEST_MS,
  );

  test(
    "My sessions: the ones the person delegated and those of the issues they are the assignee of",
    async () => {
      const { ana, beto, lia, api } = await team();
      const mine = await api(ana).create({ title: "Ana's", delegate: { type: "agent", id: lia } });
      const forBeto = await api(ana).create({
        title: "Beto's",
        assignee: { type: "person", id: beto.user.id },
        delegate: { type: "agent", id: lia },
      });
      await settle(server);
      expect((await api(ana).mine()).map((s) => s.issueNumber).sort()).toEqual(
        [mine.number, forBeto.number].sort(),
      );
      expect((await api(beto).mine()).map((s) => [s.issueNumber, s.issueTitle, s.state])).toEqual([
        [forBeto.number, "Beto's", "complete"],
      ]);
      // Another workspace sees nothing.
      const other = await team();
      expect(await other.api(other.ana).mine()).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "the delegation limit in 5 fields goes into the request and stays on the session",
    async () => {
      const { workspaceId, ana, lia, api } = await team();
      const issue = await api(ana).create({ title: "Suppliers", criteria: ["A list of 3"] });
      const limit = {
        objective: "Find 3 suppliers",
        scope: "Only the south",
        actions: "Search and comment on the issue",
        constraints: "Don't send email",
        escalate: "If the price goes over $10k",
      };
      const started = await api(ana).ask(issue.id, lia, { ...limit, scope: `  ${limit.scope}  ` });
      expect(started.delegation).toEqual(limit);
      expect(started.session?.brief).toEqual(limit);
      await settle(server);
      const [first] = await server.deps.db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.channelId, started.session?.channelId ?? ""))
        .orderBy(schema.messages.createdAt);
      expect(first?.body).toBe(
        [
          `#${issue.number} Suppliers`,
          "- [ ] A list of 3",
          [
            "Delegation limit (stay inside it; ask before going beyond):",
            "Objective: Find 3 suppliers",
            "Scope: Only the south",
            "Allowed actions: Search and comment on the issue",
            "Constraints: Don't send email",
            "When to escalate: If the price goes over $10k",
          ].join("\n"),
        ].join("\n\n"),
      );
      expect(
        (
          await failed(
            call(ana, workspaceId, "PATCH", `/issues/${issue.id}`, {
              delegation: { objective: "x".repeat(2001) },
            }),
          )
        ).status,
      ).toBe(400);
      // Empty fields drop out; all empty clears the limit.
      expect((await api(ana).update(issue.id, { delegation: { objective: "  " } })).delegation).toBeNull();
    },
    SERVER_TEST_MS,
  );

  test(
    "issue.updated reaches the workspace on create, edit, comment and as the session moves, with the id only",
    async () => {
      const { workspaceId, ana, beto, lia, api } = await team();
      const ws = await TestSocket.open(beto.browser, workspaceId);
      try {
        const issue = await api(ana).create({ title: "Live" });
        const seen = [await ws.next((f) => updated(f, issue.id))];
        await api(ana).update(issue.id, { title: "Live 2" });
        seen.push(await ws.next((f) => updated(f, issue.id)));
        await api(ana).comment(issue.id, "a comment");
        seen.push(await ws.next((f) => updated(f, issue.id)));
        await api(ana).ask(issue.id, lia);
        await settle(server);
        // Pending, active and complete: at least one event each time the session moved.
        seen.push(await ws.next((f) => updated(f, issue.id)));
        seen.push(await ws.next((f) => updated(f, issue.id)));
        // The event carries the id, never the issue's title or the work's content.
        expect(JSON.stringify([...seen, ...ws.frames])).not.toContain("Live 2");
      } finally {
        ws.close();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "sub-issues, blocking without cycles and editable criteria",
    async () => {
      const { workspaceId, ana, beto, api } = await team();
      const mom = await api(ana).create({ title: "Parent" });
      const kid = await api(ana).create({ title: "Child", parentId: mom.id });
      expect(kid.parent).toEqual({ id: mom.id, number: mom.number, title: "Parent" });
      expect((await api(ana).get(mom.number)).subIssues.map((s) => s.id)).toEqual([kid.id]);
      expect(
        (await failed(call(ana, workspaceId, "PATCH", `/issues/${mom.id}`, { parentId: kid.id }))).code,
      ).toBe("issue.parent_cycle");
      expect(
        (await failed(call(ana, workspaceId, "PATCH", `/issues/${mom.id}`, { parentId: mom.id }))).code,
      ).toBe("issue.parent_cycle");

      const a = await api(ana).create({ title: "A" });
      const b = await api(ana).create({ title: "B" });
      const c = await api(ana).create({ title: "C" });
      await ok(api(ana).block(b.id, a.id)); // A blocks B
      const withB = await ok<Issue>(api(beto).block(c.id, b.id)); // B blocks C
      expect(withB.blockedBy.map((x) => x.number)).toEqual([b.number]);
      expect((await api(ana).get(a.number)).blocks.map((x) => x.number)).toEqual([b.number]);
      // C blocking A would close the loop A → B → C → A.
      expect((await failed(api(ana).block(a.id, c.id))).code).toBe("issue.block_cycle");
      expect((await failed(api(ana).block(a.id, a.id))).code).toBe("issue.block_cycle");
      // The two halves of a loop at once: only one goes in.
      const x = await api(ana).create({ title: "X" });
      const y = await api(ana).create({ title: "Y" });
      const both = await Promise.all([api(ana).block(y.id, x.id), api(ana).block(x.id, y.id)]);
      expect(both.filter((r) => r.status === 200).length).toBe(1);
      const unblocked = await ok<Issue>(
        call(ana, workspaceId, "DELETE", `/issues/${c.id}/blocked-by/${b.id}`),
      );
      expect(unblocked.blockedBy).toEqual([]);
      // Another workspace's issue is neither a blocker nor a parent.
      const other = await team();
      const foreign = await other.api(other.ana).create({ title: "Outside" });
      expect((await failed(api(ana).block(a.id, foreign.id))).status).toBe(404);
      expect(
        (await failed(call(ana, workspaceId, "PATCH", `/issues/${a.id}`, { parentId: foreign.id }))).status,
      ).toBe(404);

      // The title, the description and the criteria are editable; a checked one stays checked.
      const t = await api(ana).create({ title: "Old", criteria: ["one", "two"] });
      const first = t.criteria[0]?.id ?? "";
      await ok(call(ana, workspaceId, "PUT", `/issues/${t.id}/criteria/${first}`, { done: true }));
      const edited = await ok<Issue>(
        call(ana, workspaceId, "PUT", `/issues/${t.id}/criteria`, {
          criteria: [{ id: first, text: "one!" }, { text: "three" }],
        }),
      );
      expect(edited.criteria.map((x) => [x.text, x.done])).toEqual([
        ["one!", true],
        ["three", false],
      ]);
      expect(
        (
          await failed(
            call(ana, workspaceId, "PUT", `/issues/${t.id}/criteria`, {
              criteria: [{ id: "crit_nope", text: "x" }],
            }),
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await failed(
            call(ana, workspaceId, "PUT", `/issues/${t.id}/criteria`, {
              criteria: [
                { id: first, text: "a" },
                { id: first, text: "b" },
              ],
            }),
          )
        ).code,
      ).toBe("issue.criterion_twice");
      const renamed = await api(ana).update(t.id, { title: "New", description: "Text" });
      expect([renamed.title, renamed.description]).toEqual(["New", "Text"]);
      expect((await api(ana).activity(t.id)).map((x) => x.event)).toContain("criteria");
    },
    SERVER_TEST_MS,
  );

  test(
    "a card goes right under another one of its column, also across columns in the same edit",
    async () => {
      const { workspaceId, ana, api } = await team();
      const c = await api(ana).create({ title: "c" });
      const b = await api(ana).create({ title: "b" });
      const a = await api(ana).create({ title: "a" }); // a new one goes on top: a, b, c
      const order = async () => (await api(ana).list()).map((i) => i.title);
      expect(await order()).toEqual(["a", "b", "c"]);
      await api(ana).update(c.id, { after: a.id });
      expect(await order()).toEqual(["a", "c", "b"]);
      await api(ana).update(b.id, { after: null });
      expect(await order()).toEqual(["b", "a", "c"]);
      const doing = (await api(ana).columns()).find((x) => x.stage === "in_progress")?.id ?? "";
      const z = await api(ana).create({ title: "z", columnId: doing });
      // After an issue of another column: not found in that column.
      expect((await failed(call(ana, workspaceId, "PATCH", `/issues/${a.id}`, { after: z.id }))).status).toBe(
        404,
      );
      await api(ana).update(a.id, { columnId: doing, after: z.id });
      expect((await api(ana).list()).filter((i) => i.columnId === doing).map((i) => i.title)).toEqual([
        "z",
        "a",
      ]);
    },
    SERVER_TEST_MS,
  );

  test(
    "the cap per session stops the run, the session's cost comes from the ledger and counts in the agent's month",
    async () => {
      const { workspaceId, ana, beto, lia, api } = await team();
      const sessionOf = async (issueId: string) => {
        await settle(server);
        const [s] = await api(ana).sessions(issueId);
        if (!s) throw new Error("no session");
        return s;
      };
      const counter = async (scope: string) =>
        (
          await server.deps.db
            .select({ spent: schema.budgetCounters.spentMicros })
            .from(schema.budgetCounters)
            .where(eq(schema.budgetCounters.scope, scope))
        ).reduce((sum, r) => sum + Number(r.spent), 0) / 1e6;
      // A cap that doesn't fit even the first call: the run stops before the model, the session ends in error.
      const tight = await api(ana).create({
        title: "A big report",
        delegate: { type: "agent", id: lia },
        sessionCapUsd: 0.0001,
      });
      expect(tight.sessionCapUsd).toBe(0.0001);
      const stopped = await sessionOf(tight.id);
      expect(stopped).toMatchObject({ state: "error", reason: "session_budget", capUsd: 0.0001, costUsd: 0 });
      const [run] = await server.deps.db
        .select()
        .from(schema.runs)
        .where(eq(schema.runs.id, stopped.runId ?? ""));
      expect(run?.errorCode).toBe("session_budget");
      const said = (
        await server.deps.db
          .select()
          .from(schema.messages)
          .where(eq(schema.messages.channelId, stopped.channelId ?? ""))
      ).find((m) => m.meta.bodyTemplate === "run.sessionBudgetExhausted");
      expect(said?.authorKind).toBe("agent");
      // With room, the session ends and its cost is the ledger's, also added to the agent's month.
      const before = await counter(`agent:${lia}`);
      const roomy = await api(ana).create({
        title: "A short summary",
        delegate: { type: "agent", id: lia },
        sessionCapUsd: 5,
      });
      const done = await sessionOf(roomy.id);
      expect(done).toMatchObject({ state: "complete", capUsd: 5 });
      const cost = done.costUsd ?? 0;
      expect(cost).toBeGreaterThan(0);
      expect(cost).toBeCloseTo(await counter(`issue_session:${done.id}`), 6);
      expect((await counter(`agent:${lia}`)) - before).toBeCloseTo(cost, 6);
      // A member without view_usage reads the session, but not what it spent (on the issue nor in My sessions).
      expect((await api(beto).sessions(roomy.id))[0]?.costUsd === null).toBe(true);
      expect((await api(beto).get(roomy.number)).session?.costUsd === null).toBe(true);
      // Changing the issue's cap applies to the open session, goes on the timeline, and a value out of range is 400.
      const open = await api(ana).create({
        title: 'Sheet [[tool:ask_user {"question":"Which tab?","choices":["A","B"]}]]',
        delegate: { type: "agent", id: lia },
      });
      await waitFor(async () => (await api(ana).sessions(open.id))[0]?.state === "awaiting_input");
      expect((await api(ana).sessions(open.id))[0]?.capUsd).toBeNull();
      expect((await api(ana).update(open.id, { sessionCapUsd: 2 })).sessionCapUsd).toBe(2);
      expect((await api(ana).sessions(open.id))[0]?.capUsd).toBe(2);
      expect((await api(ana).activity(open.id)).map((a) => a.event)).toContain("session_cap");
      for (const bad of [0, -1, 1001])
        expect(
          (await failed(call(ana, workspaceId, "PATCH", `/issues/${open.id}`, { sessionCapUsd: bad })))
            .status,
        ).toBe(400);
      const [question] = await server.deps.db
        .select()
        .from(schema.questions)
        .where(and(eq(schema.questions.workspaceId, workspaceId), eq(schema.questions.status, "open")));
      await ok(call(ana, workspaceId, "POST", `/questions/${question?.id}/answer`, { choice: "A" }));
      await settle(server);
    },
    SERVER_TEST_MS,
  );
});

describe("an issue of a private channel and its sessions", () => {
  test(
    "attack: a member outside the channel, or one who left it, gets no issue.updated, no sub-issue, blocker, parent or session",
    async () => {
      const { workspaceId, ana, beto, lia, api } = await team();
      const caio = await memberOf(server, workspaceId, "Caio", email("caio"));
      const secret = await seedChannel(server, workspaceId, {
        name: `board${n}`,
        visibility: "private",
        members: [ana, caio],
      });
      const hidden = await api(ana).create({ title: "Layoffs plan", channelId: secret });
      const open = await api(ana).create({ title: "Open one" });
      // Cross-channel reparenting is refused by S6; seed the legacy parent link directly to verify read-side filtering.
      expect(
        (await failed(call(ana, workspaceId, "PATCH", `/issues/${hidden.id}`, { parentId: open.id }))).status,
      ).toBe(400);
      await server.deps.db
        .update(schema.issues)
        .set({ parentId: open.id })
        .where(eq(schema.issues.id, hidden.id));
      await ok(api(ana).block(open.id, hidden.id));
      // Sent again: the block is already there, so no second event.
      await ok(api(ana).block(open.id, hidden.id));
      // Lia isn't in the channel: no path hands her the issue's text (asked, edited, created or mentioned).
      const refused = await Promise.all([
        failed(call(ana, workspaceId, "POST", `/issues/${hidden.id}/ask-agent`, { agentId: lia })),
        failed(
          call(ana, workspaceId, "PATCH", `/issues/${hidden.id}`, { delegate: { type: "agent", id: lia } }),
        ),
        failed(
          call(ana, workspaceId, "POST", "/issues", {
            title: "Second secret",
            channelId: secret,
            delegate: { type: "agent", id: lia },
          }),
        ),
      ]);
      expect(refused.map((r) => r.status)).toEqual([403, 403, 403]);
      const lias = (await server.deps.db.select().from(schema.agents).where(eq(schema.agents.id, lia)))[0];
      await api(ana).comment(hidden.id, `@${lias?.handle} take a look`);
      await settle(server);
      expect(await api(ana).sessions(hidden.id)).toEqual([]);
      await server.deps.db
        .insert(schema.channelMemberships)
        .values({ channelId: secret, memberType: "agent", memberId: lia });
      await api(ana).ask(hidden.id, lia);
      await settle(server);

      const outsider = await TestSocket.open(beto.browser, workspaceId);
      const insider = await TestSocket.open(caio.browser, workspaceId);
      try {
        await api(ana).update(hidden.id, { title: "Layoffs plan 2" });
        await insider.next((f) => updated(f, hidden.id));
        // Beto sees the open issue with nothing of the private one.
        const seen = await api(beto).get(open.number);
        expect([seen.subIssues, seen.blockedBy]).toEqual([[], []]);
        expect(JSON.stringify(seen)).not.toContain("Layoffs");
        // The open issue's timeline doesn't name the private blocker either.
        const said = (await api(beto).activity(open.id)).filter((a) => a.event === "blocked_by");
        expect(said.map((a) => [a.text, a.textVars])).toEqual([
          ["marked as blocked by a private issue", null],
        ]);
        expect((await failed(call(beto, workspaceId, "GET", `/issues/${hidden.id}/sessions`))).status).toBe(
          404,
        );
        expect((await failed(api(beto).block(open.id, hidden.id))).status).toBe(404);
        expect(
          (await failed(call(beto, workspaceId, "POST", "/issues", { title: "kid", parentId: hidden.id })))
            .status,
        ).toBe(404);
        // Caio reads the channel: he sees it under the open issue.
        expect((await api(caio).get(open.number)).subIssues.map((s) => s.id)).toEqual([hidden.id]);

        // Caio leaves the channel: from then on, no event and no sessions of it reach him.
        await server.deps.db
          .delete(schema.channelMemberships)
          .where(
            and(
              eq(schema.channelMemberships.channelId, secret),
              eq(schema.channelMemberships.memberId, caio.user.id),
            ),
          );
        await api(ana).update(hidden.id, { title: "Layoffs plan 3" });
        await api(ana).update(open.id, { title: "Open one 2" });
        await insider.next((f) => updated(f, open.id));
        await outsider.next((f) => updated(f, open.id));
        expect(insider.frames.some((f) => updated(f, hidden.id))).toBe(false);
        expect(outsider.frames.some((f) => updated(f, hidden.id))).toBe(false);
        expect((await api(caio).get(open.number)).subIssues).toEqual([]);
        await api(ana).update(hidden.id, { assignee: { type: "person", id: caio.user.id } });
        expect(await api(caio).mine()).toEqual([]);
      } finally {
        outsider.close();
        insider.close();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "project issues: list_issues resolves project column stages and update_issue moves within the project board",
    async () => {
      const { workspaceId, general, ana, api } = await team();
      const { db } = server.deps;
      const agent = await seedAgent(server, workspaceId, ana, { channels: [general] });
      const { call: runTool } = await toolRun(server, { workspaceId, agent, channelId: general, asker: ana });

      const wsProjectId = newId("prj");
      await db
        .insert(schema.projects)
        .values({ workspaceId, id: wsProjectId, name: "Roadmap", visibility: "workspace" });
      const wsProjCols = await db
        .insert(schema.boardColumns)
        .values([
          {
            workspaceId,
            projectId: wsProjectId,
            id: newId("col"),
            name: "Doing",
            stage: "in_progress",
            position: 0,
          },
          {
            workspaceId,
            projectId: wsProjectId,
            id: newId("col"),
            name: "Backlog",
            stage: "todo",
            position: 1,
          },
        ])
        .returning();
      const projDoing = wsProjCols.find((c) => c.stage === "in_progress");
      const projTodo = wsProjCols.find((c) => c.stage === "todo");
      if (!projDoing || !projTodo) throw new Error("missing project columns");

      const [wsProjIssue] = await db
        .insert(schema.issues)
        .values({
          workspaceId,
          projectId: wsProjectId,
          id: newId("iss"),
          columnId: projDoing.id,
          number: 1,
          title: "Project card",
          createdBy: { type: "person", id: ana.user.id },
        })
        .returning();
      if (!wsProjIssue) throw new Error("missing project issue");

      const privProjectId = newId("prj");
      await db
        .insert(schema.projects)
        .values({ workspaceId, id: privProjectId, name: "Secret", visibility: "private" });
      const [privCol] = await db
        .insert(schema.boardColumns)
        .values({
          workspaceId,
          projectId: privProjectId,
          id: newId("col"),
          name: "Doing",
          stage: "in_progress",
          position: 0,
        })
        .returning();
      if (!privCol) throw new Error("missing private column");
      const [privIssue] = await db
        .insert(schema.issues)
        .values({
          workspaceId,
          projectId: privProjectId,
          id: newId("iss"),
          columnId: privCol.id,
          number: 2,
          title: "Secret card",
          createdBy: { type: "person", id: ana.user.id },
        })
        .returning();
      if (!privIssue) throw new Error("missing private issue");

      // S1: list_issues (both list and by-number) resolves the project column stage instead of undefined.
      const listed = (await runTool("list_issues", {})).content;
      expect(listed).toContain("#1 Project card · in_progress");
      expect(listed).not.toContain("undefined");
      expect(listed).not.toContain("Secret card");
      const byNum = (await runTool("list_issues", { number: 1 })).content;
      expect(byNum).toContain("#1 Project card · in_progress · priority none");
      expect((await runTool("list_issues", { number: 2 })).content).toBe("Issue not found");

      // S2: update_issue moves the project card to its own project's todo column.
      const moved = await runTool("update_issue", { number: 1, status: "todo" });
      expect(moved.isError).toBeFalsy();
      expect(moved.content).toBe("Updated issue #1.");
      const reloaded = await api(ana).get(1);
      expect(reloaded.status).toBe("todo");
      expect(reloaded.columnId).toBe(projTodo.id);
      expect((await runTool("list_issues", { number: 1 })).content).toContain("#1 Project card · todo");
      expect((await runTool("update_issue", { number: 2, status: "todo" })).content).toBe("Issue not found");

      // D4: sector project allows agent delegation; only delegated tasks are visible until delegate=null.
      const secId = newId("sec");
      const pid = newId("prj");
      await db.insert(schema.sectors).values({ workspaceId, id: secId, name: "Ops", slug: `ops-${n}` });
      await db
        .insert(schema.projects)
        .values({ workspaceId, id: pid, name: "Ops", visibility: "sector", sectorId: secId });
      const base = { workspaceId, projectId: pid };
      const [secDoing, secTodo] = await db
        .insert(schema.boardColumns)
        .values([
          { ...base, id: newId("col"), name: "Doing", stage: "in_progress", position: 0 },
          { ...base, id: newId("col"), name: "Todo", stage: "todo", position: 1 },
        ])
        .returning();
      if (!secDoing || !secTodo) throw new Error("missing sector columns");
      const createdBy = { type: "person" as const, id: ana.user.id };
      const [secDel] = await db
        .insert(schema.issues)
        .values([
          { ...base, id: newId("iss"), columnId: secDoing.id, number: 3, title: "Sec del", createdBy },
          { ...base, id: newId("iss"), columnId: secDoing.id, number: 4, title: "Sec hid", createdBy },
        ])
        .returning();
      if (!secDel) throw new Error("missing sector issue");
      await api(ana).ask(secDel.id, agent.id);
      const t = (tool: string, args: Record<string, unknown>) => runTool(tool, args).then((r) => r.content);
      expect(await t("list_issues", { number: 3 })).toContain("#3 Sec del · in_progress");
      expect(await t("list_issues", { number: 4 })).toBe("Issue not found");
      expect(await t("update_issue", { number: 3, status: "todo" })).toBe("Updated issue #3.");
      expect((await api(ana).get(3)).columnId).toBe(secTodo.id);
      await api(ana).update(secDel.id, { delegate: null });
      expect(await t("list_issues", { number: 3 })).toBe("Issue not found");
      // D4: private project rejects agent delegation with 403.
      const deny = (m: string, p: string, b: unknown) =>
        failed(call(ana, workspaceId, m, p, b)).then((r) => r.status);
      expect(
        await deny("PATCH", `/issues/${privIssue.id}`, { delegate: { type: "agent", id: agent.id } }),
      ).toBe(403);
      expect(await deny("POST", `/issues/${privIssue.id}/ask-agent`, { agentId: agent.id })).toBe(403);
    },
    SERVER_TEST_MS,
  );
});
