// Real Postgres + DBOS recovery tests for #241 durability hardening:
// 1. Recoverable `start-intent` (`debates.durable_start_intent_at`) when DBOS fails/crashes before creating `deb:<id>`,
//    covering both `debateDeadlines` sweep and `resumeDebates` boot recovery while preserving legacy local-owner cutover.
// 2. Atomic final reply insert + `runs.status = 'done'` (`final_message_id`) + dry-run `would_do` persistence across
//    real DBOS crash/restart recovery with zero duplicate replies and zero extra LLM calls.
// 3. Routine version-upgrade crash window right after `DBOS.cancelWorkflow` (before `:f1` starts), resumed via
//    `routine_executions.durable_handoff_at` on both `drainQueues` sweep and `resumeRoutineHandoffs` boot recovery.
// 4. Absolute `deadlineAt` passed from routines into `runtime.runFor()` deducting admission latency on DBOS recovery.
import { describe, expect, test } from "bun:test";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { fakeProvider } from "@vanr/engine/models/fake";
import type { ModelRequest } from "@vanr/engine/models/types";
import { and, eq, sql } from "drizzle-orm";
import postgres from "postgres";
import { textProvider } from "../src/debate-benchmark";
import { debateDeadlines, debateWorkflowId, openDebate } from "../src/debates";
import { DURABLE_SCHEMA, durableVersion } from "../src/durable";
import {
  drainQueues,
  insertRoutine,
  registerFire,
  routineWorkflowId,
  STALE_GRACE_MS,
  startRoutineRun,
} from "../src/routines";
import { HarnessError } from "../src/runtime/remote-harness";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, signedIn, startTestServer, waitFor } from "./harness";
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "./postgres";
import { reinstatePrincipal, swapPrincipal } from "./principal";
import { seedWorkspace } from "./seed";

const onPostgres = (name: string) => (TEST_POSTGRES_URL ? name : `${name} (skipped: ${NO_POSTGRES})`);

const { channelMemberships, debates, files, messages, routineExecutions, routines, runs } = schema;

const lastText = (req: ModelRequest) =>
  req.messages
    .at(-1)
    ?.content.flatMap((c) => (c.type === "text" ? [c.text] : []))
    .join("") ?? "";

const debatePosition = (answer: string) =>
  `Position: ${answer}.\n${JSON.stringify({ answer, confidence: 0.8, reason: "", evidence: [] })}`;

function makeDebateProvider(onCall: (agent: string, isSynthesis: boolean) => string) {
  const scripted = textProvider((req) => {
    const agent = /^You are (\S+)/.exec(req.system)?.[1] ?? "?";
    return onCall(agent, /^Write the synthesis/.test(lastText(req)));
  });
  const fake = fakeProvider();
  const isDebate = (req: ModelRequest) => /^(Round \d+ of|Write the synthesis)/.test(lastText(req));
  return {
    kind: "fake" as const,
    stream: (req: ModelRequest) => (isDebate(req) ? scripted : fake).stream(req),
  };
}

/**
 * The fake provider, except that the agent `@handle` fails as a Codex agent with no runner did before the Principal
 * always ran on the model (`runHarnessFor`): the same `HarnessError`, thrown on the model path, so the run ends
 * `harness.no_environment` with its notice exactly as before.
 */
function noRunnerFor(
  inner: ReturnType<typeof fakeProvider>,
  handle: string,
): ReturnType<typeof fakeProvider> {
  return {
    ...inner,
    stream: (req) =>
      req.system.includes(`(@${handle})`)
        ? (noEnvironment() as ReturnType<typeof inner.stream>)
        : inner.stream(req),
  };
}

function noEnvironment(): AsyncIterable<never> {
  return {
    [Symbol.asyncIterator]() {
      return {
        async next(): Promise<IteratorResult<never>> {
          throw new HarnessError("no_environment", "Codex is not available (no_environment)", "codex", null);
        },
      };
    },
  };
}

describe.skipIf(!TEST_POSTGRES_URL)(onPostgres("DBOS durability hardening on real Postgres"), () => {
  test(
    "item 1: debate durable start-intent recovers via sweep and restart after pre-workflow DBOS failure while preserving legacy local owner",
    async () => {
      const url = await testDatabaseUrl("hard_deb_intent");
      const admin = postgres(url, { max: 2, onnotice: () => {} });
      let server1: RunningServer | null = null;
      let server2: RunningServer | null = null;
      const origStartWorkflow = DBOS.startWorkflow;

      try {
        server1 = await startTestServer({
          env: { DATABASE_URL: url },
          engine: "dbos",
          modelProvider: makeDebateProvider((_agent, synth) =>
            synth
              ? JSON.stringify({ summary: "Start-intent consensus", decision: "Ship" })
              : debatePosition("Ship"),
          ),
        });
        const s1 = server1;
        const ana = await signedIn(s1, "Ana", "ana@hard-deb.test");
        const { workspaceId } = await seedWorkspace(s1, ana, "Hard Debate Intent");
        const agt = await swapPrincipal(s1.deps.db, {
          id: newId("agt"),
          workspaceId,
          name: "Ada",
          handle: "ada",
          role: "support",
          instructions: "",
          model: "claude-haiku-5-5",
          ownerUserId: ana.user.id,
          appearance: { color: "blue", eyes: "dot", adornment: "none" },
        });
        if (!agt) throw new Error("agent insert failed");

        // Inject forced DBOS.startWorkflow failures so two newly opened debates commit their DB row
        // (with `durable_start_intent_at`) and fail BEFORE DBOS creates `deb:<id>`.
        const blockedWorkflowIds = new Set<string>();
        const sweepDebId = newId("deb");
        const restartDebId = newId("deb");
        blockedWorkflowIds.add(debateWorkflowId(sweepDebId));
        blockedWorkflowIds.add(debateWorkflowId(restartDebId));

        DBOS.startWorkflow = ((target: unknown, params?: { workflowID?: string }) => {
          if (params?.workflowID && blockedWorkflowIds.has(params.workflowID)) {
            return async () => {
              throw new Error(`SIMULATED_DBOS_START_FAILURE:${params.workflowID}`);
            };
          }
          return (origStartWorkflow as unknown as (t: unknown, p?: unknown) => unknown).call(
            DBOS,
            target,
            params,
          );
        }) as unknown as typeof DBOS.startWorkflow;

        const debSweep = await openDebate(s1.deps, {
          id: sweepDebId,
          workspaceId,
          title: "Sweep Start-Intent Debate",
          goal: "Recover via debateDeadlines when initial DBOS start fails",
          agentIds: [agt.id],
          roundLimit: 0,
          createdBy: { type: "person", id: ana.user.id },
          requesterUserId: ana.user.id,
          origin: { kind: "manual" },
        });
        const debRestart = await openDebate(s1.deps, {
          id: restartDebId,
          workspaceId,
          title: "Restart Start-Intent Debate",
          goal: "Recover via resumeDebates on Server #2 without downgrading to legacy",
          agentIds: [agt.id],
          roundLimit: 0,
          createdBy: { type: "person", id: ana.user.id },
          requesterUserId: ana.user.id,
          origin: { kind: "manual" },
        });
        await s1.deps.runtime.settle();

        // Both debates persisted `durableStartIntentAt` atomically, and NEITHER has a DBOS workflow row yet.
        expect(debSweep.durableStartIntentAt).not.toBeNull();
        expect(debRestart.durableStartIntentAt).not.toBeNull();
        const wfsBefore = await admin<{ workflow_uuid: string }[]>`
          select workflow_uuid from ${admin(DURABLE_SCHEMA)}.workflow_status
          where workflow_uuid in (${debateWorkflowId(debSweep.id)}, ${debateWorkflowId(debRestart.id)})
        `;
        expect([...wfsBefore]).toEqual([]);

        // Seed a legacy pre-upgrade open debate (`durableStartIntentAt = null`, zero DBOS workflows).
        const legacyDebId = newId("deb");
        const at = new Date();
        await s1.deps.db.insert(debates).values({
          id: legacyDebId,
          workspaceId,
          title: "Legacy Open Debate",
          goal: "Must keep legacy local owner with zero forced DBOS cutover",
          status: "open",
          phase: "debating",
          round: 0,
          roundLimit: 0,
          format: "decision",
          createdBy: { type: "person", id: ana.user.id },
          requesterUserId: ana.user.id,
          leadUserId: ana.user.id,
          agentIds: [agt.id],
          userIds: [],
          speakers: [{ type: "agent", id: agt.id }],
          leadAgentId: agt.id,
          pendingSpeakers: [{ type: "agent", id: agt.id }],
          style: "standard",
          roles: {},
          channelId: null,
          origin: { kind: "manual" },
          options: [],
          pseudonyms: { [agt.id]: "A" },
          spendCapPercent: 10,
          spendCapUsd: 1,
          createdAt: at,
          updatedAt: at,
        });

        // Path A: Unblock `debSweep` only and run ONE `debateDeadlines` sweep -> MUST dispatch `deb:<sweepDebId>` onto DBOS,
        // clear `durableStartIntentAt`, and leave `legacyDebId` untouched (zero forced DBOS cutover)!
        blockedWorkflowIds.delete(debateWorkflowId(debSweep.id));
        await debateDeadlines(s1.deps);
        await waitFor(async () => {
          const [d] = await s1.deps.db.select().from(debates).where(eq(debates.id, debSweep.id));
          const [wf] = await admin<{ status: string }[]>`
            select status from ${admin(DURABLE_SCHEMA)}.workflow_status
            where workflow_uuid = ${debateWorkflowId(debSweep.id)}
          `;
          return d?.status === "done" && wf?.status === "SUCCESS";
        });
        await s1.deps.runtime.settle();

        const [sweepAfter] = await s1.deps.db.select().from(debates).where(eq(debates.id, debSweep.id));
        expect(sweepAfter?.status).toBe("done");
        expect(sweepAfter?.durableStartIntentAt).toBeNull();

        const [legacyBeforeRestart] = await s1.deps.db
          .select()
          .from(debates)
          .where(eq(debates.id, legacyDebId));
        expect(legacyBeforeRestart?.status).toBe("open");
        expect(
          await admin`
            select workflow_uuid from ${admin(DURABLE_SCHEMA)}.workflow_status
            where workflow_uuid like ${`${debateWorkflowId(legacyDebId)}%`}
          `,
        ).toHaveLength(0);

        // `debRestart` still has `durableStartIntentAt !== null` and zero DBOS workflows when Server #1 shuts down.
        const [restartBeforeBoot] = await s1.deps.db
          .select()
          .from(debates)
          .where(eq(debates.id, debRestart.id));
        expect(restartBeforeBoot?.status).toBe("open");
        expect(restartBeforeBoot?.durableStartIntentAt).not.toBeNull();
        expect(
          await admin`
            select workflow_uuid from ${admin(DURABLE_SCHEMA)}.workflow_status
            where workflow_uuid like ${`${debateWorkflowId(debRestart.id)}%`}
          `,
        ).toHaveLength(0);

        // Path B: Restore DBOS.startWorkflow, stop Server #1, and boot Server #2 -> `resumeDebates` MUST dispatch
        // `debRestart` onto DBOS (`deb:<restartDebId>`) AND recover `legacyDebId` via legacy local loop (0 DBOS rows)!
        DBOS.startWorkflow = origStartWorkflow;
        await server1.stop();
        server1 = null;

        server2 = await startTestServer({
          env: { DATABASE_URL: url },
          engine: "dbos",
          modelProvider: makeDebateProvider((_agent, synth) =>
            synth
              ? JSON.stringify({ summary: "Restarted consensus", decision: "Ship" })
              : debatePosition("Ship"),
          ),
        });
        const s2 = server2;
        await waitFor(async () => {
          const [dR] = await s2.deps.db.select().from(debates).where(eq(debates.id, debRestart.id));
          const [dL] = await s2.deps.db.select().from(debates).where(eq(debates.id, legacyDebId));
          const [wf] = await admin<{ status: string }[]>`
            select status from ${admin(DURABLE_SCHEMA)}.workflow_status
            where workflow_uuid = ${debateWorkflowId(debRestart.id)}
          `;
          return dR?.status === "done" && dL?.status === "done" && wf?.status === "SUCCESS";
        });
        await s2.deps.runtime.settle();

        const [restartAfter] = await s2.deps.db.select().from(debates).where(eq(debates.id, debRestart.id));
        expect(restartAfter?.status).toBe("done");
        expect(restartAfter?.durableStartIntentAt).toBeNull();

        const restartWfs = await admin<{ workflow_uuid: string; status: string }[]>`
          select workflow_uuid, status from ${admin(DURABLE_SCHEMA)}.workflow_status
          where workflow_uuid like ${`${debateWorkflowId(debRestart.id)}%`}
        `;
        expect([...restartWfs]).toEqual([
          { workflow_uuid: debateWorkflowId(debRestart.id), status: "SUCCESS" },
        ]);

        const legacyWfsAfter = await admin<{ workflow_uuid: string }[]>`
          select workflow_uuid from ${admin(DURABLE_SCHEMA)}.workflow_status
          where workflow_uuid like ${`${debateWorkflowId(legacyDebId)}%`}
        `;
        expect([...legacyWfsAfter]).toEqual([]);
      } finally {
        DBOS.startWorkflow = origStartWorkflow;
        await server1?.stop();
        await server2?.stop();
        await admin.end({ timeout: 5 });
      }
    },
    2 * SERVER_TEST_MS,
  );

  test(
    "item 2: atomic final reply + runs.status='done' + dry-run wouldDo recover cleanly across DBOS restart with zero duplicate replies or model calls",
    async () => {
      const url = await testDatabaseUrl("hard_atomic_woulddo");
      const admin = postgres(url, { max: 2, onnotice: () => {} });
      let server1: RunningServer | null = null;
      let server2: RunningServer | null = null;

      try {
        server1 = await startTestServer({
          env: { DATABASE_URL: url },
          engine: "dbos",
          modelProvider: fakeProvider(),
        });
        const s1 = server1;
        const ana = await signedIn(s1, "Ana", "ana@hard-atomic.test");
        const { workspaceId, general } = await seedWorkspace(s1, ana, "Hard Atomic");
        const agt = await swapPrincipal(s1.deps.db, {
          id: newId("agt"),
          workspaceId,
          name: "Bia",
          handle: "bia",
          role: "support",
          instructions: "",
          model: "claude-haiku-5-5",
          ownerUserId: ana.user.id,
          appearance: { color: "blue", eyes: "dot", adornment: "none" },
        });
        if (!agt) throw new Error("agent insert failed");
        await s1.deps.db.insert(channelMemberships).values({
          channelId: general,
          memberType: "agent",
          memberId: agt.id,
        });
        await s1.deps.db.insert(schema.agentGrants).values({
          agentId: agt.id,
          workspaceId,
          connectionId: "",
          scope: "*",
        });

        const basePolicy = {
          missed: "once" as const,
          missedWindowMin: 60,
          overlap: "skip" as const,
          maxCostUsd: 2,
          maxSteps: 12,
          maxMinutes: 30,
          retries: 0,
          pauseAfterFailures: 3,
          alert: "off" as const,
          review: false,
        };
        const liveRtn = await insertRoutine(s1.deps, {
          workspaceId,
          active: true,
          createdBy: ana.user.id,
          author: { type: "person", id: ana.user.id },
          content: {
            name: "Live Atomic Reply",
            prompt: "Summarize deployment status",
            agentId: agt.id,
            target: { kind: "channel", channelId: general },
            triggers: [{ kind: "webhook" }],
            policy: basePolicy,
          },
        });
        const dryRtn = await insertRoutine(s1.deps, {
          workspaceId,
          active: true,
          createdBy: ana.user.id,
          author: { type: "person", id: ana.user.id },
          content: {
            name: "Dry Run Atomic WouldDo",
            prompt: `Open issue [[tool:create_issue ${JSON.stringify({ title: "Postgres Dry Run" })}]]`,
            agentId: agt.id,
            target: { kind: "channel", channelId: general },
            triggers: [{ kind: "webhook" }],
            policy: basePolicy,
          },
        });

        const regLive = await registerFire(s1.deps, liveRtn.id, { trigger: "webhook", key: "pg-live-1" });
        const regDry = await registerFire(s1.deps, dryRtn.id, {
          trigger: "test",
          key: "pg-dry-1",
          params: { by: ana.user.id },
        });
        if (regLive.duplicate || regDry.duplicate) throw new Error("unexpected duplicate");

        const doneLive = await startRoutineRun(s1.deps, regLive.run);
        const doneDry = await startRoutineRun(s1.deps, regDry.run);
        expect(doneLive.status).toBe("ok");
        expect(doneDry.status).toBe("ok");
        expect(doneLive.runId).toBeTruthy();
        expect(doneLive.messageId).toBeTruthy();
        expect(doneDry.runId).toBeTruthy();
        expect(doneDry.messageId).toBeTruthy();

        const [liveRunRow] = await s1.deps.db
          .select()
          .from(runs)
          .where(eq(runs.id, doneLive.runId ?? ""));
        const [dryRunRow] = await s1.deps.db
          .select()
          .from(runs)
          .where(eq(runs.id, doneDry.runId ?? ""));
        expect(liveRunRow?.status).toBe("done");
        expect(liveRunRow?.finalMessageId).toBe(doneLive.messageId);
        expect(dryRunRow?.status).toBe("done");
        expect(dryRunRow?.finalMessageId).toBe(doneDry.messageId);
        expect(dryRunRow?.wouldDo).toEqual([
          expect.objectContaining({ tool: "create_issue", decision: "allow" }),
        ]);

        // Simulate crash right after the atomic reply + `runs.status = 'done'` + `would_do` commit
        // and BEFORE `stepCompleteRoutine` wrote `routine_executions`!
        const startedAt = new Date(Date.now() - 3_000);
        const deadlineAt = new Date(Date.now() + 30 * 60_000);
        for (const [execId, rtnId] of [
          [regLive.run.id, liveRtn.id],
          [regDry.run.id, dryRtn.id],
        ] as const) {
          await s1.deps.db
            .update(routineExecutions)
            .set({
              status: "running",
              startedAt,
              deadlineAt,
              finishedAt: null,
              runId: null,
              messageId: null,
              wouldDo: null,
              summary: null,
            })
            .where(eq(routineExecutions.id, execId));
          await s1.deps.db
            .update(routines)
            .set({ runningSince: startedAt, runningUntil: deadlineAt })
            .where(eq(routines.id, rtnId));
        }

        const liveWfId = routineWorkflowId(regLive.run.id);
        const dryWfId = routineWorkflowId(regDry.run.id);
        await server1.stop();
        server1 = null;

        await admin`
          delete from ${admin(DURABLE_SCHEMA)}.operation_outputs where workflow_uuid in (${liveWfId}, ${dryWfId})
        `;
        await admin`
          update ${admin(DURABLE_SCHEMA)}.workflow_status
          set status = 'PENDING', output = null, error = null
          where workflow_uuid in (${liveWfId}, ${dryWfId})
        `;

        // Boot Server #2 with a strict model call counter -> DBOS recovers BOTH workflows with ZERO model calls!
        let server2ModelCalls = 0;
        const fake2 = fakeProvider();
        server2 = await startTestServer({
          env: { DATABASE_URL: url },
          engine: "dbos",
          modelProvider: {
            kind: "fake",
            stream: (req) => {
              server2ModelCalls++;
              return fake2.stream(req);
            },
          },
        });
        const s2 = server2;
        await waitFor(async () => {
          const [l] = await s2.deps.db
            .select()
            .from(routineExecutions)
            .where(eq(routineExecutions.id, regLive.run.id));
          const [d] = await s2.deps.db
            .select()
            .from(routineExecutions)
            .where(eq(routineExecutions.id, regDry.run.id));
          const wfs = await admin<{ status: string }[]>`
            select status from ${admin(DURABLE_SCHEMA)}.workflow_status
            where workflow_uuid in (${liveWfId}, ${dryWfId})
          `;
          return (
            l?.status === "ok" &&
            d?.status === "ok" &&
            wfs.length === 2 &&
            wfs.every((w) => w.status === "SUCCESS")
          );
        });
        await s2.deps.runtime.settle();

        expect(server2ModelCalls).toBe(0);
        const [liveAfter] = await s2.deps.db
          .select()
          .from(routineExecutions)
          .where(eq(routineExecutions.id, regLive.run.id));
        const [dryAfter] = await s2.deps.db
          .select()
          .from(routineExecutions)
          .where(eq(routineExecutions.id, regDry.run.id));
        expect(liveAfter?.messageId).toBe(doneLive.messageId);
        expect(liveAfter?.runId).toBe(doneLive.runId);
        expect(dryAfter?.messageId).toBe(doneDry.messageId);
        expect(dryAfter?.runId).toBe(doneDry.runId);
        expect(dryAfter?.wouldDo).toEqual([
          expect.objectContaining({ tool: "create_issue", decision: "allow" }),
          expect.objectContaining({ tool: "reply", title: "Reply in #general", decision: "allow" }),
        ]);
        expect(
          await s2.deps.db
            .select()
            .from(messages)
            .where(eq(messages.runId, doneLive.runId ?? "")),
        ).toHaveLength(1);
        expect(
          await s2.deps.db
            .select()
            .from(messages)
            .where(eq(messages.runId, doneDry.runId ?? "")),
        ).toHaveLength(1);
      } finally {
        await server1?.stop();
        await server2?.stop();
        await admin.end({ timeout: 5 });
      }
    },
    2 * SERVER_TEST_MS,
  );

  test(
    "item 4a: routine version-upgrade crash right after DBOS.cancelWorkflow resumes via durable handoff on both sweep and restart",
    async () => {
      const url = await testDatabaseUrl("hard_rtn_handoff");
      const admin = postgres(url, { max: 2, onnotice: () => {} });
      let server1: RunningServer | null = null;
      let server2: RunningServer | null = null;
      const origStartWorkflow = DBOS.startWorkflow;

      try {
        server1 = await startTestServer({
          env: { DATABASE_URL: url, DURABLE_VERSION: "2" },
          engine: "dbos",
          modelProvider: textProvider(() => "Handoff recovered file body"),
        });
        const s1 = server1;
        const ana = await signedIn(s1, "Ana", "ana@hard-handoff.test");
        const { workspaceId } = await seedWorkspace(s1, ana, "Hard Handoff");
        const agt = await swapPrincipal(s1.deps.db, {
          id: newId("agt"),
          workspaceId,
          name: "Ciro",
          handle: "ciro",
          role: "support",
          instructions: "",
          model: "claude-haiku-5-5",
          ownerUserId: ana.user.id,
          appearance: { color: "blue", eyes: "dot", adornment: "none" },
        });
        if (!agt) throw new Error("agent insert failed");

        const basePolicy = {
          missed: "once" as const,
          missedWindowMin: 60,
          overlap: "skip" as const,
          maxCostUsd: 2,
          maxSteps: 12,
          maxMinutes: 30,
          retries: 1,
          pauseAfterFailures: 3,
          alert: "off" as const,
          review: false,
        };
        const mkFileRtn = (name: string) =>
          insertRoutine(s1.deps, {
            workspaceId,
            active: true,
            createdBy: ana.user.id,
            author: { type: "person", id: ana.user.id },
            content: {
              name,
              prompt: `Generate ${name}`,
              agentId: agt.id,
              target: { kind: "file" },
              triggers: [{ kind: "webhook" }],
              policy: basePolicy,
            },
          });

        const sweepRtn = await mkFileRtn("Handoff Sweep File");
        const bootLiveRtn = await mkFileRtn("Handoff Boot File");
        const bootExpiredRtn = await insertRoutine(s1.deps, {
          workspaceId,
          active: true,
          createdBy: ana.user.id,
          author: { type: "person", id: ana.user.id },
          content: {
            name: "Handoff Boot Expired Debate",
            prompt: "Should expire with time_limit not interrupted",
            agentId: agt.id,
            target: { kind: "debate", agentIds: [agt.id], roundLimit: 1 },
            triggers: [{ kind: "webhook" }],
            policy: basePolicy,
          },
        });

        const regSweep = await registerFire(s1.deps, sweepRtn.id, { trigger: "webhook", key: "ho-sweep" });
        const regBootLive = await registerFire(s1.deps, bootLiveRtn.id, {
          trigger: "webhook",
          key: "ho-boot-live",
        });
        const regBootExp = await registerFire(s1.deps, bootExpiredRtn.id, {
          trigger: "webhook",
          key: "ho-boot-exp",
        });
        if (regSweep.duplicate || regBootLive.duplicate || regBootExp.duplicate) {
          throw new Error("unexpected duplicate");
        }

        const liveStart = new Date(Date.now() - 5_000);
        const liveDeadline = new Date(Date.now() + 25 * 60_000);
        const expStart = new Date(Date.now() - 4 * 60 * 60_000);
        const expDeadline = new Date(Date.now() - STALE_GRACE_MS - 60_000);

        const seedOldPending = async (execId: string, rtnId: string, startedAt: Date, deadlineAt: Date) => {
          await s1.deps.db
            .update(routineExecutions)
            .set({ status: "running", startedAt, deadlineAt })
            .where(eq(routineExecutions.id, execId));
          await s1.deps.db
            .update(routines)
            .set({ runningSince: startedAt, runningUntil: deadlineAt })
            .where(eq(routines.id, rtnId));
          await admin`
            insert into ${admin(DURABLE_SCHEMA)}.workflow_status
              (workflow_uuid, status, name, class_name, config_name, authenticated_user, assumed_role, authenticated_roles, request, output, error, executor_id, created_at, updated_at, application_version, application_id)
            values
              (${routineWorkflowId(execId)}, 'PENDING', 'routine', '', '', '', '', '[]', '{}', null, null, 'test', ${startedAt.getTime()}, ${startedAt.getTime()}, '1', 'vanr-durable')
            on conflict (workflow_uuid) do nothing
          `;
        };
        await seedOldPending(regSweep.run.id, sweepRtn.id, liveStart, liveDeadline);
        await seedOldPending(regBootLive.run.id, bootLiveRtn.id, liveStart, liveDeadline);
        await seedOldPending(regBootExp.run.id, bootExpiredRtn.id, expStart, expDeadline);

        // Force a crash right AFTER `DBOS.cancelWorkflow(oldWf)` by rejecting `:f1` creation for all three!
        const blockedForks = new Set([
          routineWorkflowId(regSweep.run.id, 1),
          routineWorkflowId(regBootLive.run.id, 1),
          routineWorkflowId(regBootExp.run.id, 1),
        ]);
        DBOS.startWorkflow = ((target: unknown, params?: { workflowID?: string }) => {
          if (params?.workflowID && blockedForks.has(params.workflowID)) {
            return async () => {
              throw new Error(`SIMULATED_CRASH_AFTER_CANCEL:${params.workflowID}`);
            };
          }
          return (origStartWorkflow as unknown as (t: unknown, p?: unknown) => unknown).call(
            DBOS,
            target,
            params,
          );
        }) as unknown as typeof DBOS.startWorkflow;

        await drainQueues(s1.deps);
        await s1.deps.runtime.settle();

        // All 3 old-version workflows are now `CANCELLED`, ZERO `:f1` workflows exist, and ALL 3 rows hold
        // `durable_handoff_at IS NOT NULL` while staying `running` (including the expired one — NOT `interrupted`!).
        for (const execId of [regSweep.run.id, regBootLive.run.id, regBootExp.run.id]) {
          const [oldWf] = await admin<{ status: string }[]>`
            select status from ${admin(DURABLE_SCHEMA)}.workflow_status
            where workflow_uuid = ${routineWorkflowId(execId)}
          `;
          expect(oldWf?.status).toBe("CANCELLED");
          const f1Wfs = await admin<{ workflow_uuid: string }[]>`
            select workflow_uuid from ${admin(DURABLE_SCHEMA)}.workflow_status
            where workflow_uuid = ${routineWorkflowId(execId, 1)}
          `;
          expect([...f1Wfs]).toHaveLength(0);
          const [row] = await s1.deps.db
            .select()
            .from(routineExecutions)
            .where(eq(routineExecutions.id, execId));
          expect(row?.status).toBe("running");
          expect(row?.durableHandoffAt).not.toBeNull();
        }

        // Path A (sweep): Unblock `regSweep` only and run `drainQueues` -> MUST immediately start `:f1`,
        // complete `regSweep` to `ok`, clear `durableHandoffAt`, and STILL protect `regBootExp` from `recoverInterrupted`!
        blockedForks.delete(routineWorkflowId(regSweep.run.id, 1));
        await drainQueues(s1.deps);
        await waitFor(async () => {
          const [row] = await s1.deps.db
            .select()
            .from(routineExecutions)
            .where(eq(routineExecutions.id, regSweep.run.id));
          return row?.status === "ok";
        });
        await s1.deps.runtime.settle();

        const [sweepAfter] = await s1.deps.db
          .select()
          .from(routineExecutions)
          .where(eq(routineExecutions.id, regSweep.run.id));
        expect(sweepAfter?.status).toBe("ok");
        expect(sweepAfter?.durableHandoffAt).toBeNull();
        const [sweepF1] = await admin<{ status: string }[]>`
          select status from ${admin(DURABLE_SCHEMA)}.workflow_status
          where workflow_uuid = ${routineWorkflowId(regSweep.run.id, 1)}
        `;
        expect(sweepF1?.status).toBe("SUCCESS");

        // `regBootExp` was STILL protected from `recoverInterrupted` (still `running` awaiting its handoff fork).
        const [expStillProtected] = await s1.deps.db
          .select()
          .from(routineExecutions)
          .where(eq(routineExecutions.id, regBootExp.run.id));
        expect(expStillProtected?.status).toBe("running");

        // Path B (restart): Restore `DBOS.startWorkflow`, stop Server #1, boot Server #2 on `DURABLE_VERSION = "2"`.
        // WITHOUT manually calling `drainQueues`, `resumeRoutineHandoffs` on boot MUST start `:f1` for BOTH
        // `regBootLive` (finishing `ok`) and `regBootExp` (closing cleanly as `time_limit`, NOT `interrupted`!).
        DBOS.startWorkflow = origStartWorkflow;
        await server1.stop();
        server1 = null;

        server2 = await startTestServer({
          env: { DATABASE_URL: url, DURABLE_VERSION: "2" },
          engine: "dbos",
          modelProvider: textProvider(() => "Boot handoff file body"),
        });
        const s2 = server2;
        await waitFor(async () => {
          const [liveRow] = await s2.deps.db
            .select()
            .from(routineExecutions)
            .where(eq(routineExecutions.id, regBootLive.run.id));
          const [expRow] = await s2.deps.db
            .select()
            .from(routineExecutions)
            .where(eq(routineExecutions.id, regBootExp.run.id));
          return liveRow?.status === "ok" && expRow?.status === "failed";
        });
        await s2.deps.runtime.settle();

        const [bootLiveAfter] = await s2.deps.db
          .select()
          .from(routineExecutions)
          .where(eq(routineExecutions.id, regBootLive.run.id));
        expect(bootLiveAfter?.status).toBe("ok");
        expect(bootLiveAfter?.durableHandoffAt).toBeNull();
        expect(
          await s2.deps.db
            .select()
            .from(files)
            .where(and(eq(files.workspaceId, workspaceId), eq(files.kind, "document"))),
        ).toHaveLength(2);

        const [bootExpAfter] = await s2.deps.db
          .select()
          .from(routineExecutions)
          .where(eq(routineExecutions.id, regBootExp.run.id));
        expect(bootExpAfter?.status).toBe("failed");
        expect(bootExpAfter?.reason).toBe("time_limit");
        expect(bootExpAfter?.durableHandoffAt).toBeNull();
        expect(
          await s2.deps.db
            .select()
            .from(debates)
            .where(eq(debates.id, `deb_${regBootExp.run.id}`)),
        ).toHaveLength(0);

        for (const execId of [regBootLive.run.id, regBootExp.run.id]) {
          const [f1] = await admin<{ status: string }[]>`
            select status from ${admin(DURABLE_SCHEMA)}.workflow_status
            where workflow_uuid = ${routineWorkflowId(execId, 1)}
          `;
          expect(f1?.status).toBe("SUCCESS");
        }
      } finally {
        DBOS.startWorkflow = origStartWorkflow;
        await server1?.stop();
        await server2?.stop();
        await admin.end({ timeout: 5 });
      }
    },
    2 * SERVER_TEST_MS,
  );

  test(
    "item 3: DBOS-recovered routine passes absolute deadlineAt to runtime.runFor() and deducts admission latency before calling the model",
    async () => {
      const url = await testDatabaseUrl("hard_rtn_deadline");
      const admin = postgres(url, { max: 2, onnotice: () => {} });
      let server1: RunningServer | null = null;
      let nowMs = Date.now();
      let modelCalls = 0;

      try {
        server1 = await startTestServer({
          env: { DATABASE_URL: url },
          engine: "dbos",
          now: () => new Date(nowMs),
          modelProvider: {
            kind: "fake",
            stream: (req) => {
              modelCalls++;
              return textProvider(() => "Should never run past deadline").stream(req);
            },
          },
        });
        const s1 = server1;
        const ana = await signedIn(s1, "Ana", "ana@hard-deadline.test");
        const { workspaceId, general } = await seedWorkspace(s1, ana, "Hard Deadline");
        const agt = await swapPrincipal(s1.deps.db, {
          id: newId("agt"),
          workspaceId,
          name: "Dani",
          handle: "dani",
          role: "support",
          instructions: "",
          model: "claude-haiku-5-5",
          ownerUserId: ana.user.id,
          appearance: { color: "blue", eyes: "dot", adornment: "none" },
        });
        if (!agt) throw new Error("agent insert failed");
        await s1.deps.db.insert(channelMemberships).values({
          channelId: general,
          memberType: "agent",
          memberId: agt.id,
        });

        const rtn = await insertRoutine(s1.deps, {
          workspaceId,
          active: true,
          createdBy: ana.user.id,
          author: { type: "person", id: ana.user.id },
          content: {
            name: "Deadline Admission Routine",
            prompt: "Run before deadline",
            agentId: agt.id,
            target: { kind: "channel", channelId: general },
            triggers: [{ kind: "webhook" }],
            policy: {
              missed: "once",
              missedWindowMin: 60,
              overlap: "skip",
              maxCostUsd: 2,
              maxSteps: 12,
              maxMinutes: 30,
              retries: 0,
              pauseAfterFailures: 3,
              alert: "off",
              review: false,
            },
          },
        });
        const reg = await registerFire(s1.deps, rtn.id, { trigger: "webhook", key: "dl-admit-1" });
        if (reg.duplicate) throw new Error("unexpected duplicate");

        // Pre-claim execution as `running` with 29m59s already elapsed (only 1s left before `deadlineAt`).
        const startedAt = new Date(nowMs - (30 * 60_000 - 1_000));
        const deadlineAt = new Date(nowMs + 1_000);
        await s1.deps.db
          .update(routineExecutions)
          .set({ status: "running", startedAt, deadlineAt })
          .where(eq(routineExecutions.id, reg.run.id));
        await s1.deps.db
          .update(routines)
          .set({ runningSince: startedAt, runningUntil: deadlineAt })
          .where(eq(routines.id, rtn.id));

        // Simulate 1.5s of queueing/admission delay inside `runtime.runFor()`'s admission check!
        const origSpent = s1.deps.ledger.spent;
        let delayed = false;
        s1.deps.ledger.spent = async (...args) => {
          if (!delayed) {
            delayed = true;
            nowMs += 1_500;
          }
          return origSpent.apply(s1.deps.ledger, args);
        };
        try {
          const out = await startRoutineRun(s1.deps, reg.run);
          expect(delayed).toBe(true);
          expect(out.status).toBe("failed");
          expect(out.reason).toBe("time_limit");
          expect(modelCalls).toBe(0);
          const [runRow] = await s1.deps.db
            .select()
            .from(runs)
            .where(eq(runs.id, out.runId ?? ""));
          expect(runRow).toMatchObject({ status: "failed", errorCode: "time_limit" });
        } finally {
          s1.deps.ledger.spent = origSpent;
        }
      } finally {
        await server1?.stop();
        await admin.end({ timeout: 5 });
      }
    },
    2 * SERVER_TEST_MS,
  );

  test(
    "round-1 regressions on Postgres 18: 52 expired handoffs all protected and drained, 21 debate start-intents rotate past 20 failures without stalling workflows, and lost commit ack leaves zero failure notices",
    async () => {
      const url = await testDatabaseUrl("hard_r1_regressions");
      const admin = postgres(url, { max: 4, onnotice: () => {} });
      let server1: RunningServer | null = null;
      const origStartWorkflow = DBOS.startWorkflow;

      try {
        server1 = await startTestServer({
          env: { DATABASE_URL: url },
          engine: "dbos",
          modelProvider: makeDebateProvider((_agent, synth) =>
            synth
              ? JSON.stringify({ summary: "Rotated debate done", decision: "Ship" })
              : debatePosition("Ship"),
          ),
        });
        const s1 = server1;
        const ana = await signedIn(s1, "Ana", "ana@hard-r1.test");
        const { workspaceId, general } = await seedWorkspace(s1, ana, "Hard R1");
        const agt = await swapPrincipal(s1.deps.db, {
          id: newId("agt"),
          workspaceId,
          name: "RegBot",
          handle: "regbot",
          role: "support",
          instructions: "",
          model: "claude-haiku-5-5",
          ownerUserId: ana.user.id,
          appearance: { color: "blue", eyes: "dot", adornment: "none" },
        });
        if (!agt) throw new Error("agent insert failed");
        await s1.deps.db.insert(channelMemberships).values({
          channelId: general,
          memberType: "agent",
          memberId: agt.id,
        });

        // 1. P2 regression (routines.ts): 52 expired routine handoffs (past the old 50 cap), each with a
        //    cancelled old workflow and `durable_handoff_at IS NOT NULL`. Block `:f1` only on #52 during
        //    drain #1 so we prove BOTH: (a) drain #1 paginates and recovers all 51 unblocked handoffs
        //    as `time_limit` (0 `interrupted`), AND (b) #52 stays protected from `recoverInterrupted`
        //    and recovers cleanly on drain #2!
        const expPolicy = {
          missed: "once" as const,
          missedWindowMin: 60,
          overlap: "skip" as const,
          maxCostUsd: 2,
          maxSteps: 12,
          maxMinutes: 30,
          retries: 0,
          pauseAfterFailures: 3,
          alert: "off" as const,
          review: false,
        };
        const expStart = new Date(Date.now() - 4 * 60 * 60_000);
        const expDeadline = new Date(Date.now() - STALE_GRACE_MS - 60_000);
        const handoffExecIds: string[] = [];
        for (let i = 0; i < 52; i++) {
          const rtn = await insertRoutine(s1.deps, {
            workspaceId,
            active: true,
            createdBy: ana.user.id,
            author: { type: "person", id: ana.user.id },
            content: {
              name: `Handoff Overflow ${i + 1}`,
              prompt: "Expired handoff",
              agentId: agt.id,
              target: { kind: "debate", agentIds: [agt.id], roundLimit: 1 },
              triggers: [{ kind: "webhook" }],
              policy: expPolicy,
            },
          });
          const reg = await registerFire(s1.deps, rtn.id, { trigger: "webhook", key: `ho-ovf-${i}` });
          if (reg.duplicate) throw new Error("unexpected duplicate");
          handoffExecIds.push(reg.run.id);
          await s1.deps.db
            .update(routineExecutions)
            .set({
              status: "running",
              startedAt: expStart,
              deadlineAt: expDeadline,
              durableHandoffAt: new Date(Date.now() - 10_000 + i),
            })
            .where(eq(routineExecutions.id, reg.run.id));
          await s1.deps.db
            .update(routines)
            .set({ runningSince: expStart, runningUntil: expDeadline })
            .where(eq(routines.id, rtn.id));
          await admin`
            insert into ${admin(DURABLE_SCHEMA)}.workflow_status
              (workflow_uuid, status, name, class_name, config_name, authenticated_user, assumed_role, authenticated_roles, request, output, error, executor_id, created_at, updated_at, application_version, application_id)
            values
              (${routineWorkflowId(reg.run.id)}, 'CANCELLED', 'routine', '', '', '', '', '[]', '{}', null, null, 'test', ${expStart.getTime()}, ${expStart.getTime()}, '1', 'vanr-durable')
            on conflict (workflow_uuid) do nothing
          `;
        }
        const blocked52Id = handoffExecIds[51] as string;
        const blockedWorkflowIds = new Set<string>([routineWorkflowId(blocked52Id, 1)]);
        DBOS.startWorkflow = ((target: unknown, params?: { workflowID?: string }) => {
          if (params?.workflowID && blockedWorkflowIds.has(params.workflowID)) {
            return async () => {
              throw new Error(`SIMULATED_BLOCKED_WF:${params.workflowID}`);
            };
          }
          return (origStartWorkflow as unknown as (t: unknown, p?: unknown) => unknown).call(
            DBOS,
            target,
            params,
          );
        }) as unknown as typeof DBOS.startWorkflow;

        await drainQueues(s1.deps);
        await s1.deps.runtime.settle();

        const first51Ids = handoffExecIds.slice(0, 51);
        const rowsAfterDrain1 = await s1.deps.db.select().from(routineExecutions);
        const byExecId1 = new Map(rowsAfterDrain1.map((r) => [r.id, r]));
        for (const id of first51Ids) {
          const row = byExecId1.get(id);
          expect(row?.status).toBe("failed");
          expect(row?.reason).toBe("time_limit");
          expect(row?.durableHandoffAt).toBeNull();
        }
        // #52 failed to start `:f1`, yet `recoverInterrupted` MUST NOT mark it `interrupted`!
        const row52AfterDrain1 = byExecId1.get(blocked52Id);
        expect(row52AfterDrain1?.status).toBe("running");
        expect(row52AfterDrain1?.reason).toBeNull();
        expect(row52AfterDrain1?.durableHandoffAt).not.toBeNull();

        // Unblock #52 and run drain #2 -> #52 completes through `:f1` as `time_limit`.
        blockedWorkflowIds.clear();
        await drainQueues(s1.deps);
        await s1.deps.runtime.settle();
        const [row52AfterDrain2] = await s1.deps.db
          .select()
          .from(routineExecutions)
          .where(eq(routineExecutions.id, blocked52Id));
        expect(row52AfterDrain2?.status).toBe("failed");
        expect(row52AfterDrain2?.reason).toBe("time_limit");
        expect(row52AfterDrain2?.durableHandoffAt).toBeNull();

        // 2. P2 regression (debates.ts): 21 debate start-intents where the first 20 permanently fail
        //    pre-insert DBOS dispatch, plus 1 already-recorded ERROR workflow (`deb_wf_recorded`).
        //    Tick 1 MUST still recover `deb_wf_recorded` (separate quota), and Tick 2 MUST rotate
        //    past the 20 failing intents to recover the 21st (`deb_si_21`)!
        const failingIntentIds = Array.from(
          { length: 20 },
          (_, i) => `deb_si_${String(i + 1).padStart(2, "0")}`,
        );
        const deb21Id = "deb_si_21";
        for (const id of [...failingIntentIds, deb21Id]) {
          blockedWorkflowIds.add(debateWorkflowId(id));
        }
        for (const id of [...failingIntentIds, deb21Id]) {
          await openDebate(s1.deps, {
            id,
            workspaceId,
            title: `Start Intent ${id}`,
            goal: "Verify rotating start-intent cursor",
            agentIds: [agt.id],
            roundLimit: 0,
            createdBy: { type: "person", id: ana.user.id },
            requesterUserId: ana.user.id,
            origin: { kind: "manual" },
          });
        }
        await s1.deps.runtime.settle();
        // Now unblock ONLY the 21st intent so ticks keep failing on the first 20.
        blockedWorkflowIds.delete(debateWorkflowId(deb21Id));

        // Seed 1 already-recorded debate with `durable_start_intent_at IS NULL` and an `ERROR` workflow.
        const recordedDebId = "deb_wf_recorded";
        await openDebate(s1.deps, {
          id: recordedDebId,
          workspaceId,
          title: "Already Recorded Workflow",
          goal: "Must not starve behind failing start-intents",
          agentIds: [agt.id],
          roundLimit: 0,
          createdBy: { type: "person", id: ana.user.id },
          requesterUserId: ana.user.id,
          origin: { kind: "manual" },
          deferAdvance: true,
        });
        await s1.deps.db
          .update(debates)
          .set({ durableStartIntentAt: null })
          .where(eq(debates.id, recordedDebId));
        const recAt = Date.now() - 30_000;
        await admin`
          insert into ${admin(DURABLE_SCHEMA)}.workflow_status
            (workflow_uuid, status, name, class_name, config_name, authenticated_user, assumed_role, authenticated_roles, request, output, error, executor_id, created_at, updated_at, application_version, application_id)
          values
            (${debateWorkflowId(recordedDebId)}, 'ERROR', 'debate', '', '', '', '', '[]', '{}', null, 'simulated prior failure', 'test', ${recAt}, ${recAt}, ${durableVersion()}, 'vanr-durable')
          on conflict (workflow_uuid) do nothing
        `;

        // Tick 1: tries first 20 failing intents, AND recovers `deb_wf_recorded` in the SAME tick!
        await debateDeadlines(s1.deps);
        await waitFor(async () => {
          const [rec] = await s1.deps.db.select().from(debates).where(eq(debates.id, recordedDebId));
          return rec?.status === "done";
        });
        await s1.deps.runtime.settle();

        // Tick 2: rotates startIntentCursor past `deb_si_20` and recovers `deb_si_21`!
        await debateDeadlines(s1.deps);
        await waitFor(async () => {
          const [d21] = await s1.deps.db.select().from(debates).where(eq(debates.id, deb21Id));
          return d21?.status === "done";
        });
        await s1.deps.runtime.settle();
        const [d21After] = await s1.deps.db.select().from(debates).where(eq(debates.id, deb21Id));
        expect(d21After?.status).toBe("done");
        expect(d21After?.durableStartIntentAt).toBeNull();
        const [wf21] = await admin<{ status: string }[]>`
          select status from ${admin(DURABLE_SCHEMA)}.workflow_status
          where workflow_uuid = ${debateWorkflowId(deb21Id)}
        `;
        expect(wf21?.status).toBe("SUCCESS");

        // 3. P2 regression (runtime.ts) on real PostgreSQL 18: lost commit acknowledgment after the
        //    reply + `runs.status = 'done'` transaction commits leaves `runs.status = 'done'`,
        //    valid `final_message_id`, and EXACTLY 1 message row (zero bogus `run.failed` notice).
        DBOS.startWorkflow = origStartWorkflow;
        const ackRtn = await insertRoutine(s1.deps, {
          workspaceId,
          active: true,
          createdBy: ana.user.id,
          author: { type: "person", id: ana.user.id },
          content: {
            name: "Postgres Lost Commit Ack",
            prompt: "Confirm deployment",
            agentId: agt.id,
            target: { kind: "channel", channelId: general },
            triggers: [{ kind: "webhook" }],
            policy: expPolicy,
          },
        });
        const regAck = await registerFire(s1.deps, ackRtn.id, { trigger: "webhook", key: "pg-lost-ack-1" });
        if (regAck.duplicate) throw new Error("unexpected duplicate");

        const origDb = s1.deps.db;
        let injectedPgLostAck = 0;
        s1.deps.db = new Proxy(origDb, {
          get(target, prop) {
            const value = Reflect.get(target, prop, target);
            if (prop !== "transaction") return typeof value === "function" ? value.bind(target) : value;
            return async (fn: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) => {
              const result = await (value as (...args: unknown[]) => Promise<unknown>).call(
                target,
                fn,
                ...rest,
              );
              const maybeMsg = result as { authorKind?: string; authorId?: string; runId?: string | null };
              if (
                maybeMsg &&
                maybeMsg.authorKind === "agent" &&
                maybeMsg.authorId === agt.id &&
                maybeMsg.runId &&
                injectedPgLostAck++ === 0
              ) {
                throw new Error("SIMULATED_PG_LOST_COMMIT_ACK");
              }
              return result;
            };
          },
        });
        let ackExec: Awaited<ReturnType<typeof startRoutineRun>>;
        try {
          ackExec = await startRoutineRun(s1.deps, regAck.run);
        } finally {
          s1.deps.db = origDb;
        }
        expect(injectedPgLostAck).toBe(1);
        expect(ackExec.status).toBe("ok");
        expect(ackExec.runId).toBeTruthy();
        expect(ackExec.messageId).toBeTruthy();
        const [ackRunRow] = await s1.deps.db
          .select()
          .from(runs)
          .where(eq(runs.id, ackExec.runId ?? ""));
        expect(ackRunRow?.status).toBe("done");
        expect(ackRunRow?.finalMessageId).toBe(ackExec.messageId);
        const ackMsgs = await s1.deps.db
          .select()
          .from(messages)
          .where(eq(messages.runId, ackExec.runId ?? ""));
        expect(ackMsgs).toHaveLength(1);
        expect(ackMsgs[0]?.id).toBe(ackExec.messageId ?? undefined);
      } finally {
        DBOS.startWorkflow = origStartWorkflow;
        await server1?.stop();
        await admin.end({ timeout: 5 });
      }
    },
    3 * SERVER_TEST_MS,
  );

  test(
    "round-2 regressions on Postgres 18: threaded failure notice + concurrent starter DELETE avoids 40P01 deadlock, and lost ACK + 2 failed receipt reads finishes done/answered",
    async () => {
      const url = await testDatabaseUrl("hard_r2_deadlock_ack");
      const admin = postgres(url, { max: 4, onnotice: () => {} });
      let server1: RunningServer | null = null;

      try {
        server1 = await startTestServer({
          env: { DATABASE_URL: url },
          engine: "dbos",
          modelProvider: fakeProvider(),
        });
        const s1 = server1;
        const ana = await signedIn(s1, "Ana", "ana@hard-r2.test");
        const { workspaceId, general } = await seedWorkspace(s1, ana, "Hard R2");
        const agt = await swapPrincipal(s1.deps.db, {
          id: newId("agt"),
          workspaceId,
          name: "LockBot",
          handle: "lockbot",
          role: "support",
          instructions: "",
          model: "claude-haiku-5-5",
          ownerUserId: ana.user.id,
          appearance: { color: "blue", eyes: "dot", adornment: "none" },
        });
        if (!agt) throw new Error("agent insert failed");
        await s1.deps.db.insert(channelMemberships).values({
          channelId: general,
          memberType: "agent",
          memberId: agt.id,
        });
        const [chanRow] = await s1.deps.db
          .select()
          .from(schema.channels)
          .where(eq(schema.channels.id, general));
        if (!chanRow) throw new Error("missing channel");

        // 1. P2 deadlock regression: threaded failure notice (`guard(tx)` locking `runs` + `countReply` locking starter)
        //    vs concurrent HTTP `DELETE /messages/:starterId` (locking starter -> `forgetMessageText` updating `runs`).
        //    Hold the failure notice transaction right after its `runs` lock so DELETE genuinely blocks on it (`pg_blocking_pids`),
        //    then release: consistent lock order (`messages(starter) -> runs(run)`) avoids SQLSTATE 40P01 / HTTP 500!
        const [starter] = await s1.deps.db
          .insert(messages)
          .values({
            id: newId("msg"),
            workspaceId,
            channelId: general,
            authorKind: "person",
            authorId: ana.user.id,
            body: "Starter that spawns thread",
            meta: { spawnsThread: true },
          })
          .returning();
        if (!starter) throw new Error("starter insert failed");

        let noticePaused!: () => void;
        const noticeAtBarrier = new Promise<void>((r) => {
          noticePaused = r;
        });
        let releaseNotice!: () => void;
        const noticeReleased = new Promise<void>((r) => {
          releaseNotice = r;
        });
        let noticePid: number | null = null;
        let armedBarrier = true;
        const origDb = s1.deps.db;
        s1.deps.db = new Proxy(origDb, {
          get(target, prop) {
            const value = Reflect.get(target, prop, target);
            if (prop !== "transaction") return typeof value === "function" ? value.bind(target) : value;
            return (fn: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) =>
              (value as (...a: unknown[]) => Promise<unknown>).call(
                target,
                async (tx: Record<string, unknown>) => {
                  const proxiedTx = new Proxy(tx, {
                    get(t, p) {
                      const tv = Reflect.get(t, p, t);
                      if (p !== "select") return typeof tv === "function" ? tv.bind(t) : tv;
                      return (...selectArgs: unknown[]) => {
                        const builder = (tv as (...a: unknown[]) => unknown).apply(t, selectArgs);
                        return new Proxy(builder as object, {
                          get(b, bp) {
                            const bv = Reflect.get(b, bp, b);
                            if (bp !== "from") return typeof bv === "function" ? bv.bind(b) : bv;
                            return (tbl: unknown) => {
                              const q = (bv as (x: unknown) => unknown).call(b, tbl);
                              if (tbl !== runs || !armedBarrier) return q;
                              const wrap = (obj: object): object =>
                                new Proxy(obj, {
                                  get(o, op) {
                                    if (op === "then") {
                                      return (ok: (v: unknown) => unknown, fail: (e: unknown) => unknown) =>
                                        (o as PromiseLike<unknown>)
                                          .then(async (rows) => {
                                            if (armedBarrier) {
                                              armedBarrier = false;
                                              const pidRows = (await (
                                                t.execute as (q: unknown) => Promise<{ pid: number }[]>
                                              )(sql`select pg_backend_pid() as pid`)) as { pid: number }[];
                                              noticePid = pidRows[0]?.pid ?? null;
                                              noticePaused();
                                              await noticeReleased;
                                            }
                                            return rows;
                                          }, fail)
                                          .then(ok, fail);
                                    }
                                    const ov = Reflect.get(o, op, o);
                                    if (typeof ov !== "function") return ov;
                                    return (...args: unknown[]) => {
                                      const next = ov.apply(o, args);
                                      return next && typeof next === "object" ? wrap(next as object) : next;
                                    };
                                  },
                                });
                              return wrap(q as object);
                            };
                          },
                        });
                      };
                    },
                  });
                  return fn(proxiedTx);
                },
                ...rest,
              );
          },
        });

        let deleteStatus = 0;
        let runDone: Promise<void> | null = null;
        try {
          const started = await s1.runtime.runFor({
            agent: agt,
            channel: chanRow,
            trigger: starter,
            deadlineAt: Date.now() - 1_000, // Immediately aborts and posts a threaded `time_limit` failure notice!
          });
          expect(started.ok).toBe(true);
          if (!started.ok) throw new Error("expected runFor ok");
          runDone = started.done;

          // Wait until the failure-notice tx has acquired its `runs` lock (and starter lock after fix).
          await noticeAtBarrier;
          expect(noticePid).not.toBeNull();

          // Issue real HTTP DELETE on the thread starter while the failure-notice tx holds its locks.
          const deleteReq = ana.browser.json(
            `/api/v1/workspaces/${workspaceId}/messages/${starter.id}`,
            "DELETE",
          );
          // Deterministically confirm via `pg_blocking_pids` that DELETE is blocked by the notice tx!
          await waitFor(async () => {
            const blocked = await admin<{ pid: number }[]>`
              select pid from pg_stat_activity
              where ${noticePid} = any(pg_blocking_pids(pid))
            `;
            return blocked.length > 0;
          });

          releaseNotice();
          const deleteRes = await deleteReq;
          deleteStatus = deleteRes.status;
          await runDone;
        } finally {
          releaseNotice();
          s1.deps.db = origDb;
        }
        // Must succeed with 204 (ZERO 40P01 deadlock / HTTP 500)!
        expect(deleteStatus).toBe(204);
        const [starterAfter] = await s1.deps.db
          .select({ deletedAt: messages.deletedAt, replyCount: messages.replyCount })
          .from(messages)
          .where(eq(messages.id, starter.id));
        expect(starterAfter?.deletedAt).not.toBeNull();
        expect(starterAfter?.replyCount).toBe(1);

        // 2. P2 lost-ACK + 2 failed receipt reads regression on real PostgreSQL 18:
        const completedEvents: Array<{ runId?: string; status?: string; messageId?: string | null }> = [];
        const off = s1.deps.hub.onPublish((_target, ev) => {
          if (ev.type === "run.completed") {
            completedEvents.push(ev as { runId?: string; status?: string; messageId?: string | null });
          }
        });
        let lostAckFired = false;
        let failedReadsLeft = 2;
        let targetRunId: string | null = null;
        s1.deps.db = new Proxy(origDb, {
          get(target, prop) {
            const value = Reflect.get(target, prop, target);
            if (prop === "transaction") {
              return async (fn: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) => {
                const res = await (value as (...a: unknown[]) => Promise<unknown>).call(target, fn, ...rest);
                const row = res as { authorKind?: string; authorId?: string; runId?: string | null };
                if (!lostAckFired && row?.authorKind === "agent" && row?.authorId === agt.id && row?.runId) {
                  lostAckFired = true;
                  targetRunId = row.runId ?? null;
                  throw new Error("SIMULATED_PG_LOST_ACK");
                }
                return res;
              };
            }
            if (prop === "select") {
              return (...selectArgs: unknown[]) => {
                const builder = (value as (...a: unknown[]) => unknown).apply(target, selectArgs);
                return new Proxy(builder as object, {
                  get(b, p) {
                    const v = Reflect.get(b, p, b);
                    if (p !== "from") return typeof v === "function" ? v.bind(b) : v;
                    return (tbl: unknown) => {
                      const q = (v as (x: unknown) => unknown).call(b, tbl);
                      if (tbl === runs && lostAckFired && failedReadsLeft > 0) {
                        failedReadsLeft--;
                        const rejectProxy = (obj: object): object =>
                          new Proxy(obj, {
                            get(o, op) {
                              if (op === "then") {
                                return (ok: unknown, fail: (e: unknown) => unknown) =>
                                  Promise.reject(new Error("SIMULATED_PG_RECEIPT_READ_FAIL")).then(
                                    ok as never,
                                    fail,
                                  );
                              }
                              if (op === "catch") {
                                return (fail: (e: unknown) => unknown) =>
                                  Promise.reject(new Error("SIMULATED_PG_RECEIPT_READ_FAIL")).catch(fail);
                              }
                              const ov = Reflect.get(o, op, o);
                              if (typeof ov !== "function") return ov;
                              return (...args: unknown[]) => {
                                const next = ov.apply(o, args);
                                return next && typeof next === "object" ? rejectProxy(next as object) : next;
                              };
                            },
                          });
                        return rejectProxy(q as object);
                      }
                      return q;
                    };
                  },
                });
              };
            }
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        try {
          const postRes = await ana.browser.json(
            `/api/v1/workspaces/${workspaceId}/channels/${general}/messages`,
            "POST",
            { body: `@${agt.handle} confirm pg receipt`, clientId: "pg-r2-ack-2" },
          );
          expect(postRes.status).toBe(201);
          const triggerMsg = (await postRes.json()) as { id: string };
          await s1.deps.runtime.settle();
          expect(lostAckFired).toBe(true);
          expect(failedReadsLeft).toBe(0);
          expect(targetRunId).toBeTruthy();

          const [runRow] = await origDb
            .select()
            .from(runs)
            .where(eq(runs.id, targetRunId ?? ""));
          expect(runRow?.status).toBe("done");
          expect(runRow?.finalMessageId).toBeTruthy();

          const [dispatch] = await origDb
            .select()
            .from(schema.messageDispatches)
            .where(
              and(
                eq(schema.messageDispatches.messageId, triggerMsg.id),
                eq(schema.messageDispatches.agentId, agt.id),
              ),
            );
          expect(dispatch?.state).toBe("handled");
          expect(dispatch?.status).toBe("answered");
          expect(completedEvents.filter((e) => e.runId === targetRunId)).toEqual([
            expect.objectContaining({
              runId: targetRunId,
              status: "done",
              messageId: runRow?.finalMessageId,
            }),
          ]);
          const runMsgs = await origDb
            .select()
            .from(messages)
            .where(eq(messages.runId, targetRunId ?? ""));
          expect(runMsgs).toHaveLength(1);
          expect(runMsgs[0]?.id).toBe(runRow?.finalMessageId ?? undefined);
        } finally {
          s1.deps.db = origDb;
          off();
        }

        // 3. Round-3 P2 regression on real PostgreSQL 18: committed public reply + lost ACK + ALL
        //    subsequent `runs` reads fail (including guard tx + finish()'s zero-row fallback) MUST NOT
        //    emit `run.completed: failed` or mark `messageDispatches` as `failed`!
        {
          const completedEvents3: Array<{ runId?: string; status?: string; messageId?: string | null }> = [];
          const off3 = s1.deps.hub.onPublish((_t, ev) => {
            if (ev.type === "run.completed") {
              completedEvents3.push(ev as { runId?: string; status?: string; messageId?: string | null });
            }
          });
          let lostAck3 = false;
          let targetRunId3: string | null = null;
          let failedReads3 = 0;
          const rejectChain = (obj: object): object =>
            new Proxy(obj, {
              get(o, op) {
                if (op === "then") {
                  return (ok: unknown, fail: (e: unknown) => unknown) =>
                    Promise.reject(new Error("SIMULATED_PG_ALL_RUN_READS_DOWN")).then(ok as never, fail);
                }
                if (op === "catch") {
                  return (fail: (e: unknown) => unknown) =>
                    Promise.reject(new Error("SIMULATED_PG_ALL_RUN_READS_DOWN")).catch(fail);
                }
                const ov = Reflect.get(o, op, o);
                if (typeof ov !== "function") return ov;
                return (...args: unknown[]) => {
                  const next = ov.apply(o, args);
                  return next && typeof next === "object" ? rejectChain(next as object) : next;
                };
              },
            });
          const wrapSelectRunsDown = (target: object, prop: string | symbol) => {
            const value = Reflect.get(target, prop, target);
            if (prop === "select") {
              return (...selectArgs: unknown[]) => {
                const builder = (value as (...a: unknown[]) => unknown).apply(target, selectArgs);
                return new Proxy(builder as object, {
                  get(b, p) {
                    const v = Reflect.get(b, p, b);
                    if (p !== "from") return typeof v === "function" ? v.bind(b) : v;
                    return (tbl: unknown) => {
                      const q = (v as (x: unknown) => unknown).call(b, tbl);
                      if (tbl === runs && lostAck3) {
                        failedReads3++;
                        return rejectChain(q as object);
                      }
                      return q;
                    };
                  },
                });
              };
            }
            return typeof value === "function" ? value.bind(target) : value;
          };
          s1.deps.db = new Proxy(origDb, {
            get(target, prop) {
              if (prop === "transaction") {
                const txFn = Reflect.get(target, prop, target) as (
                  fn: (tx: unknown) => Promise<unknown>,
                  ...r: unknown[]
                ) => Promise<unknown>;
                return async (fn: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) => {
                  const res = await txFn.call(
                    target,
                    async (tx: unknown) => {
                      const proxiedTx = new Proxy(tx as object, {
                        get(t, p) {
                          return wrapSelectRunsDown(t, p);
                        },
                      });
                      return fn(proxiedTx);
                    },
                    ...rest,
                  );
                  const row = res as { authorKind?: string; authorId?: string; runId?: string | null };
                  if (!lostAck3 && row?.authorKind === "agent" && row?.authorId === agt.id && row?.runId) {
                    lostAck3 = true;
                    targetRunId3 = row.runId ?? null;
                    throw new Error("SIMULATED_PG_LOST_ACK_ALL_DOWN");
                  }
                  return res;
                };
              }
              return wrapSelectRunsDown(target, prop);
            },
          });
          try {
            const postRes3 = await ana.browser.json(
              `/api/v1/workspaces/${workspaceId}/channels/${general}/messages`,
              "POST",
              { body: `@${agt.handle} confirm pg zero-row finish`, clientId: "pg-r3-zero-row" },
            );
            expect(postRes3.status).toBe(201);
            const triggerMsg3 = (await postRes3.json()) as { id: string };
            await s1.deps.runtime.settle();
            expect(lostAck3).toBe(true);
            expect(failedReads3).toBeGreaterThanOrEqual(4);
            expect(targetRunId3).toBeTruthy();

            const [runRow3] = await origDb
              .select()
              .from(runs)
              .where(eq(runs.id, targetRunId3 ?? ""));
            expect(runRow3?.status).toBe("done");
            expect(runRow3?.finalMessageId).toBeTruthy();
            expect(completedEvents3.filter((e) => e.runId === targetRunId3)).toEqual([]);
            const [dispatch3] = await origDb
              .select()
              .from(schema.messageDispatches)
              .where(
                and(
                  eq(schema.messageDispatches.messageId, triggerMsg3.id),
                  eq(schema.messageDispatches.agentId, agt.id),
                ),
              );
            expect(dispatch3?.status).not.toBe("failed");
          } finally {
            s1.deps.db = origDb;
            off3();
          }
        }
      } finally {
        await server1?.stop();
        await admin.end({ timeout: 5 });
      }
    },
    2 * SERVER_TEST_MS,
  );

  test(
    "round-4 regressions on Postgres 18: unresolved zero-row finish defers onRunEnd and recovers on tick/boot, and reply commit racing boot cleanup rolls back",
    async () => {
      const url = await testDatabaseUrl("hard_r4_finish_rollback");
      const admin = postgres(url, { max: 4, onnotice: () => {} });
      let server1: RunningServer | null = null;

      try {
        server1 = await startTestServer({
          env: { DATABASE_URL: url },
          engine: "dbos",
          modelProvider: fakeProvider(),
        });
        const s1 = server1;
        const ana = await signedIn(s1, "Ana", "ana@hard-r4.test");
        const { workspaceId, general } = await seedWorkspace(s1, ana, "Hard R4");
        const agt = await swapPrincipal(s1.deps.db, {
          id: newId("agt"),
          workspaceId,
          name: "R4PgBot",
          handle: "r4pgbot",
          role: "support",
          instructions: "",
          model: "claude-haiku-5-5",
          ownerUserId: ana.user.id,
          appearance: { color: "blue", eyes: "dot", adornment: "none" },
        });
        if (!agt) throw new Error("agent insert failed");
        await s1.deps.db.insert(channelMemberships).values({
          channelId: general,
          memberType: "agent",
          memberId: agt.id,
        });

        const origDb = s1.deps.db;
        const runEnds: Array<{ runId: string; status: string; errorCode: string | null }> = [];
        const completedEvents: Array<{
          runId?: string;
          status?: string;
          messageId?: string | null;
          errorCode?: string;
        }> = [];
        s1.runtime.onRunEnd((end) => {
          runEnds.push({ runId: end.runId, status: end.status, errorCode: end.errorCode });
        });
        const off = s1.deps.hub.onPublish((_t, ev) => {
          if (ev.type === "run.completed") {
            completedEvents.push(
              ev as { runId?: string; status?: string; messageId?: string | null; errorCode?: string },
            );
          }
        });

        const rejectChain = (obj: object, message: string): object =>
          new Proxy(obj, {
            get(qb, qp) {
              if (qp === "then") {
                return (ok: unknown, reject: (e: unknown) => unknown) =>
                  Promise.reject(new Error(message)).then(ok as never, reject);
              }
              if (qp === "catch") {
                return (reject: (e: unknown) => unknown) => Promise.reject(new Error(message)).catch(reject);
              }
              const qv = Reflect.get(qb, qp, qb);
              if (typeof qv !== "function") return qv;
              return (...args: unknown[]) => {
                const next = qv.apply(qb, args);
                return next && typeof next === "object" ? rejectChain(next as object, message) : next;
              };
            },
          });

        try {
          // 1. P2 on real PostgreSQL 18: unresolved zero-row finish defers `onRunEnd` until reads recover,
          //    then `tick()` finalizes dispatch, 👀 reaction, issue session, `run.completed`, and `onRunEnd` once.
          const createIssueRes = await ana.browser.json(`/api/v1/workspaces/${workspaceId}/issues`, "POST", {
            title: "PG R4 Unresolved Finish",
          });
          expect(createIssueRes.status).toBe(201);
          const issue = (await createIssueRes.json()) as { id: string };

          let lostAck = false;
          let unresolvedRunId: string | null = null;
          const wrapSelectRunsDown = (target: object, prop: string | symbol) => {
            const value = Reflect.get(target, prop, target);
            if (prop === "select") {
              return (...selectArgs: unknown[]) => {
                const builder = (value as (...a: unknown[]) => unknown).apply(target, selectArgs);
                return new Proxy(builder as object, {
                  get(b, p) {
                    const v = Reflect.get(b, p, b);
                    if (p !== "from") return typeof v === "function" ? v.bind(b) : v;
                    return (tbl: unknown) => {
                      const q = (v as (x: unknown) => unknown).call(b, tbl);
                      if (tbl === runs && lostAck) {
                        return rejectChain(q as object, "SIMULATED_PG_R4_RUN_READ_DOWN");
                      }
                      return q;
                    };
                  },
                });
              };
            }
            return typeof value === "function" ? value.bind(target) : value;
          };
          s1.deps.db = new Proxy(origDb, {
            get(target, prop) {
              if (prop === "transaction") {
                const txFn = Reflect.get(target, prop, target) as (
                  fn: (tx: unknown) => Promise<unknown>,
                  ...r: unknown[]
                ) => Promise<unknown>;
                return async (fn: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) => {
                  const res = await txFn.call(
                    target,
                    async (tx: unknown) =>
                      fn(
                        new Proxy(tx as object, {
                          get(t, p) {
                            return wrapSelectRunsDown(t, p);
                          },
                        }),
                      ),
                    ...rest,
                  );
                  const row = res as { authorKind?: string; authorId?: string; runId?: string | null };
                  if (!lostAck && row?.authorKind === "agent" && row?.authorId === agt.id && row?.runId) {
                    lostAck = true;
                    unresolvedRunId = row.runId ?? null;
                    throw new Error("SIMULATED_PG_R4_LOST_ACK");
                  }
                  return res;
                };
              }
              return wrapSelectRunsDown(target, prop);
            },
          });
          try {
            const delRes = await ana.browser.json(
              `/api/v1/workspaces/${workspaceId}/issues/${issue.id}`,
              "PATCH",
              { delegate: { type: "agent", id: agt.id } },
            );
            expect(delRes.status).toBe(200);
            await s1.deps.runtime.settle();
            expect(lostAck).toBe(true);
            expect(unresolvedRunId).toBeTruthy();
          } finally {
            s1.deps.db = origDb;
          }
          const runId1 = unresolvedRunId ?? "";
          const [runRow1] = await origDb.select().from(runs).where(eq(runs.id, runId1));
          const [session1] = await origDb
            .select()
            .from(schema.issueSessions)
            .where(eq(schema.issueSessions.issueId, issue.id));
          if (!session1?.messageId) throw new Error("missing PG issue session trigger");
          expect(runRow1?.status).toBe("done");
          expect(runEnds.filter((e) => e.runId === runId1)).toEqual([]);
          expect(completedEvents.filter((e) => e.runId === runId1)).toEqual([]);

          await s1.runtime.tick();
          await s1.deps.runtime.settle();

          expect(runEnds.filter((e) => e.runId === runId1)).toEqual([
            { runId: runId1, status: "done", errorCode: null },
          ]);
          expect(completedEvents.filter((e) => e.runId === runId1)).toEqual([
            expect.objectContaining({ runId: runId1, status: "done", messageId: runRow1?.finalMessageId }),
          ]);
          const [dispatch1] = await origDb
            .select()
            .from(schema.messageDispatches)
            .where(
              and(
                eq(schema.messageDispatches.messageId, session1.messageId),
                eq(schema.messageDispatches.agentId, agt.id),
              ),
            );
          expect(dispatch1?.state).toBe("handled");
          expect(dispatch1?.status).toBe("answered");
          const acks1 = await origDb
            .select()
            .from(schema.emojiReactions)
            .where(
              and(
                eq(schema.emojiReactions.messageId, session1.messageId),
                eq(schema.emojiReactions.actorId, agt.id),
                eq(schema.emojiReactions.reaction, "👀"),
              ),
            );
          expect(acks1).toHaveLength(0);
          const [session1After] = await origDb
            .select()
            .from(schema.issueSessions)
            .where(eq(schema.issueSessions.issueId, issue.id));
          expect(session1After?.state).toBe("complete");
          expect(await origDb.select().from(messages).where(eq(messages.runId, runId1))).toHaveLength(1);

          // 1b. Boot `cleanupInterruptedRuns()` on real PostgreSQL 18 also reconciles a terminal `done` run's
          //     lingering `claimed` dispatch to `handled/answered` (while keeping a truly interrupted active run `claimed`).
          const [bootDoneTrigger] = await origDb
            .insert(messages)
            .values({
              id: newId("msg"),
              workspaceId,
              channelId: general,
              authorKind: "person",
              authorId: ana.user.id,
              body: "PG boot terminal dispatch trigger",
            })
            .returning();
          if (!bootDoneTrigger) throw new Error("missing bootDoneTrigger");
          await origDb.insert(schema.messageDispatches).values({
            messageId: bootDoneTrigger.id,
            agentId: agt.id,
            state: "claimed",
            runId: runId1,
          });
          await s1.runtime.cleanupInterruptedRuns();
          const [bootDoneDispatch] = await origDb
            .select()
            .from(schema.messageDispatches)
            .where(
              and(
                eq(schema.messageDispatches.messageId, bootDoneTrigger.id),
                eq(schema.messageDispatches.agentId, agt.id),
              ),
            );
          expect(bootDoneDispatch?.state).toBe("handled");
          expect(bootDoneDispatch?.status).toBe("answered");

          // 2. P3 on real PostgreSQL 18: boot cleanup finalizing the run right before `post()`'s transaction
          //    causes `linked(tx, inserted)` to roll back the reply insert and reconcile against `failed/interrupted`.
          let injectedCleanup = false;
          let overlapRunId: string | null = null;
          s1.deps.db = new Proxy(origDb, {
            get(target, prop) {
              const value = Reflect.get(target, prop, target);
              if (prop !== "insert") return typeof value === "function" ? value.bind(target) : value;
              return (tbl: unknown) => {
                const builder = (value as (t: unknown) => unknown).call(target, tbl);
                if (tbl !== schema.runEvents) return builder;
                return new Proxy(builder as object, {
                  get(b, p) {
                    const v = Reflect.get(b, p, b);
                    if (p !== "values") return typeof v === "function" ? v.bind(b) : v;
                    return (row: { kind?: string; runId?: string }) => {
                      const q = (v as (r: unknown) => PromiseLike<unknown>).call(b, row);
                      if (row?.kind !== "text" || injectedCleanup) return q;
                      return new Proxy(q as object, {
                        get(qo, qp) {
                          if (qp === "then") {
                            return (ok: (x: unknown) => unknown, fail: (e: unknown) => unknown) =>
                              q
                                .then(async (res) => {
                                  if (!injectedCleanup) {
                                    injectedCleanup = true;
                                    overlapRunId = row.runId ?? null;
                                    const prevDb = s1.deps.db;
                                    s1.deps.db = origDb;
                                    try {
                                      await s1.runtime.cleanupInterruptedRuns();
                                    } finally {
                                      s1.deps.db = prevDb;
                                    }
                                  }
                                  return res;
                                }, fail)
                                .then(ok, fail);
                          }
                          const qv = Reflect.get(qo, qp, qo);
                          return typeof qv === "function" ? qv.bind(qo) : qv;
                        },
                      });
                    };
                  },
                });
              };
            },
          });
          try {
            const postRes = await ana.browser.json(
              `/api/v1/workspaces/${workspaceId}/channels/${general}/messages`,
              "POST",
              { body: `@${agt.handle} pg overlap boot cleanup`, clientId: "pg-r4-overlap" },
            );
            expect(postRes.status).toBe(201);
            const triggerMsg = (await postRes.json()) as { id: string };
            await s1.deps.runtime.settle();
            expect(injectedCleanup).toBe(true);
            expect(overlapRunId).toBeTruthy();
            const runId2 = overlapRunId ?? "";

            const [runRow2] = await origDb.select().from(runs).where(eq(runs.id, runId2));
            expect(runRow2?.status).toBe("failed");
            expect(runRow2?.errorCode).toBe("interrupted");
            expect(runRow2?.finalMessageId).toBeNull();
            expect(await origDb.select().from(messages).where(eq(messages.runId, runId2))).toHaveLength(0);
            expect(completedEvents.filter((e) => e.runId === runId2)).toEqual([
              expect.objectContaining({
                runId: runId2,
                status: "failed",
                errorCode: "interrupted",
                messageId: null,
              }),
            ]);
            expect(runEnds.filter((e) => e.runId === runId2)).toEqual([
              { runId: runId2, status: "failed", errorCode: "interrupted" },
            ]);
            const [dispatch2] = await origDb
              .select()
              .from(schema.messageDispatches)
              .where(
                and(
                  eq(schema.messageDispatches.messageId, triggerMsg.id),
                  eq(schema.messageDispatches.agentId, agt.id),
                ),
              );
            expect(dispatch2?.state).toBe("handled");
            expect(dispatch2?.status).toBe("failed");
          } finally {
            s1.deps.db = origDb;
          }
        } finally {
          s1.deps.db = origDb;
          off();
        }
      } finally {
        await server1?.stop();
        await admin.end({ timeout: 5 });
      }
    },
    2 * SERVER_TEST_MS,
  );

  test(
    "round-5 regressions on Postgres 18: acked-reply failed finish, failed private draft recovery, retryable reaction delete, and non-duplicate message.posted on effectsPending retry",
    async () => {
      const url = await testDatabaseUrl("hard_r5_finish_monotonic");
      const admin = postgres(url, { max: 4, onnotice: () => {} });
      let server1: RunningServer | null = null;

      try {
        server1 = await startTestServer({
          env: { DATABASE_URL: url },
          engine: "dbos",
          modelProvider: noRunnerFor(fakeProvider(), "r5pgcodexdraft"),
        });
        const s1 = server1;
        const ana = await signedIn(s1, "Ana", "ana@hard-r5.test");
        const { workspaceId, general } = await seedWorkspace(s1, ana, "Hard R5");
        const pubBot = await swapPrincipal(s1.deps.db, {
          id: newId("agt"),
          workspaceId,
          name: "R5PgPub",
          handle: "r5pgpub",
          role: "support",
          instructions: "",
          model: "claude-haiku-5-5",
          ownerUserId: ana.user.id,
          appearance: { color: "blue", eyes: "dot", adornment: "none" },
        });
        const codexDraftBot = await swapPrincipal(s1.deps.db, {
          id: newId("agt"),
          workspaceId,
          name: "R5PgCodexDraft",
          handle: "r5pgcodexdraft",
          role: "support",
          instructions: "",
          model: "claude-haiku-5-5",
          ownerUserId: ana.user.id,
          appearance: { color: "purple", eyes: "dot", adornment: "none" },
        });
        if (!pubBot || !codexDraftBot) throw new Error("agent insert failed");
        await s1.deps.db.insert(channelMemberships).values([
          { channelId: general, memberType: "agent", memberId: pubBot.id, draftFirst: false },
          { channelId: general, memberType: "agent", memberId: codexDraftBot.id, draftFirst: true },
        ]);

        const origDb = s1.deps.db;
        const runEnds: Array<{ runId: string; status: string; errorCode: string | null }> = [];
        const completedEvents: Array<{
          runId?: string;
          status?: string;
          messageId?: string | null;
          errorCode?: string;
        }> = [];
        const postedMessageIds: string[] = [];
        const draftEvents: Array<{ draft?: { id?: string; runId?: string } }> = [];
        s1.runtime.onRunEnd((end) => {
          runEnds.push({ runId: end.runId, status: end.status, errorCode: end.errorCode });
        });
        const off = s1.deps.hub.onPublish((_t, ev) => {
          if (ev.type === "run.completed") {
            completedEvents.push(
              ev as { runId?: string; status?: string; messageId?: string | null; errorCode?: string },
            );
          } else if (ev.type === "message.posted") {
            const msg = (ev as { message?: { id?: string } }).message;
            if (msg?.id) postedMessageIds.push(msg.id);
          } else if (ev.type === "draft.created") {
            draftEvents.push(ev as { draft?: { id?: string; runId?: string } });
          }
        });

        const rejectChain = (obj: object, message: string): object =>
          new Proxy(obj, {
            get(qb, qp) {
              if (qp === "then") {
                return (ok: unknown, reject: (e: unknown) => unknown) =>
                  Promise.reject(new Error(message)).then(ok as never, reject);
              }
              if (qp === "catch") {
                return (reject: (e: unknown) => unknown) => Promise.reject(new Error(message)).catch(reject);
              }
              const qv = Reflect.get(qb, qp, qb);
              if (typeof qv !== "function") return qv;
              return (...args: unknown[]) => {
                const next = qv.apply(qb, args);
                return next && typeof next === "object" ? rejectChain(next as object, message) : next;
              };
            },
          });

        const triggerLostAckAllReadsDown = async (opts: {
          issueTitle?: string;
          agent: typeof pubBot;
          isDraft: boolean;
          clientId?: string;
        }) => {
          let issueId: string | null = null;
          if (opts.issueTitle) {
            const createRes = await ana.browser.json(`/api/v1/workspaces/${workspaceId}/issues`, "POST", {
              title: opts.issueTitle,
            });
            expect(createRes.status).toBe(201);
            issueId = ((await createRes.json()) as { id: string }).id;
          }
          let lostAckFired = false;
          let targetRunId: string | null = null;
          const wrapSelectRunsDown = (target: object, prop: string | symbol) => {
            const value = Reflect.get(target, prop, target);
            if (prop === "select") {
              return (...selectArgs: unknown[]) => {
                const builder = (value as (...a: unknown[]) => unknown).apply(target, selectArgs);
                return new Proxy(builder as object, {
                  get(b, p) {
                    const v = Reflect.get(b, p, b);
                    if (p !== "from") return typeof v === "function" ? v.bind(b) : v;
                    return (tbl: unknown) => {
                      const q = (v as (x: unknown) => unknown).call(b, tbl);
                      if (tbl === runs && lostAckFired) {
                        return rejectChain(q as object, "SIMULATED_PG_R5_RUN_READ_DOWN");
                      }
                      return q;
                    };
                  },
                });
              };
            }
            return typeof value === "function" ? value.bind(target) : value;
          };
          s1.deps.db = new Proxy(origDb, {
            get(target, prop) {
              if (prop === "transaction") {
                const txFn = Reflect.get(target, prop, target) as (
                  fn: (tx: unknown) => Promise<unknown>,
                  ...r: unknown[]
                ) => Promise<unknown>;
                return async (fn: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) => {
                  const res = await txFn.call(
                    target,
                    async (tx: unknown) =>
                      fn(
                        new Proxy(tx as object, {
                          get(t, p) {
                            return wrapSelectRunsDown(t, p);
                          },
                        }),
                      ),
                    ...rest,
                  );
                  const row = res as {
                    authorKind?: string;
                    authorId?: string;
                    agentId?: string;
                    runId?: string | null;
                  };
                  const matched = opts.isDraft
                    ? row?.agentId === opts.agent.id && Boolean(row?.runId)
                    : row?.authorKind === "agent" && row?.authorId === opts.agent.id && Boolean(row?.runId);
                  if (!lostAckFired && matched) {
                    lostAckFired = true;
                    targetRunId = row.runId ?? null;
                    throw new Error("SIMULATED_PG_R5_LOST_ACK");
                  }
                  return res;
                };
              }
              return wrapSelectRunsDown(target, prop);
            },
          });
          let triggerMessageId = "";
          try {
            if (issueId) {
              const delRes = await ana.browser.json(
                `/api/v1/workspaces/${workspaceId}/issues/${issueId}`,
                "PATCH",
                { delegate: { type: "agent", id: opts.agent.id } },
              );
              expect(delRes.status).toBe(200);
            } else {
              const postRes = await ana.browser.json(
                `/api/v1/workspaces/${workspaceId}/channels/${general}/messages`,
                "POST",
                { body: `@${opts.agent.handle} pg trigger r5`, clientId: opts.clientId ?? newId("c") },
              );
              expect(postRes.status).toBe(201);
              triggerMessageId = ((await postRes.json()) as { id: string }).id;
            }
            await s1.deps.runtime.settle();
            expect(lostAckFired).toBe(true);
            expect(targetRunId).toBeTruthy();
          } finally {
            s1.deps.db = origDb;
          }
          if (issueId) {
            const [session] = await origDb
              .select()
              .from(schema.issueSessions)
              .where(eq(schema.issueSessions.issueId, issueId));
            if (!session?.messageId) throw new Error("missing PG issue session trigger");
            triggerMessageId = session.messageId;
          }
          return { issueId, runId: targetRunId ?? "", triggerMessageId };
        };

        try {
          // 1. P2: Failed top-level `finish()` update after acknowledged reply commit.
          {
            await reinstatePrincipal(origDb, pubBot.id);
            const createRes = await ana.browser.json(`/api/v1/workspaces/${workspaceId}/issues`, "POST", {
              title: "PG R5 Acked Reply Failed Finish",
            });
            expect(createRes.status).toBe(201);
            const issue = (await createRes.json()) as { id: string };
            let failedFinishUpdate = false;
            s1.deps.db = new Proxy(origDb, {
              get(target, prop) {
                const value = Reflect.get(target, prop, target);
                if (prop !== "update") return typeof value === "function" ? value.bind(target) : value;
                return (tbl: unknown) => {
                  const builder = (value as (t: unknown) => unknown).call(target, tbl);
                  if (tbl !== runs) return builder;
                  return new Proxy(builder as object, {
                    get(b, p) {
                      const v = Reflect.get(b, p, b);
                      if (p !== "set") return typeof v === "function" ? v.bind(b) : v;
                      return (vals: { status?: string }) => {
                        const q = (v as (x: unknown) => unknown).call(b, vals);
                        if (vals?.status === "done" && !failedFinishUpdate) {
                          failedFinishUpdate = true;
                          return rejectChain(q as object, "SIMULATED_PG_R5_FINISH_UPDATE_FAIL");
                        }
                        return q;
                      };
                    },
                  });
                };
              },
            });
            try {
              const delRes = await ana.browser.json(
                `/api/v1/workspaces/${workspaceId}/issues/${issue.id}`,
                "PATCH",
                { delegate: { type: "agent", id: pubBot.id } },
              );
              expect(delRes.status).toBe(200);
              await s1.deps.runtime.settle();
              expect(failedFinishUpdate).toBe(true);
            } finally {
              s1.deps.db = origDb;
            }
            const [sess1] = await origDb
              .select()
              .from(schema.issueSessions)
              .where(eq(schema.issueSessions.issueId, issue.id));
            if (!sess1?.runId || !sess1.messageId) throw new Error("missing PG session 1");
            const [run1] = await origDb.select().from(runs).where(eq(runs.id, sess1.runId));
            expect(run1?.status).toBe("done");
            expect(runEnds.filter((e) => e.runId === sess1.runId)).toEqual([]);
            expect(completedEvents.filter((e) => e.runId === sess1.runId)).toEqual([]);

            await s1.runtime.tick();
            await s1.deps.runtime.settle();
            expect(runEnds.filter((e) => e.runId === sess1.runId)).toEqual([
              { runId: sess1.runId, status: "done", errorCode: null },
            ]);
            expect(completedEvents.filter((e) => e.runId === sess1.runId)).toEqual([
              expect.objectContaining({
                runId: sess1.runId,
                status: "done",
                messageId: run1?.finalMessageId,
              }),
            ]);
            expect(postedMessageIds.filter((id) => id === run1?.finalMessageId)).toHaveLength(1);
            const [sess1After] = await origDb
              .select()
              .from(schema.issueSessions)
              .where(eq(schema.issueSessions.issueId, issue.id));
            expect(sess1After?.state).toBe("complete");
            const [disp1] = await origDb
              .select()
              .from(schema.messageDispatches)
              .where(
                and(
                  eq(schema.messageDispatches.messageId, sess1.messageId),
                  eq(schema.messageDispatches.agentId, pubBot.id),
                ),
              );
            expect(disp1?.state).toBe("handled");
            expect(disp1?.status).toBe("answered");
          }

          // 2. P3: Lost-ACK committed failed private draft recovers `draft.created` once.
          {
            await reinstatePrincipal(origDb, codexDraftBot.id);
            const { runId, triggerMessageId } = await triggerLostAckAllReadsDown({
              agent: codexDraftBot,
              isDraft: true,
              clientId: "pg-r5-failed-draft",
            });
            const drafts = await origDb
              .select()
              .from(schema.agentDrafts)
              .where(eq(schema.agentDrafts.runId, runId));
            expect(drafts).toHaveLength(1);
            expect(draftEvents.filter((e) => e.draft?.runId === runId)).toEqual([]);

            await s1.runtime.tick();
            await s1.deps.runtime.settle();
            expect(draftEvents.filter((e) => e.draft?.runId === runId)).toEqual([
              expect.objectContaining({ draft: expect.objectContaining({ id: drafts[0]?.id, runId }) }),
            ]);
            expect(completedEvents.filter((e) => e.runId === runId)).toEqual([
              expect.objectContaining({
                runId,
                status: "failed",
                errorCode: "harness.no_environment",
                messageId: null,
              }),
            ]);
            expect(runEnds.filter((e) => e.runId === runId)).toEqual([
              { runId, status: "failed", errorCode: "harness.no_environment" },
            ]);
            const [disp2] = await origDb
              .select()
              .from(schema.messageDispatches)
              .where(
                and(
                  eq(schema.messageDispatches.messageId, triggerMessageId),
                  eq(schema.messageDispatches.agentId, codexDraftBot.id),
                ),
              );
            expect(disp2?.state).toBe("handled");
            expect(disp2?.status).toBe("failed");
          }

          // 3. P3: Failed reaction delete keeps 👀 retryable across Tick 2 AND boot `cleanupInterruptedRuns()`.
          {
            await reinstatePrincipal(origDb, pubBot.id);
            const part3 = await triggerLostAckAllReadsDown({
              issueTitle: "PG R5 Reaction Delete Retry",
              agent: pubBot,
              isDraft: false,
            });
            let failedReactionDelete = false;
            s1.deps.db = new Proxy(origDb, {
              get(target, prop) {
                const value = Reflect.get(target, prop, target);
                if (prop !== "delete") return typeof value === "function" ? value.bind(target) : value;
                return (tbl: unknown) => {
                  const q = (value as (t: unknown) => unknown).call(target, tbl);
                  if (tbl === schema.emojiReactions && !failedReactionDelete) {
                    failedReactionDelete = true;
                    return rejectChain(q as object, "SIMULATED_PG_R5_REACTION_DELETE_FAIL");
                  }
                  return q;
                };
              },
            });
            try {
              await s1.runtime.tick();
            } finally {
              s1.deps.db = origDb;
            }
            expect(failedReactionDelete).toBe(true);
            expect(completedEvents.filter((e) => e.runId === part3.runId)).toEqual([]);
            await s1.runtime.tick();
            await s1.deps.runtime.settle();
            const acks3 = await origDb
              .select()
              .from(schema.emojiReactions)
              .where(
                and(
                  eq(schema.emojiReactions.messageId, part3.triggerMessageId),
                  eq(schema.emojiReactions.actorId, pubBot.id),
                  eq(schema.emojiReactions.reaction, "👀"),
                ),
              );
            expect(acks3).toHaveLength(0);
            expect(completedEvents.filter((e) => e.runId === part3.runId)).toHaveLength(1);
            expect(runEnds.filter((e) => e.runId === part3.runId)).toEqual([
              { runId: part3.runId, status: "done", errorCode: null },
            ]);
          }

          // 4. P3: Failed `effectsPending = false` mark after `message.posted` finishes on Tick 2 with ZERO duplicate `message.posted`.
          {
            await reinstatePrincipal(origDb, pubBot.id);
            const part4 = await triggerLostAckAllReadsDown({
              issueTitle: "PG R5 EffectsPending Retry",
              agent: pubBot,
              isDraft: false,
            });
            const [run4] = await origDb.select().from(runs).where(eq(runs.id, part4.runId));
            const finalMessageId = run4?.finalMessageId ?? "";
            expect(finalMessageId).toBeTruthy();

            let failedEffectsMark = false;
            s1.deps.db = new Proxy(origDb, {
              get(target, prop) {
                const value = Reflect.get(target, prop, target);
                if (prop !== "update") return typeof value === "function" ? value.bind(target) : value;
                return (tbl: unknown) => {
                  const builder = (value as (t: unknown) => unknown).call(target, tbl);
                  if (tbl !== messages) return builder;
                  return new Proxy(builder as object, {
                    get(b, p) {
                      const v = Reflect.get(b, p, b);
                      if (p !== "set") return typeof v === "function" ? v.bind(b) : v;
                      return (vals: { effectsPending?: boolean }) => {
                        const q = (v as (x: unknown) => unknown).call(b, vals);
                        if (vals?.effectsPending === false && !failedEffectsMark) {
                          failedEffectsMark = true;
                          return rejectChain(q as object, "SIMULATED_PG_R5_EFFECTS_MARK_FAIL");
                        }
                        return q;
                      };
                    },
                  });
                };
              },
            });
            try {
              await s1.runtime.tick();
            } finally {
              s1.deps.db = origDb;
            }
            expect(failedEffectsMark).toBe(true);
            expect(postedMessageIds.filter((id) => id === finalMessageId)).toHaveLength(1);

            await s1.runtime.tick();
            await s1.deps.runtime.settle();
            const [msg4After] = await origDb.select().from(messages).where(eq(messages.id, finalMessageId));
            expect(msg4After?.effectsPending).toBe(false);
            expect(postedMessageIds.filter((id) => id === finalMessageId)).toHaveLength(1);
            expect(completedEvents.filter((e) => e.runId === part4.runId)).toEqual([
              expect.objectContaining({ runId: part4.runId, status: "done", messageId: finalMessageId }),
            ]);
            expect(runEnds.filter((e) => e.runId === part4.runId)).toEqual([
              { runId: part4.runId, status: "done", errorCode: null },
            ]);
          }
        } finally {
          s1.deps.db = origDb;
          off();
        }
      } finally {
        await server1?.stop();
        await admin.end({ timeout: 5 });
      }
    },
    3 * SERVER_TEST_MS,
  );

  test(
    "round-6 regressions on Postgres 18: error/cancel failed finish UPDATE runs, multi-turn private draft cancel without duplicate draft.created, and rolled-back harness notice keeps messageId null",
    async () => {
      const url = await testDatabaseUrl("hard_r6_finish_identity");
      const admin = postgres(url, { max: 4, onnotice: () => {} });
      let server1: RunningServer | null = null;
      let streamHandler: ((req: ModelRequest) => AsyncIterable<unknown>) | null = null;

      try {
        const fake = noRunnerFor(fakeProvider(), "r6pgcodexpub");
        server1 = await startTestServer({
          env: { DATABASE_URL: url },
          engine: "dbos",
          modelProvider: {
            kind: "fake",
            stream: (req) =>
              (streamHandler && !req.system.includes("(@r6pgcodexpub)")
                ? streamHandler(req)
                : fake.stream(req)) as ReturnType<typeof fake.stream>,
          },
        });
        const s1 = server1;
        const ana = await signedIn(s1, "Ana", "ana@hard-r6.test");
        const { workspaceId, general } = await seedWorkspace(s1, ana, "Hard R6");
        const pubBot = await swapPrincipal(s1.deps.db, {
          id: newId("agt"),
          workspaceId,
          name: "R6PgPub",
          handle: "r6pgpub",
          role: "support",
          instructions: "",
          model: "claude-haiku-5-5",
          ownerUserId: ana.user.id,
          appearance: { color: "blue", eyes: "dot", adornment: "none" },
        });
        const draftBot = await swapPrincipal(s1.deps.db, {
          id: newId("agt"),
          workspaceId,
          name: "R6PgDraft",
          handle: "r6pgdraft",
          role: "support",
          instructions: "",
          model: "claude-haiku-5-5",
          ownerUserId: ana.user.id,
          appearance: { color: "green", eyes: "dot", adornment: "none" },
        });
        const codexPubBot = await swapPrincipal(s1.deps.db, {
          id: newId("agt"),
          workspaceId,
          name: "R6PgCodexPub",
          handle: "r6pgcodexpub",
          role: "support",
          instructions: "",
          model: "claude-haiku-5-5",
          ownerUserId: ana.user.id,
          appearance: { color: "purple", eyes: "dot", adornment: "none" },
        });
        if (!pubBot || !draftBot || !codexPubBot) throw new Error("agent insert failed");
        await s1.deps.db.insert(channelMemberships).values([
          { channelId: general, memberType: "agent", memberId: pubBot.id, draftFirst: false },
          { channelId: general, memberType: "agent", memberId: draftBot.id, draftFirst: true },
          { channelId: general, memberType: "agent", memberId: codexPubBot.id, draftFirst: false },
        ]);

        const origDb = s1.deps.db;
        const runEnds: Array<{ runId: string; status: string; errorCode: string | null }> = [];
        const completedEvents: Array<{
          runId?: string;
          status?: string;
          messageId?: string | null;
          errorCode?: string;
        }> = [];
        const stoppedEvents: Array<{ runId?: string }> = [];
        const draftEvents: Array<{ draft?: { id?: string; runId?: string } }> = [];
        s1.runtime.onRunEnd((end) => {
          runEnds.push({ runId: end.runId, status: end.status, errorCode: end.errorCode });
        });
        const off = s1.deps.hub.onPublish((_t, ev) => {
          if (ev.type === "run.completed") {
            completedEvents.push(
              ev as { runId?: string; status?: string; messageId?: string | null; errorCode?: string },
            );
          } else if (ev.type === "run.stopped") {
            stoppedEvents.push(ev as { runId?: string });
          } else if (ev.type === "draft.created") {
            draftEvents.push(ev as { draft?: { id?: string; runId?: string } });
          }
        });

        const rejectChain = (obj: object, message: string): object =>
          new Proxy(obj, {
            get(qb, qp) {
              if (qp === "then") {
                return (ok: unknown, reject: (e: unknown) => unknown) =>
                  Promise.reject(new Error(message)).then(ok as never, reject);
              }
              if (qp === "catch") {
                return (reject: (e: unknown) => unknown) => Promise.reject(new Error(message)).catch(reject);
              }
              const qv = Reflect.get(qb, qp, qb);
              if (typeof qv !== "function") return qv;
              return (...args: unknown[]) => {
                const next = qv.apply(qb, args);
                return next && typeof next === "object" ? rejectChain(next as object, message) : next;
              };
            },
          });

        try {
          // 1a. Error-handler failed `finish()` UPDATE runs after public harness notice lost ACK + failed reads.
          {
            const createA = await ana.browser.json(`/api/v1/workspaces/${workspaceId}/issues`, "POST", {
              title: "PG R6 Error Finish Update Fail",
            });
            expect(createA.status).toBe(201);
            const issueA = (await createA.json()) as { id: string };
            let lostAck = false;
            let failedUpdate = false;
            let runIdA: string | null = null;
            const wrapSelectRunsDown = (target: object, prop: string | symbol) => {
              const value = Reflect.get(target, prop, target);
              if (prop === "select") {
                return (...selectArgs: unknown[]) => {
                  const builder = (value as (...a: unknown[]) => unknown).apply(target, selectArgs);
                  return new Proxy(builder as object, {
                    get(b, p) {
                      const v = Reflect.get(b, p, b);
                      if (p !== "from") return typeof v === "function" ? v.bind(b) : v;
                      return (tbl: unknown) => {
                        const q = (v as (x: unknown) => unknown).call(b, tbl);
                        if (tbl === runs && lostAck && !failedUpdate)
                          return rejectChain(q as object, "SIMULATED_PG_R6_READ");
                        return q;
                      };
                    },
                  });
                };
              }
              return typeof value === "function" ? value.bind(target) : value;
            };
            await reinstatePrincipal(origDb, codexPubBot.id);
            s1.deps.db = new Proxy(origDb, {
              get(target, prop) {
                if (prop === "transaction") {
                  const txFn = Reflect.get(target, prop, target) as (
                    fn: (tx: unknown) => Promise<unknown>,
                    ...r: unknown[]
                  ) => Promise<unknown>;
                  return async (fn: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) => {
                    const res = await txFn.call(
                      target,
                      async (tx: unknown) =>
                        fn(
                          new Proxy(tx as object, {
                            get(t, p) {
                              return wrapSelectRunsDown(t, p);
                            },
                          }),
                        ),
                      ...rest,
                    );
                    const row = res as { authorKind?: string; authorId?: string; runId?: string | null };
                    if (
                      !lostAck &&
                      row?.authorKind === "agent" &&
                      row?.authorId === codexPubBot.id &&
                      row?.runId
                    ) {
                      lostAck = true;
                      runIdA = row.runId;
                      throw new Error("SIMULATED_PG_R6_HARNESS_LOST_ACK");
                    }
                    return res;
                  };
                }
                if (prop === "update") {
                  const upd = Reflect.get(target, prop, target) as (t: unknown) => unknown;
                  return (tbl: unknown) => {
                    const builder = upd.call(target, tbl);
                    if (tbl !== runs || !lostAck) return builder;
                    return new Proxy(builder as object, {
                      get(b, p) {
                        const v = Reflect.get(b, p, b);
                        if (p !== "set") return typeof v === "function" ? v.bind(b) : v;
                        return (vals: { status?: string }) => {
                          const q = (v as (x: unknown) => unknown).call(b, vals);
                          if (vals?.status === "failed" && !failedUpdate) {
                            failedUpdate = true;
                            return rejectChain(q as object, "SIMULATED_PG_R6_ERR_FINISH_UPDATE");
                          }
                          return q;
                        };
                      },
                    });
                  };
                }
                return wrapSelectRunsDown(target, prop);
              },
            });
            try {
              const delRes = await ana.browser.json(
                `/api/v1/workspaces/${workspaceId}/issues/${issueA.id}`,
                "PATCH",
                { delegate: { type: "agent", id: codexPubBot.id } },
              );
              expect(delRes.status).toBe(200);
              await s1.deps.runtime.settle();
              expect(lostAck).toBe(true);
              expect(failedUpdate).toBe(true);
            } finally {
              s1.deps.db = origDb;
            }
            const targetRunIdA = runIdA ?? "";
            const [noticeA] = await origDb.select().from(messages).where(eq(messages.runId, targetRunIdA));
            expect(runEnds.filter((e) => e.runId === targetRunIdA)).toEqual([]);
            expect(completedEvents.filter((e) => e.runId === targetRunIdA)).toEqual([]);

            await s1.runtime.tick();
            await s1.deps.runtime.settle();
            expect(runEnds.filter((e) => e.runId === targetRunIdA)).toEqual([
              { runId: targetRunIdA, status: "failed", errorCode: "harness.no_environment" },
            ]);
            expect(completedEvents.filter((e) => e.runId === targetRunIdA)).toEqual([
              expect.objectContaining({
                runId: targetRunIdA,
                status: "failed",
                errorCode: "harness.no_environment",
                messageId: noticeA?.id,
              }),
            ]);
            const [sessAAfter] = await origDb
              .select()
              .from(schema.issueSessions)
              .where(eq(schema.issueSessions.issueId, issueA.id));
            expect(sessAAfter?.state).toBe("error");
          }

          // 1b. Cancel-handler failed `finish()` UPDATE runs before any output.
          {
            const createB = await ana.browser.json(`/api/v1/workspaces/${workspaceId}/issues`, "POST", {
              title: "PG R6 Cancel Finish Update Fail",
            });
            expect(createB.status).toBe(201);
            const issueB = (await createB.json()) as { id: string };
            let enteredB!: () => void;
            const streamB = new Promise<void>((r) => {
              enteredB = r;
            });
            streamHandler = (req) =>
              (async function* () {
                enteredB();
                await new Promise<void>((_res, rej) => {
                  const onAbort = () => rej(req.signal.reason ?? new DOMException("Aborted", "AbortError"));
                  if (req.signal.aborted) onAbort();
                  else req.signal.addEventListener("abort", onAbort, { once: true });
                });
              })();
            let failedCancel = false;
            await reinstatePrincipal(origDb, pubBot.id);
            s1.deps.db = new Proxy(origDb, {
              get(target, prop) {
                const value = Reflect.get(target, prop, target);
                if (prop !== "update") return typeof value === "function" ? value.bind(target) : value;
                return (tbl: unknown) => {
                  const builder = (value as (t: unknown) => unknown).call(target, tbl);
                  if (tbl !== runs) return builder;
                  return new Proxy(builder as object, {
                    get(b, p) {
                      const v = Reflect.get(b, p, b);
                      if (p !== "set") return typeof v === "function" ? v.bind(b) : v;
                      return (vals: { status?: string }) => {
                        const q = (v as (x: unknown) => unknown).call(b, vals);
                        if (vals?.status === "canceled" && !failedCancel) {
                          failedCancel = true;
                          return rejectChain(q as object, "SIMULATED_PG_R6_CANCEL_UPDATE");
                        }
                        return q;
                      };
                    },
                  });
                };
              },
            });
            let runIdB = "";
            try {
              const delRes = await ana.browser.json(
                `/api/v1/workspaces/${workspaceId}/issues/${issueB.id}`,
                "PATCH",
                { delegate: { type: "agent", id: pubBot.id } },
              );
              expect(delRes.status).toBe(200);
              await streamB;
              const [sessB] = await origDb
                .select()
                .from(schema.issueSessions)
                .where(eq(schema.issueSessions.issueId, issueB.id));
              runIdB = sessB?.runId ?? "";
              await s1.runtime.cancel(runIdB, ana.user.id);
              await s1.deps.runtime.settle();
              expect(failedCancel).toBe(true);
            } finally {
              streamHandler = null;
              s1.deps.db = origDb;
            }
            const [runBBefore] = await origDb.select().from(runs).where(eq(runs.id, runIdB));
            expect(runBBefore?.status).toBe("running");
            expect(stoppedEvents.filter((e) => e.runId === runIdB)).toEqual([]);
            expect(runEnds.filter((e) => e.runId === runIdB)).toEqual([]);

            await s1.runtime.tick();
            await s1.deps.runtime.settle();
            const [runBAfter] = await origDb.select().from(runs).where(eq(runs.id, runIdB));
            expect(runBAfter?.status).toBe("canceled");
            expect(stoppedEvents.filter((e) => e.runId === runIdB)).toHaveLength(1);
            expect(runEnds.filter((e) => e.runId === runIdB)).toEqual([
              { runId: runIdB, status: "canceled", errorCode: null },
            ]);
          }

          // 2. Multi-turn private draft cancel with ZERO DB faults emits `draft.created` only once.
          {
            await reinstatePrincipal(origDb, draftBot.id);
            let turnCount = 0;
            let t1Enter!: () => void;
            const t1Entered = new Promise<void>((r) => {
              t1Enter = r;
            });
            let t1Release!: () => void;
            const t1Released = new Promise<void>((r) => {
              t1Release = r;
            });
            let t2Enter!: () => void;
            const t2Entered = new Promise<void>((r) => {
              t2Enter = r;
            });
            streamHandler = (req) => {
              const turn = ++turnCount;
              if (turn === 1) {
                return (async function* () {
                  t1Enter();
                  await t1Released;
                  yield { type: "text" as const, text: "PG Turn 1 private draft" };
                  yield {
                    type: "turn" as const,
                    content: [{ type: "text" as const, text: "PG Turn 1 private draft" }],
                    usage: { inputTokens: 10, outputTokens: 5, cacheWriteTokens: 0, cachedTokens: 0 },
                    stop: "end_turn" as const,
                  };
                })();
              }
              return (async function* () {
                t2Enter();
                await new Promise<void>((_res, rej) => {
                  const onAbort = () => rej(req.signal.reason ?? new DOMException("Aborted", "AbortError"));
                  if (req.signal.aborted) onAbort();
                  else req.signal.addEventListener("abort", onAbort, { once: true });
                });
              })();
            };
            try {
              const res1 = await ana.browser.json(
                `/api/v1/workspaces/${workspaceId}/channels/${general}/messages`,
                "POST",
                { body: `@${draftBot.handle} pg draft t1`, clientId: "pg-r6-draft-t1" },
              );
              expect(res1.status).toBe(201);
              const trig1 = (await res1.json()) as { id: string };
              await t1Entered;
              const res2 = await ana.browser.json(
                `/api/v1/workspaces/${workspaceId}/channels/${general}/messages`,
                "POST",
                { body: `@${draftBot.handle} pg draft t2`, clientId: "pg-r6-draft-t2" },
              );
              expect(res2.status).toBe(201);
              const [runRow] = await origDb.select().from(runs).where(eq(runs.sourceMessageId, trig1.id));
              if (!runRow) throw new Error("missing pg draft run");
              t1Release();
              await t2Entered;
              await s1.runtime.cancel(runRow.id, ana.user.id);
              await s1.deps.runtime.settle();
              const savedDrafts = await origDb
                .select()
                .from(schema.agentDrafts)
                .where(eq(schema.agentDrafts.runId, runRow.id));
              expect(savedDrafts).toHaveLength(1);
              expect(draftEvents.filter((e) => e.draft?.runId === runRow.id)).toHaveLength(1);
            } finally {
              t1Release();
              streamHandler = null;
            }
          }

          // 3. Turn-1 ordinary reply + Turn-2 HarnessError("offline") with rolled-back notice keeps `messageId: null`.
          {
            await reinstatePrincipal(origDb, pubBot.id);
            let turnCount = 0;
            let t1Enter!: () => void;
            const t1Entered = new Promise<void>((r) => {
              t1Enter = r;
            });
            let t1Release!: () => void;
            const t1Released = new Promise<void>((r) => {
              t1Release = r;
            });
            let failNotice = false;
            let rolledBack = false;
            streamHandler = () => {
              const turn = ++turnCount;
              if (turn === 1) {
                return (async function* () {
                  t1Enter();
                  await t1Released;
                  yield { type: "text" as const, text: "PG Turn 1 ordinary reply" };
                  yield {
                    type: "turn" as const,
                    content: [{ type: "text" as const, text: "PG Turn 1 ordinary reply" }],
                    usage: { inputTokens: 10, outputTokens: 5, cacheWriteTokens: 0, cachedTokens: 0 },
                    stop: "end_turn" as const,
                  };
                })();
              }
              return {
                [Symbol.asyncIterator]() {
                  return {
                    async next(): Promise<IteratorResult<unknown>> {
                      failNotice = true;
                      throw new HarnessError("offline", "PG Runner offline", "codex", null);
                    },
                  };
                },
              };
            };
            s1.deps.db = new Proxy(origDb, {
              get(target, prop) {
                const value = Reflect.get(target, prop, target);
                if (prop !== "transaction") return typeof value === "function" ? value.bind(target) : value;
                return async (fn: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) =>
                  (value as (...a: unknown[]) => Promise<unknown>).call(
                    target,
                    async (tx: unknown) => {
                      const res = await fn(tx);
                      const row = res as { authorKind?: string; runId?: string | null };
                      if (failNotice && !rolledBack && row?.authorKind === "agent" && row?.runId) {
                        rolledBack = true;
                        throw new Error("SIMULATED_PG_R6_NOTICE_ROLLBACK");
                      }
                      return res;
                    },
                    ...rest,
                  );
              },
            });
            try {
              const res1 = await ana.browser.json(
                `/api/v1/workspaces/${workspaceId}/channels/${general}/messages`,
                "POST",
                { body: `@${pubBot.handle} pg harness t1`, clientId: "pg-r6-h-t1" },
              );
              expect(res1.status).toBe(201);
              const trig1 = (await res1.json()) as { id: string };
              await t1Entered;
              const res2 = await ana.browser.json(
                `/api/v1/workspaces/${workspaceId}/channels/${general}/messages`,
                "POST",
                { body: `@${pubBot.handle} pg harness t2`, clientId: "pg-r6-h-t2" },
              );
              expect(res2.status).toBe(201);
              const [runRow] = await origDb.select().from(runs).where(eq(runs.sourceMessageId, trig1.id));
              if (!runRow) throw new Error("missing pg harness run");
              t1Release();
              await s1.deps.runtime.settle();
              expect(rolledBack).toBe(true);
              expect(await origDb.select().from(messages).where(eq(messages.runId, runRow.id))).toHaveLength(
                1,
              );
              expect(completedEvents.filter((e) => e.runId === runRow.id)).toEqual([
                expect.objectContaining({
                  runId: runRow.id,
                  status: "failed",
                  errorCode: "harness.offline",
                  messageId: null,
                }),
              ]);
            } finally {
              t1Release();
              streamHandler = null;
              s1.deps.db = origDb;
            }
          }

          // 4. Round 7 P2 on real PostgreSQL 18: overlapping tick() retry write rejecting while original
          //    `closeWaits()` / `ended()` finishes preserves explicit `canceled` outcome instead of `failed/internal`.
          {
            await reinstatePrincipal(origDb, pubBot.id);
            const createR7 = await ana.browser.json(`/api/v1/workspaces/${workspaceId}/issues`, "POST", {
              title: "PG R7 Overlapping Retry Cancel",
            });
            expect(createR7.status).toBe(201);
            const issueR7 = (await createR7.json()) as { id: string };

            let streamEntered!: () => void;
            const entered = new Promise<void>((r) => {
              streamEntered = r;
            });
            streamHandler = (req) =>
              (async function* () {
                streamEntered();
                await new Promise<void>((_res, rej) => {
                  const onAbort = () => rej(req.signal.reason ?? new DOMException("Aborted", "AbortError"));
                  if (req.signal.aborted) onAbort();
                  else req.signal.addEventListener("abort", onAbort, { once: true });
                });
              })();

            let cwEnter!: () => void;
            const cwEntered = new Promise<void>((r) => {
              cwEnter = r;
            });
            let cwRelease!: () => void;
            const cwReleased = new Promise<void>((r) => {
              cwRelease = r;
            });
            let rwEnter!: () => void;
            const rwEntered = new Promise<void>((r) => {
              rwEnter = r;
            });
            let rwRelease!: () => void;
            const rwReleased = new Promise<void>((r) => {
              rwRelease = r;
            });

            const holdThenReject = (
              obj: object,
              onEnter: () => void,
              gate: Promise<void>,
              message: string,
            ): object =>
              new Proxy(obj, {
                get(qb, qp) {
                  if (qp === "then") {
                    return (ok: unknown, reject: (e: unknown) => unknown) =>
                      (async () => {
                        onEnter();
                        await gate;
                        throw new Error(message);
                      })().then(ok as never, reject);
                  }
                  if (qp === "catch") {
                    return (reject: (e: unknown) => unknown) =>
                      (async () => {
                        onEnter();
                        await gate;
                        throw new Error(message);
                      })().catch(reject);
                  }
                  const qv = Reflect.get(qb, qp, qb);
                  if (typeof qv !== "function") return qv;
                  return (...args: unknown[]) => {
                    const next = qv.apply(qb, args);
                    return next && typeof next === "object"
                      ? holdThenReject(next as object, onEnter, gate, message)
                      : next;
                  };
                },
              });

            const holdThenRun = (obj: object, onEnter: () => void, gate: Promise<void>): object =>
              new Proxy(obj, {
                get(qb, qp) {
                  if (qp === "then") {
                    return (ok: (v: unknown) => unknown, fail: (e: unknown) => unknown) =>
                      (async () => {
                        onEnter();
                        await gate;
                        return await (qb as PromiseLike<unknown>);
                      })().then(ok, fail);
                  }
                  const qv = Reflect.get(qb, qp, qb);
                  if (typeof qv !== "function") return qv;
                  return (...args: unknown[]) => {
                    const next = qv.apply(qb, args);
                    return next && typeof next === "object"
                      ? holdThenRun(next as object, onEnter, gate)
                      : next;
                  };
                },
              });

            let cancelUpdates = 0;
            let pausedCloseWaits = false;
            s1.deps.db = new Proxy(origDb, {
              get(target, prop) {
                const value = Reflect.get(target, prop, target);
                if (prop !== "update") return typeof value === "function" ? value.bind(target) : value;
                return (tbl: unknown) => {
                  const builder = (value as (t: unknown) => unknown).call(target, tbl);
                  if (tbl === runs) {
                    return new Proxy(builder as object, {
                      get(b, p) {
                        const v = Reflect.get(b, p, b);
                        if (p !== "set") return typeof v === "function" ? v.bind(b) : v;
                        return (vals: { status?: string }) => {
                          const q = (v as (x: unknown) => unknown).call(b, vals);
                          if (vals?.status === "canceled") {
                            cancelUpdates++;
                            if (cancelUpdates === 1) {
                              return rejectChain(q as object, "SIMULATED_PG_R7_CANCEL_FAIL_1");
                            }
                            if (cancelUpdates === 2) {
                              return holdThenReject(
                                q as object,
                                rwEnter,
                                rwReleased,
                                "SIMULATED_PG_R7_CANCEL_FAIL_2",
                              );
                            }
                          }
                          return q;
                        };
                      },
                    });
                  }
                  if (tbl === schema.approvals && cancelUpdates >= 1 && !pausedCloseWaits) {
                    return new Proxy(builder as object, {
                      get(b, p) {
                        const v = Reflect.get(b, p, b);
                        if (p !== "set") return typeof v === "function" ? v.bind(b) : v;
                        return (vals: { status?: string }) => {
                          const q = (v as (x: unknown) => unknown).call(b, vals);
                          if (vals?.status === "canceled" && !pausedCloseWaits) {
                            pausedCloseWaits = true;
                            return holdThenRun(q as object, cwEnter, cwReleased);
                          }
                          return q;
                        };
                      },
                    });
                  }
                  return builder;
                };
              },
            });

            let runIdR7 = "";
            let trigR7 = "";
            try {
              const delRes = await ana.browser.json(
                `/api/v1/workspaces/${workspaceId}/issues/${issueR7.id}`,
                "PATCH",
                { delegate: { type: "agent", id: pubBot.id } },
              );
              expect(delRes.status).toBe(200);
              await entered;
              const [sess] = await origDb
                .select()
                .from(schema.issueSessions)
                .where(eq(schema.issueSessions.issueId, issueR7.id));
              if (!sess?.runId || !sess.messageId) throw new Error("missing PG R7 session");
              runIdR7 = sess.runId;
              trigR7 = sess.messageId;

              await s1.runtime.cancel(runIdR7, ana.user.id);
              await cwEntered;

              const tick1 = s1.runtime.tick();
              await rwEntered;

              cwRelease();
              await s1.deps.runtime.settle();

              rwRelease();
              await tick1;
              expect(cancelUpdates).toBe(2);
            } finally {
              cwRelease();
              rwRelease();
              streamHandler = null;
              s1.deps.db = origDb;
            }

            await s1.runtime.tick();
            await s1.deps.runtime.settle();

            const [runR7After] = await origDb.select().from(runs).where(eq(runs.id, runIdR7));
            expect(runR7After?.status).toBe("canceled");
            expect(runR7After?.errorCode).toBeNull();
            expect(stoppedEvents.filter((e) => e.runId === runIdR7)).toHaveLength(1);
            expect(completedEvents.filter((e) => e.runId === runIdR7)).toEqual([]);
            expect(runEnds.filter((e) => e.runId === runIdR7)).toEqual([
              { runId: runIdR7, status: "canceled", errorCode: null },
            ]);
            const [dispR7] = await origDb
              .select()
              .from(schema.messageDispatches)
              .where(
                and(
                  eq(schema.messageDispatches.messageId, trigR7),
                  eq(schema.messageDispatches.agentId, pubBot.id),
                ),
              );
            expect(dispR7?.state).toBe("handled");
            expect(dispR7?.status).toBe("canceled");
            const [sessR7After] = await origDb
              .select()
              .from(schema.issueSessions)
              .where(eq(schema.issueSessions.issueId, issueR7.id));
            expect(sessR7After?.state).toBe("canceled");
          }
        } finally {
          streamHandler = null;
          s1.deps.db = origDb;
          off();
        }
      } finally {
        await server1?.stop();
        await admin.end({ timeout: 5 });
      }
    },
    3 * SERVER_TEST_MS,
  );
});
