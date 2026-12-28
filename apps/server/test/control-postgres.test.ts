// VANR_TEST_DROP_LOCKS=1 removes the locks; CI expects forced tests to fail.
import { describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { eq } from "drizzle-orm";
import postgres from "postgres";
import { channelInWorkspace } from "../src/channels";
import type { AppDeps, WorkspaceMember } from "../src/context";
import { type ActionRow, applyUndo, UNDO_WINDOW_MS } from "../src/control";
import { HttpError } from "../src/http";
import { columnsOf, createIssue, issueById, updateIssue } from "../src/issues";
import { postMessage } from "../src/messages";
import { deliverDue } from "../src/outbox";
import type { RunningServer } from "../src/server";
import { signedIn, startTestServer } from "./harness";
import { forcedPair, instrumented, outcome } from "./lock-double";
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "./postgres";
import { swapPrincipal } from "./principal";
import { memberOf, seedWorkspace } from "./seed";

const onPostgres = (name: string) => (TEST_POSTGRES_URL ? name : `${name} (skipped: ${NO_POSTGRES})`);
const N = 10;
const { reversibleActions, messages, outbox } = schema;

interface Ctx {
  workspaceId: string;
  general: string;
  agentId: string;
  carla: WorkspaceMember;
  betoId: string;
}

async function withServer(
  prefix: string,
  run: (server: RunningServer, admin: postgres.Sql, ctx: Ctx) => Promise<void>,
) {
  const url = await testDatabaseUrl(prefix);
  const server = await startTestServer({ env: { DATABASE_URL: url } });
  const admin = postgres(url, { max: 1, onnotice: () => {} });
  try {
    const tag = prefix.replaceAll("_", "-");
    const ana = await signedIn(server, "Ana", `ana@${tag}.test`);
    const { workspaceId, general } = await seedWorkspace(server, ana, "Undo");
    const beto = await memberOf(server, workspaceId, "Beto", `beto@${tag}.test`);
    const carla = await memberOf(server, workspaceId, "Carla", `carla@${tag}.test`);
    const agentId = newId("agt");
    await swapPrincipal(server.deps.db, {
      id: agentId,
      workspaceId,
      name: "Lia",
      handle: "lia",
      model: "claude-haiku-5-5",
      ownerUserId: beto.user.id,
      appearance: { color: "blue", eyes: "dot", adornment: "none" },
    });
    await columnsOf(server.deps.db, workspaceId);
    await run(server, admin, {
      workspaceId,
      general,
      agentId,
      carla: { workspaceId, userId: carla.user.id, role: "member", handle: "carla" },
      betoId: beto.user.id,
    });
  } finally {
    await server.stop();
    await admin.end({ timeout: 5 });
  }
}

const withDb = (deps: AppDeps, hooks: Parameters<typeof instrumented>[1]): AppDeps => ({
  ...deps,
  db: instrumented(deps.db, hooks),
});

async function seedAction(
  server: RunningServer,
  ctx: Ctx,
  kind: string,
  target: { type: string; id: string },
  params: Record<string, unknown> = {},
  revertibleUntil = new Date(Date.now() + UNDO_WINDOW_MS),
): Promise<ActionRow> {
  const [row] = await server.deps.db
    .insert(reversibleActions)
    .values({
      id: newId("act"),
      workspaceId: ctx.workspaceId,
      agentId: ctx.agentId,
      requesterUserId: ctx.carla.userId,
      kind,
      target,
      params,
      revertibleUntil,
    })
    .returning();
  if (!row) throw new Error("no action");
  return row;
}

async function agentPost(server: RunningServer, ctx: Ctx, text: string) {
  const channel = await channelInWorkspace(server.deps.db, ctx.workspaceId, ctx.general);
  if (!channel) throw new Error("no channel");
  const { message } = await postMessage(server.deps, {
    workspaceId: ctx.workspaceId,
    channel,
    author: { type: "agent", id: ctx.agentId },
    body: text,
    clientId: null,
  });
  return message;
}

const undoing = (deps: AppDeps, me: WorkspaceMember, row: ActionRow) =>
  applyUndo(deps, me, row, "undo").then(
    () => "ok",
    (err: unknown) => {
      if (err instanceof HttpError) return err.code;
      throw err;
    },
  );

async function queuedPost(server: RunningServer, ctx: Ctx, text: string, sendAt: Date) {
  const id = newId("out");
  await server.deps.db.insert(outbox).values({
    id,
    workspaceId: ctx.workspaceId,
    agentId: ctx.agentId,
    runId: null,
    kind: "post",
    payload: { channelId: ctx.general, text, clientId: newId("c") },
    sendAt,
  });
  const action = await seedAction(server, ctx, "message_posted", { type: "outbox", id }, { outboxId: id });
  return { id, text, action };
}

const SEND_UNDO_ENDS: Record<string, unknown[]> = {
  canceled: ["ok", "canceled", [], true],
  retracted: ["ok", "sent", [true], true],
  late: ["action.changed_since", "sent", [false], false],
};

async function undoAgainstSend(
  server: RunningServer,
  item: Awaited<ReturnType<typeof queuedPost>>,
  result: string | undefined,
) {
  const { db } = server.deps;
  const [row] = await db.select().from(outbox).where(eq(outbox.id, item.id));
  const posted = await db.select().from(messages).where(eq(messages.body, item.text));
  const [action] = await db.select().from(reversibleActions).where(eq(reversibleActions.id, item.action.id));
  const end = [
    result,
    row?.status,
    posted.map((m) => m.meta.retracted !== undefined),
    action?.revertedAt != null,
  ];
  expect(Object.values(SEND_UNDO_ENDS)).toContainEqual(end);
  return Object.entries(SEND_UNDO_ENDS).find(([, want]) => Bun.deepEquals(want, end))?.[0];
}

async function renamed(server: RunningServer, ctx: Ctx, i: number) {
  const agent = { type: "agent" as const, id: ctx.agentId };
  const issue = await createIssue(server.deps, {
    workspaceId: ctx.workspaceId,
    title: `Draft ${i}`,
    author: agent,
  });
  await updateIssue(server.deps, issue, { title: `Agent ${i}` }, agent);
  const action = await seedAction(
    server,
    ctx,
    "issue_edited",
    { type: "issue", id: issue.id },
    {
      previous: { title: `Draft ${i}` },
      change: { title: `Agent ${i}` },
    },
  );
  return { issue, action };
}

describe.skipIf(!TEST_POSTGRES_URL)(onPostgres("undo at the same time on Postgres"), () => {
  test("N undos of one action at once: one undoes, the others find it undone", async () => {
    await withServer("undo_n", async (server, _admin, ctx) => {
      const posted = await agentPost(server, ctx, "Posted once");
      const action = await seedAction(server, ctx, "message_posted", { type: "message", id: posted.id });
      const results = await Promise.all(
        Array.from({ length: N }, () => undoing(server.deps, ctx.carla, action)),
      );
      expect(results.filter((r) => r === "ok").length).toBe(1);
      expect(results.filter((r) => r === "action.already_undone").length).toBe(N - 1);
    });
  }, 60_000);

  test("undo against a person's edit of the same issue, N times: the person's title always stays", async () => {
    await withServer("undo_edit", async (server, _admin, ctx) => {
      const person = { type: "person" as const, id: ctx.betoId };
      for (let i = 0; i < N; i++) {
        const { issue, action } = await renamed(server, ctx, i);
        const [undo] = await Promise.all([
          undoing(server.deps, ctx.carla, action),
          updateIssue(server.deps, issue, { title: `Beto ${i}` }, person),
        ]);
        expect(["ok", "action.changed_since"]).toContain(undo);
        expect((await issueById(server.deps.db, ctx.workspaceId, issue.id)).title).toBe(`Beto ${i}`);
      }
    });
  }, 60_000);

  test("undo against the send at the deadline, N times: an ok undo never leaves the post showing", async () => {
    await withServer("undo_send", async (server, _admin, ctx) => {
      const sendAt = new Date(Date.now() + 60_000);
      const items = [];
      for (let i = 0; i < N; i++) items.push(await queuedPost(server, ctx, `post ${i}`, sendAt));
      const sweep = { ...server.deps, now: () => sendAt };
      const [results] = await Promise.all([
        Promise.all(items.map((it) => undoing(server.deps, ctx.carla, it.action))),
        deliverDue(sweep),
        deliverDue(sweep),
      ]);
      for (const [i, it] of items.entries()) await undoAgainstSend(server, it, results[i]);
    });
  }, 60_000);

  test("undo once the sweep posted and moved the receipt to the message: ok, and the post is retracted", async () => {
    await withServer("undo_after_send", async (server, _admin, ctx) => {
      const sendAt = new Date(Date.now() + 60_000);
      const item = await queuedPost(server, ctx, "Too late to cancel", sendAt);
      expect(await deliverDue({ ...server.deps, now: () => sendAt })).toBe(1);
      const result = await undoing(server.deps, ctx.carla, item.action);
      expect(await undoAgainstSend(server, item, result)).toBe("retracted");
    });
  }, 60_000);

  test("forced: the second undo of one action waits on its row lock and finds it undone", async () => {
    await withServer("undo_twice", async (server, admin, ctx) => {
      const posted = await agentPost(server, ctx, "Retract me");
      const action = await seedAction(server, ctx, "message_posted", { type: "message", id: posted.id });
      const run = await forcedPair(admin, "undo-twice", "select", (side, hooks) =>
        undoing(withDb(server.deps, hooks), ctx.carla, action).then((r) => `${side}:${r}`),
      );
      expect(run.aPids[0]).not.toBe(run.bPids[0]);
      outcome("undo-twice", [run.a, run.b], ["A:ok", "B:action.already_undone"]);
    });
  }, 60_000);

  test("forced: an undo against a person's edit waits on the issue's lock and declines after it", async () => {
    await withServer("undo_vs_edit", async (server, admin, ctx) => {
      const { issue, action } = await renamed(server, ctx, 0);
      const person = { type: "person" as const, id: ctx.betoId };
      const run = await forcedPair(
        admin,
        "undo-vs-edit",
        "select",
        (side, hooks) =>
          side === "A"
            ? updateIssue(withDb(server.deps, hooks), issue, { title: "Beto's" }, person).then(
                () => "A:edited",
              )
            : undoing(withDb(server.deps, hooks), ctx.carla, action).then((r) => `B:${r}`),
        { bKind: "update" },
      );
      expect(run.aPids[0]).not.toBe(run.bPids[0]);
      const title = (await issueById(server.deps.db, ctx.workspaceId, issue.id)).title;
      outcome("undo-vs-edit", [run.a, run.b, title], ["A:edited", "B:action.changed_since", "Beto's"]);
    });
  }, 60_000);

  test("forced: the send at the deadline waits on the undo's lock of the queued item and finds it canceled", async () => {
    await withServer("undo_vs_send", async (server, admin, ctx) => {
      const sendAt = new Date(Date.now() + 60_000);
      const { id, action } = await queuedPost(server, ctx, "Flash sale", sendAt);
      const run = await forcedPair(
        admin,
        "undo-vs-send",
        "select",
        (side, hooks) =>
          side === "A"
            ? undoing(withDb(server.deps, hooks), ctx.carla, action).then((r) => `A:${r}`)
            : instrumented(server.deps.db, hooks)
                .transaction((tx) => deliverDue({ ...server.deps, db: tx, now: () => sendAt }))
                .then((sent) => `B:${sent}`),
        { match: 'select "id" from "outbox"', bKind: "update", bMatch: 'update "outbox"' },
      );
      expect(run.aPids[0]).not.toBe(run.bPids[0]);
      const [row] = await server.deps.db.select().from(outbox).where(eq(outbox.id, id));
      const posted = await server.deps.db.select().from(messages).where(eq(messages.body, "Flash sale"));
      outcome("undo-vs-send", [run.a, run.b, row?.status, posted.length], ["A:ok", "B:0", "canceled", 0]);
    });
  }, 60_000);
});
