import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ActorRef } from "@vanr/contract";
import { type OpenDb, openDb, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { eq, sql } from "drizzle-orm";
import { swapPrincipal } from "../../test/principal";
import type { AppDeps, WorkspaceMember } from "../context";
import { type DecisionPorts, resolveDecision } from "../decisions/service";
import { HttpError } from "../http";
import { createWorkspace, joinWorkspace } from "../members";
import {
  adaptBrowserRunnerHub,
  type BrowserRunnerCallOptions,
  type BrowserRunnerHub,
  expireProcessBrowserInterventions,
  openProcessBrowserIntervention,
  resumeProcessBrowserIntervention,
} from "./browser-interventions";
import {
  clearProfilePendingCloses,
  finalizeTaskBrowserLease,
  reconcileStrandedRunnerLeases,
  recoverStrandedRunnerLeases,
} from "./browser-interventions-runner";
import { acquireBrowserSessionLease, createBrowserProfile, updateBrowserProfile } from "./browser-profiles";
import { RunnerCallError, type RunnerHub } from "./hub";
import { cancelRunnerRequests, expireRunnerRequests } from "./requests";

let opened: OpenDb;
let wsA = "";
let wsB = "";
let seq = 0;

const ownerId = "u_bi_owner";
const leadId = "u_bi_lead";
const outsiderId = "u_bi_outsider";

const baseTime = new Date("2026-03-01T12:00:00.000Z");
const at = (offsetMs: number) => new Date(baseTime.getTime() + offsetMs);

const unusedPorts: DecisionPorts = {
  wiki: {
    writePage: async () => {
      throw new Error("wiki writer should not be called");
    },
  },
  memory: {
    writePrecedent: async () => {
      throw new Error("memory writer should not be called");
    },
  },
};

function makeResolveDeps(now: Date): AppDeps {
  return { db: opened.db, now: () => now } as unknown as AppDeps;
}

function leadMember(workspaceId: string): WorkspaceMember {
  return { workspaceId, userId: leadId, role: "member", handle: "lead" };
}

function ownerMember(workspaceId: string): WorkspaceMember {
  return { workspaceId, userId: ownerId, role: "owner", handle: "owner" };
}

async function seedFixture(
  workspaceId = wsA,
  sectorOverrides: Partial<typeof schema.sectors.$inferInsert> = {},
) {
  const pairedByUserId = workspaceId === wsA ? ownerId : outsiderId;
  const runnerId = `rnr_bi_${++seq}`;
  const sectorId = `sec_bi_${++seq}`;
  await opened.db.insert(schema.runners).values({
    id: runnerId,
    workspaceId,
    name: `runner-${runnerId}`,
    tokenHash: `tok_${runnerId}`,
    storeKey: `key_${runnerId}`,
    pairedByUserId,
    browser: true,
  });
  await opened.db.insert(schema.sectors).values({
    id: sectorId,
    workspaceId,
    name: `sector-${sectorId}`,
    slug: `sector-${sectorId}`,
    ...sectorOverrides,
  });
  if (workspaceId === wsA) {
    await opened.db.insert(schema.sectorMembers).values({
      workspaceId,
      sectorId,
      userId: leadId,
      role: "lead",
    });
  }
  const grantId = `sg_bi_${++seq}`;
  await opened.db.insert(schema.sectorGrants).values({
    id: grantId,
    workspaceId,
    sectorId,
    resourceKind: "runner",
    resourceId: runnerId,
    mode: "use",
  });
  const profile = await createBrowserProfile(opened.db, {
    workspaceId,
    sectorId,
    runnerId,
    profileKey: `prof_${++seq}`,
    label: "Portal Profile",
    now: at(0),
  });
  return { workspaceId, runnerId, sectorId, grantId, profile };
}

async function seedProcessRun(workspaceId: string, sectorId: string, authorUserId = ownerId) {
  const processId = newId("prc");
  const runId = newId("prun");
  const author: ActorRef = { type: "person", id: authorUserId };
  await opened.db.insert(schema.processes).values({
    id: processId,
    workspaceId,
    sectorId,
    name: "Portal flow",
    status: "active",
    version: 1,
  });
  await opened.db.insert(schema.processVersions).values({
    id: newId("prv"),
    workspaceId,
    processId,
    n: 1,
    spec: {},
    specHash: "hash",
    author,
  });
  await opened.db.insert(schema.processRuns).values({
    id: runId,
    workspaceId,
    sectorId,
    processId,
    version: 1,
    status: "waiting",
    trigger: "manual",
  });
  return { processId, runId };
}

async function seedAgent(workspaceId: string, handle = `agt${++seq}`) {
  const id = `ag_bi_${++seq}`;
  await swapPrincipal(opened.db, {
    id,
    workspaceId,
    handle,
    name: `Agent ${handle}`,
    model: "claude-haiku-5-5",
    ownerUserId: workspaceId === wsA ? ownerId : outsiderId,
    appearance: { color: "blue", eyes: "dot", adornment: "none" },
  });
  return id;
}

interface RecordedCall {
  runnerId: string;
  op: "browser.open" | "browser.act" | "browser.inspect" | "browser.close";
  args: Record<string, unknown>;
  opts?: BrowserRunnerCallOptions;
}

function makeFakeHub(opts: {
  online?: string[];
  features?: string[];
  handler?: (call: RecordedCall) => Promise<unknown>;
}): { hub: BrowserRunnerHub; calls: RecordedCall[] } {
  const online = new Set(opts.online ?? []);
  const features = new Set(opts.features ?? []);
  const calls: RecordedCall[] = [];
  const hub: BrowserRunnerHub = {
    isOnline: (runnerId) => online.has(runnerId),
    has: (runnerId, feature) => online.has(runnerId) && features.has(feature),
    call: async <T = unknown>(
      runnerId: string,
      op: RecordedCall["op"],
      args: Record<string, unknown>,
      callOpts?: BrowserRunnerCallOptions,
    ): Promise<T> => {
      const record: RecordedCall = { runnerId, op, args, opts: callOpts };
      calls.push(record);
      if (opts.handler) return (await opts.handler(record)) as T;
      return {} as T;
    },
  };
  return { hub, calls };
}

async function acquireLease(
  fix: Awaited<ReturnType<typeof seedFixture>>,
  overrides: Partial<Parameters<typeof acquireBrowserSessionLease>[1]> = {},
) {
  const res = await acquireBrowserSessionLease(opened.db, {
    workspaceId: fix.workspaceId,
    sectorId: fix.sectorId,
    profileId: fix.profile.id,
    ttlMs: 60_000,
    now: at(0),
    ...overrides,
  });
  if (!res.ok) throw new Error(`Expected lease acquire to succeed, got ${res.reason}`);
  return res.lease;
}

beforeAll(async () => {
  opened = await openDb({ kind: "pglite", dataDir: null });
  await opened.db.insert(schema.users).values([
    { id: ownerId, name: "Owner", email: "bi-owner@example.com" },
    { id: leadId, name: "Lead", email: "bi-lead@example.com" },
    { id: outsiderId, name: "Outsider", email: "bi-outsider@example.com" },
  ]);
  wsA = (
    await createWorkspace(opened.db, {
      name: "BI Workspace A",
      context: "",
      user: { id: ownerId, name: "Owner" },
    })
  ).workspaceId;
  await joinWorkspace(opened.db, { workspaceId: wsA, userId: leadId, name: "Lead", role: "member" });
  wsB = (
    await createWorkspace(opened.db, {
      name: "BI Workspace B",
      context: "",
      user: { id: outsiderId, name: "Outsider" },
    })
  ).workspaceId;
}, 30_000);

afterAll(() => opened?.close());

describe("openProcessBrowserIntervention", () => {
  test("persists waiting_human lease, process intervention, and K3 decision payload", async () => {
    const fix = await seedFixture();
    const run = await seedProcessRun(fix.workspaceId, fix.sectorId);
    const lease = await acquireLease(fix, { holderRunId: run.runId, now: at(0) });

    const res = await openProcessBrowserIntervention(
      { db: opened.db, now: () => at(1_000) },
      {
        workspaceId: fix.workspaceId,
        sectorId: fix.sectorId,
        runnerId: fix.runnerId,
        profileId: fix.profile.id,
        leaseId: lease.id,
        expectedGeneration: lease.generation,
        processRunId: run.runId,
        stepId: "step_login",
        kind: "login",
        instructions: "Sign in to the portal and confirm MFA",
        actionLabel: "Submit MFA",
        url: "https://portal.example.com/login",
        pageFingerprint: "fp_login_1",
        humanWaitMs: 120_000,
      },
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.lease.state).toBe("waiting_human");
    expect(res.lease.pageFingerprint).toBe("fp_login_1");
    expect(res.lease.humanWaitUntil).toBe(at(121_000).toISOString());

    expect(res.intervention.id.startsWith("bi_")).toBe(true);
    expect(res.intervention.agentId).toBeNull();
    expect(res.intervention.sectorId).toBe(fix.sectorId);
    expect(res.intervention.runnerId).toBe(fix.runnerId);
    expect(res.intervention.processRunId).toBe(run.runId);
    expect(res.intervention.stepId).toBe("step_login");
    expect(res.intervention.profileId).toBe(fix.profile.id);
    expect(res.intervention.leaseId).toBe(lease.id);
    expect(res.intervention.kind).toBe("login");
    expect(res.intervention.status).toBe("pending");
    expect(res.intervention.instructions).toBe("Sign in to the portal and confirm MFA");
    expect(res.intervention.url).toBe("https://portal.example.com/login");
    expect(res.intervention.expiresAt.toISOString()).toBe(at(121_000).toISOString());

    expect(res.decision.kind).toBe("process_ask");
    expect(res.decision.subjectKind).toBe("browser_intervention");
    expect(res.decision.subjectId).toBe(res.intervention.id);
    expect(res.decision.effect).toBe("K3");
    expect(res.decision.processRunId).toBe(run.runId);
    expect(res.decision.dedupeKey).toBe(`browser_intervention:${lease.id}:${lease.generation}`);
    expect(res.decision.dueAt?.toISOString()).toBe(at(121_000).toISOString());
    expect(res.decision.createdBy).toBeNull();
    expect(res.decision.payload).toEqual({
      ...res.payload,
      options: ["approve", "reject"],
      allowFreeText: false,
    });
    expect(res.payload).toEqual({
      actionLabel: "Submit MFA",
      effectClass: "K3",
      generation: lease.generation,
      instructions: "Sign in to the portal and confirm MFA",
      interventionId: res.intervention.id,
      kind: "login",
      leaseId: lease.id,
      pageFingerprint: "fp_login_1",
      processRunId: run.runId,
      profileId: fix.profile.id,
      runnerId: fix.runnerId,
      stepId: "step_login",
      url: "https://portal.example.com/login",
    });

    const [leaseRow] = await opened.db
      .select()
      .from(schema.browserSessions)
      .where(eq(schema.browserSessions.id, lease.id));
    expect(leaseRow?.state).toBe("waiting_human");
  });

  test("rolls back waiting_human lease and intervention atomically if decision insert fails on bogus processRunId", async () => {
    const fix = await seedFixture();
    const lease = await acquireLease(fix, { now: at(0) });

    let caught: unknown;
    try {
      await openProcessBrowserIntervention(
        { db: opened.db },
        {
          workspaceId: fix.workspaceId,
          sectorId: fix.sectorId,
          runnerId: fix.runnerId,
          profileId: fix.profile.id,
          leaseId: lease.id,
          expectedGeneration: lease.generation,
          processRunId: "prun_does_not_exist",
          kind: "confirm",
          instructions: "Confirm action",
          now: at(1_000),
        },
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();

    const [leaseRow] = await opened.db
      .select()
      .from(schema.browserSessions)
      .where(eq(schema.browserSessions.id, lease.id));
    expect(leaseRow?.state).toBe("active");
    expect(leaseRow?.generation).toBe(lease.generation);
    expect(leaseRow?.humanWaitUntil).toBeNull();
    expect(leaseRow?.releasedAt).toBeNull();

    const interventions = await opened.db
      .select()
      .from(schema.browserInterventions)
      .where(eq(schema.browserInterventions.leaseId, lease.id));
    expect(interventions).toEqual([]);

    const decisions = await opened.db
      .select()
      .from(schema.decisionItems)
      .where(eq(schema.decisionItems.workspaceId, fix.workspaceId));
    expect(
      decisions.filter((d) => d.dedupeKey === `browser_intervention:${lease.id}:${lease.generation}`),
    ).toEqual([]);
  });

  test("refuses open under lock when sector is paused, runner grant is revoked, or runner is revoked", async () => {
    const pausedFix = await seedFixture();
    const pausedLease = await acquireLease(pausedFix, { now: at(0) });
    await opened.db
      .update(schema.sectors)
      .set({ status: "paused" })
      .where(eq(schema.sectors.id, pausedFix.sectorId));
    const pausedRes = await openProcessBrowserIntervention(
      { db: opened.db },
      {
        workspaceId: pausedFix.workspaceId,
        sectorId: pausedFix.sectorId,
        runnerId: pausedFix.runnerId,
        profileId: pausedFix.profile.id,
        leaseId: pausedLease.id,
        expectedGeneration: pausedLease.generation,
        kind: "confirm",
        instructions: "Confirm",
        now: at(1_000),
      },
    );
    expect(pausedRes.ok).toBe(false);
    if (!pausedRes.ok) expect(pausedRes.reason).toBe("invalid_state");

    const revokedGrantFix = await seedFixture();
    const revokedGrantLease = await acquireLease(revokedGrantFix, { now: at(0) });
    await opened.db
      .update(schema.sectorGrants)
      .set({ revokedAt: at(500) })
      .where(eq(schema.sectorGrants.id, revokedGrantFix.grantId));
    const grantRes = await openProcessBrowserIntervention(
      { db: opened.db },
      {
        workspaceId: revokedGrantFix.workspaceId,
        sectorId: revokedGrantFix.sectorId,
        runnerId: revokedGrantFix.runnerId,
        profileId: revokedGrantFix.profile.id,
        leaseId: revokedGrantLease.id,
        expectedGeneration: revokedGrantLease.generation,
        kind: "confirm",
        instructions: "Confirm",
        now: at(1_000),
      },
    );
    expect(grantRes.ok).toBe(false);
    if (!grantRes.ok) expect(grantRes.reason).toBe("invalid_state");

    const revokedRunnerFix = await seedFixture();
    const revokedRunnerLease = await acquireLease(revokedRunnerFix, { now: at(0) });
    await opened.db
      .update(schema.runners)
      .set({ revokedAt: at(500) })
      .where(eq(schema.runners.id, revokedRunnerFix.runnerId));
    const runnerRes = await openProcessBrowserIntervention(
      { db: opened.db },
      {
        workspaceId: revokedRunnerFix.workspaceId,
        sectorId: revokedRunnerFix.sectorId,
        runnerId: revokedRunnerFix.runnerId,
        profileId: revokedRunnerFix.profile.id,
        leaseId: revokedRunnerLease.id,
        expectedGeneration: revokedRunnerLease.generation,
        kind: "confirm",
        instructions: "Confirm",
        now: at(1_000),
      },
    );
    expect(runnerRes.ok).toBe(false);
    if (!runnerRes.ok) expect(runnerRes.reason).toBe("not_found");

    for (const id of [pausedLease.id, revokedGrantLease.id, revokedRunnerLease.id]) {
      const [row] = await opened.db
        .select()
        .from(schema.browserSessions)
        .where(eq(schema.browserSessions.id, id));
      expect(row?.state).toBe("active");
      expect(row?.humanWaitUntil).toBeNull();
    }
  });

  test("refuses invalid input and mismatched profile/runner without disturbing active lease", async () => {
    const fix = await seedFixture();
    const otherProfile = await createBrowserProfile(opened.db, {
      workspaceId: fix.workspaceId,
      sectorId: fix.sectorId,
      runnerId: fix.runnerId,
      profileKey: `other_${++seq}`,
      label: "Other Profile",
      now: at(0),
    });
    const lease = await acquireLease(fix, { now: at(0) });

    let invalidErr: unknown;
    try {
      await openProcessBrowserIntervention(
        { db: opened.db },
        {
          workspaceId: fix.workspaceId,
          sectorId: fix.sectorId,
          runnerId: fix.runnerId,
          profileId: fix.profile.id,
          leaseId: lease.id,
          expectedGeneration: lease.generation,
          kind: "captcha",
          instructions: "   ",
        },
      );
    } catch (err) {
      invalidErr = err;
    }
    expect(invalidErr).toBeInstanceOf(HttpError);
    expect((invalidErr as HttpError).status).toBe(400);

    const mismatched = await openProcessBrowserIntervention(
      { db: opened.db },
      {
        workspaceId: fix.workspaceId,
        sectorId: fix.sectorId,
        runnerId: fix.runnerId,
        profileId: otherProfile.id,
        leaseId: lease.id,
        expectedGeneration: lease.generation,
        kind: "captcha",
        instructions: "Solve captcha",
        now: at(1_000),
      },
    );
    expect(mismatched.ok).toBe(false);
    if (!mismatched.ok) expect(mismatched.reason).toBe("invalid_state");

    const stale = await openProcessBrowserIntervention(
      { db: opened.db },
      {
        workspaceId: fix.workspaceId,
        sectorId: fix.sectorId,
        runnerId: fix.runnerId,
        profileId: fix.profile.id,
        leaseId: lease.id,
        expectedGeneration: 99,
        kind: "captcha",
        instructions: "Solve captcha",
        now: at(1_000),
      },
    );
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.reason).toBe("stale_generation");

    const [leaseRow] = await opened.db
      .select()
      .from(schema.browserSessions)
      .where(eq(schema.browserSessions.id, lease.id));
    expect(leaseRow?.state).toBe("active");
    expect(leaseRow?.releasedAt).toBeNull();
  });
});

describe("resumeProcessBrowserIntervention", () => {
  test("survives fresh deps restart, inspects via adapted RunnerHub, and fences double resume", async () => {
    const fix = await seedFixture(wsA, {
      policy: {
        browser: {
          level: "strict",
          sites: [{ pattern: "portal.example.com", access: "write" }],
        },
      },
    });
    const run = await seedProcessRun(fix.workspaceId, fix.sectorId);
    const lease = await acquireLease(fix, { holderRunId: run.runId, now: at(0) });

    const openedRes = await openProcessBrowserIntervention(
      { db: opened.db, now: () => at(1_000) },
      {
        workspaceId: fix.workspaceId,
        sectorId: fix.sectorId,
        runnerId: fix.runnerId,
        profileId: fix.profile.id,
        leaseId: lease.id,
        expectedGeneration: lease.generation,
        processRunId: run.runId,
        stepId: "step_captcha",
        kind: "captcha",
        effectClass: "K3",
        instructions: "Solve the captcha",
        url: "https://portal.example.com/form",
        pageFingerprint: "fp_1",
        humanWaitMs: 60_000,
      },
    );
    expect(openedRes.ok).toBe(true);
    if (!openedRes.ok) return;

    await resolveDecision(
      makeResolveDeps(at(5_000)),
      unusedPorts,
      leadMember(fix.workspaceId),
      openedRes.decision.id,
      { outcome: "resolved", choice: "approve", note: "Solved" },
    );

    const runnerCalls: {
      runnerId: string;
      op: string;
      args: Record<string, unknown>;
      opts?: BrowserRunnerCallOptions;
    }[] = [];
    const fakeRunnerHub: Pick<RunnerHub, "isOnline" | "has" | "call"> = {
      isOnline: (runnerId) => runnerId === fix.runnerId,
      has: () => true,
      call: (async (
        runnerId: string,
        op: string,
        args: Record<string, unknown>,
        callOpts?: BrowserRunnerCallOptions,
      ) => {
        runnerCalls.push({ runnerId, op, args, opts: callOpts });
        return {
          url: "https://portal.example.com/form?done=1",
          allowed: true,
          element: null,
          fingerprint: "fp_1",
        };
      }) as Pick<RunnerHub, "isOnline" | "has" | "call">["call"],
    };

    const resumed = await resumeProcessBrowserIntervention(
      { db: opened.db, now: () => at(10_000), runners: adaptBrowserRunnerHub(fakeRunnerHub) },
      {
        workspaceId: fix.workspaceId,
        sectorId: fix.sectorId,
        interventionId: openedRes.intervention.id,
        inspectAction: "upload",
        inspectSelector: "input[type=file]",
        ttlMs: 90_000,
      },
    );

    expect(resumed.ok).toBe(true);
    if (!resumed.ok) return;

    expect(runnerCalls.length).toBe(1);
    expect(runnerCalls[0]?.runnerId).toBe(fix.runnerId);
    expect(runnerCalls[0]?.op).toBe("browser.inspect");
    expect(runnerCalls[0]?.args).toEqual({
      action: "upload",
      selector: "input[type=file]",
      policy: {
        driver: "agent",
        level: "strict",
        sites: [{ pattern: "portal.example.com", access: "write" }],
        privateRanges: [],
      },
      profileId: fix.profile.profileKey,
      leaseOwner: lease.id,
    });
    expect(runnerCalls[0]?.opts?.agent).toBeNull();
    expect(runnerCalls[0]?.opts?.sector?.frame.sectorId).toBe(fix.sectorId);

    expect(resumed.lease.state).toBe("active");
    expect(resumed.lease.generation).toBe(lease.generation + 1);
    expect(resumed.lease.humanWaitUntil).toBeNull();
    expect(resumed.lease.expiresAt).toBe(at(100_000).toISOString());
    expect(resumed.intervention.status).toBe("done");
    expect(resumed.intervention.handledAt?.toISOString()).toBe(at(10_000).toISOString());
    expect(resumed.profile.id).toBe(fix.profile.id);
    expect(resumed.payload).toEqual(openedRes.payload);

    const secondResume = await resumeProcessBrowserIntervention(
      { db: opened.db, now: () => at(11_000) },
      {
        workspaceId: fix.workspaceId,
        sectorId: fix.sectorId,
        interventionId: openedRes.intervention.id,
        currentUrl: "https://portal.example.com/form",
        currentPageFingerprint: "fp_1",
      },
    );
    expect(secondResume.ok).toBe(false);
    if (!secondResume.ok) {
      expect(secondResume.reason).toBe("intervention_closed");
      expect(secondResume.requireReapproval).toBe(true);
    }
  });

  test("fails closed on offline runner when URL/fingerprint verification is required", async () => {
    const fix = await seedFixture();
    const lease = await acquireLease(fix, { now: at(0) });
    const openedRes = await openProcessBrowserIntervention(
      { db: opened.db, now: () => at(1_000) },
      {
        workspaceId: fix.workspaceId,
        sectorId: fix.sectorId,
        runnerId: fix.runnerId,
        profileId: fix.profile.id,
        leaseId: lease.id,
        expectedGeneration: lease.generation,
        kind: "confirm",
        instructions: "Confirm",
        url: "https://portal.example.com/checkout",
        pageFingerprint: "fp_chk",
        humanWaitMs: 60_000,
      },
    );
    expect(openedRes.ok).toBe(true);
    if (!openedRes.ok) return;

    await resolveDecision(
      makeResolveDeps(at(2_000)),
      unusedPorts,
      ownerMember(fix.workspaceId),
      openedRes.decision.id,
      { outcome: "resolved", choice: "approve", note: null },
    );

    const offlineHub = makeFakeHub({ online: [] }).hub;
    const offlineRes = await resumeProcessBrowserIntervention(
      { db: opened.db, now: () => at(3_000), runners: offlineHub },
      {
        workspaceId: fix.workspaceId,
        sectorId: fix.sectorId,
        interventionId: openedRes.intervention.id,
      },
    );
    expect(offlineRes.ok).toBe(false);
    if (!offlineRes.ok) {
      expect(offlineRes.reason).toBe("page_changed");
      expect(offlineRes.requireReapproval).toBe(true);
    }

    const throwingHub = makeFakeHub({
      online: [fix.runnerId],
      handler: async () => {
        throw new Error("inspect timeout");
      },
    }).hub;
    const throwRes = await resumeProcessBrowserIntervention(
      { db: opened.db, now: () => at(3_000), runners: throwingHub },
      {
        workspaceId: fix.workspaceId,
        sectorId: fix.sectorId,
        interventionId: openedRes.intervention.id,
      },
    );
    expect(throwRes.ok).toBe(false);
    if (!throwRes.ok) {
      expect(throwRes.reason).toBe("page_changed");
      expect(throwRes.requireReapproval).toBe(true);
    }
  });

  test("enforces fail-closed resume table across states, isolation, payload, and page checks", async () => {
    const otherFix = await seedFixture(wsA);
    const otherWsFix = await seedFixture(wsB);

    const makeOpened = async (
      overrides: Partial<Parameters<typeof openProcessBrowserIntervention>[1]> = {},
    ) => {
      const fix = await seedFixture();
      const lease = await acquireLease(fix, { now: at(0) });
      const res = await openProcessBrowserIntervention(
        { db: opened.db, now: () => at(1_000) },
        {
          workspaceId: fix.workspaceId,
          sectorId: fix.sectorId,
          runnerId: fix.runnerId,
          profileId: fix.profile.id,
          leaseId: lease.id,
          expectedGeneration: lease.generation,
          kind: "login",
          instructions: "Login",
          url: "https://portal.example.com/start",
          pageFingerprint: "fp_base",
          humanWaitMs: 30_000,
          ...overrides,
        },
      );
      if (!res.ok) throw new Error(`Expected open to succeed, got ${res.reason}`);
      return { fix, ...res };
    };

    const approve = (workspaceId: string, decisionId: string) =>
      resolveDecision(makeResolveDeps(at(2_000)), unusedPorts, ownerMember(workspaceId), decisionId, {
        outcome: "resolved",
        choice: "approve",
        note: null,
      });

    const base = await makeOpened();
    expect(
      await resumeProcessBrowserIntervention(
        { db: opened.db, now: () => at(3_000) },
        {
          workspaceId: base.fix.workspaceId,
          sectorId: otherFix.sectorId,
          interventionId: base.intervention.id,
          currentUrl: "https://portal.example.com/start",
          currentPageFingerprint: "fp_base",
        },
      ),
    ).toMatchObject({ ok: false, reason: "intervention_not_found", requireReapproval: true });
    expect(
      await resumeProcessBrowserIntervention(
        { db: opened.db, now: () => at(3_000) },
        {
          workspaceId: otherWsFix.workspaceId,
          sectorId: base.fix.sectorId,
          interventionId: base.intervention.id,
          currentUrl: "https://portal.example.com/start",
          currentPageFingerprint: "fp_base",
        },
      ),
    ).toMatchObject({ ok: false, reason: "intervention_not_found", requireReapproval: true });

    const pendingRes = await resumeProcessBrowserIntervention(
      { db: opened.db, now: () => at(3_000) },
      {
        workspaceId: base.fix.workspaceId,
        sectorId: base.fix.sectorId,
        interventionId: base.intervention.id,
        currentUrl: "https://portal.example.com/start",
        currentPageFingerprint: "fp_base",
      },
    );
    expect(pendingRes).toMatchObject({ ok: false, reason: "decision_pending", requireReapproval: false });

    const missingDecRes = await resumeProcessBrowserIntervention(
      { db: opened.db, now: () => at(3_000) },
      {
        workspaceId: base.fix.workspaceId,
        sectorId: base.fix.sectorId,
        interventionId: base.intervention.id,
        decisionItemId: "dec_missing",
        currentUrl: "https://portal.example.com/start",
        currentPageFingerprint: "fp_base",
      },
    );
    expect(missingDecRes).toMatchObject({ ok: false, reason: "decision_missing", requireReapproval: true });

    const agentId = await seedAgent(wsA);
    const agentIntId = newId("bi");
    await opened.db.insert(schema.browserInterventions).values({
      id: agentIntId,
      workspaceId: wsA,
      agentId,
      runnerId: base.fix.runnerId,
      sectorId: base.fix.sectorId,
      kind: "login",
      status: "pending",
      instructions: "Agent login",
      expiresAt: at(60_000),
    });
    expect(
      await resumeProcessBrowserIntervention(
        { db: opened.db, now: () => at(3_000) },
        {
          workspaceId: wsA,
          sectorId: base.fix.sectorId,
          interventionId: agentIntId,
          currentUrl: "https://portal.example.com/start",
          currentPageFingerprint: "fp_base",
        },
      ),
    ).toMatchObject({ ok: false, reason: "intervention_not_found", requireReapproval: true });

    const rejected = await makeOpened();
    const rejectedSlotProfile = await createBrowserProfile(opened.db, {
      workspaceId: rejected.fix.workspaceId,
      sectorId: rejected.fix.sectorId,
      runnerId: rejected.fix.runnerId,
      profileKey: `rej_slot_${++seq}`,
      label: "Reject Slot Profile",
      now: at(0),
    });
    await resolveDecision(
      makeResolveDeps(at(2_000)),
      unusedPorts,
      ownerMember(rejected.fix.workspaceId),
      rejected.decision.id,
      { outcome: "resolved", choice: "reject", note: "No" },
    );
    expect(
      await resumeProcessBrowserIntervention(
        { db: opened.db, now: () => at(3_000) },
        {
          workspaceId: rejected.fix.workspaceId,
          sectorId: rejected.fix.sectorId,
          interventionId: rejected.intervention.id,
          currentUrl: "https://portal.example.com/start",
          currentPageFingerprint: "fp_base",
        },
      ),
    ).toMatchObject({ ok: false, reason: "decision_rejected", requireReapproval: true });
    const [rejectedIntRow] = await opened.db
      .select()
      .from(schema.browserInterventions)
      .where(eq(schema.browserInterventions.id, rejected.intervention.id));
    expect(rejectedIntRow?.status).toBe("canceled");
    expect(rejectedIntRow?.handledAt?.toISOString()).toBe(at(3_000).toISOString());
    const [rejectedLeaseRow] = await opened.db
      .select()
      .from(schema.browserSessions)
      .where(eq(schema.browserSessions.id, rejected.lease.id));
    expect(rejectedLeaseRow?.state).toBe("released");
    expect(rejectedLeaseRow?.releasedAt?.toISOString()).toBe(at(3_000).toISOString());
    const [rejectedDecisionRow] = await opened.db
      .select()
      .from(schema.decisionItems)
      .where(eq(schema.decisionItems.id, rejected.decision.id));
    expect(rejectedDecisionRow?.status).toBe("resolved");
    expect(rejectedDecisionRow?.resolution?.choice).toBe("reject");
    const freedByReject = await acquireBrowserSessionLease(opened.db, {
      workspaceId: rejected.fix.workspaceId,
      sectorId: rejected.fix.sectorId,
      profileId: rejectedSlotProfile.id,
      maxConcurrentBrowsers: 1,
      now: at(3_500),
    });
    expect(freedByReject.ok).toBe(true);

    const dismissed = await makeOpened();
    const dismissedSlotProfile = await createBrowserProfile(opened.db, {
      workspaceId: dismissed.fix.workspaceId,
      sectorId: dismissed.fix.sectorId,
      runnerId: dismissed.fix.runnerId,
      profileKey: `dis_slot_${++seq}`,
      label: "Dismiss Slot Profile",
      now: at(0),
    });
    await resolveDecision(
      makeResolveDeps(at(2_000)),
      unusedPorts,
      ownerMember(dismissed.fix.workspaceId),
      dismissed.decision.id,
      { outcome: "dismissed", choice: "dismiss", note: null },
    );
    expect(
      await resumeProcessBrowserIntervention(
        { db: opened.db, now: () => at(3_000) },
        {
          workspaceId: dismissed.fix.workspaceId,
          sectorId: dismissed.fix.sectorId,
          interventionId: dismissed.intervention.id,
          currentUrl: "https://portal.example.com/start",
          currentPageFingerprint: "fp_base",
        },
      ),
    ).toMatchObject({ ok: false, reason: "decision_rejected", requireReapproval: true });
    const [dismissedIntRow] = await opened.db
      .select()
      .from(schema.browserInterventions)
      .where(eq(schema.browserInterventions.id, dismissed.intervention.id));
    expect(dismissedIntRow?.status).toBe("canceled");
    expect(dismissedIntRow?.handledAt?.toISOString()).toBe(at(3_000).toISOString());
    const [dismissedLeaseRow] = await opened.db
      .select()
      .from(schema.browserSessions)
      .where(eq(schema.browserSessions.id, dismissed.lease.id));
    expect(dismissedLeaseRow?.state).toBe("released");
    expect(dismissedLeaseRow?.releasedAt?.toISOString()).toBe(at(3_000).toISOString());
    const [dismissedDecisionRow] = await opened.db
      .select()
      .from(schema.decisionItems)
      .where(eq(schema.decisionItems.id, dismissed.decision.id));
    expect(dismissedDecisionRow?.status).toBe("dismissed");
    const freedByDismiss = await acquireBrowserSessionLease(opened.db, {
      workspaceId: dismissed.fix.workspaceId,
      sectorId: dismissed.fix.sectorId,
      profileId: dismissedSlotProfile.id,
      maxConcurrentBrowsers: 1,
      now: at(3_500),
    });
    expect(freedByDismiss.ok).toBe(true);

    const closed = await makeOpened();
    await opened.db
      .update(schema.browserInterventions)
      .set({ status: "canceled" })
      .where(eq(schema.browserInterventions.id, closed.intervention.id));
    expect(
      await resumeProcessBrowserIntervention(
        { db: opened.db, now: () => at(3_000) },
        {
          workspaceId: closed.fix.workspaceId,
          sectorId: closed.fix.sectorId,
          interventionId: closed.intervention.id,
          currentUrl: "https://portal.example.com/start",
          currentPageFingerprint: "fp_base",
        },
      ),
    ).toMatchObject({ ok: false, reason: "intervention_closed", requireReapproval: true });

    const expiredInt = await makeOpened();
    expect(
      await resumeProcessBrowserIntervention(
        { db: opened.db, now: () => at(31_000) },
        {
          workspaceId: expiredInt.fix.workspaceId,
          sectorId: expiredInt.fix.sectorId,
          interventionId: expiredInt.intervention.id,
          currentUrl: "https://portal.example.com/start",
          currentPageFingerprint: "fp_base",
        },
      ),
    ).toMatchObject({ ok: false, reason: "intervention_expired", requireReapproval: true });

    const badPayload = await makeOpened();
    await approve(badPayload.fix.workspaceId, badPayload.decision.id);
    await opened.db
      .update(schema.decisionItems)
      .set({ payload: { ...badPayload.decision.payload, profileId: otherFix.profile.id } })
      .where(eq(schema.decisionItems.id, badPayload.decision.id));
    expect(
      await resumeProcessBrowserIntervention(
        { db: opened.db, now: () => at(3_000) },
        {
          workspaceId: badPayload.fix.workspaceId,
          sectorId: badPayload.fix.sectorId,
          interventionId: badPayload.intervention.id,
          currentUrl: "https://portal.example.com/start",
          currentPageFingerprint: "fp_base",
        },
      ),
    ).toMatchObject({ ok: false, reason: "invalid_payload", requireReapproval: true });

    const badStepPayload = await makeOpened();
    await approve(badStepPayload.fix.workspaceId, badStepPayload.decision.id);
    await opened.db
      .update(schema.decisionItems)
      .set({ payload: { ...badStepPayload.decision.payload, stepId: "step_other" } })
      .where(eq(schema.decisionItems.id, badStepPayload.decision.id));
    expect(
      await resumeProcessBrowserIntervention(
        { db: opened.db, now: () => at(3_000) },
        {
          workspaceId: badStepPayload.fix.workspaceId,
          sectorId: badStepPayload.fix.sectorId,
          interventionId: badStepPayload.intervention.id,
          currentUrl: "https://portal.example.com/start",
          currentPageFingerprint: "fp_base",
        },
      ),
    ).toMatchObject({ ok: false, reason: "invalid_payload", requireReapproval: true });

    const pageChanged = await makeOpened();
    await approve(pageChanged.fix.workspaceId, pageChanged.decision.id);
    expect(
      await resumeProcessBrowserIntervention(
        { db: opened.db, now: () => at(3_000) },
        {
          workspaceId: pageChanged.fix.workspaceId,
          sectorId: pageChanged.fix.sectorId,
          interventionId: pageChanged.intervention.id,
          currentUrl: "https://portal.example.com/start",
          currentPageFingerprint: "fp_changed",
        },
      ),
    ).toMatchObject({ ok: false, reason: "page_changed", requireReapproval: true });
    expect(
      await resumeProcessBrowserIntervention(
        { db: opened.db, now: () => at(3_000) },
        {
          workspaceId: pageChanged.fix.workspaceId,
          sectorId: pageChanged.fix.sectorId,
          interventionId: pageChanged.intervention.id,
          currentUrl: "https://other.example.com/start",
          currentPageFingerprint: "fp_base",
        },
      ),
    ).toMatchObject({ ok: false, reason: "page_changed", requireReapproval: true });

    const staleGen = await makeOpened();
    await approve(staleGen.fix.workspaceId, staleGen.decision.id);
    await opened.db
      .update(schema.browserSessions)
      .set({ generation: staleGen.lease.generation + 5 })
      .where(eq(schema.browserSessions.id, staleGen.lease.id));
    expect(
      await resumeProcessBrowserIntervention(
        { db: opened.db, now: () => at(3_000) },
        {
          workspaceId: staleGen.fix.workspaceId,
          sectorId: staleGen.fix.sectorId,
          interventionId: staleGen.intervention.id,
          currentUrl: "https://portal.example.com/start",
          currentPageFingerprint: "fp_base",
        },
      ),
    ).toMatchObject({ ok: false, reason: "stale_generation", requireReapproval: true });

    const leaseExpired = await makeOpened();
    await approve(leaseExpired.fix.workspaceId, leaseExpired.decision.id);
    await opened.db
      .update(schema.browserSessions)
      .set({ humanWaitUntil: at(2_500) })
      .where(eq(schema.browserSessions.id, leaseExpired.lease.id));
    expect(
      await resumeProcessBrowserIntervention(
        { db: opened.db, now: () => at(3_000) },
        {
          workspaceId: leaseExpired.fix.workspaceId,
          sectorId: leaseExpired.fix.sectorId,
          interventionId: leaseExpired.intervention.id,
          currentUrl: "https://portal.example.com/start",
          currentPageFingerprint: "fp_base",
        },
      ),
    ).toMatchObject({ ok: false, reason: "lease_expired", requireReapproval: true });

    const leaseReleased = await makeOpened();
    await approve(leaseReleased.fix.workspaceId, leaseReleased.decision.id);
    await opened.db
      .update(schema.browserSessions)
      .set({ state: "released", releasedAt: at(2_500) })
      .where(eq(schema.browserSessions.id, leaseReleased.lease.id));
    expect(
      await resumeProcessBrowserIntervention(
        { db: opened.db, now: () => at(3_000) },
        {
          workspaceId: leaseReleased.fix.workspaceId,
          sectorId: leaseReleased.fix.sectorId,
          interventionId: leaseReleased.intervention.id,
          currentUrl: "https://portal.example.com/start",
          currentPageFingerprint: "fp_base",
        },
      ),
    ).toMatchObject({ ok: false, reason: "lease_inactive", requireReapproval: true });

    const profileDisabled = await makeOpened();
    await approve(profileDisabled.fix.workspaceId, profileDisabled.decision.id);
    await opened.db
      .update(schema.browserProfiles)
      .set({ status: "disabled" })
      .where(eq(schema.browserProfiles.id, profileDisabled.fix.profile.id));
    expect(
      await resumeProcessBrowserIntervention(
        { db: opened.db, now: () => at(3_000) },
        {
          workspaceId: profileDisabled.fix.workspaceId,
          sectorId: profileDisabled.fix.sectorId,
          interventionId: profileDisabled.intervention.id,
          currentUrl: "https://portal.example.com/start",
          currentPageFingerprint: "fp_base",
        },
      ),
    ).toMatchObject({ ok: false, reason: "profile_unavailable", requireReapproval: true });

    const runnerRevoked = await makeOpened();
    await approve(runnerRevoked.fix.workspaceId, runnerRevoked.decision.id);
    await opened.db
      .update(schema.runners)
      .set({ revokedAt: at(2_500) })
      .where(eq(schema.runners.id, runnerRevoked.fix.runnerId));
    expect(
      await resumeProcessBrowserIntervention(
        { db: opened.db, now: () => at(3_000) },
        {
          workspaceId: runnerRevoked.fix.workspaceId,
          sectorId: runnerRevoked.fix.sectorId,
          interventionId: runnerRevoked.intervention.id,
          currentUrl: "https://portal.example.com/start",
          currentPageFingerprint: "fp_base",
        },
      ),
    ).toMatchObject({ ok: false, reason: "runner_unavailable", requireReapproval: true });

    const sectorPaused = await makeOpened();
    await approve(sectorPaused.fix.workspaceId, sectorPaused.decision.id);
    await opened.db
      .update(schema.sectors)
      .set({ status: "paused" })
      .where(eq(schema.sectors.id, sectorPaused.fix.sectorId));
    expect(
      await resumeProcessBrowserIntervention(
        { db: opened.db, now: () => at(3_000) },
        {
          workspaceId: sectorPaused.fix.workspaceId,
          sectorId: sectorPaused.fix.sectorId,
          interventionId: sectorPaused.intervention.id,
          currentUrl: "https://portal.example.com/start",
          currentPageFingerprint: "fp_base",
        },
      ),
    ).toMatchObject({ ok: false, reason: "sector_unavailable", requireReapproval: true });

    const grantRevoked = await makeOpened();
    await approve(grantRevoked.fix.workspaceId, grantRevoked.decision.id);
    await opened.db
      .update(schema.sectorGrants)
      .set({ revokedAt: at(2_500) })
      .where(eq(schema.sectorGrants.id, grantRevoked.fix.grantId));
    expect(
      await resumeProcessBrowserIntervention(
        { db: opened.db, now: () => at(3_000) },
        {
          workspaceId: grantRevoked.fix.workspaceId,
          sectorId: grantRevoked.fix.sectorId,
          interventionId: grantRevoked.intervention.id,
          currentUrl: "https://portal.example.com/start",
          currentPageFingerprint: "fp_base",
        },
      ),
    ).toMatchObject({ ok: false, reason: "no_runner_grant", requireReapproval: true });

    const staleDouble = await makeOpened();
    await approve(staleDouble.fix.workspaceId, staleDouble.decision.id);
    await opened.db
      .update(schema.browserInterventions)
      .set({ status: "pending" })
      .where(eq(schema.browserInterventions.id, staleDouble.intervention.id));
    const firstOk = await resumeProcessBrowserIntervention(
      { db: opened.db, now: () => at(3_000) },
      {
        workspaceId: staleDouble.fix.workspaceId,
        sectorId: staleDouble.fix.sectorId,
        interventionId: staleDouble.intervention.id,
        currentUrl: "https://portal.example.com/start",
        currentPageFingerprint: "fp_base",
      },
    );
    expect(firstOk.ok).toBe(true);
    await opened.db
      .update(schema.browserInterventions)
      .set({ status: "pending" })
      .where(eq(schema.browserInterventions.id, staleDouble.intervention.id));
    expect(
      await resumeProcessBrowserIntervention(
        { db: opened.db, now: () => at(4_000) },
        {
          workspaceId: staleDouble.fix.workspaceId,
          sectorId: staleDouble.fix.sectorId,
          interventionId: staleDouble.intervention.id,
          currentUrl: "https://portal.example.com/start",
          currentPageFingerprint: "fp_base",
        },
      ),
    ).toMatchObject({ ok: false, reason: "stale_generation", requireReapproval: true });
  });

  test("re-reads clock after async browser.inspect and fails closed if expired mid-inspect", async () => {
    const fix = await seedFixture();
    const lease = await acquireLease(fix, { now: at(0) });
    const openedRes = await openProcessBrowserIntervention(
      { db: opened.db, now: () => at(1_000) },
      {
        workspaceId: fix.workspaceId,
        sectorId: fix.sectorId,
        runnerId: fix.runnerId,
        profileId: fix.profile.id,
        leaseId: lease.id,
        expectedGeneration: lease.generation,
        kind: "confirm",
        instructions: "Confirm",
        url: "https://portal.example.com/step",
        pageFingerprint: "fp_live",
        humanWaitMs: 10_000,
      },
    );
    expect(openedRes.ok).toBe(true);
    if (!openedRes.ok) return;

    await resolveDecision(
      makeResolveDeps(at(2_000)),
      unusedPorts,
      ownerMember(fix.workspaceId),
      openedRes.decision.id,
      { outcome: "resolved", choice: "approve", note: null },
    );

    let clock = at(3_000);
    const { hub, calls } = makeFakeHub({
      online: [fix.runnerId],
      handler: async () => {
        clock = at(12_000);
        return {
          url: "https://portal.example.com/step",
          allowed: true,
          element: null,
          fingerprint: "fp_live",
        };
      },
    });

    const resumed = await resumeProcessBrowserIntervention(
      { db: opened.db, now: () => clock, runners: hub },
      {
        workspaceId: fix.workspaceId,
        sectorId: fix.sectorId,
        interventionId: openedRes.intervention.id,
      },
    );
    expect(calls.length).toBe(1);
    expect(resumed).toMatchObject({ ok: false, reason: "intervention_expired", requireReapproval: true });

    const [leaseRow] = await opened.db
      .select()
      .from(schema.browserSessions)
      .where(eq(schema.browserSessions.id, lease.id));
    expect(leaseRow?.state).toBe("waiting_human");
    expect(leaseRow?.generation).toBe(lease.generation);

    const [intRow] = await opened.db
      .select()
      .from(schema.browserInterventions)
      .where(eq(schema.browserInterventions.id, openedRes.intervention.id));
    expect(intRow?.status).toBe("pending");
  });

  test("re-parses and rejects decision payload mutated during async browser.inspect", async () => {
    const cases: {
      label: string;
      mutatePayload: (payload: Record<string, unknown>) => Record<string, unknown>;
    }[] = [
      {
        label: "instructions mutated",
        mutatePayload: (payload) => ({ ...payload, instructions: "Different instructions" }),
      },
      {
        label: "url mutated",
        mutatePayload: (payload) => ({ ...payload, url: "https://other.example.com/step" }),
      },
      {
        label: "pageFingerprint mutated",
        mutatePayload: (payload) => ({ ...payload, pageFingerprint: "fp_tampered" }),
      },
      {
        label: "schema invalidated",
        mutatePayload: (payload) => ({ ...payload, generation: "invalid" }),
      },
    ];

    for (const c of cases) {
      const fix = await seedFixture();
      const lease = await acquireLease(fix, { now: at(0) });
      const openedRes = await openProcessBrowserIntervention(
        { db: opened.db, now: () => at(1_000) },
        {
          workspaceId: fix.workspaceId,
          sectorId: fix.sectorId,
          runnerId: fix.runnerId,
          profileId: fix.profile.id,
          leaseId: lease.id,
          expectedGeneration: lease.generation,
          kind: "confirm",
          instructions: "Confirm",
          url: "https://portal.example.com/step",
          pageFingerprint: "fp_live",
          humanWaitMs: 30_000,
        },
      );
      expect(openedRes.ok, c.label).toBe(true);
      if (!openedRes.ok) return;

      await resolveDecision(
        makeResolveDeps(at(2_000)),
        unusedPorts,
        ownerMember(fix.workspaceId),
        openedRes.decision.id,
        { outcome: "resolved", choice: "approve", note: null },
      );

      const { hub, calls } = makeFakeHub({
        online: [fix.runnerId],
        handler: async () => {
          await opened.db
            .update(schema.decisionItems)
            .set({
              payload: c.mutatePayload(
                openedRes.decision.payload as Record<string, unknown>,
              ) as typeof openedRes.decision.payload,
            })
            .where(eq(schema.decisionItems.id, openedRes.decision.id));
          return {
            url: "https://portal.example.com/step",
            allowed: true,
            element: null,
            fingerprint: "fp_live",
          };
        },
      });

      const resumed = await resumeProcessBrowserIntervention(
        { db: opened.db, now: () => at(3_000), runners: hub },
        {
          workspaceId: fix.workspaceId,
          sectorId: fix.sectorId,
          interventionId: openedRes.intervention.id,
        },
      );
      expect(calls.length, c.label).toBe(1);
      expect(resumed, c.label).toMatchObject({
        ok: false,
        reason: "invalid_payload",
        requireReapproval: true,
      });

      const [intRow] = await opened.db
        .select()
        .from(schema.browserInterventions)
        .where(eq(schema.browserInterventions.id, openedRes.intervention.id));
      expect(intRow?.status, c.label).toBe("pending");
      expect(intRow?.handledAt, c.label).toBeNull();

      const [leaseRow] = await opened.db
        .select()
        .from(schema.browserSessions)
        .where(eq(schema.browserSessions.id, lease.id));
      expect(leaseRow?.state, c.label).toBe("waiting_human");
      expect(leaseRow?.generation, c.label).toBe(lease.generation);
    }
  });

  test("rejects strict binding mismatches before calling runner inspection", async () => {
    const setup = async () => {
      const fix = await seedFixture();
      const run = await seedProcessRun(fix.workspaceId, fix.sectorId);
      const lease = await acquireLease(fix, { holderRunId: run.runId, now: at(0) });
      const openedRes = await openProcessBrowserIntervention(
        { db: opened.db, now: () => at(1_000) },
        {
          workspaceId: fix.workspaceId,
          sectorId: fix.sectorId,
          runnerId: fix.runnerId,
          profileId: fix.profile.id,
          leaseId: lease.id,
          expectedGeneration: lease.generation,
          processRunId: run.runId,
          stepId: "step_bind",
          kind: "confirm",
          effectClass: "K3",
          instructions: "Confirm",
          url: "https://portal.example.com/bind",
          pageFingerprint: "fp_bind",
          humanWaitMs: 30_000,
        },
      );
      if (!openedRes.ok) throw new Error(`Expected open to succeed, got ${openedRes.reason}`);
      await resolveDecision(
        makeResolveDeps(at(2_000)),
        unusedPorts,
        ownerMember(fix.workspaceId),
        openedRes.decision.id,
        { outcome: "resolved", choice: "approve", note: null },
      );
      return { fix, run, ...openedRes };
    };

    const cases: { label: string; mutate: (ctx: Awaited<ReturnType<typeof setup>>) => Promise<void> }[] = [
      {
        label: "payload url mismatch",
        mutate: async (ctx) => {
          await opened.db
            .update(schema.decisionItems)
            .set({ payload: { ...ctx.decision.payload, url: "https://other.example.com/bind" } })
            .where(eq(schema.decisionItems.id, ctx.decision.id));
        },
      },
      {
        label: "decision effect mismatch",
        mutate: async (ctx) => {
          await opened.db
            .update(schema.decisionItems)
            .set({ effect: "K2" })
            .where(eq(schema.decisionItems.id, ctx.decision.id));
        },
      },
      {
        label: "lease pageFingerprint mismatch",
        mutate: async (ctx) => {
          await opened.db
            .update(schema.browserSessions)
            .set({ pageFingerprint: "fp_drifted" })
            .where(eq(schema.browserSessions.id, ctx.lease.id));
        },
      },
      {
        label: "decision kind mismatch",
        mutate: async (ctx) => {
          await opened.db
            .update(schema.decisionItems)
            .set({ kind: "knowledge_gap" })
            .where(eq(schema.decisionItems.id, ctx.decision.id));
        },
      },
      {
        label: "decision processRunId mismatch",
        mutate: async (ctx) => {
          const otherRun = await seedProcessRun(ctx.fix.workspaceId, ctx.fix.sectorId);
          await opened.db
            .update(schema.decisionItems)
            .set({ processRunId: otherRun.runId })
            .where(eq(schema.decisionItems.id, ctx.decision.id));
        },
      },
    ];

    for (const c of cases) {
      const ctx = await setup();
      await c.mutate(ctx);
      const { hub, calls } = makeFakeHub({ online: [ctx.fix.runnerId] });
      const res = await resumeProcessBrowserIntervention(
        { db: opened.db, now: () => at(3_000), runners: hub },
        {
          workspaceId: ctx.fix.workspaceId,
          sectorId: ctx.fix.sectorId,
          interventionId: ctx.intervention.id,
        },
      );
      expect(res, c.label).toMatchObject({ ok: false, reason: "invalid_payload", requireReapproval: true });
      expect(calls.length, c.label).toBe(0);
    }
  });
});

describe("expireProcessBrowserInterventions", () => {
  test("expires due process interventions, closes outside tx with removal scope, ignores agent rows, and frees slot", async () => {
    const fix = await seedFixture();
    const secondProfile = await createBrowserProfile(opened.db, {
      workspaceId: fix.workspaceId,
      sectorId: fix.sectorId,
      runnerId: fix.runnerId,
      profileKey: `slot_free_${++seq}`,
      label: "Second Profile",
      now: at(0),
    });
    const lease = await acquireLease(fix, { maxConcurrentBrowsers: 1, ttlMs: 10_000, now: at(0) });
    const openedRes = await openProcessBrowserIntervention(
      { db: opened.db, now: () => at(1_000) },
      {
        workspaceId: fix.workspaceId,
        sectorId: fix.sectorId,
        runnerId: fix.runnerId,
        profileId: fix.profile.id,
        leaseId: lease.id,
        expectedGeneration: lease.generation,
        kind: "captcha",
        instructions: "Solve it",
        humanWaitMs: 5_000,
      },
    );
    expect(openedRes.ok).toBe(true);
    if (!openedRes.ok) return;

    const agentId = await seedAgent(fix.workspaceId);
    const agentIntId = newId("bi");
    await opened.db.insert(schema.browserInterventions).values({
      id: agentIntId,
      workspaceId: fix.workspaceId,
      agentId,
      runnerId: fix.runnerId,
      sectorId: fix.sectorId,
      kind: "login",
      status: "pending",
      instructions: "Agent login",
      expiresAt: at(2_000),
    });

    await opened.db
      .update(schema.sectors)
      .set({ status: "paused" })
      .where(eq(schema.sectors.id, fix.sectorId));

    const offlineFix = await seedFixture();
    const offlineLease = await acquireLease(offlineFix, { now: at(0) });
    const offlineOpen = await openProcessBrowserIntervention(
      { db: opened.db, now: () => at(1_000) },
      {
        workspaceId: offlineFix.workspaceId,
        sectorId: offlineFix.sectorId,
        runnerId: offlineFix.runnerId,
        profileId: offlineFix.profile.id,
        leaseId: offlineLease.id,
        expectedGeneration: offlineLease.generation,
        kind: "confirm",
        instructions: "Offline confirm",
        humanWaitMs: 5_000,
      },
    );
    expect(offlineOpen.ok).toBe(true);
    if (!offlineOpen.ok) return;

    const failingFix = await seedFixture();
    const failingLease = await acquireLease(failingFix, { now: at(0) });
    const failingOpen = await openProcessBrowserIntervention(
      { db: opened.db, now: () => at(1_000) },
      {
        workspaceId: failingFix.workspaceId,
        sectorId: failingFix.sectorId,
        runnerId: failingFix.runnerId,
        profileId: failingFix.profile.id,
        leaseId: failingLease.id,
        expectedGeneration: failingLease.generation,
        kind: "other",
        instructions: "Failing close",
        humanWaitMs: 5_000,
      },
    );
    expect(failingOpen.ok).toBe(true);
    if (!failingOpen.ok) return;

    const futureFix = await seedFixture();
    const futureLease = await acquireLease(futureFix, { now: at(0) });
    const futureOpen = await openProcessBrowserIntervention(
      { db: opened.db, now: () => at(1_000) },
      {
        workspaceId: futureFix.workspaceId,
        sectorId: futureFix.sectorId,
        runnerId: futureFix.runnerId,
        profileId: futureFix.profile.id,
        leaseId: futureLease.id,
        expectedGeneration: futureLease.generation,
        kind: "confirm",
        instructions: "Still open",
        humanWaitMs: 60_000,
      },
    );
    expect(futureOpen.ok).toBe(true);
    if (!futureOpen.ok) return;

    const activeLeaseFix = await seedFixture();
    const activeLease = await acquireLease(activeLeaseFix, { ttlMs: 60_000, now: at(0) });
    const activeLeaseIntId = newId("bi");
    await opened.db.insert(schema.browserInterventions).values({
      id: activeLeaseIntId,
      workspaceId: activeLeaseFix.workspaceId,
      agentId: null,
      runnerId: activeLeaseFix.runnerId,
      sectorId: activeLeaseFix.sectorId,
      profileId: activeLeaseFix.profile.id,
      leaseId: activeLease.id,
      kind: "login",
      status: "pending",
      instructions: "Stale row pointing at active lease",
      expiresAt: at(2_000),
    });

    const observedOutsideTx: boolean[] = [];
    const observedCommittedStatus: string[] = [];
    const { hub, calls } = makeFakeHub({
      online: [fix.runnerId, failingFix.runnerId],
      handler: async (call) => {
        const txCheck = await opened.db.execute(sql`select txid_current_if_assigned() is null as outside_tx`);
        const rows = Array.isArray(txCheck) ? txCheck : (txCheck as { rows: unknown[] }).rows;
        observedOutsideTx.push(Boolean((rows[0] as { outside_tx?: boolean } | undefined)?.outside_tx));
        if (call.runnerId === fix.runnerId) {
          const [intRow] = await opened.db
            .select({ status: schema.browserInterventions.status })
            .from(schema.browserInterventions)
            .where(eq(schema.browserInterventions.id, openedRes.intervention.id));
          observedCommittedStatus.push(intRow?.status ?? "");
          return {};
        }
        throw new Error("close failed");
      },
    });

    const results = await expireProcessBrowserInterventions(
      { db: opened.db, runners: hub, now: () => at(6_000) },
      { workspaceId: wsA, closeTimeoutMs: 2_500 },
    );

    const byId = new Map(results.map((r) => [r.interventionId, r]));
    expect(byId.has(agentIntId)).toBe(false);
    expect(byId.has(futureOpen.intervention.id)).toBe(false);
    expect(byId.has(activeLeaseIntId)).toBe(false);

    expect(byId.get(openedRes.intervention.id)).toEqual({
      interventionId: openedRes.intervention.id,
      workspaceId: fix.workspaceId,
      sectorId: fix.sectorId,
      runnerId: fix.runnerId,
      profileId: fix.profile.id,
      profileKey: fix.profile.profileKey,
      leaseId: lease.id,
      decisionItemId: openedRes.decision.id,
      leaseExpired: true,
      runnerCloseAttempted: true,
      runnerClosed: true,
    });
    expect(byId.get(offlineOpen.intervention.id)).toEqual({
      interventionId: offlineOpen.intervention.id,
      workspaceId: offlineFix.workspaceId,
      sectorId: offlineFix.sectorId,
      runnerId: offlineFix.runnerId,
      profileId: offlineFix.profile.id,
      profileKey: offlineFix.profile.profileKey,
      leaseId: offlineLease.id,
      decisionItemId: offlineOpen.decision.id,
      leaseExpired: true,
      runnerCloseAttempted: false,
      runnerClosed: false,
    });
    expect(byId.get(failingOpen.intervention.id)).toEqual({
      interventionId: failingOpen.intervention.id,
      workspaceId: failingFix.workspaceId,
      sectorId: failingFix.sectorId,
      runnerId: failingFix.runnerId,
      profileId: failingFix.profile.id,
      profileKey: failingFix.profile.profileKey,
      leaseId: failingLease.id,
      decisionItemId: failingOpen.decision.id,
      leaseExpired: true,
      runnerCloseAttempted: true,
      runnerClosed: false,
    });

    expect(observedOutsideTx).toEqual([true, true]);
    expect(observedCommittedStatus).toEqual(["expired"]);

    const closeCallForFix = calls.find((c) => c.runnerId === fix.runnerId);
    expect(closeCallForFix?.op).toBe("browser.close");
    expect(closeCallForFix?.args).toEqual({ profileId: fix.profile.profileKey, leaseOwner: lease.id });
    expect("driver" in (closeCallForFix?.args ?? {})).toBe(false);
    expect(closeCallForFix?.opts?.agent).toBeNull();
    expect(closeCallForFix?.opts?.timeoutMs).toBe(2_500);
    expect(closeCallForFix?.opts?.sector?.removalOnly).toBe(true);

    const [expiredInt] = await opened.db
      .select()
      .from(schema.browserInterventions)
      .where(eq(schema.browserInterventions.id, openedRes.intervention.id));
    expect(expiredInt?.status).toBe("expired");
    expect(expiredInt?.handledAt?.toISOString()).toBe(at(6_000).toISOString());

    const [expiredLease] = await opened.db
      .select()
      .from(schema.browserSessions)
      .where(eq(schema.browserSessions.id, lease.id));
    expect(expiredLease?.state).toBe("expired");
    expect(expiredLease?.releasedAt?.toISOString()).toBe(at(6_000).toISOString());

    const [expiredDecision] = await opened.db
      .select()
      .from(schema.decisionItems)
      .where(eq(schema.decisionItems.id, openedRes.decision.id));
    expect(expiredDecision?.status).toBe("expired");
    expect(expiredDecision?.updatedAt.toISOString()).toBe(at(6_000).toISOString());

    const [agentInt] = await opened.db
      .select()
      .from(schema.browserInterventions)
      .where(eq(schema.browserInterventions.id, agentIntId));
    expect(agentInt?.status).toBe("pending");

    await opened.db
      .update(schema.sectors)
      .set({ status: "active" })
      .where(eq(schema.sectors.id, fix.sectorId));

    const reacquiredSlot = await acquireBrowserSessionLease(opened.db, {
      workspaceId: fix.workspaceId,
      sectorId: fix.sectorId,
      profileId: secondProfile.id,
      maxConcurrentBrowsers: 1,
      now: at(6_500),
    });
    expect(reacquiredSlot.ok).toBe(true);
    if (reacquiredSlot.ok) expect(reacquiredSlot.lease.profileId).toBe(secondProfile.id);

    await updateBrowserProfile(opened.db, {
      workspaceId: fix.workspaceId,
      profileId: fix.profile.id,
      status: "disabled",
      now: at(6_600),
    });
  });

  test("honors runnerId, sectorId, and batchSize filters in deterministic order", async () => {
    const fix = await seedFixture();
    const lease1 = await acquireLease(fix, { now: at(0) });
    const first = await openProcessBrowserIntervention(
      { db: opened.db, now: () => at(1_000) },
      {
        workspaceId: fix.workspaceId,
        sectorId: fix.sectorId,
        runnerId: fix.runnerId,
        profileId: fix.profile.id,
        leaseId: lease1.id,
        expectedGeneration: lease1.generation,
        kind: "confirm",
        instructions: "First",
        humanWaitMs: 1_000,
      },
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const p2 = await createBrowserProfile(opened.db, {
      workspaceId: fix.workspaceId,
      sectorId: fix.sectorId,
      runnerId: fix.runnerId,
      profileKey: `batch_${++seq}`,
      label: "Batch 2",
      now: at(0),
    });
    const lease2 = await acquireBrowserSessionLease(opened.db, {
      workspaceId: fix.workspaceId,
      sectorId: fix.sectorId,
      profileId: p2.id,
      ttlMs: 60_000,
      now: at(0),
    });
    expect(lease2.ok).toBe(true);
    if (!lease2.ok) return;

    const second = await openProcessBrowserIntervention(
      { db: opened.db, now: () => at(1_000) },
      {
        workspaceId: fix.workspaceId,
        sectorId: fix.sectorId,
        runnerId: fix.runnerId,
        profileId: p2.id,
        leaseId: lease2.lease.id,
        expectedGeneration: lease2.lease.generation,
        kind: "confirm",
        instructions: "Second",
        humanWaitMs: 2_000,
      },
    );
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    const batch1 = await expireProcessBrowserInterventions(
      { db: opened.db, now: () => at(5_000) },
      { sectorId: fix.sectorId, runnerId: fix.runnerId, batchSize: 1 },
    );
    expect(batch1.map((r) => r.interventionId)).toEqual([first.intervention.id]);

    const batch2 = await expireProcessBrowserInterventions(
      { db: opened.db, now: () => at(5_000) },
      { sectorId: fix.sectorId, runnerId: fix.runnerId, batchSize: 1 },
    );
    expect(batch2.map((r) => r.interventionId)).toEqual([second.intervention.id]);
  });

  test("reconciles already expired and canceled process interventions from runner sweeps and revocations", async () => {
    const expFix = await seedFixture();
    const expLease = await acquireLease(expFix, { ttlMs: 10_000, now: at(0) });
    const expOpen = await openProcessBrowserIntervention(
      { db: opened.db, now: () => at(1_000) },
      {
        workspaceId: expFix.workspaceId,
        sectorId: expFix.sectorId,
        runnerId: expFix.runnerId,
        profileId: expFix.profile.id,
        leaseId: expLease.id,
        expectedGeneration: expLease.generation,
        kind: "login",
        instructions: "Expired by runner sweep",
        humanWaitMs: 5_000,
      },
    );
    expect(expOpen.ok).toBe(true);
    if (!expOpen.ok) return;

    await expireRunnerRequests({
      db: opened.db,
      now: () => at(6_000),
      hub: { toChannel: () => {}, toUser: () => {} },
    } as unknown as AppDeps);

    const [preExpInt] = await opened.db
      .select()
      .from(schema.browserInterventions)
      .where(eq(schema.browserInterventions.id, expOpen.intervention.id));
    expect(preExpInt?.status).toBe("expired");

    const canFix = await seedFixture();
    const canLease = await acquireLease(canFix, { ttlMs: 60_000, now: at(0) });
    const canOpen = await openProcessBrowserIntervention(
      { db: opened.db, now: () => at(1_000) },
      {
        workspaceId: canFix.workspaceId,
        sectorId: canFix.sectorId,
        runnerId: canFix.runnerId,
        profileId: canFix.profile.id,
        leaseId: canLease.id,
        expectedGeneration: canLease.generation,
        kind: "confirm",
        instructions: "Canceled by runner revocation",
        humanWaitMs: 60_000,
      },
    );
    expect(canOpen.ok).toBe(true);
    if (!canOpen.ok) return;

    await cancelRunnerRequests(opened.db, at(6_000), canFix.runnerId);

    const [preCanInt] = await opened.db
      .select()
      .from(schema.browserInterventions)
      .where(eq(schema.browserInterventions.id, canOpen.intervention.id));
    expect(preCanInt?.status).toBe("canceled");

    const observedOutsideTx: boolean[] = [];
    const { hub, calls } = makeFakeHub({
      online: [expFix.runnerId, canFix.runnerId],
      handler: async () => {
        const txCheck = await opened.db.execute(sql`select txid_current_if_assigned() is null as outside_tx`);
        const rows = Array.isArray(txCheck) ? txCheck : (txCheck as { rows: unknown[] }).rows;
        observedOutsideTx.push(Boolean((rows[0] as { outside_tx?: boolean } | undefined)?.outside_tx));
        return {};
      },
    });

    const reconciled = await expireProcessBrowserInterventions(
      { db: opened.db, runners: hub, now: () => at(6_500) },
      { workspaceId: wsA },
    );
    const byId = new Map(reconciled.map((r) => [r.interventionId, r]));

    expect(byId.get(expOpen.intervention.id)).toMatchObject({
      interventionId: expOpen.intervention.id,
      leaseId: expLease.id,
      decisionItemId: expOpen.decision.id,
      leaseExpired: true,
      runnerCloseAttempted: true,
      runnerClosed: true,
    });
    expect(byId.get(canOpen.intervention.id)).toMatchObject({
      interventionId: canOpen.intervention.id,
      leaseId: canLease.id,
      decisionItemId: canOpen.decision.id,
      leaseExpired: true,
      runnerCloseAttempted: true,
      runnerClosed: true,
    });
    expect(observedOutsideTx).toEqual([true, true]);
    expect(
      calls
        .filter((c) => c.op === "browser.close")
        .map((c) => c.runnerId)
        .sort(),
    ).toEqual([expFix.runnerId, canFix.runnerId].sort());

    const [expLeaseAfter] = await opened.db
      .select()
      .from(schema.browserSessions)
      .where(eq(schema.browserSessions.id, expLease.id));
    expect(expLeaseAfter?.state).toBe("expired");
    expect(expLeaseAfter?.releasedAt?.toISOString()).toBe(at(6_500).toISOString());

    const [expDecAfter] = await opened.db
      .select()
      .from(schema.decisionItems)
      .where(eq(schema.decisionItems.id, expOpen.decision.id));
    expect(expDecAfter?.status).toBe("expired");
    expect(expDecAfter?.updatedAt.toISOString()).toBe(at(6_500).toISOString());

    const [canLeaseAfter] = await opened.db
      .select()
      .from(schema.browserSessions)
      .where(eq(schema.browserSessions.id, canLease.id));
    expect(canLeaseAfter?.state).toBe("released");
    expect(canLeaseAfter?.releasedAt?.toISOString()).toBe(at(6_500).toISOString());

    const [canDecAfter] = await opened.db
      .select()
      .from(schema.decisionItems)
      .where(eq(schema.decisionItems.id, canOpen.decision.id));
    expect(canDecAfter?.status).toBe("canceled");
    expect(canDecAfter?.updatedAt.toISOString()).toBe(at(6_500).toISOString());
  });

  test("skips browser.close when a newer live lease owns the same profile", async () => {
    for (const nextState of ["active", "waiting_human"] as const) {
      const fix = await seedFixture();
      const firstLease = await acquireLease(fix, { ttlMs: 10_000, now: at(0) });
      const firstOpen = await openProcessBrowserIntervention(
        { db: opened.db, now: () => at(1_000) },
        {
          workspaceId: fix.workspaceId,
          sectorId: fix.sectorId,
          runnerId: fix.runnerId,
          profileId: fix.profile.id,
          leaseId: firstLease.id,
          expectedGeneration: firstLease.generation,
          kind: "login",
          instructions: "First intervention",
          humanWaitMs: 5_000,
        },
      );
      expect(firstOpen.ok, nextState).toBe(true);
      if (!firstOpen.ok) return;

      await expireRunnerRequests({
        db: opened.db,
        now: () => at(6_000),
        hub: { toChannel: () => {}, toUser: () => {} },
      } as unknown as AppDeps);

      const secondLease = await acquireLease(fix, { ttlMs: 60_000, now: at(6_500) });
      expect(secondLease.id, nextState).not.toBe(firstLease.id);
      if (nextState === "waiting_human") {
        const secondOpen = await openProcessBrowserIntervention(
          { db: opened.db, now: () => at(6_600) },
          {
            workspaceId: fix.workspaceId,
            sectorId: fix.sectorId,
            runnerId: fix.runnerId,
            profileId: fix.profile.id,
            leaseId: secondLease.id,
            expectedGeneration: secondLease.generation,
            kind: "confirm",
            instructions: "Second intervention",
            humanWaitMs: 60_000,
          },
        );
        expect(secondOpen.ok, nextState).toBe(true);
        if (!secondOpen.ok) return;
      }

      const { hub, calls } = makeFakeHub({ online: [fix.runnerId] });
      const results = await expireProcessBrowserInterventions(
        { db: opened.db, runners: hub, now: () => at(7_000) },
        { workspaceId: fix.workspaceId, sectorId: fix.sectorId, runnerId: fix.runnerId },
      );
      const firstResult = results.find((r) => r.interventionId === firstOpen.intervention.id);
      expect(firstResult, nextState).toEqual({
        interventionId: firstOpen.intervention.id,
        workspaceId: fix.workspaceId,
        sectorId: fix.sectorId,
        runnerId: fix.runnerId,
        profileId: fix.profile.id,
        profileKey: fix.profile.profileKey,
        leaseId: firstLease.id,
        decisionItemId: firstOpen.decision.id,
        leaseExpired: false,
        runnerCloseAttempted: false,
        runnerClosed: false,
      });
      expect(calls, nextState).toEqual([]);

      const [firstDecisionAfter] = await opened.db
        .select()
        .from(schema.decisionItems)
        .where(eq(schema.decisionItems.id, firstOpen.decision.id));
      expect(firstDecisionAfter?.status, nextState).toBe("expired");
      expect(firstDecisionAfter?.updatedAt.toISOString(), nextState).toBe(at(7_000).toISOString());

      const [secondLeaseAfter] = await opened.db
        .select()
        .from(schema.browserSessions)
        .where(eq(schema.browserSessions.id, secondLease.id));
      expect(secondLeaseAfter?.state, nextState).toBe(nextState);
    }
  });

  test("expires lease-less process intervention without sending browser.close", async () => {
    const fix = await seedFixture();
    const intId = newId("bi");
    const decId = newId("dec");
    await opened.db.insert(schema.browserInterventions).values({
      id: intId,
      workspaceId: fix.workspaceId,
      agentId: null,
      runnerId: fix.runnerId,
      sectorId: fix.sectorId,
      profileId: fix.profile.id,
      leaseId: null,
      kind: "confirm",
      status: "pending",
      instructions: "No lease attached",
      expiresAt: at(2_000),
    });
    await opened.db.insert(schema.decisionItems).values({
      id: decId,
      workspaceId: fix.workspaceId,
      sectorId: fix.sectorId,
      kind: "process_ask",
      status: "pending",
      title: "Lease-less intervention",
      summary: "No lease attached",
      effect: "K3",
      subjectKind: "browser_intervention",
      subjectId: intId,
      payload: { options: ["approve", "reject"], allowFreeText: false },
      dedupeKey: `browser_intervention:leaseless:${intId}`,
      dueAt: at(2_000),
      createdBy: null,
    });

    const { hub, calls } = makeFakeHub({ online: [fix.runnerId] });
    const results = await expireProcessBrowserInterventions(
      { db: opened.db, runners: hub, now: () => at(3_000) },
      { workspaceId: fix.workspaceId, sectorId: fix.sectorId, runnerId: fix.runnerId },
    );
    expect(results).toEqual([
      {
        interventionId: intId,
        workspaceId: fix.workspaceId,
        sectorId: fix.sectorId,
        runnerId: fix.runnerId,
        profileId: fix.profile.id,
        profileKey: fix.profile.profileKey,
        leaseId: null,
        decisionItemId: decId,
        leaseExpired: false,
        runnerCloseAttempted: false,
        runnerClosed: false,
      },
    ]);
    expect(calls).toEqual([]);

    const [intAfter] = await opened.db
      .select()
      .from(schema.browserInterventions)
      .where(eq(schema.browserInterventions.id, intId));
    expect(intAfter?.status).toBe("expired");
    expect(intAfter?.handledAt?.toISOString()).toBe(at(3_000).toISOString());

    const [decAfter] = await opened.db
      .select()
      .from(schema.decisionItems)
      .where(eq(schema.decisionItems.id, decId));
    expect(decAfter?.status).toBe("expired");
    expect(decAfter?.updatedAt.toISOString()).toBe(at(3_000).toISOString());
  });
});

describe("stranded runner lease recovery under prolonged saturation", () => {
  test("preserves stranded owner past 550 busy follow-up closes and recovers across DB pagination after restart", async () => {
    const fix = await seedFixture(wsA);
    const acq1 = await acquireBrowserSessionLease(opened.db, {
      workspaceId: fix.workspaceId,
      sectorId: fix.sectorId,
      profileId: fix.profile.id,
      holderRunId: "run_sat_1",
      now: at(50),
    });
    expect(acq1.ok).toBe(true);
    if (!acq1.ok) return;
    let currentOwner: string | null = acq1.lease.id;
    let mode: "timeout" | "busy" | "healthy" = "timeout";
    const closedOwners: string[] = [];

    const runners: BrowserRunnerHub = {
      isOnline: (id) => id === fix.runnerId,
      has: () => true,
      call: async (_runnerId, op, args) => {
        if (op !== "browser.close") return {} as never;
        if (mode === "timeout") throw new Error("transient close timeout");
        if (mode === "busy") throw new RunnerCallError("no_slot", "busy");
        const leaseOwner = typeof args.leaseOwner === "string" ? args.leaseOwner : null;
        if (currentOwner && leaseOwner !== currentOwner) {
          throw new RunnerCallError(
            "no_slot",
            `Browser profile "${fix.profile.profileKey}" is exclusively locked by another owner`,
          );
        }
        if (currentOwner && leaseOwner === currentOwner) {
          closedOwners.push(currentOwner);
          currentOwner = null;
          return { closed: true } as never;
        }
        return { closed: false } as never;
      },
    };
    const deps = { db: opened.db, runners };

    await finalizeTaskBrowserLease(deps, {
      workspaceId: fix.workspaceId,
      sectorId: fix.sectorId,
      profile: fix.profile,
      lease: acq1.lease,
      runnerUsed: true,
      now: at(100),
    });
    expect(currentOwner).toBe(acq1.lease.id);

    mode = "busy";
    for (let i = 0; i < 550; i++) {
      await finalizeTaskBrowserLease(deps, {
        workspaceId: fix.workspaceId,
        sectorId: fix.sectorId,
        profile: fix.profile,
        lease: { id: `bsl_busy_${i}`, generation: i + 2 },
        runnerUsed: true,
        now: at(200 + i),
      });
    }
    await reconcileStrandedRunnerLeases(deps, {
      workspaceId: fix.workspaceId,
      sectorId: fix.sectorId,
      runnerId: fix.runnerId,
      now: at(1_000),
    });
    expect(currentOwner).toBe(acq1.lease.id);

    mode = "healthy";
    const recoveredFromMemory = await recoverStrandedRunnerLeases(deps, {
      workspaceId: fix.workspaceId,
      sectorId: fix.sectorId,
      runnerId: fix.runnerId,
      profileId: fix.profile.id,
      profileKey: fix.profile.profileKey,
      currentLeaseId: "bsl_after_sat",
      currentGeneration: 600,
    });
    expect(recoveredFromMemory).toBe(true);
    expect(currentOwner).toBeNull();
    expect(closedOwners).toEqual([acq1.lease.id]);

    const fix2 = await seedFixture(wsA);
    const acq2 = await acquireBrowserSessionLease(opened.db, {
      workspaceId: fix2.workspaceId,
      sectorId: fix2.sectorId,
      profileId: fix2.profile.id,
      holderRunId: "run_sat_2",
      now: at(1_900),
    });
    expect(acq2.ok).toBe(true);
    if (!acq2.ok) return;
    currentOwner = acq2.lease.id;
    mode = "timeout";
    const runners2: BrowserRunnerHub = {
      isOnline: (id) => id === fix2.runnerId,
      has: () => true,
      call: async (_runnerId, op, args) => {
        if (op !== "browser.close") return {} as never;
        if (mode === "timeout") throw new Error("transient close timeout");
        const leaseOwner = typeof args.leaseOwner === "string" ? args.leaseOwner : null;
        if (currentOwner && leaseOwner !== currentOwner) {
          throw new RunnerCallError(
            "no_slot",
            `Browser profile "${fix2.profile.profileKey}" is exclusively locked by another owner`,
          );
        }
        if (currentOwner && leaseOwner === currentOwner) {
          closedOwners.push(currentOwner);
          currentOwner = null;
          return { closed: true } as never;
        }
        return { closed: false } as never;
      },
    };
    const deps2 = { db: opened.db, runners: runners2 };
    await finalizeTaskBrowserLease(deps2, {
      workspaceId: fix2.workspaceId,
      sectorId: fix2.sectorId,
      profile: fix2.profile,
      lease: acq2.lease,
      runnerUsed: true,
      now: at(2_000),
    });

    for (let i = 0; i < 65; i++) {
      const nextAcq = await acquireBrowserSessionLease(opened.db, {
        workspaceId: fix2.workspaceId,
        sectorId: fix2.sectorId,
        profileId: fix2.profile.id,
        holderRunId: `run_after_${i}`,
        now: at(2_100 + i),
      });
      expect(nextAcq.ok).toBe(true);
      if (!nextAcq.ok) return;
      await finalizeTaskBrowserLease(deps2, {
        workspaceId: fix2.workspaceId,
        sectorId: fix2.sectorId,
        profile: fix2.profile,
        lease: nextAcq.lease,
        runnerUsed: false,
        now: at(2_101 + i),
      });
    }

    clearProfilePendingCloses(opened.db, {
      workspaceId: fix2.workspaceId,
      sectorId: fix2.sectorId,
      runnerId: fix2.runnerId,
      profileKey: fix2.profile.profileKey,
    });
    mode = "healthy";
    const recoveredFromDb = await recoverStrandedRunnerLeases(deps2, {
      workspaceId: fix2.workspaceId,
      sectorId: fix2.sectorId,
      runnerId: fix2.runnerId,
      profileId: fix2.profile.id,
      profileKey: fix2.profile.profileKey,
      currentLeaseId: "bsl_after_restart",
      currentGeneration: 500,
    });
    expect(recoveredFromDb).toBe(true);
    expect(currentOwner).toBeNull();
    expect(closedOwners).toEqual([acq1.lease.id, acq2.lease.id]);
  });
});
