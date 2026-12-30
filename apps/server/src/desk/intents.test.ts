import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { ProcessLaunchInput, ProcessLaunchPort, ProcessLaunchResult } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import type { ModelRequest } from "@vanr/engine/models/types";
import { and, asc, eq, sql } from "drizzle-orm";
import { type ScriptedDesk, scriptedDesk, seedDeskSector } from "../../test/desk-kit";
import { deskWorld, rawConversation } from "../../test/desk-runtime-scenarios";
import { SERVER_TEST_MS, settle, startTestServer, waitFor } from "../../test/harness";
import { call } from "../../test/route-calls";
import { memberOf } from "../../test/seed";
import { type BusEvent, toBusEvent } from "../events/bus";
import { HttpError } from "../http";
import { bindDeskRuntime, resetDeskRuntimeForTest, saveDeskOutcome } from "../integrations/desk-compiler";
import { finishRun } from "../processes/motor-read";
import type { RunningServer } from "../server";
import { DEFAULT_DESK_PROCESS_REPLY, loadDeskReplyToMap } from "./context";
import {
  configureDeskIntentLimitsForTest,
  createDeskIntentInTx,
  DeskIntentClaimedError,
  handleDeskProcessRequested,
  handleDeskProcessRunTerminal,
} from "./intents";
import { DESK_INTENT_FAILED_SLA_MS } from "./notify";
import { deskOutcomes } from "./outcomes";

const {
  deskIntents,
  deskTurns,
  domainEvents,
  externalBridges,
  externalConversations,
  externalMessages,
  notifications,
  processes,
  processRuns,
  processVersions,
  sectorMembers,
} = schema;

let clock = new Date("2026-12-29T15:00:00Z");
let server: RunningServer;
let model: ScriptedDesk;

const okFetch: typeof fetch = Object.assign(async () => Response.json({ ok: true }), {
  preconnect: () => {},
});

beforeAll(async () => {
  server = await startTestServer({
    now: () => clock,
    fetchExternal: okFetch,
    env: { ALLOW_PRIVATE_NETWORKS: "true", ALLOW_PLAINTEXT_INTEGRATIONS: "true" },
  });
  model = scriptedDesk();
  bindDeskRuntime(server.deps, { model: model.port });
}, SERVER_TEST_MS);

afterAll(async () => {
  resetDeskRuntimeForTest(server.deps);
  await server.stop();
}, SERVER_TEST_MS);

beforeEach(() => {
  clock = new Date("2026-12-29T15:00:00Z");
});

type World = Awaited<ReturnType<typeof deskWorld>>;

async function publishIntake(world: World) {
  const { db } = server.deps;
  await db.insert(processVersions).values({
    id: newId("pver"),
    workspaceId: world.workspaceId,
    processId: world.intakeId,
    n: 1,
    spec: {
      version: 1,
      name: "Trial signup",
      triggers: [{ kind: "manual" }],
      entry: "wait",
      steps: [{ id: "wait", title: "Wait", kind: "wait_duration", config: { durationMs: 3_600_000 } }],
      edges: [],
    },
    specHash: "0",
    author: { type: "person", id: world.admin.user.id },
  });
  await db.update(processes).set({ version: 1 }).where(eq(processes.id, world.intakeId));
}

const intentsOf = (world: World, cid?: string) =>
  server.deps.db
    .select()
    .from(deskIntents)
    .where(
      and(
        eq(deskIntents.workspaceId, world.workspaceId),
        ...(cid ? [eq(deskIntents.conversationId, cid)] : []),
      ),
    )
    .orderBy(asc(deskIntents.createdAt), asc(deskIntents.id));

const runsOf = (world: World) =>
  server.deps.db
    .select()
    .from(processRuns)
    .where(and(eq(processRuns.workspaceId, world.workspaceId), eq(processRuns.processId, world.intakeId)))
    .orderBy(asc(processRuns.createdAt), asc(processRuns.id));

const notificationsOf = (world: World, userId?: string) =>
  server.deps.db
    .select()
    .from(notifications)
    .where(
      and(
        eq(notifications.workspaceId, world.workspaceId),
        ...(userId ? [eq(notifications.userId, userId)] : []),
      ),
    )
    .orderBy(asc(notifications.createdAt), asc(notifications.id));

const eventOf = async (world: World, type: string) => {
  const [row] = await world.events(type);
  if (!row) throw new Error(`missing event ${type}`);
  return toBusEvent(row);
};

function requestText(req: ModelRequest): string {
  const first = req.messages[0]?.content.find((c) => c.type === "text");
  return first?.type === "text" ? first.text : "";
}

function conversationSection(req: ModelRequest): string {
  return /<conversation>\n([\s\S]*?)\n<\/conversation>/.exec(requestText(req))?.[1] ?? "";
}

async function seedPendingRun(
  world: World,
  status: "running" | "succeeded" | "failed" | "canceled",
  extra?: {
    errorCode?: string | null;
    error?: string | null;
    dedupeKey?: string | null;
    sourceEventId?: string | null;
    input?: Record<string, unknown>;
  },
) {
  const id = newId("prun");
  const [run] = await server.deps.db
    .insert(processRuns)
    .values({
      id,
      workspaceId: world.workspaceId,
      sectorId: world.sectorId,
      processId: world.intakeId,
      version: 1,
      status,
      trigger: "desk",
      workflowId: `proc:${id}`,
      dedupeKey: extra?.dedupeKey ?? null,
      sourceEventId: extra?.sourceEventId ?? null,
      input: extra?.input ?? {},
      errorCode: extra?.errorCode ?? null,
      error: extra?.error ?? null,
      ...(status === "running" ? {} : { finishedAt: clock }),
    })
    .returning();
  if (!run) throw new Error("failed to insert process run");
  return run;
}

async function seedIntentWithEvent(
  world: World,
  opts?: {
    cid?: string;
    summary?: string;
    fields?: Record<string, string>;
    destinationEpoch?: number;
    bindingRevision?: number;
    createdAt?: Date;
    id?: string;
    withTurn?: boolean;
  },
) {
  const bridge = await world.bridgeRow();
  if (!bridge) throw new Error("missing bridge");
  const cid = opts?.cid ?? (await rawConversation(server, world, ["Start trial"])).cid;
  const epoch = opts?.destinationEpoch ?? bridge.destinationEpoch;
  const bindingRevision = opts?.bindingRevision ?? bridge.version;
  let turnId: string | null = null;
  if (opts?.withTurn) {
    turnId = newId("dtn");
    await server.deps.db.insert(deskTurns).values({
      id: turnId,
      workspaceId: world.workspaceId,
      bridgeId: world.bridgeId,
      destinationEpoch: epoch,
      conversationId: cid,
      automationGeneration: 1,
      firstInboundSeq: 1,
      lastInboundSeq: 1,
      wantedSeq: 1,
      status: "done",
      availableAt: clock,
      maxWaitAt: new Date(clock.getTime() + 60_000),
      autoReplyDeadlineAt: new Date(clock.getTime() + 120_000),
    });
  }
  const summary = opts?.summary ?? "Wants a trial";
  const fields = opts?.fields ?? { plan: "pro" };
  const intent = await server.deps.db.transaction((tx) =>
    createDeskIntentInTx(tx as unknown as typeof server.deps.db, {
      workspaceId: world.workspaceId,
      sectorId: world.sectorId,
      bridgeId: world.bridgeId,
      conversationId: cid,
      turnId,
      processId: world.intakeId,
      destinationEpoch: epoch,
      bindingRevision,
      summary,
      fields,
    }),
  );
  let stored = intent;
  if (opts?.createdAt) {
    const [updated] = await server.deps.db
      .update(deskIntents)
      .set({ createdAt: opts.createdAt, updatedAt: opts.createdAt })
      .where(eq(deskIntents.id, intent.id))
      .returning();
    if (updated) stored = updated;
  }
  const event: BusEvent = {
    id: opts?.id ?? newId("dev"),
    workspaceId: world.workspaceId,
    sectorId: world.sectorId,
    type: "desk.process_requested",
    subjectKind: "desk_conversation",
    subjectId: cid,
    actor: null,
    untrusted: true,
    source: `desk:${world.bridgeId}`,
    payload: {
      bridgeId: world.bridgeId,
      conversationId: cid,
      intentId: stored.id,
      turnId,
      destinationEpoch: epoch,
      bindingRevision,
      bridgeVersion: bindingRevision,
      processId: world.intakeId,
      summary,
      fields,
      leadFields: {},
    },
    occurredAt: clock.toISOString(),
    attempt: 1,
    dedupeKey: null,
  };
  return { cid, bridge, intent: stored, event, turnId };
}

function convInput(cid: string, bridgeId: string, destinationEpoch: number, bindingRevision: number) {
  return {
    id: cid,
    bridgeId,
    destinationEpoch,
    bindingRevision,
    contactName: "Maria",
    contactHandle: "5511900000001",
  };
}

function recordingLauncher(fn: (input: ProcessLaunchInput) => Promise<ProcessLaunchResult>) {
  const calls: ProcessLaunchInput[] = [];
  const launcher: ProcessLaunchPort = {
    async launch(input) {
      calls.push(input);
      return fn(input);
    },
  };
  return { calls, launcher };
}

describe("desk intents durable engine", () => {
  test(
    "commit persists requested intent with fixed reply template or default, ignoring LLM free text",
    async () => {
      const templated = await deskWorld(server, model, {
        intake: true,
        deskConfig: { processReplyTemplate: "Recebemos seu pedido de teste." },
      });
      const raw = await rawConversation(server, templated, ["Quero testar"]);
      const turnId = newId("dtn");
      const leaseUntil = new Date(Date.now() + 60_000);
      await server.deps.db.insert(deskTurns).values({
        id: turnId,
        workspaceId: templated.workspaceId,
        bridgeId: templated.bridgeId,
        destinationEpoch: raw.snap.epoch,
        conversationId: raw.cid,
        automationGeneration: 1,
        firstInboundSeq: 1,
        lastInboundSeq: 1,
        wantedSeq: 1,
        claimedSeq: 1,
        claimToken: "tok_1",
        leaseUntil,
        status: "running",
        availableAt: clock,
        maxWaitAt: leaseUntil,
        autoReplyDeadlineAt: leaseUntil,
      });
      const saved = await saveDeskOutcome(server.deps, {
        snap: raw.snap,
        out: raw.out,
        batch: raw.rows,
        result: {
          outcome: {
            kind: "triggered_process",
            process: "intake",
            summary: "Trial requested",
            fields: { plan: "team" },
            text: "Confirmado e ativado!",
          },
          leadFields: {},
        },
        processIds: new Map([["intake", templated.intakeId]]),
        turn: {
          turnId,
          claimToken: "tok_1",
          claimedSeq: 1,
          automationGeneration: 1,
          quietMs: 0,
        },
      });
      expect(saved.kind).toBe("saved");
      const [intent] = await intentsOf(templated, raw.cid);
      expect(intent).toMatchObject({
        workspaceId: templated.workspaceId,
        sectorId: templated.sectorId,
        bridgeId: templated.bridgeId,
        conversationId: raw.cid,
        turnId,
        processId: templated.intakeId,
        destinationEpoch: raw.snap.epoch,
        bindingRevision: raw.snap.version,
        status: "requested",
        summary: "Trial requested",
        fieldsJson: { plan: "team" },
        processRunId: null,
        rejectionReason: null,
        errorCode: null,
        notifiedAt: null,
        completedAt: null,
      });
      const out = await templated.outbound(raw.cid);
      expect(out.map((m) => m.body)).toEqual(["Recebemos seu pedido de teste."]);
      expect(out[0]?.body).not.toContain("Confirmado e ativado!");

      const defaultWorld = await deskWorld(server, model, { intake: true });
      const rawDefault = await rawConversation(server, defaultWorld, ["Quero testar"]);
      const savedDefault = await saveDeskOutcome(server.deps, {
        snap: rawDefault.snap,
        out: rawDefault.out,
        batch: rawDefault.rows,
        result: {
          outcome: {
            kind: "triggered_process",
            process: "intake",
            summary: "Trial default",
            fields: { plan: "starter" },
            text: "Ignorado pelo sistema!",
          },
          leadFields: {},
        },
        processIds: new Map([["intake", defaultWorld.intakeId]]),
      });
      expect(savedDefault.kind).toBe("saved");
      const [defaultIntent] = await intentsOf(defaultWorld, rawDefault.cid);
      expect(defaultIntent).toMatchObject({
        status: "requested",
        turnId: null,
        destinationEpoch: rawDefault.snap.epoch,
        bindingRevision: rawDefault.snap.version,
        summary: "Trial default",
        fieldsJson: { plan: "starter" },
      });
      const defaultOut = await defaultWorld.outbound(rawDefault.cid);
      expect(defaultOut.map((m) => m.body)).toEqual([DEFAULT_DESK_PROCESS_REPLY]);
      expect(defaultOut[0]?.body).not.toContain("Ignorado pelo sistema!");
    },
    SERVER_TEST_MS,
  );

  test(
    "full happy lifecycle transitions requested -> started -> completed with zero failure notifications and no duplicate reply",
    async () => {
      const world = await deskWorld(server, model, {
        intake: true,
        deskConfig: { processReplyTemplate: "Seu pedido foi encaminhado." },
      });
      await publishIntake(world);
      const res = await world.post("[[process:Wants a trial]] [[reply:Ja liberei seu acesso!]]");
      const cid = res.body.conversationId as string;
      await settle(server);
      await waitFor(async () => (await runsOf(world)).length > 0);
      await waitFor(async () => (await intentsOf(world, cid))[0]?.status === "started");

      const bridge = await world.bridgeRow();
      const [run] = await runsOf(world);
      const [startedIntent] = await intentsOf(world, cid);
      const event = await eventOf(world, "desk.process_requested");
      if (!run || !startedIntent || !bridge) throw new Error("expected run, intent and bridge");

      expect(event.payload).toMatchObject({
        intentId: startedIntent.id,
        turnId: startedIntent.turnId,
        destinationEpoch: bridge.destinationEpoch,
        bindingRevision: bridge.version,
        processId: world.intakeId,
      });
      expect(startedIntent).toMatchObject({
        status: "started",
        processRunId: run.id,
        destinationEpoch: bridge.destinationEpoch,
        bindingRevision: bridge.version,
        summary: "Wants a trial",
        fieldsJson: { plan: "pro" },
        completedAt: null,
        notifiedAt: null,
      });
      expect(startedIntent.turnId).not.toBeNull();
      expect((await world.outbound(cid)).map((m) => m.body)).toEqual(["Seu pedido foi encaminhado."]);

      expect(await finishRun(server.deps, run, "succeeded")).toBe(true);
      await waitFor(async () => (await intentsOf(world, cid))[0]?.status === "completed");
      await settle(server);

      const [completedIntent] = await intentsOf(world, cid);
      expect(completedIntent).toMatchObject({
        id: startedIntent.id,
        status: "completed",
        processRunId: run.id,
        rejectionReason: null,
        errorCode: null,
        notifiedAt: null,
      });
      expect(completedIntent?.completedAt).not.toBeNull();
      expect(await notificationsOf(world)).toHaveLength(0);
      expect((await world.outbound(cid)).map((m) => m.body)).toEqual(["Seu pedido foi encaminhado."]);
    },
    SERVER_TEST_MS,
  );

  test(
    "process.run_failed and process.run_canceled transition started -> failed and notify authorized person once",
    async () => {
      const world = await deskWorld(server, model, { intake: true });
      await publishIntake(world);
      const lead = await memberOf(server, world.workspaceId, "Lead", `lead.${world.tag}@desk-intents.test`);
      await server.deps.db.insert(sectorMembers).values({
        workspaceId: world.workspaceId,
        sectorId: world.sectorId,
        userId: lead.user.id,
        role: "lead",
      });

      const posted = await world.post("[[process:Trial run fails]]");
      const cid = posted.body.conversationId as string;
      await settle(server);
      await waitFor(async () => (await intentsOf(world, cid))[0]?.status === "started");
      const [intent] = await intentsOf(world, cid);
      const [run] = await runsOf(world);
      if (!intent || !run) throw new Error("expected intent and run");

      expect(
        await finishRun(server.deps, run, "failed", {
          errorCode: "step_boom",
          error: "CRM rejected payload",
        }),
      ).toBe(true);
      await waitFor(async () => {
        const row = (await intentsOf(world, cid))[0];
        return row?.status === "failed" && row.notifiedAt !== null;
      });

      const [failed] = await intentsOf(world, cid);
      expect(failed).toMatchObject({
        status: "failed",
        errorCode: "step_boom",
      });
      expect(failed?.completedAt).not.toBeNull();
      expect(failed?.notifiedAt).not.toBeNull();

      const notices = await notificationsOf(world, lead.user.id);
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({
        kind: "desk_handoff",
        tab: "action_needed",
        critical: true,
        count: 1,
        groupKey: `desk_handoff:${cid}`,
        remindAt: new Date(clock.getTime() + DESK_INTENT_FAILED_SLA_MS),
        latest: { title: "Trial signup (failed)", text: "step_boom: CRM rejected payload" },
      });
      expect(notices[0]?.source.counted).toContain(`desk_intent:${intent.id}`);

      const [failedEvRow] = await server.deps.db
        .select()
        .from(domainEvents)
        .where(
          and(
            eq(domainEvents.workspaceId, world.workspaceId),
            eq(domainEvents.type, "process.run_failed"),
            eq(domainEvents.subjectId, run.id),
          ),
        );
      if (!failedEvRow) throw new Error("missing process.run_failed event");
      const sub = deskOutcomes(
        server.deps,
        recordingLauncher(async () => ({ ok: false, reason: "not_found" })).launcher,
      );
      await sub.handle(toBusEvent(failedEvRow));
      await sub.handle(toBusEvent(failedEvRow));
      const noticesAfterReplay = await notificationsOf(world, lead.user.id);
      expect(noticesAfterReplay).toHaveLength(1);
      expect(noticesAfterReplay[0]?.count).toBe(1);

      const assignee = await memberOf(
        server,
        world.workspaceId,
        "Agent",
        `agent.${world.tag}@desk-intents.test`,
      );
      await world.joinSector(assignee);
      const cancelSeed = await seedIntentWithEvent(world, { summary: "Canceled run" });
      await server.deps.db
        .update(externalConversations)
        .set({ assignedUserId: assignee.user.id })
        .where(eq(externalConversations.id, cancelSeed.cid));
      const canceledRun = await seedPendingRun(world, "running");
      await server.deps.db
        .update(deskIntents)
        .set({ status: "started", processRunId: canceledRun.id })
        .where(eq(deskIntents.id, cancelSeed.intent.id));
      expect(await finishRun(server.deps, canceledRun, "canceled")).toBe(true);
      await waitFor(async () => {
        const row = (await intentsOf(world, cancelSeed.cid))[0];
        return row?.status === "failed" && row.notifiedAt !== null;
      });
      const [canceledIntent] = await intentsOf(world, cancelSeed.cid);
      expect(canceledIntent).toMatchObject({
        status: "failed",
        errorCode: "process_canceled",
      });
      expect(canceledIntent?.completedAt).not.toBeNull();
      expect(canceledIntent?.notifiedAt).not.toBeNull();
      const assigneeNotices = await notificationsOf(world, assignee.user.id);
      expect(assigneeNotices).toHaveLength(1);
      expect(assigneeNotices[0]?.source.counted).toContain(`desk_intent:${cancelSeed.intent.id}`);
      expect(assigneeNotices[0]?.latest).toEqual({
        title: "Trial signup (failed)",
        text: "process_canceled: Canceled run",
      });
      expect(await notificationsOf(world, lead.user.id)).toHaveLength(1);

      const customCancelSeed = await seedIntentWithEvent(world, { summary: "Paused cancel" });
      const customCanceledRun = await seedPendingRun(world, "running");
      await server.deps.db
        .update(deskIntents)
        .set({ status: "started", processRunId: customCanceledRun.id })
        .where(eq(deskIntents.id, customCancelSeed.intent.id));
      expect(
        await finishRun(server.deps, customCanceledRun, "canceled", {
          errorCode: "sector_paused",
          error: "Sector was paused",
        }),
      ).toBe(true);
      await waitFor(async () => (await intentsOf(world, customCancelSeed.cid))[0]?.status === "failed");
      expect((await intentsOf(world, customCancelSeed.cid))[0]?.errorCode).toBe("sector_paused");
    },
    SERVER_TEST_MS,
  );

  test(
    "reconciles immediately if process_runs row is already failed or succeeded before linking processRunId",
    async () => {
      const world = await deskWorld(server, model, { intake: true });
      await publishIntake(world);

      const failedSeed = await seedIntentWithEvent(world, { summary: "Fast fail" });
      const alreadyFailedRun = await seedPendingRun(world, "failed", {
        errorCode: "fast_fail",
        error: "Died before link",
      });
      const failLauncher = recordingLauncher(async () => ({
        ok: true,
        duplicate: false,
        run: alreadyFailedRun,
      }));
      await handleDeskProcessRequested(
        server.deps,
        failLauncher.launcher,
        failedSeed.event,
        convInput(
          failedSeed.cid,
          world.bridgeId,
          failedSeed.bridge.destinationEpoch,
          failedSeed.bridge.version,
        ),
      );
      const [failedIntent] = await intentsOf(world, failedSeed.cid);
      expect(failedIntent).toMatchObject({
        status: "failed",
        processRunId: alreadyFailedRun.id,
        errorCode: "fast_fail",
      });
      expect(failedIntent?.completedAt).not.toBeNull();
      expect(failedIntent?.notifiedAt).not.toBeNull();
      const adminNotices = await notificationsOf(world, world.admin.user.id);
      expect(adminNotices).toHaveLength(1);
      expect(adminNotices[0]?.source.counted).toContain(`desk_intent:${failedSeed.intent.id}`);
      expect(adminNotices[0]?.latest).toEqual({
        title: "Trial signup (failed)",
        text: "fast_fail: Died before link",
      });

      const okSeed = await seedIntentWithEvent(world, { summary: "Fast succeed" });
      const alreadySucceededRun = await seedPendingRun(world, "succeeded");
      const okLauncher = recordingLauncher(async () => ({
        ok: true,
        duplicate: false,
        run: alreadySucceededRun,
      }));
      await handleDeskProcessRequested(
        server.deps,
        okLauncher.launcher,
        okSeed.event,
        convInput(okSeed.cid, world.bridgeId, okSeed.bridge.destinationEpoch, okSeed.bridge.version),
      );
      const [completedIntent] = await intentsOf(world, okSeed.cid);
      expect(completedIntent).toMatchObject({
        status: "completed",
        processRunId: alreadySucceededRun.id,
        errorCode: null,
        notifiedAt: null,
      });
      expect(completedIntent?.completedAt).not.toBeNull();
      expect(await notificationsOf(world, world.admin.user.id)).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "rejects every intake_skipped reason and HttpError 400 with rejectionReason, completedAt, notifiedAt, and 1x notification",
    async () => {
      const skipReasons = [
        "not_published",
        "process_paused",
        "sector_paused",
        "budget",
        "not_found",
      ] as const;

      for (const reason of skipReasons) {
        const world = await deskWorld(server, model, { intake: true });
        await publishIntake(world);
        const seed = await seedIntentWithEvent(world, { summary: `Skip ${reason}` });
        const { calls, launcher } = recordingLauncher(async () => ({ ok: false, reason }));
        await handleDeskProcessRequested(
          server.deps,
          launcher,
          seed.event,
          convInput(seed.cid, world.bridgeId, seed.bridge.destinationEpoch, seed.bridge.version),
        );
        expect(calls).toHaveLength(1);
        const [intent] = await intentsOf(world, seed.cid);
        expect(intent).toMatchObject({
          status: "rejected",
          rejectionReason: reason,
          errorCode: reason,
          processRunId: null,
        });
        expect(intent?.completedAt).not.toBeNull();
        expect(intent?.notifiedAt).not.toBeNull();
        const notices = await notificationsOf(world, world.admin.user.id);
        expect(notices).toHaveLength(1);
        expect(notices[0]?.count).toBe(1);
        expect(notices[0]?.source.counted).toContain(`desk_intent:${seed.intent.id}`);
        expect(notices[0]?.latest).toEqual({
          title: "Trial signup (rejected)",
          text: `${reason}: Skip ${reason}`,
        });

        await handleDeskProcessRequested(
          server.deps,
          launcher,
          seed.event,
          convInput(seed.cid, world.bridgeId, seed.bridge.destinationEpoch, seed.bridge.version),
        );
        expect(calls).toHaveLength(1);
        expect(await notificationsOf(world, world.admin.user.id)).toHaveLength(1);
        expect((await notificationsOf(world, world.admin.user.id))[0]?.count).toBe(1);
      }

      const world = await deskWorld(server, model, { intake: true });
      await publishIntake(world);
      const seed = await seedIntentWithEvent(world, { summary: "Bad launch input" });
      const { calls, launcher } = recordingLauncher(async () => {
        throw new HttpError(400, "invalid_input", "Missing field email");
      });
      await handleDeskProcessRequested(
        server.deps,
        launcher,
        seed.event,
        convInput(seed.cid, world.bridgeId, seed.bridge.destinationEpoch, seed.bridge.version),
      );
      expect(calls).toHaveLength(1);
      const [rejected] = await intentsOf(world, seed.cid);
      expect(rejected).toMatchObject({
        status: "rejected",
        rejectionReason: "invalid_input",
        errorCode: "invalid_input",
      });
      expect(rejected?.completedAt).not.toBeNull();
      expect(rejected?.notifiedAt).not.toBeNull();
      const notices = await notificationsOf(world, world.admin.user.id);
      expect(notices).toHaveLength(1);
      expect(notices[0]?.source.counted).toContain(`desk_intent:${seed.intent.id}`);
    },
    SERVER_TEST_MS,
  );

  test(
    "rejects epoch mismatch, binding revision mismatch, rebound (null and another sector), paused bridge, and withdrawn tool with 1x notification",
    async () => {
      const epochWorld = await deskWorld(server, model, { intake: true });
      await publishIntake(epochWorld);
      const epochSeed = await seedIntentWithEvent(epochWorld, { summary: "Stale epoch" });
      await server.deps.db
        .update(externalBridges)
        .set({ destinationEpoch: epochSeed.bridge.destinationEpoch + 1 })
        .where(eq(externalBridges.id, epochWorld.bridgeId));
      const noLaunch = recordingLauncher(async () => ({ ok: false, reason: "not_found" }));
      await handleDeskProcessRequested(
        server.deps,
        noLaunch.launcher,
        epochSeed.event,
        convInput(
          epochSeed.cid,
          epochWorld.bridgeId,
          epochSeed.bridge.destinationEpoch,
          epochSeed.bridge.version,
        ),
      );
      expect(noLaunch.calls).toHaveLength(0);
      expect((await intentsOf(epochWorld, epochSeed.cid))[0]).toMatchObject({
        status: "rejected",
        rejectionReason: "destination_epoch_mismatch",
      });
      expect((await intentsOf(epochWorld, epochSeed.cid))[0]?.notifiedAt).not.toBeNull();
      expect(await notificationsOf(epochWorld, epochWorld.admin.user.id)).toHaveLength(1);

      const revWorld = await deskWorld(server, model, { intake: true });
      await publishIntake(revWorld);
      const revSeed = await seedIntentWithEvent(revWorld, { summary: "Stale binding" });
      expect((await revWorld.patch({ deskConfig: { debounceMs: 500 } })).status).toBe(200);
      await handleDeskProcessRequested(
        server.deps,
        noLaunch.launcher,
        revSeed.event,
        convInput(revSeed.cid, revWorld.bridgeId, revSeed.bridge.destinationEpoch, revSeed.bridge.version),
      );
      expect(noLaunch.calls).toHaveLength(0);
      expect((await intentsOf(revWorld, revSeed.cid))[0]).toMatchObject({
        status: "rejected",
        rejectionReason: "binding_revision_mismatch",
      });
      expect((await intentsOf(revWorld, revSeed.cid))[0]?.notifiedAt).not.toBeNull();
      expect(await notificationsOf(revWorld, revWorld.admin.user.id)).toHaveLength(1);

      const unboundWorld = await deskWorld(server, model, { intake: true });
      await publishIntake(unboundWorld);
      const unboundSeed = await seedIntentWithEvent(unboundWorld, { summary: "Bridge unbound" });
      expect((await unboundWorld.patch({ sectorId: null })).status).toBe(200);
      await handleDeskProcessRequested(
        server.deps,
        noLaunch.launcher,
        unboundSeed.event,
        convInput(
          unboundSeed.cid,
          unboundWorld.bridgeId,
          unboundSeed.bridge.destinationEpoch,
          unboundSeed.bridge.version,
        ),
      );
      expect(noLaunch.calls).toHaveLength(0);
      expect((await intentsOf(unboundWorld, unboundSeed.cid))[0]).toMatchObject({
        status: "rejected",
        rejectionReason: "rebound",
      });
      expect((await intentsOf(unboundWorld, unboundSeed.cid))[0]?.notifiedAt).not.toBeNull();
      const unboundNotices = await notificationsOf(unboundWorld, unboundWorld.admin.user.id);
      expect(unboundNotices).toHaveLength(1);
      expect(unboundNotices[0]?.source.counted).toContain(`desk_intent:${unboundSeed.intent.id}`);

      const movedWorld = await deskWorld(server, model, { intake: true });
      await publishIntake(movedWorld);
      const movedSeed = await seedIntentWithEvent(movedWorld, { summary: "Bridge moved" });
      const sectorB = await seedDeskSector(server, movedWorld.workspaceId, { name: "Support" });
      const leadB = await memberOf(
        server,
        movedWorld.workspaceId,
        "Lead B",
        `leadb.${movedWorld.tag}@desk-intents.test`,
      );
      await server.deps.db.insert(sectorMembers).values({
        workspaceId: movedWorld.workspaceId,
        sectorId: sectorB,
        userId: leadB.user.id,
        role: "lead",
      });
      expect((await movedWorld.patch({ sectorId: sectorB, intakeProcessId: null })).status).toBe(200);
      await handleDeskProcessRequested(
        server.deps,
        noLaunch.launcher,
        movedSeed.event,
        convInput(
          movedSeed.cid,
          movedWorld.bridgeId,
          movedSeed.bridge.destinationEpoch,
          movedSeed.bridge.version,
        ),
      );
      expect(noLaunch.calls).toHaveLength(0);
      expect((await intentsOf(movedWorld, movedSeed.cid))[0]).toMatchObject({
        status: "rejected",
        rejectionReason: "rebound",
      });
      expect((await intentsOf(movedWorld, movedSeed.cid))[0]?.notifiedAt).not.toBeNull();
      const leadBNotices = await notificationsOf(movedWorld, leadB.user.id);
      expect(leadBNotices).toHaveLength(1);
      expect(leadBNotices[0]?.source.counted).toContain(`desk_intent:${movedSeed.intent.id}`);

      const pausedWorld = await deskWorld(server, model, { intake: true });
      await publishIntake(pausedWorld);
      expect((await pausedWorld.patch({ enabled: false })).status).toBe(200);
      const pausedSeed = await seedIntentWithEvent(pausedWorld, { summary: "Paused bridge" });
      await handleDeskProcessRequested(
        server.deps,
        noLaunch.launcher,
        pausedSeed.event,
        convInput(
          pausedSeed.cid,
          pausedWorld.bridgeId,
          pausedSeed.bridge.destinationEpoch,
          pausedSeed.bridge.version,
        ),
      );
      expect(noLaunch.calls).toHaveLength(0);
      expect((await intentsOf(pausedWorld, pausedSeed.cid))[0]).toMatchObject({
        status: "rejected",
        rejectionReason: "bridge_paused",
      });
      expect((await intentsOf(pausedWorld, pausedSeed.cid))[0]?.notifiedAt).not.toBeNull();
      expect(await notificationsOf(pausedWorld, pausedWorld.admin.user.id)).toHaveLength(1);

      const toolWorld = await deskWorld(server, model, { intake: true });
      await publishIntake(toolWorld);
      expect((await toolWorld.patch({ deskConfig: { tools: ["save_lead_field"] } })).status).toBe(200);
      const toolSeed = await seedIntentWithEvent(toolWorld, { summary: "Withdrawn tool" });
      await handleDeskProcessRequested(
        server.deps,
        noLaunch.launcher,
        toolSeed.event,
        convInput(
          toolSeed.cid,
          toolWorld.bridgeId,
          toolSeed.bridge.destinationEpoch,
          toolSeed.bridge.version,
        ),
      );
      expect(noLaunch.calls).toHaveLength(0);
      expect((await intentsOf(toolWorld, toolSeed.cid))[0]).toMatchObject({
        status: "rejected",
        rejectionReason: "tool_withdrawn",
      });
      expect((await intentsOf(toolWorld, toolSeed.cid))[0]?.notifiedAt).not.toBeNull();
      expect(await notificationsOf(toolWorld, toolWorld.admin.user.id)).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "rejects duplicate active intents for both concurrent requested rows and requested while started, launching only once",
    async () => {
      const world = await deskWorld(server, model, { intake: true });
      await publishIntake(world);
      const cid = (await rawConversation(server, world, ["Trial please"])).cid;
      const t1 = new Date("2026-12-29T15:00:00Z");
      const t2 = new Date("2026-12-29T15:00:01Z");
      const first = await seedIntentWithEvent(world, { cid, summary: "First", createdAt: t1 });
      const second = await seedIntentWithEvent(world, { cid, summary: "Second", createdAt: t2 });
      const run = await seedPendingRun(world, "running");
      const { calls, launcher } = recordingLauncher(async () => ({ ok: true, duplicate: false, run }));

      await Promise.all([
        handleDeskProcessRequested(
          server.deps,
          launcher,
          first.event,
          convInput(cid, world.bridgeId, first.bridge.destinationEpoch, first.bridge.version),
        ),
        handleDeskProcessRequested(
          server.deps,
          launcher,
          second.event,
          convInput(cid, world.bridgeId, second.bridge.destinationEpoch, second.bridge.version),
        ),
      ]);
      expect(calls).toHaveLength(1);
      const rows = await intentsOf(world, cid);
      expect(rows.find((r) => r.id === first.intent.id)).toMatchObject({
        status: "started",
        processRunId: run.id,
      });
      const dup = rows.find((r) => r.id === second.intent.id);
      expect(dup).toMatchObject({
        status: "rejected",
        rejectionReason: "duplicate_active_intent",
        processRunId: null,
      });
      expect(dup?.completedAt).not.toBeNull();
      expect(dup?.notifiedAt).not.toBeNull();
      expect(await notificationsOf(world, world.admin.user.id)).toHaveLength(1);

      const third = await seedIntentWithEvent(world, {
        cid,
        summary: "Third while started",
        createdAt: new Date("2026-12-29T15:00:02Z"),
      });
      await handleDeskProcessRequested(
        server.deps,
        launcher,
        third.event,
        convInput(cid, world.bridgeId, third.bridge.destinationEpoch, third.bridge.version),
      );
      expect(calls).toHaveLength(1);
      const dupStarted = (await intentsOf(world, cid)).find((r) => r.id === third.intent.id);
      expect(dupStarted).toMatchObject({
        status: "rejected",
        rejectionReason: "duplicate_active_intent",
      });
      expect(dupStarted?.notifiedAt).not.toBeNull();
      const adminNotices = await notificationsOf(world, world.admin.user.id);
      expect(adminNotices).toHaveLength(1);
      expect(adminNotices[0]?.count).toBe(2);
      expect(adminNotices[0]?.source.counted).toContain(`desk_intent:${second.intent.id}`);
      expect(adminNotices[0]?.source.counted).toContain(`desk_intent:${third.intent.id}`);

      await handleDeskProcessRequested(
        server.deps,
        launcher,
        third.event,
        convInput(cid, world.bridgeId, third.bridge.destinationEpoch, third.bridge.version),
      );
      expect(calls).toHaveLength(1);
      expect((await notificationsOf(world, world.admin.user.id))[0]?.count).toBe(2);
    },
    SERVER_TEST_MS,
  );

  test(
    "turn 2 exposes process_intents and withdraws trigger_sector_process while active, then restores the tool after terminal status",
    async () => {
      const requestedWorld = await deskWorld(server, model, { intake: true });
      await publishIntake(requestedWorld);
      expect((await requestedWorld.patch({ autoReplyEnabled: false })).status).toBe(200);
      const reqSeed = await requestedWorld.post("Initial ping", "req-init");
      const reqCid = reqSeed.body.conversationId as string;
      await seedIntentWithEvent(requestedWorld, { cid: reqCid, summary: "Pending review" });
      expect((await requestedWorld.patch({ autoReplyEnabled: true })).status).toBe(200);
      const reqBefore = requestedWorld.asked().length;
      await requestedWorld.post("[[reply:Checking status]]", "req-turn2");
      await settle(server);
      const reqTurn2 = requestedWorld.asked()[reqBefore];
      if (!reqTurn2) throw new Error("missing turn 2 request for requested intent");
      expect(requestText(reqTurn2)).toContain(
        "process_intents: Trial signup: requested (Pending review) (active — do not trigger this process again)",
      );
      expect(reqTurn2.tools.map((t) => t.name)).not.toContain("trigger_sector_process");

      const lifecycleWorld = await deskWorld(server, model, { intake: true });
      await publishIntake(lifecycleWorld);
      const turn1 = await lifecycleWorld.post("[[process:Wants onboarding]]");
      const cid = turn1.body.conversationId as string;
      await settle(server);
      await waitFor(async () => (await intentsOf(lifecycleWorld, cid))[0]?.status === "started");

      const startedBefore = lifecycleWorld.asked().length;
      await lifecycleWorld.post("[[reply:Still working]]", "started-turn2");
      await settle(server);
      const startedTurn2 = lifecycleWorld.asked()[startedBefore];
      if (!startedTurn2) throw new Error("missing turn 2 request for started intent");
      expect(requestText(startedTurn2)).toContain(
        "process_intents: Trial signup: started (Wants onboarding) (active — do not trigger this process again)",
      );
      expect(startedTurn2.tools.map((t) => t.name)).not.toContain("trigger_sector_process");

      const [run] = await runsOf(lifecycleWorld);
      if (!run) throw new Error("missing run");
      expect(await finishRun(server.deps, run, "succeeded")).toBe(true);
      await waitFor(async () => (await intentsOf(lifecycleWorld, cid))[0]?.status === "completed");

      const completedBefore = lifecycleWorld.asked().length;
      await lifecycleWorld.post("[[reply:All done]]", "completed-turn3");
      await settle(server);
      const completedTurn3 = lifecycleWorld.asked()[completedBefore];
      if (!completedTurn3) throw new Error("missing turn 3 request for completed intent");
      expect(requestText(completedTurn3)).toContain(
        "process_intents: Trial signup: completed (Wants onboarding)",
      );
      expect(requestText(completedTurn3)).not.toContain("active — do not trigger this process again");
      expect(completedTurn3.tools.map((t) => t.name)).toContain("trigger_sector_process");

      const rejectedWorld = await deskWorld(server, model, { intake: true });
      await publishIntake(rejectedWorld);
      expect((await rejectedWorld.patch({ autoReplyEnabled: false })).status).toBe(200);
      const rejInit = await rejectedWorld.post("Hi", "rej-init");
      const rejCid = rejInit.body.conversationId as string;
      const rejSeed = await seedIntentWithEvent(rejectedWorld, { cid: rejCid, summary: "Try again" });
      await server.deps.db
        .update(deskIntents)
        .set({
          status: "rejected",
          rejectionReason: "process_paused",
          errorCode: "process_paused",
          completedAt: clock,
        })
        .where(eq(deskIntents.id, rejSeed.intent.id));
      expect((await rejectedWorld.patch({ autoReplyEnabled: true })).status).toBe(200);
      const rejBefore = rejectedWorld.asked().length;
      await rejectedWorld.post("[[reply:Retrying]]", "rej-turn2");
      await settle(server);
      const rejTurn2 = rejectedWorld.asked()[rejBefore];
      if (!rejTurn2) throw new Error("missing turn 2 request for rejected intent");
      expect(requestText(rejTurn2)).toContain(
        "process_intents: Trial signup: rejected (Try again, reason=process_paused)",
      );
      expect(rejTurn2.tools.map((t) => t.name)).toContain("trigger_sector_process");

      const failedWorld = await deskWorld(server, model, { intake: true });
      await publishIntake(failedWorld);
      expect((await failedWorld.patch({ autoReplyEnabled: false })).status).toBe(200);
      const failInit = await failedWorld.post("Hi", "fail-init");
      const failCid = failInit.body.conversationId as string;
      const failSeed = await seedIntentWithEvent(failedWorld, { cid: failCid, summary: "Broken run" });
      await server.deps.db
        .update(deskIntents)
        .set({
          status: "failed",
          errorCode: "step_timeout",
          completedAt: clock,
        })
        .where(eq(deskIntents.id, failSeed.intent.id));
      expect((await failedWorld.patch({ autoReplyEnabled: true })).status).toBe(200);
      const failBefore = failedWorld.asked().length;
      await failedWorld.post("[[reply:Sorry]]", "fail-turn2");
      await settle(server);
      const failTurn2 = failedWorld.asked()[failBefore];
      if (!failTurn2) throw new Error("missing turn 2 request for failed intent");
      expect(requestText(failTurn2)).toContain(
        "process_intents: Trial signup: failed (Broken run, error=step_timeout)",
      );
      expect(failTurn2.tools.map((t) => t.name)).toContain("trigger_sector_process");
    },
    SERVER_TEST_MS,
  );

  test(
    "filters failed, revoked, ambiguous outbound and internal notes from history, stage, and reply-to context",
    async () => {
      const world = await deskWorld(server, model);
      const first = await world.post("INBOUND_ELIGIBLE_MSG [[reply:Seed reply]]", "hist-seed-1");
      const cid = first.body.conversationId as string;
      const firstMsgId = first.body.messageId as string;
      await settle(server);
      const bridge = await world.bridgeRow();
      if (!bridge) throw new Error("missing bridge");

      const base = clock.getTime() - 120_000;
      const mkMsg = (
        offset: number,
        direction: "outbound" | "internal_note",
        deliveryStatus: "sent" | "delivered" | "read" | "failed" | "revoked" | "ambiguous" | "internal",
        body: string,
      ) => ({
        id: newId("ems"),
        workspaceId: world.workspaceId,
        conversationId: cid,
        bridgeId: world.bridgeId,
        destinationEpoch: bridge.destinationEpoch,
        direction,
        senderType: direction === "internal_note" ? ("person" as const) : ("agent" as const),
        body,
        deliveryStatus,
        createdAt: new Date(base + offset * 1_000),
        updatedAt: new Date(base + offset * 1_000),
      });

      const seeded = [
        mkMsg(1, "outbound", "sent", "OUTBOUND_SENT_MSG"),
        mkMsg(2, "outbound", "delivered", "OUTBOUND_DELIVERED_MSG"),
        mkMsg(3, "outbound", "read", "OUTBOUND_READ_MSG"),
        mkMsg(4, "outbound", "failed", "OUTBOUND_FAILED_MSG"),
        mkMsg(5, "outbound", "revoked", "OUTBOUND_REVOKED_MSG"),
        mkMsg(6, "outbound", "ambiguous", "OUTBOUND_AMBIGUOUS_MSG"),
        mkMsg(7, "internal_note", "internal", "INTERNAL_NOTE_SECRET"),
      ];
      await server.deps.db.insert(externalMessages).values(seeded);

      const before = world.asked().length;
      await world.post("[[reply:Filtered answer]]", "hist-turn-2");
      await settle(server);
      const req = world.asked()[before];
      if (!req) throw new Error("missing filtered history request");
      const conv = conversationSection(req);
      expect(conv).toContain("INBOUND_ELIGIBLE_MSG");
      expect(conv).toContain("OUTBOUND_SENT_MSG");
      expect(conv).toContain("OUTBOUND_DELIVERED_MSG");
      expect(conv).toContain("OUTBOUND_READ_MSG");
      expect(conv).not.toContain("OUTBOUND_FAILED_MSG");
      expect(conv).not.toContain("OUTBOUND_REVOKED_MSG");
      expect(conv).not.toContain("OUTBOUND_AMBIGUOUS_MSG");
      expect(conv).not.toContain("INTERNAL_NOTE_SECRET");
      expect(requestText(req)).toContain("Funnel stage: discovery.");

      const replyRefs = [
        { id: "reply_inbound", replyToMessageId: firstMsgId },
        ...seeded.map((m, idx) => ({ id: `reply_ref_${idx}`, replyToMessageId: m.id })),
      ];
      const replyMap = await loadDeskReplyToMap(server.deps.db, world.workspaceId, cid, replyRefs);
      expect(replyMap.get("reply_inbound")?.from).toBe("customer");
      expect(replyMap.get("reply_inbound")?.excerpt).toContain("INBOUND_ELIGIBLE_MSG");
      expect(replyMap.get("reply_ref_0")).toEqual({ from: "support", excerpt: "OUTBOUND_SENT_MSG" });
      expect(replyMap.get("reply_ref_1")).toEqual({ from: "support", excerpt: "OUTBOUND_DELIVERED_MSG" });
      expect(replyMap.get("reply_ref_2")).toEqual({ from: "support", excerpt: "OUTBOUND_READ_MSG" });
      expect(replyMap.has("reply_ref_3")).toBe(false);
      expect(replyMap.has("reply_ref_4")).toBe(false);
      expect(replyMap.has("reply_ref_5")).toBe(false);
      expect(replyMap.has("reply_ref_6")).toBe(false);

      const stageWorld = await deskWorld(server, model);
      expect((await stageWorld.patch({ autoReplyEnabled: false })).status).toBe(200);
      const stageInit = await stageWorld.post("STAGE_INIT_INBOUND", "stage-seed-1");
      const stageCid = stageInit.body.conversationId as string;
      const stageBridge = await stageWorld.bridgeRow();
      if (!stageBridge) throw new Error("missing stage bridge");
      await server.deps.db.insert(externalMessages).values([
        {
          id: newId("ems"),
          workspaceId: stageWorld.workspaceId,
          conversationId: stageCid,
          bridgeId: stageWorld.bridgeId,
          destinationEpoch: stageBridge.destinationEpoch,
          direction: "inbound",
          senderType: "contact",
          body: "STAGE_INBOUND_VISIBLE",
          deliveryStatus: "received",
          admissionStatus: null,
          createdAt: new Date(base),
          updatedAt: new Date(base),
        },
        {
          id: newId("ems"),
          workspaceId: stageWorld.workspaceId,
          conversationId: stageCid,
          bridgeId: stageWorld.bridgeId,
          destinationEpoch: stageBridge.destinationEpoch,
          direction: "outbound",
          senderType: "agent",
          body: "STAGE_FAILED",
          deliveryStatus: "failed",
          createdAt: new Date(base + 1_000),
          updatedAt: new Date(base + 1_000),
        },
        {
          id: newId("ems"),
          workspaceId: stageWorld.workspaceId,
          conversationId: stageCid,
          bridgeId: stageWorld.bridgeId,
          destinationEpoch: stageBridge.destinationEpoch,
          direction: "outbound",
          senderType: "agent",
          body: "STAGE_REVOKED",
          deliveryStatus: "revoked",
          createdAt: new Date(base + 2_000),
          updatedAt: new Date(base + 2_000),
        },
        {
          id: newId("ems"),
          workspaceId: stageWorld.workspaceId,
          conversationId: stageCid,
          bridgeId: stageWorld.bridgeId,
          destinationEpoch: stageBridge.destinationEpoch,
          direction: "outbound",
          senderType: "agent",
          body: "STAGE_AMBIGUOUS",
          deliveryStatus: "ambiguous",
          createdAt: new Date(base + 3_000),
          updatedAt: new Date(base + 3_000),
        },
        {
          id: newId("ems"),
          workspaceId: stageWorld.workspaceId,
          conversationId: stageCid,
          bridgeId: stageWorld.bridgeId,
          destinationEpoch: stageBridge.destinationEpoch,
          direction: "internal_note",
          senderType: "person",
          body: "STAGE_NOTE",
          deliveryStatus: "internal",
          createdAt: new Date(base + 4_000),
          updatedAt: new Date(base + 4_000),
        },
      ]);
      expect((await stageWorld.patch({ autoReplyEnabled: true })).status).toBe(200);
      const stageBefore = stageWorld.asked().length;
      await stageWorld.post("[[reply:First real answer]]", "stage-turn-2");
      await settle(server);
      const stageReq = stageWorld.asked()[stageBefore];
      if (!stageReq) throw new Error("missing stage request");
      const stageConv = conversationSection(stageReq);
      expect(stageConv).toContain("STAGE_INBOUND_VISIBLE");
      expect(stageConv).not.toContain("STAGE_FAILED");
      expect(stageConv).not.toContain("STAGE_REVOKED");
      expect(stageConv).not.toContain("STAGE_AMBIGUOUS");
      expect(stageConv).not.toContain("STAGE_NOTE");
      expect(requestText(stageReq)).toContain("Funnel stage: greeting.");
      expect(requestText(stageReq)).not.toContain("Funnel stage: discovery.");

      const patchCheck = await call(
        stageWorld.admin,
        "GET",
        `${stageWorld.w}/desk/conversations/${stageCid}`,
      );
      expect(patchCheck.status).toBe(200);
    },
    SERVER_TEST_MS,
  );

  test(
    "recovers started intent whose run already failed on redelivery and links out-of-order terminal events for requested intents",
    async () => {
      const world = await deskWorld(server, model, { intake: true });
      await publishIntake(world);
      const noLaunch = recordingLauncher(async () => ({ ok: false, reason: "not_found" }));

      const crashSeed = await seedIntentWithEvent(world, { summary: "Crashed before reconcile" });
      const crashedRun = await seedPendingRun(world, "failed", {
        errorCode: "crash_mid_reconcile",
        error: "Lost before reconcile",
      });
      await server.deps.db
        .update(deskIntents)
        .set({ status: "started", processRunId: crashedRun.id })
        .where(eq(deskIntents.id, crashSeed.intent.id));

      await handleDeskProcessRequested(
        server.deps,
        noLaunch.launcher,
        crashSeed.event,
        convInput(crashSeed.cid, world.bridgeId, crashSeed.bridge.destinationEpoch, crashSeed.bridge.version),
      );
      expect(noLaunch.calls).toHaveLength(0);
      const [reconciled] = await intentsOf(world, crashSeed.cid);
      expect(reconciled).toMatchObject({
        status: "failed",
        processRunId: crashedRun.id,
        errorCode: "crash_mid_reconcile",
      });
      expect(reconciled?.completedAt).not.toBeNull();
      expect(reconciled?.notifiedAt).not.toBeNull();
      expect(await notificationsOf(world, world.admin.user.id)).toHaveLength(1);

      await handleDeskProcessRequested(
        server.deps,
        noLaunch.launcher,
        crashSeed.event,
        convInput(crashSeed.cid, world.bridgeId, crashSeed.bridge.destinationEpoch, crashSeed.bridge.version),
      );
      expect((await notificationsOf(world, world.admin.user.id))[0]?.count).toBe(1);

      const earlyFailSeed = await seedIntentWithEvent(world, { summary: "Terminal arrived while requested" });
      const earlyFailedRun = await seedPendingRun(world, "failed", {
        errorCode: "early_fail",
        error: "Failed before link",
        input: { intentId: `  ${earlyFailSeed.intent.id}  ` },
      });
      const failTerminalEvent: BusEvent = {
        id: newId("dev"),
        workspaceId: world.workspaceId,
        sectorId: world.sectorId,
        type: "process.run_failed",
        subjectKind: "process_run",
        subjectId: earlyFailedRun.id,
        actor: null,
        untrusted: false,
        source: "process",
        payload: { processRunId: earlyFailedRun.id },
        occurredAt: clock.toISOString(),
        attempt: 1,
        dedupeKey: null,
      };
      await handleDeskProcessRunTerminal(server.deps, failTerminalEvent);
      const [earlyFailed] = await intentsOf(world, earlyFailSeed.cid);
      expect(earlyFailed).toMatchObject({
        status: "failed",
        processRunId: earlyFailedRun.id,
        errorCode: "early_fail",
      });
      expect(earlyFailed?.completedAt).not.toBeNull();
      expect(earlyFailed?.notifiedAt).not.toBeNull();
      const earlyFailNotice = (await notificationsOf(world, world.admin.user.id)).find(
        (n) => n.groupKey === `desk_handoff:${earlyFailSeed.cid}`,
      );
      expect(earlyFailNotice?.source.counted).toContain(`desk_intent:${earlyFailSeed.intent.id}`);

      await handleDeskProcessRunTerminal(server.deps, failTerminalEvent);
      expect(
        (await notificationsOf(world, world.admin.user.id)).find(
          (n) => n.groupKey === `desk_handoff:${earlyFailSeed.cid}`,
        )?.count,
      ).toBe(1);

      const earlyOkSeed = await seedIntentWithEvent(world, { summary: "Succeeded while requested" });
      const earlyOkRun = await seedPendingRun(world, "succeeded", {
        input: { intentId: earlyOkSeed.intent.id },
      });
      await handleDeskProcessRunTerminal(server.deps, {
        ...failTerminalEvent,
        id: newId("dev"),
        type: "process.run_completed",
        subjectId: earlyOkRun.id,
        payload: { processRunId: earlyOkRun.id },
      });
      const [earlyOk] = await intentsOf(world, earlyOkSeed.cid);
      expect(earlyOk).toMatchObject({
        status: "completed",
        processRunId: earlyOkRun.id,
        errorCode: null,
        notifiedAt: null,
      });
      expect(earlyOk?.completedAt).not.toBeNull();
    },
    SERVER_TEST_MS,
  );

  test(
    "recovers already-committed run on redelivery before validating bridge version or binding revision",
    async () => {
      const world = await deskWorld(server, model, { intake: true });
      await publishIntake(world);
      const runningSeed = await seedIntentWithEvent(world, { summary: "Committed before bump" });
      const committedRun = await seedPendingRun(world, "running", {
        dedupeKey: `desk:${runningSeed.event.id}`,
      });
      const failedSeed = await seedIntentWithEvent(world, { summary: "Committed failed before bump" });
      const committedFailedRun = await seedPendingRun(world, "failed", {
        dedupeKey: `desk:${failedSeed.event.id}`,
        errorCode: "post_commit_boom",
        error: "Run died after commit",
      });

      expect((await world.patch({ deskConfig: { debounceMs: 500 } })).status).toBe(200);
      const noLaunch = recordingLauncher(async () => ({ ok: false, reason: "not_found" }));

      await handleDeskProcessRequested(
        server.deps,
        noLaunch.launcher,
        runningSeed.event,
        convInput(
          runningSeed.cid,
          world.bridgeId,
          runningSeed.bridge.destinationEpoch,
          runningSeed.bridge.version,
        ),
      );
      expect(noLaunch.calls).toHaveLength(0);
      expect((await intentsOf(world, runningSeed.cid))[0]).toMatchObject({
        status: "started",
        processRunId: committedRun.id,
        rejectionReason: null,
      });
      expect(await notificationsOf(world, world.admin.user.id)).toHaveLength(0);

      await handleDeskProcessRequested(
        server.deps,
        noLaunch.launcher,
        failedSeed.event,
        convInput(
          failedSeed.cid,
          world.bridgeId,
          failedSeed.bridge.destinationEpoch,
          failedSeed.bridge.version,
        ),
      );
      expect(noLaunch.calls).toHaveLength(0);
      const [recoveredFailed] = await intentsOf(world, failedSeed.cid);
      expect(recoveredFailed).toMatchObject({
        status: "failed",
        processRunId: committedFailedRun.id,
        rejectionReason: null,
        errorCode: "post_commit_boom",
      });
      expect(recoveredFailed?.notifiedAt).not.toBeNull();
      expect(await notificationsOf(world, world.admin.user.id)).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "serializes concurrent intents separated by 100 microseconds in Postgres so strictly the earlier row launches",
    async () => {
      const world = await deskWorld(server, model, { intake: true });
      await publishIntake(world);
      const cid = (await rawConversation(server, world, ["Sub-ms race"])).cid;
      const first = await seedIntentWithEvent(world, { cid, summary: "Earlier 0us" });
      const second = await seedIntentWithEvent(world, { cid, summary: "Later 100us" });

      await server.deps.db.execute(
        sql`update desk_intents set created_at = date_trunc('milliseconds', clock_timestamp()), updated_at = date_trunc('milliseconds', clock_timestamp()) where id = ${first.intent.id}`,
      );
      await server.deps.db.execute(
        sql`update desk_intents set created_at = (select created_at + interval '100 microseconds' from desk_intents where id = ${first.intent.id}), updated_at = (select created_at + interval '100 microseconds' from desk_intents where id = ${first.intent.id}) where id = ${second.intent.id}`,
      );

      const run = await seedPendingRun(world, "running");
      const { calls, launcher } = recordingLauncher(async () => ({ ok: true, duplicate: false, run }));

      await Promise.all([
        handleDeskProcessRequested(
          server.deps,
          launcher,
          second.event,
          convInput(cid, world.bridgeId, second.bridge.destinationEpoch, second.bridge.version),
        ),
        handleDeskProcessRequested(
          server.deps,
          launcher,
          first.event,
          convInput(cid, world.bridgeId, first.bridge.destinationEpoch, first.bridge.version),
        ),
      ]);

      expect(calls).toHaveLength(1);
      const rows = await intentsOf(world, cid);
      expect(rows.find((r) => r.id === first.intent.id)).toMatchObject({
        status: "started",
        processRunId: run.id,
      });
      expect(rows.find((r) => r.id === second.intent.id)).toMatchObject({
        status: "rejected",
        rejectionReason: "duplicate_active_intent",
        processRunId: null,
      });
      expect(rows.find((r) => r.id === second.intent.id)?.notifiedAt).not.toBeNull();
      expect(await notificationsOf(world, world.admin.user.id)).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "redacts process details in failure and rejection notifications for non-sector assignees while preserving full details for authorized recipients",
    async () => {
      const world = await deskWorld(server, model, { intake: true });
      await publishIntake(world);
      const outsiderAssignee = await memberOf(
        server,
        world.workspaceId,
        "Outsider Assignee",
        `outsider.${world.tag}@desk-intents.test`,
      );
      const lead = await memberOf(
        server,
        world.workspaceId,
        "Sector Lead",
        `slead.${world.tag}@desk-intents.test`,
      );
      await server.deps.db.insert(sectorMembers).values({
        workspaceId: world.workspaceId,
        sectorId: world.sectorId,
        userId: lead.user.id,
        role: "lead",
      });

      const failSeed = await seedIntentWithEvent(world, { summary: "Secret failure payload" });
      await server.deps.db
        .update(externalConversations)
        .set({ assignedUserId: outsiderAssignee.user.id })
        .where(eq(externalConversations.id, failSeed.cid));
      const failedRun = await seedPendingRun(world, "running", {
        input: { conversationId: failSeed.cid, intentId: failSeed.intent.id },
      });
      await server.deps.db
        .update(deskIntents)
        .set({ status: "started", processRunId: failedRun.id })
        .where(eq(deskIntents.id, failSeed.intent.id));

      const convRes = await call(outsiderAssignee, "GET", `${world.w}/desk/conversations/${failSeed.cid}`);
      expect(convRes.status).toBe(200);
      expect(convRes.body.conversation.runtime.processRun).toBeNull();

      expect(
        await finishRun(server.deps, failedRun, "failed", {
          errorCode: "secret_crm_err",
          error: "CRM secret token leaked",
        }),
      ).toBe(true);
      await waitFor(async () => {
        const row = (await intentsOf(world, failSeed.cid))[0];
        return row?.status === "failed" && row.notifiedAt !== null;
      });
      const assigneeFailNotices = await notificationsOf(world, outsiderAssignee.user.id);
      expect(assigneeFailNotices).toHaveLength(1);
      expect(assigneeFailNotices[0]?.latest).toEqual({
        title: "Workflow needs attention",
        text: "A linked workflow could not complete for this conversation. Review the conversation to follow up.",
      });
      expect(JSON.stringify(assigneeFailNotices[0]?.latest)).not.toContain("Trial signup");
      expect(JSON.stringify(assigneeFailNotices[0]?.latest)).not.toContain("secret_crm_err");
      expect(JSON.stringify(assigneeFailNotices[0]?.latest)).not.toContain("CRM secret token leaked");

      const rejectSeed = await seedIntentWithEvent(world, { summary: "Secret rejection payload" });
      await server.deps.db
        .update(externalConversations)
        .set({ assignedUserId: outsiderAssignee.user.id })
        .where(eq(externalConversations.id, rejectSeed.cid));
      const pausedLauncher = recordingLauncher(async () => ({ ok: false, reason: "process_paused" }));
      await handleDeskProcessRequested(
        server.deps,
        pausedLauncher.launcher,
        rejectSeed.event,
        convInput(
          rejectSeed.cid,
          world.bridgeId,
          rejectSeed.bridge.destinationEpoch,
          rejectSeed.bridge.version,
        ),
      );
      const assigneeRejectNotice = (await notificationsOf(world, outsiderAssignee.user.id)).find(
        (n) => n.groupKey === `desk_handoff:${rejectSeed.cid}`,
      );
      expect(assigneeRejectNotice?.latest).toEqual({
        title: "Workflow needs attention",
        text: "A linked workflow could not complete for this conversation. Review the conversation to follow up.",
      });
      expect(JSON.stringify(assigneeRejectNotice?.latest)).not.toContain("Trial signup");
      expect(JSON.stringify(assigneeRejectNotice?.latest)).not.toContain("process_paused");

      const leadFailSeed = await seedIntentWithEvent(world, { summary: "Visible to lead" });
      const leadFailedRun = await seedPendingRun(world, "running", {
        input: { conversationId: leadFailSeed.cid, intentId: leadFailSeed.intent.id },
      });
      await server.deps.db
        .update(deskIntents)
        .set({ status: "started", processRunId: leadFailedRun.id })
        .where(eq(deskIntents.id, leadFailSeed.intent.id));
      expect(
        await finishRun(server.deps, leadFailedRun, "failed", {
          errorCode: "secret_crm_err",
          error: "CRM secret token leaked",
        }),
      ).toBe(true);
      await waitFor(async () => {
        const row = (await intentsOf(world, leadFailSeed.cid))[0];
        return row?.status === "failed" && row.notifiedAt !== null;
      });
      const leadNotices = await notificationsOf(world, lead.user.id);
      expect(leadNotices).toHaveLength(1);
      expect(leadNotices[0]?.latest).toEqual({
        title: "Trial signup (failed)",
        text: "secret_crm_err: CRM secret token leaked",
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "suppresses trigger_sector_process when the bound intake process has an active intent older than the top 5 displayed intents",
    async () => {
      const world = await deskWorld(server, model, { intake: true });
      await publishIntake(world);
      expect((await world.patch({ autoReplyEnabled: false })).status).toBe(200);
      const init = await world.post("Seed cap test", "cap-init");
      const cid = init.body.conversationId as string;
      const bridge = await world.bridgeRow();
      if (!bridge) throw new Error("missing bridge");

      const base = clock.getTime() - 60_000;
      await seedIntentWithEvent(world, {
        cid,
        summary: "Oldest intake intent",
        createdAt: new Date(base),
      });
      for (let i = 1; i <= 5; i++) {
        const otherProcessId = newId("prc");
        await server.deps.db.insert(processes).values({
          id: otherProcessId,
          workspaceId: world.workspaceId,
          sectorId: world.sectorId,
          name: `Other Process ${i}`,
          status: "active",
          createdBy: world.admin.user.id,
        });
        const at = new Date(base + i * 1_000);
        await server.deps.db.insert(deskIntents).values({
          id: newId("din"),
          workspaceId: world.workspaceId,
          sectorId: world.sectorId,
          bridgeId: world.bridgeId,
          conversationId: cid,
          processId: otherProcessId,
          destinationEpoch: bridge.destinationEpoch,
          bindingRevision: bridge.version,
          status: "requested",
          summary: `Newer other ${i}`,
          fieldsJson: {},
          createdAt: at,
          updatedAt: at,
        });
      }

      expect((await world.patch({ autoReplyEnabled: true })).status).toBe(200);
      const before = world.asked().length;
      await world.post("[[reply:Checking active cap]]", "cap-turn2");
      await settle(server);
      const req = world.asked()[before];
      if (!req) throw new Error("missing cap turn 2 request");
      expect(req.tools.map((t) => t.name)).not.toContain("trigger_sector_process");
      expect(requestText(req)).not.toContain("Oldest intake intent");
    },
    SERVER_TEST_MS,
  );

  test(
    "DB claim lease blocks overlapping worker from rejecting while another worker is launching, and expired lease allows recovery",
    async () => {
      const world = await deskWorld(server, model, { intake: true });
      await publishIntake(world);
      const seeded = await seedIntentWithEvent(world, { summary: "Overlapping delivery" });
      let launchedRunId = "";

      let enteredLaunch!: () => void;
      const launchReached = new Promise<void>((resolve) => {
        enteredLaunch = resolve;
      });
      let resumeLaunch!: () => void;
      const launchGate = new Promise<void>((resolve) => {
        resumeLaunch = resolve;
      });

      const workerALauncher = recordingLauncher(async () => {
        enteredLaunch();
        await launchGate;
        const run = await seedPendingRun(world, "running", {
          input: { conversationId: seeded.cid, intentId: seeded.intent.id },
        });
        launchedRunId = run.id;
        return { ok: true, duplicate: false, run };
      });
      const workerBLauncher = recordingLauncher(async () => ({ ok: false, reason: "process_paused" }));

      const workerA = handleDeskProcessRequested(
        server.deps,
        workerALauncher.launcher,
        seeded.event,
        convInput(seeded.cid, world.bridgeId, seeded.bridge.destinationEpoch, seeded.bridge.version),
      );
      await launchReached;

      expect((await world.patch({ enabled: false })).status).toBe(200);
      await expect(
        handleDeskProcessRequested(
          server.deps,
          workerBLauncher.launcher,
          seeded.event,
          convInput(seeded.cid, world.bridgeId, seeded.bridge.destinationEpoch, seeded.bridge.version),
        ),
      ).rejects.toBeInstanceOf(DeskIntentClaimedError);

      expect(workerBLauncher.calls).toHaveLength(0);
      expect(await notificationsOf(world, world.admin.user.id)).toHaveLength(0);

      resumeLaunch();
      await workerA;

      const [afterA] = await intentsOf(world, seeded.cid);
      expect(afterA).toMatchObject({
        status: "started",
        processRunId: launchedRunId,
        rejectionReason: null,
        claimToken: null,
        leaseUntil: null,
      });
      expect(workerALauncher.calls).toHaveLength(1);
      expect(await notificationsOf(world, world.admin.user.id)).toHaveLength(0);

      expect((await world.patch({ enabled: true })).status).toBe(200);
      const expiredSeed = await seedIntentWithEvent(world, { summary: "Expired claim takeover" });
      await server.deps.db
        .update(deskIntents)
        .set({
          claimToken: "dic_dead_worker",
          leaseUntil: sql`clock_timestamp() - interval '5 seconds'`,
        })
        .where(eq(deskIntents.id, expiredSeed.intent.id));
      let takenRunId = "";
      const takeoverLauncher = recordingLauncher(async () => {
        const recoveredRun = await seedPendingRun(world, "running", {
          input: { conversationId: expiredSeed.cid, intentId: expiredSeed.intent.id },
        });
        takenRunId = recoveredRun.id;
        return {
          ok: true,
          duplicate: false,
          run: recoveredRun,
        };
      });
      try {
        configureDeskIntentLimitsForTest({ claimLeaseMs: 1_000 });
        await handleDeskProcessRequested(
          server.deps,
          takeoverLauncher.launcher,
          expiredSeed.event,
          convInput(
            expiredSeed.cid,
            world.bridgeId,
            expiredSeed.bridge.destinationEpoch,
            expiredSeed.bridge.version,
          ),
        );
      } finally {
        configureDeskIntentLimitsForTest();
      }
      const [taken] = await intentsOf(world, expiredSeed.cid);
      expect(taken).toMatchObject({
        status: "started",
        processRunId: takenRunId,
        claimToken: null,
        leaseUntil: null,
      });
      expect(takeoverLauncher.calls).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "does not disclose previous sector process intents to the model after rebinding the bridge to another sector",
    async () => {
      const world = await deskWorld(server, model, { intake: true });
      await publishIntake(world);
      expect((await world.patch({ autoReplyEnabled: false })).status).toBe(200);
      const init = await world.post("Sector A message", "rebind-init");
      const cid = init.body.conversationId as string;
      const bridge = await world.bridgeRow();
      if (!bridge) throw new Error("missing bridge");

      await server.deps.db.insert(deskIntents).values({
        id: newId("din"),
        workspaceId: world.workspaceId,
        sectorId: world.sectorId,
        bridgeId: world.bridgeId,
        conversationId: cid,
        processId: world.intakeId,
        destinationEpoch: bridge.destinationEpoch,
        bindingRevision: bridge.version,
        status: "failed",
        summary: "Onboarding request",
        fieldsJson: {},
        errorCode: "prev_sector_code",
        completedAt: clock,
        createdAt: clock,
        updatedAt: clock,
      });

      const sectorB = await seedDeskSector(server, world.workspaceId, { name: "Billing" });
      expect(
        (await world.patch({ sectorId: sectorB, intakeProcessId: null, autoReplyEnabled: true })).status,
      ).toBe(200);

      const before = world.asked().length;
      await world.post("[[reply:Hello from Billing]]", "rebind-turn2");
      await settle(server);
      const req = world.asked()[before];
      if (!req) throw new Error("missing rebind turn 2 request");
      const prompt = requestText(req);
      expect(prompt).not.toContain("Trial signup");
      expect(prompt).not.toContain("Onboarding request");
      expect(prompt).not.toContain("prev_sector_code");
      expect(prompt).not.toContain("process_intents:");
    },
    SERVER_TEST_MS,
  );

  test(
    "stale launcher cannot commit a process run after lease expiry and takeover rejection with the real process motor",
    async () => {
      const world = await deskWorld(server, model, { intake: true });
      await publishIntake(world);
      const seeded = await seedIntentWithEvent(world, { summary: "Stale launch after lease expiry" });

      let enteredLaunch!: () => void;
      const launchReached = new Promise<void>((resolve) => {
        enteredLaunch = resolve;
      });
      let resumeLaunch!: () => void;
      const launchGate = new Promise<void>((resolve) => {
        resumeLaunch = resolve;
      });

      const realMotor = server.deps.processes;
      if (!realMotor) throw new Error("missing process motor");
      const stalledLauncher: ProcessLaunchPort = {
        async launch(input) {
          enteredLaunch();
          await launchGate;
          return realMotor.launch(input);
        },
      };

      try {
        configureDeskIntentLimitsForTest({ claimLeaseMs: 80 });
        const workerA = handleDeskProcessRequested(
          server.deps,
          stalledLauncher,
          seeded.event,
          convInput(seeded.cid, world.bridgeId, seeded.bridge.destinationEpoch, seeded.bridge.version),
        );
        await launchReached;

        expect((await world.patch({ enabled: false })).status).toBe(200);
        await Bun.sleep(150);

        await handleDeskProcessRequested(
          server.deps,
          realMotor,
          seeded.event,
          convInput(seeded.cid, world.bridgeId, seeded.bridge.destinationEpoch, seeded.bridge.version),
        );

        const [afterB] = await intentsOf(world, seeded.cid);
        expect(afterB).toMatchObject({
          status: "rejected",
          rejectionReason: "binding_revision_mismatch",
          processRunId: null,
          claimToken: null,
          leaseUntil: null,
        });
        expect(await notificationsOf(world, world.admin.user.id)).toHaveLength(1);

        resumeLaunch();
        await expect(workerA).rejects.toBeInstanceOf(DeskIntentClaimedError);
      } finally {
        configureDeskIntentLimitsForTest();
      }

      const runs = await server.deps.db
        .select()
        .from(processRuns)
        .where(
          and(eq(processRuns.workspaceId, world.workspaceId), eq(processRuns.processId, world.intakeId)),
        );
      expect(runs).toHaveLength(0);
      const [finalIntent] = await intentsOf(world, seeded.cid);
      expect(finalIntent).toMatchObject({
        status: "rejected",
        rejectionReason: "binding_revision_mismatch",
        processRunId: null,
      });
      expect(await notificationsOf(world, world.admin.user.id)).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );
});
