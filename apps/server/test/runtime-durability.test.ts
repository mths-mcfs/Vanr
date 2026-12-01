// The runtime's admission and the durable effects around a run, with the interleavings forced by barriers (no
// sleeps): two messages for one conversation at once open one run; messages steered while the run ends wait for one
// next run; no next run starts while the server stops; a message steered on the last allowed turn gets its own
// run; a reminder survives a fall before or after its post; a post's resend runs what the first request left undone
// (its search and events, a person's routing); a runner's refusal before it starts counts as not reached.
//
// The forced tests ("forced: ...") run again in CI with the admission taken out of the runtime
// (drop-admission.ts) and must fail there on their outcome (LOCK_OUTCOME_MISMATCH).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { fakeProvider } from "@vanr/engine/models/fake";
import { ModelError, type ModelProvider, type ModelRequest } from "@vanr/engine/models/types";
import { and, eq, inArray } from "drizzle-orm";
import { channelInWorkspace } from "../src/channels";
import { replaceGrants } from "../src/integrations/access";
import { postMessage } from "../src/messages";
import { RunnerCallError } from "../src/runners/hub";
import type { RunningServer } from "../src/server";
import { pairFake } from "./fake-runner";
import { SERVER_TEST_MS, settle, signedIn, startTestServer, waitFor } from "./harness";
import { gate, outcome, wrapQuery } from "./lock-double";
import type { ProtocolRunner } from "./protocol-runner";
import { call, seedAgent, ws } from "./route-calls";
import { type Person, seedWorkspace } from "./seed";

const { runs, messages, messageDispatches, reminders } = schema;

const textOf = (req: ModelRequest) =>
  req.messages.flatMap((m) => m.content.flatMap((c) => (c.type === "text" ? [c.text] : []))).join("\n");

/** The fake model, with every request's text kept and a call held on a marker until the test opens it. */
function heldModel() {
  const fake = fakeProvider();
  const seen: string[] = [];
  const holds = new Map<string, { entered: () => void; opened: Promise<void>; fail?: Error }>();
  const provider: ModelProvider = {
    kind: "fake",
    stream(req) {
      const text = textOf(req);
      seen.push(text);
      const marker = [...holds.keys()].find((m) => text.includes(m));
      const hold = marker ? holds.get(marker) : undefined;
      if (marker) holds.delete(marker);
      return (async function* () {
        if (hold) {
          hold.entered();
          await hold.opened;
          if (hold.fail) throw hold.fail;
        }
        yield* fake.stream(req);
      })();
    },
  };
  /** Holds the next call whose text has `marker`: `entered` resolves once it is held; `fail` is thrown on open. */
  const hold = (marker: string, fail?: Error) => {
    const entered = gate();
    const release = gate();
    holds.set(marker, { entered: entered.open, opened: release.opened, fail });
    return { entered: entered.opened, open: release.open };
  };
  return { provider, seen, hold };
}

/** Watches the server's channel events: `on` sees each one before it goes out. */
function watchHub(server: RunningServer) {
  const hub = server.deps.hub;
  const real = hub.toChannel.bind(hub);
  const listeners = new Set<(event: Record<string, unknown>) => void>();
  hub.toChannel = ((channelId: string, event: Record<string, unknown>, opts?: unknown) => {
    for (const l of listeners) l(event);
    return (real as (c: string, e: unknown, o?: unknown) => void)(channelId, event, opts);
  }) as typeof hub.toChannel;
  const on = (listener: (event: Record<string, unknown>) => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  /** Resolves on the first event that matches. */
  const next = (match: (event: Record<string, unknown>) => boolean) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const off = on((e) => {
        if (match(e)) {
          off();
          resolve(e);
        }
      });
    });
  return { on, next, restore: () => (hub.toChannel = real as typeof hub.toChannel) };
}

// biome-ignore lint/suspicious/noExplicitAny: the doubles wrap drizzle's builders, whatever their type
type Any = any;

/** The server's database with `insert(table)` (or `update(table)`) through `wrap` until `restore`. */
function onWrite(
  server: RunningServer,
  kind: "insert" | "update",
  table: unknown,
  wrap: (q: Any, row: Any) => Any,
) {
  const real = server.deps.db;
  server.deps.db = new Proxy(real, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop !== kind) return typeof value === "function" ? value.bind(target) : value;
      return (t: Any) => {
        const builder = (target as Any)[kind](t);
        if (t !== table) return builder;
        const step = kind === "insert" ? "values" : "set";
        return new Proxy(builder, {
          get(b, p) {
            const v = Reflect.get(b, p, b);
            if (p !== step) return typeof v === "function" ? v.bind(b) : v;
            return (row: Any) => wrap(v.call(b, row), row);
          },
        });
      };
    },
  });
  return () => {
    server.deps.db = real;
  };
}

/**
 * Runs `hold` once, after the first transaction that writes a run's row commits (holding inside it would hold the
 * whole in-memory database).
 */
function afterRunRow(server: RunningServer, hold: () => Promise<void>) {
  const real = server.deps.db;
  let first = true;
  server.deps.db = new Proxy(real, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop !== "transaction") return typeof value === "function" ? value.bind(target) : value;
      return async (fn: (tx: Any) => Promise<unknown>, ...rest: Any[]) => {
        let wroteRun = false;
        const watched = (tx: Any) =>
          new Proxy(tx, {
            get(t, p) {
              const v = Reflect.get(t, p, t);
              if (p !== "insert") return typeof v === "function" ? v.bind(t) : v;
              return (table: unknown) => {
                if (table === runs) wroteRun = true;
                return t.insert(table);
              };
            },
          });
        const out = await (target as Any).transaction((tx: Any) => fn(watched(tx)), ...rest);
        if (wroteRun && first) {
          first = false;
          await hold();
        }
        return out;
      };
    },
  });
  return () => {
    server.deps.db = real;
  };
}

let n = 0;
const email = (who: string) => `${who}${++n}@durability.test`;

async function dmTeam(server: RunningServer) {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, ana, "Durable");
  const lia = await seedAgent(server, workspaceId, ana, `lia${n}`, [general]);
  const dm = (await call(ana, "POST", `${ws(workspaceId)}/dms`, { agentId: lia.id })).body
    .channelId as string;
  const path = `${ws(workspaceId)}/channels/${dm}/messages`;
  const say = (body: string, clientId = newId("c")) => call(ana, "POST", path, { body, clientId });
  return { ana, workspaceId, general, lia, dm, path, say };
}

const dispatchesOf = (server: RunningServer, ids: string[]) =>
  server.deps.db.select().from(messageDispatches).where(inArray(messageDispatches.messageId, ids));

/** The admission's write: it ties an issue session to the run (a phase sync also writes a reason). */
const admits = (row: Any, runId: string) => row.runId === runId && !("reason" in row);

const sessionsOf = (server: RunningServer, issueId: string) =>
  server.deps.db.select().from(schema.issueSessions).where(eq(schema.issueSessions.issueId, issueId));

/** Delegates the issue to the agent and runs `meanwhile` once its request is saved and linked, before routing. */
async function delegateHeld(
  server: RunningServer,
  who: Person,
  path: string,
  agentId: string,
  meanwhile: () => Promise<void>,
) {
  const linked = gate();
  const resume = gate();
  let held = false;
  const restore = onWrite(server, "update", schema.issueSessions, (q, row) => {
    if (held || typeof row.messageId !== "string") return q;
    held = true;
    return wrapQuery(q, async () => {
      linked.open();
      await resume.opened;
    });
  });
  const delegating = call(who, "PATCH", path, { delegate: { type: "agent", id: agentId } });
  try {
    await linked.opened;
    await meanwhile();
  } finally {
    resume.open();
    await delegating;
    restore();
  }
  return delegating;
}

/** `q` with its `returning()` run through `around` (the write itself happens inside). */
const aroundReturning = (q: Any, around: (run: () => Promise<unknown>) => Promise<unknown>) =>
  new Proxy(q, {
    get(target, prop) {
      if (prop !== "where") return Reflect.get(target, prop);
      return (...args: unknown[]) =>
        new Proxy(target.where(...args), {
          get(w, p) {
            if (p !== "returning") return Reflect.get(w, p);
            return (...cols: unknown[]) => around(() => w.returning(...cols));
          },
        });
    },
  });

describe("one conversation, one admission", () => {
  const model = heldModel();
  let server: RunningServer;
  /** The next routing fails right after it routed: the post answers 201 and stays unsettled. */
  let routedThenFails = false;
  beforeAll(async () => {
    server = await startTestServer({
      modelProvider: model.provider,
      runtime: (port) => ({
        ...port,
        async onPersonMessage(input) {
          const fails = routedThenFails;
          routedThenFails = false;
          await port.onPersonMessage(input);
          if (fails) throw new Error("routing fell after it routed");
        },
      }),
    });
  }, SERVER_TEST_MS);
  afterAll(() => server.stop(), SERVER_TEST_MS);

  test(
    "forced: two messages at once for one conversation open one run",
    async () => {
      const { lia, dm, say } = await dmTeam(server);
      const hub = watchHub(server);
      // A holds right after its run row is written (its transaction committed), before its run is on the air; B
      // is let go up to its admission (its `message.routed` goes out right before it), and only then A goes on.
      const held = gate();
      const release = gate();
      let routed = 0;
      const offRouted = hub.on((e) => {
        if (e.type === "message.routed" && ++routed === 2) release.open();
      });
      const restore = afterRunRow(server, async () => {
        held.open();
        await release.opened;
      });
      try {
        const a = say("first, about the order");
        await held.opened;
        const b = say("second, about the order");
        expect([(await a).status, (await b).status]).toEqual([201, 201]);
        await settle(server);
      } finally {
        restore();
        offRouted();
        hub.restore();
        release.open();
      }
      const opened = await server.deps.db
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.agentId, lia.id), eq(runs.channelId, dm)));
      outcome("admission", { runs: opened.length }, { runs: 1 });
    },
    SERVER_TEST_MS,
  );

  test(
    "forced: two messages steered in while the run ends both go to one next run",
    async () => {
      const { dm, say } = await dmTeam(server);
      const hub = watchHub(server);
      const thinking = model.hold("first-of-three");
      const r = await say("first-of-three, please");
      await thinking.entered;
      const [run] = await server.deps.db.select().from(runs).where(eq(runs.sourceMessageId, r.body.id));
      if (!run) throw new Error("no run");
      // M1's steer holds right after it wrote its claim on the run; the run ends meanwhile (its answer posted,
      // `run.idle`), and only then M1 goes on. M2 comes while M1 holds.
      const held = gate();
      const release = gate();
      const restore = onWrite(server, "insert", messageDispatches, (q, row) =>
        row.state === "claimed" && row.runId === run.id
          ? wrapQuery(q, async () => {
              held.open();
              await release.opened;
            })
          : q,
      );
      // The run's end, called once its last write is done: M1 goes on only after the end began (it takes the run
      // out and starts the next one), whether the end waits for M1 or not.
      const runtime = server.runtime;
      const end = runtime["ended"].bind(runtime);
      const endBegan = gate();
      runtime["ended"] = (live) => {
        const out = end(live);
        if (live.runId === run.id) endBegan.open();
        return out;
      };
      let m1: ReturnType<typeof say> | null = null;
      let m2: ReturnType<typeof say> | null = null;
      try {
        m1 = say("second-of-three");
        await held.opened;
        // M2's routing goes out right before its admission: the run ends only once M2 is there.
        const m2Routed = hub.next((e) => e.type === "message.routed");
        m2 = say("third-of-three");
        await m2Routed;
        thinking.open();
        await endBegan.opened;
        release.open();
        expect([(await m1).status, (await m2).status]).toEqual([201, 201]);
        await settle(server);
      } finally {
        restore();
        hub.restore();
        runtime["ended"] = end;
        release.open();
        thinking.open();
      }
      const ids = [(await m1).body.id as string, (await m2).body.id as string];
      const rows = await dispatchesOf(server, ids);
      const next = [...new Set(rows.map((d) => d.runId).filter((id) => id !== run.id))];
      outcome(
        "readmit",
        {
          nextRuns: next.length,
          answered: ids.map((id) => rows.find((d) => d.messageId === id)?.state ?? null),
          sameRun: ids.map((id) => rows.find((d) => d.messageId === id)?.runId === next[0]),
        },
        { nextRuns: 1, answered: ["handled", "handled"], sameRun: [true, true] },
      );
      expect((await server.deps.db.select().from(runs).where(eq(runs.channelId, dm))).length).toBe(2);
    },
    SERVER_TEST_MS,
  );

  test(
    "a message steered on the last allowed turn isn't marked handled with it: the next run answers it",
    async () => {
      const { ana, workspaceId, lia, dm, say } = await dmTeam(server);
      const channel = await channelInWorkspace(server.deps.db, workspaceId, dm);
      if (!channel) throw new Error("no dm");
      const { message } = await postMessage(server.deps, {
        workspaceId,
        channel,
        author: { type: "person", id: ana.user.id },
        body: 'last-turn check [[tool:react {"emoji":"👍"}]]',
        clientId: newId("c"),
      });
      const [trigger] = await server.deps.db.select().from(messages).where(eq(messages.id, message.id));
      if (!trigger) throw new Error("no trigger");
      // One turn, spent on a tool: the message that comes during it is never heard by this run.
      const thinking = model.hold("last-turn check");
      const started = await server.deps.runtime.runFor({
        agent: lia,
        channel,
        trigger,
        limits: { scopes: [], maxTurns: 1, timeoutMs: 60_000 },
      });
      if (!started.ok) throw new Error(`not started: ${started.code}`);
      await thinking.entered;
      let late: Awaited<ReturnType<typeof say>>;
      try {
        late = await say("and one more thing");
      } finally {
        thinking.open();
      }
      await started.done;
      await settle(server);
      const [first] = await server.deps.db.select().from(runs).where(eq(runs.id, started.runId));
      expect(first?.errorCode).toBe("step_limit");
      const [d] = await dispatchesOf(server, [late.body.id]);
      expect([d?.state, d?.status, d?.runId === started.runId]).toEqual(["handled", "answered", false]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a text answer on the last allowed turn finishes the run, and what came in during it gets the next run",
    async () => {
      const { ana, workspaceId, lia, dm, say } = await dmTeam(server);
      const channel = await channelInWorkspace(server.deps.db, workspaceId, dm);
      if (!channel) throw new Error("no dm");
      const { message } = await postMessage(server.deps, {
        workspaceId,
        channel,
        author: { type: "person", id: ana.user.id },
        body: "text-on-the-last-turn",
        clientId: newId("c"),
      });
      const [trigger] = await server.deps.db.select().from(messages).where(eq(messages.id, message.id));
      if (!trigger) throw new Error("no trigger");
      const thinking = model.hold("text-on-the-last-turn");
      const started = await server.deps.runtime.runFor({
        agent: lia,
        channel,
        trigger,
        limits: { scopes: [], maxTurns: 1, timeoutMs: 60_000 },
      });
      if (!started.ok) throw new Error(`not started: ${started.code}`);
      await thinking.entered;
      let late: Awaited<ReturnType<typeof say>>;
      try {
        late = await say("one more while you answer");
      } finally {
        thinking.open();
      }
      await started.done;
      await settle(server);
      const [first] = await server.deps.db.select().from(runs).where(eq(runs.id, started.runId));
      expect([first?.status, first?.errorCode]).toEqual(["done", null]);
      const [d] = await dispatchesOf(server, [late.body.id]);
      expect([d?.state, d?.status, d?.runId === started.runId]).toEqual(["handled", "answered", false]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a run that fails mid-turn leaves the message steered into it to the next run",
    async () => {
      const { say } = await dmTeam(server);
      const thinking = model.hold("fails-mid-turn", new ModelError("network", "upstream 502"));
      const first = await say("fails-mid-turn, please");
      await thinking.entered;
      let late: Awaited<ReturnType<typeof say>>;
      try {
        late = await say("steered before the failure");
      } finally {
        thinking.open();
      }
      await settle(server);
      const [failedRun] = await server.deps.db
        .select()
        .from(runs)
        .where(eq(runs.sourceMessageId, first.body.id));
      expect(failedRun?.status).toBe("failed");
      const [d] = await dispatchesOf(server, [late.body.id]);
      expect([d?.state, d?.status, d?.runId === failedRun?.id]).toEqual(["handled", "answered", false]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a person's stop cancels the message waiting in the run's inbox with the run",
    async () => {
      const { say } = await dmTeam(server);
      const thinking = model.hold("long-job-then-stop");
      const first = await say("long-job-then-stop, please");
      await thinking.entered;
      let also: Awaited<ReturnType<typeof say>>;
      try {
        also = await say("and also this");
        expect((await say("stop")).status).toBe(201);
      } finally {
        thinking.open();
      }
      await settle(server);
      const [stopped] = await server.deps.db
        .select()
        .from(runs)
        .where(eq(runs.sourceMessageId, first.body.id));
      const [d] = await dispatchesOf(server, [also.body.id]);
      const opened = await server.deps.db.select().from(runs).where(eq(runs.sourceMessageId, also.body.id));
      expect([stopped?.status, d?.state, d?.status, d?.runId === stopped?.id, opened.length]).toEqual([
        "canceled",
        "handled",
        "canceled",
        true,
        0,
      ]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a post put off to the next run and sent again is in that run once",
    async () => {
      const { say } = await dmTeam(server);
      const thinking = model.hold("ends-while-put-off");
      await say("ends-while-put-off, please");
      await thinking.entered;
      // The run holds in its end; the next post is put off to the next run, and its settle fails after routing.
      const ending = gate();
      const release = gate();
      const restore = onWrite(server, "update", runs, (q, row) =>
        row.status === "done"
          ? wrapQuery(q, async () => {
              ending.open();
              await release.opened;
            })
          : q,
      );
      let put: Awaited<ReturnType<typeof say>>;
      try {
        thinking.open();
        await ending.opened;
        restore();
        routedThenFails = true;
        put = await say("put-off-once", "put-off");
        expect((await say("put-off-once", "put-off")).status).toBe(200);
      } finally {
        restore();
        release.open();
      }
      await settle(server);
      const opened = await server.deps.db.select().from(runs).where(eq(runs.sourceMessageId, put.body.id));
      const seen = model.seen
        .filter((t) => t.includes("put-off-once"))
        .map((t) => t.split("put-off-once").length - 1);
      expect([opened.length, seen]).toEqual([1, [1]]);
    },
    SERVER_TEST_MS,
  );
  // The admission's write waits while the run's last turn ends with no inbox: after it commits, before, or it fails.
  test.each(["after", "before", "fails"] as const)(
    "an issue request admitted while the run closes (held %s the write) is worked by the next run or ends",
    async (when) => {
      const { ana, workspaceId, lia, dm, say } = await dmTeam(server);
      const channel = await channelInWorkspace(server.deps.db, workspaceId, dm);
      if (!channel) throw new Error("no dm");
      const first = await postMessage(server.deps, {
        workspaceId,
        channel,
        author: { type: "person", id: ana.user.id },
        body: `held-${when}-admission`,
        clientId: newId("c"),
      });
      const [trigger] = await server.deps.db.select().from(messages).where(eq(messages.id, first.message.id));
      if (!trigger) throw new Error("no trigger");
      const thinking = model.hold(`held-${when}-admission`);
      const started = await server.deps.runtime.runFor({
        agent: lia,
        channel,
        trigger,
        limits: { scopes: [], maxTurns: 1, timeoutMs: 60_000 },
      });
      if (!started.ok) throw new Error("run refused");
      await thinking.entered;
      const title = `admitted ${when} closing`;
      const issue = (await call(ana, "POST", `${ws(workspaceId)}/issues`, { title })).body;
      const admitting = gate();
      const release = gate();
      const hold = async () => {
        admitting.open();
        await release.opened;
      };
      const restore = onWrite(server, "update", schema.issueSessions, (q, row) => {
        const held =
          when === "before"
            ? row.state === "active" && row.runId === started.runId
            : admits(row, started.runId);
        if (!held) return q;
        if (when === "after") return wrapQuery(q, hold);
        return aroundReturning(q, async (write) => {
          await hold();
          if (when === "fails") throw new Error("admission write fell");
          return write();
        });
      });
      const asking = call(ana, "POST", `${ws(workspaceId)}/issues/${issue.id}/ask-agent`, {
        agentId: lia.id,
      });
      try {
        await admitting.opened;
        thinking.open();
        await waitFor(async () => (await dispatchesOf(server, [first.message.id]))[0]?.status === "answered");
      } finally {
        release.open();
        thinking.open();
        await asking;
        restore();
      }
      await started.done;
      await settle(server);
      const [session] = await server.deps.db
        .select()
        .from(schema.issueSessions)
        .where(eq(schema.issueSessions.issueId, issue.id));
      const [dispatch] = await dispatchesOf(server, [session?.messageId ?? ""]);
      if (when === "fails") {
        expect([session?.state, dispatch?.state]).toEqual(["error", "handled"]);
        // The failed write admitted nothing: a later run in the DM doesn't read the request either.
        const said = await say("an ordinary DM after the failed admission");
        await waitFor(async () => (await dispatchesOf(server, [said.body.id]))[0]?.state === "handled");
        await settle(server);
        const ordinary = model.seen.find((text) =>
          text.includes("an ordinary DM after the failed admission"),
        );
        expect(ordinary?.includes(title)).toBe(false);
        return;
      }
      expect({
        session: session?.state,
        firstRun: session?.runId === started.runId,
        dispatch: dispatch?.status,
        modelSaw: model.seen.some((text) => text.includes(title)),
      }).toEqual({ session: "complete", firstRun: false, dispatch: "answered", modelSaw: true });
    },
    SERVER_TEST_MS,
  );

  test(
    "an ordinary DM run doesn't read an issue request no run took yet",
    async () => {
      const { ana, workspaceId, lia, say } = await dmTeam(server);
      const title = "capped work not yet taken";
      const issue = (await call(ana, "POST", `${ws(workspaceId)}/issues`, { title, sessionCapUsd: 0.00001 }))
        .body;
      await delegateHeld(server, ana, `${ws(workspaceId)}/issues/${issue.id}`, lia.id, async () => {
        const said = await say("an ordinary DM meanwhile");
        await waitFor(async () => (await dispatchesOf(server, [said.body.id]))[0]?.state === "handled");
      });
      await settle(server);
      expect(model.seen.find((text) => text.includes("an ordinary DM meanwhile"))?.includes(title)).toBe(
        false,
      );
    },
    SERVER_TEST_MS,
  );

  test(
    "an ordinary DM run doesn't read an issue request taken back before any run took it",
    async () => {
      const { ana, workspaceId, lia, say } = await dmTeam(server);
      const title = "capped work taken back";
      const path = `${ws(workspaceId)}/issues`;
      const issue = (await call(ana, "POST", path, { title, sessionCapUsd: 0.00001 })).body;
      await delegateHeld(server, ana, `${path}/${issue.id}`, lia.id, async () => {
        expect((await call(ana, "PATCH", `${path}/${issue.id}`, { delegate: null })).status).toBe(200);
        const said = await say("an ordinary DM after the take-back");
        await waitFor(async () => (await dispatchesOf(server, [said.body.id]))[0]?.state === "handled");
      });
      await settle(server);
      expect({
        session: (await sessionsOf(server, issue.id))[0]?.state,
        sawBrief: model.seen
          .find((text) => text.includes("an ordinary DM after the take-back"))
          ?.includes(title),
      }).toEqual({ session: "canceled", sawBrief: false });
    },
    SERVER_TEST_MS,
  );

  test(
    "an ask or a delegating edit raced by a close or a cancel saves nothing, opens no session and calls no model",
    async () => {
      for (const stage of ["done", "canceled"] as const)
        for (const via of ["ask", "edit"] as const) {
          const { ana, workspaceId, general, lia } = await dmTeam(server);
          const title = `closed while asked, ${stage} by ${via}`;
          const path = `${ws(workspaceId)}/issues`;
          const issue = (await call(ana, "POST", path, { title })).body;
          const cols = (await call(ana, "GET", `${ws(workspaceId)}/issue-columns`)).body.columns as Any[];
          const closing = cols.find((c) => c.stage === stage);
          // The edit replaces a delegate whose session already ran; the ask delegates the first time.
          let asked = lia;
          if (via === "edit") {
            await call(ana, "POST", `${path}/${issue.id}/ask-agent`, { agentId: lia.id });
            await waitFor(async () => (await sessionsOf(server, issue.id))[0]?.state === "complete");
            asked = await seedAgent(server, workspaceId, ana, `rex${n}`, [general]);
          }
          const before = (await call(ana, "GET", `${path}/seq/${issue.number}`)).body;
          // Held right before the edit's transaction, after the route read the issue open.
          const reached = gate();
          const release = gate();
          let held = false;
          const real = server.deps.db;
          server.deps.db = new Proxy(real, {
            get(target, prop) {
              const value = Reflect.get(target, prop, target);
              if (prop !== "transaction") return typeof value === "function" ? value.bind(target) : value;
              return async (fn: Any, ...rest: unknown[]) => {
                if (!held && String(fn).includes("refuseParentCycle")) {
                  held = true;
                  reached.open();
                  await release.opened;
                }
                return value.call(target, fn, ...rest);
              };
            },
          });
          const asking =
            via === "ask"
              ? call(ana, "POST", `${path}/${issue.id}/ask-agent`, { agentId: lia.id })
              : call(ana, "PATCH", `${path}/${issue.id}`, {
                  title: `${title}, renamed`,
                  delegate: { type: "agent", id: asked.id },
                });
          let close = 0;
          try {
            await reached.opened;
            close = (await call(ana, "PATCH", `${path}/${issue.id}`, { columnId: closing.id })).status;
          } finally {
            release.open();
            server.deps.db = real;
          }
          const answer = await asking;
          await settle(server);
          const after = (await call(ana, "GET", `${path}/seq/${issue.number}`)).body;
          const sessions = await sessionsOf(server, issue.id);
          expect({
            close,
            answer: [answer.status, answer.body?.error?.code],
            title: after.title,
            delegate: after.delegate?.id ?? null,
            column: after.columnId,
            opened: sessions.filter((x) => x.agentId === asked.id && x.state !== "complete").length,
            modelSaw: model.seen.some((text) => text.includes(via === "ask" ? title : `${title}, renamed`)),
          }).toEqual({
            close: 200,
            answer: [409, "issue.closed"],
            title: before.title,
            delegate: before.delegate?.id ?? null,
            column: closing.id,
            opened: 0,
            modelSaw: false,
          });
        }
    },
    SERVER_TEST_MS,
  );

  test(
    "a delegation whose agent is archived before routing ends its session",
    async () => {
      const { ana, workspaceId, lia } = await dmTeam(server);
      const issue = (await call(ana, "POST", `${ws(workspaceId)}/issues`, { title: "archived meanwhile" }))
        .body;
      const archive = () => call(ana, "DELETE", `${ws(workspaceId)}/agents/${lia.id}`).then(() => {});
      await delegateHeld(server, ana, `${ws(workspaceId)}/issues/${issue.id}`, lia.id, archive);
      await settle(server);
      expect(["error", "canceled"]).toContain((await sessionsOf(server, issue.id))[0]?.state ?? "");
    },
    SERVER_TEST_MS,
  );

  test(
    "a reply that answers the issue's question is handled even when the question's notice lags",
    async () => {
      const { ana, workspaceId, lia, say } = await dmTeam(server);
      const made = await call(ana, "POST", `${ws(workspaceId)}/issues`, {
        title: 'Pick the date [[tool:ask_user {"question":"Which date?","choices":["Monday","Tuesday"]}]]',
      });
      await call(ana, "POST", `${ws(workspaceId)}/issues/${made.body.id}/ask-agent`, { agentId: lia.id });
      await waitFor(async () => (await sessionsOf(server, made.body.id))[0]?.state === "awaiting_input");
      const [session] = await sessionsOf(server, made.body.id);
      const hub = watchHub(server);
      const idle = hub.next((event) => event.type === "run.idle" && event.runId === session?.runId);
      const notice = gate();
      const release = gate();
      let held = false;
      const restore = onWrite(server, "update", messages, (q, row) => {
        if (held || Object.keys(row).length !== 1 || !row.meta) return q;
        held = true;
        return wrapQuery(q, async () => {
          notice.open();
          await release.opened;
        });
      });
      const replying = say("Tuesday");
      try {
        await notice.opened;
        await idle;
      } finally {
        release.open();
        restore();
        hub.restore();
      }
      const reply = await replying;
      await settle(server);
      const [done] = await sessionsOf(server, made.body.id);
      const [dispatch] = await dispatchesOf(server, [reply.body.id]);
      expect(done?.state).toBe("complete");
      expect(dispatch?.state).toBe("handled");
    },
    SERVER_TEST_MS,
  );
});

describe("a routine's own issue", () => {
  let clock = 0;
  let server: RunningServer;
  beforeAll(async () => {
    server = await startTestServer({ now: () => new Date(Date.now() + clock) });
  }, SERVER_TEST_MS);
  afterAll(() => server.stop(), SERVER_TEST_MS);

  test(
    "an issue a scheduled routine delegates to its agent has the agent as assignee and no requester",
    async () => {
      const { ana, workspaceId, general, lia } = await dmTeam(server);
      await replaceGrants(server.deps.db, workspaceId, lia.id, [{ connectionId: "", scope: "*" }]);
      const routine = await call(ana, "POST", `${ws(workspaceId)}/routines`, {
        active: true,
        agentId: lia.id,
        prompt: '[[tool:create_issue {"title":"Routine issue","assignToMe":true}]]',
        target: { kind: "channel", channelId: general },
        trigger: { kind: "schedule", rule: { freq: "hourly", timezone: "UTC" } },
      });
      expect(routine.status).toBe(201);
      clock += 61 * 60_000;
      await server.runtime.tick();
      await settle(server);
      const [issue] = await server.deps.db
        .select()
        .from(schema.issues)
        .where(and(eq(schema.issues.workspaceId, workspaceId), eq(schema.issues.title, "Routine issue")));
      if (!issue) throw new Error("the routine made no issue");
      const [session] = await sessionsOf(server, issue.id);
      expect(issue.assignee).toEqual({ type: "agent", id: lia.id });
      expect(session?.requestedBy).toBeNull();
    },
    SERVER_TEST_MS,
  );
});

describe("the server stopping", () => {
  test(
    "no next run starts while the server stops: the waiting message's run doesn't go on the air",
    async () => {
      const model = heldModel();
      const server = await startTestServer({ modelProvider: model.provider });
      const hub = watchHub(server);
      const release = gate();
      try {
        const { say } = await dmTeam(server);
        const thinking = model.hold("before-the-stop");
        await say("before-the-stop, please");
        await thinking.entered;
        // The run holds in its end (it is ending: its last turn is past), and a message comes for the next run.
        const ending = gate();
        const restore = onWrite(server, "update", runs, (q, row) =>
          row.status === "done"
            ? wrapQuery(q, async () => {
                ending.open();
                await release.opened;
              })
            : q,
        );
        thinking.open();
        await ending.opened;
        restore();
        const waiting = await say("waits-for-the-next-run");
        expect(waiting.status).toBe(201);
        // The stop begins right when the next run's row and claim are written, before it is on the air.
        let stopping: Promise<void> | null = null;
        const began = gate();
        hub.on((e) => {
          if (e.type !== "message.claimed" || e.messageId !== waiting.body.id) return;
          stopping ??= server.runtime.stop();
          began.open();
        });
        release.open();
        await began.opened;
        await stopping;
        expect(model.seen.some((t) => t.includes("waits-for-the-next-run"))).toBe(false);
        const [next] = await server.deps.db
          .select()
          .from(runs)
          .where(eq(runs.sourceMessageId, waiting.body.id));
        expect(next?.status ?? "none").not.toBe("running");
        expect(next?.status ?? "none").not.toBe("done");
        // What no next run took isn't left claimed by nobody: it is handled as failed with the run that ended.
        const [d] = await dispatchesOf(server, [waiting.body.id]);
        expect([d?.state, d?.status]).toEqual(["handled", "failed"]);
      } finally {
        release.open();
        hub.restore();
        await server.stop();
      }
    },
    SERVER_TEST_MS,
  );
});

describe("durable effects", () => {
  let server: RunningServer;
  let ana: Person;
  let workspaceId = "";
  let general = "";
  /** The next routing fails: before it routes, or right after it opened the run. */
  let routingDown: "before" | "after" | null = null;
  beforeAll(async () => {
    server = await startTestServer({
      runtime: (port) => ({
        ...port,
        async onPersonMessage(input) {
          const down = routingDown;
          routingDown = null;
          if (down === "before") throw new Error("routing down");
          await port.onPersonMessage(input);
          if (down === "after") throw new Error("routing fell after the run opened");
        },
      }),
    });
    ana = await signedIn(server, "Ana", email("ana"));
    ({ workspaceId, general } = await seedWorkspace(server, ana, "Effects"));
  }, SERVER_TEST_MS);
  afterAll(() => server.stop(), SERVER_TEST_MS);

  const reminder = async (text: string) => {
    const id = newId("rem");
    await server.deps.db.insert(reminders).values({
      id,
      workspaceId,
      agentId: null,
      channelId: general,
      text,
      at: new Date(Date.now() - 60_000),
      createdByType: "person",
      createdById: ana.user.id,
    });
    return id;
  };
  const posted = (id: string) =>
    server.deps.db
      .select()
      .from(messages)
      .where(eq(messages.clientId, `reminder:${id}`));
  const statusOf = async (id: string) =>
    (await server.deps.db.select().from(reminders).where(eq(reminders.id, id)))[0]?.status;

  test(
    "a reminder whose post fails is posted by the next sweep; one whose mark fails isn't posted twice",
    async () => {
      const lost = await reminder("call the bakery");
      let restore = onWrite(server, "insert", messages, (q, row) => {
        if (String(row.clientId).startsWith("reminder:")) throw new Error("post failed");
        return q;
      });
      try {
        await expect(server.runtime.tick()).rejects.toThrow("post failed");
      } finally {
        restore();
      }
      expect(await statusOf(lost)).toBe("scheduled");
      await server.runtime.tick();
      expect([(await posted(lost)).length, await statusOf(lost)]).toEqual([1, "sent"]);

      const twice = await reminder("order flour");
      restore = onWrite(server, "update", reminders, () => {
        throw new Error("mark failed");
      });
      try {
        await expect(server.runtime.tick()).rejects.toThrow("mark failed");
      } finally {
        restore();
      }
      expect((await posted(twice)).length).toBe(1);
      await server.runtime.tick();
      expect([(await posted(twice)).length, await statusOf(twice)]).toEqual([1, "sent"]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a post sent again with its clientId runs the effects its first send left undone",
    async () => {
      const channel = await channelInWorkspace(server.deps.db, workspaceId, general);
      if (!channel) throw new Error("no channel");
      const index = server.deps.search;
      const withDb = index.withDb.bind(index);
      let writes = 0;
      index.withDb = (db) => {
        const inner = withDb(db);
        const upsert = inner.upsert.bind(inner);
        inner.upsert = async (source, chunks) => {
          writes++;
          return upsert(source, chunks);
        };
        return inner;
      };
      // The first send falls right after its search write, at its `message.posted`.
      const hub = watchHub(server);
      const events: string[] = [];
      let failed = false;
      hub.on((e) => {
        if (e.type !== "message.posted") return;
        if (!failed) {
          failed = true;
          throw new Error("events down");
        }
        events.push((e.message as { id: string }).id);
      });
      const input = {
        workspaceId,
        channel,
        author: { type: "agent" as const, id: newId("agt") },
        body: "Assignment card: the plan is ready",
        clientId: "card:replay",
      };
      try {
        await expect(postMessage(server.deps, input)).rejects.toThrow("events down");
        const [row] = await server.deps.db
          .select()
          .from(messages)
          .where(eq(messages.clientId, "card:replay"));
        if (!row) throw new Error("the first send didn't write the post");
        expect([row.effectsPending, writes]).toEqual([true, 1]);
        const again = await postMessage(server.deps, input);
        expect([again.created, again.message.id]).toEqual([false, row.id]);
        expect([writes, events.filter((id) => id === row.id).length]).toEqual([2, 1]);
        const replayed = writes;
        const [settled] = await server.deps.db.select().from(messages).where(eq(messages.id, row.id));
        expect(settled?.effectsPending).toBe(false);
        // Settled: a third send runs nothing more.
        await postMessage(server.deps, input);
        expect([writes, events.filter((id) => id === row.id).length]).toEqual([replayed, 1]);
      } finally {
        index.withDb = withDb;
        hub.restore();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "a person's post whose first send failed before its routing is routed by the resend",
    async () => {
      const { lia, say } = await dmTeam(server);
      const hub = watchHub(server);
      let failed = false;
      hub.on((e) => {
        if (e.type === "message.posted" && !failed) {
          failed = true;
          throw new Error("events down");
        }
      });
      try {
        const first = await say("are the croissants ready?", "resend-route");
        expect(first.status).toBe(500);
      } finally {
        hub.restore();
      }
      const again = await say("are the croissants ready?", "resend-route");
      expect(again.status).toBe(200);
      await settle(server);
      const [d] = await dispatchesOf(server, [again.body.id]);
      expect([d?.agentId, d?.state, d?.status]).toEqual([lia.id, "handled", "answered"]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a person's post whose routing failed answers 201 and stays unsettled: the resend routes it",
    async () => {
      const { lia, say } = await dmTeam(server);
      routingDown = "before";
      const first = await say("is the oven on?", "route-down");
      expect(first.status).toBe(201);
      const [row] = await server.deps.db.select().from(messages).where(eq(messages.id, first.body.id));
      expect(row?.effectsPending).toBe(true);
      const again = await say("is the oven on?", "route-down");
      expect(again.status).toBe(200);
      await settle(server);
      const [d] = await dispatchesOf(server, [first.body.id]);
      expect([d?.agentId, d?.state, d?.status]).toEqual([lia.id, "handled", "answered"]);
    },
    SERVER_TEST_MS,
  );

  /** The runs a post opened, and the agent's replies in that conversation. */
  const answersTo = async (messageId: string, channelId: string, agentId: string) => ({
    runs: (await server.deps.db.select().from(runs).where(eq(runs.sourceMessageId, messageId))).length,
    replies: (
      await server.deps.db
        .select()
        .from(messages)
        .where(and(eq(messages.channelId, channelId), eq(messages.authorId, agentId)))
    ).length,
  });

  test(
    "a resend of a post whose routing reached the agent before failing doesn't reach it again",
    async () => {
      const { lia, dm, say } = await dmTeam(server);
      routingDown = "after";
      const first = await say("is the van loaded?", "routed-then-failed");
      expect(first.status).toBe(201);
      await settle(server);
      const again = await say("is the van loaded?", "routed-then-failed");
      expect(again.status).toBe(200);
      await settle(server);
      expect(await answersTo(first.body.id, dm, lia.id)).toEqual({ runs: 1, replies: 1 });
    },
    SERVER_TEST_MS,
  );

  test(
    "a resend of a post routed before its settle mark failed doesn't route it again",
    async () => {
      const { lia, dm, say } = await dmTeam(server);
      let failed = false;
      const restore = onWrite(server, "update", messages, (q, row) => {
        if (row.effectsPending === false && !failed) {
          failed = true;
          throw new Error("mark failed");
        }
        return q;
      });
      let first: Awaited<ReturnType<typeof say>>;
      try {
        first = await say("are the eggs in?", "mark-failed");
      } finally {
        restore();
      }
      expect(first.status).toBe(500);
      await settle(server);
      const again = await say("are the eggs in?", "mark-failed");
      expect(again.status).toBe(200);
      await settle(server);
      expect(await answersTo(first.body.id ?? again.body.id, dm, lia.id)).toEqual({ runs: 1, replies: 1 });
    },
    SERVER_TEST_MS,
  );

  test(
    "a resend of a post answered by a run the boot later found fallen doesn't route it again",
    async () => {
      const { lia, dm, say } = await dmTeam(server);
      let failed = false;
      const restore = onWrite(server, "update", messages, (q, row) => {
        if (row.effectsPending === false && !failed) {
          failed = true;
          throw new Error("mark failed");
        }
        return q;
      });
      try {
        expect((await say("answered then fell", "answered-fell")).status).toBe(500);
      } finally {
        restore();
      }
      await settle(server);
      const [row] = await server.deps.db
        .select()
        .from(messages)
        .where(eq(messages.clientId, "answered-fell"));
      if (!row) throw new Error("no post");
      // The run answered it, went on, and the boot found it fallen.
      await server.deps.db
        .update(runs)
        .set({ status: "failed", errorCode: "interrupted" })
        .where(eq(runs.sourceMessageId, row.id));
      expect((await say("answered then fell", "answered-fell")).status).toBe(200);
      await settle(server);
      expect(await answersTo(row.id, dm, lia.id)).toEqual({ runs: 1, replies: 1 });
    },
    SERVER_TEST_MS,
  );

  test(
    "a runner's refusal before it starts (no slot) didn't reach it; a failure after the start did",
    async () => {
      const open: ProtocolRunner[] = [];
      try {
        const paired = await pairFake(server, ana, workspaceId, {
          open,
          answer: (req) =>
            String(req.args.command).includes("busy")
              ? { ok: false, error: { code: "no_slot", message: "full" } }
              : { ok: false, error: { code: "internal", message: "broke" } },
        });
        const reachedBy = async (command: string) => {
          try {
            await server.deps.runners.call(paired.runnerId, "exec", { command, cwd: null } as never, {});
          } catch (err) {
            if (err instanceof RunnerCallError) return [err.code, err.reached];
            throw err;
          }
          return null;
        };
        expect(await reachedBy("busy")).toEqual(["no_slot", false]);
        expect(await reachedBy("broken")).toEqual(["internal", true]);
      } finally {
        for (const r of open) r.close();
      }
    },
    SERVER_TEST_MS,
  );
});
